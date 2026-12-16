import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { commandProgram, splitCommand } from "./agents.ts";

/** One of Pi's model aliases, as `pi models --json` lists it (plus the Claude bridge, `pi claude`). */
export interface PiModel {
  alias: string;
  /** Other names the launcher accepts for it. */
  aliases: string[];
  name: string;
  /** "local", "cloud" or "direct" from `pi models`; "bridge" for `pi claude`. */
  group: string;
  /** Provider name from `pi models --json` (e.g. "model-gateway", "openai", "anthropic"); null when unavailable. */
  provider: string | null;
  /** Underlying model id (e.g. "system.ai.claude-opus-5-5"); null when unavailable. */
  model: string | null;
  /** True when routed via model-gateway (e.g. Databricks FMAPI / Unity Gateway). */
  gateway: boolean;
  /** The model plain `pi` uses. */
  default: boolean;
}

/** What plain `pi` (without an alias) resolves to from Pi's profile settings, when readable. */
export interface PiDefaultInfo {
  provider: string | null;
  model: string | null;
  alias: string | null;
}

export interface PiModelList {
  models: PiModel[];
  /** What plain `pi` uses when no alias is selected, read from Pi's default profile settings. */
  defaultModel: PiDefaultInfo | null;
  /** Why there is no list: Pi without pi-shared's launcher, say. Plain `pi` still runs. */
  error: string | null;
}

// A cold listing can run the launcher's own provider probes in sequence
// (20 s for the Claude bridge, 8 s for agy, plus default model lookup).
const LIST_TIMEOUT_MS = 50_000;
const PROBE_TIMEOUT_MS = 20_000;
const CACHE_MS = 30_000;

type Exec = (argv: string[], env: NodeJS.ProcessEnv) => Promise<{ code: number; stdout: string }>;

const exec: Exec = (argv, env) =>
  new Promise((resolve) => {
    const timeout = argv.at(-1) === "--json" ? LIST_TIMEOUT_MS : PROBE_TIMEOUT_MS;
    const child = execFile(argv[0]!, argv.slice(1), { env, timeout, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
      const code = error ? (typeof error.code === "number" ? error.code : 1) : 0;
      resolve({ code, stdout: String(stdout) });
    });
    child.stdin?.end();
  });

/**
 * Reads plain `pi`'s saved default provider/model from its profile settings.json (respecting
 * PI_CODING_AGENT_DIR or ~/.pi/agent), and maps it to a known alias if one matches.
 */
function readPlainPiDefault(env: NodeJS.ProcessEnv, models: PiModel[]): PiDefaultInfo | null {
  const fromList = models.find((m) => m.default);
  if (fromList) return { provider: fromList.provider, model: fromList.model, alias: fromList.alias };
  const home = env.HOME || os.homedir();
  const profileDir = env.PI_CODING_AGENT_DIR || path.join(home, ".pi", "agent");
  try {
    const raw = readFileSync(path.join(profileDir, "settings.json"), "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const provider = typeof parsed.defaultProvider === "string" && parsed.defaultProvider ? parsed.defaultProvider : null;
    const model = typeof parsed.defaultModel === "string" && parsed.defaultModel ? parsed.defaultModel : null;
    if (!provider && !model) return null;
    // Match against known aliases (including openai-codex -> openai direct subscription).
    const matched = models.find(
      (m) =>
        (m.model && model && m.model === model && (m.provider === provider || (provider === "openai-codex" && m.provider === "openai"))) ||
        (m.alias === provider && m.model === model),
    );
    return { provider, model, alias: matched?.alias ?? null };
  } catch {
    return null;
  }
}

/**
 * Pi's model aliases, read live from the launcher on this server, so jobs and chats can pick any of
 * them as "pi:<alias>". Never runs a model: `pi models --help` first tells pi-shared's launcher
 * (which lists aliases offline) from stock Pi (which would take "models" as a prompt).
 */
export class PiModels {
  private cached: { command: string; expires: number; list: Promise<PiModelList> } | null = null;
  private readonly env: NodeJS.ProcessEnv;
  private readonly piCommand: () => string;
  private readonly run: Exec;

  constructor(options: { env: NodeJS.ProcessEnv; piCommand: () => string; exec?: Exec }) {
    this.env = options.env;
    this.piCommand = options.piCommand;
    this.run = options.exec ?? exec;
  }

  list(): Promise<PiModelList> {
    const command = this.piCommand();
    if (this.cached?.command === command && Date.now() < this.cached.expires) return this.cached.list;
    // Even a cold probe longer than the TTL is shared. Never pin a failed probe for 30 s.
    const list = this.read(command).then((result) => {
      if (this.cached?.list === list) this.cached.expires = result.error ? 0 : Date.now() + CACHE_MS;
      return result;
    });
    this.cached = { command, expires: Infinity, list };
    return list;
  }

  /** Why "pi:<alias>" can't run now, or null when Pi's launcher has that alias. */
  async unavailable(alias: string): Promise<string | null> {
    const matches = (m: PiModel) => m.alias === alias || m.aliases.includes(alias);
    const first = this.list();
    let result = await first;
    if (!result.error && !result.models.some(matches)) {
      // A newly available alias may be missing from a still-valid snapshot.
      if (this.cached?.list === first) this.cached = null;
      result = await this.list();
    }
    if (result.error) return `Pi's models can't be listed (${result.error}), so "pi:${alias}" can't be checked. Try again.`;
    if (result.models.some(matches)) return null;
    return `Pi has no model alias "${alias}" (see pi models)`;
  }

  private async read(command: string): Promise<PiModelList> {
    let pi: string[];
    try {
      const args = splitCommand(command);
      // The program and anything before it (`env VAR=value …`), without the pi agent's own options.
      pi = args.slice(0, args.indexOf(commandProgram(args)) + 1);
    } catch (error) {
      return { models: [], defaultModel: null, error: `the pi agent's command is invalid: ${error instanceof Error ? error.message : String(error)}` };
    }
    // Only Pi's own launcher has models: another program (`node x.mjs …`) must never get "models" as an argument.
    if (pi.length === 0 || path.basename(pi.at(-1)!) !== "pi") return { models: [], defaultModel: null, error: "the pi agent's command doesn't run pi" };
    // A launcher warming up can fail before it has a catalog. Retry discovery,
    // never the agent itself, and never pass an unverified alias to plain Pi.
    const probe = async (flag: string) => {
      const argv = [...pi, "models", flag];
      const result = await this.run(argv, this.env);
      if (result.code === 0) return result;
      await delay(1_000);
      return this.run(argv, this.env);
    };
    const help = await probe("--help");
    if (help.code !== 0 || !help.stdout.includes("Usage: pi models") || !help.stdout.includes("--json")) {
      return { models: [], defaultModel: null, error: "this Pi has no model launcher (pi-shared's pi models)" };
    }
    const listed = await probe("--json");
    if (listed.code !== 0) return { models: [], defaultModel: null, error: `pi models --json exited with code ${listed.code}` };
    let models: PiModel[];
    try {
      const parsed = JSON.parse(listed.stdout) as { version?: unknown; models?: unknown };
      if (parsed.version !== 1 || !Array.isArray(parsed.models)) throw new Error("unexpected format");
      models = parsed.models.flatMap((entry: Record<string, unknown>) =>
        typeof entry?.alias === "string"
          ? [{
              alias: entry.alias,
              aliases: Array.isArray(entry.aliases) ? entry.aliases.filter((a): a is string => typeof a === "string") : [],
              name: typeof entry.name === "string" ? entry.name : entry.alias,
              group: typeof entry.group === "string" ? entry.group : "other",
              provider: typeof entry.provider === "string" ? entry.provider : null,
              model: typeof entry.model === "string" ? entry.model : null,
              gateway: entry.gateway === true,
              default: entry.default === true,
            }]
          : [],
      );
    } catch (error) {
      return { models: [], defaultModel: null, error: `pi models --json: ${error instanceof Error ? error.message : String(error)}` };
    }
    // The Claude bridge is a launcher shortcut `pi models` doesn't list; `--version` checks it offline.
    if (!models.some((m) => m.alias === "claude") && (await this.run([...pi, "claude", "--version"], this.env)).code === 0) {
      models.push({ alias: "claude", aliases: [], name: "Claude Code bridge", group: "bridge", provider: "claude-bridge", model: null, gateway: false, default: false });
    }
    const defaultModel = readPlainPiDefault(this.env, models);
    return { models, defaultModel, error: null };
  }
}
