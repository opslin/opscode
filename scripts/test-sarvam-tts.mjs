// Bundle runtime sources and exercise Sarvam against a local HTTP server. No full build, real key or external network needed.
import { mkdtempSync, rmSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import { build } from "esbuild";
import { reporter, sleep, waitFor } from "./lib/harness.mjs";
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const out = mkdtempSync(join(tmpdir(), "sarvam-tts-"));
const t = reporter();
let server, tts, agent, chats;
try {
  await build({ entryPoints: Object.fromEntries([['sarvam', 'tts/sarvam'], ['tts', 'tts/index'], ['settings', 'settings'], ['language', 'voiceagent/language'], ['agent', 'voiceagent/index'], ['chats', 'chats'], ['methods', 'methods']].map(([k,v]) => [k, join(root, `src/runtime/${v}.ts`)])), bundle: true, splitting: true, platform: "node", format: "esm", banner: {js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);'}, outdir: out, external: ["sherpa-onnx-node", "node-pty", "ws"], outExtension: { ".js": ".mjs" }, logLevel: "silent" });
  const { SarvamService } = await import(join(out, "sarvam.mjs"));
  const { TtsService } = await import(join(out, "tts.mjs"));
  const { SettingsStore, validateSettingsPatch } = await import(join(out, "settings.mjs"));
  const { replyGuide, voiceHint } = await import(join(out, "language.mjs"));
  const { buildMethods } = await import(join(out, "methods.mjs"));
  const events = [], requests = [];
  let restCode = 200, streamCodes = [], hold = false, aborted = false, disconnects = 0;
  const pcm = Buffer.from([1, 0, 255, 127, 2, 0]);
  server = createServer(async (req, res) => {
    let raw = ""; for await (const chunk of req) raw += chunk;
    requests.push({ path: req.url, headers: req.headers, body: JSON.parse(raw) });
    if (req.url === '/text-to-speech') { res.writeHead(restCode, { 'content-type': 'application/json' }); res.end(JSON.stringify(restCode === 200 ? { request_id: 'test', audios: [pcm.toString('base64')] } : { error: 'secret-test-key-1234' })); return; }
    if (disconnects > 0) { disconnects--; res.destroy(); return; }
    const code = streamCodes.shift() ?? 200;
    res.writeHead(code);
    if (code !== 200) { res.end('secret-test-key-1234'); return; }
    if (hold) { res.write(pcm.subarray(0, 1)); res.on('close', () => { aborted = true; }); return; }
    // Split an int16 across chunks and leave an odd byte at the end.
    res.write(pcm.subarray(0, 1)); res.end(Buffer.concat([pcm.subarray(1), Buffer.from([99])]));
  });
  process.env.OPSCODE_TTS_WORKER = join(out, 'must-never-be-forked.js');
  const broadcast = n => events.push(n);
  const state = join(out, 'state');
  let settings;
  const sarvam = new SarvamService(state, broadcast, () => settings.get().sarvam_voice);
  settings = new SettingsStore(state, () => sarvam.status().status === 'connected');
  tts = new TtsService(state, broadcast, () => {}, sarvam, () => settings.get());
  const notes = session => events.filter(n => n.method === 'tts.event' && n.params.session === session).map(n => n.params);
  const ended = session => notes(session).some(n => ['done','error','stopped'].includes(n.ev));
  const finish = async session => { t.check('session finishes promptly', await waitFor(() => ended(session), 4500)); return notes(session); };
  const hits = () => requests.filter(r => r.path.endsWith('/stream')).length;
  t.check('default engine is local and reply language is English', settings.get().tts_engine === 'local' && settings.get().tts_locale === 'en');
  let refused = false; try { settings.update({ tts_engine: 'sarvam' }); } catch(e) { refused = e.message === 'Test and connect your Sarvam key first.'; }
  t.check('Sarvam setting refused before connection', refused);
  t.check('hinglish accepted and unknown Sarvam voice refused', validateSettingsPatch({tts_locale: 'hinglish'}).ok && !validateSettingsPatch({sarvam_voice: 'invented'}).ok);
  const key = 'secret-test-key-1234';
  t.check('setKey trims and resets to untested', sarvam.setKey(` ${key} `).status === 'untested');
  t.check('private key file is mode 600', (statSync(join(state, 'sarvam.json')).mode & 0o777) === 0o600);
  t.check('status only exposes key hint', sarvam.status().key_hint === '1234' && !JSON.stringify(sarvam.status()).includes(key));
  t.check('English reply guide matches spec', replyGuide('mix','en') === 'Reply in plain, simple English even when the person spoke Hindi or a mix. Say software terms, file names, commands and product names in English exactly as written; never translate them into Hindi.');
  t.check('Hinglish reply guide matches spec', replyGuide('en','hinglish') === 'Reply in Hindi written in Devanagari, but write every software term, file name, command, product name and number-with-unit in English letters, exactly as an Indian software engineer speaks.');
  // RPC validation and connection guard with the real registry, without starting an Electron runtime.
  const methods = buildMethods({settings, sarvam, tts, broadcast, workspaces: {list:()=>[]}});
  const invoke = async (name, params) => { return methods.get(name).handle(params, {}); };
  t.check('Sarvam RPC status contains no key', !JSON.stringify(await invoke('sarvam.status',{})).includes(key));
  const rejected = async (name,p) => { try { await invoke(name,p); return false; } catch { return true; } };
  t.check('key RPC rejects NUL and empty input', await rejected('sarvam.setKey',{key:'x\0y'}) && await rejected('sarvam.setKey',{key:''}));
  t.check('Hinglish voice hint stays Hindi for Kitten', voiceHint('hinglish') === 'hi');
  let rpcRefused = false;
  try { await invoke('settings.set',{patch:{tts_engine:'sarvam'}}); } catch(e) { rpcRefused = e.message === 'Test and connect your Sarvam key first.'; }
  t.check('RPC refuses Sarvam engine before connection', rpcRefused);
  await invoke('sarvam.setKey',{key:'  changed-key-5678  '});
  t.check('setKey RPC returns only untested status and trims', sarvam.status().status==='untested' && sarvam.status().key_hint==='5678');
  await invoke('sarvam.setKey',{key});
  const untested=tts.speakLive({engine:'sarvam'});
  tts.finish(untested.session); await finish(untested.session);
  t.check('untested live speech ends with one error and never loads Kitten', notes(untested.session).map(n=>n.ev).join(',')==='started,error' && !tts.busy(untested.session) && tts.worker===null);
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  process.env.OPSCODE_SARVAM_URL = `http://127.0.0.1:${server.address().port}`;
  for (const [code, status] of [[200,'connected'],[401,'bad_key'],[403,'bad_key'],[402,'no_credits'],[429,'rate_limited'],[400,'error'],[500,'error']]) {
    restCode = code; const got = await sarvam.test();
    t.check(`test ${code} -> ${status}`, got.status === status && !JSON.stringify(got).includes(key));
  }
  restCode = 200; await sarvam.test();
  t.check('key test uses REST with current voice and fixed English', requests[0].path === '/text-to-speech' && requests[0].body.text === 'Hi' && requests[0].body.language_code === 'en-IN' && requests[0].body.speaker === settings.get().sarvam_voice && !!sarvam.status().tested_at);
  settings.update({tts_engine: 'sarvam', voice_tts_speed: 1.2, voice_tts_pitch: -4, tts_locale: 'hinglish'});
  const status = tts.status();
  t.check('active Sarvam is installed without Kitten and exposes catalog', status.engine === 'sarvam' && status.installed && status.voices.length === 222 && !status.loaded);
  tts.warm(true);
  const beforeChars = sarvam.status().usage.chars;
  const spoken = tts.speak({engine: 'sarvam', text: 'This is the first complete sentence for the listener. This is the second complete sentence for the listener. This is the third complete sentence for the listener.'});
  const ns = await finish(spoken.session), audio = ns.filter(n => n.ev === 'audio');
  t.check('three ordered audio events then done', audio.length === 3 && audio.every((n,i) => n.i === i && n.n === 3 && n.pcm === pcm.toString('base64') && n.rate === 24000) && ns.at(-1).ev === 'done');
  t.check('stream body and headers use exact API fields and mapped controls', requests.filter(r => r.path.endsWith('/stream')).every(r => JSON.stringify(Object.keys(r.body).sort()) === JSON.stringify(['text','language_code','model','speaker','pace','pitch','output_audio_codec','speech_sample_rate'].sort()) && r.headers['api-subscription-key'] === key && r.body.model === 'bulbul:v4-flash' && r.body.speaker === settings.get().sarvam_voice && r.body.language_code === 'hi-IN' && r.body.pace === 1.2 && r.body.pitch === -0.5 && r.body.output_audio_codec === 'linear16' && r.body.speech_sample_rate === 24000));
  t.check('successful sentences count characters', sarvam.status().usage.chars - beforeChars === audio.reduce((n,a) => n + a.text.length,0));
  t.check('daily usage and rupee estimate exposed', sarvam.status().usage.day_chars === sarvam.status().usage.chars && sarvam.status().rupees_month === Math.round(sarvam.status().usage.chars * 0.00236 * 100)/100);
  t.check('Sarvam never loads the local worker', !tts.status().loaded && tts.worker === null);
  let localRefused = false; try { tts.speak({text:'Local default.'}); } catch { localRefused = true; }
  t.check('callers without engine still default to local', localRefused);
  hold = true; const b = hits(); const slow = tts.speak({engine:'sarvam',text:'Wait for this sentence.'});
  await waitFor(() => hits() > b); tts.stop(slow.session);
  t.check('stop aborts stream and emits stopped without late audio', await waitFor(() => aborted) && notes(slow.session).at(-1).ev === 'stopped' && !notes(slow.session).some(n=>n.ev === 'audio'));
  hold = false;
  streamCodes = [200,402]; const bad = tts.speak({engine:'sarvam',text:'This is the first complete sentence for the listener. This is the second complete sentence for the listener. This is the third complete sentence for the listener.'});
  const failed = await finish(bad.session);
  t.check('sentence two 402 terminates with coded error', failed.filter(n=>n.ev==='audio').length === 1 && failed.at(-1).code === 'no_credits' && sarvam.status().status === 'no_credits' && !tts.busy(bad.session));
  const blockedHits = hits(); const blocked = tts.speakLive({engine:'sarvam'}); tts.feed(blocked.session,['Blocked sentence.']); await finish(blocked.session);
  t.check('no credits blocks future live requests', hits() === blockedHits && notes(blocked.session).at(-1).code === 'no_credits');
  await sarvam.test(); streamCodes = [429,200]; const retryStart = hits(), at = Date.now();
  const retry = tts.speak({engine:'sarvam',text:'Retry this sentence.'}); await finish(retry.session);
  t.check('429 retries once after 800 ms and succeeds after retest', hits() - retryStart === 2 && Date.now()-at >= 800 && notes(retry.session).at(-1).ev === 'done');
  const cacheStart = hits();
  for (let i=0; i<2; i++) { const sample = tts.speak({engine:'sarvam',sample:true,text:'A cached sample.'}); await finish(sample.session); }
  t.check('second sample replays PCM without network', hits() - cacheStart === 1 && statSync(join(state,'tts','sarvam-samples',`${settings.get().sarvam_voice}-1.2--0.5.pcm`)).size === pcm.length);
  t.check('key and raw error bodies never broadcast', !JSON.stringify(events).includes(key) && events.some(n=>n.method==='sarvam.event' && n.params.status.status === 'testing'));
  const rpcSample = await invoke('tts.speak',{text:'Sample.',engine:'sarvam',sample:true});
  t.check('tts.speak RPC accepts engine and sample', !!rpcSample.session); await finish(rpcSample.session);
  const live = tts.speakLive({engine:'sarvam',language:'en'});
  tts.feed(live.session,['This is a live sentence.']);
  t.check('live stream waits for finish after last audio', await waitFor(()=>notes(live.session).some(n=>n.ev==='audio')) && tts.busy(live.session) && !ended(live.session));
  tts.finish(live.session); await finish(live.session);
  t.check('live finish emits done and preserves snapshot', notes(live.session).at(-1).ev==='done' && tts.snapshot(live.session).sentences[0]==='This is a live sentence.');
  for (const [language,hint,expected] of [['en','hi','en-IN'],['hi','en','hi-IN'],['hinglish','en','hi-IN'],['auto','mix','hi-IN'],['auto','hi','hi-IN'],['auto','en','en-IN']]) {
    const r=tts.speak({engine:'sarvam',text:'Check the speaking language.',language,hint}); await finish(r.session);
    t.check(`language ${language} with ${hint} hint -> ${expected}`, requests.at(-1).body.language_code===expected);
  }
  settings.update({voice_tts_speed:1.4,voice_tts_pitch:4});
  const controls=tts.speak({engine:'sarvam',text:'Check the positive controls.'}); await finish(controls.session);
  t.check('positive speed and pitch controls map correctly',requests.at(-1).body.pace===1.4 && requests.at(-1).body.pitch===0.5);
  settings.update({voice_tts_speed:1.2,voice_tts_pitch:-4});
  for (const [codes,expected] of [[[429,429],'rate_limited'],[[503,503],'error'],[[400],'error'],[[401],'bad_key'],[[403],'bad_key']]) {
    streamCodes=[...codes]; const n=hits();
    const r=tts.speak({engine:'sarvam',text:'Check the failure handling.'}); await finish(r.session);
    t.check(`stream ${codes[0]} has bounded retries and ${expected} code`,hits()-n===codes.length && notes(r.session).at(-1).code===expected && sarvam.status().status===expected);
    if(expected==='bad_key') {
      const n=hits(), blocked=tts.speakLive({engine:'sarvam'}); await finish(blocked.session);
      t.check('bad key blocks future speech',hits()===n && notes(blocked.session).at(-1).code==='bad_key');
      restCode=429; await sarvam.test();
      const still=tts.speak({engine:'sarvam',text:'Still blocked after failed retest.'}); await finish(still.session);
      t.check('failed retest cannot release bad key block',hits()===n && notes(still.session).at(-1).code==='bad_key');
      restCode=200;
    }
    await sarvam.test();
  }
  streamCodes = [429, 429];
  const limited = tts.speak({engine:'sarvam', text:'Exhaust the rate limit retry.'}); await finish(limited.session);
  const testedAt = sarvam.status().tested_at;
  t.check('two 429 responses leave rate_limited', sarvam.status().status === 'rate_limited');
  const recovered = tts.speak({engine:'sarvam', text:'The next sentence succeeds.'}); await finish(recovered.session);
  t.check('next 200 sentence restores connected without changing tested_at', notes(recovered.session).at(-1).ev === 'done' && sarvam.status().status === 'connected' && sarvam.status().tested_at === testedAt);
  disconnects=1; const networkHits=hits();
  const network=tts.speak({engine:'sarvam',text:'Retry a disconnected stream.'}); await finish(network.session);
  t.check('network failure retries once and succeeds',hits()-networkHits===2 && notes(network.session).at(-1).ev==='done');
  streamCodes=[503,200]; const serverHits=hits();
  const recovery=tts.speak({engine:'sarvam',text:'Retry a server failure.'}); await finish(recovery.session);
  t.check('server failure retries once and succeeds',hits()-serverHits===2 && notes(recovery.session).at(-1).ev==='done');
  const ahead=tts.speakLive({engine:'sarvam'});
  tts.feed(ahead.session,Array.from({length:6},(_,i)=>`Sentence ${i} for checking look ahead.`)); tts.finish(ahead.session);
  await waitFor(()=>notes(ahead.session).filter(n=>n.ev==='audio').length===4); await sleep(60);
  t.check('look ahead waits for playback progress',notes(ahead.session).filter(n=>n.ev==='audio').length===4 && tts.busy(ahead.session));
  tts.progress(ahead.session,4); await finish(ahead.session);
  t.check('playback progress resumes remaining ordered sentences',notes(ahead.session).filter(n=>n.ev==='audio').map(n=>n.i).join(',')==='0,1,2,3,4,5' && notes(ahead.session).at(-1).ev==='done');
  // Live VoiceAgent with real TTS: keep text after failure, reset VAD and go back to listening.
  const {VoiceAgentService} = await import(join(out,'agent.mjs'));
  const {ChatStore} = await import(join(out,'chats.mjs'));
  chats = new ChatStore(join(out,'agent-state')); const vad = [];
  const ws={id:'w1', name:'Test', path:out};
  agent = new VoiceAgentService({broadcast,log:()=>{},tts,chats,voice:{status:async()=>({helper:true,available:true,mic:'ok',installed:true}),converse:()=>({session:'vs1'}),stop:()=>{},vad:(_s,v)=>vad.push(v)},turns:{ledger:()=>undefined,runningChats:()=>[],setTrusted:()=>{},deleteChat:id=>chats.remove(id),interrupt:()=>{}},workspace:()=>ws,rootOf:()=>out,workspaces:()=>[ws],settings:()=>settings.get(),mcpUrl:()=> 'http://x',defaultEngine:()=>({engine:'claude-code'}),engineProblem:()=>undefined});
  const ar=await agent.start({workspace_id:'w1',brain:{engine:'claude-code'}});
  streamCodes=[200,402]; agent.sayNow(agent.s,['The first part.','The second part.']);
  const agentTts=agent.s.ttsId; agent.playback(ar.session,true); await finish(agentTts);
  agent.sayNow(agent.s,['The rest stays as text.']); agent.closeVoice(agent.s);
  t.check('VoiceAgent error clears speaking and resets microphone', agent.s.state==='listening' && !agent.s.ttsOpen && !agent.s.playing && vad.at(-1)===1);
  t.check('VoiceAgent preserves complete reply text after TTS failure', chats.transcript(ar.chat_id).some(m=>m.role==='assistant' && m.text.includes('The first part.') && m.text.includes('The rest stays as text.') && !m.voice?.live));
  t.check('VoiceAgent broadcasts coded TTS notice', events.some(n=>n.method==='voiceagent.event' && n.params.ev==='tts_problem' && n.params.code==='no_credits'));
  agent.close(); chats.flush();
  server.closeAllConnections(); await new Promise(r=>server.close(r));
  t.check('server down -> offline', (await sarvam.test()).status==='offline');
  t.check('clear key -> none and removes stored secret', sarvam.clearKey().status==='none' && !readFileSync(join(state,'sarvam.json'),'utf8').includes(key));
} catch(e) { t.check('suite completed', false, e.stack); }
finally { agent?.close(); chats?.flush(); tts?.close(); server?.closeAllConnections(); if(server?.listening) await new Promise(r=>server.close(r)); rmSync(out,{recursive:true,force:true}); }
process.exitCode = t.finish();
