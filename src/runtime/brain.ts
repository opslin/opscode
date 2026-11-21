// The project brain: one short, checked summary of what every engine should know about a project, built from the
// files that already exist (CLAUDE.md, AGENTS.md, GEMINI.md, Claude's memory list, the person's taste file), and
// given to each engine in the part it does not read by itself. docs/master-plan.md, Phase 1.
//
// Why short: models do worse as the context grows (Chroma "context rot", Lost in the Middle), so the brain keeps the
// rules in full and lists notes as one line with a path; the engine opens a note only when its task needs it.

import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";

/** The engines, as ids used by chats ("claude-code", "codex", "antigravity", "qoder", "api"). */
export type BrainEngine = string;

export interface BrainPart {
  kind: "rules" | "memory" | "feedback" | "taste";
  /** What the person sees on the "What every engine knows" page, e.g. "dealker-app/CLAUDE.md". */
  label: string;
  path?: string;
  /** The engines that already read this by themselves (so it is left out of their brain). */
  readBy: BrainEngine[];
  text: string;
  tokens: number;
  /** Lines dropped because another file already said the same. */
  deduped?: number;
}

export interface Brain {
  parts: BrainPart[];
  /** Things that look wrong or out of date, shown to the person; nothing is changed. */
  conflicts: string[];
}

/** The budget for the brain: about 3,000 tokens (rules about 2,000, the notes list about 1,000). */
export const BRAIN_BUDGET_CHARS = 12_000;
const RULE_FILES = ["CLAUDE.md", "AGENTS.md", "GEMINI.md"] as const;
const NATIVE: Record<string, BrainEngine[]> = {
  "CLAUDE.md": ["claude-code"],
  "AGENTS.md": ["codex", "antigravity", "qoder"],
  "GEMINI.md": ["antigravity"],
};
const PRIORITY_HEADING = /rule|hard|never|always|must|source.of.truth|brand|do not|don't|security|secret/i;
export const tokensOf = (s: string): number => Math.ceil(s.length / 4);
const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const norm = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

function readText(path: string, max = 200_000): string | undefined {
  try {
    if (!statSync(path).isFile()) return undefined;
    return readFileSync(path, "utf8").slice(0, max);
  } catch {
    return undefined;
  }
}

/** Claude Code keeps a project's memory under <claude home>/projects/<the folder path with every non-letter as "-">/memory. */
export function claudeMemoryDir(root: string): string {
  const home = process.env.OPSCODE_CLAUDE_HOME || process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
  return join(home, "projects", root.replace(/[^A-Za-z0-9]/g, "-"), "memory");
}

/** The rule files of a project: in the folder itself and one level down (the apps of a multi-app workspace). */
export function findRuleFiles(root: string): { path: string; label: string; name: string; inRoot: boolean }[] {
  const out: { path: string; label: string; name: string; inRoot: boolean }[] = [];
  const dirs: { dir: string; inRoot: boolean }[] = [{ dir: root, inRoot: true }];
  try {
    for (const e of readdirSync(root, { withFileTypes: true }).slice(0, 400)) {
      if (e.isDirectory() && !e.name.startsWith(".") && e.name !== "node_modules" && e.name !== "_reference" && dirs.length < 31) dirs.push({ dir: join(root, e.name), inRoot: false });
    }
  } catch { /* unreadable folder: no files */ }
  for (const { dir, inRoot } of dirs) {
    for (const name of RULE_FILES) {
      const p = join(dir, name);
      if (existsSync(p) && statSync(p).isFile()) out.push({ path: p, label: inRoot ? name : `${relative(root, dir)}/${name}`, name, inRoot });
    }
  }
  return out;
}

/** A rules file cut to a size: the rules sections in full, the other sections as a heading and "open the file". */
export function shrinkRules(text: string, path: string, max: number): string {
  if (text.length <= max) return text.trim();
  const sections: { head: string; body: string }[] = [];
  let cur = { head: "", body: "" };
  for (const line of text.split("\n")) {
    if (/^#{1,3}\s/.test(line)) { sections.push(cur); cur = { head: line, body: "" }; }
    else cur.body += `${line}\n`;
  }
  sections.push(cur);
  let out = "";
  const later: string[] = [];
  for (const s of sections) {
    const full = `${s.head}\n${s.body}`.trim();
    if (!s.head || PRIORITY_HEADING.test(s.head)) {
      if (out.length + full.length + 1 <= max) out += `${full}\n\n`;
      else {
        // A rules section is never dropped: it is cut at a whole line, and the rest is left in the file.
        const room = max - out.length - 40;
        const cut = room > 200 ? full.slice(0, room).replace(/\n[^\n]*$/, "") : "";
        if (cut) out += `${cut}\n(…the rest of this section is in the file)\n\n`;
        later.push(s.head);
      }
    } else later.push(s.head);
  }
  const rest = later.filter(Boolean).map((h) => h.replace(/^#+\s*/, "")).join("; ");
  const tail = rest ? `(More in ${path}: ${rest}.)` : "";
  return clip(`${out.trim()}\n\n${tail}`.trim(), max + 400);
}

/** A rule line (bullet or numbered), as the same text in lower case, to spot the same rule written in two files. */
const isRuleLine = (l: string): boolean => /^\s*([-*]|\d+[.)])\s+\S/.test(l);

function dedupe(text: string, seen: Set<string>): { text: string; dropped: number } {
  let dropped = 0;
  const kept: string[] = [];
  for (const line of text.split("\n")) {
    if (isRuleLine(line)) {
      const k = norm(line);
      if (k.length > 24 && seen.has(k)) { dropped++; continue; }
      if (k.length > 24) seen.add(k);
    }
    kept.push(line);
  }
  return { text: kept.join("\n"), dropped };
}

/** Lines of a rules file that name a file which is not there, or claim "no git repo" where one exists. */
export function findConflicts(file: { path: string; label: string }, text: string): string[] {
  const out: string[] = [];
  const dir = dirname(file.path);
  if (/\bno git repo\b|do not `?git init`?|don't `?git init`?/i.test(text) && existsSync(join(dir, ".git"))) {
    out.push(`${file.label} says there is no git repo, but ${relative(dirname(dir), dir) || "this folder"} is one now. Every engine that reads it gets a wrong rule.`);
  }
  const seen = new Set<string>();
  for (const m of text.matchAll(/`((?:\.\.?\/)?[\w./-]+\.md)`/g)) {
    const ref = m[1]!;
    if (seen.has(ref) || ref.includes("*") || seen.size >= 6) continue;
    seen.add(ref);
    if (!existsSync(resolve(dir, ref)) && !existsSync(resolve(dir, "..", ref))) out.push(`${file.label} mentions ${ref}, which does not exist.`);
  }
  return out;
}

/** Claude's memory index as one line per note: title, what it is for, where it is. Feedback notes are the person's own rules. */
export function memoryParts(dir: string): BrainPart[] {
  const index = readText(join(dir, "MEMORY.md"), 60_000);
  if (!index) return [];
  const notes: string[] = [];
  const feedback: string[] = [];
  for (const line of index.split("\n")) {
    const m = /^\s*-\s*\[([^\]]+)\]\(([^)]+)\)\s*(?:[—–-]\s*(.*))?$/.exec(line);
    if (!m) continue;
    const [, title, file, hook = ""] = m;
    const path = join(dir, file!);
    if (/^feedback[-_]/i.test(file!)) feedback.push(`- ${clip(hook || title!, 220)}`);
    else notes.push(`- ${title}${hook ? `: ${clip(hook, 100)}` : ""} → ${path}`);
  }
  const parts: BrainPart[] = [];
  if (feedback.length) {
    const text = `## Your own rules (from your feedback)\n${feedback.join("\n")}`;
    parts.push({ kind: "feedback", label: "Claude memory: your feedback rules", path: join(dir, "MEMORY.md"), readBy: ["claude-code"], text, tokens: tokensOf(text) });
  }
  if (notes.length) {
    let body = notes.join("\n");
    if (body.length > 4_500) body = `${body.slice(0, 4_500).replace(/\n[^\n]*$/, "")}\n- (more notes in ${join(dir, "MEMORY.md")})`;
    const text = `## Notes (open one only when your task needs it)\n${body}`;
    parts.push({ kind: "memory", label: `Claude memory: ${notes.length} notes`, path: join(dir, "MEMORY.md"), readBy: ["claude-code"], text, tokens: tokensOf(text) });
  }
  return parts;
}

/** Builds the brain of a project from its files. `tasteFile` is Opscode's own file for the person's taste. */
export function compileBrain(root: string, opts: { tasteFile?: string; memoryDir?: string; budget?: number } = {}): Brain {
  const budget = opts.budget ?? BRAIN_BUDGET_CHARS;
  const parts: BrainPart[] = [];
  const conflicts: string[] = [];
  const seen = new Set<string>();
  const files = findRuleFiles(root);
  // Rules get 80% of the budget. A short file takes what it needs; the long ones share the rest.
  const loaded: { f: (typeof files)[number]; text: string; dropped: number }[] = [];
  for (const f of files) {
    const raw = readText(f.path);
    if (!raw?.trim()) continue;
    conflicts.push(...findConflicts(f, raw));
    const d = dedupe(raw, seen);
    loaded.push({ f, text: d.text, dropped: d.dropped });
  }
  const room = new Map<string, number>();
  let left = Math.floor(budget * 0.8);
  [...loaded].sort((a, b) => a.text.length - b.text.length).forEach((x, i, all) => {
    const share = Math.max(1_200, Math.floor(left / (all.length - i)));
    const give = Math.min(x.text.length + 40, share);
    room.set(x.f.path, give);
    left -= give;
  });
  for (const { f, text: dedupedText, dropped } of loaded) {
    const d = { text: dedupedText, dropped };
    const body = shrinkRules(d.text, f.path, room.get(f.path) ?? 1_500);
    const text = `## Rules from ${f.label}\n${body}`;
    parts.push({ kind: "rules", label: f.label, path: f.path, readBy: f.inRoot ? (NATIVE[f.name] ?? []) : [], text, tokens: tokensOf(text), ...(d.dropped ? { deduped: d.dropped } : {}) });
  }
  const taste = opts.tasteFile ? readText(opts.tasteFile, 20_000)?.trim() : undefined;
  if (taste) {
    const text = `## Your taste (design and code preferences)\n${clip(taste, 2_500)}`;
    parts.unshift({ kind: "taste", label: "Your taste file", ...(opts.tasteFile ? { path: opts.tasteFile } : {}), readBy: [], text, tokens: tokensOf(text) });
  }
  parts.push(...memoryParts(opts.memoryDir ?? claudeMemoryDir(root)));
  return { parts, conflicts };
}

export const BRAIN_HEADER = "# Project knowledge (the same for every engine; Opscode compiled it)\nFollow the rules. Your own notes are listed with their paths: open one only when your task needs it.";

export interface EngineBrain {
  /** What this engine is given (empty when it already reads everything itself). */
  text: string;
  /** Changes when what this engine should know changes. */
  version: string;
  tokens: number;
  /** The parts left out because this engine reads them by itself. */
  skipped: string[];
}

/** The brain for one engine: every part it does not read by itself. */
export function brainFor(brain: Brain, engine: BrainEngine, budget = BRAIN_BUDGET_CHARS): EngineBrain {
  const mine = brain.parts.filter((p) => !p.readBy.includes(engine));
  const skipped = brain.parts.filter((p) => p.readBy.includes(engine)).map((p) => p.label);
  if (!mine.length) return { text: "", version: "", tokens: 0, skipped };
  let text = `${BRAIN_HEADER}\n\n${mine.map((p) => p.text).join("\n\n")}`;
  if (text.length > budget + 2_000) text = `${text.slice(0, budget + 2_000)}\n… (cut: open the files listed above for the rest)`;
  return { text, version: createHash("sha1").update(text).digest("hex").slice(0, 12), tokens: tokensOf(text), skipped };
}

/** What a running chat is told when its rules changed since the last turn it saw. */
export const brainUpdateNote = (text: string): string => `The project rules changed since your last turn. These are the current ones (replace what you knew):\n\n${text}`;
