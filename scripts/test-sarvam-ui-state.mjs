// Socket-free checks for the main-process voice UI adapters. Run after npm run build.
import assert from 'node:assert/strict';
import { NotchModel } from '../dist/main/notchState.js';
import { MobileWorkspace } from '../dist/main/mobileWorkspace.js';

const notch = new NotchModel();
notch.sarvam('no_credits', true, 1);
assert.equal(notch.snapshot().pose, 'needs');
assert.equal(notch.snapshot().counts.needs, 1);
assert.equal(notch.snapshot().sessions[0].title, 'Sarvam credits are finished');
const pulse = notch.snapshot().pulse.seq;
notch.sarvam('no_credits', true, 2);
assert.equal(notch.snapshot().pulse.seq, pulse, 'repeated failures should not repeatedly alert');
notch.setChats([], []);
notch.sarvam('offline');
assert.equal(notch.snapshot().counts.needs, 1, 'a failed retest must preserve the credit notice');
notch.sarvam('connected');
assert.equal(notch.snapshot().counts.needs, 0);
notch.sarvam('bad_key');
assert.equal(notch.snapshot().sessions[0].line, 'Your Sarvam key stopped working');
notch.sarvam('bad_key', false);
assert.equal(notch.snapshot().counts.needs, 0, 'choosing local clears the Sarvam needs-you item');
console.log('PASS Sarvam notch needs-you, deduplication, blocked retest, recovery and local switch');

const settings = { tts_engine: 'local', voice_locale: 'auto', tts_locale: 'en', voice_tts_voice: 'en-local', sarvam_voice: 'shubh_enhi_companion', secret: 'private' };
const local = [{ id: 'en-local', name: 'Local', language: 'en' }];
const sarvam = [{ id: 'shubh_enhi_companion', name: 'Shubh', language: 'enhi', style: 'companion' }];
const calls = [];
let connected = true;
const client = { call: async (method, params) => {
  calls.push([method, params]);
  if (method === 'settings.get') return { settings: { ...settings } };
  if (method === 'voice.locales') return { speech: ['en', 'hi'] };
  if (method === 'tts.status') return { installed: true, languages: ['en', 'hi'], voices: settings.tts_engine === 'sarvam' ? sarvam : local };
  if (method === 'settings.set') {
    if (params.patch.tts_engine === 'sarvam' && !connected) throw new Error('Test and connect your Sarvam key first.');
    Object.assign(settings, params.patch); return { settings };
  }
  throw new Error(`Unexpected RPC: ${method}`);
} };
const phone = new MobileWorkspace(() => client);
try {
  const first = await phone.request('phone', { op: 'voice.settings' });
  assert.equal(first.settings.tts_engine, 'local');
  assert.deepEqual(first.voices, local);
  assert.equal(first.settings.secret, undefined);
  await phone.request('phone', { op: 'voice.settings.set', field: 'tts_engine', value: 'sarvam' });
  const active = await phone.request('phone', { op: 'voice.settings' });
  assert.deepEqual(active.voices, sarvam);
  assert.equal(active.settings.voice_tts_voice, settings.sarvam_voice);
  await phone.request('phone', { op: 'voice.settings.set', field: 'voice_tts_voice', value: sarvam[0].id });
  assert.deepEqual(calls.at(-1), ['settings.set', { patch: { sarvam_voice: sarvam[0].id } }]);
  await phone.request('phone', { op: 'voice.settings.set', field: 'tts_locale', value: 'hinglish' });
  await assert.rejects(phone.request('phone', { op: 'voice.settings.set', field: 'voice_tts_voice', value: local[0].id }), /available language or voice/);
  await assert.rejects(phone.request('phone', { op: 'voice.settings.set', field: 'secret', value: 'x' }), /valid voice setting/);
  connected = false;
  await assert.rejects(phone.request('phone', { op: 'voice.settings.set', field: 'tts_engine', value: 'sarvam' }), /Test and connect/);
  console.log('PASS Sarvam phone engine, active catalog, voice selection, language and validation');
} finally { phone.stop(); }
