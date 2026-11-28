// Shared voice controls. Credentials live only in the key card's closure, never in a DOM value or attribute.
import { h } from './dom.js';
import { state, nav, toast } from './store.js';
import { pixelLoader } from './workerbox.js';

export const voiceEngine = () => state.settings?.tts_engine === 'sarvam' ? 'sarvam' : 'local';
export const openVoiceSettings = () => nav.openSettings('voice');
export const addSarvamCredits = () => window.open('https://indus.sarvam.ai/billing', '_blank', 'noopener');
export const voiceLanguage = (v) => v.language === 'enhi' ? 'English + Hindi' : new Intl.DisplayNames(['en'], { type: 'language' }).of(v.language);
export const voiceGroups = [
  ['English + Hindi', v => v.language === 'enhi'], ['English', v => v.language === 'en'],
  ['Hindi', v => v.language === 'hi'], ['More languages', v => !['enhi', 'en', 'hi'].includes(v.language)],
];
let current = null;
let blocked = null;
let draftCard = null;
const listeners = new Set();
export function sarvamStatus() { return current; }
export function acceptSarvamStatus(status) {
  if (draftCard?.isConnected) status = { ...status, status: 'untested', tested_at: null };
  else draftCard = null;
  if (['bad_key', 'no_credits'].includes(status.status)) blocked = status.status;
  else if (['connected', 'none', 'untested'].includes(status.status)) blocked = null;
  current = { ...status, blocked };
  for (const fn of listeners) fn(current);
}
export function watchSarvam(fn, el) {
  const notify = status => { if (el.isConnected) fn(status); else listeners.delete(notify); };
  listeners.add(notify);
  if (current) fn(current);
  void state.client.call('sarvam.status', {}).then(status => { if (el.isConnected) acceptSarvamStatus(status); }).catch(() => { if (el.isConnected) fn({ status: 'error' }); });
}
export async function testSarvam() {
  try { acceptSarvamStatus(await state.client.call('sarvam.test', {})); } catch (e) { toast(e.message); }
}
export function engineControl(onChange, setup = false) {
  const reason = h('div', { class: 'sv-help', role: 'status' });
  const setupLink = setup ? h('button', { class: 'sv-link', type: 'button', onclick: openVoiceSettings }, 'Set up in Settings') : null;
  const buttons = ['local', 'sarvam'].map(id => h('button', { type: 'button', class: 'pxwave', role: 'radio', dataset: { engine: id }, onclick: async () => {
    if (id === voiceEngine()) return;
    try {
      const { settings } = await state.client.call('settings.set', { patch: { tts_engine: id } });
      state.settings = settings; sync(); await onChange?.(id);
    } catch (e) { toast(e.message); }
  } }, id === 'local' ? 'Local' : 'Sarvam'));
  const el = h('div', { class: 'sv-engine' }, h('div', { class: 'sv-segment', role: 'radiogroup', 'aria-label': 'Speaking engine' }, ...buttons), reason,
    setupLink);
  function sync() {
    const engine = voiceEngine(), connected = current?.status === 'connected' && !current?.blocked;
    for (const b of buttons) { b.setAttribute('aria-checked', String(b.dataset.engine === engine)); b.disabled = b.dataset.engine === 'sarvam' && engine !== 'sarvam' && !connected; }
    reason.textContent = connected ? '' : 'Connect a tested key to use Sarvam.';
    reason.hidden = connected;
    if (setupLink) setupLink.hidden = connected;
  }
  sync(); watchSarvam(sync, el);
  return el;
}

// A sparse pixel field with a diagonal wave, held behind the signal content. One still frame for reduced motion.
export function signalBox(...content) {
  const canvas = h('canvas', { class: 'sv-field', 'aria-hidden': 'true' });
  const el = h('div', { class: 'sv-signal', role: 'alert' }, canvas, h('div', { class: 'sv-signal-content' }, ...content));
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  let timer;
  const draw = () => {
    if (!el.isConnected) { clearInterval(timer); return; }
    if (document.hidden || !el.getBoundingClientRect().height) return;
    const w = el.clientWidth, hh = el.clientHeight;
    if (canvas.width !== w || canvas.height !== hh) { canvas.width = w; canvas.height = hh; }
    const g = canvas.getContext('2d'); g.clearRect(0, 0, w, hh);
    const dark = getComputedStyle(el).colorScheme === 'dark';
    const band = reduced.matches ? .7 : (performance.now() % 5200) / 5200;
    for (let x = Math.floor(w * .38); x < w; x += 7) for (let y = 5; y < hh; y += 7) {
      if ((x * 13 + y * 7) % 11 > 5) continue;
      const a = Math.max(0, 1 - Math.abs(x / w - y / Math.max(hh, 1) * .15 - band) * 10);
      g.fillStyle = `rgba(255,59,48,${((dark ? .16 : .1) + a * (dark ? .59 : .4)) * (x / w - .38)})`;
      g.fillRect(x, y, 5, 5);
    }
  };
  // Wait until the caller mounts this node, without leaving a permanent observer or animation behind.
  requestAnimationFrame(() => { if (!el.isConnected) return; draw(); if (!reduced.matches) timer = setInterval(draw, 34); });
  return el;
}
export function sarvamKeyCard() {
  let draft = '', dirty = false, busy = false;
  const field = h('input', { class: 'input sv-key', type: 'text', autocomplete: 'off', spellcheck: false, 'aria-label': 'Sarvam API key', placeholder: 'Paste your Sarvam API key' });
  const statusLine = h('div', { class: 'sv-status', role: 'status', 'aria-live': 'polite' });
  const usage = h('p', { class: 'sv-usage' });
  const error = h('div');
  const test = h('button', { class: 'pxwave sv-btn sv-primary', type: 'button', onclick: async () => {
    busy = true; draftCard = null; paint();
    try {
      if (dirty) { const key = draft; draft = ''; dirty = false; field.value = ''; acceptSarvamStatus(await state.client.call('sarvam.setKey', { key })); }
      await testSarvam();
    } catch (e) { toast(e.message); } finally { busy = false; paint(); }
  } }, 'Test and connect');
  const remove = h('button', { class: 'pxwave sv-btn', type: 'button', onclick: async () => {
    try { draftCard = null; draft = ''; dirty = false; acceptSarvamStatus(await state.client.call('sarvam.clearKey', {})); paint(); } catch (e) { toast(e.message); }
  } }, 'Remove key');
  const el = h('div', { class: 'sv-key-card' }, h('label', { class: 'sv-label' }, 'Sarvam API key', field), h('div', { class: 'sv-actions' }, test, remove), statusLine, error, usage);
  function edited(value) { draftCard = el; draft = value.slice(0, 200); dirty = true; field.value = draft ? (draft.length > 4 ? `•••• ${draft.slice(-4)}` : '••••') : ''; acceptSarvamStatus({ ...(current ?? {}), status: 'untested', tested_at: null }); paint(); }
  field.addEventListener('paste', e => { e.preventDefault(); edited(e.clipboardData.getData('text').trim()); });
  field.addEventListener('beforeinput', e => {
    e.preventDefault();
    if (e.inputType.startsWith('delete')) edited(field.selectionStart !== field.selectionEnd ? '' : draft.slice(0, -1));
    else if (e.data) edited((field.selectionStart !== field.selectionEnd ? '' : draft) + e.data);
  });
  // Autofill/composition fallback: immediately remove the raw value, never set it as an attribute.
  field.addEventListener('input', () => edited(field.value));
  function paint() {
    const s = current ?? { status: 'none' }, code = dirty ? 'untested' : s.blocked ?? s.status;
    if (!dirty) field.value = s.key_hint ? `•••• ${s.key_hint}` : '';
    const testing = busy || s.status === 'testing';
    field.disabled = testing;
    test.disabled = testing || (dirty ? !draft : s.status === "none");
    remove.disabled = testing || (!draft && s.status === "none");
    test.replaceChildren(...(testing ? [pixelLoader(), 'Testing…'] : ['Test and connect']));
    const labels = { none: 'Not tested', untested: 'Not tested', testing: 'Testing connection…', connected: 'Connected', bad_key: 'Key not accepted', no_credits: 'No credits left', rate_limited: 'Too many requests, try again', offline: 'No internet', error: 'Could not connect. Test again.' };
    statusLine.dataset.status = code;
    statusLine.replaceChildren(h('span', { class: 'sv-dot', 'aria-hidden': 'true' }), h('span', {}, labels[code] ?? labels.error),
      ...(code === 'connected' && s.tested_at ? [h('span', { class: 'sv-mono' }, ` · tested ${new Date(s.tested_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })}`)] : []));
    error.replaceChildren(...(['bad_key', 'no_credits'].includes(code) ? [signalBox(
      h('strong', {}, labels[code]),
      h('p', {}, code === 'no_credits' ? 'Your key works, but the Sarvam balance is empty. Voice Mode shows replies as text until you add credits.' : 'Sarvam did not accept this key. Paste a new key and test it.'),
      h('div', { class: 'sv-actions' },
        code === 'no_credits' ? h('button', { class: 'pxwave sv-btn sv-primary', type: 'button', onclick: addSarvamCredits }, 'Add credits') : null,
        h('button', { class: `pxwave sv-btn${code === 'bad_key' ? ' sv-primary' : ''}`, type: 'button', disabled: testing, onclick: () => test.click() }, 'Test again')))] : []));
    statusLine.hidden = ['bad_key', 'no_credits'].includes(code);
    const chars = s.usage?.chars ?? 0;
    if (chars === 0) usage.replaceChildren('Nothing used yet this month');
    else usage.replaceChildren('This month: ', h('span', { class: 'sv-mono' }, chars.toLocaleString('en-IN')), ' characters · ', h('span', { class: 'sv-mono' }, `≈ ₹${(s.rupees_month ?? 0).toFixed(2)}`), ' incl. GST · ', h('span', { class: 'sv-mono' }, chars < 820 ? '< 1' : `≈ ${Math.round(chars / 820)}`), ' min of speech');
  }
  paint(); watchSarvam(paint, el);
  return el;
}

export function creditNotice(code) {
  if (!['bad_key', 'no_credits'].includes(code)) return h('div', { class: 'sv-warning', role: 'status' }, code === 'rate_limited' ? 'Too many requests, try again' : code === 'offline' ? 'No internet' : 'Speech could not be played. Test your key in Settings.');
  const credits = code === 'no_credits';
  return signalBox(h('strong', {}, credits ? 'Sarvam credits are finished' : 'Your Sarvam key stopped working'),
    credits ? h('p', {}, 'Replies show as text until you add credits.') : null,
    h('div', { class: 'sv-actions' },
      h('button', { class: 'pxwave sv-btn sv-primary', type: 'button', onclick: credits ? addSarvamCredits : openVoiceSettings }, credits ? 'Add credits' : 'Change key'),
      h('button', { class: 'pxwave sv-btn', type: 'button', disabled: current?.status === 'testing', onclick: async e => { e.currentTarget.disabled = true; await testSarvam(); if (e.target.isConnected) e.target.disabled = false; } }, ...(current?.status === 'testing' ? [pixelLoader(), 'Testing…'] : ['Test again'])),
      h('button', { class: 'pxwave sv-btn', type: 'button', onclick: async () => { try { await state.client.call('settings.set', { patch: { tts_engine: 'local' } }); } catch (e) { toast(e.message); } } }, 'Use local voice')));
}
