import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { interactivePiArgv, withSession } from "./agents.ts";
import { agentHome } from "./team.ts";
import { HttpError, newToken, safeEqual } from "./http.ts";
import { sanitizeText } from "./manager-inbox.ts";
import type { ManagerAnswer, ManagerLive, ManagerQuestion } from "./manager-types.ts";
import { runInGroup, terminate, withoutSessionEnv, type ProcessHandle } from "./process.ts";

const BIN = fileURLToPath(new URL("../bin", import.meta.url));
const MAX_RECORD = 16 * 1024 * 1024;
const MAX_TEXT = 128 * 1024;
const START_TIMEOUT = 60_000;
const REVIEW_TIMEOUT = 4 * 60_000;
const START_ERROR = "Pi did not open the Job Manager session. Check the selected Pi launcher and its RPC support.";
const EARLY_EXIT = "Pi disconnected before finishing. Check the result before asking Pi to continue.";

type Packet = Record<string, unknown>;
function record(value: unknown): Packet {
  return value !== null && typeof value === "object" ? value as Packet : {};
}

export interface TurnOptions {
  stateDir: string;
  serverOrigin: string;
  sessionId: string;
  /** Optional override for background sessions (e.g. peer wakeups or unattended triage) to avoid touching owner sessions. */
  sessionDir?: string;
  profile?: { key: string; name: string; repoPath?: string; repoIdentity?: string };
  command: string;
  env: NodeJS.ProcessEnv;
  review: boolean;
  /** Background turn with tools enabled: declines/cancels interactive UI prompts instead of parking questions. */
  unattended?: boolean;
  autonomous?: boolean;
  fullAuto?: boolean;
  /** Keep Pi's in-memory extension state (e.g. the pending jobs_bulk preview) across owner turns. */
  keepAlive?: boolean;
  onChange: () => void;
  onMessage: (text: string) => void;
  onNotice?: (text: string) => void;
}

/** One writer at a time to the owner’s Pi session. Pi persists tool selection in its transcript:
 * never resume that file with --no-tools. Reviews read a bounded projection and leave no session. */
export class ManagerTurn {
  live: ManagerLive;
  readonly #options: TurnOptions;
  readonly #handle: ProcessHandle = { child: null, killTimer: null };
  readonly #credential = newToken();
  readonly #questions = new Map<string, { question: ManagerQuestion; customOption?: string; timeout?: NodeJS.Timeout }>();
  #deadline?: NodeJS.Timeout;
  #process: Promise<void> | null = null;
  #closed = false;
  #finish?: (result: { error: string | null; stopped: boolean }) => void;
  #ready = false;
  #settled = false;
  #error: string | null = null;
  #providerError = false;
  #replied = false;
  /** Only the last standalone reply can leave a question after a successful settlement. */
  finalReply: string | null = null;
  #stopped = false;
  #prompt = "";
  #started = false;
  #sentPrompt = false;
  /** A new process is safe only when the handshake ended before any dispatch. */
  get failedBeforeDispatch() { return !this.#sentPrompt && !this.#started && !this.#stopped && this.#error === START_ERROR; }
  readonly #steers = new Map<string, { id: number; message: string; sent: boolean }>();
  #askUser = false;
  #custom: { title: string; value: string } | null = null;

  constructor(options: TurnOptions) {
    this.#options = options;
    this.live = { id: randomUUID(), review: options.review, activity: "Connecting to Pi", text: "", question: null };
  }

  authenticates(secret: string): boolean {
    return !this.live.review && !!this.#finish && !this.#settled && !this.#stopped && safeEqual(secret, this.#credential);
  }

  get stopped() { return this.#stopped; }
  get promptSent() { return this.#sentPrompt; }

  canContinue(command: string, autonomous = false, fullAuto = false) {
    return this.#settled && !this.#closed && !!this.#handle.child?.stdin?.writable &&
      this.#options.command === command && Boolean(this.#options.autonomous) === autonomous &&
      Boolean(this.#options.fullAuto) === fullAuto;
  }

  async shutdown() {
    if (this.#process && !this.#settled) this.stop();
    this.#dispose();
    await this.#process;
  }

  run(prompt: string): Promise<{ error: string | null; stopped: boolean }> {
    if (this.#finish || this.#closed) throw new Error("This Pi process is no longer available.");
    this.finalReply = null;
    if (this.#ready) {
      this.live = { id: randomUUID(), review: false, activity: "Working", text: "", question: null };
      this.#started = this.#settled = this.#providerError = this.#replied = this.#askUser = false;
      this.#custom = null;
    }
    const { promise, resolve } = Promise.withResolvers<{ error: string | null; stopped: boolean }>();
    this.#finish = resolve;
    this.#prompt = prompt;
    if (!this.#process) this.#process = this.#launch();
    else this.#startPrompt();
    return promise;
  }

  /** An accepted message is bound to this exact turn, never a future prompt
   * or an answer to an extension dialog. Allow typing during launcher startup. */
  steer(turn: string, text: string, save: () => number) {
    if (turn !== this.live.id || this.live.review || this.#closed || this.#stopped || this.#settled) {
      throw new HttpError(409, "That turn ended. Send your message again to start a new turn.");
    }
    if (this.live.question || this.#custom) throw new HttpError(409, "Pi is asking a question. Answer it or send different instructions.");
    if (this.#steers.size >= 8) throw new HttpError(409, "Wait for Pi to pick up your queued messages.");
    const id = save();
    // Prefix owner text so that a leading slash cannot run a Pi command.
    const message = `Owner update during this turn (not a confirmation):\n${text}`;
    this.#steers.set(`steer-${randomUUID()}`, { id, message, sent: false });
    this.#publishQueue();
    this.#flushSteers();
  }

  #flushSteers() {
    if (!this.#started) return;
    for (const [id, item] of this.#steers) {
      if (item.sent) continue;
      item.sent = true;
      this.#send({ type: "steer", id, message: item.message });
    }
  }

  #publishQueue() {
    this.live.queued = [...this.#steers.values()].map(item => item.id);
    this.#options.onChange();
  }

  #dropSteers() {
    if (!this.#steers.size) return;
    this.#steers.clear();
    this.#options.onNotice?.("The turn ended before Pi confirmed receiving all queued messages. Check the conversation before resending.");
    this.#publishQueue();
  }

  #startPrompt() {
    this.#sentPrompt = true;
    this.#send({ type: "prompt", id: this.live.id, message: this.#prompt });
    this.#prompt = "";
    this.live.activity = this.live.review ? "Reviewing Inbox" : "Working";
    this.#timer(START_TIMEOUT, () => this.#fail("Pi did not start its reply. Check the selected model."));
    this.#options.onChange();
  }

  #localLinks(text: string) {
    const origin = this.#options.serverOrigin;
    return text.replace(/https?:\/\/127\.0\.0\.1:\d+\/(runs|jobs)\/(\d+)(?=$|[\s,.;])/g,
      (url, kind, id) => url.startsWith(origin + "/") ? `[${kind === "runs" ? "Run" : "Job"} #${id}](/${kind}/${id})` : url);
  }

  async #launch() {
    const { stateDir, command, sessionId, serverOrigin, review } = this.#options;
    const { profile } = this.#options;
    const home = profile ? path.join(stateDir, "channels", profile.key) : path.join(stateDir, "manager");
    const sessions = this.#options.sessionDir ?? path.join(home, "sessions");
    const token = randomUUID();
    try {
      const cwd = profile ? agentHome(profile, home) : home;
      mkdirSync(sessions, { recursive: true, mode: 0o700 });
      const args = interactivePiArgv(command, { name: profile ? `Agent: ${profile.name}` : "Job Manager" });
      if (args.some(a => a === "--" || a.startsWith("@") || /^(?:--(?:session(?:-id|-dir)?|no-session|resume|continue|fork)|-[cr])(?:=|$)/.test(a))) {
        throw new Error("Use a Pi command without session overrides");
      }
      const rpc = [...args, "--mode", "rpc"];
      const argv = review
        ? [...rpc, "--no-session", "--no-tools", "--exclude-tools", "*", "--no-mcp", "--no-context-files", "--no-skills"]
        : withSession([...rpc, "--session-dir", sessions], sessionId);
      const env = withoutSessionEnv(this.#options.env);
      for (const name of Object.keys(env)) if (name.startsWith("PI_JOBS_")) delete env[name];
      Object.assign(env, {
        PATH: [BIN, env.PATH].filter(Boolean).join(path.delimiter),
        PI_JOBS_STATE_DIR: stateDir, PI_JOBS_RUN_TOKEN: token, PI_JOBS_WEB_UI: "1",
        ...(profile ? { PI_JOBS_PROFILE: "1", PI_JOBS_RUN_ID: "agent-channel" }
          : { PI_JOBS_MANAGER: "1", ...(!review && this.#options.autonomous && {
            PI_JOBS_AUTONOMOUS: "1",
            ...(this.#options.fullAuto && { PI_JOBS_FULL_AUTO: "1" }),
          }) }),
        PI_JOBS_URL: serverOrigin,
        ...(review ? { PI_JOBS_RUN_ID: "manager-review" } : { PI_JOBS_TOKEN: this.#credential }),
      });
      this.#timer(START_TIMEOUT, () => this.#fail(START_ERROR));
      await runInGroup(this.#handle, {
        argv, cwd, env, token, sweepCwd: false, stdio: ["pipe", "pipe", "ignore"],
        onSpawn: child => {
          // RPC is LF-delimited JSON, not terminal output. A Unicode line separator isn't a delimiter.
          let buffer = "";
          child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
            // Idle extensions can still write notifications. Keep framing across chunk and turn boundaries.
            if (this.#closed) return;
            buffer += chunk;
            let end: number;
            while ((end = buffer.indexOf("\n")) >= 0 && !this.#closed) {
              const line = buffer.slice(0, end);
              buffer = buffer.slice(end + 1);
              if (!line.trim()) continue;
              if (line.length > MAX_RECORD) return this.#fail("A Pi response exceeded the stream limit.");
              try {
                const event = record(JSON.parse(line));
                if (!this.#settled) this.#event(event);
                else if (event.type === "extension_ui_request" && typeof event.id === "string") {
                  this.#send({ type: "extension_ui_response", id: event.id, cancelled: true });
                }
              }
              catch { return this.#fail("Pi returned an unreadable RPC event. Check the launcher in Settings."); }
            }
            if (buffer.length > MAX_RECORD) this.#fail("A Pi response exceeded the stream limit.");
          });
          child.stdin!.on("error", () => this.#fail(this.#ready ? EARLY_EXIT : START_ERROR));
          child.stdout!.on("error", () => this.#fail(EARLY_EXIT));
          this.#send({ id: "state", type: "get_state" });
        },
      });
    } catch {
      // Launcher errors can include the command line. Never expose it, stderr or raw RPC packets.
    } finally {
      // Only agent_settled marks success. Slow teardown after that event must not repeat the review.
      if (!this.#settled) this.#error ??= this.#ready ? EARLY_EXIT : START_ERROR;
      this.#closed = true;
      this.#dropSteers();
      clearTimeout(this.#deadline);
      this.#clearQuestions();
      this.#resolve();
    }
  }

  #timer(ms: number, run: () => void) {
    clearTimeout(this.#deadline);
    this.#deadline = setTimeout(run, ms);
    this.#deadline.unref();
  }

  #send(packet: Packet) {
    const stream = this.#handle.child?.stdin;
    if (!stream?.writable) return this.#fail(EARLY_EXIT);
    stream.write(`${JSON.stringify(packet)}\n`);
  }

  #fail(message: string) {
    if (this.#settled) return this.#dispose();
    this.#error = message;
    this.#close();
  }

  #clearQuestions() {
    for (const pending of this.#questions.values()) clearTimeout(pending.timeout);
    this.#questions.clear();
    this.live.question = null;
  }

  #resolve() {
    const error = this.#options.profile && this.#error === START_ERROR
      ? "Pi could not open this agent’s conversation. Check its launcher in Agents."
      : this.#error;
    this.#finish?.({ error, stopped: this.#stopped });
    this.#finish = undefined;
  }

  #dispose() {
    if (this.#closed) return;
    this.#closed = true;
    this.#handle.child?.stdin?.end();
    if (this.#handle.child) this.#timer(3_000, () => terminate(this.#handle, 1_000));
  }

  #close() {
    if (this.#settled) return;
    this.#settled = true;
    clearTimeout(this.#deadline);
    this.#clearQuestions();
    // A steer racing settlement may have landed in an idle Pi queue.
    // Never reuse that process, or it could steer the next owner's prompt.
    const pending = this.#steers.size > 0;
    this.#dropSteers();
    if (!pending && this.#options.keepAlive && !this.#error && !this.#stopped) this.#resolve();
    else this.#dispose();
  }

  stop() {
    if (this.#settled || this.#stopped) return;
    this.#stopped = true;
    this.live.activity = "Stopping";
    if (!this.#process) return this.#dropSteers();
    for (const id of this.#questions.keys()) this.#send({ type: "extension_ui_response", id, cancelled: true });
    this.#clearQuestions();
    this.#send({ type: "abort" });
    this.#close();
    this.#options.onChange();
  }

  answer(id: string, answer: ManagerAnswer) {
    const q = this.live.question;
    if (!q || id !== q.id || this.#settled) throw new HttpError(409, "This question is no longer waiting for an answer.");
    if (!("cancelled" in answer)) {
      if (q.method === "confirm" ? !("confirmed" in answer) : !("value" in answer)) throw new HttpError(400, "Answer the current question.");
      if (q.method === "select" && "value" in answer && !q.options?.includes(answer.value)) {
        const option = this.#questions.get(id)?.customOption;
        if (!option) throw new HttpError(400, "Choose one of the options shown.");
        // ask_user implements a typed choice as select → input. Only forward the owner's text
        // to that exact follow-up, never to a different question or a confirmation.
        this.#custom = { title: q.title, value: answer.value };
        answer = { value: option };
      }
    }
    this.#forget(id);
    this.#send({ type: "extension_ui_response", id, ...answer });
  }

  #forget(id: string) {
    clearTimeout(this.#questions.get(id)?.timeout);
    this.#questions.delete(id);
    this.live.question = this.#questions.values().next().value?.question ?? null;
    this.#options.onChange();
  }

  #dialog(event: Packet) {
    const { id, method, title, message, placeholder, prefill, options, timeout } = event;
    if (method !== "select" && method !== "input" && method !== "confirm" && method !== "editor") return;
    // Display-only requests (e.g. clearing a widget after agent_end) are not
    // another turn. Only a real dialog invalidates the preceding answer.
    this.finalReply = null;
    if (typeof id !== "string" || !id || this.#questions.has(id)) return this.#fail("Pi sent an invalid question.");
    // Don't turn a background check into an open-ended interactive request, or shorten an approval.
    if (this.#options.unattended) {
      this.#send({
        type: "extension_ui_response",
        id,
        ...(method === "confirm" ? { confirmed: false } : { cancelled: true }),
      });
      return;
    }
    if (this.live.review || typeof title !== "string" || this.#questions.size >= 10 || JSON.stringify(event).length > 96_000 ||
        (method === "select" && (!Array.isArray(options) || !options.length || !options.every(v => typeof v === "string")))) {
      this.#send({ type: "extension_ui_response", id, cancelled: true });
      return this.#fail("Pi needs interactive input. Open Job Manager and ask Pi to review the Inbox.");
    }
    // Older pi-shared builds split serialized tool input into multiple yes/no dialogs. A
    // fragment isn't a reviewable action. Never auto-advance a page or approve hidden arguments.
    if (method === "confirm" && typeof message === "string" &&
        /^(?:Review \d+\/\d+ — continue\?$|Confirm pi-jobs: |Reply to this item\?$|Apply this job fix\?$)/.test(title) &&
        /(?:^|\n)\s*\{\s*"(?:action|itemId|runId|runIds|revision|before|changes|instructions|message)"\s*:/.test(message)) {
      this.#send({ type: "extension_ui_response", id, cancelled: true });
      return this.#fail("Pi sent an incomplete approval request. Nothing was approved. Update pi-shared and ask for a new review.");
    }
    const pending = this.#custom;
    if (this.#askUser && method === "input" && pending?.value && (title === pending.title || title.startsWith(pending.title + "\n\n"))) {
      this.#custom = null;
      this.#send({ type: "extension_ui_response", id, value: pending.value });
      return;
    }
    const choices = method === "select" ? options as string[] : undefined;
    const last = choices?.at(-1);
    const customOption = this.#askUser && last && /^✎ Type something else…*$/.test(last) ? last : undefined;
    // Don't rewrite literal instructions, shell commands or submitted replies as Markdown.
    const body = typeof message === "string" ? message : undefined;
    const boundary = body?.search(/\n\n(?:Release instructions|Instructions|Report|Reply|Task|Question):\n/) ?? -1;
    const display = body && boundary >= 0 ? this.#localLinks(body.slice(0, boundary)) + body.slice(boundary)
      : body && this.#localLinks(body);
    const question: ManagerQuestion = {
      id, binding: randomUUID(), method, title, ...(choices && (customOption ? { options: choices.slice(0, -1), allowCustom: true } : { options: choices })),
      ...(display !== undefined && { message: display }), ...(typeof placeholder === "string" && { placeholder }),
      ...(typeof prefill === "string" && { prefill }),
    };
    const expiry = typeof timeout === "number" && timeout > 0 ? setTimeout(() => {
      this.#forget(id);
      this.#send({ type: "extension_ui_response", id, cancelled: true });
    }, timeout).unref() : undefined;
    this.#questions.set(id, { question, customOption, timeout: expiry });
    this.live.question ??= question;
    this.#options.onChange();
  }

  #event(event: Packet) {
    const { onChange, onMessage, review, sessionId } = this.#options;
    switch (event.type) {
      case "response": {
        if (typeof event.id === "string" && event.id.startsWith("steer-")) {
          if ((!event.success || record(event.data).disposition === "handled") && this.#steers.delete(event.id)) {
            this.#options.onNotice?.("Pi didn’t queue your update. Send it again or wait for the reply.");
            this.#publishQueue();
          }
          break;
        }
        if (!event.success) return this.#fail(this.#ready ? "Pi rejected this request. Try again or check the selected model." : START_ERROR);
        if (event.id === "state" && !this.#ready) {
          const state = record(event.data);
          if (review ? !!state.sessionFile : state.sessionId !== sessionId) return this.#fail(START_ERROR);
          // Antigravity runs its own tools outside Pi. --no-tools cannot isolate an unattended turn.
          if (review && record(state.model).provider === "antigravity") {
            return this.#fail("Antigravity manages its own tools. Select another Pi model for automatic reviews.");
          }
          this.#ready = true;
          this.#startPrompt();
        } else if (event.id === this.live.id && record(event.data).disposition === "handled") {
          this.#fail("The prompt did not start a Pi turn.");
        }
        break;
      }
      case "agent_start":
        if (!this.#ready) return this.#fail(START_ERROR);
        clearTimeout(this.#deadline);
        if (review || this.#options.unattended) this.#timer(REVIEW_TIMEOUT, () => this.#fail("The Inbox review timed out."));
        this.#started = true;
        this.#flushSteers();
        break;
      case "message_start": {
        // A successful steer response only means queued. The user message
        // actually entering the session is the delivery signal.
        const msg = record(event.message);
        if (msg.role !== "user" || !this.#steers.size) break;
        const text = Array.isArray(msg.content) ? msg.content.map(part => record(part).text).join("") : msg.content;
        for (const [id, item] of this.#steers) {
          if (item.sent && item.message === text) {
            this.#steers.delete(id);
            this.#publishQueue();
            break;
          }
        }
        break;
      }
      case "message_update": {
        const update = record(event.assistantMessageEvent);
        if (!review && update.type === "text_delta" && typeof update.delta === "string") {
          this.live.text = (this.live.text + update.delta).slice(0, MAX_TEXT);
          onChange();
        }
        break;
      }
      case "message_end": {
        const msg = record(event.message);
        if (msg.role !== "assistant") return;
        this.#providerError = msg.stopReason === "error" || msg.stopReason === "aborted";
        const text = (Array.isArray(msg.content) ? msg.content.map(part => record(part).type === "text" ? record(part).text : "").join("") : "").trim();
        this.live.text = "";
        this.finalReply = null;
        if (text && !this.#providerError) {
          this.#replied = true;
          const reply = this.#localLinks(text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}\n[Reply truncated]` : text);
          if (msg.stopReason !== "toolUse" && !(Array.isArray(msg.content) && msg.content.some(part => record(part).type === "toolCall"))) {
            this.finalReply = reply;
          }
          onMessage(reply);
        }
        onChange();
        break;
      }
      case "tool_execution_start":
        this.finalReply = null;
        if (review) return this.#fail("A review tried to use a tool. Check the configured Pi launcher.");
        if (event.toolName === "ask_user") this.#askUser = record(event.args).allow_custom !== false;
        if (event.toolName === "wait_for_jobs") this.live.waitingSince = Date.now();
        this.live.activity = typeof event.toolName === "string" ? event.toolName.slice(0, 90).replaceAll("_", " ") : "Working";
        onChange();
        break;
      case "tool_execution_end":
        if (event.toolName === "wait_for_jobs") delete this.live.waitingSince;
        if (event.toolName === "update_steps" && !event.isError) {
          const steps = record(record(record(event.result).details).state).steps;
          const title = Array.isArray(steps) && record(steps.find(s => record(s).status === "in_progress")).title;
          if (typeof title === "string") this.live.step = sanitizeText(title, 120);
          else delete this.live.step;
        }
        if (event.toolName === "ask_user") { this.#askUser = false; this.#custom = null; }
        this.live.activity = "Working";
        onChange();
        break;
      case "extension_ui_request":
        return this.#dialog(event);
      case "agent_settled":
        // agent_end alone isn't completion: Pi may still retry or compact.
        if (event.aborted) this.#stopped = true;
        else if (this.#providerError || !this.#replied) this.#error = "Pi couldn't finish its reply. Check model access and try again.";
        this.#close();
        break;
    }
  }
}
