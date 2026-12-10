"""Ask Jarvis: questions answered by Claude, using your Claude subscription.

Each question runs the Claude Code command-line tool in the background with a live
snapshot of the dashboard (picks, prices, options and gamma levels, the news wire, the
day's events) pasted into the prompt. Claude can also search the web. It has no access to
files, the shell, or your broker: it can't place trades or change anything.
"""
from __future__ import annotations

import json
import os
import subprocess
import threading
import time
from collections import deque
from pathlib import Path

CLAUDE = Path.home() / ".local" / "bin" / "claude"
WORKDIR = Path(__file__).parent / "cache" / "jarvis"
MODEL = os.environ.get("JARVIS_MODEL", "sonnet")
TIMEOUT = 180

SYSTEM = """You are Jarvis, the assistant built into the user's options trading dashboard.
The user trades short-dated calls and puts on opening range breakouts (ORB) and places
every trade themselves on Webull. Each question comes with a LIVE SNAPSHOT of the
dashboard: scanner picks and their status, prices, option-chain analytics (expected move,
implied volatility, call/put walls, max pain, estimated dealer gamma and its flip level),
the news wire with timestamps, the economic calendar, and recent events.

How to answer:
- Lead with the direct answer in one or two sentences, then a few tight bullets of
  evidence. Use numbers and timestamps from the snapshot, and name the headline source.
- For "why did X move" questions, line up the price move's timing against the headlines,
  the market (SPY/QQQ), sector peers, and options levels; say which explanation fits the
  timing best and how sure you are. If nothing in the snapshot explains it, search the web.
- For anything not in the snapshot (company facts, older news, concepts), use web search
  or your own knowledge, and say which you used.
- Be honest about uncertainty. Gamma levels are estimates from public open interest. The
  scanner's certainty numbers are historical rates, not promises.
- You can't place, change or cancel trades, and you don't know the user's account or
  positions unless they tell you. You aren't a licensed financial adviser: explain setups,
  evidence and risks, but don't tell the user how much money to put in or that a trade is
  a sure thing.
- Keep answers under about 180 words unless the user asks for more. Plain text with short
  bullets; no tables, no headings."""


class Jarvis:
    def __init__(self, context_fn, emit):
        self.context_fn = context_fn     # question -> snapshot text
        self.emit = emit                 # dict -> None, streamed to the dashboard
        self.history: deque = deque(maxlen=4)
        self.busy = threading.Lock()
        WORKDIR.mkdir(parents=True, exist_ok=True)

    def available(self) -> tuple[bool, str]:
        if not CLAUDE.exists():
            return False, "Claude command-line tool not installed"
        return True, "ready"

    def reset(self) -> None:
        self.history.clear()

    def ask(self, qid: str, question: str) -> None:
        threading.Thread(target=self._ask, args=(qid, question.strip()), daemon=True).start()

    def _prompt(self, question: str) -> str:
        snapshot = self.context_fn(question)
        convo = "\n\n".join(f"User: {q}\nJarvis: {a}" for q, a in self.history)
        parts = [f"<live_snapshot>\n{snapshot}\n</live_snapshot>"]
        if convo:
            parts.append(f"<earlier_in_this_conversation>\n{convo}\n</earlier_in_this_conversation>")
        parts.append(f"Question: {question}")
        return "\n\n".join(parts)

    def _ask(self, qid: str, question: str) -> None:
        ok, why = self.available()
        if not ok:
            self.emit({"id": qid, "kind": "error", "text": why})
            return
        if not self.busy.acquire(blocking=False):
            self.emit({"id": qid, "kind": "error",
                       "text": "Still answering the last question. Try again in a moment."})
            return
        started = time.time()
        try:
            self.emit({"id": qid, "kind": "status", "text": "Reading the dashboard..."})
            prompt = self._prompt(question)
            cmd = [str(CLAUDE), "-p", prompt, "--output-format", "stream-json", "--verbose",
                   "--include-partial-messages", "--model", MODEL,
                   "--tools", "WebSearch,WebFetch", "--allowedTools", "WebSearch,WebFetch",
                   "--append-system-prompt", SYSTEM, "--strict-mcp-config",
                   "--setting-sources", "project", "--no-session-persistence"]
            proc = subprocess.Popen(cmd, cwd=WORKDIR, stdin=subprocess.DEVNULL,
                                    stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
            timer = threading.Timer(TIMEOUT, proc.kill)
            timer.start()
            answer, streamed, final, error = [], False, None, None
            for line in proc.stdout:
                try:
                    msg = json.loads(line)
                except json.JSONDecodeError:
                    continue
                kind = msg.get("type")
                if kind == "stream_event":
                    ev = msg.get("event", {})
                    if ev.get("type") == "content_block_delta":
                        delta = ev.get("delta", {})
                        if delta.get("type") == "text_delta" and delta.get("text"):
                            streamed = True
                            answer.append(delta["text"])
                            self.emit({"id": qid, "kind": "delta", "text": delta["text"]})
                    elif ev.get("type") == "message_start" and answer:
                        # A new turn after a tool call: keep the earlier text, add a break.
                        answer.append("\n\n")
                        self.emit({"id": qid, "kind": "delta", "text": "\n\n"})
                elif kind == "assistant":
                    for block in msg.get("message", {}).get("content", []):
                        if block.get("type") == "tool_use":
                            inp = block.get("input", {})
                            what = inp.get("query") or inp.get("url") or ""
                            label = "Searching the web" if block.get("name") == "WebSearch" \
                                else "Reading a page"
                            self.emit({"id": qid, "kind": "status",
                                       "text": f"{label}: {what}"[:140]})
                        elif block.get("type") == "text" and not streamed and block.get("text"):
                            answer.append(block["text"])
                            self.emit({"id": qid, "kind": "delta", "text": block["text"]})
                elif kind == "result":
                    final = msg.get("result")
                    if msg.get("is_error"):
                        error = final or "Claude returned an error"
            proc.wait()
            timer.cancel()
            err_text = proc.stderr.read() if proc.stderr else ""
            text = (final or "".join(answer)).strip()
            if error or (proc.returncode and not text):
                why = error or err_text.strip()[-300:] or f"exit code {proc.returncode}"
                if "login" in why.lower() or "not logged in" in why.lower():
                    why = "Claude isn't logged in. Run ~/.local/bin/claude in a terminal and log in."
                elif "limit" in why.lower():
                    why = "Your Claude usage limit has been reached. " + why[:160]
                self.emit({"id": qid, "kind": "error", "text": why})
                return
            self.history.append((question, text[:1500]))
            self.emit({"id": qid, "kind": "done", "text": text,
                       "seconds": round(time.time() - started, 1)})
        except Exception as e:
            self.emit({"id": qid, "kind": "error", "text": f"Jarvis failed: {e}"})
        finally:
            self.busy.release()
