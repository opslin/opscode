// Session protocol shared by the runtime (server), main (Node client) and,
// mirrored by hand in src/renderer/rpc.js, the renderer (browser client).

import { APP_HOST, APP_SCHEME, type ThemeSource } from "./ipc";

/** WebSocket path of the session endpoint. */
export const SESSION_PATH = "/session/v1";
/** Subprotocol every client offers; the server echoes only this one. */
export const SUBPROTOCOL = "opscode.session.v1";
/** Browser clients cannot set headers, so they carry the token as a subprotocol. */
export const BEARER_PREFIX = "base64url.bearer.";

/** Bumped on breaking protocol changes. */
export const PROTOCOL_REVISION = 1;
/** Oldest client revision this runtime still accepts. */
export const MIN_CLIENT_REVISION = 1;
/** Largest accepted frame, in bytes. */
export const MAX_FRAME_BYTES = 2 * 1024 * 1024;

/**
 * Browser origins allowed to open a session. Node clients send no Origin.
 * (The researched runtime authorized on the token alone; we also pin Origin.)
 */
export const ALLOWED_ORIGINS: readonly string[] = [`${APP_SCHEME}://${APP_HOST}`];

/** Line the runtime prints on stdout once it is listening. */
export const READY_LINE = "OPSCODE_RUNTIME_READY";

/** JSON-RPC-style error codes. */
export const ErrorCode = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL: -32603,
  HELLO_REQUIRED: -32002,
  CLIENT_TOO_OLD: -32003,
  /** Unknown workspace / terminal / turn, or a missing file. */
  NOT_FOUND: -32004,
  /** Path outside the project (incl. via symlink) or a protected path such as .git. */
  FORBIDDEN: -32005,
  /** Conflicting state, e.g. a turn is already running in this project. */
  CONFLICT: -32009,
  /** A resource cap was hit (e.g. too many terminals). */
  RESOURCE_LIMIT: -32010,
  /** Filesystem failure (permissions, disk full, ...); data.errno has the code. */
  IO_ERROR: -32011,
} as const;

/** Hard caps on payloads and resources. */
export const LIMITS = {
  PATH_MAX_CHARS: 4096,
  FS_LIST_MAX_ENTRIES: 5000,
  /** Largest file read/write per call; base64 of this still fits a 2 MiB frame. */
  FS_IO_MAX_BYTES: 1024 * 1024,
  TERM_MAX_OPEN: 32,
  TERM_WRITE_MAX_CHARS: 64 * 1024,
  TERM_SCROLLBACK_CHARS: 256 * 1024,
  TURN_TEXT_MAX_CHARS: 100_000,
  TURN_HISTORY_MAX_MESSAGES: 200,
  /** A saved voice conversation keeps this many lines (spoken lines count one each). */
  VOICE_RECORD_MAX_MESSAGES: 4000,
} as const;

/** A project folder the user added. `path` is stored fully resolved (realpath). */
export interface Workspace {
  id: string;
  name: string;
  path: string;
  added_at: string;
}

export type FsEntryKind = "file" | "dir" | "symlink" | "other";

export interface FsEntry {
  name: string;
  kind: FsEntryKind;
  size: number;
  mtime: string;
}

export type TurnEventType =
  | "started"
  | "delta"
  | "completed"
  | "interrupted"
  | "failed"
  | "tool_start"
  | "tool_end"
  | "approval_request"
  | "approval_resolved"
  | "question"
  | "question_answered"
  | "plan"
  | "check"
  | "route"
  | "handoff";

/** A turn that started on a different engine than the chat's last one: what the new engine was given. */
export interface HandoffInfo {
  /** full = the whole task record; update = only what happened since this engine's own last turn. */
  kind: "full" | "update";
  from: string;
  to: string;
  /** Estimated size of what was handed over. */
  tokens: number;
  /** inject = Codex history items; message = in the first message of the turn. */
  via: "inject" | "message";
  /** Set when Opscode moved the chat because the other engine ran out of its plan limit (H4). */
  reason?: "limit" | "context";
  /** reason "context": how many tokens the old session had. */
  context?: number;
}

/** A card with more than one way to say yes (for example where a skill is installed). */
export interface ApprovalChoice {
  id: string;
  label: string;
  hint?: string;
}

export type ToolStatus = "awaiting_approval" | "awaiting_answer" | "running" | "done" | "error" | "denied";

/** One option of a question card. */
export interface AskOption {
  label: string;
  description?: string;
}

/** One question on a question card (an agent asking the person to choose). */
export interface AskQuestion {
  id: string;
  /** A short title chip, e.g. "Deploy". */
  header?: string;
  question: string;
  options: AskOption[];
  /** Several options may be picked. */
  multi?: boolean;
}

/** The person's answer to one question: the labels picked and/or their own words. */
export interface AskAnswer {
  id: string;
  picks: string[];
  other?: string;
}

/** Limits for question cards (what an agent may ask at once). */
export const ASK_LIMITS = { QUESTIONS: 4, OPTIONS: 4, LABEL: 120, DESCRIPTION: 300, QUESTION: 600, HEADER: 40, OTHER: 4000 } as const;

/** One ordered piece of an assistant reply: prose or a tool call. */
export type MessagePart =
  | { kind: "text"; text: string }
  | {
      kind: "tool";
      call_id: string;
      tool: string;
      /** One-line description, e.g. the path or command. */
      summary: string;
      /** Longer preview shown for approval (command text, file head). */
      detail?: string;
      status: ToolStatus;
      output?: string;
      /** Set while the person is asked about creating a new git branch. */
      branch?: { names: string[]; current: string };
      /** Set while the person is asked to pick one of several ways to say yes. */
      choices?: ApprovalChoice[];
      permission?: PermissionOffer;
      /** A question card: what the agent asked, and (once answered) what the person chose. */
      questions?: AskQuestion[];
      answers?: AskAnswer[];
      skipped?: boolean;
    }
  | {
      /** "Check before done": what Opscode found when the reply ended (a failing command, a screen never looked at, an APK without .env, "tested" with nothing run). */
      kind: "check";
      items: { level: "fail" | "warn"; text: string; code?: string }[];
      /** A second model (the other family) reviews the finished work: running, then done (count = findings shown) or failed. */
      review?: { state: "running" | "done" | "failed"; by: string; count?: number; note?: string };
    }
  | {
      /** Auto model: which model this reply ran on and why (a chip on the reply). */
      kind: "route";
      role: "plan" | "build" | "chore" | "fix";
      tier: "fast" | "base" | "frontier" | "opus";
      engine: string;
      model?: string;
      effort?: string;
      reasons: string[];
      /** The model or engine changed for this reply (what it was before). */
      from?: { engine?: string; model?: string };
      /** The switch went through a fresh session with the hand-off pack (the chat was big). */
      fresh?: boolean;
      note?: string;
      /** For a fix: the plan step it is on, and whether advice was asked for it (a stuck fix). */
      step?: string;
      advice?: boolean;
      /** The person's own model rule that chose this model; off after "Not for this". */
      rule?: { id: string; label: string; off?: boolean };
    }
  | {
      /** The engine's plan as a checklist (live, and kept in the chat). */
      kind: "plan";
      steps: { step: string; status: "pending" | "in_progress" | "done"; size?: "hard" | "normal" | "chore"; done_when?: string; risks?: string[] }[];
      by?: string;
      /** Asks of the person's message that look missing from the plan (a local guess). */
      missing?: string[];
    };

export interface PermissionOffer {
  target: "command" | "tool";
  pattern: string[];
  label: string;
  suggested: boolean;
}

export interface PermissionRule {
  id: string;
  pattern: string[];
  target: "command" | "tool" | "deploy" | "server";
  decision: "allow" | "ask" | "forbid";
  scope: string;
  source: string;
  match: string[];
  not_match: string[];
  created: string;
  last_used: string | null;
  uses: number;
  expires?: string;
}

/** Broadcast as the `turn.event` notification. `seq` orders events within a turn. */
export interface TurnEvent {
  turn_id: string;
  chat_id: string;
  workspace_id: string;
  seq: number;
  type: TurnEventType;
  engine?: string;
  text?: string;
  error?: string;
  /** tool_start / tool_end / approval_*: */
  call_id?: string;
  tool?: string;
  summary?: string;
  detail?: string;
  /** approval_request: this is a question about creating a new git branch. */
  branch?: { names: string[]; current: string };
  /** approval_request: the card offers these ways to say yes. */
  choices?: ApprovalChoice[];
  permission?: PermissionOffer;
  /** plan: the checklist so far. */
  plan?: Extract<MessagePart, { kind: "plan" }>;
  /** check: what the done check found. */
  check?: Extract<MessagePart, { kind: "check" }>;
  /** route: which model this reply runs on and why (Auto). */
  route?: Extract<MessagePart, { kind: "route" }>;
  /** question / question_answered: */
  questions?: AskQuestion[];
  answers?: AskAnswer[];
  skipped?: boolean;
  output?: string;
  is_error?: boolean;
  approved?: boolean;
  /** handoff: */
  handoff?: HandoffInfo;
}

export interface ChatMessage {
  /** Context delivered with this message, kept out of the visible chat text. */
  reminder?: string;
  role: "user" | "assistant";
  text: string;
  turn_id: string;
  status: "complete" | "streaming" | "interrupted" | "failed";
  /** Idempotency metadata for a remotely submitted user message. */
  request_id?: string;
  request_hash?: string;
  /** Assistant messages only: text and tool calls in order. `text` is the prose joined. */
  parts?: MessagePart[];
  /** Set when status is "failed". */
  error?: string;
  /** Assistant messages only: this turn took over from another engine. */
  handoff?: HandoffInfo;
  /** A user-role line the runtime wrote (a Chief's chat update), not the person's words. */
  event?: boolean;
  /**
   * Voice mode: this line was spoken (or typed in voice mode) and is shown in the chat only. No engine ever reads it as history
   * (workers get the clean English brief instead). lang is what the words are written in. live: still being heard or said.
   */
  voice?: { lang: "hi" | "en" | "mix"; typed?: boolean; live?: boolean };
  /** Voice mode: a worker started here (shown as a box; the worker has its own chat). Display only, like `voice`. */
  worker?: { id: string; chat_id: string; title: string };
  /** User messages: what the person attached (paths inside the project), shown as thumbnails and chips. */
  attachments?: { path: string; name: string; kind: "image" | "file" | "folder"; files?: number; ref?: boolean }[];
}

export type ProviderId = "anthropic" | "openai";

/** What the renderer may know about a provider. The key itself never leaves the runtime. */
export interface ProviderInfo {
  id: ProviderId;
  label: string;
  configured: boolean;
  /** Last 4 characters of the key, for recognition only. */
  key_hint: string;
  base_url: string;
  default_base_url: string;
  model: string;
  active: boolean;
}

export type RequestId = number | string;

export interface RpcRequest {
  id: RequestId;
  method: string;
  params?: unknown;
}

export interface RpcError {
  code: number;
  message: string;
  data?: unknown;
}

export interface RpcResponse {
  /** null only when the request was unreadable (parse error / bad envelope). */
  id: RequestId | null;
  result?: unknown;
  error?: RpcError;
}

/** Server -> client push (no id). */
export interface RpcNotification {
  method: string;
  params?: unknown;
}

/** Written by main to the runtime's fd 3 as one JSON line. */
export interface Bootstrap {
  host: string;
  port: number;
  token: string;
  stateDir: string;
  appVersion: string;
  shipKey?: string;
  shipStartup?: boolean;
  /** The runtime exits if this process goes away (no orphans). */
  parentPid: number;
}

/** Result of runtime.hello. */
export interface Hello {
  version: string;
  protocol_revision: number;
  min_client_revision: number;
  capabilities: string[];
  session_id: string;
}

/** Runtime-owned user settings (persisted in the state dir). */
export interface Settings {
  display_name: string;
  theme: ThemeSource;
  keep_awake: boolean;
  text_size: "small" | "default" | "large";
  density: "comfortable" | "compact";
  /** When off, no notes are read into chats and agents cannot save notes. */
  memory_enabled: boolean;
  /** Claude Code and Codex chats: past this many tokens of context, the next message starts a fresh engine session with a short hand-off. 0 = off. */
  fresh_session_tokens: number;
  /** Codex: the most tokens one tool output may add to the context (a huge output is cut). 0 = Codex's own default. */
  tool_output_tokens: number;
  /** After a reply that ended with plan steps still open, Opscode asks the engine to continue, at most this many times per message of the person (0 = off). */
  auto_continue: number;
  /** Models may search the web and read pages (web_search, web_read) through Firecrawl or TinyFish, when one is connected. */
  web_research: boolean;
  /** A second model from the other family reviews finished work: off, auto (chats with Auto model, changes of 40+ lines or a hard area) or always. */
  second_review: "off" | "auto" | "always";
  /** When a reply ends, Opscode checks for proof (failing commands, screens never looked at, APKs without .env) and shows a card if something is missing. */
  done_check: boolean;
  /** Voice mode says back what it understood, and waits for yes, before starting a worker on more than a small change. */
  voice_say_back: boolean;
  /** Permission mode a new chat starts in. */
  default_mode: PermissionMode;
  /** Voice input language (BCP-47, e.g. "en-IN"), or "auto" = detect the spoken language. */
  voice_locale: string;
  /** Voice mode keeps listening while another app is in front (off: it pauses until you come back). */
  voice_background: boolean;
  /** Voice mode ignores voices that are not yours, once you have recorded your voiceprint. */
  voice_only_me: boolean;
  /** How sure a voice must be to count as yours. */
  voice_strictness: "loose" | "normal" | "strict";
  /** Voice Mode speaking engine and its Sarvam voice. Local read-aloud callers keep their own voice. */
  tts_engine: "local" | "sarvam";
  sarvam_voice: string;
  /** Speech output language. Auto follows the reply; hinglish uses Hindi with English software terms. */
  tts_locale: string;
  tts_voice: string;
  tts_speed: number;
  /** Voice mode: what the front agent runs on ("" = the chat's own engine), and how long a pause ends what you said. */
  voice_brain_engine: string;
  voice_brain_model: string;
  voice_brain_effort: string;
  voice_end_ms: number;
  /** Voice mode: the agent's voice ("" = the read-aloud voice), its speed (0.8–1.4) and pitch in semitones (-4..4). */
  voice_tts_voice: string;
  voice_tts_speed: number;
  voice_tts_pitch: number;
  /** The Upgrade chat's engine, model and effort ("" engine = auto: Claude Code with Opus when installed, else the default engine). */
  upgrade_engine: string;
  upgrade_model: string;
  upgrade_effort: string;
}

export const DEFAULT_SETTINGS: Settings = {
  display_name: "",
  theme: "system",
  keep_awake: false,
  text_size: "default",
  density: "comfortable",
  memory_enabled: true,
  fresh_session_tokens: 100_000,
  tool_output_tokens: 8_000,
  auto_continue: 2,
  done_check: true,
  voice_say_back: true,
  second_review: "auto",
  web_research: true,
  default_mode: "auto",
  voice_locale: "auto",
  voice_background: false,
  voice_only_me: true,
  voice_strictness: "normal",
  tts_engine: "local",
  sarvam_voice: "shubh_enhi_companion",
  tts_locale: "en",
  tts_voice: "auto",
  tts_speed: 1,
  voice_brain_engine: "",
  voice_brain_model: "",
  voice_brain_effort: "",
  voice_end_ms: 1100,
  voice_tts_voice: "",
  voice_tts_speed: 1,
  voice_tts_pitch: 0,
  upgrade_engine: "",
  upgrade_model: "",
  upgrade_effort: "",
};

/**
 * What an agent may do without asking:
 *   read        - look around only; no edits, commands or MCP tools
 *   supervised  - edits, commands and MCP tools each ask first
 *   auto_edits  - file edits go ahead; commands and MCP tools ask
 *   auto        - edits and almost every command go ahead; only risky ones ask (delete, migrate, push, deploy, ...)
 *   full        - everything goes ahead (still inside the project folder)
 */
export type PermissionMode = "read" | "supervised" | "auto_edits" | "auto" | "full";
export const PERMISSION_MODES: readonly PermissionMode[] = ["read", "supervised", "auto_edits", "auto", "full"];

/** Coding agents that run on this computer with the person's own sign-in. Antigravity and Qoder speak ACP (Agent Client Protocol). */
export type AcpEngineId = "antigravity" | "qoder";
export type AgentEngineId = "claude-code" | "codex" | AcpEngineId;
export const AGENT_ENGINES: readonly AgentEngineId[] = ["claude-code", "codex", "antigravity", "qoder"];
export const isAgentEngine = (e: unknown): e is AgentEngineId => (AGENT_ENGINES as readonly unknown[]).includes(e);
export const isAcpEngine = (e: unknown): e is AcpEngineId => e === "antigravity" || e === "qoder";

export interface ChatUsage {
  input_tokens: number;
  output_tokens: number;
  cached_tokens: number;
  /** Tokens written to the provider's cache so far (already inside input_tokens). Claude Code reports it; Codex does not. */
  cache_write?: number;
  /** Tokens in the model's context after the last request, and the window size, when the engine says. */
  context_tokens?: number;
  context_window?: number;
  /** When the engine last reported, the model it named, and the tokens it read or wrote to its prompt cache then. */
  reported_at?: string;
  model?: string;
  cache_tokens?: number;
}
/** An MCP server the engine itself loaded for this chat, as it reported at session start. */
export interface ChatConnector { name: string; status: string }
export interface ChatMeta {
  id: string;
  workspace_id: string;
  title: string;
  mode: PermissionMode;
  created_at: string;
  updated_at: string;
  /** Idempotency metadata for a remotely created conversation. */
  creation_request_id?: string;
  creation_request_hash?: string;
  /** Which engine answers: "api" (a provider key), "claude-code", "codex", "antigravity" or "qoder". Absent = "api". */
  engine?: "api" | AgentEngineId;
  model?: string;
  effort?: string;
  /** Auto model: on when set. level = how much to spend (max / balanced / saver); the person's own model pick turns it off. */
  auto?: { level: "max" | "balanced" | "saver"; codex_for_build?: boolean; last_tier?: "fast" | "base" | "frontier" | "opus" };
  /** The engine's own session/thread id, to resume its context. */
  engine_session?: string;
  /** Set when a plan or fix turn passed its context budget: the next message on that engine starts a fresh session. */
  fresh_next?: { engine: string; context: number };
  /** The version of the project brain this chat was last given (a changed rules file is sent once). */
  brain?: string;
  /** Lessons already sent in this chat, also across runtime restarts. */
  lessons_given?: string[];
  /** Each engine's own session in this chat, kept when the chat moves to another engine, so coming back resumes it. */
  engine_sessions?: Partial<Record<AgentEngineId, string>>;
  /** The account each engine runs on in this chat ("default" = the Mac's own sign-in), set on the first message and kept. */
  accounts?: Partial<Record<AgentEngineId, string>>;
  /** Running totals for this chat (engines that report them). */
  usage?: ChatUsage;
  /** MCP servers the engine loaded (Claude Code reports these at session start). */
  connectors?: ChatConnector[];
  /** Set when an automation run started this chat for one of its steps. */
  origin?: { automation: string; run_id: string; step: string };
  /** Set on a Chief's own chat (role "home") and on the worker chats it starts. */
  chief?: { id: string; role: "home" | "build" | "review" | "check"; item_id?: string };
  /** Set on the hidden read-only chat a second-model review runs in (never listed; removed when the review ends). */
  review?: { of: string };
  /** Set on the hidden chat a voice agent talks in (never listed; removed when the voice session ends). */
  voice?: { session: string };
  /** Set on a chat that holds a saved voice conversation (listed like any chat, with a voice icon; voice mode can continue in it). */
  voice_record?: { sessions: number };
  /** Set on the Upgrade chat (one per day, in Opscode's own project): it opened with that day's report (docs/self-improve-plan.md, part 3). */
  upgrade?: { day: string };
}

export type NoteState = "kept" | "draft";
/** rule: always followed; taste: the person's style; decision; howto: steps (a server login); fact. */
export type NoteKind = "rule" | "taste" | "decision" | "howto" | "fact";
export const NOTE_KINDS: NoteKind[] = ["rule", "taste", "decision", "howto", "fact"];
/** A remembered fact. scope is "global" or a workspace id. */
export interface Note {
  id: string;
  title: string;
  body: string;
  scope: string;
  state: NoteState;
  pinned: boolean;
  created_at: string;
  updated_at: string;
  kind?: NoteKind;
  /** Who wrote it: the person, or learned from a chat (a draft until the person keeps it). */
  source?: { by: "you" | "chat"; chat_id?: string };
  /** When the person last confirmed it is still true (new notes: their creation). */
  checked_at?: string;
}

export type SkillScope = "user" | "project" | "plugin";
export interface SkillInfo {
  name: string;
  description: string;
  scope: SkillScope;
  /** Plugin name, for scope "plugin". */
  plugin?: string;
}

export interface PluginInfo {
  id: string;
  name: string;
  description: string;
  version: string;
  enabled: boolean;
  /** Where it was installed from (a folder path). */
  source: string;
  skills: string[];
  mcp_servers: string[];
}

export interface MarketplaceInfo {
  id: string;
  name: string;
  path: string;
  plugins: { name: string; description: string; installed: boolean; path: string }[];
  error?: string;
}

/** What a folder would bring in, shown before anything is installed. */
export interface FolderPreview {
  kind: "plugin" | "marketplace" | "skills";
  name: string;
  description: string;
  version: string;
  skills: { name: string; description: string }[];
  /** MCP servers a plugin would add; "command" runs code on this computer. */
  mcp_servers: { name: string; transport: "stdio" | "http"; target: string }[];
  plugins: { name: string; description: string }[];
  warnings: string[];
}

export type McpState = "off" | "connecting" | "ready" | "error";
export interface McpServerInfo {
  id: string;
  name: string;
  transport: "stdio" | "http";
  /** Display form: the command line or the URL (no secrets are stored). */
  target: string;
  enabled: boolean;
  /** Set when a plugin owns this server (change it by changing the plugin). */
  plugin?: string;
  state: McpState;
  error?: string;
  tools: { name: string; description: string }[];
  /** Names of the keys it was given (environment variables or HTTP headers). Values never leave the runtime. */
  secrets?: string[];
  /** Where it came from: "Claude Code", "Codex", "Cursor" (imported) or a catalog id. */
  source?: string;
  catalog?: string;
  /** How many of its tools models may use (the rest are hidden: dozens of tools cost tokens, and some spend money). */
  models_see?: number;
  /** research = the default list of its catalog entry; all = every tool (except money tools). */
  models_mode?: "research" | "all";
  /** Its last error looks like a missing or wrong key. */
  needs_key?: boolean;
  /** The server sits behind a browser sign-in. */
  auth?: "oauth";
  /** auth "oauth": a sign-in is stored, and whether one is waiting for the browser right now. */
  signed_in?: boolean;
  signing_in?: boolean;
  /** When the stored sign-in runs out (it is renewed by itself when the service allows). */
  expires_at?: string;
  /** Who is signed in (an email or user name), when the service says. */
  account?: string;
  /** The server said "sign in first" and there is no sign-in yet. */
  needs_signin?: boolean;
}

// ---- daily report "What Opscode missed today" (docs/self-improve-plan.md part 2; built in src/runtime/report.ts) ----

/** One day's numbers. null = no data for it (voice errors and crashes come from the journal only). */
export interface ReportDayMetrics {
  date: string;
  turns: { total: number; complete: number; failed: number; interrupted: number; step_limit: number };
  repeats: number;
  recall_complaints: number;
  /** Finished turns whose proof check found something; unproven_red: with at least one red item. */
  unproven: number;
  unproven_red: number;
  failing_commands: number;
  command_loops: number;
  commands_run: number;
  workers_stopped: number;
  voice_errors: number | null;
  crashes: number | null;
  avg_wait_ms: number | null;
  /** 0-100 (formula in report.ts qualityScore); null on a day with no turns. */
  score: number | null;
}
export type ReportProblemKind = "turn" | "proof" | "proof_review" | "command" | "repeat" | "recall" | "voice" | "worker" | "crash" | "upgrade";
/** A real example of a problem: where it happened and the exact short line. chat_id links to the chat (absent when unknown). */
export interface ReportExample { chat_id?: string; chat_title: string; project: string; at: string; line: string }
export interface ReportProblemGroup {
  id: string;
  kind: ReportProblemKind;
  title: string;
  count: number;
  /** In how many chats it happened. */
  chats: number;
  level: "high" | "medium" | "low";
  files?: string[];
  examples: ReportExample[];
}
export interface ReportAiItem { problem: string; cause: string; fix: string; group?: string }
export interface ReportAiSummary { items: ReportAiItem[]; by?: string; error?: string }
export interface DailyReport {
  date: string;
  generated_at: string;
  today: ReportDayMetrics;
  /** Averages over the previous 7 days that had turns (days = how many). */
  prev7: { days: number; avg: Omit<ReportDayMetrics, "date"> };
  /** Ranked by count, at most 10. */
  groups: ReportProblemGroup[];
  sources: { journal_days: number; used: Partial<Record<string, "journal" | "rebuilt" | "mixed" | "none">>; rechecked: number; undated: number; notes: string[] };
  records?: {
    tokens: Record<string, { fresh: number; cache_read: number; cache_write: number }>;
    handoffs: { switches: number; questions: number; quoted: number; escalated: number; not_found: number };
    approvals: { total: number; voice: number; median_seconds: number | null; repeated: { prefix: string; count: number }[] };
    ignored_voice: { count: number; score: number | null; threshold: number | null; false_rejects: number };
    timing: { first_ms: number | null; longest_gap_ms: number | null };
    skills: { name: string; used: number; checked: number; passed: number }[];
    /** Tokens by model and Auto level, biggest first; role and reason: what most of those tokens were for. */
    models?: { model: string; level?: string; tokens: number; turns: number; role?: string; reason?: string }[];
    search: { used: number; saved_tokens: number };
  };
  ai?: ReportAiSummary;
}
/** report.today { ai? } and report.day { date?: "YYYY-MM-DD", ai? } return this: the JSON and a short markdown version for a chat. */
export interface ReportResult { report: DailyReport; markdown: string }

// Learned lessons: lessons.list { workspace_id? }, lessons.delete { id }, lessons.reflect { workspace_id? }.
export type LessonKind = "env" | "taste" | "avoid" | "permission" | "model";
export interface Lesson {
  id: string;
  text: string;
  kind: LessonKind;
  workspaces: string[];
  all: boolean;
  example: { chat_id: string; at: string };
  seen: number;
  used: number;
  helped: number;
  hurt: number;
  created: string;
  last_used: string | null;
}
