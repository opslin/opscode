// Opscode memory (docs/memory-and-skills-plan.md, Part A): notes with kinds; pinned notes, rules and taste always given;
// the other kept notes only when they match the message (at most 5); the same notes for every engine; a running Codex
// chat gets a newly matching note once, in its message; a lasting rule becomes an active lesson;
// notes not confirmed for 60 days are shown as "still true?".
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { reporter, session, startRuntime, sleep } from "./lib/harness.mjs";

const t = reporter();
const ROOT = process.cwd();
const base = realpathSync(mkdtempSync(join(tmpdir(), "opscode-p65-")));
const proj = join(base, "shop");
mkdirSync(proj, { recursive: true });
const logFile = join(base, "engines.log");
writeFileSync(logFile, "");
const stateDir = join(base, "state");
const agyHome = join(base, "agy");
mkdirSync(agyHome, { recursive: true });
writeFileSync(join(agyHome, "fake-auth.json"), "{}");
const env = {
  OPSCODE_CLAUDE_BIN: join(ROOT, "scripts/lib/fake-claude.mjs"),
  OPSCODE_CODEX_BIN: join(ROOT, "scripts/lib/fake-codex.mjs"),
  OPSCODE_AGY_BIN: join(ROOT, "scripts/lib/fake-acp.mjs"),
  OPSCODE_FAKE_ENGINE_LOG: logFile,
  OPSCODE_FAKE_REAL_HOME: process.env.HOME ?? homedir(),
  OPSCODE_FAKE_DEFAULT_ACP_HOME: agyHome,
  OPSCODE_CLAUDE_HOME: join(base, "claude-home"), // no Claude memory here: only Opscode's own
};
const L = () => readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));

// ---- unit ---------------------------------------------------------------------------------------------------------------
const M = await import(join(ROOT, "dist/runtime/memory.js"));
const ustate = join(base, "unit");
const mem = new M.MemoryStore(ustate);
const W = "ws-1";
mem.add({ scope: "global", body: "Answer in short plain sentences.", kind: "taste" });
mem.add({ scope: W, body: "Money math always comes from the server, never the client.", kind: "rule" });
mem.add({ scope: W, title: "Server login", body: "SSH to the EC2 server with the deploy key, then restart the api container.", kind: "howto" });
mem.add({ scope: W, title: "Checkout totals", body: "The cart total uses the quote endpoint.", kind: "decision" });
mem.add({ scope: W, title: "Fonts", body: "DM Sans for body text, Plus Jakarta Sans for headings.", kind: "fact" });
for (let i = 0; i < 8; i++) mem.add({ scope: W, title: `Banner note ${i}`, body: `Banner ${i} image sizes and placement on the home screen.`, kind: "fact" });
mem.add({ scope: "other-ws", body: "Rule of another project: never use blue.", kind: "rule" });
let r = mem.recall(W, "please fix the server deploy, it fails to restart");
t.check("rules and taste are always given", r.text.includes("[taste] Answer in short") && r.text.includes("[rule] Money math"), r.text);
t.check("the note that matches the message is given", r.text.includes("Server login"), r.text);
t.check("notes that don't match are not given", !r.text.includes("Fonts") && !r.text.includes("Checkout totals") && !r.text.includes("Banner"), r.text);
t.check("another project's notes never come in", !r.text.includes("never use blue"));
r = mem.recall(W, "change the banner on the home screen");
t.check("at most 5 matching notes (besides rules and taste)", (r.text.match(/Banner note/g) ?? []).length === 5 && r.total === 13, `${(r.text.match(/Banner note/g) ?? []).length} of ${r.total}`);
t.check("a title match counts more than a body match", M.MemoryStore.prototype.recall.call(mem, W, "checkout").text.includes("Checkout totals"));
t.check("drafts are never given", (() => { mem.add({ scope: W, body: "Draft: use red buttons everywhere.", state: "draft" }); return !mem.recall(W, "red buttons everywhere").text.includes("red buttons"); })());
t.check("corrections in a message are found ('from now on', 'never', 'always')", JSON.stringify(M.correctionsIn("Fix the cart. From now on, always run flutter analyze before saying done. Thanks!")) === JSON.stringify(["From now on, always run flutter analyze before saying done."]) && M.correctionsIn("Never ever change the colours of the home screen.").length === 1 && M.correctionsIn("I need the cart page to load faster and look modern").length === 0);
const d1 = mem.learnDraft(W, "From now on, always run flutter analyze before saying done.", "chat-1");
const d2 = mem.learnDraft(W, "From now on always run Flutter analyze before saying done", "chat-2");
t.check("a learned rule is a draft from the chat, and the same rule twice is one draft", d1?.state === "draft" && d1.kind === "rule" && d1.source?.by === "chat" && d1.source.chat_id === "chat-1" && d2 === undefined);
mem.update(d1.id, { state: "kept" });
t.check("once kept, the learned rule is always given", mem.recall(W, "anything at all").text.includes("flutter analyze"));
const old = mem.add({ scope: W, title: "Old server", body: "The old server was on 10.0.0.5." });
const raw = JSON.parse(readFileSync(join(ustate, "memory.json"), "utf8"));
raw.find((n) => n.id === old.id).checked_at = new Date(Date.now() - 70 * 86_400_000).toISOString();
writeFileSync(join(ustate, "memory.json"), JSON.stringify(raw));
const mem2 = new M.MemoryStore(ustate);
t.check("a note not confirmed for 60 days is 'still true?'", mem2.stale(W).some((n) => n.id === old.id) && !mem2.stale(W).some((n) => n.title === "Server login"));
mem2.update(old.id, { checked: true });
t.check("confirming it clears that", !mem2.stale(W).some((n) => n.id === old.id));
t.check("old notes without the new fields still load", (() => { writeFileSync(join(base, "legacy.json"), "x"); const d = join(base, "legacy"); mkdirSync(d); writeFileSync(join(d, "memory.json"), JSON.stringify([{ id: "a", title: "", body: "Old style note about payments.", scope: W, state: "kept", pinned: false, created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z" }])); return new M.MemoryStore(d).recall(W, "payments").text.includes("Old style note"); })());

// ---- end to end ---------------------------------------------------------------------------------------------------------
const rt = await startRuntime({ env, stateDir, keepState: true });
t.check("runtime starts", rt.ready, rt.ready ? "" : rt.output().trim());
if (!rt.ready) process.exit(1);
try {
  const C = await session(rt);
  const waitFor = async (fn, ms = 8000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(40)) { const v = await fn(); if (v) return v; } return null; };
  const wid = (await C.call("workspace.add", { path: proj })).result.workspace.id;
  const events = (turnId) => C.find("turn.event", (p) => p.turn_id === turnId).map((n) => n.params);
  const ended = (turnId) => events(turnId).find((e) => ["completed", "failed", "interrupted"].includes(e.type));
  const say = async (chatId, txt, ms = 15000) => { const sr = await C.call("turn.submit", { workspace_id: wid, chat_id: chatId, text: txt }); if (!sr.result) throw new Error(`submit failed: ${JSON.stringify(sr.error)}`); const id = sr.result.turn_id; await waitFor(() => ended(id), ms); return id; };
  const newChat = async (engine) => (await C.call("chat.create", { workspace_id: wid, engine })).result.chat;
  const add = (body, extra = {}) => C.call("memory.add", { scope: wid, body, ...extra });

  await add("Never change the brand colours: navy and yellow.", { kind: "rule" });
  await add("SSH to the server with the deploy key, then restart the api container.", { title: "Server login", kind: "howto" });
  await add("DM Sans for body text.", { title: "Fonts", kind: "fact" });
  let res = await add("x", { kind: "nonsense" });
  t.check("an unknown note kind is refused", !!res.error, JSON.stringify(res.error));

  // Codex: fixed rules in instructions, matching notes in the user reminder.
  const cx = await newChat("codex");
  writeFileSync(logFile, "");
  await say(cx.id, "the server deploy fails, please check");
  const dev = L().find((l) => l.method === "thread/start")?.params?.developerInstructions ?? "";
  const t1 = L().find((l) => l.bin === "codex" && l.turn_input)?.turn_input.text ?? "";
  t.check("Codex: fixed rule in instructions; recalled note in the message", dev.includes("[rule] Never change the brand colours") && !dev.includes("Server login") && !dev.includes("DM Sans") && t1.includes("<system-reminder>") && t1.includes("Server login") && !t1.includes("DM Sans"), dev.slice(0, 300));
  writeFileSync(logFile, "");
  await say(cx.id, "now update the fonts of the headings");
  const t2 = L().find((l) => l.bin === "codex" && l.turn_input)?.turn_input.text ?? "";
  t.check("Codex, a later message: only the newly matching note is added (not the rule or the earlier note again)", t2.includes("Notes recalled for this message") && t2.includes("DM Sans") && !t2.includes("brand colours") && !t2.includes("Server login"), t2.slice(0, 300));
  writeFileSync(logFile, "");
  await say(cx.id, "fonts again please");
  const t3 = L().find((l) => l.bin === "codex" && l.turn_input)?.turn_input.text ?? "";
  t.check("and not a second time", !t3.includes("Notes recalled for this message"), t3.slice(0, 200));

  // Claude: the same notes for the same message.
  const cc = await newChat("claude-code");
  writeFileSync(logFile, "");
  await say(cc.id, "the server deploy fails, please check");
  const argv = L().find((l) => l.bin === "claude" && l.argv)?.argv ?? [];
  const sys = argv[argv.indexOf("--append-system-prompt") + 1] ?? "";
  const claudeMessage = L().find((l) => l.bin === "claude" && l.prompt)?.prompt ?? "";
  t.check("Claude gets the same fixed rule and recalled note as Codex", sys.includes("[rule] Never change the brand colours") && !sys.includes("Server login") && !sys.includes("DM Sans") && claudeMessage.includes("<system-reminder>") && claudeMessage.includes("Server login"), sys.slice(0, 300));

  // Lasting rules become active lessons, with no Keep gate; deletion is permanent.
  const cx2 = await newChat("codex");
  writeFileSync(logFile, "");
  await say(cx2.id, "Fix the cart. From now on, always run flutter analyze before saying done.");
  let notes = (await C.call("memory.list", {})).result.notes;
  let lessons = (await C.call("lessons.list", { workspace_id: wid })).result.lessons;
  const lesson = lessons.find((l) => l.text.includes("flutter analyze"));
  t.check("the stated rule is an active lesson from this chat", lesson?.seen === 1 && lesson.example.chat_id === cx2.id && lesson.workspaces.includes(wid), JSON.stringify(lesson));
  t.check("a lasting rule does not create a draft", !notes.some((n) => n.body.includes("flutter analyze")));
  let g = (await C.call("brain.get", { workspace_id: wid })).result;
  t.check("the Knowledge view lists the learned rule", g.learned.some((l) => l.id === lesson.id), JSON.stringify(g.learned));
  const cx3 = await newChat("codex");
  writeFileSync(logFile, "");
  await say(cx3.id, "build the cart");
  const given = L().find((l) => l.bin === "codex" && l.turn_input)?.turn_input.text ?? "";
  t.check("every new chat gets the lesson in its message at once", given.includes("flutter analyze") && given.includes("<system-reminder>") && !(L().find((l) => l.method === "thread/start")?.params?.developerInstructions ?? "").includes("flutter analyze"));
  await C.call("lessons.delete", { id: lesson.id });
  const cx4 = await newChat("codex");
  writeFileSync(logFile, "");
  await say(cx4.id, "build the cart");
  t.check("a deleted lesson is not given to a new chat", !(L().find((l) => l.bin === "codex" && l.turn_input)?.turn_input.text ?? "").includes("flutter analyze"));
  g = (await C.call("brain.get", { workspace_id: wid })).result;
  t.check("Knowledge keeps manual notes separate from learned rules", g.memory.kept === 3 && g.memory.always === 1 && g.memory.drafts.length === 0 && !g.learned.some((l) => l.id === lesson.id), JSON.stringify(g.memory));

  // Memory off in Settings: nothing is given, nothing is learned.
  await C.call("settings.set", { patch: { memory_enabled: false } });
  const cx5 = await newChat("codex");
  writeFileSync(logFile, "");
  await say(cx5.id, "Never use red. the server deploy fails");
  notes = (await C.call("memory.list", {})).result.notes;
  lessons = (await C.call("lessons.list", { workspace_id: wid })).result.lessons;
  t.check("with memory off: no notes given, nothing learned", !(L().find((l) => l.method === "thread/start")?.params?.developerInstructions ?? "").includes("brand colours") && !notes.some((n) => n.body.includes("Never use red")) && !lessons.some((l) => l.text.includes("Never use red")));
  C.close();
} finally {
  await rt.stop();
  rmSync(base, { recursive: true, force: true });
}
process.exit(t.finish());
