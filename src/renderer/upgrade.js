// The Upgrade button (self-improve part 3, docs/self-improve-plan.md): bottom of the sidebar, between the person's name and
// Settings. Neutral at rest; on hover it opens like the notch (pure black in light mode, a pixel wave of black and dark-red cells
// fading out from the pointer, a few burning red, ember and peach). An ember square marks it only while today's report has
// problems the person has not seen yet (runtime upgrade.status). ⌘U and the command palette open the same chat.

import { h } from "./dom.js";
import { icon } from "./icons.js";

const reduced = () => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

/** The button's tooltip and label for a status ({ led, new_count, problems, score } or null while unknown). */
export function upgradeTip(status) {
  if (status?.led) return `Upgrade (⌘U): ${status.new_count} new ${status.new_count === 1 ? "problem" : "problems"} in today's report`;
  return "Upgrade (⌘U): today's report, and fix or add to Opscode";
}

export function upgradeButton(status, onClick) {
  const led = !!status?.led;
  return h("button", { class: "sb-upgrade no-drag pxwave", type: "button", title: upgradeTip(status), "aria-label": led ? upgradeTip(status) : "Upgrade", dataset: { led: led ? "on" : "off" }, onclick: onClick },
    icon("upgrade"), h("span", { class: "sb-upgrade-label" }, "Upgrade"),
    led ? h("i", { class: "sb-upgrade-led", "aria-hidden": "true" }) : null);
}

/** The small tag in an Upgrade chat's header and its sidebar row. */
export function upgradeTag() {
  return h("span", { class: "upg-tag", title: "Upgrade chat: works on Opscode itself, waits for your OK before changing anything" }, icon("upgrade"), "Upgrade");
}

// ---- the notch pixel wave (design skill: references/motion.md, ported from the gallery's pxBurst) ---------------------------
const PAL = ["#000", "#050101", "#0d0302", "#1a0604", "#2b0905"];

/** One wave over `el` from (x, y). strong = a press (faster, more hot cells). */
export function pixelWave(el, x, y, strong = false, startedAt = performance.now()) {
  if (reduced() || el.disabled) return;
  const r = el.getBoundingClientRect();
  if (r.width < 12 || r.height < 12) return;
  let cv = el.querySelector(":scope > canvas.pxfx");
  if (!cv) { cv = document.createElement("canvas"); cv.className = "pxfx"; cv.setAttribute("aria-hidden", "true"); el.prepend(cv); }
  cancelAnimationFrame(cv._raf);
  const slow = window.pxSlow || 1;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const W = Math.ceil(r.width), H = Math.ceil(r.height), cell = H > 56 ? 6 : 4;
  cv.width = W * dpr; cv.height = H * dpr;
  const g = cv.getContext("2d");
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  const ox = Math.max(0, Math.min(W, x - r.left)), oy = Math.max(0, Math.min(H, y - r.top));
  const SPREAD = (strong ? 170 : 230) * slow, JIT = (strong ? 70 : 100) * slow, FADE = (strong ? 190 : 230) * slow, HOT = strong ? 0.3 : 0.11;
  const max = Math.hypot(Math.max(ox, W - ox), Math.max(oy, H - oy)) || 1;
  const cells = [];
  for (let cy = 0; cy < H; cy += cell) for (let cx = 0; cx < W; cx += cell) {
    const d = Math.hypot(cx + cell / 2 - ox, cy + cell / 2 - oy) / max, rn = Math.random();
    cells.push({ x: cx, y: cy, at: d * SPREAD + rn * JIT, base: PAL[(Math.random() * PAL.length) | 0],
      hot: rn > 1 - HOT ? (rn > 1 - HOT * 0.3 ? "#ffb48a" : rn > 1 - HOT * 0.6 ? "#ff6a3d" : "#ff3b30") : null });
  }
  const step = (now) => {
    const t = now - startedAt;
    let live = 0;
    g.clearRect(0, 0, W, H);
    for (const c of cells) {
      const k = (t - c.at) / FADE;
      if (k >= 1) continue;
      live++;
      if (k < 0) { g.globalAlpha = 1; g.fillStyle = c.base; g.fillRect(c.x, c.y, cell, cell); continue; }
      g.globalAlpha = 1 - k;
      g.fillStyle = c.hot && k < 0.6 ? c.hot : c.base;
      g.fillRect(c.x + k * 1.2, c.y + k * 1.2, cell - k * 2.4, cell - k * 2.4);
    }
    g.globalAlpha = 1;
    if (live) cv._raf = requestAnimationFrame(step); else g.clearRect(0, 0, W, H);
  };
  cv._raf = requestAnimationFrame(step);
}

/** Hover and press waves for every `.pxwave` control (only the Upgrade button for now). Installed once. */
export function installPixelWave(root = document) {
  if (root.__pxwave) return;
  root.__pxwave = true;
  const last = new WeakMap();
  root.addEventListener("pointerover", (e) => {
    const el = e.target.closest?.(".pxwave");
    if (!el || el.contains(e.relatedTarget)) return;
    const now = performance.now();
    if (now - (last.get(el) || 0) < 250) return;
    last.set(el, now);
    pixelWave(el, e.clientX, e.clientY, false);
  });
  root.addEventListener("pointerdown", (e) => {
    const el = e.target.closest?.(".pxwave");
    if (el && !e.button) pixelWave(el, e.clientX, e.clientY, true);
  });
}
