// A second model reviews the finished work (docs/routing-plan.md, slice R4). The reviewer is from the OTHER model family than the one that
// wrote the code (Claude Code <-> Codex), because a different family has different blind spots. It runs in a hidden read-only chat, gets
// only the task, the plan step, the checks and the diff, and answers in a fixed line form that Opscode turns into items on the check card.
// Deciding when to review, choosing the reviewer, building the prompt and reading the answer are all local: no tokens until the review runs.

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MODES, pickFor } from "./chief/modes";
import { LEVEL_MODE, type AutoLevel } from "./router";

export type ReviewSetting = "off" | "auto" | "always";
export const REVIEW_SETTINGS: readonly ReviewSetting[] = ["off", "auto", "always"];

const CODE = /\.(ts|tsx|js|jsx|mjs|cjs|dart|py|go|rs|java|kt|swift|rb|php|cs|vue|svelte|sql|sh)$/i;
const TEST = /(_test\.dart|\.test\.|\.spec\.|\/test\/|\/tests\/|__tests__)/i;
const HARD_PATH = /(payment|billing|checkout|auth|login|password|token|security|migrat|schema|webhook|crypto|permission|firebase|rules)/i;
export const MIN_CHANGED_LINES = 40;
const DIFF_CHARS = 14_000;

export interface Diff { files: { path: string; added: number; removed: number }[]; lines: number; text: string; sig: string }

function git(root: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => execFile("git", args, { cwd: root, timeout: 10_000, maxBuffer: 16 * 1024 * 1024 }, (err, out) => resolve(err ? null : String(out))));
}

/** What changed in the working tree since the last commit (code files only), as a diff the reviewer can read. Null when it is not a git project. */
export async function workingDiff(root: string): Promise<Diff | null> {
  const stat = await git(root, ["diff", "--numstat", "HEAD"]);
  if (stat === null) return null;
  const files: Diff["files"] = [];
  for (const l of stat.split("\n")) {
    const m = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(l);
    if (m && CODE.test(m[3]!)) files.push({ path: m[3]!, added: m[1] === "-" ? 0 : Number(m[1]), removed: m[2] === "-" ? 0 : Number(m[2]) });
  }
  const untracked = ((await git(root, ["ls-files", "--others", "--exclude-standard"])) ?? "").split("\n").filter((p) => p && CODE.test(p)).slice(0, 20);
  const newText: { path: string; body: string }[] = [];
  for (const p of untracked) {
    try { const body = readFileSync(join(root, p), "utf8"); files.push({ path: p, added: body.split("\n").length, removed: 0 }); newText.push({ path: p, body }); } catch { /* gone */ }
  }
  if (!files.length) return { files: [], lines: 0, text: "", sig: "" };
  const parts: string[] = [];
  let used = 0;
  const room = (): number => DIFF_CHARS - used;
  const tracked = files.filter((f) => !untracked.includes(f.path)).sort((a, b) => b.added + b.removed - (a.added + a.removed));
  for (const f of tracked) {
    if (room() < 400) { parts.push(`(more changed files not shown: ${tracked.slice(tracked.indexOf(f)).map((x) => x.path).join(", ")}; read them if you need to)`); break; }
    const d = (await git(root, ["diff", "-U3", "HEAD", "--", f.path])) ?? "";
    const cut = d.length > room() ? `${d.slice(0, Math.max(0, room() - 60))}\n… (cut: read ${f.path} for the rest)` : d;
    parts.push(cut); used += cut.length;
  }
  for (const n of newText) {
    if (room() < 400) { parts.push(`(new files not shown: ${newText.slice(newText.indexOf(n)).map((x) => x.path).join(", ")})`); break; }
    const body = n.body.length > Math.min(room(), 5000) ? `${n.body.slice(0, Math.min(room(), 5000))}\n… (cut: read ${n.path} for the rest)` : n.body;
    const block = `--- new file: ${n.path}\n${body}`;
    parts.push(block); used += block.length;
  }
  const text = parts.join("\n");
  const lines = files.reduce((n, f) => n + f.added + f.removed, 0);
  return { files, lines, text, sig: createHash("sha1").update(text).digest("hex").slice(0, 16) };
}

/** Worth a review: enough changed code, or a hard area (payments, auth, schema...), and not only tests. */
export function worthReviewing(d: Diff | null): boolean {
  if (!d || !d.files.length) return false;
  const real = d.files.filter((f) => !TEST.test(f.path));
  if (!real.length) return false;
  return real.reduce((n, f) => n + f.added + f.removed, 0) >= MIN_CHANGED_LINES || real.some((f) => HARD_PATH.test(f.path));
}

export interface Reviewer { engine: "claude-code" | "codex"; model?: string; effort?: string; label: string }

/** The reviewer is from the other family than the writer. If that family is not available, a different Claude model; never the writer's own model when another exists. */
export function pickReviewer(level: AutoLevel, writer: { engine: string; model?: string }, o: { codexModelIds: string[]; opusBlocked: boolean; codexInstalled?: boolean }): Reviewer {
  const mode = MODES[LEVEL_MODE[level]];
  const claudeSide = (): Reviewer => {
    const r = pickFor(mode, undefined, "review", 0, o.opusBlocked).pick;
    return { engine: "claude-code", model: r.model, effort: r.effort, label: /opus/i.test(r.model) ? "Claude Opus" : "Claude Sonnet" };
  };
  if (writer.engine === "codex") return claudeSide();
  for (const k of ["frontier", "base"] as const) {
    const m = mode.codex_models[k];
    if (o.codexModelIds.includes(m)) return { engine: "codex", model: m, effort: mode.codex[k] === "low" ? "medium" : mode.codex[k], label: `Codex ${m.replace(/^gpt-/, "")}` };
  }
  // Codex is installed but its model list is not known yet: it still reviews, on its own default model.
  if (o.codexInstalled) return { engine: "codex", effort: "medium", label: "Codex" };
  // Codex is not here: another Claude model than the writer's.
  const writerOpus = /opus/i.test(writer.model ?? "");
  if (writerOpus || o.opusBlocked) return { engine: "claude-code", model: "claude-sonnet-5-5", effort: "high", label: "Claude Sonnet" };
  return { engine: "claude-code", model: "claude-opus-5-5", effort: "high", label: "Claude Opus" };
}

export interface ReviewInput {
  goal: string;
  step?: { step: string; done_when?: string; risks?: string[] };
  checks: string[];
  diff: Diff;
}

export function reviewPrompt(i: ReviewInput): string {
  return [
    "You are a senior reviewer from a different model family than the one that wrote this code. Read the change below and look for REAL problems only:",
    "- a bug, or existing behaviour that this change breaks (check callers of anything changed: you may read project files);",
    "- cases not handled: bad input, empty data, network or API errors, no permission, a double action, slow or offline;",
    "- a security or data-loss risk.",
    "Do not comment on style or naming. Do not edit anything, and do not run long commands: this is read-only.",
    "",
    `Task (the person's own words): ${i.goal.slice(0, 600) || "(not recorded)"}`,
    ...(i.step ? [`Plan step: ${i.step.step.slice(0, 200)}${i.step.done_when ? ` (done when: ${i.step.done_when.slice(0, 160)})` : ""}`, ...(i.step.risks?.length ? [`The plan says these can go wrong: ${i.step.risks.slice(0, 5).join("; ")}`] : [])] : []),
    ...(i.checks.length ? ["Opscode's own checks already found:", ...i.checks.slice(0, 5).map((c) => `- ${c.slice(0, 220)}`)] : []),
    "",
    `Changed code (${i.diff.files.length} file${i.diff.files.length === 1 ? "" : "s"}, ${i.diff.lines} lines):`,
    "```diff",
    i.diff.text,
    "```",
    "",
    "Answer ONLY in this exact line form, one finding per line, at most 6, worst first:",
    "FINDING | path:line | high or medium or low | what is wrong | how to fix it",
    "If you find nothing real, answer exactly: NO FINDINGS",
  ].join("\n");
}

export interface Finding { where: string; severity: "high" | "medium" | "low"; what: string; fix: string }

/** Reads the reviewer's answer. Anything that is not a FINDING line is ignored (a reviewer that ignores the form yields `unreadable`). */
export function parseFindings(text: string): { findings: Finding[]; none: boolean; unreadable: boolean } {
  const findings: Finding[] = [];
  for (const raw of text.split("\n")) {
    const m = /^\s*[-*]?\s*FINDING\s*\|\s*([^|]*)\|\s*(high|medium|low)\s*\|\s*([^|]+)\|?\s*(.*)$/i.exec(raw);
    if (!m) continue;
    findings.push({ where: m[1]!.trim().slice(0, 120), severity: m[2]!.toLowerCase() as Finding["severity"], what: m[3]!.trim().slice(0, 300), fix: m[4]!.trim().slice(0, 300) });
    if (findings.length >= 6) break;
  }
  const none = /\bNO FINDINGS\b/i.test(text);
  return { findings, none: none && !findings.length, unreadable: !findings.length && !none };
}

/** A finding as a line on the check card: high is red, the rest amber; low ones are left out (noise). */
export function findingItems(by: string, fs: readonly Finding[]): { level: "fail" | "warn"; text: string }[] {
  return fs.filter((f) => f.severity !== "low").map((f) => ({ level: f.severity === "high" ? "fail" as const : "warn" as const, text: `Review by ${by}: ${f.where ? `${f.where} — ` : ""}${f.what}${f.fix ? ` Fix: ${f.fix}` : ""}` }));
}
