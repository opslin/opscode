// Upgrade worktrees share Git objects and dependencies with the source repo.
// The running app keeps its existing checkout and profile.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { release, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { jot } from "./journal";
import { readJson, writeJsonAtomic } from "./jsonFile";
import { killTree, spawnProgram } from "./proc";
import { localDay } from "./report";
import { launchSelfChange, type CheckOutput } from "./selfchangeLaunch";
import { sourceTree, type ShipSource } from "./shipSource";
import { scriptsIn, testMap, testScript } from "./selfchangeTestMap";

export interface SelfChangeWorktree {
  repo: string;
  path: string;
  branch: string;
  base: string;
  lastUsed: number;
  gate?: { tree: string; callId: string };
}

export interface GateStep {
  name: string;
  status: "pass" | "fail" | "skip";
  output: string;
}

export interface GateResult {
  ok: boolean;
  steps: GateStep[];
  counts: { script: string; before: number; after: number }[];
  summary: string;
  /** Passed checks in the new test scripts (they have no "before"). */
  added?: number;
}

/** The test gate began or ended (result undefined: it threw before finishing). */
export type GateEvent = { phase: "start" } | { phase: "end"; result?: GateResult };

const DAY_MS = 86_400_000;
const git = (cwd: string, ...args: string[]): string => execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
  cwd, encoding: "utf8", timeout: 30_000, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 8 * 1024 * 1024,
});
const paths = (s: string) => s.split("\0").filter(Boolean);
const dirty = (cwd: string, worktree = false) => paths(git(cwd, "status", "--porcelain", "-z", "--untracked-files=all"))
  .some((entry) => !(worktree && entry === "?? node_modules" && lstatSync(join(cwd, "node_modules")).isSymbolicLink()));
const linkDependencies = (repo: string, path: string) => symlinkSync(join(repo, "node_modules"), join(path, "node_modules"), "junction");

export class SelfChange {
  private readonly file: string;
  private readonly worktrees: Record<string, SelfChangeWorktree>;
  private readonly testing = new Set<string>();
  /** Voice mode says the gate's start and outcome (set by the runtime). */
  onGate?: (chatId: string, event: GateEvent) => void;

  constructor(stateDir: string, private readonly inUse: (chatId: string) => boolean = () => false, private readonly onRemoved: (chatId: string) => void = () => {},
    private readonly runGate: typeof gate = gate) {
    this.file = join(stateDir, "selfchange.json");
    this.worktrees = (readJson(this.file) ?? {}) as Record<string, SelfChangeWorktree>;
  }

  private save(): void { writeJsonAtomic(this.file, this.worktrees); }

  get(repo: string, chatId: string, now = Date.now()): SelfChangeWorktree | undefined {
    const w = this.worktrees[chatId];
    if (!w || w.repo !== repo || !existsSync(join(w.path, ".git"))) return undefined;
    if (realpathSync(w.path) !== w.path || realpathSync(git(w.path, "rev-parse", "--show-toplevel").trim()) !== w.path ||
        git(w.path, "rev-parse", "--symbolic-full-name", "HEAD").trim() !== `refs/heads/${w.branch}` ||
        git(w.path, "rev-parse", "--path-format=absolute", "--git-common-dir").trim() !==
        git(repo, "rev-parse", "--path-format=absolute", "--git-common-dir").trim()) {
      throw new Error("The Upgrade copy moved or changed branches. Open the original Upgrade branch before continuing.");
    }
    w.lastUsed = now;
    this.save();
    return w;
  }

  start(repo: string, chatId: string, short = "fix", now = Date.now(), beforeSave?: () => void): SelfChangeWorktree {
    const existing = this.get(repo, chatId, now);
    if (existing) return existing;
    if (dirty(repo)) throw new Error("Your Opscode folder has unsaved changes; commit them first so the fix starts from them");
    const base = git(repo, "rev-parse", "HEAD").trim();
    const slug = short.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 30) || "fix";
    const id = `${localDay(new Date(now))}-${slug}-${randomBytes(3).toString("hex")}`;
    const parent = join(dirname(repo), "opscode-upgrade");
    const path = join(parent, id);
    const branch = `upgrade/${id}`;
    this.cleanup(repo, now);
    mkdirSync(parent, { recursive: true });
    if (realpathSync(parent) !== parent) throw new Error("The Upgrade folder is a link. Use a regular folder for Upgrade copies.");
    git(repo, "worktree", "add", "-b", branch, path, base);
    try {
      linkDependencies(repo, path);
      const worktree = { repo, path, branch, base, lastUsed: now };
      beforeSave?.();
      this.worktrees[chatId] = worktree;
      this.save();
      jot({ kind: "upgrade", what: "built", chat_id: chatId, detail: branch });
      return worktree;
    } catch (e) {
      delete this.worktrees[chatId];
      git(repo, "worktree", "remove", "--force", path);
      git(repo, "branch", "-D", branch);
      throw e;
    }
  }

  cleanup(repo: string, now = Date.now()): string[] {
    const removed: string[] = [];
    for (const [chatId, w] of Object.entries(this.worktrees)) {
      if (w.repo !== repo || this.inUse(chatId) || this.testing.has(w.path)) continue;
      try {
        const merged = git(w.path, "rev-parse", "HEAD").trim() !== w.base && git(repo, "for-each-ref", "--merged=HEAD", "--format=%(refname)", `refs/heads/${w.branch}`).split("\n").includes(`refs/heads/${w.branch}`);
        if (!merged && now - w.lastUsed <= 14 * DAY_MS) continue;
        if (dirty(w.path, true)) continue;
        // Older bases ignore node_modules/ but Git treats a link as a file.
        const deps = join(w.path, "node_modules");
        const linked = existsSync(deps) && lstatSync(deps).isSymbolicLink();
        if (linked) unlinkSync(deps);
        try { git(repo, "worktree", "remove", w.path); }
        catch (e) { if (linked) linkDependencies(repo, w.path); throw e; }
      } catch { continue; } // Git also refuses removal if the copy has changes.
      delete this.worktrees[chatId];
      removed.push(w.path);
      this.onRemoved(chatId);
      jot({ kind: "upgrade", what: "cleaned", chat_id: chatId, detail: w.branch });
    }
    if (removed.length) this.save();
    return removed;
  }

  shipSource(repo: string, chatId: string, callId?: string): (ShipSource & { callId: string }) | undefined {
    const w = this.get(repo, chatId);
    if (!w?.gate || this.testing.has(w.path) || (callId && callId !== w.gate.callId)) return undefined;
    if (w.gate.tree !== sourceTree(w.path)) return undefined;
    return { repo: w.repo, path: w.path, branch: w.branch, tree: w.gate.tree, callId: w.gate.callId };
  }

  async gate(w: SelfChangeWorktree, chatId: string, signal?: AbortSignal, callId?: string): Promise<GateResult> {
    if (this.testing.has(w.path)) throw new Error("The test gate is already running.");
    this.testing.add(w.path);
    const tell = (event: GateEvent): void => { try { this.onGate?.(chatId, event); } catch { /* telling never breaks the gate */ } };
    let done: GateResult | undefined;
    try {
      tell({ phase: "start" });
      delete w.gate;
      this.save();
      const tree = callId ? sourceTree(w.path) : undefined;
      const result = await this.runGate(w, { signal });
      if (result.ok && !signal?.aborted && tree && callId && tree === sourceTree(w.path)) {
        w.gate = { tree, callId };
        this.save();
      }
      jot({ kind: "upgrade", what: "tested", ok: result.ok, chat_id: chatId, detail: w.branch });
      done = result;
      return result;
    } finally {
      this.testing.delete(w.path);
      // A cancelled gate recorded nothing, so it must not be announced as passed.
      tell({ phase: "end", result: signal?.aborted ? undefined : done });
    }
  }

}

const untracked = (cwd: string) => paths(git(cwd, "ls-files", "-z", "--others", "--exclude-standard"))
  .filter((p) => p !== "node_modules" || !lstatSync(join(cwd, p)).isSymbolicLink());

export function diffStat(w: SelfChangeWorktree): string {
  const stat = git(w.path, "diff", "--stat", w.base, "--").trim();
  return [stat, ...untracked(w.path).map((p) => `New file: ${p}`)].filter(Boolean).join("\n") || "No changes yet.";
}

function testMapCache(root: string): string {
  const file = ".cache/opscode-test-map.json";
  const dir = join(root, ".cache");
  try {
    git(root, "check-ignore", "--quiet", "--", file);
    mkdirSync(dir, { recursive: true });
    if (realpathSync(dir) === dir) return join(root, file);
  } catch { /* An older checkout may not ignore .cache. */ }
  return git(root, "rev-parse", "--path-format=absolute", "--git-path", "opscode-test-map.json").trim();
}

type Runner = (root: string, command: string, args: string[], signal?: AbortSignal) => Promise<CheckOutput>;

const run: Runner = (root, command, args, signal) => new Promise((resolve) => {
  const child = spawnProgram(command, args, { cwd: root, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  const add = (s: string) => { output = (output + s).slice(-6000); };
  const stop = () => killTree(child.pid);
  const timer = setTimeout(() => { add("\nCommand timed out.\n"); stop(); }, 10 * 60_000);
  signal?.addEventListener("abort", stop, { once: true });
  if (signal?.aborted) stop();
  child.stdout.on("data", add);
  child.stderr.on("data", add);
  child.on("error", (error) => add(error.message));
  child.once("close", (code) => {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
    resolve({ ok: code === 0 && !signal?.aborted, output: output.trim() });
  });
});

function passCount(r: CheckOutput): number {
  const count = [...r.output.matchAll(/\b(\d+) (?:passed|passing)\b/gi)].at(-1)?.[1];
  return count === undefined ? Number(r.ok) : Number(count);
}

export async function gate(w: SelfChangeWorktree, options: {
  signal?: AbortSignal;
  run?: Runner;
  launch?: (root: string, signal?: AbortSignal) => Promise<CheckOutput>;
} = {}): Promise<GateResult> {
  const { path: root, base, repo } = w;
  const steps: GateStep[] = [];
  const counts: GateResult["counts"] = [];
  const command = (cwd: string, bin: string, ...args: string[]) => (options.run ?? run)(cwd, bin, args, options.signal);
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  const build = (cwd: string) => command(cwd, npm, "run", "build");
  // Use Node from the same PATH as npm when the parent is Electron-as-Node.
  const node = process.versions.electron ? "node" : process.execPath;
  const test = (cwd: string, script: string) => command(cwd, node, script);
  // Dist-based suites need a build before their step can run. Reuse that build for the launch.
  let buildResult: CheckOutput | undefined;
  const buildCopy = async () => buildResult ??= await build(root);
  const names = ["Type check", "Changed files", "Voice tests", "Launch", "New tests"];
  const step = async (name: string, check: () => Promise<CheckOutput & { skip?: boolean }>) => {
    try {
      if (options.signal?.aborted) throw new Error("Test gate cancelled.");
      const r = await check();
      steps.push({ name, status: r.skip ? "skip" : r.ok ? "pass" : "fail", output: r.output.slice(-6000) });
      return r.ok;
    } catch (error) {
      steps.push({ name, status: "fail", output: String(error).slice(-6000) });
      return false;
    }
  };
  let added = 0;
  const finish = (): GateResult => {
    const ok = steps.length === names.length && steps.every((s) => s.status !== "fail");
    const rows = [...steps, ...names.slice(steps.length).map((name): GateStep => ({ name, status: "skip", output: "Stopped at the first failure." }))];
    const summary = [`## Test gate ${ok ? "passed" : "failed"}`,
      ...rows.map((s) => `- ${s.status === "pass" ? "Pass" : s.status === "fail" ? "Fail" : "Skip"} — ${s.name}`),
      ...(counts.length ? ["\nPassed checks before → after", ...counts.map((c) => `- ${c.script}: ${c.before} → ${c.after}`)] : []),
      ...rows.filter((s) => s.output).map((s) => `\n${s.name} output\n\n${s.output.slice(-950).split("\n").map((line) => `    ${line}`).join("\n")}`),
    ].join("\n");
    return { ok, steps: rows, counts, summary, ...(added ? { added } : {}) };
  };

  if (!await step(names[0]!, () => command(root, npm, "run", "typecheck"))) return finish();
  let changed: string[] = [];
  let addedTests: string[] = [];
  const needsBuild = (script: string) => /^scripts\/test-(?:phase\d+|runtime)\.mjs$/.test(script);
  if (!await step(names[1]!, async () => {
    changed = [...new Set([
      ...paths(git(root, "diff", "--name-only", "-z", `${base}...HEAD`, "--")),
      ...paths(git(root, "diff", "--name-only", "-z", "HEAD", "--")), ...untracked(root),
    ])];
    const baseFiles = paths(git(root, "ls-tree", "-r", "--name-only", "-z", base));
    const tests = scriptsIn(root, testScript);
    addedTests = tests.filter((p) => changed.includes(p) && !baseFiles.includes(p));
    const all = [...baseFiles, ...changed, ...paths(git(root, "ls-files", "-z"))].filter((p) => !testScript.test(p));
    const map = testMap(root, all, testMapCache(root));
    const files = changed.filter((p) => !testScript.test(p));
    const uncovered = files.filter((p) => !map[p]?.length);
    if (uncovered.length) return { ok: false, output: uncovered.map((p) => `no test covers ${p}`).join("\n") };
    if (!changed.length) return { ok: false, output: "No changes to test." };
    const selected = [...new Set([...files.flatMap((p) => map[p]!), ...tests.filter((p) => changed.includes(p))])].filter((p) => !addedTests.includes(p)).sort();
    if (!selected.length) return { ok: true, skip: true, output: "New tests run after the launch check." };
    const temp = mkdtempSync(join(tmpdir(), "opscode-upgrade-base-"));
    const baseline = join(temp, "base");
    let checkedOut = false;
    let baseBuilt = false;
    const outputs: string[] = [];
    try {
      git(repo, "worktree", "add", "--detach", baseline, base);
      checkedOut = true;
      linkDependencies(repo, baseline);
      for (const script of selected) {
        if (needsBuild(script)) {
          if (!baseBuilt) {
            const r = await build(baseline);
            if (!r.ok) return { ok: false, output: `Base build failed.\n${r.output}` };
            baseBuilt = true;
          }
          const r = await buildCopy();
          if (!r.ok) return r;
        }
        const before = await test(baseline, script);
        const after = await test(root, script);
        const count = { script, before: passCount(before), after: passCount(after) };
        counts.push(count);
        outputs.push(`${script}\nBase:\n${before.output.slice(-800)}\nAfter:\n${after.output.slice(-1400)}`);
        if (!after.ok || count.after < count.before) return { ok: false, output: outputs.join("\n") };
      }
      return { ok: true, output: outputs.join("\n") };
    } finally {
      if (checkedOut) git(repo, "worktree", "remove", "--force", baseline);
      rmSync(temp, { recursive: true, force: true });
    }
  })) return finish();

  if (!await step(names[2]!, async () => {
    if (!changed.some((p) => /voice|speech|whisper/i.test(p))) return { ok: true, skip: true, output: "No voice files changed." };
    const scripts = scriptsIn(root, /^scripts\/realtest-voice-[\w.-]+\.mjs$/);
    const output: string[] = [];
    let ran = false;
    for (const script of scripts) {
      if (script === "scripts/realtest-voice-brain.mjs") {
        output.push(`Skipped ${script}: needs a signed-in model.`);
        continue;
      }
      if (process.platform !== "darwin") {
        output.push(`Skipped ${script}: needs macOS speech support.`);
        continue;
      }
      const built = await buildCopy();
      if (!built.ok) return built;
      if (script === "scripts/realtest-voice-converse.mjs" &&
          (Number.parseInt(release(), 10) < 25 || !existsSync(join(root, "dist/native/opscode-voice")))) {
        output.push(`Skipped ${script}: needs macOS 26 speech support and the built voice helper.`);
        continue;
      }
      const r = await test(root, script);
      output.push(`${script}\n${r.output}`);
      if (!r.ok) return { ok: false, output: output.join("\n") };
      ran ||= !/^skip\b/i.test(r.output);
    }
    return { ok: true, skip: !ran, output: output.join("\n") || "No real voice tests found." };
  })) return finish();

  if (!await step(names[3]!, async () => {
    const b = await buildCopy();
    if (!b.ok) return b;
    const r = await (options.launch ?? ((cwd, signal) => launchSelfChange(cwd, { signal })))(root, options.signal);
    return { ok: r.ok, output: [b.output.slice(-1200), r.output].filter(Boolean).join("\n") };
  })) return finish();

  await step(names[4]!, async () => {
    const output: string[] = [];
    for (const script of addedTests) {
      const r = await test(root, script);
      output.push(`${script}\n${r.output}`);
      if (!r.ok) return { ok: false, output: output.join("\n") };
      added += passCount(r);
    }
    return { ok: true, skip: !addedTests.length, output: output.join("\n") || "Existing test scripts ran in Changed files." };
  });
  return finish();
}
