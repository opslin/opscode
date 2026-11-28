// The journal's shape (docs/self-improve-plan.md, part 1), shared by the writer (journal.ts) and the daily report (report.ts).
// One JSON object per line in runtime/journal/YYYY-MM-DD.jsonl (local date), kept 30 days. Written with no AI.

export type JournalKind =
  | "lesson"
  | "approval"
  | "turn"          // a turn ended
  | "proof"         // doneCheck result for a reply
  | "command"       // a failing command, or a loop (same failing command 3+ times)
  | "repeat"        // the person had to say the same thing again
  | "recall"        // memory notes recalled for a message, or the person said "I told you before"
  | "voice"         // voice-mode events worth counting
  | "worker"        // voice-agent worker events (auto-continue, auto-verify, blocked, long approval wait)
  | "crash"         // runtime fatal, window error, helper exit
  | "upgrade"       // self-upgrade lifecycle (parts 4 and 5)
  | "handoff"       // a model switch: the brief, the new worker's questions and the answers; advice to a stuck worker
  | "skill_used"    // a turn used a skill, and whether its proof check passed
  | "search";       // a code search: how big the files it showed are, against what was sent

export interface JournalBase {
  /** ISO time. */
  at: string;
  kind: JournalKind;
  workspace_id?: string;
  chat_id?: string;
  turn_id?: string;
  /** Engine and model, when known. */
  engine?: string;
  model?: string;
}

export interface TurnEvent extends JournalBase {
  kind: "turn"; status: "complete" | "failed" | "interrupted" | "step_limit"; ms: number; tokens_in?: number; tokens_out?: number; error?: string; voice?: boolean;
  /** What tokens_in is made of: read at full price, read from the cache, written to the cache (Claude Code only). */
  fresh?: number; cache_read?: number; cache_write?: number;
  /** With Auto model: what the message was routed as, and the tier. */
  role?: string; tier?: string;
  /** With Auto model: the chat's level, and the router's reason for the model. */
  level?: string; reason?: string;
  first_ms?: number; longest_gap_ms?: number;
}
export interface ProofEvent extends JournalBase { kind: "proof"; fails: string[]; warns: string[] }
export interface CommandEvent extends JournalBase { kind: "command"; cmd: string; exit: number | null; loop?: number; tail?: string }
export interface RepeatEvent extends JournalBase { kind: "repeat"; text: string; earlier: string; score: number; cue?: string }
export interface RecallEvent extends JournalBase { kind: "recall"; recalled: number; used?: boolean; complaint?: string }
export interface VoiceEvent extends JournalBase {
  kind: "voice";
  what: "noise" | "ignored_voice" | "false_reject_guess" | "echo" | "cut_off" | "slow_decode" | "wrong_language" | "held_unfinished" | "joined_pieces" | "error";
  ms?: number; detail?: string; score?: number; threshold?: number; closest?: string;
}
export interface WorkerEvent extends JournalBase { kind: "worker"; what: "auto_continue" | "auto_verify" | "blocked" | "approval_wait" | "duplicate_blocked"; worker?: string; detail?: string; ms?: number }
export interface CrashEvent extends JournalBase { kind: "crash"; where: "runtime" | "window" | "helper" | "engine"; message: string; stack?: string }
export interface UpgradeEvent extends JournalBase { kind: "upgrade"; what: "built" | "tested" | "cleaned" | "shipped" | "healthy" | "rolled_back" | "failed"; version?: string; detail?: string; ok?: boolean }

export interface HandoffEvent extends JournalBase {
  kind: "handoff"; what: "model_switch" | "brief" | "question" | "answer" | "skipped" | "plan_stop" | "advice" | "budget_stop";
  from?: string; to?: string; tokens?: number;
  /** For an answer: quoted from the record, looked up by the second model, or not in the record. */
  how?: "quoted" | "escalated" | "not_found";
  text?: string;
}

export interface ApprovalEvent extends JournalBase {
  kind: "approval"; tool: string; prefix: string; workspace?: string; risk?: string;
  decision: "allow" | "deny" | "always" | "failed"; who: "user" | "voice" | "auto" | "rule"; seconds: number;
}

export interface LessonEvent extends JournalBase { kind: "lesson"; what: "learned" | "merged" | "used" | "deleted" | "faded"; lesson_id: string; text?: string }

/** passed: the turn's proof check had no red item. Left out when the turn was not checked. */
export interface SkillUsedEvent extends JournalBase { kind: "skill_used"; skill: string; passed?: boolean }

export type JournalEvent = SearchEvent | SkillUsedEvent | LessonEvent | ApprovalEvent | TurnEvent | ProofEvent | CommandEvent | RepeatEvent | RecallEvent | VoiceEvent | WorkerEvent | CrashEvent | UpgradeEvent | HandoffEvent;

/** bytes: the size of the files the answer showed; out: the size of the answer. native: the Rust helper did it. */
export interface SearchEvent extends JournalBase { kind: "search"; files: number; bytes: number; out: number; native?: boolean }

/** Text fields are clipped to this many characters before writing (no whole messages, no secrets). */
export const JOURNAL_TEXT_MAX = 300;
export const JOURNAL_KEEP_DAYS = 30;
