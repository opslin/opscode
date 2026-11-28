// Worker box: ONE worker's live box, used by the GODMODE / WARLORD / SHINOBI dock (crew.js) and by the voice chat.
// Plain DOM, no model tokens: everything comes from events Opscode already has. Styles: workerbox.css.
//
//   mountWorkerBox(container, info, handlers)   mounts the box in `container` (a placeholder such as
//                                               <div data-worker-box="w1">), or updates it if already mounted.
//   updateWorkerBox(container, info, handlers?) same, name for readability.
//   destroyWorkerBox(container)                 removes it and stops its animation.
//   renderWorkerStack(container, infos, handlers)  a keyed stack of boxes (2-3 workers, in order).
//   normalizeWorker(raw)                        accepts a voice `worker` event OR the dock shape (below).
//
// INFO (what you may pass; everything but `id` is optional)
//   id        string   worker id ("w1") or chat id
//   title     string   the work's name
//   engine    "claude-code" | "codex" | "antigravity" | "qoder" | "api" | ...
//   model     string   model name as shown ("Opus 5", "gpt-5.5")
//   kind?     string   "Fix" | "Build" | "Review" ... (small meta word)
//   state     "working" | "waiting" | "done" | "failed" | "stopped"
//   startedAt number (ms)   endedAt? number (ms)
//   current?  string   the thing it does now ("Reading products.ts"); the box keeps the last few as the live steps
//   steps?    [{ id?, verb, chip, done? }]   explicit steps (the dock has them); else built from `current`
//   files?    string[] | number   files it changed (names, or just a count as the voice event gives)
//   last?     string   the last thing it wrote (2 lines)
//   result?   string   short result for the footer when done / failed ; check? "Proved by" line
//   images?   [{ id, prompt, generating, src?, failed? }]
//   ask?      { callId, summary, detail? }   the approval question while state is "waiting"
//   emblem?, engineSvg?   optional pixel emblem URL / inline engine svg (dock). Else the engine mark is drawn from icons.js.
//   canOpen?  boolean  show the "Open full chat" link (default true)
//
// A voice `worker` event ({status:"running"|"complete"|"failed"|"interrupted"|"none", started_at, ended_at, current, files (count),
// waiting (count), ask:{call_id,summary,detail}, chat_id, engine, model, effort, title, id, project}) is accepted as is:
// pass it straight in, the box converts it with normalizeWorker().
//
// HANDLERS: { approve(info), refuse(info), open(info) }. `info.ask.callId` tells which question. The box disables its buttons
// after a click until the next update, so a double click cannot answer twice.

import { h } from "./dom.js";
import { icon } from "./icons.js";

const reduced = () => !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
const ENGINE_NAME = { "claude-code": "Claude Code", codex: "Codex", antigravity: "Antigravity", qoder: "Qoder", api: "API" };
const ENGINE_ICON = { "claude-code": "engine-claude", codex: "engine-codex", antigravity: "engine-antigravity", qoder: "engine-qoder" };
const STATE_LABEL = { working: "Working", waiting: "Needs your OK", done: "Done", failed: "Failed", stopped: "Stopped" };
const MAX_STEPS = 4;
const SEGMENTS = 24;

const clip = (s, n) => { const t = String(s ?? "").replace(/\s+/g, " ").trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
const elapsed = (ms) => { const s = Math.max(0, Math.round(ms / 1000)); return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`; };

/** Voice event or dock shape -> the box's info. Idempotent on an already normal info. */
export function normalizeWorker(w) {
  if (!w || typeof w !== "object") return { id: "?", title: "Work", state: "working", startedAt: Date.now() };
  if (!("status" in w) && !("chat_id" in w)) return w; // already the box shape
  const status = w.status;
  const waiting = (w.waiting ?? 0) > 0 || !!w.ask;
  const state = status === "complete" ? "done" : status === "failed" ? "failed" : status === "interrupted" ? "stopped" : waiting ? "waiting" : "working";
  const files = typeof w.files === "number" ? w.files : Array.isArray(w.files) ? w.files : 0;
  return {
    id: w.id ?? w.chat_id, chatId: w.chat_id, title: w.title ?? "Work", engine: w.engine ?? "api", model: w.model ?? "", ...(w.project ? { project: w.project } : {}),
    state, startedAt: w.started_at ?? Date.now(), ...(w.ended_at ? { endedAt: w.ended_at } : {}),
    ...(w.current ? { current: w.current } : {}), files,
    ...(w.ask ? { ask: { callId: w.ask.call_id, summary: w.ask.summary, ...(w.ask.permission ? { permission: w.ask.permission } : {}), ...(w.ask.detail ? { detail: w.ask.detail } : {}) } } : {}),
    ...(w.last ? { last: w.last } : {}), ...(w.result ? { result: w.result } : {}),
  };
}

// ---------- the pixel field (signals §13): one shared loop, only for boxes on screen and live ----------
const rnd = (n) => { const x = Math.sin(n * 127.1 + 311.7) * 43758.5453; return x - Math.floor(x); };
const isDark = () => { const t = document.documentElement.dataset.theme; return t ? t === "dark" : !!window.matchMedia?.("(prefers-color-scheme: dark)").matches; };
const fields = new Set();
let loop = 0;
let visible = typeof IntersectionObserver === "function" ? new IntersectionObserver((es) => { for (const e of es) { const f = e.target._wbField; if (f) f.onscreen = e.isIntersecting; } }) : null;

function drawField(f, now) {
  const { cv, ctx, el } = f;
  const W = el.clientWidth, H = el.clientHeight;
  if (!W || !H) return;
  const d = Math.min(2, window.devicePixelRatio || 1);
  if (cv.width !== Math.round(W * d) || cv.height !== Math.round(H * d)) { cv.width = Math.round(W * d); cv.height = Math.round(H * d); }
  ctx.setTransform(d, 0, 0, d, 0, 0);
  ctx.clearRect(0, 0, W, H);
  const P = 7, C = 5, dark = isDark(), t = reduced() || !f.live ? 1800 : now - f.t0;
  const pal = f.red ? ["#ff3b30", "#ff5a3c", "#ff8a80"] : ["#ff6a3d", "#ff8a5c", "#ffb48a"];
  const cols = Math.ceil(W / P), rows = Math.ceil(H / P), sweep = ((t % 5200) / 5200) * (cols + 30) - 15, tick = Math.floor(t / 260);
  for (let c = 0; c < cols; c++) {
    const fx = c / Math.max(1, cols - 1), mask = fx < 0.38 ? 0 : Math.min(1, (fx - 0.38) / 0.42);
    if (!mask) continue;
    for (let r = 0; r < rows; r++) {
      const n = rnd(c * 31 + r * 17);
      if (n < 0.42) continue;
      const band = Math.max(0, 1 - Math.abs(c - sweep + r * 0.6) / 7), tw = rnd(c * 7 + r * 13 + tick * 3.1) > 0.965 ? 0.55 : 0;
      const a = mask * ((dark ? 0.16 : 0.1) * n + band * (dark ? 0.75 : 0.5) + tw * (dark ? 0.8 : 0.5));
      if (a < 0.03) continue;
      ctx.globalAlpha = Math.min(1, a);
      ctx.fillStyle = band > 0.6 ? pal[2] : band > 0.25 || tw ? pal[1] : pal[0];
      ctx.fillRect(c * P + 1, r * P + 1, C, C);
    }
  }
  ctx.globalAlpha = 1;
}
function tickFields(now) {
  loop = 0;
  if (document.hidden) { loop = requestAnimationFrame(tickFields); return; }
  let moving = false;
  for (const f of fields) {
    if (!f.el.isConnected) { stopField(f.el); continue; }
    if (!f.live || reduced()) continue;
    moving = true;
    if (f.onscreen && now - f.last > 33) { drawField(f, now); f.last = now; }
  }
  if (moving) loop = requestAnimationFrame(tickFields);
}
/** live=true animates (working / waiting); live=false draws one still frame (failed); null removes the field. */
function setField(el, mode, red) {
  if (mode === null) { stopField(el); return; }
  let f = el._wbField;
  if (!f) {
    const cv = h("canvas", { class: "wb-fx", "aria-hidden": "true" });
    el.append(cv);
    f = el._wbField = { el, cv, ctx: cv.getContext("2d"), t0: performance.now(), last: 0, live: true, red, onscreen: true };
    visible?.observe(el);
    new ResizeObserver(() => { if (el.isConnected && el._wbField) drawField(f, performance.now()); }).observe(el);
    fields.add(f);
  }
  f.live = mode; f.red = red;
  drawField(f, performance.now());
  if (mode && !loop) loop = requestAnimationFrame(tickFields);
}
function stopField(el) {
  const f = el._wbField;
  if (!f) return;
  fields.delete(f); visible?.unobserve(el); f.cv.remove(); el._wbField = null;
}
document.addEventListener("visibilitychange", () => { if (!document.hidden && !loop && fields.size) loop = requestAnimationFrame(tickFields); });

// ---------- one shared clock: elapsed times tick once a second while any box works ----------
const clocks = new Set();
let clockTimer = 0;
function setClock(rec, on) {
  if (on) clocks.add(rec); else clocks.delete(rec);
  if (clocks.size && !clockTimer) clockTimer = setInterval(() => { for (const r of clocks) { if (!r.el.isConnected) { clocks.delete(r); continue; } paintTime(r); } if (!clocks.size) { clearInterval(clockTimer); clockTimer = 0; } }, 1000);
}

// ---------- pieces ----------
/** The 3x3 pixel loader: `red` for needs-you, `md` = 6px cells. */
export function pixelLoader(cls = "") {
  const order = [0, 1, 2, 7, null, 3, 6, 5, 4];
  return h("span", { class: `wb-px ${cls}`.trim(), "aria-hidden": "true" }, ...order.map((k) => (k === null ? h("i") : h("i", { "data-k": "", ...(k === 0 ? { "data-first": "" } : {}), style: `--k:${k}` }))));
}
const engineMark = (info) => {
  if (info.emblem) return h("img", { src: info.emblem, alt: "" });
  if (info.engineSvg) { const s = h("span", { class: "wb-engine" }); s.innerHTML = info.engineSvg; return s; }
  try { return icon(ENGINE_ICON[info.engine] ?? "key"); } catch { return icon("key"); }
};
const stepNode = (s, now) => h("div", { class: `wb-step ${now ? "now" : "old"}`, "data-step": s.id ?? "" },
  h("span", { class: "wb-lead" }, now ? pixelLoader() : icon("check")),
  h("span", { class: "wb-verb" }, s.verb), s.chip ? h("span", { class: "wb-chipf", title: s.chip }, s.chip) : null);

/** "Reading products.ts" -> { verb: "Reading", chip: "products.ts" } (the verb is its first word when it ends in -ing). */
function splitCurrent(text) {
  const t = clip(text, 90);
  const m = /^([A-Z][a-z]+ing(?: the web| files)?)\s+(.*)$/.exec(t);
  return m ? { verb: m[1], chip: m[2] } : { verb: t, chip: "" };
}

function stepsOf(rec, info) {
  if (info.steps?.length) return info.steps.slice(-MAX_STEPS).map((s, i, a) => ({ ...s, now: info.state === "working" || info.state === "waiting" ? i === a.length - 1 && !s.done : false }));
  // The voice event only has `current`: keep the last few distinct values as the live steps.
  const cur = info.current ? clip(info.current, 90) : "";
  if (cur && rec.hist[rec.hist.length - 1] !== cur) { rec.hist.push(cur); if (rec.hist.length > 12) rec.hist.shift(); }
  const live = info.state === "working" || info.state === "waiting";
  return rec.hist.slice(-MAX_STEPS).map((t, i, a) => ({ ...splitCurrent(t), id: `h${i}`, now: live && i === a.length - 1 }));
}
const fileNames = (f) => (Array.isArray(f) ? f : []);
const fileCount = (f) => (Array.isArray(f) ? f.length : Number(f) || 0);

function progressOf(info, steps) {
  if (info.state === "done") return 1;
  if (info.state === "failed" || info.state === "stopped") return Math.min(0.9, (8 + steps * 9) / 100);
  // A worker's own progress is not known; steps taken make a fair, never-finishing estimate (never past 90%).
  return Math.min(0.9, (8 + steps * 9 + (fileCount(info.files) || 0) * 5) / 100);
}

function paintTime(rec) {
  const i = rec.info, running = i.state === "working" || i.state === "waiting";
  const ms = (running ? Date.now() : i.endedAt ?? Date.now()) - (i.startedAt ?? Date.now());
  const txt = running ? elapsed(ms) : i.state === "stopped" ? `Stopped after ${elapsed(ms)}` : `${i.state === "failed" ? "Failed after" : "Worked for"} ${elapsed(ms)}`;
  if (rec.time && rec.time.textContent !== txt) rec.time.textContent = txt;
}

function build(rec, handlers) {
  const el = rec.el = h("div", { class: "wb", role: "group" });
  rec.name = h("span", { class: "wb-name" });
  rec.meta = h("span", { class: "wb-meta" });
  rec.mark = h("span", { class: "wb-mark" });
  rec.chip = h("span", { class: "wb-chip" });
  rec.time = h("span", { class: "wb-time" });
  el.append(
    h("div", { class: "wb-head" }, rec.mark, h("div", { class: "wb-id" }, rec.name, rec.meta), h("div", { class: "wb-side" }, rec.chip, rec.time)),
    (rec.bar = h("div", { class: "wb-bar", "aria-hidden": "true" }, ...Array.from({ length: SEGMENTS }, () => h("i")))),
    (rec.body = h("div", { class: "wb-body" })),
    (rec.foot = h("div", { class: "wb-foot" }, (rec.result = h("div", { class: "wb-result" })), (rec.open = h("button", { class: "wb-open", type: "button", title: "Open this worker's own chat", onclick: () => rec.handlers.open?.(rec.info) }, "Open full chat", icon("arrow-up-right"))))),
  );
}

function paint(rec) {
  const i = rec.info, el = rec.el;
  const running = i.state === "working" || i.state === "waiting";
  el.dataset.state = i.state;
  el.dataset.worker = String(i.id ?? "");
  el.setAttribute("aria-label", `Worker ${i.title}: ${STATE_LABEL[i.state] ?? i.state}`);
  if (running) el.setAttribute("aria-live", "polite"); else el.removeAttribute("aria-live");
  rec.name.textContent = i.title || "Work";
  rec.name.title = i.title || "";
  // header meta: engine · model · kind (mono for the model)
  const parts = [ENGINE_NAME[i.engine] ?? i.engine, i.model, i.kind, i.project && i.project !== i.title ? i.project : ""].filter(Boolean);
  rec.meta.replaceChildren(...parts.flatMap((p, k) => [k ? h("span", { class: "wb-dot" }, "·") : null, h("span", { class: p === i.model ? "wb-mono" : "" }, p)].filter(Boolean)));
  // engine mark + status square
  const markKey = `${i.engine}|${i.emblem ?? ""}|${i.engineSvg ? 1 : 0}`;
  if (rec.markKey !== markKey) { rec.markKey = markKey; rec.mark.replaceChildren(engineMark(i), h("span", { class: "wb-sq" })); }
  // status chip
  const chipKey = i.state;
  if (rec.chipKey !== chipKey) {
    rec.chipKey = chipKey;
    const lead = i.state === "working" ? pixelLoader() : i.state === "waiting" ? pixelLoader("red") : i.state === "done" ? icon("check") : i.state === "failed" ? icon("x") : icon("stop");
    rec.chip.replaceChildren(lead, STATE_LABEL[i.state] ?? i.state);
  }
  paintTime(rec);
  setClock(rec, running);

  const steps = stepsOf(rec, i);
  // progress bar: only while live (and at the end, full green when done)
  const prog = progressOf(i, steps.length);
  const on = Math.round(prog * SEGMENTS);
  rec.bar.hidden = i.state === "stopped";
  [...rec.bar.children].forEach((c, k) => { const cls = k < on ? "on" : k === on && running ? "now" : ""; if (c.className !== cls) c.className = cls; });

  // body: live steps, files, last written, pictures, approval
  const body = [];
  if (steps.length) {
    const box = h("div", { class: "wb-steps" });
    for (const s of steps) box.append(stepNode(s, !!s.now));
    body.push(box);
  } else if (running) {
    body.push(h("div", { class: "wb-steps" }, stepNode({ verb: "Starting", chip: "" }, true)));
  }
  const n = fileCount(i.files), names = fileNames(i.files);
  if (n) body.push(h("div", { class: "wb-files" }, h("span", { class: "wb-n" }, `Changed ${n} ${n === 1 ? "file" : "files"}`), ...names.slice(0, 4).map((f) => h("span", { class: "wb-file", title: f }, String(f).split("/").pop())), names.length > 4 ? h("span", { class: "wb-n" }, `+${names.length - 4}`) : null));
  if (i.last) body.push(h("div", { class: "wb-last" }, h("span", {}, clip(i.last, 220))));
  if (i.images?.length) {
    body.push(h("div", { class: "wb-imgs" }, ...i.images.map((im) => h("div", { class: `wb-img${im.failed ? " failed" : ""}`, "data-image": im.id, title: im.prompt || "Image" },
      im.src ? h("img", { src: im.src, alt: im.prompt || "Picture" }) : im.generating ? pixelLoader("md") : h("span", {}, "Failed")))));
  }
  if (i.state === "waiting" && i.ask) {
    const answered = rec.answered === i.ask.callId;
    const ok = h("button", { class: "wb-btn sig", type: "button", disabled: answered, onclick: () => { rec.answered = i.ask.callId; paint(rec); rec.handlers.approve?.(i); } }, icon("check"), "Approve");
    const no = h("button", { class: "wb-btn", type: "button", disabled: answered, onclick: () => { rec.answered = i.ask.callId; paint(rec); rec.handlers.refuse?.(i); } }, icon("x"), "Refuse");
    body.push(h("div", { class: "wb-ask", role: "alertdialog", "aria-label": "Needs your OK" },
      h("div", { class: "wb-ask-q" }, i.ask.summary || "This worker needs your OK."),
      i.ask.detail ? h("div", { class: "wb-ask-d" }, i.ask.detail) : null,
      i.ask.permission ? h("div", { class: "wb-ask-d" }, i.ask.permission.label + (i.ask.permission.suggested ? "?" : "")) : null,
      h("div", { class: "wb-ask-btns" }, ok, no, i.ask.permission && rec.handlers.always
        ? h("button", { class: "wb-btn", type: "button", disabled: answered, onclick: () => { rec.answered = i.ask.callId; paint(rec); rec.handlers.always(i); } }, "Always for this project") : null)));
  }
  // Replace body only when its shape changed enough to matter: simple and flicker-free enough at this size.
  rec.body.replaceChildren(...body);

  // footer: result + open link
  const res = [];
  if (i.state === "done") res.push(h("b", {}, i.result || "Done"));
  else if (i.state === "failed") res.push(h("b", {}, i.result || "Stopped with an error"));
  else if (i.state === "stopped") res.push(h("b", {}, i.result || "Stopped before it finished"));
  else if (i.state === "waiting") res.push(h("span", {}, "Paused until you answer"));
  else res.push(h("span", {}, i.current ? "" : "Thinking…"));
  if (i.check && !running) res.push(h("span", { class: "wb-proof", title: i.check }, `Proved by: ${i.check}`));
  rec.result.replaceChildren(...res.filter(Boolean));
  rec.open.hidden = i.canOpen === false;

  // the signal field: ember while working, red while waiting, a still red frame when failed, none when calm
  if (i.state === "working") setField(el, true, false);
  else if (i.state === "waiting") setField(el, true, true);
  else if (i.state === "failed") setField(el, false, true);
  else setField(el, null);
}

// ---------- public API ----------
/** Mount (or update) the box inside `container`. Returns { el, update(info, handlers?), destroy() }. */
export function mountWorkerBox(container, info, handlers = {}) {
  let rec = container._wb;
  if (!rec) {
    rec = container._wb = { info: null, handlers, hist: [], answered: null, markKey: "", chipKey: "" };
    build(rec, handlers);
    container.replaceChildren(rec.el);
  }
  if (handlers && (handlers.approve || handlers.refuse || handlers.open)) rec.handlers = handlers;
  const next = normalizeWorker(info);
  if (rec.info && rec.info.state === "waiting" && next.state === "waiting" && rec.info.ask?.callId !== next.ask?.callId) rec.answered = null;
  if (next.state !== "waiting") rec.answered = null;
  rec.info = next;
  paint(rec);
  return { el: rec.el, update: (n, hd) => mountWorkerBox(container, n, hd ?? rec.handlers), destroy: () => destroyWorkerBox(container) };
}
export const updateWorkerBox = (container, info, handlers) => mountWorkerBox(container, info, handlers);

export function destroyWorkerBox(container) {
  const rec = container._wb;
  if (!rec) return;
  setClock(rec, false);
  stopField(rec.el);
  rec.el.remove();
  container._wb = null;
}

/**
 * A keyed stack: one box per info, in the given order. Each box keeps its own state; one finishing never hides the others.
 * `container` is yours; the stack owns its children.
 */
export function renderWorkerStack(container, infos, handlers = {}) {
  container.classList.add("wb-stack");
  const seen = new Set();
  let prev = null;
  for (const raw of infos) {
    const info = normalizeWorker(raw);
    const key = String(info.id);
    seen.add(key);
    let slot = [...container.children].find((c) => c.dataset?.wbSlot === key);
    if (!slot) slot = h("div", { "data-wb-slot": key });
    if (slot.previousElementSibling !== prev || slot.parentElement !== container) prev ? prev.after(slot) : container.prepend(slot);
    mountWorkerBox(slot, info, handlers);
    prev = slot;
  }
  for (const c of [...container.children]) if (c.dataset?.wbSlot && !seen.has(c.dataset.wbSlot)) { destroyWorkerBox(c); c.remove(); }
}
