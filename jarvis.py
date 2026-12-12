"""Ask Jarvis: questions answered by Claude, using your Claude subscription.

Each question runs the Claude Code command-line tool in the background with a live
snapshot of the dashboard (picks, prices, options and gamma levels, the news wire, the
day's events) pasted into the prompt. Claude can also search the web. It has no access to
files, the shell, or your broker: it can't place trades or change anything.
"""
from __future__ import annotations

import json
import os
import re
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


VOICE_MODEL = os.environ.get("JARVIS_VOICE_MODEL", "haiku")
VOICE_SYSTEM = """You are Jarvis, talking out loud to the user through their trading dashboard. They asked you
something by voice and will HEAR your answer, so talk like a sharp friend at the next desk, not a report.

- Answer in two short sentences, three at most, under 40 words in all. Say the one thing that matters first and
  leave out the rest; they can ask a follow-up.
- No lists, bullets, headings, markdown, links, tickers in parentheses or emoji. Plain spoken sentences only.
- Say numbers the way people speak them: "about 303 dollars", "up a bit over one percent", "around 10:40 this
  morning". Round prices; never read out long decimals.
- Use the live snapshot first. For "why is it moving" questions, match the move's timing to the headlines and the
  market, and say how sure you are in plain words ("probably", "looks like"). Only search the web if the snapshot
  has nothing useful, and keep the answer just as short.
- Don't open with filler like "Sure", "Great question" or "Based on the data". Don't end with an offer to help.
- If they ask for detail, you may go to five sentences. You don't place trades and don't tell them how much to
  risk."""


ACTIONS = """

You control the dashboard's screen. When the user asks to go somewhere, open, show, pull up or zoom into something,
start your reply with exactly one line in one of these forms, then your normal answer on the next line:
@go city=index      (cities: scan, earnings, fda, index, news)
@go stock=JPM       (opens that stock's own page; use its ticker)
@go page=history    (pages: deck, jarvis, wire, history, premarket)
The dashboard runs the line and never shows or says it. Use it only for a move the user asked for, at most once,
and never say you can't move, open or control the screen."""
SYSTEM += ACTIONS
VOICE_SYSTEM += ACTIONS + " After the line, say one short sentence about what's there."

GO_LINE = re.compile(r"^[ \t]*@go\b[^\n]*\n?", re.I | re.M)
GO_RE = re.compile(r"\s*@go\s+(city|world|stock|ticker|page)\s*=\s*([A-Za-z0-9.\-]+)[^\n]*\n?", re.I)
_CITY = {"scan": "scan", "scanner": "scan", "main": "scan", "orb": "scan", "earnings": "earnings", "fda": "fda",
         "biotech": "fda", "index": "index", "indexes": "index", "etf": "index", "news": "news"}
_PAGE = {"deck": "command", "home": "command", "command": "command", "jarvis": "jarvis", "chat": "jarvis", "wire": "wire",
         "history": "history", "premarket": "premarket", "pre-market": "premarket"}


def go_action(kind: str, value: str) -> dict | None:
    """'@go city=index' -> a dashboard action the browser runs (same shape as voicecmd's)."""
    kind, v = kind.lower(), value.strip().lower()
    if kind in ("city", "world"):
        return {"type": "world", "world": _CITY[v]} if v in _CITY else None
    if kind == "page":
        return {"type": "page", "page": _PAGE[v]} if v in _PAGE else None
    t = value.strip().upper()
    return {"type": "ticker", "ticker": t, "mode": "dive"} if re.fullmatch(r"[A-Z][A-Z0-9.\-]{0,6}", t) else None


class Jarvis:
    def __init__(self, context_fn, emit):
        self.context_fn = context_fn     # question -> snapshot text
        self.emit = emit                 # dict -> None, streamed to the dashboard
        self.history: deque = deque(maxlen=4)
        self.busy = threading.Lock()
        self.speak = None                # text -> None: set by the server to the voice's reply channel
        self.hushed = False              # the user cut the spoken answer off: say nothing more of it
        self.proc = None                 # the running claude process
        self.cur_voice = False           # is the running answer a spoken one?
        WORKDIR.mkdir(parents=True, exist_ok=True)

    def available(self) -> tuple[bool, str]:
        if not CLAUDE.exists():
            return False, "Claude command-line tool not installed"
        return True, "ready"

    def reset(self) -> None:
        self.history.clear()

    def cancel_voice(self) -> None:
        """The user talked over Jarvis or said stop: drop the rest of a spoken answer and end its claude run."""
        self.hushed = True
        if self.cur_voice and self.proc and self.proc.poll() is None:
            try:
                self.proc.kill()
            except Exception:
                pass

    def ask(self, qid: str, question: str, voice: bool = False) -> None:
        threading.Thread(target=self._ask, args=(qid, question.strip(), voice), daemon=True).start()

    def _prompt(self, question: str) -> str:
        snapshot = self.context_fn(question)
        convo = "\n\n".join(f"User: {q}\nJarvis: {a}" for q, a in self.history)
        parts = [f"<live_snapshot>\n{snapshot}\n</live_snapshot>"]
        if convo:
            parts.append(f"<earlier_in_this_conversation>\n{convo}\n</earlier_in_this_conversation>")
        parts.append(f"Question: {question}")
        return "\n\n".join(parts)

    def _ask(self, qid: str, question: str, voice: bool = False) -> None:
        ok, why = self.available()
        if not ok:
            self.emit({"id": qid, "kind": "error", "text": why})
            return
        if not self.busy.acquire(timeout=4):  # a cancelled answer needs a moment to wind down
            self.emit({"id": qid, "kind": "error",
                       "text": "Still answering the last question. Try again in a moment."})
            return
        started = time.time()
        self.hushed, self.cur_voice = False, voice
        try:
            self.emit({"id": qid, "kind": "status", "text": "Reading the dashboard..."})
            prompt = self._prompt(question)
            cmd = [str(CLAUDE), "-p", prompt, "--output-format", "stream-json", "--verbose",
                   "--include-partial-messages", "--model", VOICE_MODEL if voice else MODEL,
                   "--tools", "WebSearch,WebFetch", "--allowedTools", "WebSearch,WebFetch",
                   "--append-system-prompt", VOICE_SYSTEM if voice else SYSTEM, "--strict-mcp-config",
                   "--setting-sources", "project", "--no-session-persistence"]
            proc = self.proc = subprocess.Popen(cmd, cwd=WORKDIR, stdin=subprocess.DEVNULL,
                                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
            timer = threading.Timer(TIMEOUT, proc.kill)
            timer.start()
            answer, streamed, final, error = [], False, None, None
            pending = [""]  # voice: text not spoken yet; each finished sentence goes out as it streams in

            head = [True, ""]  # at the start of a turn, hold text back until any "@go" line is complete

            def put(txt):
                answer.append(txt); pending[0] += txt; speak_ready()
                self.emit({"id": qid, "kind": "delta", "text": txt})

            def feed(txt, end=False):
                if head[0]:
                    head[1] += txt
                    s = head[1].lstrip()
                    if not s and not end:
                        return
                    if s.startswith("@") and "\n" not in s and len(s) < 160 and not end:
                        return
                    m = GO_RE.match(s) if s.startswith("@") else None
                    if m:
                        a = go_action(m.group(1), m.group(2))
                        if a:
                            self.emit({"id": qid, "kind": "action", "action": a})
                        s = s[m.end():].lstrip()
                    else:
                        s = head[1]
                    head[0], head[1] = False, ""
                    if s:
                        put(s)
                    return
                if txt:
                    put(txt)

            def speak_ready(flush=False):
                if not (voice and self.speak) or self.hushed:
                    pending[0] = ""
                    return
                buf = pending[0]
                while True:
                    m = re.search(r"[.!?](?:[\"')\]]*)\s", buf[12:]) if not flush else None
                    if not m:
                        break
                    cut = 12 + m.end()
                    self.speak(buf[:cut].strip()); buf = buf[cut:]
                if flush and buf.strip():
                    self.speak(buf.strip()); buf = ""
                pending[0] = buf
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
                            feed(delta["text"])
                    elif ev.get("type") == "message_start":
                        feed("", end=True)
                        head[0], head[1] = True, ""
                        if answer:
                            # A new turn after a tool call: keep the earlier text, add a break.
                            if voice:  # a voice answer is only what comes after the search
                                answer.clear(); pending[0] = ""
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
                            head[0], head[1] = True, ""
                            feed(block["text"], end=True)
                elif kind == "result":
                    final = msg.get("result")
                    if msg.get("is_error"):
                        error = final or "Claude returned an error"
            feed("", end=True)
            proc.wait()
            timer.cancel()
            err_text = proc.stderr.read() if proc.stderr else ""
            text = GO_LINE.sub("", final or "".join(answer)).strip()
            if self.hushed and voice:  # cut off on purpose: close it quietly, no error
                self.emit({"id": qid, "kind": "done", "text": "".join(answer).strip() or "…",
                           "seconds": round(time.time() - started, 1)})
                return
            if error or (proc.returncode and not text):
                why = error or err_text.strip()[-300:] or f"exit code {proc.returncode}"
                if "login" in why.lower() or "not logged in" in why.lower():
                    why = "Claude isn't logged in. Run ~/.local/bin/claude in a terminal and log in."
                elif "limit" in why.lower():
                    why = "Your Claude usage limit has been reached. " + why[:160]
                self.emit({"id": qid, "kind": "error", "text": why})
                return
            speak_ready(flush=True)
            self.history.append((question, text[:1500]))
            self.emit({"id": qid, "kind": "done", "text": text,
                       "seconds": round(time.time() - started, 1)})
        except Exception as e:
            self.emit({"id": qid, "kind": "error", "text": f"Jarvis failed: {e}"})
        finally:
            self.proc, self.cur_voice = None, False
            self.busy.release()
