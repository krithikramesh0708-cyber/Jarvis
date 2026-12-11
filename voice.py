"""Spoken alerts. Uses the Kokoro voice model (af_heart) when it's installed, macOS `say` otherwise.

Kokoro runs in its own Python 3.12 env (.venv-tts) as one long-lived worker, kokoro_say.py --stdin:
it loads the model once, then speaks each line written to it and answers "done". If the env or the
model is missing, the worker won't start, or it dies, alerts fall back to `say`.
"""
from __future__ import annotations

import atexit
import queue
import re
import subprocess
import threading
import time
from pathlib import Path

ROOT = Path(__file__).parent
TTS_PY = ROOT / ".venv-tts" / "bin" / "python"
TTS_SCRIPT = ROOT / "kokoro_say.py"
TTS_FILES = [ROOT / "models" / "kokoro-v1.0.onnx", ROOT / "models" / "voices-v1.0.bin"]
KOKORO_VOICE = "af_heart"
KOKORO_SPEED = 1.05

PREFERRED = ["Daniel (Enhanced)", "Daniel (Premium)", "Daniel", "Samantha"]


def pick_voice() -> str | None:
    try:
        out = subprocess.run(["say", "-v", "?"], capture_output=True, text=True, timeout=10).stdout
    except Exception:
        return None
    names = {re.split(r"\s{2,}", line.strip())[0] for line in out.splitlines() if line.strip()}
    return next((v for v in PREFERRED if v in names), None)


def kokoro_installed() -> bool:
    return TTS_PY.exists() and TTS_SCRIPT.exists() and all(f.exists() for f in TTS_FILES)


def speakable(text: str) -> str:
    """Make prices and symbols read naturally: $340.23 -> 340.23, -1R -> minus 1 R."""
    text = re.sub(r"\$(\d)", r"\1", text)
    text = re.sub(r"([+-])(\d+(?:\.\d+)?)R\b", lambda m: ("plus " if m.group(1) == "+" else "minus ")
                  + m.group(2) + " R", text)
    text = text.replace("%", " percent").replace("&", " and ")
    text = re.sub(r"[*_#`>]", "", text)
    return re.sub(r"\s+", " ", text).strip()   # one line: the worker reads a line at a time


class KokoroWorker:
    """One kokoro_say.py --stdin process. speak() blocks until that line has finished playing."""

    LOAD_TIMEOUT = 90    # seconds to load the model
    LINE_TIMEOUT = 90    # seconds for one line, synthesis plus playback

    def __init__(self, voice: str = KOKORO_VOICE, speed: float = KOKORO_SPEED):
        self.proc = subprocess.Popen(
            [str(TTS_PY), str(TTS_SCRIPT), "--stdin", "--voice", voice, "--speed", str(speed)],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            text=True, bufsize=1, cwd=str(ROOT))
        self.out: queue.Queue = queue.Queue()
        threading.Thread(target=self._read, daemon=True).start()
        if self._wait_for("ready", self.LOAD_TIMEOUT) is not True:
            self.close()
            raise RuntimeError("Kokoro worker did not start")

    def _read(self) -> None:
        try:
            for line in self.proc.stdout:
                self.out.put(line.strip())
        except Exception:
            pass
        self.out.put(None)   # the process has exited

    def _wait_for(self, word: str, timeout: float, cancelled=lambda: False):
        """True when `word` arrives, False if the process dies, None on timeout."""
        end = time.monotonic() + timeout
        while time.monotonic() < end:
            if cancelled():
                self.hush()   # keep cutting playback off until the worker reports the line done
            try:
                line = self.out.get(timeout=0.1)
            except queue.Empty:
                continue
            if line is None:
                return False
            if line == word:
                return True
        return None

    def alive(self) -> bool:
        return self.proc.poll() is None

    def speak(self, text: str, cancelled=lambda: False) -> bool:
        """Speak one line. False means the worker is broken and should be replaced."""
        if not self.alive():
            return False
        try:
            self.proc.stdin.write(text + "\n")
            self.proc.stdin.flush()
        except (BrokenPipeError, OSError, ValueError):
            return False
        ok = self._wait_for("done", self.LINE_TIMEOUT, cancelled)
        if ok is None:   # hung
            self.close()
            return False
        return ok

    def hush(self) -> None:
        """Stop whatever this worker is playing right now: kills only its own afplay child."""
        if self.alive():
            subprocess.run(["pkill", "-P", str(self.proc.pid), "afplay"],
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False)

    def close(self) -> None:
        if self.proc.poll() is None:
            self.hush()
            self.proc.terminate()
            try:
                self.proc.wait(timeout=3)
            except subprocess.TimeoutExpired:
                self.proc.kill()


class Voice:
    def __init__(self, rate: int = 188):
        self.say_voice = pick_voice()
        self.rate = rate
        self.use_kokoro = kokoro_installed()
        self.worker: KokoroWorker | None = None
        self.worker_lock = threading.Lock()
        self.on = self.use_kokoro or self.say_voice is not None
        self.q: queue.Queue = queue.Queue()
        self.proc: subprocess.Popen | None = None
        self.epoch = 0   # bumped by stop(); a line from an older epoch is cut off
        self.speaking = False
        threading.Thread(target=self._run, daemon=True).start()
        t = threading.Timer(1.0, self._warm)   # load the model early, unless started muted
        t.daemon = True
        t.start()
        atexit.register(self.close)

    @property
    def voice(self) -> str | None:
        """The voice's display name (the dashboard shows it on the speaker button)."""
        if self.use_kokoro:
            return f"Kokoro {KOKORO_VOICE}"
        return self.say_voice

    def say(self, text: str, urgent: bool = False, force: bool = False) -> None:
        """force: a spoken reply to a voice command, played even while alerts are muted."""
        if not (self.on or force) or not self.voice or not text:
            return
        if not force and self.q.qsize() >= (6 if urgent else 3):
            return  # don't build a backlog of stale alerts
        line = speakable(text)[:400]
        if line:
            self.q.put((line, force))

    def busy(self) -> bool:
        """Speaking, or about to: the dashboard stops listening meanwhile so Jarvis doesn't hear itself."""
        return self.speaking or not self.q.empty()

    def set(self, on: bool) -> None:
        self.on = bool(on) and self.voice is not None
        if self.on:
            threading.Thread(target=self._warm, daemon=True).start()
        else:
            self.stop()

    def stop(self) -> None:
        """Mute: drop everything queued and cut off the line that's playing."""
        self.epoch += 1
        while not self.q.empty():
            try:
                self.q.get_nowait()
            except queue.Empty:
                break
        if self.proc and self.proc.poll() is None:
            self.proc.terminate()
        if self.worker:
            self.worker.hush()

    def close(self) -> None:
        self.stop()
        if self.worker:
            self.worker.close()

    def _warm(self) -> None:
        if self.on and self.use_kokoro:
            self._kokoro()

    def _kokoro(self) -> KokoroWorker | None:
        """The running worker, starting one if needed. None (and `say` from now on) if it can't start."""
        with self.worker_lock:
            if not self.use_kokoro:
                return None
            if self.worker and self.worker.alive():
                return self.worker
            try:
                self.worker = KokoroWorker()
            except Exception:
                self.worker = None
                self.use_kokoro = False
                print("voice: Kokoro didn't start, using the Mac voice instead", flush=True)
            return self.worker

    def _say_mac(self, text: str) -> None:
        if not self.say_voice:
            return
        try:
            self.proc = subprocess.Popen(["say", "-v", self.say_voice, "-r", str(self.rate), text])
            self.proc.wait(timeout=60)
        except Exception:
            pass

    def _run(self) -> None:
        while True:
            item = self.q.get()
            text, force = item if isinstance(item, tuple) else (item, False)
            if not (self.on or force):
                continue
            epoch = self.epoch
            live = lambda: self.epoch == epoch and (self.on or force)
            self.speaking = True
            try:
                self._speak_one(text, live)
            finally:
                self.speaking = False

    def _speak_one(self, text, live) -> None:
        worker = self._kokoro()
        if worker:
            if worker.speak(text, cancelled=lambda: not live()):
                return
            # the worker died mid-line: replace it once, else fall back to `say`
            print("voice: Kokoro worker stopped, restarting it", flush=True)
            worker.close()
            worker = self._kokoro()
            if worker and live():
                if worker.speak(text, cancelled=lambda: not live()):
                    return
                with self.worker_lock:
                    self.use_kokoro = False
                print("voice: Kokoro keeps failing, using the Mac voice instead", flush=True)
        if live():
            self._say_mac(text)
