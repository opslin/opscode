# Voice mode v2: hears only you, keeps a record, shows every worker

Status: proposal, 2026-11-26. Nothing built yet. Builds on [voice-mode-plan.md](voice-mode-plan.md).

## What you asked for

1. It should hear **only you**: not the TV, not a person near you, not background noise.
2. **Long speech** should work. You can talk for a minute, pause to think, and it waits for you to finish.
3. **Everything is saved.** What you said and what it said appear in the chat as you talk, in the language each was spoken, and stay there after voice mode ends.
4. **Every worker gets its own highlighted box** in the chat, like GODMODE / SHINOBI. You can see what each worker is doing and writing. Worker 1, worker 2 and so on each get a separate box, one under the other.
5. English must stay perfect. Hindi must be understood. Briefs to workers are always proper English.
6. It should be fast. Use Rust or native code only where it really helps.

## What I found in your real session (dealker X shotlin, today)

I read today's voice chat and its three worker chats.

| # | What happened | Why |
|---|---|---|
| A | You were talking to **me (Claude Code)** about this plan, and the voice agent heard it, said "I'll make a plan", and you had to say "कुछ भी प्लान बनाव मैंने तुम्हे नही बोला". | The microphone listens all the time, even when you are talking to another app or a person. Your voiceprint cannot fix this because it *is* your voice. |
| B | You spoke English and it replied in Hindi (`<speech_language>Reply in Hindi</speech_language>` on an English sentence). | The reply language follows Whisper's guess, which can be wrong. It should follow what the words actually are. |
| C | Two turns were "interrupted" in a row. | You paused for 1.1 seconds mid-thought, so your speech was cut into pieces. Each piece started a new reply and the next piece cut it off. |
| D | One task, **two workers**: w1 "Category-controlled exchange toggle" and w2 "Category exchange toggle" did the same job. | The agent started a new worker instead of sending the follow-up to w1. |
| E | Worker w1 stopped at **"Stopped after 25 steps"** three times. The agent re-briefed it each time, and it never finished. | That engine has a 25-step limit per turn. The voice agent does not recognise this message. |
| F | Nothing you said is saved. | The voice conversation lives in a hidden chat that is **deleted when voice ends**. It is also replaced every 6 turns. |
| G | The voice took 1.0–1.9 s to load, against 0.4 s earlier. | Checked: Python library imports; started in the background when voice mode starts, so it is not on your waiting path. Not a bug. |

Also checked: with today's both-languages fix, clean English still wins (0.89–0.96 vs Hindi 0.40–0.79). But the Hindi decode of English can fall into a loop ("विच विच विच…") and still score 0.79. On a noisy mic, English could flip to Hindi. This must be hardened.

## Second check (after you said "हाँ हाँ हाँ" was not understood)

I fed test clips through the **real speech helper, exactly as voice mode does**: same settings, same project-name prompt, same voice detection. The clips were 8 Hindi/English/Hinglish ones from macOS's Indian voices, plus the 3 English test clips, clean and with noise.

**Short Hindi words break, even with the microphone set to Hindi:**

| You say | Heard (Hindi setting) | Heard (auto) |
|---|---|---|
| हाँ | "ha?" | dropped as noise |
| हाँ हाँ हाँ | "hahaha" | "ha ha ha" |
| हाँ, कर दो | "cardo" | "cardo" |
| तुम्हें समझ में आ रही है | correct | correct |
| long Hindi sentence | correct | correct |

The agent then gets "hahaha" (laughing) or "cardo" (nonsense), and answers "I didn't understand".

**Cause 1: the prompt.** Whisper is given a hint list of your project names, all in English letters: "Opscode, Claude, dealker X shotlin…". On a short Hindi word there is little sound to go on, so this hint pushes Whisper into English letters. Measured:
- With one short Hinglish line in front of the hint ("हाँ हाँ, ठीक है, कर दो। नहीं, रुको। Settings page में dark mode का button add कर दो।"), "हाँ" and "हाँ, कर दो" come out correct, clean and noisy.
- Hinglish also improves: "Dart Mode" becomes "dark mode".

**Cause 2: the "Hindi" setting damages English.** With the microphone set to Hindi:
- "Please add a dark mode switch" came out as "प्लीज अदर्क-mode switch".
- "Run the tests and tell me which ones failed" came out as **"रुको।"**, a word invented from the hint.

That is the "different language" you saw. One fixed language can't serve someone who speaks both.

**Cause 3: the reply language is pinned.** Your voice setting is Hindi (`tts_locale: hi`). The code reads that as "always reply in Hindi", so English questions got Hindi answers (problem B above).

**Cause 4: language detection doesn't work for short Hindi.** Whisper's detector called "हाँ" 74% English and 0% Hindi. Detecting first and then decoding can't work for short replies.

**What works (prototype, measured on every clip):**
- Run two decodes on every sentence: English with the English hint, and Hindi with the Hinglish hint.
- Keep the more confident one.
- Drop a result that loops ("विच विच विच…").
- Treat a "Hindi" result written fully in English letters as English.

Results:
- All English clips, clean and noisy: correct.
- "हाँ", "हाँ, कर दो", "तुम्हें समझ में आ रही है", the long Hindi sentence: correct.
- Hinglish: correct once the "is this Hindi?" rule is loosened to 10% Devanagari letters (one noisy Hinglish case lost at 30%).
- Only "हाँ हाँ हाँ" with heavy noise still came out as "hahaha". The agent's prompt will treat "ha / haan / hahaha" as हाँ (yes).

**Speed, measured (this corrects an earlier claim):**
- The shorter "fitted" decode window is **not safe**. On the same clips it lost the start of a 10-second sentence, repeated words on short clips ("हाँ कर दो" turned into "Haa, kardu, haa, kardu…"), and saved only about 0.8 s. Finals keep the full window.
- Language detection costs as much as a whole decode (about 1.4 s) and calls "हाँ" English, so it is not used.
- The order that works: **decode Hindi first**. When it is confident, the sentence is done. Otherwise English decodes as well and the more confident reading wins.
  - Hindi sentences: about 1.7–1.9 s (faster than the 2.4 s before).
  - Clear English: about 1.5 s when Hindi mode happens to return confident English; otherwise about 2.9 s (both decodes).
  - Short replies like "हाँ": about 3 s (both decodes).
- A second speed-up is possible later: both decodes share the same first half of the work (the audio encoder), which whisper.cpp cannot reuse from Python. That is the one place a native (Rust/C++) change would really pay off (step 6).
- Whisper needs a little silence on both sides of short words. The recorder trims it, so the worker adds 0.4 s before and 0.6 s after.

**Not caused by the voice itself:** the clips from macOS's Indian voices are clean speech. Your real microphone adds room echo and your own accent, so the final check is you speaking live after the fix is installed.

## The plan

Six steps, in order. Each step can be installed and tried on its own.

### Step 1: Fix what is already broken (small, do first)

- **English + Hindi recognition, rebuilt as the prototype above.**
  - Hindi decodes first with a short Hindi anchor in its hint; if not confident, English decodes too, and the more confident reading wins.
  - No language detection (it costs as much as a decode and fails on short Hindi).
  - Loops and prompt echoes are rejected.
  - A "Hindi" result with almost no Devanagari counts as English.
  - Live preview text keeps the last chosen language, so it stays fast.
  - Finals keep the full decode window, so long speech never loses its start.
  - Live previews now start after 3 s of speech and repeat every 3 s (they were garbage on the old short window). Better live text comes with step 3/4.
- **The settings change meaning.**
  - "Microphone language" becomes **"Languages you speak: English + Hindi"**, the default for you.
  - A single fixed language stays possible, but picking Hindi no longer damages English.
  - "Reply language" gets **"Same as I speak"** as the default, so a Hindi voice setting no longer forces Hindi answers to English questions.
  - Your current settings (`hi` / `hi`) move to English + Hindi and "Same as I speak".
- **Reply language from the words, not the guess.**
  - Devanagari text gets a Hindi reply. English letters get an English reply.
  - A mix of both (Hinglish) gets the same mix back.
  - "ha", "haan", "hahaha" on their own are read as हाँ (yes).
- **A repeatable test.** The clip-feeding test used here becomes a script in the repo (`scripts/realtest-voice-languages.mjs`). Every change to voice is checked against the same English, Hindi, Hinglish and noisy clips before it is installed.
- **Hindi approvals.** "approve कर दो", "मुझे पूछो मत", "हाँ कर दो", "मत करो" are understood like "yes" / "don't ask me" / "no". Today only English phrases work without the model.
- **No duplicate workers.**
  - Before starting a new worker, the agent is shown which running or finished worker already has the same job.
  - It sends the follow-up there (`work_tell`) instead.
  - A new worker is started only when the job is clearly new.
- **Step limit handled.** When a worker says "Stopped after 25 steps", Opscode sends "continue" by itself, up to a limit. It does not spend a spoken turn on it. The agent tells you only if it still is not done.
- ~~Voice load time~~: measured. It is Python importing its libraries (about 1.1 s), and voice mode already starts it in the background while you speak, so it never delays you. Nothing to fix.

### Step 2: Only you, only when you mean it

**Status: BUILT, INSTALLED and confirmed working by the user on 2026-11-26.** Includes the mic pause in other apps ("Listen in other apps"), the Mute button, "Only my voice" with recording, "Teach other voices", and strictness. Lesson: under Electron-as-Node, `sherpa-onnx-node` needs `enableExternalBuffer: false` on `compute()` and the denoiser `run()`; a test under plain Node does not catch this.

Three layers. Each one catches what the one before misses.

1. **Talking to someone else (problem A).**
   - When Opscode is not the front window, the microphone pauses by itself, and a small "Paused, you are in another app" note shows.
   - It resumes when you come back.
   - The existing ⌥Space mute gets a clear on-screen button and state.
   - There is an option "keep listening in other apps" for when you want it.
2. **Other people's voices (your voiceprint).**
   - **One-time setup:** read two sentences out loud (about 10 seconds, English and Hindi). Opscode keeps a voiceprint of you, on this Mac only.
   - From then on, every sentence is compared to your voiceprint. Speech that is not you is dropped before Whisper even sees it, and a small "Ignored another voice" note shows.
   - Very short words like "yes" or "stop" are hard to compare, so they are checked against your recent speech instead of being dropped.
   - You can turn it off, and it can be made stricter or looser.
   - It uses the speaker-identification part of the voice library Opscode already has (`sherpa-onnx`): no new download besides a small voiceprint model (about 25 MB).
3. **Noise (fans, traffic, TV).**
   - A small noise-removal model (GTCRN, about 0.5 MB, also already in `sherpa-onnx`) cleans the sound.
   - The cleaned sound is used to decide *"is someone talking?"* and *"is it you?"*.
   - Whisper still gets the original sound, because cleaned audio often makes Whisper *worse*. I will test both and keep whichever is more accurate.
   - The microphone also uses macOS's built-in "Voice Isolation" where available.

**Tested with:** your voice against a second voice (`say -v Lekha`, another recorded speaker), with noise mixed in at several levels. The result is a number: how often it wrongly drops you and how often it wrongly lets someone else in.

### Step 3: Long speech

**Status: BUILT and INSTALLED 2026-11-26; real-speech test passes (`scripts/realtest-voice-long.mjs`); live try pending.** Notes: the unfinished-sentence wait is done after the normal decode (a decode takes ~2 s, longer than the 1.1 s pause), so the words are held and handed over with what comes next, or alone after about 2.5 s (at least 0.7 s after the result). Long turns are cut at a pause after 15 s (or at 26 s) and decoded in the background; the agent joins a second piece said before any answer (`voiceagent/index.ts`, `endpoint.ts`).

- **Smarter "you finished talking".**
  - Today, a 1.1 s pause ends your turn.
  - New: if your sentence sounds unfinished, it waits up to about 2.5 s. Unfinished means ending in "and", "because", "so", "और", "लेकिन", "कि", "तो", or mid-word.
  - If you pause after a complete sentence, it answers quickly as today.
- **Pieces joined into one message.**
  - If you start talking again while it is still thinking about your last piece, it does not answer the piece.
  - It joins both pieces and answers once. This fixes problem C.
- **No 26-second cut.**
  - Today one piece is cut at 26 seconds.
  - New: long speech is decoded in parts in the background while you talk, then joined, so a 2-minute explanation arrives as one message.
- **Live text while you talk.** Your words appear in the chat as you speak, as they do now on the stage, and become the final message when you stop.

### Step 4: Everything saved in the chat

Voice mode becomes a **real, saved chat**, like a GODMODE chat. It is no longer a hidden one that gets deleted.

**Status: BUILT 2026-11-26, not installed; checked with `scripts/test-voice-record.mjs` (19 checks), live try pending.** How it works:
- The talk is saved in a normal chat marked `voice_record` (sidebar mic icon). It is the window's chat when that is empty, or the chat voice mode is started in when it is already a voice chat (the talk continues; the agent starts with a recap). A chat that already has work stays worker w1 and the talk gets a chat of its own. Workers always get their own chats and never run in the saved chat.
- Lines are written as they happen (`ChatMessage.voice`, pushed to windows as `chat.voice`): partial = live line (warm mic marker), final words replace it, a second piece joins the first, an ignored voice leaves nothing. The agent's reply is one live line, final when it ends (marked "cut off" if interrupted).
- Display only: `submit` hands engines `transcript.filter(!voice && !worker)`, `history_search` and Auto routing skip them.
- A started worker leaves a marker line; the chat shows `<div data-worker-box="w1" data-chat="…">` with its title and an "Open chat" button (step 5 fills it).
- The agent's own brain chat still rotates and is deleted; the saved chat never is. A voice chat keeps 4000 lines (normal chats 200).
- Not done: there is no chat-search screen in the app yet (the lines are plain text in the chat, so any search will find them); the phone app lists voice chats and shows worker markers as empty replies.

- **In the chat:**
  - Your words and the agent's replies appear as messages while you talk, in the language each was spoken (Hindi in Devanagari, English in English).
  - A small mic icon marks spoken messages.
- **After voice mode ends:**
  - The chat stays in the sidebar with a voice icon and a title.
  - You can read it later, search it, and start voice mode again in it to continue.
- **Kept away from the workers:**
  - These voice messages are display-only for the workers. A worker never reads your Hindi conversation as part of its own history, which would cost tokens and confuse it.
  - Workers get the clean English brief, as today.
- **The agent's own memory:** it stays small and rotates every few turns as today, for speed. But the saved record is never deleted.

### Step 5: A highlighted box for every worker (the GODMODE look)

Reuse the GODMODE/WARLORD/SHINOBI live dock (`crew.js` + `islands/dock.tsx`). It already shows a box per worker with its steps, files and pictures, built from events Opscode already has, so it costs no extra AI tokens.

- When the agent starts a worker, a **highlighted box** appears in the chat at that point.
  - **Header:** name, engine, model and status (working / waiting for you / done / failed).
  - **Body:** live steps ("Reading products.ts", "Running tests"), the files it changed, and the last thing it wrote.
  - **Footer:** a short result when it finishes.
- **Two or three workers** get two or three boxes, in order. While one works, the others show their own state; one stopping does not hide the others.
- **Approvals:** when a worker waits for your approval, its box shows the question with Approve / Refuse buttons. You can also answer by voice.
- **Open full chat:** each box has an "Open full chat" link to the worker's own chat, as today.
- **Voice mode in GODMODE/WARLORD/SHINOBI chats too:** today the voice button is only in Normal chats. With the same dock, it can appear in mode chats as well, where you speak to the Conductor. This is an open decision (see below).

### Step 6: Speed, and where native code really helps

**Status (2026-11-26): partly built, not installed.**
- **Encoder sharing is not possible** with the bundled `pywhispercpp` 1.5.1: its `whisper_decode` takes raw ints and `whisper_get_logits` returns one float, so a second decode cannot reuse the first one's encoder output from Python. It needs a custom native binding (a rebuilt wheel or a small C++ helper). Not done.
- **Built instead: a shorter encoder window** (`worker.py`, `window_for`). Whisper always encoded a full 30 s window, even for one word. Now it encodes at least 20 s (floor 1000 of 1500 positions) and more for long speech. Measured on this (busy) Mac, interleaved A/B on 9 clips: about 28% less total decode time (Hindi clips about 35% less). Accuracy: realtest-voice-languages and realtest-voice-long pass. Tighter windows (6-15 s) were faster (up to 2x) but repeated a sentence and broke a noisy one-word "हाँ", so they are NOT used. `OPSCODE_WHISPER_CTX=0` turns it off; `OPSCODE_WHISPER_FLOOR` / `_MARGIN` tune it.
- Needs `npm run voice:runtime` (worker.py is copied into the bundled runtime).
- **Core ML / Neural Engine (report only):** the bundled whisper.cpp is built without Core ML (`COREML =` empty in its system info). It would need a custom wheel built with `WHISPER_COREML=1`, the encoder converted with `models/generate-coreml-model.sh` (Xcode + coremltools; large models have failed to convert upstream) and shipped as a `.mlmodelc` beside the ggml file, plus a slow first-run ANE compile. Not measured; not shipped.

Honest answer on Rust: the slow parts are already native. Whisper runs in C++ on the Mac's GPU (Metal), and the voice model is ONNX. Rewriting our TypeScript around them in Rust would save milliseconds, not seconds.

What actually saves time:

| Change | Saves | Kind |
|---|---|---|
| Hindi decoded first, no detection pass (step 1, built) | Hindi sentences 2.4 s to about 1.8 s | done |
| Share the audio encoder between the Hindi and English decodes (native change) | about 1.3 s on every ambiguous sentence | native, later |
| Decode long speech in the background while you talk (step 3) | the whole wait after long speech | design |
| Start speaking the first sentence of the reply while the rest is still being written (already done; keep it) | — | — |
| Optional later: Whisper's encoder on the Apple Neural Engine (Core ML build of whisper.cpp) | about 2–3× faster decode | native, bigger job |

The voice that reads replies stays as it is (you said English sounds fine).

## Open decisions for you

1. **Voiceprint setup:** is a one-time 10-second "read these two sentences" OK?
2. **Pause in other apps:** pause the mic automatically when you switch to another app (my recommendation), or keep listening?
3. **Voice mode in GODMODE/SHINOBI chats too,** or only in Normal chats as today?

## Order and size

| Step | What | Size |
|---|---|---|
| 1 | Fix what is broken | small (1 session) |
| 2 | Only you (pause in other apps, voiceprint, noise) | medium |
| 3 | Long speech | medium |
| 4 | Saved voice chat | medium |
| 5 | Worker boxes (GODMODE look) | medium (reuses the dock) |
| 6 | Speed items | small, spread over the others |

Each step is tested with recorded and synthetic clips (English, Hindi, Hinglish, a second speaker, noise), then built and installed for you to try live.
