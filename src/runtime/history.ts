// history_search: the whole past of a chat, searchable word for word, for every engine. After a fresh session (or any
// time) an engine can look up an exact detail from earlier (an error, a value, a decision, something the person said)
// instead of guessing. Nothing is deleted when a session is reset; this is how the details come back. Like jcode's
// conversation search (docs/master-plan.md, "A fresh session without losing anything").

import type { ChatMessage } from "../shared/protocol";
import type { Tool } from "./agent/tools";
import type { ToolScope } from "./turns";

/** One searchable piece of the chat: a message of the person, a reply's text, or one tool call with its output. */
export interface HistoryItem { n: number; who: string; text: string }

export function historyItems(messages: readonly ChatMessage[], options?: { includeVoice: boolean }): HistoryItem[] {
  const out: HistoryItem[] = [];
  messages.forEach((m, i) => {
    const n = i + 1;
    if (m.worker) return;
    if (m.voice) {
      if (options?.includeVoice && !m.voice.live && m.text.trim()) out.push({ n, who: m.role === "user" ? "user in voice mode" : "voice agent", text: m.text });
      return;
    }
    if (m.role === "user") {
      out.push({ n, who: m.event ? "Opscode note" : "the user", text: m.text });
      return;
    }
    for (const p of m.parts ?? (m.text ? [{ kind: "text" as const, text: m.text }] : [])) {
      if (p.kind === "text") { if (p.text.trim()) out.push({ n, who: "reply", text: p.text }); continue; }
      if (p.kind === "check") { out.push({ n, who: "check", text: p.items.map((x) => `${x.level === "fail" ? "FAIL" : "WARN"}: ${x.text}`).join("\n") }); continue; }
      if (p.kind === "route") continue; // which model ran: not part of what was said
      if (p.kind === "plan") { out.push({ n, who: "plan", text: p.steps.map((x) => `[${x.status === "done" ? "x" : x.status === "in_progress" ? ">" : " "}] ${x.step}`).join("\n") }); continue; }
      const body = [p.summary, p.detail && p.detail !== p.summary ? p.detail : "", p.output ? `→ ${p.output}` : ""].filter(Boolean).join("\n");
      out.push({ n, who: `tool ${p.tool}`, text: body });
    }
  });
  return out;
}

const wordsOf = (s: string): string[] => (s.toLowerCase().match(/[\p{L}\p{N}_.:/-]{2,}/gu) ?? []);

/** The items that best match the query (all words count; the exact phrase counts most), each as a short snippet. */
export function searchHistory(items: readonly HistoryItem[], query: string, max = 6, budget = 6_000): string {
  const q = query.trim();
  if (!q) return "Give words to look for.";
  const words = [...new Set(wordsOf(q))];
  const phrase = q.toLowerCase();
  const scored = items.map((it) => {
    const low = it.text.toLowerCase();
    let score = low.includes(phrase) ? 10 : 0;
    for (const w of words) if (low.includes(w)) score += 1;
    return { it, score, at: low.includes(phrase) ? low.indexOf(phrase) : Math.max(0, ...words.map((w) => low.indexOf(w)).filter((x) => x >= 0).slice(0, 1)) };
  }).filter((x) => x.score > 0 && x.score >= Math.min(words.length, 2))
    .sort((a, b) => b.score - a.score || b.it.n - a.it.n)
    .slice(0, max);
  if (!scored.length) return `Nothing in this chat's history matches "${q.slice(0, 80)}".`;
  const parts: string[] = [];
  let used = 0;
  for (const { it, at } of scored) {
    const start = Math.max(0, at - 300);
    const snip = `${start > 0 ? "…" : ""}${it.text.slice(start, at + 700)}${at + 700 < it.text.length ? "…" : ""}`;
    const block = `[message ${it.n}, ${it.who}]\n${snip}`;
    if (used + block.length > budget) break;
    parts.push(block);
    used += block.length;
  }
  return `${parts.join("\n\n")}\n\n(Whole message: history_search with message = its number.)`;
}

/** One message in full (all its pieces), capped. */
export function readHistoryMessage(items: readonly HistoryItem[], n: number, budget = 12_000): string {
  const mine = items.filter((it) => it.n === n);
  if (!mine.length) return `There is no message ${n} in this chat.`;
  const text = mine.map((it) => `[${it.who}]\n${it.text}`).join("\n\n");
  return text.length > budget ? `${text.slice(0, budget)}\n… (cut at ${budget} characters)` : text;
}

export function historyTool(transcript: (chatId: string) => readonly ChatMessage[], scope: ToolScope): Tool {
  return {
    def: {
      name: "history_search",
      description: "Search this chat's whole history word for word: the user's messages, replies, commands, tool outputs and errors, also from before a fresh session. Use it for any exact detail from earlier instead of guessing. Give words to find, or a message number to read that message in full.",
      schema: {
        type: "object",
        properties: {
          query: { type: "string", description: "Words or an exact phrase to find (an error, a name, a value)" },
          message: { type: "number", description: "A message number from a search result, to read it in full" },
        },
      },
    },
    kind: "note",
    describe: (i) => ({ summary: typeof i.message === "number" ? `Read message ${i.message} of this chat` : `Search this chat: ${String(i.query ?? "").slice(0, 80)}` }),
    async run(i) {
      // The current message is excluded: it is what the engine is answering now.
      const items = historyItems(transcript(scope.chatId).slice(0, -2));
      if (typeof i.message === "number" && Number.isInteger(i.message)) return { output: readHistoryMessage(items, i.message), is_error: false };
      if (typeof i.query !== "string" || !i.query.trim()) return { output: "Give query (words to find) or message (a number).", is_error: true };
      return { output: searchHistory(items, i.query), is_error: false };
    },
  };
}
