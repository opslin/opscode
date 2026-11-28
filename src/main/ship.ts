import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { accessSync, constants, copyFileSync, existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { delimiter, join } from "node:path";
import { ensurePrivateDir, readJson, writeJsonAtomic } from "../runtime/jsonFile";
import { resolveProgram, spawnProgram } from "../runtime/proc";
import { buildRelease, finalizeRelease, releaseFor, type Release, type ShipSource } from "../runtime/shipSource";
import { busy, RESTART_WAIT_MS, restartQuestion, waitForRestart, type RestartChoice, type RestartWork } from "./restart";
import { MainRpcClient } from "./rpcClient";
import type { RuntimeSupervisor } from "./runtime";
import type { ShipHealth, ShipJob, ShipResult } from "./shipUpdater";

type VoiceWord = { type: "ship-word"; chatId: string; session: string; action: "ship" | RestartChoice };

interface ShipOptions {
  runtime: string;
  updaterDir: string;
  applications: string;
  appName: string;
  version: string;
  supported: boolean;
  /** The program that runs the updater as plain Node (on a Mac: the app's helper, which shows no Dock icon). */
  node?: string;
  supervisor(): RuntimeSupervisor | null;
  ask(text: string): Promise<RestartChoice>;
  close(): void;
  log(message: string): void;
  /** Shorter in tests. */
  startupWait?: { windowMs?: number; resultMs?: number; releaseMs?: number };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const errorText = (e: unknown): string => e instanceof Error ? e.message : String(e);
const noticeLimit = 2900;

interface ShipManifest extends ShipJob {
  release: Release;
  finalized?: ShipResult;
  acknowledged?: boolean;
}

export function pendingShipStartup(runtime: string, updaterDir: string, version: string, args = process.argv): { id: string; candidate: boolean; recover: boolean } | undefined {
  const job = readJson(join(updaterDir, "job.json")) as ShipManifest | undefined;
  if (!job || job.acknowledged || !/^[0-9a-f]{32}$/.test(job.id)) return undefined;
  const arg = args.find((value) => value === `--opscode-candidate=${job.id}` || value === `--opscode-rollback=${job.id}`);
  if (arg) return { id: job.id, candidate: arg.startsWith("--opscode-candidate="), recover: false };
  const result = readJson(join(runtime, "ship-result.json")) as ShipResult | undefined;
  if (result?.id === job.id && result.ok === (version === job.version)) return { id: job.id, candidate: result.ok, recover: true };
  return undefined;
}

export class ShipManager {
  readonly key = randomBytes(32).toString("hex");
  private shipping = false;
  private healthFailed = false;
  private healthDone = false;
  private startupComplete = false;
  private voiceChoice?: { session: string; choose(choice: RestartChoice): void };

  private readonly boot: ReturnType<typeof pendingShipStartup>;

  constructor(private readonly o: ShipOptions) {
    if (o.supported) this.boot = pendingShipStartup(o.runtime, o.updaterDir, o.version);
  }

  get startupPending(): boolean { return !!this.boot; }

  private async connection(): Promise<MainRpcClient> {
    const sup = this.o.supervisor();
    if (!sup) throw new Error("Opscode is still starting.");
    await sup.waitReady(45_000);
    const c = new MainRpcClient(sup.endpoint);
    try { await c.open(); return c; }
    catch (e) { c.close(); throw e; }
  }

  private control<T>(c: MainRpcClient, action: string, params: Record<string, unknown> = {}): Promise<T> {
    // Checking the source reads git, and the voice helper may start slowly.
    return c.call<T>("ship.control", { action, key: this.key, ...params }, 30_000);
  }

  word(data: unknown): void {
    const p = data as Partial<VoiceWord> | undefined;
    if (p?.type !== "ship-word" || typeof p.chatId !== "string" || typeof p.session !== "string") return;
    if (p.action === "ship") void this.request(p.chatId, undefined, p.session).catch((e) => this.o.log(errorText(e)));
    else if (this.voiceChoice?.session === p.session && (p.action === "wait" || p.action === "now" || p.action === "cancel")) this.voiceChoice.choose(p.action);
  }

  private async voiceAsk(c: MainRpcClient, session: string, text: string): Promise<RestartChoice> {
    let choose!: (choice: RestartChoice) => void;
    const answer = new Promise<RestartChoice>((resolve) => { choose = resolve; });
    this.voiceChoice = { session, choose };
    const timer = setTimeout(() => choose("cancel"), 60_000);
    try {
      await this.control(c, "voice", { session, text, ask: true });
      return await answer;
    } finally {
      clearTimeout(timer);
      this.voiceChoice = undefined;
      await this.control(c, "voice", { session, text: "", ask: false }).catch(() => {});
    }
  }

  async request(chatId: string, callId?: string, session?: string): Promise<void> {
    if (this.shipping) throw new Error("Shipping is already in progress.");
    if (this.startupPending && !this.startupComplete) throw new Error("Wait for the last update to finish.");
    this.shipping = true;
    const id = randomBytes(16).toString("hex");
    let c: MainRpcClient | undefined;
    let frozen = false;
    let handedOff = false;
    let output: string | undefined;
    try {
      c = await this.connection();
      if (!this.o.supported) throw new Error("Ship is available in the installed macOS app.");
      try { accessSync(this.o.applications, constants.W_OK); }
      catch { throw new Error("Opscode needs permission to write to Applications."); }
      const source = await this.control<ShipSource | null>(c, "source", { chat_id: chatId, ...(callId ? { call_id: callId } : {}) });
      if (!source) throw new Error("Run the Upgrade test gate before shipping.");
      const release = releaseFor(source, this.o.version);
      const work = await this.control<RestartWork>(c, "work");
      const question = restartQuestion(work);
      const choice = !busy(work) ? "wait" : session ? await this.voiceAsk(c, session, question) : await this.o.ask(question);
      if (choice === "cancel") {
        if (session) await this.control(c, "voice", { session, text: "Okay, I did not ship." }).catch(() => {});
        return;
      }
      const waitUntil = Date.now() + RESTART_WAIT_MS;
      if (choice === "wait" && busy(work)) {
        await this.note(c, chatId, "Waiting for work to finish before restarting.", `wait-${id}`);
        if (session) await this.control(c, "voice", { session, text: "I’ll wait. End Voice Mode when you’re ready." }).catch(() => {});
        await waitForRestart({ choice, timeoutMs: Math.max(0, waitUntil - Date.now()),
          freeze: async () => !busy(await this.control<RestartWork>(c!, "work")) });
      }
      await this.note(c, chatId, "Building the update.", `build-${id}`);
      const { runtime, updaterDir, appName, applications } = this.o;
      const appBundle = `${appName}.app`;
      output = join(release.path, "out", `ship-${id}`);
      mkdirSync(output, { recursive: true });
      const builtApp = join(output, appBundle);
      await buildRelease(release, async (path) => {
        await this.package(path, join(release.repo, "out/cache/voice-runtime"));
        try { renameSync(join(path, "out", appBundle), builtApp); }
        catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "EXDEV") throw e;
          await this.runBuild("/usr/bin/ditto", [join(path, "out", appBundle), builtApp], path, process.env);
        }
      });
      if (choice === "wait" && busy(await this.control<RestartWork>(c, "work"))) {
        await this.note(c, chatId, "The update is built. Waiting for work to finish before restarting.", `ready-${id}`);
      }
      frozen = await waitForRestart({ choice, timeoutMs: Math.max(0, waitUntil - Date.now()),
        freeze: (idle) => this.control<boolean>(c!, "freeze", { idle }) });
      if (!frozen) return;
      const latest = await this.control<ShipSource | null>(c, "source", { chat_id: chatId, ...(callId ? { call_id: callId } : {}) });
      if (!latest || latest.tree !== release.tree || releaseFor(latest, this.o.version).head !== release.head) {
        throw new Error("The tested Upgrade copy changed. Run the test gate again.");
      }
      ensurePrivateDir(updaterDir);
      const script = join(updaterDir, "shipUpdater.js");
      copyFileSync(join(__dirname, "shipUpdater.js"), script);
      const jobFile = join(updaterDir, "job.json");
      const job: ShipJob = { id, chatId, version: release.version, pid: process.pid, runtime, appName, applications,
        builtApp };
      const manifest: ShipManifest = { ...job, release };
      writeJsonAtomic(jobFile, manifest);
      // The app's own program, as plain Node. A script is not a program on macOS, so it cannot be started by itself.
      const updater = spawn(this.o.node ?? process.execPath, [script, jobFile], { cwd: updaterDir, detached: true, stdio: "ignore",
        env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" } });
      try {
        await new Promise<void>((resolve, reject) => { updater.once("spawn", resolve); updater.once("error", reject); });
        const readyFile = join(runtime, "ship-ready.json");
        const until = Date.now() + 5000;
        for (;;) {
          if (updater.exitCode !== null || updater.signalCode !== null || Date.now() >= until) throw new Error("The updater could not start.");
          if ((readJson(readyFile) as { id?: string } | undefined)?.id === id) break;
          await sleep(50);
        }
      } catch (e) {
        updater.kill();
        throw e;
      }
      updater.unref();
      handedOff = true;
      this.o.close();
    } catch (e) {
      if (c && frozen) await this.control(c, "thaw").catch(() => {});
      const message = errorText(e).slice(-noticeLimit);
      if (c) {
        await this.note(c, chatId, message, `ship-error-${id}`).catch(() => {});
        if (session) {
          await this.control(c, "voice", { session, text: message }).catch(() => {});
          return;
        }
      }
      throw new Error(message);
    } finally {
      if (output && !handedOff) {
        try { rmSync(output, { recursive: true, force: true }); }
        catch (e) { this.o.log(`ship cleanup: ${errorText(e)}`); }
      }
      c?.close();
      this.shipping = handedOff;
    }
  }

  private async note(c: MainRpcClient, chatId: string, text: string, id: string): Promise<void> {
    await this.control(c, "note", { chat_id: chatId, call_id: id, text });
  }

  private package(root: string, voiceCache: string): Promise<void> {
    const node = resolveProgram("node");
    const extra = [node.pathAdd, resolveProgram("uv").pathAdd, "/opt/homebrew/bin", "/usr/local/bin"].filter(Boolean);
    const env = { ...process.env, PATH: [...extra, process.env.PATH ?? ""].join(delimiter) };
    return this.runBuild(node.command, [join(root, "scripts/package-mac.mjs"), "--no-install", `--voice-cache=${voiceCache}`], root, env);
  }

  private runBuild(command: string, args: string[], root: string, env: NodeJS.ProcessEnv): Promise<void> {
    return new Promise((resolve, reject) => {
      const p = spawnProgram(command, args, { cwd: root, env });
      let tail = "";
      const add = (chunk: Buffer) => { tail = (tail + chunk.toString()).slice(-900); };
      p.stdout.on("data", add);
      p.stderr.on("data", add);
      p.once("error", reject);
      p.once("close", (code) => {
        if (code === 0) resolve();
        else reject(new Error(`Could not build the update.\n\n${tail.trim()}`));
      });
    });
  }

  fatal(message: string): void {
    if (!this.boot?.candidate || this.boot.recover || this.healthDone || this.healthFailed) return;
    this.healthFailed = true;
    this.writeHealth({ id: this.boot.id, version: this.o.version, ok: false, error: message.slice(0, 600) });
  }

  private writeHealth(health: ShipHealth): void {
    try { writeJsonAtomic(join(this.o.runtime, "health.json"), health); }
    catch (e) { this.o.log(`ship health: ${errorText(e)}`); }
  }

  async startup(windowLoaded: Promise<void>): Promise<void> {
    if (!this.boot) return;
    const { id, candidate, recover } = this.boot;
    let c: MainRpcClient | undefined;
    try {
      if (candidate && !recover) {
        c = await this.connection();
        let timer: NodeJS.Timeout | undefined;
        try {
          await Promise.race([windowLoaded, new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error("The window did not load.")), this.o.startupWait?.windowMs ?? 60_000);
          })]);
        } finally { clearTimeout(timer); }
        await this.control(c, "health");
        if (this.healthFailed) throw new Error("The new app reported a fatal error.");
        this.writeHealth({ id, version: this.o.version, ok: true });
      }
      const until = Date.now() + (this.o.startupWait?.resultMs ?? 70_000);
      while (Date.now() < until) {
        const resultFile = join(this.o.runtime, "ship-result.json");
        const result = readJson(resultFile) as ShipResult | undefined;
        if (result?.id === id && result.ok === candidate) {
          this.healthDone = true;
          const jobFile = join(this.o.updaterDir, "job.json");
          const manifest = readJson(jobFile) as ShipManifest | undefined;
          let final = manifest?.finalized?.id === id ? manifest.finalized : undefined;
          if (!final) {
            let why: string | undefined;
            if (result.ok) why = manifest?.id === id && existsSync(manifest.release.path)
              ? finalizeRelease(manifest.release) : "The Upgrade copy is missing. The branch was not merged.";
            final = { ...result, message: result.message + (why ? `

${why}` : "") };
            if (manifest?.id === id) {
              manifest.finalized = final;
              try { writeJsonAtomic(jobFile, manifest); } catch (e) { this.o.log(errorText(e)); }
            }
          }
          c ??= await this.connection();
          await this.control(c, "resume", { result: final });
          this.o.supervisor()?.finishShipStartup();
          this.startupComplete = true;
          if (manifest?.id === id) {
            try { writeJsonAtomic(jobFile, { ...manifest, acknowledged: true }); } catch (e) { this.o.log(errorText(e)); }
          }
          return;
        }
        await sleep(125);
      }
      throw new Error("The updater did not report a result.");
    } catch (e) {
      this.fatal(errorText(e));
      this.o.log(`ship startup: ${errorText(e)}`);
      await this.release(id, errorText(e));
    } finally { c?.close(); }
  }

  /** A working updater closes a failed app within seconds. If this app is still here, nobody will: stop holding back work. */
  private async release(id: string, why: string): Promise<void> {
    await sleep(this.o.startupWait?.releaseMs ?? 15_000);
    let c: MainRpcClient | undefined;
    try {
      const job = readJson(join(this.o.updaterDir, "job.json")) as ShipManifest | undefined;
      c = await this.connection();
      await this.control(c, "resume", job?.id === id ? { result: { id, chatId: job.chatId, version: job.version, ok: false,
        message: `The update check did not finish. Check the version in Settings. ${why}`.slice(0, 600) } } : {});
      this.o.supervisor()?.finishShipStartup();
      this.startupComplete = true;
    } catch (e) { this.o.log(`ship release: ${errorText(e)}`); }
    finally { c?.close(); }
  }
}
