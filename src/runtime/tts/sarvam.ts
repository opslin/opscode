// Sarvam credentials stay in private runtime state. Public status contains only a key hint.
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { RpcNotification } from "../../shared/protocol";
import { ensurePrivateDir, readJson, writeJsonAtomic } from "../jsonFile";
import { isRecord } from "../rpc";
import { SARVAM_DEFAULT_VOICE } from "./sarvamVoices";

const STATES = ["none", "untested", "testing", "connected", "bad_key", "no_credits", "rate_limited", "offline", "error"] as const;
export type SarvamState = typeof STATES[number];
export type SarvamCode = "bad_key" | "no_credits" | "rate_limited" | "offline" | "error";
interface Usage { month: string; chars: number; day: string; day_chars: number }
interface Stored { api_key: string; status: SarvamState; tested_at: string | null; usage: Usage; blocked?: "bad_key" | "no_credits" }
export interface SarvamStatus { status: SarvamState; key_hint: string; tested_at: string | null; usage: Usage; rupees_month: number; message?: string }
export interface SarvamOptions { voice: string; language: string; pace: number; pitch: number }
const MESSAGES: Record<SarvamCode, string> = {
  no_credits: "Sarvam credits are finished, so replies show as text only.",
  bad_key: "Your Sarvam key stopped working.",
  rate_limited: "Sarvam is receiving too many requests. Try again in a moment.",
  offline: "Could not reach Sarvam. Check your connection and try again.",
  error: "Sarvam could not make this speech. Test your key and try again.",
};
export class SarvamError extends Error {
  constructor(readonly code: SarvamCode, readonly retryable = false) { super(MESSAGES[code]); }
}
const dates = (): Usage => { const day = new Date().toISOString().slice(0, 10); return { month: day.slice(0, 7), chars: 0, day, day_chars: 0 }; };
const failure = (status: number): SarvamError => new SarvamError(status === 401 || status === 403 ? "bad_key" : status === 402 ? "no_credits" : status === 429 ? "rate_limited" : "error", status === 429 || status >= 500);

export class SarvamService {
  private readonly file: string;
  private data: Stored;
  private revision = 0;
  private message?: string;
  constructor(stateDir: string, private readonly broadcast: (n: RpcNotification) => void, private readonly voice: () => string = () => SARVAM_DEFAULT_VOICE) {
    ensurePrivateDir(stateDir);
    this.file = join(stateDir, "sarvam.json");
    this.data = { api_key: "", status: "none", tested_at: null, usage: dates() };
    const raw = readJson(this.file);
    if (isRecord(raw)) {
      if (typeof raw.api_key === "string") this.data.api_key = raw.api_key;
      if (STATES.includes(raw.status as SarvamState)) this.data.status = raw.status as SarvamState;
      if (typeof raw.tested_at === "string") this.data.tested_at = raw.tested_at;
      if (isRecord(raw.usage) && typeof raw.usage.month === "string" && typeof raw.usage.day === "string" && typeof raw.usage.chars === "number" && typeof raw.usage.day_chars === "number") this.data.usage = raw.usage as unknown as Usage;
      if (raw.blocked === "bad_key" || raw.blocked === "no_credits") this.data.blocked = raw.blocked;
    }
    if (!this.data.api_key) this.data.status = "none";
    else if (this.data.status === "testing" || this.data.status === "none") this.data.status = "untested";
    if (this.data.status === "no_credits" || this.data.status === "bad_key") this.data.blocked = this.data.status;
  }

  status(): SarvamStatus {
    if (this.rollover()) this.changed();
    return { status: this.data.status, key_hint: this.data.api_key.length > 4 ? this.data.api_key.slice(-4) : "", tested_at: this.data.tested_at, usage: { ...this.data.usage }, rupees_month: Math.round(this.data.usage.chars * 0.236) / 100, ...(this.message ? { message: this.message } : {}) };
  }
  private rollover(): boolean {
    const now = dates(), u = this.data.usage;
    const changed = u.month !== now.month || u.day !== now.day;
    if (u.month !== now.month) { u.month = now.month; u.chars = 0; }
    if (u.day !== now.day) { u.day = now.day; u.day_chars = 0; }
    return changed;
  }
  private changed(): void {
    writeJsonAtomic(this.file, this.data);
    this.broadcast({ method: "sarvam.event", params: { status: this.status() } });
  }
  private setStatus(status: SarvamState, message?: string): void {
    this.data.status = status; this.message = message;
    if (status === "bad_key" || status === "no_credits") this.data.blocked = status;
    this.changed();
  }
  private count(text: string): void {
    this.rollover(); this.data.usage.chars += text.length; this.data.usage.day_chars += text.length; this.changed();
  }
  setKey(key: string): SarvamStatus {
    key = key.trim();
    if (!key || key.length > 200 || key.includes("\0")) throw new Error("Enter a Sarvam key of 1 to 200 characters, with no NUL.");
    this.revision++; this.data.api_key = key; this.data.tested_at = null; delete this.data.blocked;
    this.setStatus("untested"); return this.status();
  }
  clearKey(): SarvamStatus {
    this.revision++; this.data.api_key = ""; this.data.tested_at = null; delete this.data.blocked;
    this.setStatus("none"); return this.status();
  }
  private body(text: string, o: SarvamOptions): Record<string, unknown> {
    return { text, language_code: o.language, model: "bulbul:v4-flash", speaker: o.voice, pace: o.pace, pitch: o.pitch, output_audio_codec: "linear16", speech_sample_rate: 24000 };
  }
  private async request(path: string, text: string, o: SarvamOptions, key: string, signal: AbortSignal): Promise<Response> {
    const base = (process.env.OPSCODE_SARVAM_URL || "https://api.sarvam.ai").replace(/\/$/, "");
    try {
      return await fetch(`${base}/text-to-speech${path}`, { method: "POST", headers: { "api-subscription-key": key, "Content-Type": "application/json" }, body: JSON.stringify(this.body(text, o)), signal, redirect: "error" });
    } catch { throw new SarvamError("offline", true); }
  }
  async test(): Promise<SarvamStatus> {
    if (!this.data.api_key) return this.status();
    const revision = ++this.revision, key = this.data.api_key;
    this.setStatus("testing");
    try {
      const response = await this.request("", "Hi", { voice: this.voice(), language: "en-IN", pace: 1, pitch: 0 }, key, AbortSignal.timeout(15_000));
      await response.body?.cancel().catch(() => {});
      if (revision !== this.revision) return this.status();
      if (response.status !== 200) throw failure(response.status);
      this.data.tested_at = new Date().toISOString(); delete this.data.blocked;
      this.count("Hi"); this.setStatus("connected");
    } catch (e) {
      if (revision === this.revision) { const error = e instanceof SarvamError ? e : new SarvamError("offline"); this.setStatus(error.code, error.message); }
    }
    return this.status();
  }
  /** A credit/key failure stays blocked until a successful key test, even if a later test is offline. */
  problem(): SarvamError | undefined {
    if (this.data.blocked) return new SarvamError(this.data.blocked);
    if (!this.data.api_key || this.data.status === "untested" || this.data.status === "testing") return new SarvamError("error");
    return undefined;
  }
  async stream(text: string, o: SarvamOptions, signal: AbortSignal): Promise<Buffer> {
    const blocked = this.problem(); if (blocked) throw blocked;
    if (text.length > 3500) throw new SarvamError("error");
    const revision = this.revision, key = this.data.api_key;
    for (let attempt = 0; ; attempt++) {
      try {
        signal.throwIfAborted();
        const response = await this.request("/stream", text, o, key, AbortSignal.any([signal, AbortSignal.timeout(30_000)]));
        if (response.status !== 200) { await response.body?.cancel().catch(() => {}); throw failure(response.status); }
        const pcm = Buffer.from(await response.arrayBuffer());
        signal.throwIfAborted();
        try { this.count(text); } catch { throw new SarvamError("error"); }
        if (revision === this.revision && ["rate_limited", "offline", "error"].includes(this.data.status)) this.setStatus("connected");
        return pcm.subarray(0, pcm.length - pcm.length % 2);
      } catch (e) {
        if (signal.aborted) throw e;
        const error = e instanceof SarvamError ? e : new SarvamError("offline", true);
        if (error.retryable && attempt === 0) { await delay(800, undefined, { signal }); continue; }
        if (revision === this.revision) this.setStatus(error.code, error.message);
        throw error;
      }
    }
  }
}
