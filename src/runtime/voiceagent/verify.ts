// Verify-until-done for the voice agent's workers (voice mode step 7). When a worker's turn ends, Opscode checks locally (doneCheck, no
// model) whether the work was really proven. If not, the worker is sent back, silently, to fix and verify end to end; the person hears
// only the outcome. This module is the decision only (pure, so it can be tested alone); voiceagent/index.ts does the sending.

import type { CheckCode, CheckItem } from "../doneCheck";
import { blockedText, type Blocker } from "../envBlock";

/** How many times Opscode sends a worker back by itself after one instruction from the agent. */
export const VERIFY_ROUNDS = 2;

/** The kinds of finding that mean "not proven yet" (the others, like a swallowed error, are advice and never push the worker). */
const PUSH: ReadonlySet<CheckCode> = new Set<CheckCode>(["still_failing", "apk_no_env", "tests_not_run", "claimed_untested", "ui_unseen"]);

const BLOCK = /\b(?:docker|flutter|dart|node|npm|jdk|java|gradle|android sdk|sdk|xcode|simulator|emulator|database|postgres(?:ql)?|redis|server|device|tool|command)\b[^.\n]{0,60}\b(?:is|was|are|were|seems?)?\s*(?:missing|not installed|not found|unavailable|not available|not running|down|isn'?t installed|isn'?t running|not set up)\b|\b(?:no|missing|without)\s+(?:docker|flutter|jdk|java|android sdk|sdk|xcode|simulator|emulator|database|device)\b|command not found|\b(?:could not|couldn'?t|unable to|cannot|can'?t|did not|didn'?t)\s+(?:run|verify|test|start|connect|build|launch|reach)\b|\b(?:still |remain(?:s)? |is |are )?blocked\b|not (?:been )?verified|unverified/i;
/** A sentence that says the problem was worked around is not a blocker. */
const SOLVED = /\b(?:even though|instead|work(?:ed)? ?around|workaround|used (?:a |an |the )?(?:local|isolated|temporary|scratch)|so i used)\b/i;

const sentences = (t: string): string[] => t.replace(/\r/g, "").split(/(?<=[.!?:])\s+|\n+/).map((x) => x.replace(/[*_`>#-]+/g, " ").replace(/\[([^\]]+)\]\([^)]*\)/g, "$1").replace(/\s+/g, " ").trim()).filter((x) => x.length > 8);

/**
 * The exact blocker a worker reported at the end of its reply (a missing SDK, Docker down, a command that was not found), or undefined.
 * Only the end of the reply counts, and a sentence that says it was worked around does not.
 */
export function blockerIn(reply: string, extra: string[] = []): string | undefined {
  const end = reply.trim().slice(-900);
  for (const s of [...sentences(end), ...extra.flatMap((e) => sentences(e).slice(-2))]) {
    if (/:$/.test(s) && s.length < 80) continue; // a lead-in ("Two checks remain blocked:"): the sentences after it say what
    if (BLOCK.test(s) && !SOLVED.test(s)) return s.length > 220 ? `${s.slice(0, 220)}…` : s;
  }
  return undefined;
}

export type Verdict =
  | { kind: "ok" }
  | { kind: "retry"; message: string; reasons: string[] }
  | { kind: "report"; open: string[]; blocker?: string };

export interface VerifyInput {
  items: CheckItem[];
  reply: string;
  /** Commands that still fail: their last output lines can name the blocker too. */
  tails?: string[];
  /** A failure of this computer still standing (envBlock.ts): another round cannot pass. */
  blocked?: Blocker;
  /** How many automatic rounds already happened. */
  round: number;
  max?: number;
}

const plain = (t: string): string => t.replace(/`/g, "").replace(/\s+/g, " ").trim();

export function verdictOf(i: VerifyInput): Verdict {
  const max = i.max ?? VERIFY_ROUNDS;
  const reasons = i.items.filter((x) => (x.code ? PUSH.has(x.code) : x.level === "fail")).map((x) => plain(x.text));
  if (i.blocked) return { kind: "report", open: reasons.length ? reasons.slice(0, 4) : [plain(i.blocked.line)], blocker: blockedText(i.blocked) };
  const blocker = blockerIn(i.reply, i.tails ?? []);
  if (blocker && !reasons.length) reasons.push(`You reported a blocker: ${blocker}`);
  if (!reasons.length) return { kind: "ok" };
  if (i.round >= max) return { kind: "report", open: reasons.slice(0, 4), ...(blocker ? { blocker } : {}) };
  return { kind: "retry", reasons: reasons.slice(0, 4), message: fixMessage(reasons, !!blocker, i.round + 1, max) };
}

/** What the worker is told (it cannot hear the conversation, so this is complete). */
export function fixMessage(reasons: string[], blocked: boolean, round: number, max: number): string {
  const list = reasons.slice(0, 4).map((r) => `- ${r}`).join("\n");
  return [
    `Opscode checked your last reply and the work is not proven yet (automatic check ${round} of ${max}):`,
    list,
    "Fix what is wrong, then verify it end to end on the real thing: run the exact checks from the Done when of your brief and look at the result (run the tests, run the app or the screen, call the real endpoint). Do not say it works unless you saw it work.",
    blocked ? "If a tool or environment is blocking you (a missing SDK, Docker not running, no device), keep every constraint from your brief and look for another way first: search the usual places for the tool that is installed (~/dev-tools, nvm, brew), use a local or scratch database instead of Docker, run the code path directly, use another simulator. Do not download or install anything your brief said not to, and do not touch live systems. If it is truly impossible, say the exact blocker, what you tried, and what is verified so far, then stop." : "If you cannot verify something, say exactly what and why.",
    "Reply briefly: what you fixed, what you ran, what you saw.",
  ].join("\n");
}
