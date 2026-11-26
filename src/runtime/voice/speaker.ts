// "Only my voice": a voiceprint (speaker embedding) recorded once, and the rules for deciding whether a sentence is the
// same person. Everything stays on this computer. The models are small ONNX files from the sherpa-onnx releases:
//   speaker.onnx   WeSpeaker ResNet34 (VoxCeleb), 26.5 MB: turns a few seconds of speech into a voiceprint
//   denoiser.onnx  GTCRN, 0.5 MB: removes steady background noise, used only to decide who is speaking (Whisper hears the original)

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ModelFile } from "./download";

const RELEASES = "https://github.com/k2-fsa/sherpa-onnx/releases/download";
export const SPEAKER_FILES: ModelFile[] = [
  { name: "speaker.onnx", url: `${RELEASES}/speaker-recongition-models/wespeaker_en_voxceleb_resnet34.onnx`, bytes: 26_534_365, sha256: "5ef208a9da1453335308a6b6f4e6dfbd7e183a38b604de0a57664f45d257fe94" },
  { name: "denoiser.onnx", url: `${RELEASES}/speech-enhancement-models/gtcrn_simple.onnx`, bytes: 535_638, sha256: "e77603ac0c23dac3227dd2d7135b3a585cbee2679048aecfa886657d3ae1b534" },
];
export const SPEAKER_BYTES = SPEAKER_FILES.reduce((n, f) => n + f.bytes, 0);

export const speakerDir = (voiceDir: string): string => join(voiceDir, "speaker");
export const speakerInstalled = (voiceDir: string): boolean =>
  SPEAKER_FILES.every((f) => statSync(join(speakerDir(voiceDir), f.name), { throwIfNoEntry: false })?.size === f.bytes);

export type Strictness = "loose" | "normal" | "strict";
/** How close (cosine) a sentence must be to the voiceprint. Real voices of one person score about 0.6-0.9, strangers mostly below 0.4. */
const FLOOR: Record<Strictness, number> = { loose: 0.35, normal: 0.45, strict: 0.55 };
/** Short clips carry little voice: they may score lower and still be the person. */
export const SHORT_SECONDS = 1.2;
export const SHORT_SLACK = 0.15;

export interface Voiceprint {
  version: 1;
  /** Unit-length embedding, base64 of Float32Array. */
  embedding: string;
  dim: number;
  created: string;
  /** Seconds of speech the print was made from, and how alike its own parts were (mean / lowest score against the print). */
  seconds: number;
  mean: number;
  min: number;
  /** Voiceprints of other voices the person taught it to ignore (the TV, someone nearby), unit length, base64. */
  others?: string[];
}
/** A sentence must be closer to the person than to the closest taught voice by at least this much. */
export const OTHER_MARGIN = 0.05;
export const MAX_OTHERS = 4;

/** The threshold for this person: the strictness setting, lowered when their own recording was inconsistent so they are never locked out. */
export function thresholdFor(p: Pick<Voiceprint, "mean">, strictness: Strictness): number {
  const base = FLOOR[strictness] ?? FLOOR.normal;
  return Math.max(0.25, Math.min(base, p.mean - 0.25));
}

export function unit(v: Float32Array): Float32Array {
  let n = 0;
  for (const x of v) n += x * x;
  n = Math.sqrt(n) || 1;
  return Float32Array.from(v, (x) => x / n);
}
export function cosine(a: Float32Array, b: Float32Array): number {
  let d = 0, x = 0, y = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) { d += a[i]! * b[i]!; x += a[i]! * a[i]!; y += b[i]! * b[i]!; }
  return d / (Math.sqrt(x * y) || 1);
}
export const toBase64 = (v: Float32Array): string => Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString("base64");
export function fromBase64(s: string): Float32Array {
  const b = Buffer.from(s, "base64");
  return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length));
}

const file = (voiceDir: string): string => join(voiceDir, "voiceprint.json");
export function loadVoiceprint(voiceDir: string): Voiceprint | null {
  try {
    const p = JSON.parse(readFileSync(file(voiceDir), "utf8")) as Voiceprint;
    return p && p.version === 1 && typeof p.embedding === "string" && p.dim > 0 ? p : null;
  } catch { return null; }
}
export function saveVoiceprint(voiceDir: string, p: Voiceprint): void {
  mkdirSync(dirname(file(voiceDir)), { recursive: true, mode: 0o700 });
  const tmp = `${file(voiceDir)}.tmp`;
  writeFileSync(tmp, JSON.stringify(p), { mode: 0o600 });
  renameSync(tmp, file(voiceDir));
}
export function clearVoiceprint(voiceDir: string): boolean {
  const had = existsSync(file(voiceDir));
  rmSync(file(voiceDir), { force: true });
  return had;
}
