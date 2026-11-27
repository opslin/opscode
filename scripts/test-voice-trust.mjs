// Voice mode: self-approval that really turns on, and typing during a talk. No app, no build: the sources are bundled into a
// temp folder; fake turns, fake voice, never a model. Checks:
//   - the phrases said in the real talk of 27 November (and their friends) turn self-approval on; questions, quotes,
//     refusals and pasted text do not; "off" always wins
//   - work_trust turns it on only after the person asked, refuses otherwise, and can always turn it off
//   - a waiting approval is approved at once (Auto), high-risk and Supervised ones keep waiting
//   - it survives a restart (a new permission store and a new talk), and <workers> says so
//   - a long request is written down once and the agent is told it is done
//   - typed words go through voiceagent.say like speech
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { reporter, sleep, waitFor } from "./lib/harness.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const t = reporter();
const out = realpathSync(mkdtempSync(join(tmpdir(), "voice-trust-")));
await build({
  entryPoints: { agent: join(root, "src/runtime/voiceagent/index.ts"), trust: join(root, "src/runtime/voiceagent/trust.ts"), chats: join(root, "src/runtime/chats.ts"), permissions: join(root, "src/runtime/permissions.ts") },
  bundle: true, platform: "node", format: "esm", outdir: join(out, "bundle"), logLevel: "silent", external: ["sherpa-onnx-node", "node-pty", "ws", "electron"], outExtension: { ".js": ".mjs" },
});
const load = (n) => import(join(out, "bundle", `${n}.mjs`));
const { VoiceAgentService, spokenTrust } = await load("agent");
const { askedForTrust } = await load("trust");
const { ChatStore } = await load("chats");
const { PermissionStore } = await load("permissions");
const wrong = (list, f, want) => list.filter((x) => f(x) !== want).map((x) => `${x} → ${f(x)}`).join(" | ");

// ---- 1. the words ---------------------------------------------------------------------------------------------------------------
// The first four are the person's own lines from the talk where it never turned on, exactly as recognised.
const REAL = [
  "Next time, कोई approval आये, ओ तुम देख लेना, मुझे मत पूझना, सही से तुम approve कर देना, और मुझे मत पूझना, आर इसको अभी approve कर दो, और start करो अभी",
  "तुम ही approve करना, बस next time से कोई approve आला है तुम कर दो, ठीक है, मुझे मत पूछना।",
  "Ok, Silp approval on",
  "अंकर दो। और next time से पूचो मत से पर पूबल on।",
];
t.check("the five real lines turn self-approval on", REAL.every((x) => spokenTrust(x) === "on"), wrong(REAL, spokenTrust, "on"));
// The first thing said in that talk: any approval that comes, approve it.
REAL.unshift("मैंने जो worker को भी run किया है न, उस worker को सही से एक बर देख लेना, और कोई भी approval आये न, उसको approve भी कर देना, और एक बात मुझे बोलना है, सही से approve करना कुछ भी mistake होना नहीं चाहिए अर्जो मेने उसके अंदर बोला है, वो follow होना चाहिए, बस।");
const ON = [
  "कोई भी approval आये न, उसको approve भी कर देना", "कोई भी approval आए तो approve कर दो", "हर approval जो आए उसे approve कर देना", "koi bhi approval aaye to approve kar dena",
  "Self approval on", "self-approval on", "self approval on karo", "Self approval chalu karo", "turn on self approval", "enable self-approval", "turn self approval on",
  "selp approval on", "sell approval on", "self proval on", "सेल्फ अप्रूवल ऑन करो", "self approval ko on karo", "Can you turn on self approval?",
  "तुम approve कर दो", "तुम ही approve कर देना", "तुम approve करना", "अब से तुम खुद approve करो", "approval आये तो मुझे मत पूछना", "मुझे पूछो मत", "कोई approval आये तो पूझना मत", "next time पूचो मत",
  "next time se koi approval aaye to tum kar do", "next time se approval khud kar do", "khud approve karo", "mujhse mat poocho", "mujhse mat poochna, approval tum dekh lo",
  "पूछो मत, approve कर दो", "allow it yourself", "you decide", "don't ask me", "don't ask me again", "no need to ask me again", "approve everything",
];
t.check("every way of asking turns it on", ON.every((x) => spokenTrust(x) === "on"), wrong(ON, spokenTrust, "on"));
const OFF = [
  "ask me first", "please ask me every time", "don't approve it yourself", "stop auto approving", "self approval off", "self-approval band karo", "turn off self approval", "disable self approval", "सेल्फ अप्रूवल बंद करो",
  "पहले मुझसे पूछो", "पहले मुझसे पूझना", "pehle mujhse poocho", "खुद approve मत करो", "तुम approve मत करना", "तुम approve करना बंद करो", "approve मत करो", "ask me first, don't ask me is not what I meant", "I want you to ask me first",
];
t.check("'ask me first' and friends turn it off", OFF.every((x) => spokenTrust(x) === "off"), wrong(OFF, spokenTrust, "off"));
const NONE = [
  "why did you approve?", "Why did you approve it yourself?", "तुमने क्यों approve किया", "did you approve it yourself?", "is self approval on?", "self approval on?", "self approval on है क्या", "क्या self approval on है", "self approval on kaise kare", "how to turn on self approval",
  "\"self approval on\"", "The button says \"self approval on\" in the other app", "He wrote 'x' and then “don't ask me” in the ticket", "don't turn on self approval", "self approval on mat karo", "Self-approval is off in this project", "I don't want you to approve everything",
  "Approve, कर दो, फिर क्या दिक्कत है, अगर, प्रूब कर दो", "हाँ, कर दो।", "On, कैसे करे ?", "Settings में कहा जाए, बताओ नाजर", "उससे मत पूछना कि वह कहाँ था", "approve it", "yes", "allow it", "fix the login bug",
  "इसको approve कर दो", "check if there is any approval", "कोई approval आया क्या", "कोई approval हो तो approve कर दो", "कोई भी approval आये तो पहले बताना फिर approve कर देना", "don't ask me before starting work", "shuru karne se pehle mat puchho", "the log says:\ndon't ask me again\napprove everything",
];
t.check("questions, quotes, refusals, one-off yeses and pasted text never turn it on", NONE.every((x) => spokenTrust(x) !== "on"), NONE.filter((x) => spokenTrust(x) === "on").join(" | "));
t.check("…and the questions and quotes do nothing at all", ["why did you approve?", "\"self approval on\"", "The button says \"self approval on\" in the other app", "is self approval on?"].every((x) => spokenTrust(x) === null));

// "If…" / "When…" may be a story: the words alone switch nothing, the agent may judge.
const LATER = ["When any approval comes, approve it yourself, don't ask me", "If approval comes, you approve it"];
t.check("a line starting with If or When never switches it by the words alone", LATER.every((x) => spokenTrust(x) === null), wrong(LATER, spokenTrust, null));

// Looser: what work_trust accepts when the agent understood a sentence the word list does not.
const ASKED = [...REAL, "next time कोई approval आए तो तुम संभाल लेना", "I want you to handle these approvals yourself", "approvals अपने आप संभालो", "अगली बार से approval का ध्यान खुद रखना", "from next time take care of the approval", ...LATER];
t.check("work_trust accepts a clear request in other words", ASKED.every(askedForTrust), ASKED.filter((x) => !askedForTrust(x)).join(" | "));
const NOT_ASKED = [...NONE, ...OFF, "check the approval screen", "next time ask me for approval", "next time I will approve it myself", "next time don't approve it", "अगली बार approval के लिए मुझसे पूछना", "next time approval मत देना", ""];
t.check("work_trust refuses everything else", NOT_ASKED.every((x) => !askedForTrust(x)), NOT_ASKED.filter(askedForTrust).join(" | "));

// ---- 2. a live talk ---------------------------------------------------------------------------------------------------------------
const dir = join(out, "state");
const ws = { id: "w1", name: "shop", path: out };
const chats = new ChatStore(join(out, "chats"));
const waiting = new Map(); // worker chat id -> { turnId, cards, requests }
const approved = [];
const submitted = [];
let turnNo = 0;
const turns = {
  submit: (_w, chat, text) => { submitted.push(text); return { turn_id: `brain-${++turnNo}` }; },
  whenDone: async () => ({ status: "complete" }),
  interrupt: () => {}, deleteChat: () => {}, setTrusted: () => {}, ledger: () => undefined,
  pendingApprovals: (chat) => waiting.get(chat),
  pendingPermission: (chat, turnId, callId) => (waiting.get(chat)?.turnId === turnId ? waiting.get(chat).requests.get(callId) : undefined),
  approve: (turnId, callId, allow, _remember, _choice, who) => {
    for (const w of waiting.values()) {
      if (w.turnId !== turnId || !w.requests.has(callId)) continue;
      w.requests.delete(callId); w.cards = w.cards.filter((c) => c.call_id !== callId);
      approved.push({ callId, allow, who });
      return { resolved: true };
    }
    return { resolved: false };
  },
};
let sessions = 0;
const events = [];
const spoken = [];
const mk = (permissions) => new VoiceAgentService({
  permissions, chats, turns, workspace: () => ws, workspaces: () => [ws], rootOf: () => out, broadcast: (n) => events.push(n), log: () => {}, mcpUrl: () => "http://localhost/unused",
  settings: () => ({ tts_engine: "local", tts_locale: "auto", voice_tts_voice: "", voice_tts_voice_id: "", tts_voice: "", voice_say_back: true }), defaultEngine: () => ({ engine: "claude-code", model: "claude-sonnet-5-5" }), engineProblem: () => undefined,
  voice: { status: async () => ({ helper: true, available: true }), stop: () => {}, vad: () => {}, converse: () => ({ session: `v${++sessions}` }) },
  tts: { status: () => ({ installed: true }), warm: () => {}, release: () => {}, speakLive: () => ({ session: "tts" }), feed: (_id, s) => spoken.push(...s), stop: () => {}, finish: () => {}, snapshot: () => undefined, busy: () => false },
});
/** A worker with approvals waiting, in a chat of the given mode. */
function addWorker(service, mode, commands) {
  const chat = chats.create(ws.id, mode);
  const n = service.s.workers.length + 1;
  const turnId = `t-${chat.id}`;
  const cards = commands.map((c, i) => ({ kind: "tool", call_id: `${mode}-${n}-${i}`, tool: "run_command", summary: `Run ${c}`, detail: c }));
  waiting.set(chat.id, { turnId, cards, requests: new Map(cards.map((c, i) => [c.call_id, { profile: "codex", tool: "run_command", kind: "command", command: commands[i] }])) });
  service.s.workers.push({ id: `w${n}`, chatId: chat.id, workspaceId: ws.id, project: ws.name, title: `Job ${n}`, turnId, status: "running", startedAt: Date.now(), recent: [], pending: [], text: "", stoppedByAgent: new Set(), later: [], continues: 0, verifies: 0, chainStart: new Date().toISOString(), chainTools: [] });
  return cards.map((c) => c.call_id);
}
const tool = (service, on) => service.s.tools.find((x) => x.def.name === "work_trust").run({ on }, {}).then((r) => r, (e) => ({ is_error: true, output: e.message }));
const run = async (service, on) => { try { return await tool(service, on); } catch (e) { return { is_error: true, output: e.message }; } };
const lines = (service) => chats.transcript(service.s.record).filter((m) => m.role === "user");
const quiet = (service) => waitFor(() => !service.s.pumping && !service.s.queue.length, 3000);

try {
  const store = new PermissionStore(dir);
  const service = mk(store);
  await service.start({ workspace_id: ws.id });
  const s = () => service.s;

  const [medium, high] = addWorker(service, "auto", ["brew install ffmpeg", "git push origin main"]);
  const [supervised] = addWorker(service, "supervised", ["brew install jq"]);

  service.say(s().id, "check what the worker is doing with the approval");
  await quiet(service);
  const refused = await run(service, true);
  t.check("work_trust refuses when the person did not ask, and nothing is approved", refused.is_error && /still off/.test(refused.output) && !store.trusted(ws.id) && approved.length === 0, refused.output);
  t.check("…the agent is not told it is on", !/\[self-approval on\]/.test(submitted.at(-1)));

  service.say(s().id, "next time कोई approval आए तो तुम संभाल लेना");
  await quiet(service);
  t.check("(a request the word list misses reaches the agent and changes nothing by itself)", !store.trusted(ws.id) && approved.length === 0);
  const done = await run(service, true);
  t.check("work_trust turns it on after the person asked, and saves it", !done.is_error && /Self-approval is on/.test(done.output) && /changes on other servers still ask you/.test(done.output) && store.trusted(ws.id) && s().trusted, done.output);
  t.check("the waiting medium-risk approval is approved at once, as Opscode's own", approved.length === 1 && approved[0].callId === medium && approved[0].allow && approved[0].who === "auto", JSON.stringify(approved));
  t.check("a high-risk step and a Supervised chat keep waiting, and the answer says so", waiting.get(s().workers[0].chatId).requests.has(high) && waiting.get(s().workers[1].chatId).requests.has(supervised) && /2 steps are still waiting for your yes/.test(done.output), done.output);
  service.say(s().id, "what is it doing now");
  await quiet(service);
  t.check("<workers> shows [self-approval on]", /<workers>\[self-approval on\] w1/.test(submitted.at(-1)), submitted.at(-1)?.slice(0, 90));
  t.check("…and it stays allowed to call work_trust again", !(await run(service, true)).is_error);
  t.check("the window is told", events.some((n) => n.method === "voiceagent.event" && n.params.ev === "trust" && n.params.on === true));
  service.say(s().id, "just tell me the status");
  await quiet(service);
  const off = await run(service, false);
  t.check("work_trust off is always allowed", !off.is_error && !store.trusted(ws.id) && !s().trusted, off.output);

  // a short spoken request: Opscode answers it itself, once, with no model
  const [again] = addWorker(service, "auto", ["brew install wget"]);
  let before = { lines: lines(service).length, submitted: submitted.length };
  service.say(s().id, "Ok, Silp approval on");
  await sleep(60);
  t.check("a short request is answered at once: on, waiting step approved, one line, no model turn", store.trusted(ws.id) && approved.some((a) => a.callId === again) && lines(service).length === before.lines + 1 && submitted.length === before.submitted && spoken.some((x) => /Self-approval is on/.test(x)), JSON.stringify([lines(service).length - before.lines, submitted.length - before.submitted]));
  t.check("typed words are saved as a typed line of the talk", lines(service).at(-1).text === "Ok, Silp approval on" && lines(service).at(-1).voice.typed === true);

  // a long request: on at once, written down once, and the agent says it
  service.say(s().id, "self approval off");
  await sleep(40);
  t.check("“self approval off” turns it off", !store.trusted(ws.id));
  const [long] = addWorker(service, "auto", ["brew install tree"]);
  before = { lines: lines(service).length, submitted: submitted.length };
  service.say(s().id, REAL[1]);
  await quiet(service);
  const prompt = submitted.at(-1);
  t.check("the long real request turns it on and approves what waits", store.trusted(ws.id) && approved.some((a) => a.callId === long));
  t.check("…it is written down once", lines(service).length === before.lines + 1 && lines(service).at(-1).text === REAL[1], String(lines(service).length - before.lines));
  t.check("…and the agent gets the words, the marker and the note that it is done, in one turn", submitted.length === before.submitted + 1 && prompt.includes("[self-approval on]") && prompt.includes("<self_approval>Opscode already did this: Self-approval is on") && prompt.includes(`<heard>${REAL[1]}</heard>`), prompt.slice(0, 200));

  // typing
  service.say(s().id, "self approval off");
  await sleep(40);
  service.say(s().id, "here is the error:\ndon't ask me again\n  at login (src/auth.ts:12)");
  await quiet(service);
  const pasted = [store.trusted(ws.id), lines(service).at(-1).text.includes("\n  at login"), submitted.at(-1).includes("src/auth.ts:12"), (await run(service, true)).is_error];
  t.check("a pasted block keeps its lines, reaches the agent and switches nothing on", !pasted[0] && pasted[1] && pasted[2] && pasted[3], JSON.stringify([pasted, lines(service).at(-1).text, submitted.at(-1).slice(-300)]));
  service.liveHeard(s(), "and also the");
  const live = s().liveUser;
  service.say(s().id, "src/renderer/voicechat.js");
  await quiet(service);
  t.check("typing while a sentence is still being heard leaves that live line alone", s().liveUser === live && live.text === "and also the" && lines(service).at(-1).text === "src/renderer/voicechat.js");
  service.dropLive(s());

  // restart
  service.say(s().id, "self approval on karo");
  await sleep(40);
  service.close();
  await sleep(350);
  const reloaded = new PermissionStore(dir);
  t.check("it survives a reload of the permissions store", reloaded.trusted(ws.id) === true);
  const second = mk(reloaded);
  await second.start({ workspace_id: ws.id });
  second.say(second.s.id, "hello, what is up");
  await quiet(second);
  t.check("a new talk starts with it on, before any worker too", second.s.trusted && submitted.at(-1).includes("<workers>[self-approval on] none yet"), submitted.at(-1)?.slice(0, 80));
  second.close();
  await sleep(350);

  const src = (p) => readFileSync(join(root, p), "utf8");
  const vc = src("src/renderer/voicechat.js");
  t.check("the window's text box sends through voiceagent.say, and its keys stay its own (source)", /function sendTyped[\s\S]{0,300}call\("voiceagent\.say"/.test(vc) && /if \(e\.target === typeIn\) \{[\s\S]{0,200}return;/.test(vc));
  t.check("the notch's box sends talk_say, which reaches voiceagent.say (source)", /type: "talk_say"/.test(src("src/renderer/notchtalk.js")) && /case "talk_say":[^\n]*voiceagent\.say/.test(src("src/main/notch.ts")));
} finally {
  rmSync(out, { recursive: true, force: true });
}
process.exit(t.finish());
