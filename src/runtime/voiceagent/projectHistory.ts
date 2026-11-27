// project_history: what the last few workers of a project did, plus what Opscode has saved about the project, so the voice agent
// briefs from facts and not from guesses. Read-only. Built from the chats, their ledgers and the memory notes (voice mode step 7).

import type { ChatMessage, ChatMeta } from "../../shared/protocol";
import type { LedgerView } from "../ledger";

export interface HistoryNote { title: string; body: string; state: "kept" | "draft"; kind?: string; updated_at: string }

export interface HistoryDeps {
  /** The chats of a project (hidden voice and review chats are never in this list). */
  chats(workspaceId: string): ChatMeta[];
  transcript(chatId: string): readonly ChatMessage[];
  ledger(chatId: string): LedgerView | undefined;
  /** Saved notes that apply to the project (its own and the global ones). */
  notes(workspaceId: string): HistoryNote[];
  /** One short line about the project's rules files (CLAUDE.md …), or "". */
  rules?(root: string): string;
}

/** The title of the note that holds the project / database summary. */
export const summaryTitle = (project: string): string => `Project summary: ${project}`;
export const isSummaryNote = (n: { title: string }): boolean => /^(project|database)( and database| \/ database)? summary\b/i.test(n.title.trim());

const MAX_CHARS = 7_000;
const clip = (t: string, n: number): string => (t.length > n ? `${t.slice(0, n - 1)}…` : t);
const plainText = (t: string): string => t.replace(/\[([^\]]+)\]\(<?[^)>]*>?\)/g, "$1").replace(/[*_`]+/g, "").replace(/\s+/g, " ").trim();
const tailOf = (t: string, n: number): string => (t.length > n ? `…${t.slice(-n)}` : t);
const day = (iso: string): string => iso.slice(0, 16).replace("T", " ");

/** The chats a voice session started (its saved voice chats hold a marker for each worker). */
export function voiceWorkerChats(d: Pick<HistoryDeps, "chats" | "transcript">, workspaceId: string): Set<string> {
  const out = new Set<string>();
  for (const c of d.chats(workspaceId)) {
    if (!c.voice_record) continue;
    for (const m of d.transcript(c.id)) if (m.worker?.chat_id) out.add(m.worker.chat_id);
  }
  return out;
}

/** The Goal line of a brief (or, for a chat that was not started from a brief, its first words). */
export function goalOf(first: string, fallback: string): string {
  const m = /^\s*Goal:\s*([\s\S]*?)(?:\n\s*\n|\n(?:Context|Where to start|Constraints|Done when|Report):|$)/im.exec(first);
  return clip(plainText(m?.[1] ?? first ?? fallback), 260);
}

const looksLikeBrief = (t: string): boolean => /^\s*Goal:/i.test(t) && /\bDone when\b/i.test(t);

/** The statuses worth saying: finished, stopped, failed, running. */
function statusOf(l: LedgerView | undefined, msgs: readonly ChatMessage[]): string {
  const t = l?.turns.at(-1);
  const st = t?.status ?? (msgs.at(-1)?.role === "assistant" ? msgs.at(-1)!.status : "complete");
  return st === "complete" ? "finished" : st === "running" ? "running or cut off" : st;
}

/** Find earlier conversations by title or something that was said, including saved voice records. */
export function savedChatHistory(d: Pick<HistoryDeps, "chats" | "transcript">, o: { workspaceId: string; name: string; count: number; query?: string }): string {
  const q = o.query?.trim().toLowerCase() ?? "";
  const count = Math.max(1, Math.min(8, Math.floor(o.count)));
  const rows: string[] = [];
  const chats = d.chats(o.workspaceId).filter((c) => !c.voice && !c.review && !c.origin && !c.upgrade)
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  for (const c of chats) {
    const msgs = d.transcript(c.id).filter((m) => !m.event && !m.worker && !m.voice?.live && m.text.trim());
    const matches = q ? msgs.filter((m) => plainText(m.text).toLowerCase().includes(q)) : msgs;
    const titleMatches = q && c.title.toLowerCase().includes(q);
    if (!matches.length && (!titleMatches || !c.voice_record && !msgs.length)) continue;
    const excerpts = (matches.length ? matches : msgs).slice(-3).map((m) => {
      const text = plainText(m.text);
      const at = q ? text.toLowerCase().indexOf(q) : -1;
      const start = Math.max(0, at - 140);
      return `   ${m.role}: ${start ? "…" : ""}${clip(text.slice(start), 250)}`;
    });
    rows.push([`"${c.title}" · ${c.voice_record ? "voice chat" : "chat"} · ${day(c.updated_at)} · ${c.id}`, ...excerpts].join("\n"));
    if (rows.length >= count) break;
  }
  return [`Saved chats in project "${o.name}" (newest first)`, ...rows.length ? rows : ["No matching saved chats."]].join("\n\n");
}

export function projectHistory(d: HistoryDeps, o: { workspaceId: string; name: string; root?: string; count?: number; now?: number }): string {
  const count = Math.max(1, Math.min(8, Math.floor(o.count ?? 5)));
  const voice = voiceWorkerChats(d, o.workspaceId);
  const rows = d.chats(o.workspaceId)
    .filter((c) => !c.voice_record && !c.voice && !c.review && !c.origin)
    .filter((c) => d.transcript(c.id).some((m) => m.role === "user" && !m.voice && !m.worker))
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
    .slice(0, count);

  const out: string[] = [`Project "${o.name}" · the last ${rows.length || "no"} worker chat${rows.length === 1 ? "" : "s"} (newest first)`];
  rows.forEach((c, n) => {
    const msgs = d.transcript(c.id);
    const l = d.ledger(c.id);
    const first = msgs.find((m) => m.role === "user" && !m.voice && !m.worker && !m.event)?.text ?? "";
    const last = [...msgs].reverse().find((m) => m.role === "assistant" && !m.voice && m.text.trim());
    const engine = `${c.engine ?? "api"}${c.model ? ` ${c.model}` : ""}`;
    const fromVoice = voice.has(c.id) || looksLikeBrief(first);
    out.push(`\n${n + 1}. "${c.title || "untitled"}" · ${engine} · ${statusOf(l, msgs)} · ${day(c.updated_at)}${fromVoice ? " · started from voice" : ""}`);
    out.push(`   Goal: ${goalOf(first, l?.goal ?? "") || "(none recorded)"}`);
    const report = plainText(last?.text ?? l?.last_reply ?? "");
    out.push(`   Report (its end): ${report ? tailOf(report, 600) : "(no final report: it may have stopped early)"}`);
    const files = (l?.files_changed ?? []).map((f) => f.path.split("/").slice(-3).join("/"));
    out.push(`   Files changed: ${files.length ? `${files.slice(-8).join(", ")}${files.length > 8 ? ` (+${files.length - 8} more)` : ""}` : "none (nothing was edited)"}`);
    const bad = l?.open_errors ?? [];
    if (bad.length) out.push(`   Still failing: ${bad.slice(0, 3).map((e) => `${clip(e.cmd, 80)} (exit ${e.exit ?? "?"}: ${clip(plainText(e.tail.trim().split("\n").slice(-1)[0] ?? ""), 120)})`).join(" | ")}`);
  });
  if (!rows.length) out.push("No earlier work in this project is recorded. Nothing is known yet: research the code first, or send a read-only worker to inspect and summarise it.");

  const notes = d.notes(o.workspaceId);
  const summary = notes.find(isSummaryNote);
  const rest: string[] = [""];
  if (summary) rest.push(`Project / database summary${summary.state === "draft" ? " (saved by Opscode, not yet reviewed by the person)" : ""}, updated ${day(summary.updated_at)}:\n${clip(summary.body.trim(), 1800)}`);
  else rest.push(`No project or database summary is saved. If you need one (what the apps are, where the screens and models live, how to run and test), send a read-only worker to inspect the project and report it (work_start with readonly true), then save what it reports with project_summary_save.`);
  const others = notes.filter((n) => n !== summary).slice(0, 6);
  if (others.length) rest.push(`Saved notes:\n${others.map((n) => `- ${n.title ? `${n.title}: ` : ""}${clip(plainText(n.body), 220)}`).join("\n")}`);
  const rules = o.root ? d.rules?.(o.root) : undefined;
  if (rules) rest.push(`Rules files: ${rules}`);
  // The notes and the summary always fit; it is the list of old chats that is cut.
  const tail = rest.join("\n");
  const head = out.join("\n");
  return `${head.length > MAX_CHARS - tail.length ? `${head.slice(0, Math.max(500, MAX_CHARS - tail.length))}\n… (older chats cut)` : head}\n${tail}`;
}
