// Memory: short notes that agents read at the start of every chat.
// Notes you write or keep are loaded; an agent's own notes stay drafts until
// you keep, edit or pin them. Stored in the private state dir.

import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { NOTE_KINDS, type Note, type NoteKind, type NoteState } from "../shared/protocol";
import { ensurePrivateDir, readJson, writeJsonAtomic } from "./jsonFile";
import { isRecord } from "./rpc";

export const NOTE_LIMITS = { TITLE: 120, BODY: 2000, COUNT: 500, PROMPT_CHARS: 6000 } as const;
/** How many notes that match the message go into a chat (besides pinned notes, rules and taste). */
export const RECALL_TOP = 5;
/** A note not confirmed for this long is shown as "still true?". */
export const STALE_DAYS = 60;

const STOP = new Set("the and for you that this with are was have not but they from what when then your can will all into need want like make just also there their thing things please kindly properly okay right now one more some only any how why".split(" "));
/** Words of a text for matching: lower case, 3+ letters, no common words; a simple stem (plural s). */
export function wordsOf(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9][a-z0-9_-]{2,}/g) ?? []).filter((w) => !STOP.has(w)).map((w) => (w.length > 4 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w));
}

/** Sentences of a person's message that state a lasting rule ("from now on…", "never…", "always…", "remember that…"). */
export function correctionsIn(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.split(/(?<=[.!?\n])\s+/)) {
    const s = raw.trim();
    if (s.length < 15 || s.length > 300) continue;
    if (/\b(from now on|every time|each time|remember (?:that|this)|never ever|don'?t ever|do not ever)\b/i.test(s) || /^(always|never|don'?t|do not|stop)\b/i.test(s)) out.push(s.replace(/\s+/g, " "));
  }
  return out.slice(0, 3);
}

export class MemoryStore {
  private readonly file: string;
  private notes: Note[];

  constructor(stateDir: string) {
    ensurePrivateDir(stateDir);
    this.file = join(stateDir, "memory.json");
    this.notes = this.load();
    let changed = false;
    for (const n of this.notes) if (n.state === "draft" && !n.title?.trim()) { n.title = draftTitle(n.body); changed = true; }
    if (changed) this.save();
  }

  private load(): Note[] {
    const raw = readJson(this.file);
    if (!Array.isArray(raw)) return [];
    const out: Note[] = [];
    for (const n of raw) {
      if (
        isRecord(n) && typeof n.id === "string" && (typeof n.title === "string" || (n.state === "draft" && n.title === undefined)) && typeof n.body === "string" && typeof n.scope === "string" &&
        (n.state === "kept" || n.state === "draft") && typeof n.pinned === "boolean" && typeof n.created_at === "string" && typeof n.updated_at === "string"
      ) out.push(n as unknown as Note);
    }
    return out;
  }
  private save(): void {
    writeJsonAtomic(this.file, this.notes);
  }

  list(): Note[] {
    return this.notes.map((n) => ({ ...n })).sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  }

  add(o: { title?: string; body: string; scope: string; state?: NoteState; pinned?: boolean; kind?: NoteKind; source?: Note["source"] }): Note {
    const body = o.body.trim();
    if (!body) throw new Error("a note needs some text");
    if (body.length > NOTE_LIMITS.BODY) throw new Error(`a note can be at most ${NOTE_LIMITS.BODY} characters`);
    if ((o.title ?? "").length > NOTE_LIMITS.TITLE) throw new Error(`a title can be at most ${NOTE_LIMITS.TITLE} characters`);
    if (this.notes.length >= NOTE_LIMITS.COUNT) throw new Error(`at most ${NOTE_LIMITS.COUNT} notes; forget some first`);
    const now = new Date().toISOString();
    if (o.kind !== undefined && !NOTE_KINDS.includes(o.kind)) throw new Error(`kind must be one of ${NOTE_KINDS.join(", ")}`);
    const note: Note = { id: randomUUID(), title: (o.title ?? "").trim() || (o.state === "draft" ? draftTitle(body) : ""), body, scope: o.scope, state: o.state ?? "kept", pinned: o.pinned ?? false, created_at: now, updated_at: now, checked_at: now, ...(o.kind ? { kind: o.kind } : {}), source: o.source ?? { by: "you" } };
    this.notes.push(note);
    this.save();
    return { ...note };
  }

  /** Editing a draft counts as keeping it. */
  update(id: string, patch: { title?: string; body?: string; scope?: string; state?: NoteState; pinned?: boolean; kind?: NoteKind; checked?: boolean }): Note | undefined {
    const n = this.notes.find((x) => x.id === id);
    if (!n) return undefined;
    if (patch.body !== undefined) {
      const b = patch.body.trim();
      if (!b) throw new Error("a note needs some text");
      if (b.length > NOTE_LIMITS.BODY) throw new Error(`a note can be at most ${NOTE_LIMITS.BODY} characters`);
      n.body = b;
    }
    if (patch.title !== undefined) {
      if (patch.title.length > NOTE_LIMITS.TITLE) throw new Error(`a title can be at most ${NOTE_LIMITS.TITLE} characters`);
      n.title = patch.title.trim();
    }
    if (patch.scope !== undefined) n.scope = patch.scope;
    if (patch.pinned !== undefined) n.pinned = patch.pinned;
    if (patch.kind !== undefined) {
      if (!NOTE_KINDS.includes(patch.kind)) throw new Error(`kind must be one of ${NOTE_KINDS.join(", ")}`);
      n.kind = patch.kind;
    }
    if (patch.state !== undefined) n.state = patch.state;
    else if (patch.body !== undefined || patch.title !== undefined) n.state = "kept";
    if (n.state === "draft" && !n.title.trim()) n.title = draftTitle(n.body);
    n.updated_at = new Date().toISOString();
    // Keeping, editing or confirming a note counts as checking it.
    if (patch.checked || patch.state === "kept" || patch.body !== undefined) n.checked_at = n.updated_at;
    this.save();
    return { ...n };
  }

  /** A rule the person stated in a chat, saved as a draft (an engine never sees it until the person keeps it). Same text twice is one draft. */
  learnDraft(scope: string, body: string, chatId: string, kind: NoteKind = "rule"): Note | undefined {
    const key = wordsOf(body).join(" ");
    if (!key || this.notes.some((n) => (n.scope === scope || n.scope === "global") && wordsOf(n.body).join(" ") === key)) return undefined;
    if (this.notes.length >= NOTE_LIMITS.COUNT) return undefined;
    return this.add({ title: "", body: body.slice(0, NOTE_LIMITS.BODY), scope, state: "draft", kind, source: { by: "chat", chat_id: chatId } });
  }

  /** Kept notes not confirmed for STALE_DAYS (shown as "still true?"). */
  stale(workspaceId: string, now = Date.now()): Note[] {
    return this.notes.filter((n) => (n.scope === "global" || n.scope === workspaceId) && n.state === "kept" && now - Date.parse(n.checked_at ?? n.updated_at) > STALE_DAYS * 86_400_000).map((n) => ({ ...n }));
  }

  /**
   * What a chat is given: pinned notes, rules, taste and notes without a kind always; then the kept how-to, decision and fact notes that match the message best
   * (shared words, the title counting double), at most RECALL_TOP. Every engine gets the same notes for the same message.
   */
  recall(workspaceId: string, query: string): { text: string; shown: number; total: number } {
    const mine = this.notes.filter((n) => (n.scope === "global" || n.scope === workspaceId) && (n.state === "kept" || n.pinned));
    // Notes without a kind (written by the person, or from before kinds existed) keep their old promise: always given.
    const always = mine.filter((n) => n.pinned || !n.kind || n.kind === "rule" || n.kind === "taste");
    const rest = mine.filter((n) => !always.includes(n));
    const q = new Set(wordsOf(query));
    // Rare words count more (a word in every note says little).
    const df = new Map<string, number>();
    for (const n of rest) for (const w of new Set(wordsOf(`${n.title} ${n.body}`))) df.set(w, (df.get(w) ?? 0) + 1);
    const scored = rest.map((n) => {
      let score = 0;
      const title = new Set(wordsOf(n.title));
      for (const w of new Set(wordsOf(`${n.title} ${n.body}`))) if (q.has(w)) score += (title.has(w) ? 2 : 1) * Math.log(1 + rest.length / (df.get(w) ?? 1));
      return { n, score };
    }).filter((x) => x.score > 0).sort((a, b) => b.score - a.score || b.n.updated_at.localeCompare(a.n.updated_at)).slice(0, RECALL_TOP).map((x) => x.n);
    const rows = [...always.sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updated_at.localeCompare(a.updated_at)), ...scored];
    const lines: string[] = [];
    let used = 0;
    for (const n of rows) {
      const tag = n.kind === "rule" ? "[rule] " : n.kind === "taste" ? "[taste] " : "";
      const line = `- ${tag}${n.title ? `${n.title}: ` : ""}${n.body.replace(/\s*\n\s*/g, " ")}`;
      if (used + line.length > NOTE_LIMITS.PROMPT_CHARS) break;
      lines.push(line);
      used += line.length;
    }
    return { text: lines.join("\n"), shown: lines.length, total: mine.length };
  }

  /** Fixed notes only: message-specific recall belongs in the user message. */
  stablePrompt(workspaceId: string): string { return this.recall(workspaceId, "").text; }

  remove(id: string): boolean {
    const i = this.notes.findIndex((n) => n.id === id);
    if (i < 0) return false;
    this.notes.splice(i, 1);
    this.save();
    return true;
  }

  /** Notes about a project that is no longer added. */
  forgetScope(scope: string): number {
    const before = this.notes.length;
    this.notes = this.notes.filter((n) => n.scope !== scope);
    if (this.notes.length !== before) this.save();
    return before - this.notes.length;
  }

  /** Text for the system prompt without a message to match: every kept or pinned note, newest first (older callers). */
  promptFor(workspaceId: string): string {
    const rows = this.notes
      .filter((n) => (n.scope === "global" || n.scope === workspaceId) && (n.state === "kept" || n.pinned))
      .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updated_at.localeCompare(a.updated_at));
    const lines: string[] = [];
    let used = 0;
    for (const n of rows) {
      const line = `- ${n.title ? `${n.title}: ` : ""}${n.body.replace(/\s*\n\s*/g, " ")}`;
      if (used + line.length > NOTE_LIMITS.PROMPT_CHARS) break;
      lines.push(line);
      used += line.length;
    }
    return lines.join("\n");
  }
}

/** A useful label without spending a model call. */
export function draftTitle(body: string): string {
  return (body.replace(/\s+/g, " ").trim().match(/^[^.!?。！？\n]+[.!?。！？]?/)?.[0] ?? "Memory note").slice(0, 60).trim();
}
