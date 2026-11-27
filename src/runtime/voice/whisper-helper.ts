// Whisper runs in a persistent native inference process. Keep capture and endpoint detection responsive while it decodes.
import { createInterface } from "node:readline";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { isNoise, pcmFromBase64, writeWav, type Sherpa } from "./engine";
import { LocalVoiceWorker } from "./localRuntime";
import { whisperLocale, WHISPER_ENGINE, WHISPER_MODEL } from "./whisper";
import { SpeakerGate } from "./speaker-gate";
import { fromBase64 } from "./speaker";
import { MIN_HOLD_AFTER_MS, SOFT_SPLIT_PAUSE_SECONDS, SOFT_SPLIT_SECONDS, holdFor, joinPieces, unfinished } from "./endpoint";

const rate = 16_000;
const maxUtterance = 26 * rate;
const out = (event: Record<string, unknown>) => process.stdout.write(JSON.stringify(event) + "\n");
const dir = join(process.env.OPSCODE_VOICE_DIR || join(tmpdir(), "opscode-voice"), "whisper-large-v3-turbo-q5");
let worker: LocalVoiceWorker | undefined;
let warm: Promise<Record<string, unknown>> | undefined;
let sherpa: Sherpa | undefined;

interface Audio {
  chunks: Buffer[]; size: number; quiet: number; lastPartial: number; text: string;
  /** Samples of actual speech so far (size minus the pauses). */
  voiced: number;
  /** The voice check: not made yet, passed, or another voice. */
  voice?: "me" | "other";
  score?: number;
  rival?: number;
  threshold?: number; closest?: string;
  /** Quiet that already passed before this part began (a long turn is cut at a pause and carries on in a new part). */
  pre: number;
  /** Only the first part of a long turn: its words are kept and joined to the next, no turn is handed over yet. */
  cont?: boolean;
  /** When the speech of this part stopped (wall clock): an unfinished sentence is held until this plus the hold time. */
  endedAt?: number;
}
interface Print { emb: Float32Array; threshold: number; others: Float32Array[] }
interface Session {
  mode: "dictate" | "converse";
  vad?: InstanceType<Sherpa["Vad"]>;
  language: string;
  languages: string[];
  /** Set when only the person's own voice should be heard. */
  print?: Print;
  prompt: string;
  endSamples: number;
  /** How long (ms from the end of the speech) an unfinished sentence waits for the rest. */
  holdMs: number;
  /** Words held back: earlier parts of a long turn, or a sentence that sounds unfinished. Handed over with what comes next. */
  carry: string;
  carryMs: number;
  carryLanguage: string;
  holdTimer?: NodeJS.Timeout;
  record?: string;
  recording: Int16Array[];
  total: number;
  floor: number;
  boost: number;
  flagged: number;
  ring: Buffer[];
  initial: Int16Array[];
  active?: Audio;
  pending: Audio[];
  full: string;
  processing: boolean;
  stopping: boolean;
}

let session: Session | undefined;
let gate: SpeakerGate | undefined;
const voiceDir = process.env.OPSCODE_VOICE_DIR || join(tmpdir(), "opscode-voice");
const enrolling: Int16Array[] = [];
let idle: NodeJS.Timeout | undefined;

function touch(): void {
  clearTimeout(idle);
  idle = setTimeout(() => { if (session) touch(); else shutdown(); }, 180_000);
  idle.unref();
}
function shutdown(): void { worker?.close(); process.exit(0); }

function fail(s: Session, error: unknown): void {
  if (session !== s) return;
  session = undefined;
  worker?.close();
  worker = undefined;
  warm = undefined;
  out({ ev: "error", code: "audio", message: error instanceof Error ? error.message : String(error) });
}

async function begin(mode: Session["mode"], req: Record<string, unknown>): Promise<void> {
  if (session) return;
  const language = whisperLocale(String(req.locale ?? "auto"));
  // "auto" means the two languages this person speaks (Hinglish included); any other setting is that one language.
  const spoken = language === "auto" ? ["en", "hi"] : [language];
  const words = Array.isArray(req.words) ? req.words.filter((w) => typeof w === "string" && w.length <= 48).slice(0, 16) : [];
  const s: Session = {
    mode, language, languages: spoken, prompt: words.join(", "), endSamples: rate * (Number(req.end_ms) || 1300) / 1000, holdMs: holdFor(Number(req.end_ms) || 1300), carry: "", carryMs: 0, carryLanguage: language,
    record: typeof req.record === "string" ? req.record : undefined,
    recording: [], total: 0, floor: 0.004, boost: 1, flagged: 0, ring: [], initial: [],
    pending: [], full: "", processing: false, stopping: false,
  };
  session = s;
  try {
    sherpa ??= require("sherpa-onnx-node") as Sherpa;
    const asked = req.print as { embedding?: unknown; threshold?: unknown; others?: unknown } | undefined;
    if (mode === "converse" && asked && typeof asked.embedding === "string" && typeof asked.threshold === "number") {
      gate ??= new SpeakerGate(voiceDir, sherpa as never);
      if (gate.ready()) s.print = { emb: fromBase64(asked.embedding), threshold: asked.threshold, others: Array.isArray(asked.others) ? asked.others.filter((o): o is string => typeof o === "string").map(fromBase64) : [] };
      else out({ ev: "voice_print", state: "unavailable" });
    }
    if (!warm) {
      const path = join(dir, WHISPER_MODEL);
      worker = new LocalVoiceWorker("whisper", path);
      warm = worker.call({ cmd: "load" }).catch((error) => {
        if (session !== s || process.platform !== "darwin" || process.env.OPSCODE_WHISPER_CPU === "1") throw error;
        worker?.close();
        worker = new LocalVoiceWorker("whisper", path, true);
        return worker.call({ cmd: "load" });
      });
    }
    await warm;
    if (session !== s) return;
    s.vad = new sherpa.Vad({
      sileroVad: { model: join(dir, "silero_vad.onnx"), threshold: 0.5, minSpeechDuration: 0.1, minSilenceDuration: 0.2, windowSize: 512, maxSpeechDuration: 30 },
      sampleRate: rate, numThreads: 1, provider: "cpu", debug: false,
    }, 30);
    out({ ev: "started", locale: language, engine: WHISPER_ENGINE, capture: "window" });
    for (const pcm of s.initial.splice(0)) accept(s, pcm);
    if (s.stopping) finish(s);
  } catch (error) { fail(s, error); }
}

function accept(s: Session, pcm: Int16Array): void {
  if (!pcm.length) return;
  if (!s.vad) {
    // Preserve speech during cold model load, including quick push-to-talk.
    if (s.initial.length < 300) s.initial.push(pcm);
    return;
  }
  const samples = Float32Array.from(pcm, (v) => v / 32768);
  const rms = Math.sqrt(samples.reduce((sum, v) => sum + v * v, 0) / samples.length);
  const bytes = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  s.total += pcm.length;
  if (s.mode === "dictate") {
    if (s.record) {
      s.recording.push(pcm);
      if (s.total >= 15 * 60 * rate) { s.stopping = true; finish(s); return; }
    }
    out({ ev: "level", rms: Math.min(1, rms * 6) });
  }

  s.vad.acceptWaveform(samples);
  while (!s.vad.isEmpty()) s.vad.pop();
  const voiced = s.vad.isDetected() && rms >= Math.max(0.003, s.floor * 1.4);
  if (!voiced && !s.active) s.floor = Math.max(0.0015, Math.min(0.04, s.floor * 0.95 + rms * 0.05));
  if (!s.active) {
    s.ring.push(bytes);
    if (s.ring.length > 6) s.ring.shift();
    const heard = voiced && (s.boost <= 1 || rms >= Math.max(0.008, s.floor * 2) * s.boost);
    s.flagged = heard ? s.flagged + 1 : 0;
    if (s.flagged < (s.boost > 1 ? 2 : 1)) return;
    s.active = { chunks: s.ring, size: s.ring.reduce((sum, c) => sum + c.length / 2, 0), quiet: 0, lastPartial: 0, text: "", voiced: pcm.length, pre: 0 };
    s.ring = [];
    s.flagged = 0;
    clearTimeout(s.holdTimer); // the person is talking again: whatever was held back goes with the new words
    // With a voiceprint the sound is "speech" only once it is known to be the person (see below).
    if (s.mode === "converse" && !s.print) out({ ev: "speech" });
    return;
  }
  const a = s.active;
  a.chunks.push(bytes);
  a.size += pcm.length;
  a.quiet = voiced ? 0 : a.quiet + pcm.length;
  if (voiced) { a.voiced += pcm.length; a.pre = 0; }
  if (s.print && !a.voice && a.voiced >= rate * 0.9) judge(s, a);
  const talk = s.mode === "converse" && a.voice !== "other";
  const waited = a.quiet + a.pre;
  if (waited >= s.endSamples || (!talk && a.size >= maxUtterance)) finish(s);
  else if (talk && a.voiced > 0 && (a.size >= maxUtterance || (a.size >= SOFT_SPLIT_SECONDS * rate && a.quiet >= SOFT_SPLIT_PAUSE_SECONDS * rate))) split(s, a);
  else if (!s.processing && !s.pending.length && voiced && a.voice !== "other" && a.size - a.lastPartial >= rate * 3 && a.size < rate * 20) {
    a.lastPartial = a.size;
    void decode(s, a, false);
  }
}

/** Is the speech so far the person's? Decides at about one second, which is enough for a voice. */
function judge(s: Session, a: Audio): void {
  if (!s.print || !gate) return;
  try {
    const audio = Buffer.concat(a.chunks);
    const part = new Int16Array(audio.buffer.slice(audio.byteOffset, audio.byteOffset + Math.min(audio.length, rate * 6)));
    const v = gate.check(s.print.emb, s.print.threshold, part, a.voiced / rate, s.print.others);
    a.threshold = v.needed;
    a.closest = v.rival !== undefined && v.rival > v.score ? "other" : "me";
    a.voice = v.ok ? "me" : "other";
    a.score = Math.round(v.score * 100) / 100;
    a.rival = v.rival === undefined ? undefined : Math.round(v.rival * 100) / 100;
  } catch (error) { a.voice = "me"; out({ ev: "voice_print", state: "error", message: error instanceof Error ? error.message : String(error) }); }
  if (a.voice === "me") out({ ev: "speech" });
}

/** A long turn: the part so far goes to be decoded in the background while the person carries on talking. */
function split(s: Session, a: Audio): void {
  if (s.pending.length >= 8) { fail(s, new Error("Speech recognition is falling behind. Try again after other intensive work finishes.")); return; }
  a.cont = true;
  s.pending.push(a);
  s.active = { chunks: [], size: 0, quiet: 0, pre: a.quiet, lastPartial: 0, text: "", voiced: 0, ...(a.voice ? { voice: a.voice, score: a.score, rival: a.rival, threshold: a.threshold, closest: a.closest } : {}) };
  advance(s);
}

function finish(s: Session): void {
  if (s.active && s.print && !s.active.voice) judge(s, s.active); // a very short sound is judged when it ends
  if (s.active?.voice === "other") {
    out({ ev: "ignored", why: "other_voice", score: s.active.score, rival: s.active.rival, threshold: s.active.threshold, closest: s.active.closest, ms: Math.round(s.active.voiced / rate * 1000) });
    s.active = undefined;
    flush(s);
    return;
  }
  if (s.active) {
    if (s.pending.length >= 8) { fail(s, new Error("Speech recognition is falling behind. Try again after other intensive work finishes.")); return; }
    s.active.endedAt = Date.now() - (s.active.quiet / rate) * 1000;
    s.pending.push(s.active);
    s.active = undefined;
  }
  advance(s);
}

/** Hands over the words held back (nobody continued them in time, or the turn is over). */
function flush(s: Session): void {
  clearTimeout(s.holdTimer);
  if (session !== s || !s.carry) return;
  out({ ev: "utterance", text: s.carry, language: s.carryLanguage, ms: s.carryMs });
  s.carry = ""; s.carryMs = 0;
}

function advance(s: Session): void {
  if (session !== s || s.processing) return;
  const next = s.pending.shift();
  if (next) { void decode(s, next, true); return; }
  if (!s.stopping) return;
  let file: string | undefined;
  if (s.record && s.recording.length) {
    const path = s.record.replace(/\.[A-Za-z0-9]+$/, "") + ".wav";
    try { writeWav(path, s.recording); file = path; }
    catch (error) { fail(s, error); return; }
  }
  if (s.mode === "converse") flush(s);
  session = undefined;
  out({ ev: "done", text: s.full, secs: Math.round(s.total / rate * 10) / 10, ...(file ? { file } : {}) });
}

async function decode(s: Session, a: Audio, final: boolean): Promise<void> {
  s.processing = true;
  try {
    const audio = Buffer.concat(a.chunks);
    const length = final ? Math.min(audio.length, (a.size - Math.max(0, a.quiet - rate * 0.25)) * 2) : audio.length;
    // The end of a long turn can be nothing but the pause after the last part: no need to decode silence.
    const t0 = Date.now();
    const result = a.voiced === 0 && final ? { text: "" } : await worker!.call({ cmd: "decode", pcm: audio.subarray(0, length).toString("base64"), language: s.language, languages: s.languages, prompt: s.prompt, partial: !final });
    if (session !== s) return;
    const text = String(result.text ?? "").replace(/\s+/g, " ").trim();
    const language = String(result.language ?? s.language);
    const usable = !isNoise(text) && /[\p{L}\p{N}]/u.test(text) && !/^[[({].*[\])}]$/.test(text);
    if (!final) {
      if (s.active === a && usable && text !== a.text) { a.text = text; out({ ev: "partial", text: joinPieces(s.carry, text), language }); }
    } else if (s.mode === "converse") {
      const ms = Math.round((a.size - a.quiet) / rate * 1000);
      // How long reading the words took (the journal counts slow ones); information only.
      const decodeMs = Date.now() - t0;
      if (a.cont) {
        // Not the end of the turn: keep these words, show them, and wait for the rest.
        if (usable) { s.carry = joinPieces(s.carry, text); s.carryMs += ms; s.carryLanguage = language; out({ ev: "partial", text: s.carry, language }); }
        return;
      }
      const all = joinPieces(s.carry, usable ? text : "");
      const total = s.carryMs + (usable ? ms : 0);
      // A sentence that stops on "and" or "because": held back for the rest of the wait, in case the person carries on.
      // Reading the words takes a moment too, so there is always at least a little more time after the result.
      const wait = Math.max(MIN_HOLD_AFTER_MS, (a.endedAt ?? 0) + s.holdMs - Date.now());
      if (usable && !s.stopping && unfinished(text)) {
        s.carry = all; s.carryMs = total; s.carryLanguage = language;
        out({ ev: "partial", text: all, language, held: true, decode_ms: decodeMs });
        clearTimeout(s.holdTimer);
        // Already talking again: those words will carry these. Otherwise wait for the rest of the hold.
        if (!s.active && !s.pending.length) s.holdTimer = setTimeout(() => flush(s), wait);
        return;
      }
      s.carry = ""; s.carryMs = 0;
      out(all ? { ev: "utterance", text: all, language, ms: total, decode_ms: decodeMs } : { ev: "noise", ms, decode_ms: decodeMs });
      // New speech can start while the previous decode is still in flight.
      if (s.active || s.pending.length) out({ ev: "speech" });
    } else if (usable) {
      s.full = s.full ? `${s.full} ${text}` : text;
      out({ ev: "final", text, full: s.full, language });
    } else if (a.text) out({ ev: "partial", text: "" });
  } catch (error) { fail(s, error); }
  finally { s.processing = false; advance(s); }
}

const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
  let req: Record<string, unknown>;
  try { req = JSON.parse(line) as Record<string, unknown>; } catch { return; }
  const s = session;
  touch();
  try {
    switch (req.cmd) {
      case "ping": out({ ev: "pong" }); break;
      case "start": void begin("dictate", req); break;
      case "converse": void begin("converse", req); break;
      case "audio": if (s && !s.stopping && typeof req.pcm === "string") accept(s, pcmFromBase64(req.pcm)); break;
      case "enrol_audio":
        if (!s && typeof req.pcm === "string") { const pcm = pcmFromBase64(req.pcm); if (enrolling.reduce((n, c) => n + c.length, 0) < 40 * rate) enrolling.push(pcm); out({ ev: "level", rms: Math.min(1, Math.sqrt(pcm.reduce((a, v) => a + (v / 32768) ** 2, 0) / Math.max(1, pcm.length)) * 6) }); }
        break;
      case "enrol_cancel": enrolling.length = 0; break;
      case "enrol_finish": {
        const parts = enrolling.splice(0);
        const all = new Int16Array(parts.reduce((n, c) => n + c.length, 0));
        let at = 0;
        for (const c of parts) { all.set(c, at); at += c.length; }
        try {
          sherpa ??= require("sherpa-onnx-node") as Sherpa;
          gate ??= new SpeakerGate(voiceDir, sherpa as never);
          out({ ev: "enrolled", ...(gate.ready() ? gate.enrol(all, req.other === true) : { ok: false, reason: "unavailable" }) });
        } catch (error) { out({ ev: "enrolled", ok: false, reason: "unavailable", message: error instanceof Error ? error.message : String(error) }); }
        break;
      }
      case "vad": if (s) s.boost = Math.max(1, Math.min(4, Number(req.boost) || 1)); break;
      case "stop":
        if (s) { s.stopping = true; if (s.vad) finish(s); }
        break;
      case "cancel":
        session = undefined;
        if (s && (s.processing || !s.vad)) { worker?.close(); worker = undefined; warm = undefined; }
        out({ ev: "cancelled" });
        break;
    }
  } catch (error) { if (s) fail(s, error); }
});
lines.on("close", shutdown);
touch();
