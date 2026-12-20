"""
Kokoro TTS sidecar for COSMOS — the FAST mouth.

BitMon proved the pattern: Kokoro-82M generates audio sentence-chunk by
sentence-chunk at RTF ~0.3-0.5 (vs CosyVoice3 at ~1-3 warm, 15+ cold), which
makes it perfect for instant acknowledgements ("Yes?", "Sure, one moment")
while CosyVoice's sasha voice handles the rich full replies.

Runs on BitMon's venv Python (kokoro + misaki + espeakng_loader live there):
    D:\\WorkingOnAI\\bitmon\\venv\\Scripts\\python.exe kokoro_server.py

OpenAI-ish wire format so TtsService can treat it like any HTTP engine:
    POST /v1/audio/speech  {input, voice, response_format}
      -> {json: {data: base64-wav}} for wav, or raw audio for mp3/wav body
    GET  /health           -> {ok: true, voice: "..."}

Default port :8002 (BitMon used :8002 for its own Kokoro service).
"""

import base64
import io
import json
import re
import time
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import numpy as np
from kokoro import KPipeline

PORT = 8002
DEFAULT_VOICE = "af_heart"
SAMPLE_RATE = 24000

# lang_code: 'a' = American English (af_* voices), 'b' = British (bf_*),
# 'e' = Spanish, 'f' = French, 'h' = Hindi, 'i' = Italian, 'j' = Japanese,
# 'p' = Brazilian Portuguese, 'z' = Chinese (Mandarin).
LANG_FOR_VOICE = {
    "af": "a", "bf": "b", "ef": "e_d", "em": "e", "sf": "f",
    "hf": "h", "if": "i", "jf": "j", "pf": "p_b", "pm": "p", "zm": "z",
}

_PIPELINES: dict[str, KPipeline] = {}


def _get_pipeline(voice: str) -> KPipeline:
    prefix = voice[:2] if len(voice) >= 2 and voice[1] == "f" else "af"
    lang = LANG_FOR_VOICE.get(prefix, "a")
    key = lang
    if key not in _PIPELINES:
        t0 = time.perf_counter()
        _PIPELINES[key] = KPipeline(lang_code=lang, repo_id="hexgrad/Kokoro-82M")
        print(f"[kokoro] loaded pipeline lang={lang} in {time.perf_counter()-t0:.2f}s", flush=True)
    return _PIPELINES[key]


def _synthesize(text: str, voice: str) -> bytes:
    """Generate audio for all sentence chunks; return a complete WAV file."""
    pipe = _get_pipeline(voice)
    chunks: list[np.ndarray] = []
    t0 = time.perf_counter()
    first_at = None
    for _graphemes, _phonemes, audio in pipe(text, voice=voice, speed=1.0):
        if first_at is None:
            first_at = time.perf_counter() - t0
            print(f"[kokoro] first chunk in {first_at:.2f}s", flush=True)
        chunks.append(np.asarray(audio, dtype=np.float32))
    if not chunks:
        raise RuntimeError("Kokoro generated no audio")
    full = np.concatenate(chunks)
    total = time.perf_counter() - t0
    dur = len(full) / SAMPLE_RATE
    print(f"[kokoro] {dur:.1f}s audio in {total:.2f}s (RTF {total/max(dur,0.01):.3f})", flush=True)

    pcm16 = (np.clip(full, -1.0, 1.0) * 32767).astype(np.int16)
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(SAMPLE_RATE)
        w.writeframes(pcm16.tobytes())
    return buf.getvalue()


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):  # quieter logs
        print("[kokoro-http] " + (fmt % args), flush=True)

    def _send(self, code: int, body: bytes, ctype: str):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path.startswith("/health"):
            self._send(200, json.dumps({"ok": True, "voices": sorted(LANG_FOR_VOICE)}).encode(),
                       "application/json")
        else:
            self._send(404, b'{"error":"not found"}', "application/json")

    def do_POST(self):
        if not self.path.startswith("/v1/audio/speech"):
            self._send(404, b'{"error":"not found"}', "application/json")
            return
        try:
            length = int(self.headers.get("Content-Length", 0))
            payload = json.loads(self.rfile.read(length) or b"{}")
            text = str(payload.get("input", "")).strip()
            voice = str(payload.get("voice") or DEFAULT_VOICE)
            if not text:
                self._send(200, json.dumps({"data": ""}).encode(), "application/json")
                return
            t0 = time.perf_counter()
            wav = _synthesize(text, voice)
            print(f"[kokoro] served {voice} in {time.perf_counter()-t0:.2f}s "
                  f"({len(wav)} bytes)", flush=True)
            # JSON + base64 keeps the wire identical to what a fetch() client
            # expects from any OpenAI-compatible engine.
            self._send(200, json.dumps({"data": base64.b64encode(wav).decode()}).encode(),
                       "application/json")
        except Exception as exc:  # fail-soft, log the crime
            import traceback
            traceback.print_exc()
            self._send(500, json.dumps({"error": str(exc)}).encode(), "application/json")


if __name__ == "__main__":
    # preload the default voice pipeline so the first request is warm
    _get_pipeline(DEFAULT_VOICE)
    print(f"[kokoro] listening on http://127.0.0.1:{PORT} (voice={DEFAULT_VOICE})", flush=True)
    ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()