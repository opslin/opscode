#!/usr/bin/env node
// Long speech and unfinished sentences, end to end on this Mac (needs `npm run build`, the speech model and macOS `say`).
// Audio is fed in real time, because the waits are measured in audio time and the speech model needs real time to decode.
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, existsSync, symlinkSync } from "node:fs";
import { createInterface } from "node:readline";
import { homedir, tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const real = join(homedir(), "Library/Application Support/Opscode/runtime/voice");
const helper = join(root, "dist/runtime/voice/whisper-helper.js");
if (process.platform !== "darwin" || !existsSync(helper) || !existsSync(join(real, "whisper-large-v3-turbo-q5"))) { console.log("skip: needs macOS, a build and the speech model"); process.exit(0); }
const { unfinished } = await import(join(root, "dist/runtime/voice/endpoint.js"));
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? "ok  " : "FAIL"} ${what}`); if (!ok) failed++; };

// ---- the words rule ------------------------------------------------------------------------------------------------------------
for (const t of ["Please open the orders screen and", "I want to fix it because", "आप यह कर दो और", "Check the status,", "मुझे बताओ कि"]) check(unfinished(t), `unfinished: ${t}`);
for (const t of ["Yes, go ahead.", "Open the orders screen", "Run the tests and tell me what failed.", "Turn it on", "हाँ कर दो", "ठीक है।", "I like that"]) check(!unfinished(t), `finished: ${t}`);

// ---- the helper ---------------------------------------------------------------------------------------------------------------
const voiceDir = mkdtempSync(join(tmpdir(), "voice-long-"));
symlinkSync(join(real, "whisper-large-v3-turbo-q5"), join(voiceDir, "whisper-large-v3-turbo-q5"));
const work = mkdtempSync(join(tmpdir(), "voice-long-clips-"));
const VOICE = "Samantha";
const make = (name, text) => {
  execFileSync("say", ["-v", VOICE, "-o", join(work, `${name}.aiff`), text]);
  execFileSync("afconvert", ["-f", "WAVE", "-d", "LEI16@16000", "-c", "1", join(work, `${name}.aiff`), join(work, `${name}.wav`)]);
  const b = readFileSync(join(work, `${name}.wav`));
  const pcm = new Int16Array(b.buffer.slice(b.byteOffset + 44, b.byteOffset + b.length));
  // the voice pads each clip with silence: trim it, so the pauses in the test are the ones written in it
  let from = 0, to = pcm.length;
  while (from < to && Math.abs(pcm[from]) < 400) from++;
  while (to > from && Math.abs(pcm[to - 1]) < 400) to--;
  return pcm.slice(from, to);
};
const silence = (s) => new Int16Array(Math.round(s * 16000));
const cat = (...parts) => { const out = new Int16Array(parts.reduce((n, p) => n + p.length, 0)); let at = 0; for (const p of parts) { out.set(p, at); at += p.length; } return out; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const b64 = (a) => Buffer.from(a.buffer, a.byteOffset, a.byteLength).toString("base64");

async function run(label, pcm, tailSeconds = 4) {
  const p = spawn(process.execPath, [helper], { env: { ...process.env, OPSCODE_VOICE_DIR: voiceDir }, stdio: ["pipe", "pipe", "inherit"] });
  const events = [];
  let t0 = 0;
  createInterface({ input: p.stdout }).on("line", (l) => { try { events.push({ ...JSON.parse(l), at: t0 ? (Date.now() - t0) / 1000 : -1 }); } catch { /* not json */ } });
  const send = (o) => p.stdin.write(JSON.stringify(o) + "\n");
  send({ cmd: "converse", locale: "auto", words: ["Opscode"], end_ms: 1100, speech_ms: 240 });
  for (let i = 0; i < 450 && !events.some((e) => e.ev === "started"); i++) await sleep(200);
  const all = cat(silence(1), pcm, silence(tailSeconds));
  t0 = Date.now();
  for (let i = 0; i < all.length; i += 1600) { send({ cmd: "audio", pcm: b64(all.slice(i, i + 1600)) }); await sleep(100); }
  const fedAt = (Date.now() - t0) / 1000;
  // wait until nothing has happened for 10 s (or 60 s in all)
  for (let i = 0; i < 600; i++) { await sleep(100); const last = events.at(-1)?.at ?? 0; if ((Date.now() - t0) / 1000 - last > 10 && events.some((e) => e.ev === "utterance" || e.ev === "noise")) break; }
  send({ cmd: "cancel" });
  setTimeout(() => p.kill(), 300);
  const heard = events.filter((e) => e.ev === "utterance").map((e) => e.text);
  console.log(`  -- ${label}: ${heard.length} message(s); audio ${Math.round(all.length / 16000)} s, last chunk fed at ${fedAt.toFixed(1)} s`);
  for (const e of events) if (["speech", "utterance", "noise", "ignored", "error"].includes(e.ev)) console.log(`     ${e.at.toFixed(1).padStart(5)} s  ${e.ev}${e.text ? " " + JSON.stringify(e.text.slice(0, 90)) : ""}${e.message ? " " + e.message : ""}`);
  return { heard, events };
}

const A = "Please open the orders screen and";
const B = "check the status badge on every order.";
const split = await run("unfinished sentence, 1.8 s pause", cat(make("a", A), silence(1.8), make("b", B)));
check(split.heard.length === 1 && /order/i.test(split.heard[0]) && /badge/i.test(split.heard[0]), "an unfinished sentence waits and arrives as one message");

const two = await run("finished sentence, 1.8 s pause", cat(make("c", "Open the orders screen."), silence(1.8), make("d", "Check the status badge on every order.")));
check(two.heard.length === 2, "a finished sentence still ends the turn quickly (two messages)");

const LONG = [
  "First I want the vendor app to show every order with its current status.",
  "Then the status badge should change colour when the order is ready for pickup.",
  "After that add a search box at the top so the vendor can find an order by the customer name.",
  "Also the settings page needs a dark mode switch that remembers what I picked.",
  "Finally run all the tests and tell me exactly which ones failed and why.",
  "Please be careful with the database migration and do not touch the production data.",
].map((t, i) => make(`l${i}`, t));
const lng = await run("about 45 s of speech", cat(...LONG.flatMap((c, i) => (i ? [silence(0.7), c] : [c]))), 5);
const text = lng.heard.join(" ");
check(lng.heard.length === 1, "45 s of speech arrives as one message");
check(/vendor app/i.test(text) && /search box|customer/i.test(text) && /migration|production/i.test(text), "the start, the middle and the end are all in it (no cut at 26 s)");
console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
process.exit(failed ? 1 : 0);
