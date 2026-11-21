// Opscode skills (docs/memory-and-skills-plan.md, Part B): a short starter set written into the person's skills folder,
// listed (one line each) for every project and every engine; an edited copy is never overwritten; an untouched older
// built-in is upgraded; every skill stays small.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { reporter, session, startRuntime, sleep } from "./lib/harness.mjs";

const t = reporter();
const ROOT = process.cwd();
const base = realpathSync(mkdtempSync(join(tmpdir(), "opscode-p66-")));
const S = await import(join(ROOT, "dist/runtime/builtinSkills.js"));
const K = await import(join(ROOT, "dist/runtime/skills.js"));
const NAMES = ["new-project", "plan-the-work", "change-existing-code", "fix-bug", "code-quality", "verify-before-done", "review-my-diff", "performance", "update-progress", "check-on-screen", "server-change"];

// ---- unit -------------------------------------------------------------------------------------------------------------
t.check("the starter set has the 11 skills", JSON.stringify(S.BUILTIN_SKILLS.map((s) => s.name).sort()) === JSON.stringify([...NAMES].sort()), S.BUILTIN_SKILLS.map((s) => s.name).join(","));
t.check("every skill is small (under 400 tokens) and its one-line description under 300 characters", S.BUILTIN_SKILLS.every((s) => s.body.length / 4 < 400 && s.description.length < 300), S.BUILTIN_SKILLS.map((s) => `${s.name}:${Math.ceil(s.body.length / 4)}`).join(" "));
t.check("all together under 3,000 tokens (superpowers is about 35,000)", S.BUILTIN_SKILLS.reduce((n, s) => n + s.body.length, 0) / 4 < 3_000);
const dir = join(base, "skills");
let added = S.seedBuiltinSkills(dir);
t.check("a fresh skills folder gets all 11", added.length === 11 && NAMES.every((n) => existsSync(join(dir, n, "SKILL.md"))), added.join(","));
t.check("a skill file is a normal SKILL.md (name + description + steps)", /^---\nname: verify-before-done\ndescription: /.test(readFileSync(join(dir, "verify-before-done", "SKILL.md"), "utf8")));
t.check("a second start writes nothing", S.seedBuiltinSkills(dir).length === 0);
writeFileSync(join(dir, "code-quality", "SKILL.md"), "---\nname: code-quality\ndescription: my own rules\n---\nmine\n");
S.seedBuiltinSkills(dir);
t.check("a copy you edited is never overwritten", readFileSync(join(dir, "code-quality", "SKILL.md"), "utf8").includes("my own rules"));
// An install from before: the old fix-bug text, untouched.
const oldDir = join(base, "old-skills");
mkdirSync(join(oldDir, "fix-bug"), { recursive: true });
const OLD_DESC = "Fixing a bug or error: check the real system first (read only), smallest fix, test when it matters, report Found/Changed/Check/Left.";
const OLD_BODY = readFileSync(join(ROOT, "src/runtime/builtinSkills.ts"), "utf8").match(/const FIX_BUG_V1 = `([\s\S]*?)`;/)[1];
writeFileSync(join(oldDir, "fix-bug", "SKILL.md"), K.serializeSkill({ name: "fix-bug", description: OLD_DESC, body: OLD_BODY }));
added = S.seedBuiltinSkills(oldDir);
t.check("an untouched older fix-bug is upgraded to the new one", added.includes("fix-bug") && readFileSync(join(oldDir, "fix-bug", "SKILL.md"), "utf8").includes("If three fixes did not work, stop"));
mkdirSync(join(base, "edited", "fix-bug"), { recursive: true });
writeFileSync(join(base, "edited", "fix-bug", "SKILL.md"), K.serializeSkill({ name: "fix-bug", description: OLD_DESC, body: `${OLD_BODY}\n8. My extra step.` }));
S.seedBuiltinSkills(join(base, "edited"));
t.check("an older fix-bug you changed (even one line) is kept", readFileSync(join(base, "edited", "fix-bug", "SKILL.md"), "utf8").includes("My extra step"));
const body = (n) => S.BUILTIN_SKILLS.find((s) => s.name === n).body;
t.check("verify-before-done sizes the check to the task (small = one quick proof)", body("verify-before-done").includes("Size the check to the task") && body("verify-before-done").length / 4 < 400);
const SN = await import(join(ROOT, "dist/runtime/engines/skillsNote.js"));
const note = SN.skillsNote([{ name: "plan-the-work", description: "x", path: "/p" }]);
t.check("the skills note tells engines to match the effort to the task: small = skip the skill files, big = read them", /Match the effort to the task/.test(note) && /small, clear task: skip the skill files/.test(note) && /big or risky task/.test(note) && /verify-before-done/.test(note), note.slice(0, 200));
const oldV = join(base, "old-verify");
mkdirSync(join(oldV, "verify-before-done"), { recursive: true });
const V1 = readFileSync(join(ROOT, "src/runtime/builtinSkills.ts"), "utf8").match(/const VERIFY_BEFORE_DONE_V1 = `([\s\S]*?)`;/)[1];
writeFileSync(join(oldV, "verify-before-done", "SKILL.md"), K.serializeSkill({ name: "verify-before-done", description: "Before saying done, fixed or working: run the build/tests/app now, show the proof, say plainly what was not checked.", body: V1 }));
S.seedBuiltinSkills(oldV);
t.check("an untouched first verify-before-done is upgraded", readFileSync(join(oldV, "verify-before-done", "SKILL.md"), "utf8").includes("Size the check to the task"));
t.check("new-project: discuss first, write the docs, wait for a yes, build in phases", ["Discuss first", "GOAL.md", "PLAN.md", "PHASES.md", "STYLE.md", "PROGRESS.md", "wait for the person's yes"].every((x) => body("new-project").includes(x)));
t.check("verify-before-done: run it now, show proof, say what was not checked, no 'should work'", ["Run it now", "show the proof", "did not check", "should work"].every((x) => body("verify-before-done").includes(x)));
t.check("change-existing-code: read first, follow patterns, never invent APIs", ["Read before you write", "Follow what is there", "Never invent APIs"].every((x) => body("change-existing-code").includes(x)));

// ---- end to end: a brand-new project with no rules files gets the method on its first message ------------------------
const proj = join(base, "brand-new-app");
mkdirSync(proj, { recursive: true });
const logFile = join(base, "engines.log");
writeFileSync(logFile, "");
const stateDir = join(base, "state");
const rt = await startRuntime({ env: { OPSCODE_CLAUDE_BIN: join(ROOT, "scripts/lib/fake-claude.mjs"), OPSCODE_CODEX_BIN: join(ROOT, "scripts/lib/fake-codex.mjs"), OPSCODE_FAKE_ENGINE_LOG: logFile, OPSCODE_CLAUDE_HOME: join(base, "claude-home"), OPSCODE_FAKE_REAL_HOME: process.env.HOME ?? homedir() }, stateDir, keepState: true });
t.check("runtime starts", rt.ready, rt.ready ? "" : rt.output().trim());
if (!rt.ready) process.exit(1);
const L = () => readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
try {
  const C = await session(rt);
  const waitFor = async (fn, ms = 8000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(40)) { const v = await fn(); if (v) return v; } return null; };
  t.check("the runtime wrote the starter set into its skills folder", NAMES.every((n) => existsSync(join(stateDir, "skills", n, "SKILL.md"))));
  const wid = (await C.call("workspace.add", { path: proj })).result.workspace.id;
  const say = async (chatId, txt) => { const id = (await C.call("turn.submit", { workspace_id: wid, chat_id: chatId, text: txt })).result.turn_id; await waitFor(() => C.find("turn.event", (p) => p.turn_id === id && ["completed", "failed"].includes(p.type)).length, 15000); };
  const cx = (await C.call("chat.create", { workspace_id: wid, engine: "codex" })).result.chat;
  await say(cx.id, "make me a todo app with login");
  const dev = L().find((l) => l.method === "thread/start")?.params?.developerInstructions ?? "";
  t.check("Codex on a brand-new project (no CLAUDE.md, no AGENTS.md) gets every skill as one line with its path", NAMES.every((n) => dev.includes(`- ${n}: `)) && dev.includes(join(stateDir, "skills", "new-project", "SKILL.md")), dev.slice(0, 300));
  t.check("only the one-line list is sent, not the skill texts", !dev.includes("Discuss first, do not code yet") && !dev.includes("Read the error fully"));
  const cc = (await C.call("chat.create", { workspace_id: wid, engine: "claude-code" })).result.chat;
  writeFileSync(logFile, "");
  await say(cc.id, "make me a todo app with login");
  const argv = L().find((l) => l.bin === "claude" && l.argv)?.argv ?? [];
  const sys = argv[argv.indexOf("--append-system-prompt") + 1] ?? "";
  t.check("Claude gets the same list", NAMES.every((n) => sys.includes(`- ${n}: `)));
  C.close();
} finally {
  await rt.stop();
  rmSync(base, { recursive: true, force: true });
}
process.exit(t.finish());
