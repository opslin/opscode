// Slice R4 of docs/routing-plan.md: a second model from the OTHER family reviews finished work (hidden, read-only chat), and its findings
// go on the check card. Deciding, choosing the reviewer, the prompt and reading the answer are local.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { reporter, session, startRuntime, sleep } from "./lib/harness.mjs";

const t = reporter();
const ROOT = process.cwd();
const base = realpathSync(mkdtempSync(join(tmpdir(), "opscode-p78-")));
const proj = join(base, "shop");
mkdirSync(join(proj, "src"), { recursive: true });
const logFile = join(base, "engines.log");
writeFileSync(logFile, "");
const L = () => readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const clear = () => writeFileSync(logFile, "");
const git = (...a) => execFileSync("git", a, { cwd: proj, stdio: "pipe" });
const body = (marker, n = 50) => `// ${marker}\n` + Array.from({ length: n }, (_, i) => `export const v${i} = ${i} * 2;`).join("\n") + "\n";
git("init", "-q"); git("config", "user.email", "t@t.t"); git("config", "user.name", "t");
writeFileSync(join(proj, "src/cart.ts"), "export const a = 1;\n"); git("add", "-A"); git("commit", "-qm", "init");

// ---- units ---------------------------------------------------------------------------------------------------------------
const V = await import(join(ROOT, "dist/runtime/review.js"));
const free = { codexModelIds: ["gpt-6-luna", "gpt-6.1-sol", "gpt-6-astra"], opusBlocked: false };
let w = V.pickReviewer("balanced", { engine: "claude-code", model: "claude-sonnet-5-5" }, free);
t.check("Claude wrote it: the reviewer is Codex (the other family), the frontier model of the level", w.engine === "codex" && w.model === "gpt-6.1-sol" && /Codex/.test(w.label), JSON.stringify(w));
w = V.pickReviewer("max", { engine: "claude-code", model: "claude-opus-5-5" }, free);
t.check("…on Max it is Astra", w.engine === "codex" && w.model === "gpt-6-astra", JSON.stringify(w));
w = V.pickReviewer("balanced", { engine: "codex", model: "gpt-6.1-sol" }, free);
t.check("Codex wrote it: the reviewer is Claude (Sonnet high on Balanced)", w.engine === "claude-code" && w.model === "claude-sonnet-5-5" && w.effort === "high", JSON.stringify(w));
w = V.pickReviewer("max", { engine: "codex" }, free);
t.check("…Opus on Max, unless the plan's Opus window is nearly full", w.model === "claude-opus-5-5" && V.pickReviewer("max", { engine: "codex" }, { ...free, opusBlocked: true }).model === "claude-sonnet-5-5");
w = V.pickReviewer("balanced", { engine: "claude-code", model: "claude-sonnet-5-5" }, { codexModelIds: [], opusBlocked: false });
t.check("no Codex on this Mac: a different Claude model than the writer's (Opus after Sonnet, Sonnet after Opus)", w.engine === "claude-code" && w.model === "claude-opus-5-5" && V.pickReviewer("balanced", { engine: "claude-code", model: "claude-opus-5-5" }, { codexModelIds: [], opusBlocked: false }).model === "claude-sonnet-5-5");
t.check("Codex is installed but its model list is not known yet: it still reviews, on its default model", (() => { const x = V.pickReviewer("balanced", { engine: "claude-code" }, { codexModelIds: [], opusBlocked: false, codexInstalled: true }); return x.engine === "codex" && !x.model && x.label === "Codex"; })());
const d = (files) => ({ files, lines: files.reduce((n, f) => n + f.added + f.removed, 0), text: "x", sig: "s" });
t.check("worth reviewing: 40+ changed code lines, or a hard area (payment, auth, schema) even when small; not tests only; not nothing", V.worthReviewing(d([{ path: "src/a.ts", added: 45, removed: 0 }])) && V.worthReviewing(d([{ path: "src/payment.ts", added: 3, removed: 1 }])) && !V.worthReviewing(d([{ path: "src/a.ts", added: 5, removed: 2 }])) && !V.worthReviewing(d([{ path: "src/a.test.ts", added: 90, removed: 0 }])) && !V.worthReviewing(null) && !V.worthReviewing(d([])));
let r = V.parseFindings("Some words\nFINDING | src/a.ts:3 | HIGH | null is not handled | check for null first\n- FINDING | b.ts | low | rename x | ok\nFINDING | c.ts:9 | medium | no timeout | add one");
t.check("parseFindings: lines in the form are read (any case, a bullet is fine), other text is ignored", r.findings.length === 3 && r.findings[0].severity === "high" && r.findings[0].where === "src/a.ts:3" && r.findings[0].fix === "check for null first" && !r.none && !r.unreadable, JSON.stringify(r));
t.check("parseFindings: NO FINDINGS is 'none'; anything else with no FINDING line is 'unreadable' (never invented)", V.parseFindings("NO FINDINGS").none === true && V.parseFindings("Looks fine to me").unreadable === true);
const items = V.findingItems("Codex 6.1-sol", r.findings);
t.check("findingItems: high is red, medium amber, low left out; each says who reviewed and what to fix", items.length === 2 && items[0].level === "fail" && items[1].level === "warn" && /Review by Codex 6\.1-sol: src\/a\.ts:3 — null is not handled Fix: check for null first/.test(items[0].text), JSON.stringify(items));
const prompt = V.reviewPrompt({ goal: "Add the cart total", step: { step: "Sum the items", done_when: "total shown", risks: ["empty cart"] }, checks: ["Code changed but tests did not run"], diff: { files: [{ path: "src/a.ts", added: 5, removed: 1 }], lines: 6, text: "+const a = 1;", sig: "s" } });
t.check("the prompt: read-only, real problems only, the task, the step, the plan's risks, the checks, the diff and the exact answer form", ["different model family", "read-only", "Add the cart total", "Sum the items", "empty cart", "Code changed but tests did not run", "+const a = 1;", "FINDING | path:line", "NO FINDINGS"].every((x) => prompt.includes(x)));
writeFileSync(join(proj, "src/cart.ts"), body("unit"));
const wd = await V.workingDiff(proj);
t.check("workingDiff reads the real change: files, line count, a signature, the diff text", wd.files[0].path === "src/cart.ts" && wd.lines >= 50 && wd.sig.length === 16 && wd.text.includes("+export const v3 = 3 * 2;"), JSON.stringify(wd.files));
git("checkout", "--", "src/cart.ts");
t.check("a folder that is not a git project gives null (no review, no crash)", (await V.workingDiff(base)) === null);

// ---- end to end ---------------------------------------------------------------------------------------------------------
const env = { OPSCODE_CLAUDE_BIN: join(ROOT, "scripts/lib/fake-claude.mjs"), OPSCODE_CODEX_BIN: join(ROOT, "scripts/lib/fake-codex.mjs"), OPSCODE_FAKE_ENGINE_LOG: logFile, OPSCODE_FAKE_CODEX_MODELS: "gpt-6-luna,gpt-6.1-sol,gpt-6-astra", OPSCODE_REVIEW_TIMEOUT_MS: "2500", OPSCODE_FAKE_REAL_HOME: process.env.HOME ?? homedir(), OPSCODE_CLAUDE_HOME: join(base, "claude-home") };
const rt = await startRuntime({ env, stateDir: join(base, "state"), keepState: true });
t.check("runtime starts", rt.ready, rt.ready ? "" : rt.output().trim());
if (!rt.ready) process.exit(1);
try {
  const C = await session(rt);
  await C.call("settings.set", { patch: { auto_continue: 0 } });
  await C.call("engines.list", { refresh: true }); // Codex tells which models it has
  const waitFor = async (fn, ms = 10000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(60)) { const v = await fn(); if (v) return v; } return null; };
  const wid = (await C.call("workspace.add", { path: proj })).result.workspace.id;
  const events = (id) => C.find("turn.event", (p) => p.turn_id === id).map((n) => n.params);
  const say = async (chatId, txt) => { const sr = await C.call("turn.submit", { workspace_id: wid, chat_id: chatId, text: txt }); if (!sr.result) throw new Error(JSON.stringify(sr.error)); const id = sr.result.turn_id; await waitFor(() => events(id).find((e) => ["completed", "failed", "interrupted"].includes(e.type)), 15000); return id; };
  const newChat = async (engine, auto = true) => { const c = (await C.call("chat.create", { workspace_id: wid, engine })).result.chat; if (auto) await C.call("chat.set_auto", { chat_id: c.id, level: "balanced" }); return c; };
  const card = async (cid, turn, wait = true) => { const get = async () => (await C.call("turn.history", { chat_id: cid })).result.messages.at(-1)?.parts?.find((p) => p.kind === "check"); if (!wait) return get(); return waitFor(async () => { const c = await get(); return c?.review && c.review.state !== "running" ? c : null; }, 12000); };
  const setDiff = (marker, n = 50) => writeFileSync(join(proj, "src/cart.ts"), body(marker, n));
  const reviews = () => L().filter((l) => l.review);
  const chatCount = async () => (await C.call("chat.list", { workspace_id: wid })).result.chats.length;

  // 1. Claude wrote it -> Codex reviews, findings on the card
  const a = await newChat("claude-code");
  const before = await chatCount();
  setDiff("one");
  clear();
  const t1 = await say(a.id, "add the cart total");
  let c = await card(a.id, t1);
  t.check("1. Claude's work is reviewed by Codex: the card says who, lists the high and medium finding (the low one is left out), with Fix", c?.review.state === "done" && /Codex/.test(c.review.by) && c.review.count === 2 && c.items.length === 2 && c.items[0].level === "fail" && /The total ignores empty carts/.test(c.items[0].text), JSON.stringify(c));
  t.check("2. it really ran on Codex, once, and the hidden review chat is gone and was never listed", reviews().length === 1 && reviews()[0].bin === "codex" && (await chatCount()) === before + 0, JSON.stringify(reviews()) + " chats " + (await chatCount()) + " vs " + before);
  clear();
  await say(a.id, "thanks");
  await sleep(600);
  t.check("3. the same diff is not reviewed again", reviews().length === 0);

  // 2. nothing found
  setDiff("FAKE_REVIEW_NONE two");
  clear();
  const t4 = await say(a.id, "also add the totals page");
  c = await card(a.id, t4);
  t.check("4. 'NO FINDINGS': the card says no real problems found (a card with no items, only the review line)", c?.review.state === "done" && c.review.count === 0 && c.items.length === 0, JSON.stringify(c));

  // 3. an answer in the wrong form is not invented into findings
  setDiff("FAKE_REVIEW_BAD three");
  clear();
  const t5 = await say(a.id, "and the refund page");
  c = await card(a.id, t5);
  t.check("5. a reviewer that ignores the form: 'did not finish: not in the expected form', no findings made up", c?.review.state === "failed" && /expected form/.test(c.review.note ?? "") && c.items.length === 0, JSON.stringify(c));

  // 4. a reviewer that hangs
  setDiff("FAKE_REVIEW_HANG four");
  clear();
  const t6 = await say(a.id, "and the coupons");
  c = await card(a.id, t6);
  t.check("6. a reviewer that takes too long is stopped: 'took too long', and the chat is not stuck", c?.review.state === "failed" && /too long/.test(c.review.note ?? ""), JSON.stringify(c));
  t.check("…and its hidden chat is removed", (await chatCount()) === before + 0);

  // 5. small change, hard area, tests only
  setDiff("five", 8);
  clear();
  await say(a.id, "tiny change");
  await sleep(700);
  t.check("7. a small change in a normal file is not reviewed", reviews().length === 0);
  git("checkout", "--", "src/cart.ts");
  writeFileSync(join(proj, "src/payment.ts"), "export const pay = () => 1;\nexport const refund = () => 2;\n");
  clear();
  const t8 = await say(a.id, "add the pay function");
  c = await card(a.id, t8);
  t.check("8. a small change in a hard area (payment) IS reviewed", c?.review?.state === "done", JSON.stringify(c));
  rmSync(join(proj, "src/payment.ts"));

  // 6. settings
  setDiff("six");
  await C.call("settings.set", { patch: { second_review: "off" } });
  clear();
  await say(a.id, "again");
  await sleep(700);
  t.check("9. setting Off: no review", reviews().length === 0);
  await C.call("settings.set", { patch: { second_review: "auto" } });
  const plain = await newChat("claude-code", false);
  setDiff("seven");
  clear();
  await say(plain.id, "do it");
  await sleep(700);
  t.check("10. Auto: a chat without Auto model is not reviewed", reviews().length === 0);
  await C.call("settings.set", { patch: { second_review: "always" } });
  clear();
  const t11 = await say(plain.id, "do it again");
  c = await card(plain.id, t11);
  t.check("11. Always: any normal chat is reviewed", c?.review?.state === "done" && reviews().length === 1);
  await C.call("settings.set", { patch: { second_review: "auto" } });

  // 7. Codex wrote it -> Claude reviews
  await C.call("settings.set", { patch: { second_review: "always" } });
  const cx = await newChat("codex", false);
  setDiff("eight");
  clear();
  const t12 = await say(cx.id, "add the cart total");
  c = await card(cx.id, t12);
  t.check("12. Codex's work is reviewed by Claude (the other family), shown by name", c?.review?.state === "done" && /Claude/.test(c.review.by) && reviews().length === 1 && reviews()[0].bin === "claude", JSON.stringify(c) + JSON.stringify(reviews()));

  // 8. the plan is not finished
  await C.call("settings.set", { patch: { second_review: "auto" } });
  const pl = await newChat("claude-code");
  setDiff("nine", 8);
  await say(pl.id, "start the work");
  setDiff("nine");
  clear();
  await say(pl.id, `do the first part\nFAKE_DEVICE task_checkpoint ${JSON.stringify({ plan: [{ step: "Part one", status: "done" }, { step: "Part two", status: "pending" }] })}`);
  await sleep(800);
  t.check("13. while plan steps are still open the work is not finished: no review yet", reviews().length === 0);
  clear();
  const t14 = await say(pl.id, `now part two\nFAKE_DEVICE task_checkpoint ${JSON.stringify({ plan: [{ step: "Part one", status: "done" }, { step: "Part two", status: "done" }] })}`);
  c = await card(pl.id, t14);
  t.check("14. when the last step is done, the review runs", c?.review?.state === "done", JSON.stringify(c));
  C.close();
} finally {
  await rt.stop();
  rmSync(base, { recursive: true, force: true });
}
process.exit(t.finish());
