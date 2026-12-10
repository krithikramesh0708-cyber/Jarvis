#!/usr/bin/env python3
"""Speak text with the Kokoro voice model (default voice: af_heart). Runs in .venv-tts.

  .venv-tts/bin/python kokoro_say.py "NVDA broke above 182.40."   speak one line
  .venv-tts/bin/python kokoro_say.py --stdin                      keep running; speak each line read

The --stdin mode loads the model once, so each line starts in well under a second.
The dashboard (Python 3.9) talks to it that way through voice.py.
"""
from __future__ import annotations

import argparse
import subprocess
import sys
import tempfile
from pathlib import Path

import soundfile as sf
from kokoro_onnx import Kokoro

ROOT = Path(__file__).parent
MODEL = ROOT / "models" / "kokoro-v1.0.onnx"
VOICES = ROOT / "models" / "voices-v1.0.bin"


def speak(tts: Kokoro, text: str, voice: str, speed: float) -> None:
    samples, rate = tts.create(text, voice=voice, speed=speed, lang="en-us")
    with tempfile.NamedTemporaryFile(suffix=".wav", delete=True) as f:
        sf.write(f.name, samples, rate)
        subprocess.run(["afplay", f.name], check=False)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("text", nargs="*")
    ap.add_argument("--voice", default="af_heart")
    ap.add_argument("--speed", type=float, default=1.05)
    ap.add_argument("--stdin", action="store_true")
    args = ap.parse_args()
    tts = Kokoro(str(MODEL), str(VOICES))
    if args.stdin:
        print("ready", flush=True)
        for line in sys.stdin:
            if line.strip():
                speak(tts, line.strip(), args.voice, args.speed)
                print("done", flush=True)
        return 0
    speak(tts, " ".join(args.text) or "Jarvis online.", args.voice, args.speed)
    return 0


if __name__ == "__main__":
    sys.exit(main())
