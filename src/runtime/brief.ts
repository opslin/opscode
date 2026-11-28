// The brief is the guidance (docs/self-improve-v2-plan.md, Part C): when Auto sends a plan step to a worker, often a
// cheaper model than the planner, the message says what to do, what not to do, what went wrong here before, how to
// prove it is done, and which skill to use. Built in code from the plan, the lessons and the project's files.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { PlanStep } from "./ledger";
import type { Lesson } from "../shared/protocol";

const read = (file: string): string => { try { return readFileSync(file, "utf8"); } catch { return ""; } };

/** The project's own commands that prove work: from package.json, pubspec.yaml and a Makefile. */
export function projectChecks(root: string): string[] {
  const out: string[] = [];
  try {
    const scripts = (JSON.parse(read(join(root, "package.json"))) as { scripts?: Record<string, string> }).scripts ?? {};
    for (const name of ["typecheck", "test"]) if (scripts[name] && !/no test specified/.test(scripts[name]!)) out.push(name === "test" ? "npm test" : `npm run ${name}`);
  } catch { /* no package.json */ }
  if (existsSync(join(root, "pubspec.yaml"))) out.push("flutter analyze", ...(existsSync(join(root, "test")) ? ["flutter test"] : []));
  for (const target of ["test", "check"]) if (new RegExp(`^${target}\\s*:(?!=)`, "m").test(read(join(root, "Makefile")))) out.push(`make ${target}`);
  return out.slice(0, 4);
}

/** Tools, frameworks and file formats a skill can know about: found in the step's words, then in the project's files. */
const SPECIALTIES: { term: string; words: RegExp; files?: string[]; hint?: RegExp }[] = [
  { term: "razorpay", words: /\brazorpay\b/i },
  { term: "stripe", words: /\bstripe\b/i },
  { term: "upi payments", words: /\bupi\b/i },
  { term: "godot", words: /\bgodot\b|\.gd\b/i, files: ["project.godot"], hint: /\b(scene|node|sprite|level|player|game)\b/i },
  { term: "gradle", words: /\bgradle\b/i },
  { term: "docker", words: /\bdocker(?:file| compose)?\b/i, files: ["Dockerfile", "docker-compose.yml", "compose.yaml"], hint: /\b(container|image|compose)\b/i },
  { term: "flutter", words: /\bflutter\b|\.dart\b|\briverpod\b/i, files: ["pubspec.yaml"], hint: /\b(screen|widget|page|button|app|apk|layout|form)\b/i },
  { term: "firebase", words: /\bfirebase\b|\bfirestore\b/i, files: ["firebase.json"], hint: /\b(rules|functions|hosting|push notification)\b/i },
  { term: "supabase", words: /\bsupabase\b/i },
  { term: "playwright", words: /\bplaywright\b/i },
  { term: "pdf", words: /\bpdf\b/i },
  { term: "excel xlsx", words: /\bxlsx\b|\bexcel\b|\bspreadsheet\b/i },
  { term: "word docx", words: /\bdocx\b|\bword document\b/i },
];

/** The one thing a skill search is worth for this step, if any. */
export function specialtyOf(text: string, root: string): string | undefined {
  return SPECIALTIES.find((s) => s.words.test(text))?.term
    ?? SPECIALTIES.find((s) => s.hint?.test(text) && s.files?.some((f) => existsSync(join(root, f))))?.term;
}

const list = (title: string, rows: string[]): string => (rows.length ? `${title}\n${rows.map((r) => `- ${r.replace(/\s*\n\s*/g, " ")}`).join("\n")}` : "");

export interface BriefIn {
  /** The step message itself (what to do now, and to stop after it). */
  note: string;
  steps: readonly PlanStep[];
  /** Already chosen within the lesson cap (lessons.select). */
  lessons: readonly Pick<Lesson, "kind" | "text">[];
  root: string;
  skill?: string;
}

export function buildBrief(i: BriefIn): string {
  const of = (...kinds: Lesson["kind"][]): string[] => i.lessons.filter((l) => kinds.includes(l.kind)).map((l) => l.text);
  const risks = [...new Set(i.steps.flatMap((s) => s.risks ?? []))];
  const done = i.steps.flatMap((s) => (s.done_when ? [`${s.step.slice(0, 80)}: ${s.done_when}`] : []));
  const commands = done.length === i.steps.length ? [] : projectChecks(i.root).map((c) => `run \`${c}\` and see it pass`);
  const checks = [...done, ...commands];
  return [
    i.note,
    "Brief for this work:",
    list("What to do:", i.steps.map((s) => s.step)),
    list("What not to do:", ["Do not start other steps or change code they do not need.", ...of("avoid"), ...risks.map((r) => `Do not leave this unhandled or untested: ${r}`)]),
    list("Mistakes and facts from earlier work in this project:", of("env")),
    list("How the person likes it:", of("taste", "permission", "model")),
    list("Checks that prove it is done:", checks.length ? checks : ["Show it working: run it or its test, and say what you saw."]),
    i.skill ?? "",
  ].filter(Boolean).join("\n\n");
}
