// Auto model for a Normal chat (docs/routing-plan.md, slice R1). Local, no model call, 0 tokens: from the person's message and
// what Opscode already knows about the task (plan, open errors, the last check), it decides a ROLE (plan / build / chore / fix)
// and a TIER (fast / base / frontier / opus), and the tier becomes a model through the same table the modes use (chief/modes.ts).
//
// Rules that protect quality and tokens:
//  - a switch costs one uncached re-read of the chat (each model has its own cache), so a short follow-up never switches;
//  - a fix after a failure goes one tier ABOVE the model that failed;
//  - a message that is not clearly easy goes to the higher tier, never the lower one;
//  - the person's own model pick turns Auto off (handled by the caller).

import { asksIn } from "./asks";
import { MODES, pickFor, type Mode, type ModeId, type Pick } from "./chief/modes";

export type AutoLevel = "max" | "balanced" | "saver";
export const AUTO_LEVELS: readonly AutoLevel[] = ["max", "balanced", "saver"];
export const LEVEL_MODE: Record<AutoLevel, ModeId> = { max: "godmode", balanced: "warlord", saver: "shinobi" };
export type Role = "plan" | "build" | "chore" | "fix";
export type RouteTier = "fast" | "base" | "frontier" | "opus";
const ORDER: RouteTier[] = ["fast", "base", "frontier", "opus"];

/** Stored on the chat: Auto is on when this exists. */
export interface AutoSetting {
  level: AutoLevel;
  /** Build and chore steps may run on Codex (plans and fixes stay on Claude Code). */
  codex_for_build?: boolean;
  /** The tier of the last Auto turn, for "one tier above the model that failed". */
  last_tier?: RouteTier;
}

/** Work where a wrong edit costs money, data or access: it gets a careful model even when typing it is easy. */
const SENSITIVE = /\b(?:payments?|pay ?outs?|billing|invoices?|refunds?|wallets?|money|(?<!git )checkout|razorpay|stripe|upi|commissions?|price calculation|pricing logic|auth(?:entication|orization)?|log[- ]?ins?|sign[- ]?in|passwords?|otps?|migrations?|migrat(?:e|es|ed|ing)|deploy\w*|production|secrets?|api[- ]keys?|credentials?|private keys?)\b|(?<![\w.])\.env\b/i;
const SENSITIVE_PATH = /(?:^|\/)(?:payments?|billing|checkout|wallets?|auth|migrations?|deploy(?:ment)?|secrets?)\/|(?:^|\/)\.env(?:\.|$)|(?:payment|billing|checkout|wallet|auth(?!or)|migration|deploy|secret|credential)[\w.-]*\.(?:ts|tsx|js|dart|py|go|rb|java|kt|swift|sql|ya?ml|json|sh)$/i;

/** The word or file that makes a piece of work sensitive, if any. */
export function sensitiveIn(text: string, paths: readonly string[] = []): string | undefined {
  return SENSITIVE.exec(text)?.[0].toLowerCase() ?? paths.find((p) => SENSITIVE_PATH.test(p));
}

export interface RouteIn {
  text: string;
  /** Opscode itself is sending this plan step now (auto-continue by step): build it on the tier its size says. */
  forceStep?: { step: string; size?: "hard" | "normal" | "chore"; done_when?: string; risks?: string[] };
  /** Files the failing or running work touched, so a sensitive area counts even when the words do not name it. */
  paths?: string[];
  plan?: { step: string; status: "pending" | "in_progress" | "done"; size?: "hard" | "normal" | "chore" }[];
  openErrors: number;
  /** The last reply ended with a red item on its check card. */
  lastCheckRed: boolean;
  lastTier?: RouteTier;
  /** The chat already has a conversation with a model. */
  hasHistory: boolean;
}

export interface Decision {
  role: Role; tier: RouteTier; reasons: string[];
  /** Not enough to decide: keep the current model. */
  stay: boolean;
  /** The word or file that makes this sensitive work. */
  sensitive?: string;
  /** For a plan: big and hard to undo. Only such a plan may use Opus in Balanced. */
  big?: boolean;
}

const HARD = /\b(payments?|billing|stripe|razorpay|checkout|auth(?:entication|orization)?|login|sign[- ]?in|passwords?|tokens?|permissions?|security|secure|encrypt\w*|migrat\w+|schema|database|transactions?|concurren\w+|race condition|architecture|refactor\w*|from scratch|whole app|multi[- ]tenant|deploy\w*|ci\/cd|dns|cloudflare|webhooks?|serverless|infra\w*|offline sync|cache invalidation)\b/i;
const EASY = /\b(typo|rename|renam\w+|labels?|copy|wording|colou?rs?|fonts?|padding|margin|spacing|icons?|run (?:the )?tests?|format|lint|comment|bump|version|translate)\b/i;
const QUESTION = /^\s*(what|why|how|where|which|who|when|can you explain|explain|show me|tell me|is there|does)\b/i;
const BUILDWORD = /\b(add|build|create|implement|make|design|develop|write|integrate|support|new feature|set ?up)\b/i;
const FIXWORD = /\b(still|again|not working|doesn'?t work|does not work|isn'?t working|failed|failing|error|broken|crash\w*|bug|wrong)\b/i;
const GO = /^\s*(go|go ahead|continue|proceed|yes|yep|ok|okay|start|do it|build it|sounds good|looks good|next|approved?)\b[\s.!]*$/i;
const PLANWORD = /\b(plan|roadmap|strategy|break (?:it )?down|steps? to)\b/i;
const HARD_TO_UNDO = /\b(migrat\w+|schema|database|architecture|from scratch|whole app|multi[- ]tenant|payments?|billing|auth\w*|security|data model|rewrite)\b/i;

/** The tier a planned step of this size runs on. A step with no size counts as normal. */
export const sizeTier = (size: "hard" | "normal" | "chore" | undefined): RouteTier => (size === "hard" ? "frontier" : size === "chore" ? "fast" : "base");

const up = (t: RouteTier): RouteTier => ORDER[Math.min(ORDER.length - 1, ORDER.indexOf(t) + 1)]!;
const max = (a: RouteTier, b: RouteTier): RouteTier => (ORDER.indexOf(a) >= ORDER.indexOf(b) ? a : b);

export function decide(i: RouteIn): Decision {
  const d = decideRole(i);
  const step = i.forceStep;
  const next = (i.plan ?? []).find((s) => s.status === "in_progress") ?? (i.plan ?? []).find((s) => s.status !== "done");
  // The words of the work itself: the step Opscode sends, the step a go-ahead starts, else the person's message.
  const words = step ? [step.step, step.done_when ?? "", ...(step.risks ?? [])].join(" ") : GO.test(i.text.trim()) && next ? next.step : i.text;
  const sensitive = sensitiveIn(words, step ? [] : i.paths);
  const text = i.text.trim();
  return {
    ...d, ...(sensitive ? { sensitive } : {}),
    ...(d.role === "plan" ? { big: HARD_TO_UNDO.test(text) && (asksIn(text).length >= 2 || text.length > 100) } : {}),
  };
}

function decideRole(i: RouteIn): Decision {
  const text = i.text.trim();
  const asks = asksIn(text).length;
  const hard = HARD.test(text);
  const open = (i.plan ?? []).filter((s) => s.status !== "done");
  const nextStep = open.find((s) => s.status === "in_progress") ?? open[0];
  const reasons: string[] = [];

  // Opscode sends a plan step: the size the planner gave it decides (a hard area in its words can raise it, never lower it).
  if (i.forceStep) {
    const st = i.forceStep;
    const t = st.size ? sizeTier(st.size) : HARD.test(st.step) ? "frontier" : "base";
    return { role: "build", tier: st.size === "chore" || !HARD.test(st.step) ? t : max(t, "frontier"), reasons: [`plan step: "${st.step.slice(0, 60)}"${st.size ? ` (${st.size})` : ""}`], stay: false };
  }

  // A fix after something failed: one tier above the model that failed (never below base).
  if ((i.openErrors > 0 || i.lastCheckRed || (i.hasHistory && FIXWORD.test(text))) && i.hasHistory && (FIXWORD.test(text) || i.openErrors > 0 || i.lastCheckRed)) {
    const from = i.lastTier ?? "base";
    reasons.push(i.openErrors > 0 ? "a command still fails" : i.lastCheckRed ? "the last check was red" : "you said it is still wrong");
    // Opus already had a go: there is no tier above it, and staying on it made one "fix" after another run on Opus.
    reasons.push(from === "opus" ? "the last model was Opus: a fix does not start on Opus again" : `one tier above the last model (${from})`);
    return { role: "fix", tier: from === "opus" ? "frontier" : max("base", up(from)), reasons, stay: false };
  }

  // The go-ahead for a plan that is waiting: build its next step; a hard step goes to the higher tier.
  if (GO.test(text) && nextStep) {
    const stepHard = HARD.test(nextStep.step);
    reasons.push(`go-ahead: next step is "${nextStep.step.slice(0, 60)}"${nextStep.size ? ` (${nextStep.size})` : ""}`);
    if (stepHard) reasons.push("the step touches a hard area");
    const sized = (nextStep as { size?: "hard" | "normal" | "chore" }).size;
    return { role: "build", tier: sized ? (sized === "chore" ? "fast" : sized === "hard" || stepHard ? "frontier" : "base") : stepHard ? "frontier" : "base", reasons, stay: false };
  }

  // A new, big piece of work: plan first, on the strongest tier.
  // (An old plan with open steps does not stop this: an explicit ask for a plan, or three or more asks, is new or changed work.)
  if ((open.length === 0 && ((hard && BUILDWORD.test(text) && text.length > 120) || (BUILDWORD.test(text) && text.length > 400))) || PLANWORD.test(text) || asks >= 3) {
    if (PLANWORD.test(text)) reasons.push("you asked for a plan");
    if (asks >= 3) reasons.push(`${asks} separate asks`);
    if (hard) reasons.push("it touches a hard area");
    if (text.length > 400) reasons.push("a long, detailed request");
    return { role: "plan", tier: "opus", reasons, stay: false };
  }

  // A small, easy change: the fast tier.
  if (EASY.test(text) && !hard && asks <= 1 && text.length < 220 && !QUESTION.test(text)) {
    return { role: "chore", tier: "fast", reasons: ["a small, easy change"], stay: false };
  }

  // A question about the code: base (reading the code well matters more than speed).
  if (QUESTION.test(text) && !BUILDWORD.test(text)) {
    return { role: "chore", tier: hard ? "frontier" : "base", reasons: [hard ? "a question in a hard area" : "a question about the code"], stay: false };
  }

  // Build: hard areas and several asks go to the higher tier.
  if (hard || asks >= 2) {
    if (hard) reasons.push("it touches a hard area");
    if (asks >= 2) reasons.push(`${asks} asks`);
    return { role: "build", tier: "frontier", reasons, stay: false };
  }

  // A short follow-up with nothing to judge by: keep the model (a switch would re-read the whole chat for nothing).
  if (i.hasHistory && text.length < 40) return { role: "build", tier: i.lastTier ?? "base", reasons: ["a short follow-up: same model"], stay: true };

  // Not clearly easy: the higher tier, not the lower one.
  if (BUILDWORD.test(text) && text.length > 80) return { role: "build", tier: "frontier", reasons: ["a feature request: higher tier to be safe"], stay: false };
  return { role: "build", tier: "base", reasons: ["a normal change"], stay: false };
}

export interface Chosen { engine: "claude-code" | "codex"; model?: string; effort?: string; /** The tier it really runs on, when the level lowered it. */ tier?: RouteTier; /** Why this is not the plain table pick (shown on the chip). */ note?: string }

export interface ChooseOptions {
  codexForBuild: boolean; codexModelIds: string[]; opusBlocked: boolean; opusToday?: number;
  /** Claude is at its plan limit. */
  claudeOut?: boolean;
}

const codexPick = (mode: Mode, tier: RouteTier, o: ChooseOptions): Chosen | undefined => {
  const k = tier === "fast" ? "fast" : tier === "base" ? "base" : "frontier";
  const want = mode.codex_models[k];
  return o.codexModelIds.includes(want) ? { engine: "codex", model: want, effort: mode.codex[k] } : undefined;
};

/**
 * The tier as an engine, model and effort (docs/self-improve-v2-plan.md, Part C). Claude understands, plans and takes the
 * sensitive work; a cheaper model types the normal steps. Max keeps the mode's own table.
 */
export function chooseModel(level: AutoLevel, d: Decision, o: ChooseOptions): Chosen {
  const mode: Mode = MODES[LEVEL_MODE[level]];
  const lower = (tier: RouteTier, note: string): Chosen => ({ ...chooseModel(level, { ...d, tier }, o), tier, note });
  // A fix that failed twice gets a short advice from a stronger model instead of moving the whole turn to Opus.
  if (level !== "max" && d.role === "fix" && d.tier === "opus") return lower("frontier", "A fix does not move to Opus: a stuck one gets short advice instead.");
  // Saver promises "Sonnet for almost everything": it never picks Opus by itself, not even for a plan.
  if (level === "saver" && d.tier === "opus") return lower("frontier", "Saver does not use Opus: this runs one tier down.");
  if (level === "balanced" && d.role === "plan" && d.tier === "opus" && d.big === false) return lower("frontier", "Opus is for big plans that are hard to undo: this one runs on Sonnet.");
  if (level !== "max" && d.sensitive && d.role !== "plan" && !o.claudeOut) {
    const tier = d.tier === "fast" ? "base" : d.tier;
    return { engine: "claude-code", model: mode.tiers.frontier.model, effort: level === "saver" ? "medium" : "high", tier, note: `Sonnet: sensitive work (${d.sensitive}).` };
  }
  if (level === "saver" && d.role === "chore" && d.tier === "fast") {
    const spare = o.claudeOut ? codexPick(mode, "fast", o) : undefined;
    return spare ? { ...spare, note: "Claude is at its limit: this chore runs on Codex." } : { engine: "claude-code", model: mode.tiers.fast.model, effort: mode.tiers.fast.effort };
  }
  if (o.codexForBuild && (d.role === "build" || d.role === "chore")) {
    const codex = codexPick(mode, d.tier, o);
    if (codex) return codex;
  }
  if (level === "saver" && d.role === "build" && d.tier === "base") return { engine: "claude-code", model: mode.tiers.base.model, effort: "low" };
  const r = pickFor(mode, d.tier, "build", o.opusToday ?? 0, o.opusBlocked);
  const p: Pick = r.pick;
  return { engine: "claude-code", model: p.model, effort: p.effort, ...(r.note ? { note: r.note } : {}) };
}

/** The tier a chat model sits on, to know what "one above the last" means (unknown models count as base). */
export function tierOfModel(engine: string | undefined, model: string | undefined, effort: string | undefined, level: AutoLevel): RouteTier {
  const mode = MODES[LEVEL_MODE[level]];
  if (engine === "claude-code" && model) {
    if (/haiku/i.test(model)) return "fast";
    if (/opus/i.test(model)) return "opus";
    return effort === "high" ? "frontier" : "base";
  }
  if (engine === "codex" && model) {
    if (model === mode.codex_models.fast) return "fast";
    if (model === mode.codex_models.frontier) return "frontier";
  }
  return "base";
}
