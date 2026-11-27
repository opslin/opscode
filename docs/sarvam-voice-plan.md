# Sarvam voice (Bulbul V4 Flash) in Voice Mode: plan

2026-11-27. Plan only, nothing built yet.

## What you asked for

1. Paste a Sarvam API key, **Test and connect**, see a green dot only after a real test passes. Change or remove the key any time.
2. A switch between **Local voice** (Kitten TTS 2 Mini, what runs today) and **Sarvam voice** (Bulbul V4 Flash).
3. When Sarvam is on, Sarvam is the only voice used. Opscode never quietly falls back to the local voice.
4. When credits run out, a popup by the chat input says so. The reply still shows as text.
5. The voice picker in the Voice Mode chat box shows Sarvam voices when Sarvam is on and Kitten voices when it is off.
6. Replies in English, with software words always in English (never turned into Hindi).
7. A much better-looking voice UI.

Speech-to-text stays local (Whisper). Nothing changes there.

## Cost (already checked)

- ₹2 per 1,000 characters, plus 18% GST, so about ₹2.36.
- Your logs show 222 characters per answer on average, about 15 s of speech.
- ₹100 buys about 52 minutes of the AI speaking (about 190 answers), or about 75 minutes of back-and-forth.
- Sarvam gives ₹100 of free credits on signup.

## Facts from Sarvam's docs

| | |
|---|---|
| Model | `bulbul:v4-flash` |
| Endpoints | REST `POST /text-to-speech`, HTTP stream `POST /text-to-speech/stream` (plays before it finishes, up to 3,500 chars), WebSocket `wss://api.sarvam.ai/text-to-speech/ws?model=bulbul:v4-flash` |
| Auth | header `api-subscription-key` |
| Audio | HTTP stream default is MP3 at 22,050 Hz. We ask for `output_audio_codec: linear16` with `speech_sample_rate: 24000`, which comes back as raw PCM (no header, no base64): the same kind of audio our player already plays |
| Controls | `pace` 0.5–2.0, `pitch` −0.5 to 0.5, `loudness` 0.1–2.5, `temperature` 0.01–1.0 (default 0.6) |
| Voices | 224 persona IDs: 62 English, 116 Hindi, **13 English+Hindi code-mixed** (`_enhi_`), plus other Indian languages. **There is no API that lists them**, so Opscode has to ship the list itself. |
| Out of credits | **HTTP 402** `insufficient_quota_error` (not 404). Retrying won't fix it. |
| Wrong voice name | HTTP 400, with the list of valid voices |
| Rate limit | HTTP 429 |

## Steps

### Step 1: Mockups first (design skill), then your OK

Mock up three screens in Opscode's style, in light and dark mode:
- **Settings → Voice → Speaking voice**: the Local / Sarvam switch, the API key card, and the status dot.
- **Voice Mode chat box → Agent voice panel**: the engine switch at the top, a voice list that changes with the engine, plus speed and pitch.
- **Out-of-credits popup** above the chat input.

I won't write any code until you approve the mockups.

### Step 2: Sarvam key, test and connect

- New file `src/runtime/tts/sarvam.ts` stores the key in `runtime/sarvam.json` with file mode 600, the same way `providers.json` stores API keys (checked: `providers.ts` uses mode 0600). The UI only ever shows the last 4 characters. The key is never logged.
- New RPC methods: `sarvam.status`, `sarvam.setKey`, `sarvam.test`, `sarvam.clearKey`.
- **Test** sends a 2-character request ("Hi"), which costs about ₹0.004. Possible results:
  - **Connected**: green dot, with the time of the test.
  - **Key not accepted** (401/403): red.
  - **No credits** (402): red. The key is fine but the balance is empty, with an "Add credits" link.
  - **Too many requests** (429) or **No internet**: amber, with "Test again".
- Pasting a new key resets the status to "Not tested". The green dot only comes back after the new key passes a test.
- Sarvam can only be switched on while the status is Connected.

### Step 3: Sarvam speaking engine

- New setting `tts_engine: "local" | "sarvam"` (default `local`).
- `TtsService` gets two engines, Kitten and Sarvam, behind one interface. Sessions, sentence splitting, look-ahead, stop and interrupt stay exactly as they are.
- The Sarvam engine sends each sentence to the HTTP stream endpoint (`linear16`, 24 kHz, look-ahead of 3 sentences) and emits the same `tts.event audio` messages. So `voiceplayer.js`, the echo guard and "you were cut off after…" all keep working unchanged.
- Speed maps to `pace`. Our pitch slider runs −4 to +4 semitones but Sarvam's `pitch` is −0.5 to 0.5, so the slider is rescaled. I'll check by ear what Sarvam's units sound like.
- **Kitten checks become engine-aware.** Today `speak()` and `speakLive()` throw "The voice is not installed yet." when Kitten is missing, and `warm()` / `ensureWorker()` start the Kitten helper when Voice Mode opens. With Sarvam on, these must not need Kitten at all: `installed()`, `warm()`, `ensureWorker()` and `voiceOptions()` all ask the active engine. The same goes for the install check in `voiceagent/index.ts` (lines 288, 310, 403), which should allow Sarvam without Kitten installed.
- **When Sarvam is on, Sarvam is the only engine used.** The local voice is not loaded, so it doesn't use any memory.

### Step 4: Voice lists that follow the engine

- Ship `src/runtime/tts/sarvamVoices.ts`, a copy of all 224 voices from the docs: id, name, language and style.
- Each engine remembers its own pick (`voice_tts_voice` for Kitten, `sarvam_voice` for Sarvam), so switching back and forth keeps both.
- The Agent voice panel:
  - **Local | Sarvam** switch at the top.
  - Sarvam voices are grouped as **English + Hindi** (13), **English** (62) and **Hindi** (116). Other languages sit under "More languages".
  - Each voice shows its name, style (companion, customer, narration…) and a play button. A search box helps with the long list.
- The chip in the chat box shows the current voice, such as "Sarvam · Shubh companion" or "Local · Eleanor".
- Settings → Speaking voice uses the same list.

### Step 5: Out of credits and other errors

- **402**: stop speaking at once and keep the reply as text. Show a red signal box above the chat input: "Sarvam credits are finished, so replies show as text only." Buttons:
  - **Add credits**: opens `indus.sarvam.ai/billing`.
  - **Test again**: rechecks right after you top up.
  - **Use local voice**: only switches when you click it, never automatically.
- **After a mid-reply 402**, the voice session ends with a "stopped" event, so the voice agent's turn finishes and **the mic goes back to listening**. It never hangs waiting on `busy()`.
- **After one 402, Opscode stops calling Sarvam** on every turn. A "no credits" state holds until **Test again** passes, so it doesn't fail once per answer.
- **401/403**: the same box, saying "Your Sarvam key stopped working", with a "Change key" button.
- **429 or a network error**: retry once, then show the same box.
- The box disappears when a test passes. The Settings status turns red for all of these too.

### Where each caller goes

| Caller | Today | With Sarvam on |
|---|---|---|
| Voice Mode (`voiceagent/index.ts` `speakLive`) | Kitten | Sarvam |
| Agent voice samples (`voicechat.js` → `tts.speak`) | Kitten | Sarvam, with the selected engine's voices |
| Normal chat read-aloud (`speak.js` → `tts.speak`) | Kitten | **Your choice** (decision 2) |
| Settings voice list (`settings.js` → `tts.status`) | Kitten list | The list for the selected engine |
| Phone app settings (`mobileWorkspace.ts`) | Kitten list | The engine switch plus the selected engine's list |
| Notch (`notch.ts`, `notchState.ts`) | Shows voice state | The credits notice shows in the notch as a red "needs you" item |
| Phone Voice Mode | Plays desktop audio | The credits notice shows as a message in the phone chat |

### Step 6: Reply language

Today "Same as I speak" can answer in Devanagari Hindi, which is hard to follow for technical talk. This step adds a **Spoken reply language** option:
- **English (recommended)**: always answers in plain English, whatever mix you speak. File names, commands and product names are said as written. This would be the default.
- **Hinglish**: Hindi sentences, but every software word stays in English letters. This is the mix Sarvam's `_enhi_` voices are built for.

Where the change goes:
- `language.ts`: `replyGuide`.
- `prompt.ts`: the language rules.
- `voiceHint`: picks the `language_code`, `en-IN` for English and `hi-IN` for Hinglish.

### Step 7: Usage you can see

Count the characters sent to Sarvam per day and per month. Settings shows, for example: "This month: 41,200 characters ≈ ₹97 incl. GST ≈ 50 min of speech". Sarvam has no balance API in the docs, so this is our own count, not their balance.

### Step 8: Voice UI quality pass

Follow the opscode-design skill across:
- the Voice Mode chat box,
- the Agent voice panel (`voicechat.js`, `vtone-*`),
- the Settings Voice group (`settings.js voiceRows`).

That means hairline rows, small radii, ink primary buttons, the pixel loader while testing (no spinner), and red signal boxes for errors.

### Step 9: Tests

- `scripts/test-sarvam-tts.mjs` runs against a fake Sarvam server and checks:
  - the test results 200, 401, 402 and 429,
  - streaming audio, reaching the player in the right order,
  - stop in the middle of a sentence,
  - a 402 mid-reply stops the voice, keeps the text and shows the box,
  - local never runs while Sarvam is on.
- Also check that **the mic goes back to listening** after a 402 mid-reply.
- One real call with your key: a short Voice Mode reply, timed from first audio to the end. **I'll also measure the real seconds of audio per 1,000 characters** and replace the 820 characters/min guess, so the ₹100 → minutes figure becomes exact.
- Typecheck. I'll ask before installing.

## Decisions for you

1. **Reply language default**: English (recommended) or Hinglish?
2. **Normal chat read-aloud** (the speaker button on any reply): Sarvam too, or Voice Mode only? Voice Mode only keeps the cost down.
3. **Default Sarvam voice**: `shubh_enhi_companion` (male, English + Hindi) or `ishita_enhi_companion` / `simran_enhi_companion` (female)?
4. **Voice samples**: playing a sample costs about ₹0.1 each. Is that OK, or should samples be cached after the first play? I'd cache them.
