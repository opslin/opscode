"""Local JSON-lines adapter for the upstream Kitten Mini and whisper.cpp runtimes."""
import base64
import contextlib
import json
import os
from pathlib import Path
import site
import sys
import time

site.addsitedir(str(Path(__file__).resolve().parent / "packages"))
os.environ.setdefault("HF_HUB_OFFLINE", "1")
os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")


class Whisper:
    def __init__(self, path):
        import _pywhispercpp
        from pywhispercpp.model import Model

        if not path.is_file():
            raise FileNotFoundError("The Whisper model is missing")
        self.bindings = _pywhispercpp
        self.model = Model(
            str(path), n_threads=min(6, os.cpu_count() or 2), no_context=True,
            translate=False, no_timestamps=True, print_realtime=False, print_progress=False,
            print_special=False, print_timestamps=False, redirect_whispercpp_logs_to=None,
            temperature_inc=0.0, context_params={"use_gpu": sys.platform == "darwin" and os.environ.get("OPSCODE_WHISPER_CPU") != "1"},
        )

    # A short Hindi line in front of the hint. On a one-word reply ("हाँ") Whisper has little sound to go on, and a hint of
    # English project names alone pushes it into English letters.
    HINDI_ANCHOR = "हाँ हाँ, ठीक है, कर दो। नहीं, रुको। Settings page में dark mode का button add कर दो। "
    utterance_language = None

    @staticmethod
    def devanagari(text):
        letters = [c for c in text if c.isalpha()]
        return sum("\u0900" <= c <= "\u097f" for c in letters) / len(letters) if letters else 0.0

    @staticmethod
    def looping(text):
        words = text.lower().split()
        if len(words) >= 4 and any(words[i] == words[i + 1] == words[i + 2] == words[i + 3] for i in range(len(words) - 3)):
            return True
        return len(words) >= 10 and len(set(words)) / len(words) < 0.35

    # Whisper always encodes a 30 s window, so a 2 s sentence costs as much as a 30 s one (about 1.3 s here). Encoding only the
    # part that holds sound is proportionally cheaper. OPSCODE_WHISPER_CTX=0 turns it off (full window).
    CTX_MARGIN = int(os.environ.get("OPSCODE_WHISPER_MARGIN", "200"))
    CTX_FLOOR = int(os.environ.get("OPSCODE_WHISPER_FLOOR", "1000"))
    CTX_ON = os.environ.get("OPSCODE_WHISPER_CTX", "1") != "0"

    def window_for(self, samples):
        if not self.CTX_ON:
            return 0
        # 50 encoder positions per second; a margin and a floor keep short clips from being squeezed.
        need = int(len(samples) / 16000 * 50) + self.CTX_MARGIN
        need = max(self.CTX_FLOOR, (need + 63) // 64 * 64)
        return 0 if need >= 1500 else need

    def transcribe(self, samples, language, req, window=None):
        if window is None:
            window = self.window_for(samples)
        hint = req.get("prompt") or ""
        prompt = self.HINDI_ANCHOR + hint if language == "hi" else hint
        segments = self.model.transcribe(
            samples, language=language, initial_prompt=prompt, suppress_blank=True, extract_probability=True, audio_ctx=window,
        )
        kept = [seg for seg in segments if seg.probability >= 0.18]
        text = " ".join(seg.text.strip() for seg in kept).strip()
        score = sum(seg.probability for seg in kept) / len(kept) if kept else 0.0
        return text, score

    def languages(self, req):
        asked = req.get("languages")
        if not asked and req.get("language") not in (None, "auto"):
            asked = [req["language"]]
        return [l for l in (asked or ["en", "hi"]) if isinstance(l, str)] or ["en", "hi"]

    def read(self, samples, language, req):
        """One decode as (language label, score, text), or None when it is empty or only a loop."""
        text, score = self.transcribe(samples, language, req)
        if not text or self.looping(text):
            return None
        # "Hindi" written in English letters is only English that was decoded the wrong way.
        if language == "hi" and self.devanagari(text) < 0.1:
            return ("en", score, text, False)
        return (language, score, text, True)

    @staticmethod
    def sure(found):
        # Devanagari at this confidence is Hindi for certain. English letters need more, because a decode in the
        # wrong language can still be confident.
        return found[3] and found[1] >= 0.85 or found[0] == "en" and found[1] >= 0.9

    def run(self, req):
        import numpy as np

        samples = np.frombuffer(base64.b64decode(req["pcm"]), dtype="<i2").astype(np.float32) / 32768.0
        allowed = self.languages(req)
        if len(samples) < 1600:
            return {"text": "", "language": allowed[0]}
        # The recorder trims the silence around speech. Whisper misreads short words with none on either side.
        samples = np.concatenate([np.zeros(6400, np.float32), samples, np.zeros(9600, np.float32)])
        partial = bool(req.get("partial"))
        if not partial:
            self.utterance_language = None
        # The language detector costs as much as a whole decode and cannot tell a one-word Hindi reply ("हाँ") from
        # English, so it is not used. Hindi decodes first: when it is confident the sentence is done, otherwise English
        # decodes too and the more confident reading wins.
        order = sorted(allowed, key=lambda l: l != "hi")
        if partial and self.utterance_language in order:
            order = [self.utterance_language]
        best = None
        for language in order:
            found = self.read(samples, language, req)
            if found is None:
                continue
            if best is None or (found[3], found[1]) > (best[3], best[1]):
                best = found
            if self.sure(found):
                break
        if best is None:
            return {"text": "", "language": allowed[0]}
        if partial and self.utterance_language is None and len(allowed) > 1:
            self.utterance_language = best[0] if best[0] in allowed else None
        return {"text": best[2], "language": best[0]}


def kitten_frontend(model, directory):
    from kittenml.kittentts2_tiny.frontend import Frontend, G2PResult, phonemize_v1, phonemize_v2
    from kittenml.kittentts2_tiny.frontend.english import EnglishG2P, Fallback
    from kittenml.kittentts2_tiny.frontend.tts_norm import normalize

    class EnglishFallback(Fallback):
        # Retain Kitten's English lexicons. Use the training phonemizer for uncommon words.
        def __init__(self, lexicon):
            from kittenml.kittentts2_tiny.frontend.espeak import EspeakFallback

            self.cmu = json.loads(lexicon.read_text(encoding="utf-8"))
            self.espeak = EspeakFallback(british=False)

        def __call__(self, token):
            pronunciation = self._cmu(token.text)
            return (pronunciation, self.RATING) if pronunciation else self.espeak(token)

    class English(EnglishG2P):
        def __init__(self, vocab, lexicon):
            from misaki import en

            self._pm, self._normalize = phonemize_v1, normalize
            self.vocab = {key: value for key, value in vocab.items() if key != "\u0289"}
            self.fallback = EnglishFallback(lexicon)
            self.g2p = en.G2P(trf=False, british=False, fallback=self.fallback, unk="")
            self._unsaid = []

    class OpscodeFrontend(Frontend):
        def g2p(self, lang):
            if lang == "en" and lang not in self._g2p:
                self._g2p["en"] = English(self.vocab, Path(self.g2p_dir) / "cmu_misaki_us.json")
            if lang == "ja" and lang not in self._g2p:
                from misaki.ja import JAG2P

                g2p = JAG2P(version="pyopenjtalk")
                phonemizer = phonemize_v1 if self.phon == "v1" else phonemize_v2

                def japanese(text, normalise=True):
                    phonemes = phonemizer.phonemize_lang(g2p, text, "ja")
                    return G2PResult(text, "".join(c for c in phonemes if c in self.vocab))

                self._g2p["ja"] = japanese
            return super().g2p(lang)

    g2p_dir = directory / model.config.get("g2p_dir", "g2p")
    return OpscodeFrontend(model.config.get("phonemizer", "v1"), model.vocab, str(g2p_dir))


class Kitten:
    def __init__(self, path):
        from kittenml import KittenTTS2Tiny

        self.model = KittenTTS2Tiny(str(path), backend="onnx", device="cpu", threads=2)
        self.model._frontend = kitten_frontend(self.model, path)
        # All sixteen languages share the same ONNX graph.
        self.model._session("en")
        self.identifier = None

    def run(self, req):
        import numpy as np

        text = req["text"]
        voice_id = req.get("voice", "")
        voice_lang, _, voice = voice_id.partition("-")
        language = req.get("language")
        if language not in self.model.languages:
            hint = req.get("hint")
            # In auto mode, prefer the detected script and use the last spoken language for brief replies.
            if self.identifier is None:
                from langid.langid import LanguageIdentifier, model
                self.identifier = LanguageIdentifier.from_modelstring(model, norm_probs=True)
                self.identifier.set_languages(self.model.languages)
            detected, confidence = self.identifier.classify(text)
            language = detected if confidence >= 0.85 else (
                hint if hint in self.model.languages else voice_lang if voice_lang in self.model.languages else "en"
            )
        if voice not in {v["key"] for v in self.model.voices(language)}:
            voice = None
        audio = self.model.generate(text, voice=voice, language=language)
        pcm = (np.clip(audio, -1, 1) * 32767).astype("<i2")
        return {"pcm": base64.b64encode(pcm.tobytes()).decode("ascii"), "rate": self.model.sample_rate}


def main():
    worker_class = {"whisper": Whisper, "kitten": Kitten}[sys.argv[1]]
    path = Path(sys.argv[2])
    protocol = sys.stdout
    engine = None
    with contextlib.redirect_stdout(sys.stderr):
        for line in sys.stdin:
            try:
                req = json.loads(line)
                start = time.monotonic()
                if req["cmd"] == "load":
                    engine = worker_class(path)
                    result = {"ready": True}
                else:
                    if engine is None:
                        raise RuntimeError("The local voice model has not loaded")
                    result = engine.run(req)
                result["ms"] = round((time.monotonic() - start) * 1000)
            except Exception as error:
                result = {"error": str(error)}
            protocol.write(json.dumps(result) + "\n")
            protocol.flush()


if __name__ == "__main__":
    main()
