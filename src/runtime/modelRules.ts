// The person's own words about models ("backend: Sonnet", "use Codex for normal work", "not Sonnet, Terra medium"),
// saved as `model` lessons (lessons.ts). A rule that matches the work wins over the level's table, and the chip says
// so. It cannot break what the level promises: Saver still never uses Opus, and a missing engine keeps the table.

import { MODES } from "./chief/modes";
import { LEVEL_MODE, type AutoLevel, type Chosen, type Decision } from "./router";
import type { Lesson } from "../shared/protocol";

type Family = "sonnet" | "opus" | "haiku" | "codex";
export interface ModelRule {
  family: Family;
  /** A named Codex model: terra, luna, sol, astra. */
  codex?: string;
  effort?: "low" | "medium" | "high";
  /** The kinds of work it is for. All must match; none = any work. */
  tags: string[];
}

const NAMES = /\b(sonnet|opus|haiku|codex|terra|luna|astra|sol)\b/gi;
const NOT_BEFORE = /\b(?:not|no|never|don'?t|do not|instead of|without|stop using|avoid)\b[^,.;:]{0,20}$/i;
/** Work words a rule can name, and how the work shows it. */
const TAGS: Record<string, { rule: RegExp; work?: RegExp }> = {
  sensitive: { rule: /\b(sensitive|money|payments?|billing|auth\w*|migrations?|deploy\w*|secrets?|security)\b/i },
  normal: { rule: /\b(normal|usual|everyday|routine|ordinary|simple|small|mechanical|other)\b/i },
  plan: { rule: /\bplan(?:s|ning)?\b/i },
  chore: { rule: /\b(chores?|research|search(?:es|ing)?|reading logs?)\b/i },
  fix: { rule: /\b(fix(?:es|ing)?|bugs?|debug\w*)\b/i },
  backend: { rule: /\b(back ?-?end|server)\b/i, work: /\b(back ?-?end|server|api|database|endpoint|schema)\b|\.sql\b|(?:^|\/)(?:backend|server|api)\//i },
  frontend: { rule: /\b(front ?-?end|ui|screens?|design)\b/i, work: /\b(front ?-?end|ui|screen|page|widget|button|css|layout|component|design)\b|\.(?:tsx|jsx|css|dart)\b/i },
  tests: { rule: /\btests?\b/i, work: /\btests?\b/i },
  docs: { rule: /\b(docs?|documentation|readme)\b/i, work: /\b(docs?|documentation|readme)\b|\.md\b/i },
  flutter: { rule: /\bflutter\b/i, work: /\bflutter\b|\.dart\b/i },
};

const MODEL_WORD = "(?:sonnet|opus|haiku|codex|terra|luna|astra|sol)";
/** Words that make a sentence a wish: "use Sonnet", "I need lower model, Terra", "Sonnet use", "backend: Sonnet". */
const WISH = [
  new RegExp(`\\b(?:use|using|need|want|prefer|switch to|go with|always|only)\\b[^.!?;]{0,30}?\\b${MODEL_WORD}\\b`, "i"),
  new RegExp(`\\b${MODEL_WORD}\\b\\s+(?:codex\\s+)?(?:(?:low|medium|high)\\s+)?(?:use\\b|for\\b)`, "i"),
  new RegExp(`^[\\w /-]{3,40}:\\s*${MODEL_WORD}\\b`, "i"),
];
const QUESTION = /\?\s*$|^\s*(?:why|what|which|how|when|who|did|does|is|are|can you (?:tell|explain)|tell me)\b/i;
/** A wish for this one time only is not a rule. */
const ONCE = /\b(?:for (?:this|that)(?: one| task| time| message)?\b|this time|just now|right now)/i;

/** A sentence that states which model to use from now on. */
export function statesModelRule(sentence: string): boolean {
  const s = sentence.trim();
  return s.length <= 240 && !QUESTION.test(s) && !ONCE.test(s) && WISH.some((re) => re.test(s)) && !!parseRule(s);
}

export function parseRule(text: string): ModelRule | undefined {
  let named: { family: Family; codex?: string } | undefined;
  for (const m of text.matchAll(NAMES)) {
    const name = m[1]!.toLowerCase();
    if (NOT_BEFORE.test(text.slice(0, m.index))) continue;
    const family: Family = name === "sonnet" || name === "opus" || name === "haiku" ? name : "codex";
    if (!named) named = { family, ...(family === "codex" && name !== "codex" ? { codex: name } : {}) };
    else if (named.family === "codex" && family === "codex" && name !== "codex") named.codex ??= name;
  }
  if (!named) return undefined;
  // "medium" or "high" counts only as an effort word near the model, not "high priority".
  const effort = /\b(low|medium|high)\b(?!\s+(?:priority|quality|risk|level))/i.exec(text)?.[1]?.toLowerCase() as ModelRule["effort"];
  const tags = Object.entries(TAGS).filter(([, t]) => t.rule.test(text)).map(([name]) => name);
  return { ...named, ...(effort ? { effort } : {}), tags };
}

function fits(rule: ModelRule, d: Decision, words: string, paths: readonly string[]): boolean {
  // A rule about no kind of work is about doing the work: a Codex rule never takes plans, fixes or sensitive work by default.
  if (!rule.tags.length) return rule.family !== "codex" || (!d.sensitive && (d.role === "build" || d.role === "chore"));
  const all = [words, ...paths].join("\n");
  return rule.tags.every((tag) => {
    if (tag === "sensitive") return !!d.sensitive;
    if (tag === "normal") return !d.sensitive && (d.role === "build" || d.role === "chore");
    if (tag === "plan" || tag === "chore" || tag === "fix") return d.role === tag;
    return !!TAGS[tag]?.work && (TAGS[tag]!.work!.test(all) || paths.some((p) => TAGS[tag]!.work!.test(p)));
  });
}

export interface Matched { lesson: Lesson; rule: ModelRule; label: string }

/** The rule for this work: the most exact one wins, then the newest. */
export function matchRule(lessons: readonly Lesson[], d: Decision, words: string, paths: readonly string[] = [], off: ReadonlySet<string> = new Set()): Matched | undefined {
  const found = lessons.filter((l) => l.kind === "model" && !off.has(l.id) && !(l.hurt >= 2 && l.hurt > l.helped))
    .flatMap((lesson) => { const rule = parseRule(lesson.text); return rule && fits(rule, d, words, paths) ? [{ lesson, rule }] : []; })
    .sort((a, b) => b.rule.tags.length - a.rule.tags.length || b.lesson.created.localeCompare(a.lesson.created))[0];
  if (!found) return undefined;
  const topic = found.rule.tags.map((t) => (t === "sensitive" ? "sensitive" : t === "normal" ? "normal" : t === "chore" ? "chores" : t === "plan" ? "plans" : t === "fix" ? "fixes" : t)).join(" ");
  return { ...found, label: topic ? `your rule for ${topic}${/^(sensitive|normal)$/.test(topic) ? " work" : ""}` : "your rule" };
}

const MODEL = { sonnet: "claude-sonnet-5-5", opus: "claude-opus-5-5", haiku: "claude-haiku-5-5" } as const;
const NAME = { sonnet: "Sonnet", opus: "Opus", haiku: "Haiku", codex: "Codex" } as const;

/** The table's pick, changed by the rule when the level and the installed engines allow it. `applied` false keeps the table. */
export function applyRule(level: AutoLevel, d: Decision, table: Chosen, m: Matched, o: { codexModelIds: string[]; opusBlocked: boolean; opusToday?: number; claudeOut?: boolean }): { chosen: Chosen; applied: boolean } {
  const { rule, label } = m;
  const keep = (why: string) => ({ chosen: { ...table, note: `${why} (${label} was not used)` }, applied: false });
  const mode = MODES[LEVEL_MODE[level]];
  const tier = table.tier ?? d.tier;
  const k = tier === "fast" ? "fast" : tier === "base" ? "base" : "frontier";
  if (rule.family === "codex") {
    const named = rule.codex ? o.codexModelIds.find((id) => id.toLowerCase().includes(rule.codex!)) : undefined;
    const model = named ?? (o.codexModelIds.includes(mode.codex_models[k]) ? mode.codex_models[k] : undefined);
    if (!model) return keep("Codex is not available");
    const missing = rule.codex && !named ? ` This Codex has no ${rule.codex} model.` : "";
    return { chosen: { engine: "codex", model, effort: rule.effort ?? mode.codex[k], tier, note: `${NAME.codex}: ${label}.${missing}` }, applied: true };
  }
  if (o.claudeOut) return keep("Claude is at its limit");
  if (rule.family === "opus") {
    if (level === "saver") return keep("Saver does not use Opus");
    if (o.opusBlocked) return keep("The weekly Opus limit is nearly used up");
    if (mode.opus_per_day !== null && (o.opusToday ?? 0) >= mode.opus_per_day) return keep("Today's Opus chats are used up");
  }
  const effort = rule.family === "haiku" ? "low" : rule.effort ?? (tier === "fast" ? "low" : tier === "base" ? "medium" : level === "saver" ? "medium" : "high");
  return { chosen: { engine: "claude-code", model: MODEL[rule.family], effort, tier, note: `${NAME[rule.family]}: ${label}.` }, applied: true };
}
