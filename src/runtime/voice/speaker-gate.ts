// Runs inside the speech helper: noise removal and the voice match. Loaded only when "only my voice" is on and the
// models are installed; if anything is missing the helper simply listens to everyone (it never locks the person out).

import { join } from "node:path";
import { OTHER_MARGIN, SHORT_SECONDS, SHORT_SLACK, cosine, speakerDir, speakerInstalled, toBase64, unit } from "./speaker";

interface Stream { acceptWaveform(w: { sampleRate: number; samples: Float32Array }): void; inputFinished?(): void }
interface Extractor { createStream(): Stream; compute(s: Stream, enableExternalBuffer?: boolean): Float32Array; dim: number }
interface Denoiser { run(w: { samples: Float32Array; sampleRate: number; enableExternalBuffer?: boolean }): { samples: Float32Array } }
interface Lib {
  SpeakerEmbeddingExtractor: new (c: unknown) => Extractor;
  OfflineSpeechDenoiser: new (c: unknown) => Denoiser;
}

const RATE = 16_000;
const WINDOW = 2.5 * RATE;
const HOP = 1.25 * RATE;

export interface Enrolment { ok: boolean; reason?: "too_quiet" | "too_little_speech" | "inconsistent" | "unavailable"; embedding?: string; dim?: number; seconds?: number; mean?: number; min?: number }
export interface Verdict { ok: boolean; score: number; needed: number; rival?: number }

export class SpeakerGate {
  private extractor?: Extractor;
  private denoiser?: Denoiser;
  private failed = false;

  constructor(private readonly voiceDir: string, private readonly lib: Lib) {}

  /** The models are on disk and load. False = no gating. */
  ready(): boolean {
    if (this.extractor && this.denoiser) return true;
    if (this.failed || !speakerInstalled(this.voiceDir)) return false;
    try {
      const dir = speakerDir(this.voiceDir);
      this.extractor = new this.lib.SpeakerEmbeddingExtractor({ model: join(dir, "speaker.onnx"), numThreads: 2, debug: false, provider: "cpu" });
      this.denoiser = new this.lib.OfflineSpeechDenoiser({ model: { gtcrn: { model: join(dir, "denoiser.onnx") }, numThreads: 2, provider: "cpu" } });
      return true;
    } catch { this.failed = true; return false; }
  }

  private clean(samples: Float32Array): Float32Array {
    try { return this.denoiser!.run({ samples, sampleRate: RATE, enableExternalBuffer: false }).samples; } catch { return samples; }
  }
  private embed(samples: Float32Array): Float32Array {
    const s = this.extractor!.createStream();
    s.acceptWaveform({ sampleRate: RATE, samples });
    s.inputFinished?.();
    return unit(this.extractor!.compute(s, false));
  }

  /** Is this speech the person? `voiced` is the seconds of speech in it (short clips are judged more kindly). */
  check(print: Float32Array, threshold: number, pcm: Int16Array, voiced: number, others: Float32Array[] = []): Verdict {
    const samples = Float32Array.from(pcm, (v) => v / 32768);
    const emb = this.embed(this.clean(samples));
    const score = cosine(print, emb);
    const needed = voiced < SHORT_SECONDS ? threshold - SHORT_SLACK : threshold;
    // Closer to a voice the person taught it to ignore than to their own: someone else.
    const rival = others.length ? Math.max(...others.map((o) => cosine(o, emb))) : undefined;
    const closer = rival !== undefined && score - rival < OTHER_MARGIN;
    return { ok: score >= needed && !closer, score, needed, ...(rival !== undefined ? { rival } : {}) };
  }

  /** A voiceprint from a recording. `other`: a voice to ignore (no need for it to be one steady voice). */
  enrol(pcm: Int16Array, other = false): Enrolment {
    const samples = this.clean(Float32Array.from(pcm, (v) => v / 32768));
    const windows: { rms: number; emb: Float32Array }[] = [];
    for (let i = 0; i + WINDOW <= samples.length; i += HOP) {
      const part = samples.subarray(i, i + WINDOW);
      let e = 0;
      for (const v of part) e += v * v;
      windows.push({ rms: Math.sqrt(e / part.length), emb: this.embed(part) });
    }
    const loudest = Math.max(0, ...windows.map((w) => w.rms));
    if (loudest < 0.01) return { ok: false, reason: "too_quiet" };
    const kept = windows.filter((w) => w.rms >= Math.max(0.01, loudest * 0.35));
    if (kept.length < 4) return { ok: false, reason: "too_little_speech" };
    const sum = new Float32Array(kept[0]!.emb.length);
    for (const w of kept) for (let i = 0; i < sum.length; i++) sum[i]! += w.emb[i]!;
    const centroid = unit(sum);
    const scores = kept.map((w) => cosine(centroid, w.emb));
    const mean = scores.reduce((a, b) => a + b, 0) / scores.length;
    const min = Math.min(...scores);
    if (mean < 0.5 && !other) return { ok: false, reason: "inconsistent" };
    return { ok: true, embedding: toBase64(centroid), dim: centroid.length, seconds: Math.round((kept.length * 1.25 + 1.25) * 10) / 10, mean: Math.round(mean * 1000) / 1000, min: Math.round(min * 1000) / 1000 };
  }
}
