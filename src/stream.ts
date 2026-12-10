import path from "node:path";
import type { StreamProtocol } from "./agents.ts";
import { PI_NEW_SESSION } from "./prompt.ts";

/** One step in an active run or chat turn's live activity feed. */
export interface LiveActivityEntry {
  kind: "tool" | "thought" | "text" | "status" | "phase";
  label: string;
  detail?: string;
  status: "running" | "done" | "error";
  at: string;
}

/** In-memory live progress snapshot for an active run or chat turn. */
export interface LiveStatus {
  phase: string;
  headline: string;
  entries: LiveActivityEntry[];
  preview: string;
  /** Whether `preview` is Markdown (streaming assistant text) or plain terminal output. */
  previewKind: "markdown" | "terminal";
  toolCount: number;
  updatedAt: string;
}

const MAX_ENTRIES = 40;
const MAX_PREVIEW_CHARS = 4_000;
const MAX_LABEL_CHARS = 140;
const MAX_DETAIL_CHARS = 180;
const ACTIONS_FENCE_START = /^```pi-jobs-actions\b/m;

function truncateOneLine(text: string, max: number): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1).trimEnd()}…` : one;
}

/** Shortens paths inside `cwd` to workspace-relative paths for readable activity labels. */
function shortenPath(raw: string, cwd?: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (cwd) {
    const resolvedCwd = path.resolve(cwd);
    const resolved = path.resolve(resolvedCwd, trimmed);
    if (resolved === resolvedCwd) return ".";
    if (resolved.startsWith(resolvedCwd + path.sep)) return resolved.slice(resolvedCwd.length + 1);
  }
  const parts = trimmed.split("/").filter(Boolean);
  if (parts.length > 3) return `…/${parts.slice(-3).join("/")}`;
  return trimmed;
}

function stringField(obj: Record<string, unknown>, ...keys: string[]): string | null {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return null;
}

/** Formats a tool call name + arguments into a crisp human-readable activity label. */
export function formatToolCall(toolName: string, args: unknown, cwd?: string): string {
  const name = toolName.trim() || "tool";
  const lower = name.toLowerCase();
  const input = args && typeof args === "object" && !Array.isArray(args) ? (args as Record<string, unknown>) : {};

  const summary = stringField(input, "toolSummary", "description");
  if (summary && (lower === "bash" || lower === "run_command" || lower === "shell")) {
    return truncateOneLine(summary, MAX_LABEL_CHARS);
  }

  if (lower === "bash" || lower === "run_command" || lower === "shell" || lower === "exec") {
    const cmd = stringField(input, "command", "CommandLine", "cmd");
    if (cmd) {
      const firstLine = cmd.split("\n").find((l) => l.trim())?.trim() ?? cmd;
      return `Running: ${truncateOneLine(firstLine, MAX_LABEL_CHARS - 9)}`;
    }
    return "Running command";
  }

  if (lower === "read" || lower === "read_file" || lower === "view_file") {
    const target = stringField(input, "path", "Path", "file_path", "AbsolutePath");
    return target ? `Reading ${truncateOneLine(shortenPath(target, cwd), MAX_LABEL_CHARS - 8)}` : "Reading file";
  }

  if (lower === "edit" || lower === "edit_file" || lower === "replace_file_content" || lower === "multi_replace_file_content") {
    const target = stringField(input, "path", "Path", "file_path", "TargetFile");
    return target ? `Editing ${truncateOneLine(shortenPath(target, cwd), MAX_LABEL_CHARS - 8)}` : "Editing file";
  }

  if (lower === "write" || lower === "write_file" || lower === "write_to_file") {
    const target = stringField(input, "path", "Path", "file_path", "TargetFile");
    return target ? `Writing ${truncateOneLine(shortenPath(target, cwd), MAX_LABEL_CHARS - 8)}` : "Writing file";
  }

  if (lower === "grep" || lower === "grep_search" || lower === "search" || lower === "ripgrep") {
    const pattern = stringField(input, "pattern", "query", "Query", "regex");
    const target = stringField(input, "path", "SearchPath");
    if (pattern && target) return truncateOneLine(`Searching "${pattern}" in ${shortenPath(target, cwd)}`, MAX_LABEL_CHARS);
    if (pattern) return truncateOneLine(`Searching "${pattern}"`, MAX_LABEL_CHARS);
    return "Searching files";
  }

  if (lower === "find" || lower === "glob" || lower === "find_by_name" || lower === "ls" || lower === "list_dir") {
    const target = stringField(input, "path", "DirectoryPath", "SearchDirectory", "pattern");
    return target ? `Listing ${truncateOneLine(shortenPath(target, cwd), MAX_LABEL_CHARS - 8)}` : "Listing files";
  }

  if (lower === "web_search" || lower === "search_web") {
    const query = stringField(input, "query", "q");
    return query ? truncateOneLine(`Searching web: ${query}`, MAX_LABEL_CHARS) : "Searching the web";
  }

  if (lower === "web_fetch" || lower === "browser_fetch" || lower === "fetch") {
    const url = stringField(input, "url");
    return url ? truncateOneLine(`Fetching ${url}`, MAX_LABEL_CHARS) : `Using ${name}`;
  }

  const argHint =
    stringField(input, "toolSummary", "description", "query", "url", "command") ??
    (() => {
      const p = stringField(input, "path", "file_path");
      return p ? shortenPath(p, cwd) : null;
    })();
  return argHint ? truncateOneLine(`${name}: ${argHint}`, MAX_LABEL_CHARS) : `Using ${name}`;
}

/** Extracts the newest concise heading or readable line from an accumulated thinking stream. */
export function extractThinkingLabel(thinking: string): string | null {
  // Models like Gemini/Antigravity frequently emit bold section headings: **Checking the tests**
  const headings = [...thinking.matchAll(/\*\*([^*\n]{3,110})\*\*/g)];
  if (headings.length > 0) {
    const last = headings.at(-1)![1]!.trim();
    if (last) return truncateOneLine(last, MAX_LABEL_CHARS);
  }
  const lines = thinking
    .split("\n")
    .map((l) => l.replace(/^[#>*\-\d.)\s]+/, "").trim())
    .filter((l) => l.length >= 6);
  const latest = lines.at(-1);
  if (!latest) return null;
  const sentence = latest.split(/(?<=[.!?])\s+/)[0] ?? latest;
  return truncateOneLine(sentence, MAX_LABEL_CHARS);
}

/** Tracks live progress for one running job run or chat turn, independent of agent protocol. */
export class LiveTracker {
  private phase: string;
  private headline: string;
  private entries: LiveActivityEntry[] = [];
  private preview = "";
  private previewKind: "markdown" | "terminal" = "markdown";
  private toolCount = 0;
  private updatedAt: string;
  private readonly openTools = new Map<string, LiveActivityEntry>();
  private activeThought: LiveActivityEntry | null = null;
  private readonly hideActionsFence: boolean;

  constructor(phase: string, headline: string, options: { hideActionsFence?: boolean } = {}) {
    this.phase = phase;
    this.headline = headline;
    this.updatedAt = new Date().toISOString();
    this.hideActionsFence = Boolean(options.hideActionsFence);
  }

  setPhase(phase: string, headline: string, previewKind: "markdown" | "terminal" = "terminal"): void {
    this.closeActiveThought();
    this.phase = phase;
    this.headline = headline;
    this.preview = "";
    this.previewKind = previewKind;
    this.updatedAt = new Date().toISOString();
    this.pushEntry({ kind: "phase", label: headline, status: "done", at: this.updatedAt });
  }

  setHeadline(headline: string): void {
    this.headline = truncateOneLine(headline, MAX_LABEL_CHARS);
    this.updatedAt = new Date().toISOString();
  }

  addStatus(label: string, status: "running" | "done" | "error" = "done", detail?: string): void {
    this.closeActiveThought();
    const clean = truncateOneLine(label, MAX_LABEL_CHARS);
    this.headline = clean;
    this.updatedAt = new Date().toISOString();
    this.pushEntry({
      kind: "status",
      label: clean,
      ...(detail ? { detail: truncateOneLine(detail, MAX_DETAIL_CHARS) } : {}),
      status,
      at: this.updatedAt,
    });
  }

  addCommentary(text: string): void {
    const first = text
      .split("\n")
      .map((l) => l.trim())
      .find(Boolean);
    if (!first) return;
    this.closeActiveThought();
    const clean = truncateOneLine(first, MAX_LABEL_CHARS);
    this.updatedAt = new Date().toISOString();
    this.pushEntry({ kind: "text", label: clean, status: "done", at: this.updatedAt });
  }

  updateThought(label: string): void {
    const clean = truncateOneLine(label, MAX_LABEL_CHARS);
    this.headline = clean;
    this.updatedAt = new Date().toISOString();
    if (this.activeThought) {
      if (this.activeThought.label === clean) return;
      // When a new distinct heading arrives (e.g. Gemini moves from step A to step B), finish the prior thought and start a new row.
      this.activeThought.status = "done";
    }
    const entry: LiveActivityEntry = { kind: "thought", label: clean, status: "running", at: this.updatedAt };
    this.activeThought = entry;
    this.pushEntry(entry);
  }

  closeActiveThought(): void {
    if (this.activeThought) {
      if (this.activeThought.status === "running") this.activeThought.status = "done";
      this.activeThought = null;
    }
  }

  startTool(id: string, label: string): void {
    this.closeActiveThought();
    const clean = truncateOneLine(label, MAX_LABEL_CHARS);
    this.updatedAt = new Date().toISOString();
    const existing = this.openTools.get(id);
    if (existing) {
      existing.label = clean;
      this.headline = clean;
      return;
    }
    this.toolCount++;
    const entry: LiveActivityEntry = { kind: "tool", label: clean, status: "running", at: this.updatedAt };
    this.openTools.set(id, entry);
    this.headline = clean;
    this.pushEntry(entry);
  }

  endTool(id: string, isError: boolean, detail?: string): void {
    this.updatedAt = new Date().toISOString();
    const entry = this.openTools.get(id);
    if (entry) {
      entry.status = isError ? "error" : "done";
      if (detail) entry.detail = truncateOneLine(detail, MAX_DETAIL_CHARS);
      this.openTools.delete(id);
    }
    // If another tool is still running, keep its label as headline; otherwise show thinking/working.
    const stillRunning = [...this.openTools.values()].at(-1);
    if (stillRunning) this.headline = stillRunning.label;
  }

  setMarkdownPreview(text: string): void {
    this.updatedAt = new Date().toISOString();
    this.previewKind = "markdown";
    let body = text;
    if (this.hideActionsFence) {
      const match = ACTIONS_FENCE_START.exec(body);
      if (match) {
        body = body.slice(0, match.index);
        this.headline = "Preparing proposed changes…";
      }
    }
    const trimmed = body.trimEnd();
    this.preview = trimmed.length > MAX_PREVIEW_CHARS ? `…\n${trimmed.slice(-MAX_PREVIEW_CHARS)}` : trimmed;
  }

  appendTerminalText(chunk: string): void {
    if (!chunk) return;
    this.updatedAt = new Date().toISOString();
    this.previewKind = "terminal";
    const combined = this.preview + chunk;
    this.preview = combined.length > MAX_PREVIEW_CHARS ? combined.slice(-MAX_PREVIEW_CHARS) : combined;
    const lines = chunk
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !PI_NEW_SESSION.test(l) && !/^\[pi-jobs [^\]]*\] /.test(l));
    const latest = lines.at(-1);
    if (latest) this.headline = truncateOneLine(latest, MAX_LABEL_CHARS);
  }

  snapshot(): LiveStatus {
    return {
      phase: this.phase,
      headline: this.headline,
      entries: this.entries.map((e) => ({ ...e })),
      preview: this.preview,
      previewKind: this.previewKind,
      toolCount: this.toolCount,
      updatedAt: this.updatedAt,
    };
  }

  private pushEntry(entry: LiveActivityEntry): void {
    this.entries.push(entry);
    if (this.entries.length > MAX_ENTRIES) {
      this.entries = this.entries.slice(-MAX_ENTRIES);
    }
  }
}

export interface StreamParserOptions {
  protocol: StreamProtocol;
  tracker: LiveTracker;
  cwd?: string;
  /** Called with human-readable trace lines (e.g. tool calls) that should be logged as `[pi-jobs ...]` notes. */
  onNote?: (message: string) => void;
  /** Called with verbatim raw text lines when falling back to plain text (non-JSON output). */
  onPlainText?: (text: string) => void;
}

export interface StreamFinalResult {
  /** True when structured JSON events were observed on stdout. */
  structured: boolean;
  /** Final clean assistant reply extracted from JSON events (empty if none or non-JSON). */
  finalText: string;
  /** Non-null when the agent reported an error stopReason or error result in JSON (even if CLI exited 0). */
  errorMessage: string | null;
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (block && typeof block === "object" && (block as { type?: unknown }).type === "text") {
      const text = (block as { text?: unknown }).text;
      if (typeof text === "string" && text) parts.push(text);
    }
  }
  return parts.join("\n");
}

function extractToolErrorDetail(result: unknown): string | undefined {
  if (typeof result === "string" && result.trim()) return result.trim().split("\n")[0];
  if (result && typeof result === "object") {
    const rec = result as Record<string, unknown>;
    const text = extractTextFromContent(rec.content);
    if (text.trim()) return text.trim().split("\n")[0];
    if (typeof rec.error === "string" && rec.error.trim()) return rec.error.trim().split("\n")[0];
  }
  return undefined;
}

/**
 * Parses streaming agent stdout (Pi `--mode json`, Claude Code `--output-format stream-json`, or plain text)
 * into live activity updates while extracting the exact final assistant text and error state.
 * Falls back transparently to plain text if the process emits non-JSON output.
 */
export class StreamParser {
  private readonly protocol: StreamProtocol;
  private readonly tracker: LiveTracker;
  private readonly cwd?: string;
  private readonly onNote?: (message: string) => void;
  private readonly onPlainText?: (text: string) => void;

  private lineBuffer = "";
  private sawJson = false;
  private currentAssistantText = "";
  private currentThinking = "";
  private lastThoughtHeading = "";
  private lastAssistantText = "";
  private lastStopReason: string | null = null;
  private lastErrorMessage: string | null = null;
  private claudeResultText: string | null = null;
  private claudeIsError = false;

  constructor(options: StreamParserOptions) {
    this.protocol = options.protocol;
    this.tracker = options.tracker;
    this.cwd = options.cwd;
    this.onNote = options.onNote;
    this.onPlainText = options.onPlainText;
  }

  pushStdout(chunk: string): void {
    if (this.protocol === "text") {
      this.onPlainText?.(chunk);
      this.tracker.appendTerminalText(chunk);
      return;
    }
    this.lineBuffer += chunk;
    let newlineIndex = this.lineBuffer.indexOf("\n");
    while (newlineIndex !== -1) {
      const line = this.lineBuffer.slice(0, newlineIndex).replace(/\r$/, "");
      this.lineBuffer = this.lineBuffer.slice(newlineIndex + 1);
      this.handleLine(line);
      newlineIndex = this.lineBuffer.indexOf("\n");
    }
  }

  pushStderr(chunk: string): void {
    if (!chunk) return;
    // Stderr is always plain text (warnings, errors, or progress from tools/codex).
    this.onPlainText?.(chunk);
    if (!this.sawJson) {
      this.tracker.appendTerminalText(chunk);
    } else {
      const line = chunk
        .split("\n")
        .map((l) => l.trim())
        .find((l) => l.length > 0 && !PI_NEW_SESSION.test(l));
      if (line && /\b(error|failed|fatal|warning)\b/i.test(line)) {
        this.tracker.addStatus(line, "running");
      }
    }
  }

  finish(): StreamFinalResult {
    if (this.lineBuffer.length > 0) {
      const tail = this.lineBuffer.replace(/\r$/, "");
      this.lineBuffer = "";
      this.handleLine(tail);
    }
    this.tracker.closeActiveThought();

    if (!this.sawJson) {
      return { structured: false, finalText: "", errorMessage: null };
    }

    const finalText = (this.claudeResultText ?? this.lastAssistantText ?? this.currentAssistantText).trim();
    let errorMessage: string | null = null;
    if (this.claudeIsError) {
      errorMessage = this.lastErrorMessage ?? (finalText || "The agent reported an error");
    } else if (this.lastStopReason === "error" || this.lastStopReason === "aborted") {
      errorMessage = this.lastErrorMessage || `Request ${this.lastStopReason}`;
    } else if (this.lastStopReason === "length") {
      errorMessage = "Response was truncated: the model reached its output token limit.";
    }
    return { structured: true, finalText, errorMessage };
  }

  private handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) {
      if (!this.sawJson) this.onPlainText?.(`${line}\n`);
      return;
    }
    if (trimmed.startsWith("{")) {
      try {
        const event = JSON.parse(trimmed) as Record<string, unknown>;
        if (event && typeof event === "object" && typeof event.type === "string") {
          if (this.protocol === "pi-json" && this.handlePiEvent(event)) {
            this.sawJson = true;
            return;
          }
          if (this.protocol === "claude-json" && this.handleClaudeEvent(event)) {
            this.sawJson = true;
            return;
          }
        }
      } catch {
        // Not valid JSON; treat as plain text below.
      }
    }
    this.onPlainText?.(`${line}\n`);
    if (!this.sawJson) {
      this.tracker.appendTerminalText(`${line}\n`);
    }
  }

  private handlePiEvent(event: Record<string, unknown>): boolean {
    const type = event.type as string;
    switch (type) {
      case "session":
      case "session_start":
      case "agent_start":
      case "entry_appended":
      case "queue_update":
      case "session_info_changed":
      case "agent_settled":
        return true;

      case "turn_start":
        this.tracker.setHeadline("Thinking…");
        return true;

      case "turn_end":
      case "agent_end":
        this.tracker.closeActiveThought();
        return true;

      case "message_start": {
        const msg = event.message as Record<string, unknown> | undefined;
        if (msg?.role === "assistant") {
          this.currentAssistantText = "";
          this.currentThinking = "";
          this.lastThoughtHeading = "";
        }
        return true;
      }

      case "message_update": {
        const sub = event.assistantMessageEvent as Record<string, unknown> | undefined;
        if (!sub || typeof sub.type !== "string") return true;
        switch (sub.type) {
          case "thinking_start":
            this.currentThinking = "";
            this.lastThoughtHeading = "";
            this.tracker.updateThought("Thinking…");
            break;
          case "thinking_delta": {
            const delta = typeof sub.delta === "string" ? sub.delta : "";
            if (delta) {
              this.currentThinking += delta;
              const label = extractThinkingLabel(this.currentThinking);
              if (label && label !== this.lastThoughtHeading) {
                this.lastThoughtHeading = label;
                this.tracker.updateThought(label);
              }
            }
            break;
          }
          case "thinking_end":
            this.tracker.closeActiveThought();
            break;
          case "text_start":
            this.tracker.closeActiveThought();
            break;
          case "text_delta": {
            const delta = typeof sub.delta === "string" ? sub.delta : "";
            if (delta) {
              this.currentAssistantText += delta;
              this.tracker.setHeadline("Writing response…");
              this.tracker.setMarkdownPreview(this.currentAssistantText);
            }
            break;
          }
          case "toolcall_start": {
            const toolName = typeof sub.toolName === "string" ? sub.toolName : null;
            if (toolName) this.tracker.setHeadline(`Preparing ${toolName}…`);
            break;
          }
          default:
            break;
        }
        return true;
      }

      case "message_end": {
        const msg = event.message as Record<string, unknown> | undefined;
        if (msg?.role === "assistant") {
          this.tracker.closeActiveThought();
          const stopReason = typeof msg.stopReason === "string" ? msg.stopReason : null;
          this.lastStopReason = stopReason;
          if (typeof msg.errorMessage === "string" && msg.errorMessage.trim()) {
            this.lastErrorMessage = msg.errorMessage.trim();
          }
          const fullText = extractTextFromContent(msg.content) || this.currentAssistantText;
          if (fullText.trim()) {
            this.lastAssistantText = fullText;
            if (stopReason === "toolUse") {
              this.tracker.addCommentary(fullText);
              this.onNote?.(`Agent: ${truncateOneLine(fullText.split("\n").find((l) => l.trim()) ?? fullText, MAX_LABEL_CHARS)}`);
            } else {
              this.tracker.setMarkdownPreview(fullText);
            }
          }
        }
        return true;
      }

      case "tool_execution_start": {
        const id = typeof event.toolCallId === "string" ? event.toolCallId : `tool-${Date.now()}`;
        const name = typeof event.toolName === "string" ? event.toolName : "tool";
        const label = formatToolCall(name, event.args, this.cwd);
        this.tracker.startTool(id, label);
        this.onNote?.(`→ ${label}`);
        return true;
      }

      case "tool_execution_update":
        return true;

      case "tool_execution_end": {
        const id = typeof event.toolCallId === "string" ? event.toolCallId : "";
        const isError = Boolean(event.isError);
        const detail = isError ? extractToolErrorDetail(event.result) : undefined;
        this.tracker.endTool(id, isError, detail);
        if (isError) {
          const name = typeof event.toolName === "string" ? event.toolName : "tool";
          this.onNote?.(`✗ ${name} failed${detail ? `: ${truncateOneLine(detail, MAX_DETAIL_CHARS)}` : ""}`);
        }
        return true;
      }

      case "auto_retry_start": {
        const attempt = typeof event.attempt === "number" ? ` (attempt ${event.attempt})` : "";
        const msg = `Retrying after provider error${attempt}…`;
        this.tracker.addStatus(msg, "running");
        this.onNote?.(msg);
        return true;
      }

      case "auto_retry_end":
        return true;

      case "compaction_start":
        this.tracker.addStatus("Compacting conversation context…", "running");
        this.onNote?.("Compacting conversation context…");
        return true;

      case "compaction_end":
        this.tracker.addStatus("Compacted conversation context", "done");
        return true;

      default:
        // Recognize other Pi session events without dumping raw JSON to logs.
        return typeof event.type === "string" && /^[a-z]+(?:_[a-z]+)*$/.test(event.type);
    }
  }

  private handleClaudeEvent(event: Record<string, unknown>): boolean {
    const type = event.type as string;
    switch (type) {
      case "system": {
        const subtype = typeof event.subtype === "string" ? event.subtype : "";
        if (subtype === "init") {
          const model = typeof event.model === "string" ? event.model : null;
          this.tracker.setHeadline(model ? `Starting (${model})…` : "Thinking…");
        }
        return true;
      }

      case "assistant": {
        const msg = event.message as Record<string, unknown> | undefined;
        const content = Array.isArray(msg?.content) ? (msg.content as Record<string, unknown>[]) : [];
        let turnText = "";
        let hasToolUse = false;
        for (const block of content) {
          if (!block || typeof block !== "object") continue;
          if (block.type === "thinking" && typeof block.thinking === "string") {
            const label = extractThinkingLabel(block.thinking);
            if (label) this.tracker.updateThought(label);
          } else if (block.type === "text" && typeof block.text === "string") {
            turnText += (turnText ? "\n" : "") + block.text;
          } else if (block.type === "tool_use") {
            hasToolUse = true;
            const id = typeof block.id === "string" ? block.id : `tool-${Date.now()}`;
            const name = typeof block.name === "string" ? block.name : "tool";
            const label = formatToolCall(name, block.input, this.cwd);
            this.tracker.startTool(id, label);
            this.onNote?.(`→ ${label}`);
          }
        }
        if (turnText.trim()) {
          this.lastAssistantText = turnText;
          if (hasToolUse) {
            this.tracker.addCommentary(turnText);
            this.onNote?.(`Agent: ${truncateOneLine(turnText.split("\n").find((l) => l.trim()) ?? turnText, MAX_LABEL_CHARS)}`);
          } else {
            this.tracker.setHeadline("Writing response…");
            this.tracker.setMarkdownPreview(turnText);
          }
        }
        return true;
      }

      case "user": {
        const msg = event.message as Record<string, unknown> | undefined;
        const content = Array.isArray(msg?.content) ? (msg.content as Record<string, unknown>[]) : [];
        for (const block of content) {
          if (!block || typeof block !== "object" || block.type !== "tool_result") continue;
          const id = typeof block.tool_use_id === "string" ? block.tool_use_id : "";
          const isError = Boolean(block.is_error);
          const detail = isError ? extractToolErrorDetail(block.content) : undefined;
          this.tracker.endTool(id, isError, detail);
        }
        return true;
      }

      case "result": {
        this.tracker.closeActiveThought();
        if (typeof event.result === "string") {
          this.claudeResultText = event.result;
          if (event.result.trim()) this.tracker.setMarkdownPreview(event.result);
        }
        if (event.is_error === true || (typeof event.subtype === "string" && event.subtype.startsWith("error"))) {
          this.claudeIsError = true;
          if (typeof event.result === "string" && event.result.trim()) {
            this.lastErrorMessage = event.result.trim();
          } else if (Array.isArray(event.errors) && typeof event.errors[0] === "string") {
            this.lastErrorMessage = event.errors[0];
          }
        }
        return true;
      }

      case "stream_event":
        return true;

      default:
        return false;
    }
  }
}
