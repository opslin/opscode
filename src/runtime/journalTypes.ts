// The journal's shape (docs/self-improve-plan.md, part 1), shared by the writer (journal.ts) and the daily report (report.ts).
// One JSON object per line in runtime/journal/YYYY-MM-DD.jsonl (local date), kept 30 days. Written with no AI.

export type JournalKind =
  | "turn"          // a turn ended
  | "proof"         // doneCheck result for a reply
  | "command"       // a failing command, or a loop (same failing command 3+ times)
  | "repeat"        // the person had to say the same thing again
  | "recall"        // memory notes recalled for a message, or the person said "I told you before"
  | "voice"         // voice-mode events worth counting
  | "worker"        // voice-agent worker events (auto-continue, auto-verify, blocked, long approval wait)
  | "crash"         // runtime fatal, window error, helper exit
  | "upgrade";      // self-upgrade lifecycle (part 5)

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

export interface TurnEvent extends JournalBase { kind: "turn"; status: "complete" | "failed" | "interrupted" | "step_limit"; ms: number; tokens_in?: number; tokens_out?: number; error?: string; voice?: boolean }
export interface ProofEvent extends JournalBase { kind: "proof"; fails: string[]; warns: string[] }
export interface CommandEvent extends JournalBase { kind: "command"; cmd: string; exit: number | null; loop?: number; tail?: string }
export interface RepeatEvent extends JournalBase { kind: "repeat"; text: string; earlier: string; score: number; cue?: string }
export interface RecallEvent extends JournalBase { kind: "recall"; recalled: number; used?: boolean; complaint?: string }
export interface VoiceEvent extends JournalBase {
  kind: "voice";
  what: "noise" | "ignored_voice" | "echo" | "cut_off" | "slow_decode" | "wrong_language" | "held_unfinished" | "joined_pieces" | "error";
  ms?: number; detail?: string;
}
export interface WorkerEvent extends JournalBase { kind: "worker"; what: "auto_continue" | "auto_verify" | "blocked" | "approval_wait" | "duplicate_blocked"; worker?: string; detail?: string; ms?: number }
export interface CrashEvent extends JournalBase { kind: "crash"; where: "runtime" | "window" | "helper" | "engine"; message: string; stack?: string }
export interface UpgradeEvent extends JournalBase { kind: "upgrade"; what: "built" | "tested" | "shipped" | "healthy" | "rolled_back" | "failed"; version?: string; detail?: string }

export type JournalEvent = TurnEvent | ProofEvent | CommandEvent | RepeatEvent | RecallEvent | VoiceEvent | WorkerEvent | CrashEvent | UpgradeEvent;

/** Text fields are clipped to this many characters before writing (no whole messages, no secrets). */
export const JOURNAL_TEXT_MAX = 300;
export const JOURNAL_KEEP_DAYS = 30;
