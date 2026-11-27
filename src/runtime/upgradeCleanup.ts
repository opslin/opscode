// "Delete that lesson", "remove the npm rule": said or typed in the Upgrade chat, done in code (no model), and said back
// exactly. A deleted lesson cannot be learned again, so nothing is ever guessed: with two matches Opscode asks which one.
// It removes through the same two calls as the lessons.delete and permissions.delete methods.

import type { Lesson, PermissionRule } from "../shared/protocol";

export interface CleanupStores {
  lessons?: { list(): Lesson[]; remove(id: string): boolean };
  permissions?: { list(): PermissionRule[]; delete(id: string): boolean };
  projectName(id: string): string;
}

type Kind = "lesson" | "rule";

/** What was last named in one Upgrade chat. `asked`: Opscode is waiting to hear which of these. */
export interface CleanupFocus { lessons: string[]; rules: string[]; asked?: { kind: Kind; ids: string[]; at?: string } }

export interface CleanupAsk {
  kind: Kind;
  /** "permission rule" can only mean Opscode's rules; a bare "rule" may be a rule in the code. */
  exact: boolean;
  words: string[];
  /** "first", "second", "third" or "last". */
  which?: number | "last";
  that: boolean;
}

const ORDINAL: Record<string, number | "last"> = { first: 0, "1st": 0, one: 0, "1": 0, second: 1, "2nd": 1, two: 1, "2": 1, third: 2, "3rd": 2, three: 2, "3": 2, last: "last", latest: "last", newest: "last" };
const FILLER = new Set(["the", "that", "this", "a", "an", "my", "your", "one", "about", "for", "on", "of", "permission", "saved", "learned", "wala", "waala", "wali", "ko", "woh", "wo", "ye", "yeh"]);
const POLITE = /^(?:(?:ok(?:ay)?|yes|haan|please|can you|could you|opscode|and|now)[,]?\s+)+/;

export function parseCleanup(text: string): CleanupAsk | undefined {
  const t = text.trim().toLowerCase().replace(/[.!?।]+$/, "").replace(/\s+/g, " ").replace(POLITE, "").replace(/[,\s]+please$/, "");
  if (t.length > 120) return undefined;
  const english = /^(?:delete|remove|forget|drop) (.*?)\b(lesson|permission rule|rule)(?: (?:about|for|on) (.+))?$/.exec(t);
  const hindi = english ? null : /^(.*?)\b(lesson|permission rule|rule) (?:ko )?(?:delete|remove|hata) ?(?:kar ?do|karo|do|dena)$|^(.*?)\b(lesson|permission rule|rule) (?:ko )?(?:hatao|hata do)$/.exec(t);
  if (!english && !hindi) return undefined;
  const before = (english ? english[1] : hindi![1] ?? hindi![3]) ?? "";
  const noun = (english ? english[2] : hindi![2] ?? hindi![4])!;
  const after = english?.[3] ?? "";
  const raw = `${before} ${after}`.split(" ").filter(Boolean);
  const which = raw.map((w) => (/^(?:\d|one|two|three)$/.test(w) ? undefined : ORDINAL[w])).find((x) => x !== undefined);
  const words = raw.filter((w) => !FILLER.has(w) && ORDINAL[w] === undefined);
  // A long run of words is a request about the code ("remove the check that blocks the rule"), not a name.
  if (words.length > 6) return undefined;
  return { kind: noun === "lesson" ? "lesson" : "rule", exact: noun !== "rule", words, ...(which !== undefined ? { which } : {}), that: /\b(?:that|this|woh|wo|ye|yeh)\b/.test(before) };
}

const tokens = (s: string): string[] => s.toLowerCase().split(/[^\p{L}\p{M}\p{N}]+/u).filter(Boolean);
const matches = (words: string[], text: string): boolean => {
  const have = tokens(text);
  return words.flatMap(tokens).every((w) => have.some((h) => h === w || (w.length >= 4 && h.startsWith(w))));
};
const clip = (s: string, n: number): string => { const w = s.split(/\s+/); return w.length > n ? `${w.slice(0, n).join(" ")}…` : s.replace(/[.;,]+$/, ""); };
/** A full stop, unless the words already end their own sentence (inside the quotes). */
const stop = (s: string): string => (/[.!?।]”?$/.test(s) ? s : `${s}.`);

/** `core`: what a bare "rule" must name (the command itself), so words about the code do not reach a saved rule. */
interface Row { id: string; created: string; search: string; core: string; full: string; short: string }

function rows(kind: Kind, s: CleanupStores): Row[] {
  if (kind === "lesson") return (s.lessons?.list() ?? []).map((l) => ({ id: l.id, created: l.created, search: l.text, core: l.text, full: `the lesson: “${l.text.replace(/\n/g, " ")}”`, short: clip(l.text.replace(/\n/g, " "), 12) }));
  return (s.permissions?.list() ?? []).map((r) => {
    const where = r.scope === "all" ? "all projects" : s.projectName(r.scope);
    const verb = r.decision === "allow" ? "always allow" : r.decision === "ask" ? "always ask for" : "never allow";
    const what = `${r.target === "command" ? "" : `${r.target} `}${r.pattern.join(" ")}`;
    const short = `${verb} ${what} in ${where}`;
    return { id: r.id, created: r.created, search: `${r.pattern.join(" ")} ${r.target} ${where} ${verb}`, core: r.pattern.join(" "), full: `the permission rule: ${short}`, short };
  });
}

function remove(kind: Kind, row: Row, s: CleanupStores): string {
  const done = kind === "lesson" ? s.lessons?.remove(row.id) : s.permissions?.delete(row.id);
  return done ? stop(`Deleted ${row.full}`) : `${stop(`I could not find ${row.full} any more`)} Nothing was deleted.`;
}

const NTH = ["First", "Second", "Third"];

function askWhich(kind: Kind, found: Row[], focus: CleanupFocus): string {
  const noun = kind === "lesson" ? "lessons" : "permission rules";
  const shown = found.slice(0, 3);
  focus.asked = { kind, ids: shown.map((r) => r.id) };
  const list = shown.map((r, n) => `${NTH[n]}: ${r.short}`).join(". ");
  return `${found.length} ${noun} could be meant. ${list}.${found.length > 3 ? " There are more, so you can also say words from it." : ""} Which one, ${shown.length === 2 ? "first or second" : "first, second or third"}? Nothing is deleted yet.`;
}

/**
 * The reply when the words were a cleanup request (or the answer to "which one?"), else undefined: the words then go on
 * as an ordinary message. `focus` is changed to remember what was just asked.
 */
export function runCleanup(text: string, s: CleanupStores, focus: CleanupFocus): string | undefined {
  const asked = focus.asked;
  const ask = parseCleanup(text);
  if (asked && !ask) {
    delete focus.asked;
    const t = text.trim().toLowerCase().replace(/[.!?।,]+/g, " ").replace(/\s+/g, " ").trim();
    if (/^(?:none|neither|cancel|no|leave it|nothing|never mind)$/.test(t)) return "Okay. Nothing was deleted.";
    const m = /^(?:(?:yes|ok|okay|delete|remove|the|number)\s+)*(first|1st|second|2nd|third|3rd|last|one|two|three|1|2|3)(?:\s+(?:one|lesson|rule|please))*$/.exec(t);
    if (!m) return undefined;
    const pick = ORDINAL[m[1]!]!;
    const id = pick === "last" ? asked.ids.at(-1) : asked.ids[pick];
    const row = rows(asked.kind, s).find((r) => r.id === id);
    if (!row) { focus.asked = asked; return "I do not have that number. Nothing is deleted yet."; }
    return remove(asked.kind, row, s);
  }
  if (!ask) return undefined;
  delete focus.asked;
  const all = rows(ask.kind, s);
  const named = (ask.kind === "lesson" ? focus.lessons : focus.rules).flatMap((id) => all.filter((r) => r.id === id));
  const noun = ask.kind === "lesson" ? "lesson" : "permission rule";
  // A bare "that rule" with no words may well be about the code the engineer just talked about: it only deletes as the
  // answer to Opscode's own "which one?".
  if (!ask.exact && !ask.words.length) {
    const id = asked?.kind === "rule" && ask.which !== undefined ? (ask.which === "last" ? asked.ids.at(-1) : asked.ids[ask.which]) : undefined;
    const row = all.find((r) => r.id === id);
    return row ? remove("rule", row, s) : undefined;
  }
  if (ask.words.length) {
    const found = all.filter((r) => matches(ask.words, ask.exact ? r.search : r.core));
    if (!found.length) return ask.exact ? `No ${noun} matches “${ask.words.join(" ")}”. Nothing was deleted.` : undefined;
    return found.length === 1 ? remove(ask.kind, found[0]!, s) : askWhich(ask.kind, found, focus);
  }
  if (ask.which !== undefined) {
    // "The last lesson" with nothing named is the newest one; "the second" only means something after a list.
    const list = named.length ? named : ask.which === "last" ? [...all].sort((a, b) => a.created.localeCompare(b.created)) : [];
    const row = ask.which === "last" ? list.at(-1) : list[ask.which];
    if (row) return remove(ask.kind, row, s);
  } else if (named.length === 1) return remove(ask.kind, named[0]!, s);
  else if (named.length > 1) return askWhich(ask.kind, named, focus);
  return all.length ? `Which ${noun}? Say a few words from it. Nothing is deleted yet.` : `There is no ${noun} to delete.`;
}
