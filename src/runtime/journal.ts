// The journal (docs/self-improve-plan.md, part 1): what actually happened today, one JSON line per event in
// <state>/journal/YYYY-MM-DD.jsonl (local date), kept JOURNAL_KEEP_DAYS days. Written with no AI, read by the daily report.
//
// Rules: text is clipped to JOURNAL_TEXT_MAX and passed through redact() (no whole messages, keys, tokens or passwords),
// and writing never throws into the caller: a full disk (the Nov 23 ENOSPC crash) only logs once and pauses the journal.
// Writes are synchronous so a crash handler can still record the crash before the process goes.

import { appendFileSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { ensurePrivateDir } from "./jsonFile";
import { redact } from "./ledger";
import { titleWords } from "./voiceagent/similar";
import { JOURNAL_KEEP_DAYS, JOURNAL_TEXT_MAX, type JournalEvent } from "./journalTypes";

/** A journal event as callers write it: `at` is filled in when missing. */
export type JournalInput = JournalEvent extends infer E ? E extends JournalEvent ? Omit<E, "at"> & { at?: string } : never : never;

/** How long the journal stays quiet after a failed write (a full disk), before it tries again. */
export const JOURNAL_BACKOFF_MS = 60_000;

const FILE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;

/** The local date of a time as YYYY-MM-DD (never the UTC date: in India 00:00-05:30 is still "yesterday" in UTC). */
export function localDay(d: Date = new Date()): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** The journal folder of a runtime state dir. */
export const journalDir = (stateDir: string): string => join(stateDir, "journal");

/** Clipped and redacted: what may be written for a text field. */
export function clipText(s: string, max = JOURNAL_TEXT_MAX): string {
  const one = redact(String(s)).replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

/** Every string in the event clipped and redacted (arrays of strings too); numbers and booleans as they are. */
function clean(ev: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(ev)) {
    if (v === undefined) continue;
    if (typeof v === "string") out[k] = k === "at" ? v : clipText(v);
    else if (Array.isArray(v)) out[k] = v.slice(0, 12).map((x) => (typeof x === "string" ? clipText(x) : x));
    else if (typeof v === "number" || typeof v === "boolean" || v === null) out[k] = v;
  }
  return out;
}

interface State { dir: string; log: (line: string) => void; day: string; pausedUntil: number; warned: boolean }
let state: State | undefined;
let append: (file: string, text: string) => void = (file, text) => appendFileSync(file, text, { mode: 0o600 });

/** Tests only: replace the file writer (to throw ENOSPC). Pass nothing to restore it. */
export function _setAppend(f?: (file: string, text: string) => void): void {
  append = f ?? ((file, text) => appendFileSync(file, text, { mode: 0o600 }));
}

/** Starts the journal for this process. Safe to call again (a test, a new state dir). Never throws. */
export function initJournal(stateDir: string, log: (line: string) => void = () => {}): void {
  const dir = journalDir(stateDir);
  state = { dir, log, day: localDay(), pausedUntil: 0, warned: false };
  try { ensurePrivateDir(dir); } catch (e) { log(`journal: no folder: ${e instanceof Error ? e.message : String(e)}`); }
  pruneJournal(stateDir);
}

/** Tests only: stop writing (jot becomes a no-op again). */
export function _stopJournal(): void { state = undefined; }

/** Whether the journal is started in this process. */
export const journalOn = (): boolean => !!state;

const listeners = new Set<(event: JournalEvent) => void>();
/** Learning uses the same signals as the report, including voice and automation approvals. */
export function watchJournal(listener: (event: JournalEvent) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Records one event. A no-op before initJournal; never throws, whatever happens. */
export function jot(ev: JournalInput): void {
  const s = state;
  if (!s) return;
  try {
    const now = Date.now();
    if (now < s.pausedUntil) return;
    const day = localDay(new Date(now));
    if (day !== s.day) { s.day = day; pruneJournal(join(s.dir, "..")); }
    const event = clean({ ...ev, at: ev.at ?? new Date(now).toISOString() } as Record<string, unknown>);
    for (const listener of listeners) { try { listener(event as unknown as JournalEvent); } catch { /* learning cannot break the journal */ } }
    const line = JSON.stringify(event);
    try {
      append(join(s.dir, `${day}.jsonl`), `${line}\n`);
      s.warned = false;
    } catch (e) {
      const code = typeof e === "object" && e && "code" in e ? String((e as { code: unknown }).code) : "";
      if (code === "ENOENT") { try { ensurePrivateDir(s.dir); append(join(s.dir, `${day}.jsonl`), `${line}\n`); return; } catch { /* fall through */ } }
      s.pausedUntil = now + JOURNAL_BACKOFF_MS;
      if (!s.warned) { s.warned = true; try { s.log(`journal: write failed (${code || (e instanceof Error ? e.message : String(e))}); paused for ${JOURNAL_BACKOFF_MS / 1000} s`); } catch { /* the log can fail too */ } }
    }
  } catch { /* never into the caller */ }
}

/** Today's events of the running journal (empty before initJournal). */
export function todaysEvents(): JournalEvent[] {
  return state ? readJournal(join(state.dir, ".."), localDay()) : [];
}

/** Deletes journal files older than `keepDays` days (by the date in the file name). Returns how many went. Never throws. */
export function pruneJournal(stateDir: string, keepDays = JOURNAL_KEEP_DAYS, today: Date = new Date()): number {
  let gone = 0;
  try {
    const cut = new Date(today.getFullYear(), today.getMonth(), today.getDate() - (keepDays - 1));
    const oldest = localDay(cut);
    const dir = journalDir(stateDir);
    for (const name of readdirSync(dir)) {
      const m = FILE.exec(name);
      if (!m || m[1]! >= oldest) continue;
      try { rmSync(join(dir, name), { force: true }); gone++; } catch { /* next time */ }
    }
  } catch { /* no folder yet */ }
  return gone;
}

const asDay = (d: string | Date): string => (typeof d === "string" ? d.slice(0, 10) : localDay(d));

/**
 * The events of the days from `fromDate` to `toDate` (both included; YYYY-MM-DD or a Date, local days), oldest day first,
 * lines in written order. Lines that are not a JSON object with `at` and `kind` are skipped. Needs no initJournal.
 */
export function readJournal(stateDir: string, fromDate: string | Date, toDate: string | Date = fromDate): JournalEvent[] {
  const from = asDay(fromDate);
  const to = asDay(toDate);
  const out: JournalEvent[] = [];
  let names: string[];
  try { names = readdirSync(journalDir(stateDir)); } catch { return out; }
  for (const name of names.filter((n) => { const m = FILE.exec(n); return !!m && m[1]! >= from && m[1]! <= to; }).sort()) {
    let text: string;
    try { text = readFileSync(join(journalDir(stateDir), name), "utf8"); } catch { continue; }
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const v = JSON.parse(line) as unknown;
        if (v && typeof v === "object" && !Array.isArray(v) && typeof (v as { at?: unknown }).at === "string" && typeof (v as { kind?: unknown }).kind === "string") out.push(v as JournalEvent);
      } catch { /* a torn or bad line */ }
    }
  }
  return out;
}

// ---- cues in the person's words (no AI) ------------------------------------------------------------------------------------------

/** A word or phrase on its own (not inside another word), also around Devanagari, whose vowel signs are marks (\p{M}). */
const cue = (s: string): RegExp => new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])(?:${s})(?![\\p{L}\\p{M}\\p{N}])`, "iu");

/** Words that say "you got it wrong again", in English, Hinglish and Hindi. */
const REPEAT_CUES: [string, RegExp][] = [
  ["still not working", cue("still (?:not|isn'?t|doesn'?t|does not|is not) work(?:ing|s)?|still (?:broken|failing|the same)")],
  ["not working", cue("not working|doesn'?t work|does not work|isn'?t working|is not working|didn'?t work|did not work")],
  ["again", cue("again|once more|one more time")],
  ["phir se", cue("phir se|fir se|phirse|firse|phir|dobara|dubara")],
  ["galat", cue("galat|ghalat")],
  ["गलत", cue("गलत|ग़लत")],
  ["फिर से", cue("फिर से|फिरसे|दोबारा")],
  ["abhi bhi", cue("abhi bhi|ab bhi|abhi tak")],
  ["अभी भी", cue("अभी भी|अब भी|अभी तक")],
];
/** A bare "no" only counts in a short message ("nahi, wrong"): in a long one it is ordinary grammar ("this should not…"). */
const NO_CUES: [string, RegExp][] = [["nahi", cue("nahi|nahin|nai")], ["नहीं", cue("नहीं|नही")]];
const SHORT_WORDS = 6;

/** The repeat cue in a message ("again", "still not working", "phir se", "नहीं", "galat"…), or undefined. */
export function repeatCue(text: string): string | undefined {
  for (const [name, re] of REPEAT_CUES) if (re.test(text)) return name;
  if (text.trim().split(/\s+/).length <= SHORT_WORDS) for (const [name, re] of NO_CUES) if (re.test(text)) return name;
  return undefined;
}

const COMPLAINT_CUES: [string, RegExp][] = [
  ["I told you", cue("i (?:already )?told you|i (?:already )?said (?:this|that|it)|i have (?:already )?told you|as i said|like i said|i mentioned (?:this|that|it)|told you before|you forgot|you(?:'ve| have)? forgotten|remember i said")],
  ["pehle bataya", cue("pehle (?:hi )?bata(?:ya|ye|aya)|pehle (?:hi )?bola|maine (?:pehle )?(?:bataya|bola|kaha)|bataya tha|bola tha|kaha tha|bhool ga(?:ye|ya|yi)")],
  ["पहले बताया", cue("पहले (?:ही )?बताया|पहले (?:ही )?बोला|मैंने (?:पहले )?(?:बताया|बोला|कहा)|बताया था|बोला था|कहा था|भूल ग(?:ए|या|यी|ई)")],
];

/** "I told you before" in any of the three ways the person talks, or undefined. */
export function recallComplaint(text: string): string | undefined {
  for (const [name, re] of COMPLAINT_CUES) if (re.test(text)) return name;
  return undefined;
}

/**
 * How close two messages are, 0 to 1 (Devanagari kept; 0 when either has under 3 meaning words): shared words over all of them,
 * or the share of the shorter one's words found in the other ("fix the login crash" said again with more words).
 */
export function similarity(a: string, b: string): number {
  const x = titleWords(a);
  const y = titleWords(b);
  if (x.size < 3 || y.size < 3) return 0;
  const shared = [...x].filter((w) => y.has(w)).length;
  const small = Math.min(x.size, y.size);
  return Math.max(shared / (x.size + y.size - shared), shared / small);
}

/** A message this close to an earlier one is the person saying the same thing again. */
export const REPEAT_SCORE = 0.6;

/**
 * Whether a new message of the person repeats one of their last few (`earlier`, oldest first, at most the last 5 used):
 * very close in words, or a repeat cue. Returns the event fields, or undefined.
 */
export function repeatOf(text: string, earlier: string[]): { earlier: string; score: number; cue?: string } | undefined {
  const last = earlier.filter((t) => t.trim()).slice(-5);
  let best = { earlier: "", score: 0 };
  for (const e of last) { const sc = similarity(text, e); if (sc > best.score) best = { earlier: e, score: sc }; }
  const c = repeatCue(text);
  if (best.score >= REPEAT_SCORE) return { ...best, score: Math.round(best.score * 100) / 100, ...(c ? { cue: c } : {}) };
  if (c) return { earlier: best.earlier || last.at(-1) || "", score: Math.round(best.score * 100) / 100, cue: c };
  return undefined;
}

// ---- failing commands and loops ---------------------------------------------------------------------------------------------------

/** How often the same failing command came back in one chat before it counts as a loop. */
export const LOOP_AT = 3;
const failCounts = new Map<string, Map<string, number>>();

/** Records a failing command, and a loop event once when the same command has failed LOOP_AT times in this chat. */
export function jotFailedCommand(o: { chatId: string; cmd: string; exit: number | null; tail?: string; engine?: string; workspaceId?: string }): void {
  try {
    const base = { chat_id: o.chatId, ...(o.workspaceId ? { workspace_id: o.workspaceId } : {}), ...(o.engine ? { engine: o.engine } : {}) };
    jot({ kind: "command", ...base, cmd: o.cmd, exit: o.exit, ...(o.tail ? { tail: o.tail.split("\n").slice(-3).join("\n") } : {}) });
    let per = failCounts.get(o.chatId);
    if (!per) { per = new Map(); failCounts.set(o.chatId, per); if (failCounts.size > 300) failCounts.delete(failCounts.keys().next().value as string); }
    const key = o.cmd.trim().replace(/\s+/g, " ");
    const n = (per.get(key) ?? 0) + 1;
    per.set(key, n);
    if (per.size > 100) per.delete(per.keys().next().value as string);
    if (n === LOOP_AT) jot({ kind: "command", ...base, cmd: o.cmd, exit: o.exit, loop: n });
  } catch { /* never into the caller */ }
}

/** A command that passed: its failure count in that chat starts again (a fix, then a new break, is not a loop). */
export function commandPassed(chatId: string, cmd: string): void {
  try { failCounts.get(chatId)?.delete(cmd.trim().replace(/\s+/g, " ")); } catch { /* ignore */ }
}

// ---- window errors (renderer → runtime) --------------------------------------------------------------------------------------------

const windowSeen = new Map<string, number>();
let windowBudget = { start: 0, n: 0 };
/** A window error reported over RPC: the same message at most once per 10 minutes, at most 10 a minute in all. Returns whether it was written. */
export function jotWindowError(message: string, stack?: string, now = Date.now()): boolean {
  try {
    const key = message.slice(0, 200);
    const last = windowSeen.get(key);
    if (last !== undefined && now - last < 10 * 60_000) return false;
    if (now - windowBudget.start > 60_000) windowBudget = { start: now, n: 0 };
    if (windowBudget.n >= 10) return false;
    windowBudget.n++;
    windowSeen.set(key, now);
    if (windowSeen.size > 200) windowSeen.delete(windowSeen.keys().next().value as string);
    jot({ kind: "crash", where: "window", message, ...(stack ? { stack } : {}) });
    return true;
  } catch { return false; }
}
