// Runs from the updater folder with Electron in Node mode. It must remain
// independent of the bundle it is about to move.
import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

export interface ShipJob {
  id: string;
  chatId: string;
  version: string;
  pid: number;
  applications: string;
  appName: string;
  runtime: string;
  builtApp: string;
}
export interface ShipHealth { id: string; version: string; ok: boolean; error?: string }
export interface ShipResult { id: string; chatId: string; version: string; ok: boolean; message: string }

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (e) { return (e as NodeJS.ErrnoException).code !== "ESRCH"; }
}

function read<T>(file: string): T | undefined {
  try { return JSON.parse(readFileSync(file, "utf8")) as T; }
  catch { return undefined; }
}

function write(file: string, data: unknown): void {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(data) + "\n", { mode: 0o600 });
  renameSync(tmp, file);
}

async function launched(child: ChildProcess): Promise<void> {
  return new Promise((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", reject);
  });
}

function waitExit(child: ChildProcess, ms: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = (): void => { clearTimeout(timer); child.removeListener("exit", finish); resolve(); };
    const timer = setTimeout(finish, ms);
    child.once("exit", finish);
  });
}

async function stopCandidate(child: ChildProcess): Promise<void> {
  const pid = child.pid;
  if (!pid || !alive(pid)) return;
  child.kill("SIGTERM");
  await waitExit(child, 4500);
  if (!alive(pid)) return;
  try { process.kill(-pid, "SIGKILL"); } catch { /* exited while we waited */ }
  await waitExit(child, 3000);
  if (alive(pid)) throw new Error("The new app did not exit. The previous app is still saved.");
}

export async function update(job: ShipJob, options: { healthMs?: number; pollMs?: number; exitMs?: number } = {}): Promise<ShipResult> {
  const { id, chatId, version, runtime, applications, appName, builtApp, pid } = job;
  if (!/^[0-9a-f]{32}$/.test(id) || !/^[\w -]+$/.test(appName) || !Number.isSafeInteger(pid) || pid <= 0) throw new Error("Invalid update job.");
  const active = join(applications, `${appName}.app`);
  const previous = join(applications, `${appName}-previous.app`);
  const staging = join(applications, `.${appName}-${id}.app`);
  const log = join(runtime, `ship-${id}.log`);
  const report = (ok: boolean, message: string) => {
    const result = { id, chatId, version, ok, message };
    write(join(runtime, "ship-result.json"), result);
    return result;
  };
  const start = (mode: "candidate" | "rollback", withReport = true) => {
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const fd = openSync(log, "a", 0o600);
    try {
      return spawn(join(active, "Contents", "MacOS", appName), withReport ? [`--opscode-${mode}=${id}`] : [],
        { detached: true, stdio: ["ignore", fd, fd], env });
    } finally { closeSync(fd); }
  };
  const poll = options.pollMs ?? 250;
  const exitBy = Date.now() + (options.exitMs ?? 30_000);
  let movedOld = false;
  let movedNew = false;
  let next: ChildProcess | undefined;
  // Each update has its own app log; only the newest is useful.
  try {
    for (const name of readdirSync(runtime)) if (/^ship-[0-9a-f]{32}\.log$/.test(name)) rmSync(join(runtime, name), { force: true });
  } catch { /* old logs are not important */ }
  try {
    write(join(runtime, "ship-ready.json"), { id });
    while (alive(pid)) {
      if (Date.now() >= exitBy) throw new Error("Opscode did not quit in time.");
      await delay(poll);
    }
    if (!existsSync(active) || !existsSync(join(builtApp, "Contents", "MacOS", appName))) throw new Error("An app bundle is missing.");
    try { renameSync(builtApp, staging); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EXDEV") throw e;
      // Copy before moving the old app so an incomplete cross-volume copy cannot take it down.
      await launchedAndDone(spawn("/usr/bin/ditto", [builtApp, staging], { stdio: "ignore" }));
    }
    rmSync(previous, { recursive: true, force: true });
    renameSync(active, previous);
    movedOld = true;
    renameSync(staging, active);
    movedNew = true;
    next = start("candidate");
    await launched(next);
    const until = Date.now() + (options.healthMs ?? 60_000);
    for (;;) {
      const health = read<ShipHealth>(join(runtime, "health.json"));
      if (health?.id === id && health.version === version) {
        if (!health.ok) throw new Error(health.error || "The new app reported a fatal error.");
        if (next.exitCode !== null || next.signalCode !== null) throw new Error("The new app closed during startup.");
        const result = report(true, `Restarted on version ${version}, health OK.`);
        next.unref();
        return result;
      }
      if (next.exitCode !== null || next.signalCode !== null) throw new Error("The new app closed during startup.");
      if (Date.now() >= until) throw new Error("The new app did not pass its health check in time.");
      await delay(poll);
    }
  } catch (e) {
    let reason = (e as Error).message;
    let recovered = false;
    try {
      if (next) await stopCandidate(next);
      if (movedNew) renameSync(active, staging);
      if (movedOld) renameSync(previous, active);
      recovered = existsSync(active);
    } catch (rollbackError) { reason += ` Restore failed. ${(rollbackError as Error).message}`; }
    let tail = "";
    try { tail = readFileSync(log, "utf8").trim().slice(-900); } catch { /* no new app log */ }
    const result = { id, chatId, version, ok: false, message: `Update failed. ${reason}${tail ? "\n\n" + tail : ""}` };
    const saveFailure = (): boolean => {
      try { report(false, result.message); return true; }
      catch (err) { console.error("Could not save the update report:", err); return false; }
    };
    const recorded = saveFailure();
    if (recovered && !alive(pid)) {
      try {
        const old = start("rollback", recorded);
        await launched(old);
        old.unref();
      } catch (openError) {
        result.message += `

Could not open the previous app. ${(openError as Error).message}`;
        saveFailure();
      }
    }
    return result;
  } finally {
    try {
      rmSync(staging, { recursive: true, force: true });
      if (basename(dirname(builtApp)) === `ship-${id}`) rmSync(dirname(builtApp), { recursive: true, force: true });
    } catch (err) { console.error("Could not clear the update files:", err); }
  }
}

function launchedAndDone(child: ChildProcess): Promise<void> {
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => code === 0 ? resolve() : reject(new Error("Could not copy the new app.")));
  });
}

if (typeof module !== "undefined" && require.main === module) {
  // Electron treats .asar files as folders; app bundles must be moved and removed as plain files.
  (process as NodeJS.Process & { noAsar?: boolean }).noAsar = true;
  const job = read<ShipJob>(process.argv[2] ?? "");
  if (!job) throw new Error("The update job is missing.");
  void update(job).catch((e: unknown) => { console.error(e); process.exitCode = 1; });
}
