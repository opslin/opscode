#!/usr/bin/env node
// Checks voice mode's languages end to end on this Mac (needs `npm run build`, the installed speech model and macOS `say`).
//   - speech clips (English, Hindi, Hinglish, short "हाँ") go through the real speech helper exactly like voice mode, clean and noisy
//   - the Hindi yes/no phrases, the reply-language rule and the duplicate-worker check run on the built runtime code
// usage: node scripts/realtest-voice-languages.mjs
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, existsSync, copyFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { homedir, tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
let failed = 0;
const check = (ok, what, got) => { console.log(`${ok ? "ok  " : "FAIL"} ${what}${ok ? "" : `  ->  ${JSON.stringify(got)}`}`); if (!ok) failed++; };

// ---- text rules (no audio) -------------------------------------------------------------------------------------------------
const lang = require(join(root, "dist/runtime/voiceagent/language.js"));
const same = require(join(root, "dist/runtime/voiceagent/similar.js"));
for (const [t, want] of [["हाँ", "yes"], ["हाँ हाँ हाँ", "yes"], ["hahaha", "yes"], ["ha ha ha", "yes"], ["haan kar do", "yes"], ["ठीक है, कर दो", "yes"], ["जी हाँ", "yes"], ["approve कर दो", "yes"], ["नहीं", "no"], ["मत करो", "no"], ["रुको", "no"], ["nahi", "no"], ["पहले बताओ क्या करोगे", null], ["हाँ लेकिन पहले test चलाओ", null], ["settings page में button add कर दो", null]]) {
  check(lang.hindiAnswer(t) === want, `answer "${t}" = ${want}`, lang.hindiAnswer(t));
}
for (const [t, want] of [["approve कर दो, मुझे पूछो मत", "on"], ["खुद approve कर लो", "on"], ["पहले मुझसे पूछो", "off"], ["क्या हाल है", null]]) check(lang.hindiTrust(t) === want, `trust "${t}" = ${want}`, lang.hindiTrust(t));
for (const [t, want] of [["Run the tests and tell me which ones failed", "en"], ["तुम्हें समझ में आ रही है", "hi"], ["Settings page में dark mode का button add कर दो", "mix"]]) check(lang.spokenKind(t) === want, `language of "${t}" = ${want}`, lang.spokenKind(t));
check(/English/.test(lang.replyGuide("en")) && /Devanagari/.test(lang.replyGuide("hi")) && /mix/.test(lang.replyGuide("mix")), "reply guide follows what was spoken");
check(/Hindi/.test(lang.replyGuide("en", "hi")), "a pinned reply language wins");
check(same.sameWork('Category-controlled exchange toggle', 'Category exchange toggle'), "same job said two ways is one worker");
check(!same.sameWork("Vendor home screen review", "Category exchange toggle"), "different jobs are different workers");

// ---- speech ----------------------------------------------------------------------------------------------------------------
const helper = join(root, "dist/runtime/voice/whisper-helper.js");
const model = join(homedir(), "Library/Application Support/Opscode/runtime/voice/whisper-large-v3-turbo-q5/ggml-large-v3-turbo-q5_0.bin");
if (process.platform !== "darwin" || !existsSync(helper) || !existsSync(model)) { console.log("skip speech clips: needs macOS, a build and the installed speech model"); process.exit(failed ? 1 : 0); }

// The speech helper runs the worker copied into the build cache; use the current source.
const cached = join(root, "out/cache/voice-runtime", `${process.platform}-${process.arch}`, "worker.py");
if (existsSync(cached)) copyFileSync(join(root, "native/local-voice/worker.py"), cached);

const dir = mkdtempSync(join(tmpdir(), "voice-lang-"));
const make = (voice, name, text) => {
  execFileSync("say", ["-v", voice, "-o", join(dir, `${name}.aiff`), text]);
  execFileSync("afconvert", ["-f", "WAVE", "-d", "LEI16@16000", "-c", "1", join(dir, `${name}.aiff`), join(dir, `${name}.wav`)]);
  return join(dir, `${name}.wav`);
};
const CLIPS = [
  ["Lekha", "haan", "हाँ", /हाँ|हां|हा\b/],
  ["Lekha", "haan3", "हाँ हाँ हाँ", /हाँ|हां|हा हा|ha ?ha/i],
  ["Lekha", "kardo", "हाँ, कर दो", /कर दो/],
  ["Lekha", "samajh", "तुम्हें समझ में आ रही है?", /समझ/],
  ["Lekha", "hinglish", "settings page में dark mode का button add कर दो", /(?=.*[Ss]ettings)(?=.*dark mode)(?=.*कर दो)/],
  ["Lekha", "long", "मुझे vendor app में एक नया screen चाहिए, जहाँ vendor अपने सारे orders देख सके, और हर order का status भी दिखे।", /vendor app.*order.*status/],
  ["Rishi", "en1", "Run the tests and tell me which ones failed.", /run the tests.*which ones fail/i],
  ["Rishi", "en2", "Yes, go ahead.", /yes,? go ahead/i],
  ["Samantha", "en3", "Stop the second worker and tell me what the first one changed.", /stop the second worker.*first one changed/i],
  ["Rishi", "en4", "Okay so I want you to open the vendor app, check the orders screen, and if the status badge is wrong, fix it and run the tests before you tell me.", /open the vendor app.*orders screen.*run the tests/i],
].map(([voice, name, text, want]) => ({ name, want, wav: make(voice, name, text), hindi: voice === "Lekha" }));

async function session(locale, noise, clips) {
  const p = spawn(process.execPath, [helper], { env: { ...process.env, OPSCODE_VOICE_DIR: join(homedir(), "Library/Application Support/Opscode/runtime/voice") }, stdio: ["pipe", "pipe", "inherit"] });
  const send = (o) => p.stdin.write(JSON.stringify(o) + "\n");
  let waiter = null;
  let started;
  const ready = new Promise((r) => { started = r; });
  createInterface({ input: p.stdout }).on("line", (l) => {
    let e; try { e = JSON.parse(l); } catch { return; }
    if (e.ev === "started") started();
    if (waiter && (e.ev === "utterance" || e.ev === "noise" || e.ev === "error")) { const w = waiter; waiter = null; w(e); }
  });
  const words = ["Opscode", "Claude", "Codex", "dealker X shotlin", "Bakaloo X Shotlin", "grocery-dashboard", "backend", "dashboard"];
  send({ cmd: "converse", locale, words, end_ms: 1100, speech_ms: 240 });
  await ready;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const feed = async (pcm) => {
    for (let i = 0; i < pcm.length; i += 1600) {
      const c = pcm.slice(i, i + 1600);
      if (noise) for (let j = 0; j < c.length; j++) c[j] = Math.max(-32768, Math.min(32767, c[j] + (Math.random() * 2 - 1) * noise * 32767));
      send({ cmd: "audio", pcm: Buffer.from(c.buffer).toString("base64") });
      await sleep(20);
    }
  };
  const pcmOf = (path) => { const b = readFileSync(path); return new Int16Array(b.buffer.slice(b.byteOffset + 44, b.byteOffset + b.length)); };
  await feed(new Int16Array(16000));
  const out = [];
  for (const c of clips) {
    const got = new Promise((r) => { waiter = r; });
    const t = Date.now();
    await feed(pcmOf(c.wav));
    await feed(new Int16Array(32000));
    const e = await Promise.race([got, sleep(40000).then(() => ({ ev: "timeout" }))]);
    out.push({ c, e, ms: Date.now() - t });
  }
  send({ cmd: "cancel" });
  setTimeout(() => p.kill(), 300);
  return out;
}

for (const [locale, noise, set] of [["auto", 0, CLIPS], ["auto", 0.01, CLIPS], ["hi", 0, CLIPS.filter((c) => c.hindi)]]) {
  for (const { c, e } of await session(locale, noise, set)) {
    const text = e.text ?? "";
    check(c.want.test(text), `${locale}${noise ? " +noise" : ""} ${c.name} -> ${JSON.stringify(text)}`, e);
  }
}
console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
process.exit(failed ? 1 : 0);
