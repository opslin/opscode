// Launch only a source build, with a private Electron profile and its own runtime.
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SpawnOptions } from "node:child_process";
import { killTree, spawnProgram } from "./proc";

export interface CheckOutput { ok: boolean; output: string; timedOut?: boolean }

export async function launchSelfChange(root: string, options: {
  signal?: AbortSignal;
  timeoutMs?: number;
  spawn?: (bin: string, args: string[], opts: SpawnOptions) => ReturnType<typeof spawnProgram>;
} = {}): Promise<CheckOutput> {
  if (!options.spawn) {
    try {
      if (!readFileSync(join(root, "dist", "main", "index.js"), "utf8").includes("OPSCODE_SELFCHANGE: ready")) {
        return { ok: false, output: "This build does not support the isolated launch check." };
      }
    } catch { return { ok: false, output: "The built Electron entry is missing." }; }
  }
  const profile = mkdtempSync(join(realpathSync(tmpdir()), "opscode-upgrade-profile-"));
  try {
    // npm's real Electron entry also works when the runtime itself is Electron-as-Node.
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("OPSCODE_")));
    const child = (options.spawn ?? spawnProgram)(join(root, "node_modules", ".bin", process.platform === "win32" ? "electron.cmd" : "electron"),
      [root, `--user-data-dir=${profile}`], {
        cwd: root, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32",
        env: {
          ...env, OPSCODE_SMOKE: "1", OPSCODE_SMOKE_PROFILE: profile, OPSCODE_SELFCHANGE_LAUNCH: "1",
          OPSCODE_XCRUN: "none", OPSCODE_COMPUTER_DRIVER: "mock", OPSCODE_IMPORT_HOME: profile,
          OPSCODE_LIBRARY_SUGGEST_ROOT: profile, OPSCODE_VOICE_HOME: profile,
        },
      });
    return await new Promise<CheckOutput>((resolve) => {
      let output = "";
      let pending = "";
      let stderr = "";
      let ready = false;
      let error = false;
      let stopped = "";
      let finished = false;
      let reap: ReturnType<typeof setTimeout> | undefined;
      const stop = (reason: string) => {
        if (stopped) return;
        stopped = reason;
        killTree(child.pid);
        reap = setTimeout(() => finish(false), 3000);
      };
      const abort = () => stop("Launch cancelled.");
      const timer = setTimeout(() => stop("Launch timed out."), options.timeoutMs ?? 90_000);
      const line = (s: string) => {
        if (s.trim() === "OPSCODE_SELFCHANGE: ready") ready = true;
        if (/renderer level=3|OPSCODE_SMOKE: FAIL|OPSCODE_SELFCHANGE: error|render-process-gone|runtime: (?:exited unexpectedly|spawn error)/i.test(s)) error = true;
      };
      const add = (data: Buffer) => { output = (output + data).slice(-6000); };
      child.stdout.on("data", (data: Buffer) => {
        add(data);
        const lines = (pending + data).split(/\r?\n/);
        pending = (lines.pop() ?? "").slice(-6000);
        lines.forEach(line);
      });
      child.stderr.on("data", (data: Buffer) => {
        add(data);
        stderr = (stderr + data).slice(-6000);
        line(stderr);
      });
      function finish(exitedCleanly: boolean) {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        clearTimeout(reap);
        options.signal?.removeEventListener("abort", abort);
        line(pending);
        const ok = exitedCleanly && ready && !error && !stopped;
        const note = stopped || (ok ? "" : error ? "The app logged an error." : "The app did not finish a clean launch.");
        resolve({ ok, output: [note, output.trim()].filter(Boolean).join("\n"), ...(stopped === "Launch timed out." ? { timedOut: true } : {}) });
      }
      child.once("error", (e) => { output += e.message; finish(false); });
      child.once("close", (code) => finish(code === 0));
      options.signal?.addEventListener("abort", abort, { once: true });
      if (options.signal?.aborted) abort();
    });
  } finally {
    rmSync(profile, { recursive: true, force: true });
  }
}
