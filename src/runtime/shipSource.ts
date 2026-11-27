// Tie the shipped source to the files that passed the gate, even when they
// were committed after testing. A temporary index leaves the user's index alone.
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface ShipSource { repo: string; path: string; branch: string; tree: string }
export interface Release extends ShipSource { head: string; target: string; version: string; summary: string }

function git(cwd: string, args: string[], index?: string, input?: string, raw = false): string {
  const output = execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd, encoding: "utf8", timeout: 30_000, maxBuffer: 8 * 1024 * 1024, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"], input,
    ...(index ? { env: { ...process.env, GIT_INDEX_FILE: index } } : {}),
  });
  return raw ? output : output.trim();
}

export function sourceTree(path: string): string {
  const dir = mkdtempSync(join(tmpdir(), "opscode-ship-index-"));
  const index = join(dir, "index");
  try {
    // Start from a copy of the real index: git then reads only files that changed, not the whole repository.
    // The older time stamp makes git re-read anything written in the same moment as the index.
    const real = git(path, ["rev-parse", "--path-format=absolute", "--git-path", "index"]);
    if (existsSync(real)) {
      const { atime, mtime } = statSync(real);
      copyFileSync(real, index);
      utimesSync(index, atime, mtime);
    } else git(path, ["read-tree", "HEAD"], index);
    const paths = git(path, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], index, undefined, true).split("\0").filter(Boolean);
    const deps = join(path, "node_modules");
    const linkedDeps = existsSync(deps) && lstatSync(deps).isSymbolicLink();
    const included = linkedDeps ? paths.filter((name) => name !== "node_modules") : paths;
    if (included.length) git(path, ["--literal-pathspecs", "add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"], index, included.join("\0") + "\0");
    return git(path, ["write-tree"], index);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

const headOf = (path: string): string => git(path, ["rev-parse", "HEAD"]);
const branchOf = (path: string): string => git(path, ["symbolic-ref", "--short", "HEAD"]);
const headTree = (path: string): string => git(path, ["rev-parse", "HEAD^{tree}"]);

export function nextPatch(version: string): string {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!match) throw new Error("The app version must have three numbers.");
  return `${match[1]}.${match[2]}.${BigInt(match[3]!) + 1n}`;
}

export function releaseFor(source: ShipSource, installedVersion: string): Release {
  const { path, branch, tree, repo } = source;
  const head = headOf(path);
  if (branchOf(path) !== branch || tree !== headTree(path) || tree !== sourceTree(path)) {
    throw new Error("Commit the tested changes in the Upgrade copy, then try Ship again.");
  }
  const version = String(JSON.parse(readFileSync(join(path, "package.json"), "utf8")).version);
  const compare = (s: string) => nextPatch(s).split(".").map(BigInt);
  const a = compare(version), b = compare(installedVersion);
  const difference = a.findIndex((part, i) => part !== b[i]);
  const base = difference >= 0 && b[difference]! > a[difference]! ? installedVersion : version;
  const summary = git(path, ["log", "-1", "--format=%s"]).replace(/\s+/g, " ").slice(0, 200) || "Opscode update";
  return { ...source, head, target: branchOf(repo), version: nextPatch(base), summary };
}

function metadata(release: Release): Map<string, { before?: string; after: string }> {
  const changes = new Map<string, { before?: string; after: string }>();
  for (const name of ["package.json", "package-lock.json", "CHANGELOG.md"]) {
    const file = join(release.path, name);
    let before: string | undefined;
    try {
      if (!lstatSync(file).isFile()) throw new Error(`${name} must be a regular file.`);
      before = readFileSync(file, "utf8");
    } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
    if (name === "CHANGELOG.md") {
      changes.set(file, { before, after: `${(before ?? "# Changelog").trimEnd()}\n\n- ${release.version} — ${release.summary}\n` });
    } else if (before) {
      const pkg = JSON.parse(before);
      pkg.version = release.version;
      if (pkg.packages?.[""]) pkg.packages[""].version = release.version;
      changes.set(file, { before, after: JSON.stringify(pkg, null, 2) + "\n" });
    }
  }
  return changes;
}

function checkSource(release: Release): void {
  if (branchOf(release.path) !== release.branch || headOf(release.path) !== release.head || sourceTree(release.path) !== release.tree) {
    throw new Error("The tested Upgrade copy changed. Run the test gate again.");
  }
}

export async function buildRelease(release: Release, build: (path: string) => Promise<void>): Promise<void> {
  checkSource(release);
  const dir = mkdtempSync(join(tmpdir(), "opscode-release-build-"));
  const path = join(dir, "source");
  try {
    // The worker can keep running while the update builds. Do not temporarily
    // change the worker's package files or build output.
    git(release.path, ["worktree", "add", "--detach", path, release.head]);
    try {
      symlinkSync(join(release.path, "node_modules"), join(path, "node_modules"), "junction");
      for (const [file, value] of metadata({ ...release, path })) writeFileSync(file, value.after);
      await build(path);
      checkSource(release);
    } finally { git(release.path, ["worktree", "remove", "--force", path]); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

export function finalizeRelease(release: Release): string | undefined {
  let commit: string;
  try {
    const current = headOf(release.path);
    if (branchOf(release.path) === release.branch && current !== release.head &&
        git(release.path, ["log", "-1", "--format=%P%n%B"]) === `${release.head}\nRelease ${release.version}\n\nOpscode-Tested-Tree: ${release.tree}`) {
      // The app can close after committing the metadata but before reporting it.
      commit = current;
    } else {
      checkSource(release);
      const changes = metadata(release);
      const dir = mkdtempSync(join(tmpdir(), "opscode-release-index-"));
      const index = join(dir, "index");
      try {
        git(release.path, ["read-tree", release.head], index);
        for (const [file, value] of changes) {
          const hash = git(release.path, ["hash-object", "-w", "--stdin"], index, value.after);
          const name = file.slice(release.path.length + 1);
          const mode = value.before === undefined ? "100644" : git(release.path, ["ls-files", "--stage", "--", name], index).split(" ")[0]!;
          git(release.path, ["update-index", "--add", "--cacheinfo", mode, hash, name], index);
        }
        const tree = git(release.path, ["write-tree"], index);
        commit = git(release.path, ["commit-tree", tree, "-p", release.head, "-m", `Release ${release.version}`, "-m", `Opscode-Tested-Tree: ${release.tree}`]);
      } finally { rmSync(dir, { recursive: true, force: true }); }
      // Merge the release metadata into the checked-out Upgrade branch first.
      checkSource(release);
      git(release.path, ["merge", "--ff-only", commit]);
    }
  } catch (e) { return `Could not save the release on the Upgrade branch. ${gitProblem(e)}`; }

  try {
    if (branchOf(release.repo) !== release.target) return "The original checkout changed branches. The release is on the Upgrade branch.";
    git(release.repo, ["merge", "--ff-only", commit]);
    return undefined;
  } catch (e) { return `Could not fast-forward ${release.target}. The release is on the Upgrade branch. ${gitProblem(e)}`; }
}

function gitProblem(e: unknown): string {
  const err = e as { stderr?: string; message?: string };
  return (err.stderr?.trim() || err.message || String(e)).slice(-600);
}
