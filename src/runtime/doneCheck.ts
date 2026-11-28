// Proof before "done" (docs/master-plan.md, Slice E): when a reply ends, Opscode checks itself, locally and with no model,
// whether the work was proven: a failing command, a screen file changed but never looked at, an APK built without its
// .env (black screen), "tested" said with nothing run. Shown as a card; nothing is sent to an engine unless the person presses Fix.

import { execFile } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

/** code: what kind of finding it is, so callers decide on the kind and not on the wording (Opscode's voice agent pushes on some of them). */
export type CheckCode = "still_failing" | "ui_unseen" | "apk_no_env" | "claimed_untested" | "tests_not_run" | "no_tests" | "swallowed_error" | "removed_export" | "plan_risk" | "env_blocked";
export interface CheckItem { level: "fail" | "warn"; text: string; code?: CheckCode }

export interface DoneInput {
  /** When this reply's turn started (ISO). */
  since: string;
  root: string;
  /** Commands from the task record (cmd, ok, at) and the commands that still fail. */
  commands: { cmd: string; ok: boolean; at: string }[];
  openErrors: { cmd: string; exit: number | null; tail: string }[];
  changed: { path: string; at: string }[];
  /** The tool calls of this reply. */
  tools: { tool: string; summary: string }[];
  reply: string;
  /** The plan with what the planner said can go wrong in each step (R2). */
  plan?: { step: string; status: string; risks?: string[] }[];
}

const UI_FILE = /\.(dart|tsx|jsx|vue|svelte|css|scss|html|swift|kt)$/i;
const UI_DIR = /(^|\/)(lib|src|app|pages|components|screens|public|views|ui)\//i;
const TEST_FILE = /(_test\.dart|\.test\.|\.spec\.|\/test\/|\/tests\/|__tests__)/i;
const CODE_FILE = /\.(ts|tsx|js|jsx|mjs|cjs|dart|py|go|rs|java|kt|swift|rb|php|cs|vue|svelte)$/i;
const TEST_RUN = /\b(npm (?:run )?test|npm t|yarn test|pnpm test|vitest|jest|mocha|pytest|python -m (?:pytest|unittest)|flutter test|dart test|go test|cargo test|gradle\w* test|mvn test|rspec|phpunit|node scripts\/test|node --test|bun test)\b/i;
const SEEN = /screenshot|simulator|emulator|browser|computer_|flutter run|npm run dev|npm start|vite|next dev|expo start|webpack serve|playwright|open -a|xcrun simctl|adb /i;
const RAN = /\b(test|vitest|jest|pytest|flutter analyze|flutter test|tsc|build|lint|go test|cargo test|cargo build|gradle|xcodebuild|npm run|node scripts|dart analyze)\b/i;
const CLAIM = /\b(tested|verified|all (?:the )?tests? pass(?:ed|ing)?|tests? (?:are )?pass(?:ed|ing)|works (?:fine|correctly|now|as expected)|confirmed (?:it )?works?)\b/i;
const NOT_TESTED = /\b(not tested|haven'?t tested|did not test|didn'?t test|could not test|couldn'?t test|untested|not verified|not checked)\b/i;

/** The folder of the app that built an APK/AAB: the path up to "build/". */
const appDirOf = (file: string): string => file.slice(0, file.indexOf("/build/") >= 0 ? file.indexOf("/build/") : file.lastIndexOf("/"));

function listZip(file: string): Promise<string[] | null> {
  return new Promise((resolve) => {
    execFile("unzip", ["-Z1", file], { timeout: 8000, maxBuffer: 32 * 1024 * 1024 }, (err, out) => resolve(err ? null : String(out).split("\n").filter(Boolean)));
  });
}

/** APKs and AAB files built since `sinceMs` in this folder or one level down (Flutter's output folders). */
export function recentBuilds(root: string, sinceMs: number): string[] {
  const found: string[] = [];
  const dirs = [root];
  try { for (const e of readdirSync(root, { withFileTypes: true }).slice(0, 200)) if (e.isDirectory() && !e.name.startsWith(".") && e.name !== "node_modules") dirs.push(join(root, e.name)); } catch { /* unreadable */ }
  const walk = (dir: string, depth: number): void => {
    let entries: import("node:fs").Dirent[];
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = join(dir, e.name);
      if (e.isDirectory() && depth < 5) walk(p, depth + 1);
      else if (e.isFile() && /\.(apk|aab)$/i.test(e.name)) { try { if (statSync(p).mtimeMs >= sinceMs) found.push(p); } catch { /* gone */ } }
    }
  };
  for (const d of dirs) { const out = join(d, "build/app/outputs"); if (existsSync(out)) walk(out, 0); }
  return found.slice(0, 6);
}


/** Does the project have tests a person could run? (package.json test script, Flutter/Dart test folder, pytest, Go, Cargo, a scripts/test-* set.) */
export function hasTests(root: string): boolean {
  const has = (rel: string): boolean => existsSync(join(root, rel));
  try {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { scripts?: Record<string, string> };
    const t = pkg.scripts?.test;
    if (t && !/no test specified/i.test(t)) return true;
  } catch { /* no package.json */ }
  if (has("pubspec.yaml") && has("test")) return true;
  if (has("pytest.ini") || has("tox.ini") || (has("pyproject.toml") && has("tests")) || has("tests/conftest.py")) return true;
  if (has("go.mod") || has("Cargo.toml")) return true;
  try { if (readdirSync(join(root, "scripts")).some((n) => /^test[-_.]/.test(n))) return true; } catch { /* none */ }
  return false;
}

function git(root: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile("git", args, { cwd: root, timeout: 8000, maxBuffer: 8 * 1024 * 1024 }, (err, out) => resolve(err ? null : String(out)));
  });
}

/** What was added and removed in one file since the last commit; a file git does not know yet counts as all added. */
async function changeOf(root: string, rel: string): Promise<{ added: string[]; removed: string[] } | null> {
  const d = await git(root, ["diff", "-U0", "HEAD", "--", rel]);
  if (d === null) return null; // not a git project (or no commit yet)
  if (d.trim()) {
    const lines = d.split("\n");
    return { added: lines.filter((l) => l.startsWith("+") && !l.startsWith("+++")).map((l) => l.slice(1)), removed: lines.filter((l) => l.startsWith("-") && !l.startsWith("---")).map((l) => l.slice(1)) };
  }
  const untracked = await git(root, ["ls-files", "--others", "--exclude-standard", "--", rel]);
  if (untracked && untracked.trim()) { try { return { added: readFileSync(join(root, rel), "utf8").split("\n"), removed: [] }; } catch { return null; } }
  return { added: [], removed: [] };
}

/** An error that is caught and thrown away: an empty catch, or one that only logs. A comment inside makes it a decision, so it is left alone. */
export function swallowed(added: string[]): string[] {
  const text = added.join("\n");
  const hits: string[] = [];
  const empty = /catch\s*(?:\([^)]*\))?\s*\{\s*\}/g;
  const logOnly = /catch\s*(?:\(\s*(\w+)\s*\))?\s*\{\s*console\.(?:log|warn|error)\([^;\n]*\);?\s*\}/g;
  const promise = /\.catch\(\s*\(\s*\w*\s*\)\s*=>\s*\{\s*\}\s*\)/g;
  const py = /except[^\n:]*:\s*\n?\s*pass\b/g;
  for (const re of [empty, logOnly, promise, py]) for (const m of text.matchAll(re)) hits.push(m[0].replace(/\s+/g, " ").slice(0, 60));
  return hits;
}

/** Names of exported things this change removed and did not put back (renamed or deleted). */
export function removedExports(added: string[], removed: string[]): string[] {
  const decl = /^\s*export\s+(?:default\s+)?(?:async\s+)?(?:function\*?|const|let|class|interface|type|enum|abstract class)\s+([A-Za-z_$][\w$]*)/;
  const addedText = added.join("\n");
  const names = new Set<string>();
  for (const l of removed) { const m = decl.exec(l); if (m && !new RegExp(`\\b${m[1]!.replace(/\$/g, "\\$")}\\b`).test(addedText)) names.add(m[1]!); }
  return [...names];
}

const SKIP = new Set(["node_modules", "dist", "build", "out", ".git", ".dart_tool", "Pods", "coverage", ".next", ".opscode"]);
/** The first other source file that still mentions `name` (whole word). */
export function usedElsewhere(root: string, name: string, exceptRel: string): string | null {
  const re = new RegExp(`\\b${name.replace(/\$/g, "\\$")}\\b`);
  let scanned = 0;
  const walk = (dir: string, depth: number): string | null => {
    if (depth > 8 || scanned > 3000) return null;
    let entries: import("node:fs").Dirent[];
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return null; }
    for (const e of entries) {
      const p = join(dir, e.name);
      if (e.isDirectory()) { if (SKIP.has(e.name) || e.name.startsWith(".")) continue; const r = walk(p, depth + 1); if (r) return r; continue; }
      if (!e.isFile() || !CODE_FILE.test(e.name)) continue;
      const rel = p.slice(root.length + 1);
      if (rel === exceptRel) continue;
      scanned++;
      try { if (statSync(p).size > 1_000_000) continue; if (re.test(readFileSync(p, "utf8"))) return rel; } catch { /* gone */ }
    }
    return null;
  };
  return walk(root, 0);
}


const STOP = new Set(["with", "that", "this", "from", "when", "then", "have", "does", "should", "would", "could", "cannot", "into", "also", "only", "user", "users", "case", "cases", "error", "errors", "handle", "check"]);
const riskWords = (r: string): string[] => [...new Set((r.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) ?? []).filter((w) => !STOP.has(w)))];
/** Risks (what can go wrong, from the plan) that no changed test file and no command mentions: at least half of a risk's words must show up. */
export function untestedRisks(risks: string[], evidence: string): string[] {
  const text = evidence.toLowerCase();
  return risks.filter((r) => { const w = riskWords(r); return w.length > 0 && w.filter((x) => text.includes(x)).length < Math.max(1, Math.ceil(w.length / 2)); });
}

export async function doneCheck(i: DoneInput): Promise<CheckItem[]> {
  const out: CheckItem[] = [];
  const since = i.since;
  const mine = <T extends { at: string }>(x: T[]): T[] => x.filter((y) => y.at >= since);

  // 1. Still failing.
  for (const e of i.openErrors.slice(0, 3)) out.push({ level: "fail", text: `Still failing: \`${e.cmd.slice(0, 140)}\`${e.exit !== null ? ` (exit ${e.exit})` : ""}. ${e.tail.split("\n").filter(Boolean).slice(-1)[0]?.slice(0, 160) ?? ""}`.trim(), code: "still_failing" });

  // 2. A screen file changed and nothing ran or looked at the app.
  const ui = mine(i.changed).map((c) => c.path).filter((p) => UI_FILE.test(p) && UI_DIR.test(p.replace(/\\/g, "/")) && !TEST_FILE.test(p));
  const seen = i.tools.some((t) => SEEN.test(`${t.tool} ${t.summary}`)) || mine(i.commands).some((c) => SEEN.test(c.cmd));
  if (ui.length && !seen) out.push({ level: "warn", text: `Screen files changed (${ui.slice(0, 3).map((p) => p.split("/").pop()).join(", ")}${ui.length > 3 ? ", ..." : ""}) but the app was not run or looked at in this reply: no screenshot, simulator, browser or dev server.`, code: "ui_unseen" });

  // 3. An APK without its .env.
  for (const apk of recentBuilds(i.root, Date.parse(since) - 60_000)) {
    const dir = appDirOf(apk);
    let pubspec = "";
    try { pubspec = readFileSync(join(dir, "pubspec.yaml"), "utf8"); } catch { continue; }
    if (!/flutter_dotenv/.test(pubspec)) continue;
    const names = await listZip(apk);
    if (!names) continue;
    if (!names.some((n) => /(^|\/)flutter_assets\/\.env$/.test(n) || /(^|\/)assets\/\.env$/.test(n))) {
      out.push({ level: "fail", text: `${apk.split("/").slice(-1)[0]} was built, but the app uses flutter_dotenv and the file has no .env inside: it would open to a black screen. Add .env to the assets in pubspec.yaml and build again.`, code: "apk_no_env" });
    }
  }

  // 4. Says tested, ran nothing.
  const ranNow = i.tools.some((t) => RAN.test(`${t.tool} ${t.summary}`)) || mine(i.commands).some((c) => RAN.test(c.cmd));
  if (mine(i.changed).length && CLAIM.test(i.reply) && !NOT_TESTED.test(i.reply) && !ranNow) out.push({ level: "warn", text: "The reply says it was tested or verified, but no test, build or run command ran in this reply.", code: "claimed_untested" });
  // 5. Code changed, nothing ran the tests after the last edit.
  const code = mine(i.changed).filter((c) => CODE_FILE.test(c.path) && !TEST_FILE.test(c.path));
  if (code.length) {
    const lastEdit = mine(i.changed).reduce((a, c) => (c.at > a ? c.at : a), "");
    const testedAfter = mine(i.commands).some((c) => TEST_RUN.test(c.cmd) && c.at >= lastEdit);
    const wroteTests = mine(i.changed).some((c) => TEST_FILE.test(c.path));
    if (!testedAfter) {
      if (hasTests(i.root)) out.push({ level: "fail", text: `Code changed (${code.slice(0, 3).map((c) => c.path.split("/").pop()).join(", ")}${code.length > 3 ? ", ..." : ""}) but this project's tests did not run after the last edit. Run them, so nothing existing is broken.`, code: "tests_not_run" });
      else if (!wroteTests && !seen && !ranNow && !out.some((x) => x.level === "warn") && !NOT_TESTED.test(i.reply)) out.push({ level: "warn", text: `Code changed (${code.slice(0, 3).map((c) => c.path.split("/").pop()).join(", ")}${code.length > 3 ? ", ..." : ""}) and no test was added or run. Bad input, empty data and error cases are untested.`, code: "no_tests" });
    }
  }

  // 6. Errors thrown away, and exports other files still use. Both read the real change (git diff), so only new code is judged.
  for (const c of code.slice(0, 20)) {
    const ch = await changeOf(i.root, c.path);
    if (!ch) continue;
    const sw = swallowed(ch.added);
    if (sw.length) out.push({ level: "warn", text: `An error is swallowed in ${c.path} (\`${sw[0]}\`). Handle it, or say why it is safe to ignore (a comment inside the catch).`, code: "swallowed_error" });
    for (const name of removedExports(ch.added, ch.removed).slice(0, 3)) {
      const other = usedElsewhere(i.root, name, c.path);
      if (other) out.push({ level: "warn", text: `\`${name}\` was removed or renamed in ${c.path}, but ${other} still uses it. This may break existing code.`, code: "removed_export" });
    }
  }
  // 7. The plan said what can go wrong in the step being built, and nothing tested those cases.
  if (code.length && i.plan?.length) {
    const step = i.plan.find((x) => x.status === "in_progress" && x.risks?.length) ?? [...i.plan].reverse().find((x) => x.status === "done" && x.risks?.length);
    if (step?.risks?.length) {
      let evidence = mine(i.commands).map((c) => c.cmd).join("\n");
      for (const c of mine(i.changed).filter((x) => TEST_FILE.test(x.path)).slice(0, 8)) { try { evidence += "\n" + readFileSync(join(i.root, c.path), "utf8").slice(0, 60_000); } catch { /* gone */ } }
      const missing = untestedRisks(step.risks, evidence);
      if (missing.length) out.push({ level: "warn", text: `The plan listed what can go wrong in "${step.step.slice(0, 60)}", but no test or command shows these were tried: ${missing.slice(0, 3).join("; ")}.`, code: "plan_risk" });
    }
  }
  // Failures first, and few: a long card is not read.
  out.sort((a, b) => (a.level === b.level ? 0 : a.level === "fail" ? -1 : 1));
  return out.slice(0, 6);
}
