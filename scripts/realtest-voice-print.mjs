#!/usr/bin/env node
// "Only my voice" end to end on this Mac (needs `npm run build`, the speech model, the voiceprint models and macOS `say`).
// One built-in voice plays "me" and is recorded as the voiceprint; then that voice and others are played to voice mode.
//   OPSCODE_SPEAKER_DIR=<folder with speaker.onnx and denoiser.onnx> overrides where the models are looked for.
// The Mac's synthetic voices sound more alike than real people do, so only clearly different voices are asserted; every score is printed.
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, existsSync, symlinkSync } from "node:fs";
import { createInterface } from "node:readline";
import { homedir, tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const real = join(homedir(), "Library/Application Support/Opscode/runtime/voice");
const speakerDir = process.env.OPSCODE_SPEAKER_DIR || join(real, "speaker");
const helper = join(root, "dist/runtime/voice/whisper-helper.js");
if (process.platform !== "darwin" || !existsSync(helper) || !existsSync(join(speakerDir, "speaker.onnx")) || !existsSync(join(speakerDir, "denoiser.onnx"))) {
  console.log("skip: needs macOS, a build and the voiceprint models (set OPSCODE_SPEAKER_DIR)");
  process.exit(0);
}
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? "ok  " : "FAIL"} ${what}`); if (!ok) failed++; };

// a voice folder with the real speech model and the voiceprint models
const voiceDir = mkdtempSync(join(tmpdir(), "voice-print-"));
symlinkSync(join(real, "whisper-large-v3-turbo-q5"), join(voiceDir, "whisper-large-v3-turbo-q5"));
mkdirSync(join(voiceDir, "speaker"));
for (const f of ["speaker.onnx", "denoiser.onnx"]) symlinkSync(join(speakerDir, f), join(voiceDir, "speaker", f));

const work = mkdtempSync(join(tmpdir(), "voice-print-clips-"));
const make = (voice, name, text) => {
  execFileSync("say", ["-v", voice, "-o", join(work, `${name}.aiff`), text]);
  execFileSync("afconvert", ["-f", "WAVE", "-d", "LEI16@16000", "-c", "1", join(work, `${name}.aiff`), join(work, `${name}.wav`)]);
  const b = readFileSync(join(work, `${name}.wav`));
  return new Int16Array(b.buffer.slice(b.byteOffset + 44, b.byteOffset + b.length));
};
const ENROL = "Please add a dark mode switch to the settings page. Run the tests and tell me which ones failed. The vendor app should show every order with its status.";
const SAY = ["Stop the second worker and tell me what the first one changed.", "Yes, go ahead.", "Open the orders screen and check the status badge."];

function start() {
  const p = spawn(process.execPath, [helper], { env: { ...process.env, OPSCODE_VOICE_DIR: voiceDir }, stdio: ["pipe", "pipe", "inherit"] });
  const events = [];
  let waiter = null;
  createInterface({ input: p.stdout }).on("line", (l) => {
    let e; try { e = JSON.parse(l); } catch { return; }
    events.push(e);
    if (waiter && waiter.test(e)) { const w = waiter; waiter = null; w.resolve(e); }
  });
  return {
    p, events,
    send: (o) => p.stdin.write(JSON.stringify(o) + "\n"),
    mark: () => events.length,
    next: (test, ms = 60000, from = 0) => new Promise((resolve) => {
      const seen = events.slice(from).find(test);
      if (seen) return resolve(seen);
      waiter = { test, resolve };
      setTimeout(() => { if (waiter) { waiter = null; resolve({ ev: "timeout" }); } }, ms);
    }),
  };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const b64 = (a) => Buffer.from(a.buffer, a.byteOffset, a.byteLength).toString("base64");
const addNoise = (pcm, level) => (level ? Int16Array.from(pcm, (v) => Math.max(-32768, Math.min(32767, v + (Math.random() * 2 - 1) * level * 32767))) : pcm);

// ---- enrol "me" ------------------------------------------------------------------------------------------------------------
const ME = "Rishi";
const h = start();
for (let i = 0; i < 6400 * 4; i += 1600) h.send({ cmd: "enrol_audio", pcm: b64(new Int16Array(1600)) });
const mine = make(ME, "enrol", ENROL);
for (let i = 0; i < mine.length; i += 1600) h.send({ cmd: "enrol_audio", pcm: b64(mine.slice(i, i + 1600)) });
h.send({ cmd: "enrol_finish" });
const enrolled = await h.next((e) => e.ev === "enrolled", 60000, 0);
check(enrolled.ok === true, `voiceprint made from ${enrolled.seconds}s of speech (self-match mean ${enrolled.mean}, lowest ${enrolled.min})`);
const quiet = (() => { const g = start(); return g; })();
quiet.send({ cmd: "enrol_audio", pcm: b64(new Int16Array(16000 * 8)) });
quiet.send({ cmd: "enrol_finish" });
const silent = await quiet.next((e) => e.ev === "enrolled", 60000, 0);
check(silent.ok === false && silent.reason === "too_quiet", `a silent recording is refused (${silent.reason})`);
quiet.p.kill();
if (!enrolled.ok) process.exit(1);
const TAUGHT = ["Samantha", "Daniel"];
const others = [];
for (const v of TAUGHT) {
  const t = start();
  const rec = make(v, `teach-${v}`, ENROL);
  for (let i = 0; i < rec.length; i += 1600) t.send({ cmd: "enrol_audio", pcm: b64(rec.slice(i, i + 1600)) });
  t.send({ cmd: "enrol_finish", other: true });
  const r = await t.next((e) => e.ev === "enrolled", 60000, 0);
  check(r.ok === true, `taught to ignore ${v}`);
  if (r.ok) others.push(r.embedding);
  t.p.kill();
}
const mean = enrolled.mean;
const threshold = Math.max(0.25, Math.min(0.45, mean - 0.25)); // "normal", same rule as thresholdFor()

// ---- voice mode with the voiceprint --------------------------------------------------------------------------------------
async function listen(voices, noise, useOthers) {
  const g = start();
  g.send({ cmd: "converse", locale: "auto", words: ["Opscode"], end_ms: 1100, speech_ms: 240, print: { embedding: enrolled.embedding, threshold, others: useOthers ? others : [] } });
  await g.next((e) => e.ev === "started");
  const feed = async (pcm) => { for (let i = 0; i < pcm.length; i += 1600) { g.send({ cmd: "audio", pcm: b64(addNoise(pcm.slice(i, i + 1600), noise)) }); await sleep(20); } };
  await feed(new Int16Array(16000));
  const out = [];
  for (const [voice, text] of voices) {
    const clip = make(voice, `${voice}-${out.length}`, text);
    const from = g.mark();
    await feed(clip);
    await feed(new Int16Array(32000));
    const e = await g.next((x) => x.ev === "utterance" || x.ev === "ignored" || x.ev === "noise", 40000, from);
    out.push({ voice, text, e });
  }
  g.send({ cmd: "cancel" });
  setTimeout(() => g.p.kill(), 300);
  return out;
}
const everyone = ["Lekha", "Samantha", "Daniel", "Karen", "Tara", "Aman", "Moira"];
for (const [label, noise, useOthers] of [["no teaching", 0, false], ["taught Samantha + Daniel", 0, true], ["taught, with noise", 0.02, true]]) {
  const results = await listen([...SAY.map((t) => [ME, t]), ...everyone.map((v, i) => [v, SAY[i % 3]])], noise, useOthers);
  console.log(`  -- ${label}`);
  for (const { voice, e } of results) console.log(`     ${voice.padEnd(9)} ${e.ev === "ignored" ? `ignored (score ${e.score}${e.rival !== undefined ? `, closest taught voice ${e.rival}` : ""})` : `heard: ${JSON.stringify(e.text ?? "")}`}`);
  const mineAll = results.filter((r) => r.voice === ME);
  check(mineAll.every((r) => r.e.ev === "utterance"), `${label}: my own voice is heard, all ${mineAll.length} sentences`);
  if (useOthers) for (const v of TAUGHT) check(results.find((r) => r.voice === v).e.ev === "ignored", `${label}: ${v} (taught) is ignored`);
  const stray = everyone.filter((v) => results.find((r) => r.voice === v).e.ev !== "ignored");
  console.log(`     still got through: ${stray.length ? stray.join(", ") : "none"}`);
}
console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
process.exit(failed ? 1 : 0);
