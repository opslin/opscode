// Voice mode step 4: the talk is saved in a chat. Runs the real VoiceAgentService + ChatStore against fakes for the microphone, voice and
// engines (no app, no build: the sources are bundled into a temp folder). Checks:
//   - spoken lines (Hindi and English) and the agent's replies are written into the saved chat as they happen, with the live partial
//     becoming the final line, a joined second piece and a dropped (ignored) partial
//   - a worker leaves a marker; the saved chat is listed, survives a restart sweep and a reload; nothing is deleted at the end
//   - no engine reads those lines: submit's history, history_search and Auto routing skip them
//   - voice mode started again in the saved chat continues it (recap for the agent)
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { reporter, sleep } from "./lib/harness.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const t = reporter();
const out = mkdtempSync(join(tmpdir(), "voice-record-"));
await build({ entryPoints: { agent: join(root, "src/runtime/voiceagent/index.ts"), chats: join(root, "src/runtime/chats.ts"), history: join(root, "src/runtime/history.ts") }, bundle: true, platform: "node", format: "esm", outdir: out, logLevel: "silent", external: ["sherpa-onnx-node", "node-pty", "ws"], outExtension: { ".js": ".mjs" } });
const { VoiceAgentService } = await import(join(out, "agent.mjs"));
const { ChatStore } = await import(join(out, "chats.mjs"));
const { historyItems } = await import(join(out, "history.mjs"));

const state = join(out, "state");
let chats = new ChatStore(state);
const sent = [];
const submitted = [];
let emitHelper = () => {};
const ws = { id: "w1", name: "Shop", path: "/tmp/shop" };
const settings = { voice_locale: "auto", voice_end_ms: 1100, voice_only_me: false, voice_strictness: "normal", tts_locale: "auto", tts_voice: "auto", voice_tts_voice: "", default_mode: "auto" };
const turns = {
  ledger: () => undefined, runningChats: () => [], setTrusted: () => {}, deleteChat: (id) => chats.remove(id), interrupt: () => {},
  submit: (_ws, chat, text) => { submitted.push({ chat, text }); return { turn_id: `t${submitted.length}` }; },
  whenDone: async () => ({ status: "complete" }),
};
const tts = { status: () => ({ installed: true }), warm: () => {}, release: () => {}, stop: () => {}, finish: () => {}, busy: () => false, snapshot: () => undefined, feed: () => {}, speakLive: () => ({ session: "tts1" }) };
const voice = { status: async () => ({ helper: true, available: true, mic: "ok", installed: true }), converse: (_o, cb) => { emitHelper = cb; return { session: "vs1" }; }, stop: () => {}, vad: () => {}, audio: () => true };
const deps = () => ({ broadcast: (m) => sent.push(m), log: () => {}, voice, tts, turns, chats, workspace: (id) => (id === ws.id ? ws : undefined), rootOf: () => "/tmp", workspaces: () => [ws], settings: () => settings, mcpUrl: () => "http://x", defaultEngine: () => ({ engine: "claude-code" }), engineProblem: () => undefined });
let svc = new VoiceAgentService(deps());
const lines = () => sent.filter((m) => m.method === "chat.voice").map((m) => m.params);
const record = (id) => chats.transcript(id);
const ev = (e) => emitHelper(e);

// ---- a new voice chat --------------------------------------------------------------------------------------------------------
const r = await svc.start({ workspace_id: ws.id, brain: { engine: "claude-code" } });
const rec = r.chat_id;
t.check("voice mode with no chat makes a saved chat, listed, marked and titled", !!rec && chats.list().some((c) => c.id === rec && c.voice_record?.sessions === 1 && c.title === "Voice chat"));
ev({ ev: "started", locale: "hi", engine: "x" });
ev({ ev: "partial", text: "मुझे dark mode" });
ev({ ev: "partial", text: "मुझे dark mode का button चाहिए" });
let l = lines().filter((p) => p.message);
t.check("the partial shows live in the chat (one line, updated in place)", l.length === 2 && l[0].message.turn_id === l[1].message.turn_id && l[1].message.voice.live === true && l[1].message.voice.lang === "mix");
ev({ ev: "utterance", text: "मुझे dark mode का button चाहिए।" });
await sleep(60);
let tr = record(rec).filter((m) => m.voice);
t.check("the final words replace the live line, in Devanagari, (Hinglish: mix) with no live flag", tr.length === 1 && tr[0].role === "user" && tr[0].text === "मुझे dark mode का button चाहिए।" && !tr[0].voice.live && tr[0].status === "complete" && tr[0].voice.lang === "mix");
t.check("the first words name the chat", chats.get(rec).title.startsWith("मुझे dark mode"));
// the agent speaks (what goes to the voice goes to the chat)
svc.s.ttsOpen = true; svc.s.ttsId = "tts1";
svc.sayNow(svc.s, ["ठीक है, मैं देखता हूँ।"]);
svc.sayNow(svc.s, ["Starting a worker now."]);
tr = record(rec).filter((m) => m.voice);
t.check("the agent's words are one live line while it speaks, in the language said", tr.length === 2 && tr[1].role === "assistant" && tr[1].voice.live === true && tr[1].text === "ठीक है, मैं देखता हूँ। Starting a worker now.");
svc.closeVoice(svc.s);
tr = record(rec).filter((m) => m.voice);
t.check("it is final when the reply ends", !tr[1].voice.live && tr[1].status === "complete");
// a joined second piece
await sleep(10);
svc.s.brainTurn = "t-x"; svc.s.lastHeard = "open settings"; svc.s.lastHeardAt = Date.now();
svc.s.lastUser = null;
ev({ ev: "utterance", text: "Open the settings page" });
await sleep(30);
const before = record(rec).filter((m) => m.voice).length;
svc.s.brainTurn = "t-y"; svc.s.lastHeard = "Open the settings page"; svc.s.lastHeardAt = Date.now(); svc.s.saidNow = "";
ev({ ev: "utterance", text: "and turn on the dark mode" });
await sleep(30);
tr = record(rec).filter((m) => m.voice && m.role === "user");
t.check("a second piece said before any answer joins the first (one line)", record(rec).filter((m) => m.voice).length === before && /Open the settings page/.test(tr.at(-1).text) && /dark mode/.test(tr.at(-1).text), tr.at(-1)?.text);
svc.s.brainTurn = null;
// a dropped partial
const n0 = record(rec).length;
ev({ ev: "partial", text: "some TV talk here" });
const shown = record(rec).length === n0 + 1;
ev({ ev: "ignored", why: "other_voice" });
t.check("an ignored voice leaves no line behind", shown && record(rec).length === n0 && lines().some((p) => p.removed));
// a worker
const w = svc.addWorker(svc.s, "worker-chat", "Dark mode switch", ws);
svc.noteWorker(svc.s, w);
const marker = record(rec).at(-1);
t.check("a worker leaves a marker with its id and chat (the mount point for its box)", marker.worker?.id === "w1" && marker.worker.chat_id === "worker-chat" && marker.text === "");

// ---- nothing is read by an engine ------------------------------------------------------------------------------------------
const items = historyItems(record(rec));
t.check("history_search skips voice lines and markers", items.length === 0, JSON.stringify(items.map((i) => i.text)));

// ---- end: the saved chat stays -------------------------------------------------------------------------------------------------
const brain = svc.s.brainChat;
svc.end(svc.s, "stopped");
await sleep(450);
const ended = sent.filter((m) => m.params?.ev === "ended").at(-1);
t.check("when voice ends the saved chat stays and is the chat shown", ended?.params.chat_id === rec && chats.get(rec) && chats.list().some((c) => c.id === rec));
t.check("…while the agent's own hidden chat is removed", !chats.get(brain));
chats.flush();
// restart: the new service sweeps hidden chats; the record stays and reloads from disk
chats = new ChatStore(state);
svc = new VoiceAgentService(deps());
t.check("a restart keeps the saved chat and its lines", chats.list().some((c) => c.id === rec) && chats.transcript(rec).filter((m) => m.voice).length >= 3);

// ---- continuing in the saved chat ---------------------------------------------------------------------------------------
submitted.length = 0;
const r2 = await svc.start({ workspace_id: ws.id, chat_id: rec, brain: { engine: "claude-code" } });
t.check("voice mode started in the saved chat continues it (same chat, second session)", r2.chat_id === rec && chats.get(rec).voice_record.sessions === 2);
ev({ ev: "started", locale: "hi", engine: "x" });
ev({ ev: "utterance", text: "आगे बढ़ो" });
await sleep(100);
t.check("the first turn of the agent starts with a recap of the earlier talk", submitted.length > 0 && /<recap>/.test(submitted[0].text) && /dark mode/.test(submitted[0].text), submitted[0]?.text.slice(0, 200));
t.check("…and the agent's brain chat is not the saved chat", submitted[0].chat !== rec);
// a chat that already has work stays a worker; the talk gets its own chat
svc.end(svc.s, "stopped");
await sleep(450);
const work = chats.create(ws.id, "auto");
chats.transcript(work.id).push({ role: "user", text: "fix the login", turn_id: "a", status: "complete" }, { role: "assistant", text: "done", turn_id: "a", status: "complete" });
turns.ledger = (id) => (id === work.id ? { turns: [{ status: "complete", ended_at: new Date().toISOString() }], updated_at: new Date().toISOString(), last_reply: "done" } : undefined);
const r3 = await svc.start({ workspace_id: ws.id, chat_id: work.id, brain: { engine: "claude-code" } });
t.check("a chat that already has work is not used for the talk (it gets a chat of its own, the old one is w1)", r3.chat_id !== work.id && svc.s.workers[0]?.chatId === work.id);
svc.end(svc.s, "stopped");
await sleep(450);

// ---- engines never see the lines (the real TurnManager history filter) -------------------------------------------------------------
const src = (await import("node:fs")).readFileSync(join(root, "src/runtime/turns.ts"), "utf8");
t.check("submit gives an engine only lines that are not voice lines", /const history = transcript\.filter\(\(m\) => !m\.voice && !m\.worker\)/.test(src));
t.check("a saved voice chat keeps far more than 200 lines", chats.historyMax(rec) === 4000 && chats.historyMax(work.id) === 200);

rmSync(out, { recursive: true, force: true });
process.exit(t.finish());
