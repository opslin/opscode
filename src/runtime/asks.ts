// The asks in a person's message, and a check against the engine's plan (docs/master-plan.md, Slice C). Local, no model:
// a long spoken message holds several asks; if one shares almost no words with any step of the plan, the screen says it
// "may be missing". It can be wrong (the engine may word things differently), so it only asks the person to look.

import { wordsOf } from "./memory";

const ACTION = /\b(add|make|create|build|fix|change|update|remove|delete|show|use|test|check|run|install|connect|replace|improve|write|set|send|open|implement|need|want|should|must|please|kindly|start|stop|move|rename|deploy|publish|support|handle|migrate|convert|design|integrate|enable|disable|clean|optimize|optimise|refactor|review|verify|explain|find|get|give|let|put|keep|try)\b/i;
const SPLIT = /(?<=[.!?])\s+|\n+|;\s+|,?\s+(?:and also|and then|then|also|one more thing|another thing|next|after that|and)\s+(?=(?:i|you|we|make|add|fix|change|update|remove|show|use|create|build|check|test|please|kindly|need|want))/i;

/** The separate asks of a message (at most 12, each under 220 characters). */
export function asksIn(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of text.split(SPLIT)) {
    const s = (raw ?? "").replace(/\s+/g, " ").trim().replace(/^(and|also|then|so|okay|ok|now)[,\s]+/i, "");
    if (s.split(" ").length < 4 || s.length > 220 || !ACTION.test(s)) continue;
    const key = wordsOf(s).join(" ");
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(s);
    if (out.length >= 12) break;
  }
  return out;
}

/** Asks that share almost no words with the plan. Only for messages with 3+ asks and plans with 2+ steps. */
export function missingAsks(asks: readonly string[], steps: readonly { step: string }[]): string[] {
  if (asks.length < 3 || steps.length < 2) return [];
  const plan = new Set(steps.flatMap((s) => wordsOf(s.step)));
  const out: string[] = [];
  for (const ask of asks) {
    const key = [...new Set(wordsOf(ask))].filter((w) => !ACTION.test(w));
    if (key.length < 3) continue;
    const shared = key.filter((w) => plan.has(w)).length;
    if (shared < Math.max(1, Math.ceil(key.length * 0.25))) out.push(ask);
  }
  return out;
}
