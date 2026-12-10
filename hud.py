#!/usr/bin/env python3
"""JARVIS: the live ORB dashboard.

  python hud.py                          live: start any time, it scans at 9:36 ET
  python hud.py --replay 2026-12-09      replay a past day (default 20x speed)
  python hud.py --replay 2026-12-09 --speed 60 --start 09:30

Then open http://localhost:8777

Alerts only: it finds and tracks setups and answers questions. You place every trade.
"""
from __future__ import annotations

import argparse
import json
import math
import os
import queue
import re
import threading
import time
import uuid
from collections import deque
from datetime import time as dtime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import numpy as np
import pandas as pd
import yfinance as yf

import alpaca
import config as C
from outcomes import exit_time
import data
import jarvis
import news
import options_data as O
import history_days as HD
import scan as S
import voice

NY = "America/New_York"
ROOT = Path(__file__).parent
WEB = ROOT / "web"
PORT = int(os.environ.get("PORT", 8777))
YF_LOCK = threading.Lock()      # yfinance downloads aren't thread-safe
STRIP = [("SPY", "SPY"), ("QQQ", "QQQ"), ("IWM", "IWM"), ("^VIX", "VIX"), ("^TNX", "10Y"),
         ("CL=F", "OIL"), ("GC=F", "GOLD"), ("BTC-USD", "BTC")]
WORD_STOP = {"I", "A", "AN", "THE", "IS", "IT", "ON", "AT", "TO", "OR", "BE", "DO", "GO", "SO",
             "UP", "US", "USA", "CEO", "CFO", "IPO", "ETF", "ATM", "OTM", "ITM", "IV", "GDP",
             "CPI", "PPI", "PCE", "FED", "FOMC", "EPS", "PE", "EV", "OK", "ORB", "DTE", "AM",
             "PM", "ET", "WHY", "WHAT", "HOW", "WHO", "MY", "ME", "VS", "AND", "FOR", "ALL",
             "NOW", "LOW", "HIGH", "BUY", "SELL", "PUT", "CALL", "CALLS", "PUTS", "VIX", "NFP"}


# ---------------------------------------------------------------- helpers

def clean(o):
    """Make anything JSON-safe (NaN -> null, numpy/pandas -> plain Python)."""
    if isinstance(o, dict):
        return {str(k): clean(v) for k, v in o.items()}
    if isinstance(o, (list, tuple, set, deque)):
        return [clean(v) for v in o]
    if isinstance(o, (np.integer,)):
        return int(o)
    if isinstance(o, (float, np.floating)):
        return None if not math.isfinite(float(o)) else float(o)
    if isinstance(o, pd.Timestamp):
        return o.isoformat()
    if isinstance(o, np.bool_):
        return bool(o)
    return o


def dumps(o) -> str:
    return json.dumps(clean(o), separators=(",", ":"))


def fetch_1m(tickers: list[str], day: pd.Timestamp, prepost: bool = False) -> dict:
    """1-minute bars for one day (Yahoo keeps about 30 days), New York time."""
    if not tickers:
        return {}
    start = day.strftime("%Y-%m-%d")
    end = (day + pd.Timedelta(days=1)).strftime("%Y-%m-%d")
    with YF_LOCK:
        df = yf.download(tickers, start=start, end=end, interval="1m", prepost=prepost,
                         group_by="ticker", auto_adjust=False, progress=False, threads=True)
    return {t: data._to_ny(d) for t, d in data._split(df, tickers).items()}


def prev_closes(tickers: list[str], day: pd.Timestamp) -> dict[str, float]:
    with YF_LOCK:
        df = yf.download(tickers, period="15d", interval="1d", group_by="ticker",
                         auto_adjust=False, progress=False, threads=True)
    out = {}
    for t, d in data._split(df, tickers).items():
        d = data._to_dates(d)
        before = d[d.index < day]
        if not before.empty:
            out[t] = float(before["Close"].iloc[-1])
    return out


def track(bars: pd.DataFrame | None, pick: dict, now: pd.Timestamp):
    """Where a setup stands on 1-minute bars up to `now`.

    Same rules as the backtest (outcomes.simulate): it triggers when price trades through
    the breakout level before TRIGGER_DEADLINE, the trigger bar is judged by its close, and
    after that a bar touching both stop and target counts as the stop. Flat at EXIT_DEADLINE
    (or EXIT_AFTER_MIN after the trigger, if set).
    Returns (status, event_time, R).
    """
    up = pick["dir"] > 0
    entry, stop, target = pick["entry"], pick["stop"], pick["target"]
    risk = abs(entry - stop) or 1e-9
    if bars is None or bars.empty:
        return ("armed" if now.time() < C.TRIGGER_DEADLINE else "no_trigger"), None, 0.0
    b = bars[(bars.index.time >= dtime(9, 35)) & (bars.index <= now)]
    triggered, last, exit_at = None, None, C.EXIT_DEADLINE
    for ts, h, l, c in zip(b.index, b["High"].to_numpy(), b["Low"].to_numpy(),
                           b["Close"].to_numpy()):
        t = ts.time()
        if triggered is None:
            if t >= C.TRIGGER_DEADLINE:
                return "no_trigger", ts, 0.0
            if not (h > entry if up else l < entry):
                continue
            triggered = ts
            exit_at = exit_time(ts.floor("5min"))  # same clock as the 5-minute backtest
            if (c <= stop) if up else (c >= stop):
                return "loss", ts, -1.0
            if (c >= target) if up else (c <= target):
                return "win", ts, abs(target - entry) / risk
            last = c
            continue
        if t >= exit_at:
            return "timeout", ts, ((last - entry) if up else (entry - last)) / risk
        if (l <= stop) if up else (h >= stop):
            return "loss", ts, -1.0
        if (h >= target) if up else (l <= target):
            return "win", ts, abs(target - entry) / risk
        last = c
    if triggered is None:
        return ("armed" if now.time() < C.TRIGGER_DEADLINE else "no_trigger"), None, 0.0
    r_now = ((last - entry) if up else (entry - last)) / risk
    if now.time() >= exit_at:
        return "timeout", now, r_now
    return "triggered", triggered, r_now


# ---------------------------------------------------------------- clock

class Clock:
    def __init__(self, replay: str | None, speed: float, start: str):
        self.replay = pd.Timestamp(replay) if replay else None
        self.speed = speed if self.replay is not None else 1.0
        if self.replay is not None:
            h, m = map(int, start.split(":"))
            self.sim0 = (self.replay + pd.Timedelta(hours=h, minutes=m)).tz_localize(NY)
            self.end = (self.replay + pd.Timedelta(hours=16, minutes=1)).tz_localize(NY)
            self.real0 = time.time()

    def now(self) -> pd.Timestamp:
        if self.replay is None:
            return pd.Timestamp.now(tz=NY)
        sim = self.sim0 + pd.Timedelta(seconds=(time.time() - self.real0) * self.speed)
        return min(sim, self.end)

    @property
    def day(self) -> pd.Timestamp:
        return self.replay if self.replay is not None else pd.Timestamp(self.now().date())

    def info(self) -> dict:
        return {"now": self.now().isoformat(), "real": time.time(), "speed": self.speed,
                "frozen": self.replay is not None and self.now() >= self.end}


def next_open(now: pd.Timestamp) -> pd.Timestamp:
    d = now.normalize() + pd.Timedelta(hours=9, minutes=30)
    if now >= d:
        d += pd.Timedelta(days=1)
    while d.dayofweek >= 5:
        d += pd.Timedelta(days=1)
    return d


def _hm(t: dtime) -> str:
    return f"{t.hour % 12 or 12}:{t.minute:02d}"


def rules() -> dict:
    """The trade-plan clock from config, worded for the dashboard."""
    trig, flat = C.TRIGGER_DEADLINE, C.EXIT_DEADLINE
    words = "noon" if trig == dtime(12, 0) else _hm(trig)
    after = C.EXIT_AFTER_MIN
    return {"trigger_min": trig.hour * 60 + trig.minute, "trigger": _hm(trig), "trigger_words": words,
            "flat_min": flat.hour * 60 + flat.minute, "flat": _hm(flat), "exit_after_min": after,
            "exit_words": (f"{after} min after entry (flat by {_hm(flat)} at the latest)" if after
                           else f"flat by {_hm(flat)}"),
            "timeout_label": f"Out after {after}m" if after else f"Flat {_hm(flat)}"}


def phase_of(now: pd.Timestamp) -> dict:
    day = now.normalize()
    at = lambda h, m: day + pd.Timedelta(hours=h, minutes=m)
    if now.dayofweek >= 5 or now >= at(16, 0):
        return {"phase": "closed", "label": "Market closed", "until": next_open(now).isoformat(),
                "until_label": "Opens in"}
    if now < at(9, 30):
        return {"phase": "pre", "label": "Pre-market", "until": at(9, 30).isoformat(),
                "until_label": "Opens in"}
    if now < at(9, 36):
        return {"phase": "or", "label": "Opening range", "until": at(9, 36).isoformat(),
                "until_label": "Scan in"}
    trig, flat = C.TRIGGER_DEADLINE, C.EXIT_DEADLINE
    if now < at(trig.hour, trig.minute):
        return {"phase": "hunt", "label": "Hunting breakouts",
                "until": at(trig.hour, trig.minute).isoformat(), "until_label": "Triggers close in"}
    if now < at(flat.hour, flat.minute):
        return {"phase": "manage", "label": "Managing", "until": at(flat.hour, flat.minute).isoformat(),
                "until_label": f"Flat by {_hm(flat)} in"}
    return {"phase": "close", "label": "Closing", "until": at(16, 0).isoformat(),
            "until_label": "Bell in"}


# ---------------------------------------------------------------- engine

class Engine:
    def __init__(self, clock: Clock):
        self.clock = clock
        self.replay = clock.replay is not None
        self.stop = threading.Event()
        self.lock = threading.Lock()
        self.clients: set[queue.Queue] = set()
        self.voice = voice.Voice()
        self.wire = news.Wire(C.UNIVERSE, on_item=self.on_news)
        self.book = O.OptionsBook(on_update=self.on_options)
        self.book.universe = list(C.UNIVERSE)
        self.jarvis = jarvis.Jarvis(self.context, lambda m: self.emit("jarvis", m))
        self.events: deque = deque(maxlen=200)
        self.picks: list[dict] = []
        self.radar: list[dict] = []
        self.scan_state = {"status": "waiting", "message": "", "header": None, "passed": 0,
                           "seen": 0, "at": None, "source": None}
        self.pending_scan = None          # replay: results held until 9:36 sim time
        self.history: dict | None = None  # every past day's top setups and lessons (History page)
        self.history_json: bytes | None = None
        self.bars: dict[str, pd.DataFrame] = {}
        self.bars_fetched: dict[str, float] = {}
        self.strip: list[dict] = []
        self.strip_bars: dict[str, pd.DataFrame] = {}
        self.strip_prev: dict[str, float] = {}
        self.focus: str | None = None
        self.last_news_voice = 0.0
        self.sources: dict = {}
        self.published_at: pd.Timestamp | None = None

    # ------------------------------------------------------------ plumbing

    def subscribe(self) -> queue.Queue:
        q: queue.Queue = queue.Queue(maxsize=2000)
        with self.lock:
            self.clients.add(q)
        return q

    def unsubscribe(self, q):
        with self.lock:
            self.clients.discard(q)

    def emit(self, event: str, payload) -> None:
        msg = (event, dumps(payload))
        with self.lock:
            clients = list(self.clients)
        for q in clients:
            try:
                q.put_nowait(msg)
            except queue.Full:
                pass

    def log_event(self, text: str, tickers=(), level="alert", kind="signal", speak: str | None = None,
                  ts: pd.Timestamp | None = None):
        item = {"id": uuid.uuid4().hex[:12], "ts": (ts or self.clock.now()).isoformat(),
                "src": "Jarvis", "headline": text, "tickers": list(tickers), "kind": kind,
                "level": level, "backlog": False}
        self.events.append(item)
        self.emit("feed", item)
        if speak:
            self.voice.say(speak, urgent=True)

    def snapshot(self) -> dict:
        feed = self.wire.recent(150) + list(self.events)
        feed.sort(key=lambda x: x["ts"])
        return {
            "mode": "replay" if self.replay else "live", "day": f"{self.clock.day:%Y-%m-%d}",
            "clock": self.clock.info(), "phase": phase_of(self.clock.now()),
            "scan": self.scan_state, "picks": self.picks, "radar": self.radar,
            "strip": self.strip, "feed": feed[-200:], "calendar": self.wire.calendar,
            "voice": {"on": self.voice.on, "name": self.voice.voice},
            "jarvis": dict(zip(("ready", "status"), self.jarvis.available()), model=jarvis.MODEL),
            "sources": self.sources, "focus": self.focus,
            "sectors": list(C.SECTORS) + ["INDEX"],
            "universe": {**C.SECTORS, "INDEX": list(C.INDEX_ETFS)},
            "history_ready": self.history_json is not None,
            "rules": rules(),
        }

    # ------------------------------------------------------------ news + options callbacks

    def on_news(self, item: dict):
        if item.get("backlog"):
            return
        self.emit("feed", item)
        if (not self.replay and item["level"] == "alert"
                and time.time() - self.last_news_voice > 25):
            self.last_news_voice = time.time()
            prefix = {"halt": "Trading halt.", "macro": "Data."}.get(item["kind"], "Headline.")
            self.voice.say(f"{prefix} {item['headline'][:160]}")

    def on_options(self, ticker: str, summary: dict):
        pick = next((p for p in self.picks if p["ticker"] == ticker), None)
        if pick is not None:
            pick["contract"] = self.preview(pick, summary)
            pick["levels"] = self.levels(summary)
            self.emit("pick", pick)
        if ticker == self.focus:
            self.emit("detail", {"ticker": ticker, "options": summary})

    @staticmethod
    def levels(s: dict) -> dict:
        keys = ("call_wall", "put_wall", "gamma_flip", "max_pain", "expected_move",
                "expected_move_pct", "atm_iv", "net_gex", "gex_regime", "spot")
        return {k: s.get(k) for k in keys}

    def preview(self, pick: dict, summary: dict) -> dict | None:
        c = (summary.get("suggested") or {}).get("C" if pick["dir"] > 0 else "P")
        if not c:
            return None
        out = {k: c.get(k) for k in ("label", "contract", "price", "bid", "ask", "spread_pct",
                                     "delta", "iv", "oi", "volume", "stale", "problem", "expiry")}
        spot = summary.get("spot") or 0
        if self.replay and spot and abs(spot / pick["entry"] - 1) > 0.03:
            out["note"] = ("This chain is today's, and the replayed price is far from today's, "
                           "so there's no P&L estimate.")
            return out
        at_entry = O.option_value(c, pick["entry"], 0.0)
        at_target = O.option_value(c, pick["target"], 0.5)
        at_stop = O.option_value(c, pick["stop"], 0.25)
        out.update({"at_entry": at_entry, "at_target": at_target, "at_stop": at_stop,
                    "target_pct": at_target / at_entry - 1 if at_entry > 0 else None,
                    "stop_pct": at_stop / at_entry - 1 if at_entry > 0 else None})
        return out

    # ------------------------------------------------------------ scanning

    def publish_scan(self, res: dict):
        cal = res["cal"]
        header = None
        if cal:
            top = cal.get("top") or {}
            se = cal.get("top_se") or 0
            header = {"start": f"{cal['start']:%Y-%m-%d}", "end": f"{cal['end']:%Y-%m-%d}",
                      "days": cal["days"], "triggered": cal["triggered"],
                      "base_rate": cal["base_rate"], "avg_r": cal["avg_r"],
                      "fifths": cal["fifths"], "top_n": cal["top_n"], "top": top,
                      "top_lo": top.get("avg_r", 0) - 1.96 * se if top else None,
                      "top_hi": top.get("avg_r", 0) + 1.96 * se if top else None,
                      "predictive": bool(cal["w"][1] > 0)}
        picks = []
        for rank, (_, r) in enumerate(res["picks"].iterrows(), 1):
            info = res["infos"].get(r.ticker, {})
            good, warn = S.explain(r, info)
            picks.append({
                "rank": rank, "ticker": r.ticker, "dir": int(r.direction),
                "side": "CALLS" if r.direction > 0 else "PUTS",
                "certainty": float(r.certainty) if pd.notna(r.certainty) else None,
                "score": float(r.score), "entry": float(r.entry), "stop": float(r.stop),
                "target": float(r.target), "or_high": float(r.h), "or_low": float(r.l),
                "rvol": float(r.rvol), "gap_atr": float(r.gap_atr), "or_atr": float(r.or_atr),
                "sector": C.SECTOR_OF.get(r.ticker, "OTHER"), "reasons": good, "warnings": warn,
                "info": {"headline": info.get("headline"),
                         "earnings_recent": info.get("earnings_recent"),
                         "earnings_soon": info.get("earnings_soon"),
                         "expiry": info.get("expiry"), "dte": info.get("dte")},
                "status": "armed", "status_ts": None, "trig_ts": None, "last": None,
                "r_now": 0.0, "contract": None, "levels": None})
        cand = res["cand"]
        radar = []
        for rank, (_, r) in enumerate(cand.iterrows(), 1):
            radar.append({"ticker": r.ticker, "dir": int(r.direction), "rank": rank,
                          "score": float(r.score), "sector": C.SECTOR_OF.get(r.ticker, "OTHER"),
                          "certainty": float(r.certainty) if pd.notna(r.certainty) else None,
                          "rvol": float(r.rvol)})
        with self.lock:
            self.published_at = self.clock.now()
            self.picks, self.radar = picks, radar
            self.scan_state = {"status": "done", "message": "", "header": header,
                               "passed": len(cand), "seen": res["seen"],
                               "at": self.clock.now().isoformat(), "source": res["source"]}
        self.book.picks = [p["ticker"] for p in picks]
        self.wire.picks = set(self.book.picks)
        for p in picks:  # options already loaded for a pick? attach them now
            s = self.book.get(p["ticker"])
            if s:
                p["contract"], p["levels"] = self.preview(p, s), self.levels(s)
        if picks and not self.focus:
            self.focus = picks[0]["ticker"]
            self.book.focus = self.focus
        self.emit("scan", {"scan": self.scan_state, "picks": self.picks, "radar": self.radar,
                           "focus": self.focus})
        if picks:
            top = picks[0]
            others = ", ".join(f"{p['ticker']} {p['side'].lower()}" for p in picks[1:3])
            cert = f", {top['certainty']:.0%} certainty" if top["certainty"] is not None else ""
            self.log_event(f"Scan complete: {len(cand)} of {res['seen']} passed. Top setup "
                           f"{top['ticker']} {top['side']}{cert}.", [p["ticker"] for p in picks[:3]],
                           speak=f"Scan complete. Top setup: {top['ticker']} {top['side'].lower()}"
                                 f"{cert}. Also {others}.")
        else:
            self.log_event("Scan complete: no setups passed the filters today.",
                           speak="Scan complete. No setups today.")

    def build_history(self, hist):
        """Summarise every past day for the History page (a few seconds, off the scan's path)."""
        def clean(o):  # NaN isn't valid JSON
            if isinstance(o, float):
                return o if math.isfinite(o) else None
            if isinstance(o, dict):
                return {k: clean(v) for k, v in o.items()}
            if isinstance(o, (list, tuple)):
                return [clean(v) for v in o]
            return o
        try:
            h = HD.build(hist, C.TOP_N)
            blob = json.dumps(clean(h), separators=(",", ":"), allow_nan=False).encode() if h else None
        except Exception as e:  # the page says it isn't ready; the rest of the HUD carries on
            print(f"history: {e}", flush=True)
            return
        if not h:
            return
        with self.lock:
            self.history, self.history_json = h, blob
        self.emit("history", {"ready": True, "days": h["total"]["days"]})

    def run_scan(self):
        live = not self.replay
        day = self.clock.day
        with self.lock:
            self.scan_state.update(status="running", message="Grading past setups...")
        self.emit("scan", {"scan": self.scan_state})
        try:
            res = S.scan(day, live=live, wait=live, reveal=False)
        except S.ScanError as e:
            with self.lock:
                self.scan_state.update(status="error", message=str(e))
            self.emit("scan", {"scan": self.scan_state})
            return
        except Exception as e:
            with self.lock:
                self.scan_state.update(status="error", message=f"Scan failed: {e}")
            self.emit("scan", {"scan": self.scan_state})
            return
        threading.Thread(target=self.build_history, args=(res.get("hist"),), daemon=True).start()
        if self.replay:
            tickers = res["picks"]["ticker"].tolist() if not res["picks"].empty else []
            self.bars = fetch_1m(tickers, day)
            with self.lock:
                self.scan_state.update(status="ready", message="Scan ready; releases at 9:36.")
            self.pending_scan = res
        else:
            self.publish_scan(res)

    def scan_loop(self):
        if self.replay:
            threading.Thread(target=self.run_scan, daemon=True).start()
            while not self.stop.is_set():
                if self.pending_scan is not None and self.clock.now().time() >= dtime(9, 36):
                    res, self.pending_scan = self.pending_scan, None
                    self.publish_scan(res)
                self.stop.wait(0.25)
            return
        scanned = None
        while not self.stop.is_set():
            now = self.clock.now()
            if now.dayofweek < 5 and scanned != now.date() and now.time() >= dtime(6, 0):
                scanned = now.date()
                self.run_scan()
            elif now.dayofweek >= 5 and self.scan_state["status"] == "waiting":
                with self.lock:
                    self.scan_state.update(message="Weekend: no scan. Try replay mode "
                                                   "(python hud.py --replay YYYY-MM-DD).")
                self.emit("scan", {"scan": self.scan_state})
            self.stop.wait(30)

    # ------------------------------------------------------------ watching picks

    def watch_loop(self):
        while not self.stop.is_set():
            now = self.clock.now()
            tickers = [p["ticker"] for p in self.picks]
            if tickers and not self.replay and data.market_state(now) != "pre":
                if time.time() - self.bars_fetched.get("_picks", 0) > 15:
                    try:
                        fresh = fetch_1m(tickers, self.clock.day)
                        self.bars.update(fresh)
                    except Exception:
                        pass
                    self.bars_fetched["_picks"] = time.time()
            changed, early = False, []
            for p in self.picks:
                b = self.bars.get(p["ticker"])
                status, ts, r = track(b, p, now)
                if b is not None and not b.empty:
                    upto = b[b.index <= now]
                    if not upto.empty:
                        last = float(upto["Close"].iloc[-1])
                        if last != p["last"]:
                            p["last"], changed = last, True
                if status == "triggered":
                    p["r_now"] = r
                if status != p["status"]:
                    old, p["status"] = p["status"], status
                    p["status_ts"] = ts.isoformat() if ts is not None else None
                    if status == "triggered" or (old == "armed" and status in ("win", "loss")):
                        p["trig_ts"] = p["status_ts"]
                    p["r_now"] = r
                    changed = True
                    self.announce(p, old, status, r, ts, early)
            if early:
                self.log_event("Already moving before the 9:36 scan: " + "; ".join(early) + ".",
                               [e.split()[0] for e in early],
                               speak=f"Heads up: {len(early)} picks moved before the scan.")
            if changed:
                self.emit("picks", [{k: p[k] for k in ("ticker", "status", "status_ts", "trig_ts",
                                                       "last", "r_now")} for p in self.picks])
            self.stop.wait(1.0 if self.replay else 3.0)

    def announce(self, p, old, status, r, ts, early=None):
        t, side = p["ticker"], p["side"].lower()
        verb = "above" if p["dir"] > 0 else "below"
        if early is not None and ts is not None and self.published_at is not None \
                and ts < self.published_at:
            # Happened before the scan was out (the 9:35 bar): one summary line, not ten.
            label = {"triggered": "triggered", "win": "triggered and hit target",
                     "loss": "triggered and stopped out"}.get(status, status.replace("_", " "))
            early.append(f"{t} {label} at {ts:%H:%M}")
            return
        if status == "triggered":
            self.log_event(f"{t} broke {verb} ${p['entry']:.2f}: trigger hit ({side}).", [t],
                           speak=f"{t} triggered {verb} {p['entry']:.2f}.", ts=ts)
        elif status == "win":
            pre = f"{t} broke {verb} ${p['entry']:.2f} and " if old == "armed" else f"{t} "
            self.log_event(f"{pre}hit target ${p['target']:.2f} ({r:+.1f}R).", [t],
                           speak=f"{t} hit target.", ts=ts)
        elif status == "loss":
            pre = f"{t} broke {verb} ${p['entry']:.2f} but " if old == "armed" else f"{t} "
            self.log_event(f"{pre}stopped out at ${p['stop']:.2f} (-1R).", [t],
                           speak=f"{t} stopped out.", ts=ts)
        elif status == "timeout":
            why = (f"{C.EXIT_AFTER_MIN} min after entry" if C.EXIT_AFTER_MIN and ts is not None
                   and ts.time() < C.EXIT_DEADLINE else f"{_hm(C.EXIT_DEADLINE)} PM")
            self.log_event(f"{t} still open at {why}: flat at {r:+.2f}R.", [t], level="watch",
                           ts=ts)
        elif status == "no_trigger":
            self.log_event(f"{t} never broke out before {rules()['trigger_words']}; setup expired.", [t], level="info",
                           ts=ts)

    # ------------------------------------------------------------ market strip

    def strip_loop(self):
        syms = [s for s, _ in STRIP]
        while not self.stop.is_set():
            day = self.clock.day
            try:
                if not self.strip_prev or time.time() - self.bars_fetched.get("_prev", 0) > 3600:
                    self.strip_prev = prev_closes(syms, day)
                    self.bars_fetched["_prev"] = time.time()
                if (not self.replay and time.time() - self.bars_fetched.get("_strip", 0) > 20) \
                        or (self.replay and not self.strip_bars):
                    self.strip_bars = fetch_1m(syms, day, prepost=not self.replay)
                    self.bars_fetched["_strip"] = time.time()
                now = self.clock.now()
                out = []
                for sym, label in STRIP:
                    b = self.strip_bars.get(sym)
                    if b is not None and self.replay:
                        b = b[b.index <= now]
                    last = float(b["Close"].iloc[-1]) if b is not None and not b.empty else None
                    prev = self.strip_prev.get(sym)
                    chg = (last / prev - 1) if last and prev else None
                    item = {"sym": sym, "label": label, "last": last, "chg": chg}
                    if sym == "^TNX" and last and prev:
                        item["bp"] = (last - prev) * (100 if last < 20 else 10)
                    out.append(item)
                if out != self.strip:
                    self.strip = out
                    self.emit("strip", out)
            except Exception:
                pass
            self.stop.wait(2.0 if self.replay else 10.0)

    # ------------------------------------------------------------ status

    def status_loop(self):
        while not self.stop.is_set():
            with self.book.lock:
                loaded, errors = len(self.book.data), len(self.book.errors)
            src = {"news": dict(self.wire.status), "options": {"loaded": loaded, "errors": errors,
                                                               "total": len(C.UNIVERSE)},
                   "alpaca_keys": alpaca.load_keys() is not None,
                   "history": "Alpaca (3 years)" if alpaca.has_history(C.UNIVERSE) else "Yahoo (60 days)"}
            if src != self.sources:
                self.sources = src
                self.emit("sources", src)
            cal = dumps(self.wire.calendar)
            if cal != getattr(self, "_cal_sent", None):
                self._cal_sent = cal
                self.emit("calendar", self.wire.calendar)
            self.emit("clock", {"clock": self.clock.info(), "phase": phase_of(self.clock.now())})
            self.stop.wait(5.0)

    # ------------------------------------------------------------ focus + detail

    def set_focus(self, ticker: str | None):
        self.focus = ticker
        self.book.focus = ticker
        if ticker:
            s = self.book.get(ticker)
            if s is None or time.time() - self.book.fetched.get(ticker, 0) > 60:
                threading.Thread(target=self.book.refresh, args=(ticker,), daemon=True).start()

    def bars_for(self, ticker: str) -> pd.DataFrame | None:
        b = self.bars.get(ticker)
        fresh = time.time() - self.bars_fetched.get(ticker, 0) < (3600 if self.replay else 30)
        if b is None or (not self.replay and not fresh and ticker not in self.book.picks):
            try:
                got = fetch_1m([ticker], self.clock.day)
                if ticker in got:
                    self.bars[ticker] = b = got[ticker]
                    self.bars_fetched[ticker] = time.time()
            except Exception:
                pass
        if b is not None and self.replay:
            b = b[b.index <= self.clock.now()]
        return b

    def detail(self, ticker: str) -> dict:
        b = self.bars_for(ticker)
        bars = []
        if b is not None and not b.empty:
            sess = b[(b.index.time >= dtime(9, 30)) & (b.index.time < dtime(16, 0))]
            bars = [[int(ts.timestamp()), round(float(o), 4), round(float(h), 4),
                     round(float(l), 4), round(float(c), 4), int(v)]
                    for ts, o, h, l, c, v in zip(sess.index, sess["Open"], sess["High"],
                                                 sess["Low"], sess["Close"], sess["Volume"])]
        pick = next((p for p in self.picks if p["ticker"] == ticker), None)
        return {"ticker": ticker, "bars": bars, "options": self.book.get(ticker),
                "options_error": self.book.errors.get(ticker), "pick": pick,
                "name": self.wire.names.get(ticker, ""),
                "news": self.wire.recent(12, ticker=ticker)}

    # ------------------------------------------------------------ Jarvis context

    def find_tickers(self, q: str) -> list[str]:
        found = []
        for tok in re.findall(r"\$?[A-Za-z][A-Za-z.]{0,5}", q):
            bare = tok.lstrip("$").rstrip(".")
            up = bare.upper()
            if tok.startswith("$") or (bare.isupper() and up not in WORD_STOP):
                if up in self.wire.names or up in C.UNIVERSE:
                    found.append(up)
            elif up in C.UNIVERSE and len(up) >= 3 and up not in WORD_STOP:
                found.append(up)
        low = q.lower()
        for rx, t in self.wire.tagger.patterns:
            if re.search(rx.pattern, low, re.I):
                found.append(t)
        return list(dict.fromkeys(found))[:3]

    def describe_ticker(self, t: str) -> str:
        lines = [f"== {t} ({self.wire.names.get(t, 'name unknown')}) =="]
        day = self.clock.day
        try:
            b = self.bars_for(t)
            prev = prev_closes([t], day).get(t)
        except Exception:
            b, prev = None, None
        if b is not None and not b.empty:
            sess = b[(b.index.time >= dtime(9, 30)) & (b.index.time < dtime(16, 0))]
            src = sess if not sess.empty else b
            last, lt = float(src["Close"].iloc[-1]), src.index[-1]
            chg = f", {last / prev - 1:+.2%} vs prior close {prev:.2f}" if prev else ""
            hi_t, lo_t = src["High"].idxmax(), src["Low"].idxmin()
            lines.append(f"Last {last:.2f} at {lt:%H:%M}{chg}. Day range {src['Low'].min():.2f} "
                         f"({lo_t:%H:%M}) to {src['High'].max():.2f} ({hi_t:%H:%M}). "
                         f"Volume so far {int(src['Volume'].sum()):,}.")
            c5 = src["Close"].resample("5min").last().dropna()
            if len(c5) > 2:
                moves = c5.pct_change().dropna()
                big = moves.abs().nlargest(3)
                lines.append("Biggest 5-minute moves: " + "; ".join(
                    f"{moves[i]:+.2%} into {i + pd.Timedelta(minutes=5):%H:%M}" for i in big.index))
                tail = c5.iloc[-13:]
                lines.append("5-minute closes (last hour): " + ", ".join(
                    f"{i + pd.Timedelta(minutes=5):%H:%M} {v:.2f}" for i, v in tail.items()))
        else:
            lines.append("No intraday bars available for this day.")
        s = self.book.get(t)
        if s is None or time.time() - self.book.fetched.get(t, 0) > 300:
            s = self.book.refresh(t) or s
        if s:
            lines.append(self.options_line(s))
        hl = self.wire.recent(10, ticker=t)
        if hl:
            lines.append("Headlines mentioning it: " + " | ".join(
                f"{h['ts'][11:16]} [{h['src']}] {h['headline']}" for h in hl))
        else:
            lines.append("No headlines on the wire mention it.")
        cand = next((r for r in self.radar if r["ticker"] == t), None)
        if cand:
            lines.append(f"Scanner: candidate #{cand['rank']} ({'calls' if cand['dir'] > 0 else 'puts'}),"
                         f" first-5-minute volume {cand['rvol']:.1f}x normal.")
        return "\n".join(lines)

    @staticmethod
    def options_line(s: dict) -> str:
        f = lambda v, fmt: "n/a" if v is None else format(v, fmt)
        parts = [f"Options (Yahoo, nearest expiry {s['expiry']}, {s['dte']} DTE"
                 f"{'' if s.get('quotes_live') else ', quotes stale/closed'}):",
                 f"expected move ±${f(s['expected_move'], '.2f')} ({f(s['expected_move_pct'], '.1%')})",
                 f"ATM IV {f(s['atm_iv'], '.0%')}", f"skew {f(s['skew'] and s['skew'] * 100, '+.1f')} pts",
                 f"est. net dealer gamma ${s['net_gex'] / 1e6:+.1f}M per 1% ({s['gex_regime']})",
                 f"gamma flip {f(s['gamma_flip'], '.2f')}", f"call wall {f(s['call_wall'], 'g')}",
                 f"put wall {f(s['put_wall'], 'g')}", f"max pain {f(s['max_pain'], 'g')}",
                 f"P/C OI {f(s['pcr_oi'], '.2f')}", f"P/C volume {f(s['pcr_vol'], '.2f')}"]
        if s.get("unusual"):
            parts.append("unusual volume: " + ", ".join(
                f"{u['label']} {u['volume']:,} vs OI {u['oi']:,}" for u in s["unusual"][:3]))
        return "; ".join(parts)

    def context(self, question: str) -> str:
        now = self.clock.now()
        ph = phase_of(now)
        L = [f"TIME: {now:%a %b %-d %Y %H:%M} ET. Phase: {ph['label']}."]
        if self.replay:
            L.append(f"REPLAY MODE at {self.clock.speed:g}x: prices and scanner results are from "
                     f"{self.clock.day:%b %-d, %Y}, but the news wire, calendar and option chains "
                     "are LIVE from today. Don't link today's headlines to the replayed price moves.")
        if self.strip:
            L.append("MARKET: " + " | ".join(
                f"{s['label']} {s['last']:.2f}" + (f" ({s['chg']:+.2%})" if s.get("chg") is not None else "")
                for s in self.strip if s.get("last")))
        sc, h = self.scan_state, self.scan_state.get("header")
        if sc["status"] == "done":
            L.append(f"SCANNER ({sc['source']} history): {sc['passed']} of {sc['seen']} stocks passed "
                     "the ORB filters at 9:36.")
            if h:
                L.append(f"  Track record {h['start']} to {h['end']} ({h['days']} days): "
                         f"{h['base_rate']:.0%} of breakouts hit target; top-{h['top_n']} average "
                         f"{h['top']['avg_r']:+.2f}R (95% range {h['top_lo']:+.2f} to {h['top_hi']:+.2f}R)."
                         + ("" if h["predictive"] else " Higher scores have NOT done better so far."))
        else:
            L.append(f"SCANNER: {sc['status']}. {sc['message']}")
        if self.picks:
            L.append("PICKS (trigger = breakout level, stop = range midpoint, target = 1R, 1:1):")
            for p in self.picks:
                cert = f"{p['certainty']:.0%}" if p["certainty"] is not None else "n/a"
                st = p["status"] + (f" since {p['status_ts'][11:16]}" if p["status_ts"] else "")
                live = f", last {p['last']:.2f}" if p["last"] else ""
                rr = f" ({p['r_now']:+.2f}R)" if p["status"] == "triggered" else ""
                L.append(f"#{p['rank']} {p['ticker']} {p['side']} certainty {cert}; {st}{live}{rr}; "
                         f"trigger {p['entry']:.2f} stop {p['stop']:.2f} target {p['target']:.2f}; "
                         f"rvol {p['rvol']:.1f}x, gap {p['gap_atr']:+.1f} ATR. "
                         f"Reasons: {'; '.join(p['reasons']) or 'none'}. "
                         f"Warnings: {'; '.join(p['warnings']) or 'none'}.")
                s = self.book.get(p["ticker"])
                if s:
                    L.append("   " + self.options_line(s))
                c = p.get("contract")
                if c:
                    est = ""
                    if c.get("at_target") is not None:
                        est = (f"; model value at trigger ${c['at_entry']:.2f}, at target "
                               f"${c['at_target']:.2f} ({c['target_pct']:+.0%}), at stop "
                               f"${c['at_stop']:.2f} ({c['stop_pct']:+.0%})")
                    L.append(f"   Suggested contract {c['label']} at ${c['price']:.2f}"
                             f"{' (stale quote)' if c.get('stale') else ''}, delta {c['delta']:.2f}"
                             f"{est}{'; ' + c['problem'] if c.get('problem') else ''}.")
            rest = [r for r in self.radar if r["rank"] > len(self.picks)][:20]
            if rest:
                L.append("OTHER CANDIDATES: " + ", ".join(
                    f"#{r['rank']} {r['ticker']} {'calls' if r['dir'] > 0 else 'puts'}" for r in rest))
        ev = list(self.events)[-15:]
        if ev:
            L.append("EVENTS: " + " | ".join(f"{e['ts'][11:16]} {e['headline']}" for e in ev))
        cal = self.wire.calendar
        if cal["macro"]:
            L.append("US ECONOMIC CALENDAR TODAY (ET): " + "; ".join(
                f"{e['ts'][11:16]} {e['name']}" + (f" actual {e['actual']}" if e["actual"] else "")
                + (f" vs {e['consensus']} expected" if e["consensus"] else "")
                for e in cal["macro"][:25]))
        if cal["earnings"]:
            L.append("EARNINGS TODAY (tracked stocks): " + ", ".join(
                f"{e['ticker']} {e['when']}" for e in cal["earnings"]))
        news_items = self.wire.recent(45)
        if news_items:
            L.append("NEWS WIRE (oldest to newest, ET):")
            L += [f"  {n['ts'][5:10]} {n['ts'][11:16]} [{n['src']}] {n['headline']}"
                  + (f" {{{','.join(n['tickers'])}}}" if n["tickers"] else "") for n in news_items]
        asked = self.find_tickers(question)
        if self.focus and self.focus not in asked:
            asked.append(self.focus)
        for t in asked[:3]:
            L.append(self.describe_ticker(t))
        return "\n".join(L)

    # ------------------------------------------------------------ run

    def start(self):
        for target in (lambda: self.wire.run_forever(self.stop),
                       lambda: self.book.run_forever(self.stop),
                       self.scan_loop, self.watch_loop, self.strip_loop, self.status_loop):
            threading.Thread(target=target, daemon=True).start()


# ---------------------------------------------------------------- HTTP

TYPES = {".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8",
         ".js": "application/javascript; charset=utf-8", ".woff2": "font/woff2",
         ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon"}


def make_handler(engine: Engine):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *args):
            pass

        def _send(self, code: int, body: bytes, ctype: str):
            self.send_response(code)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def _json(self, obj, code=200):
            self._send(code, dumps(obj).encode(), "application/json")

        def _body(self) -> dict:
            n = int(self.headers.get("Content-Length") or 0)
            try:
                return json.loads(self.rfile.read(n) or b"{}")
            except json.JSONDecodeError:
                return {}

        def do_GET(self):
            url = urlparse(self.path)
            path = url.path
            if path == "/":
                path = "/index.html"
            if path == "/api/state":
                return self._json(engine.snapshot())
            if path == "/api/detail":
                t = (parse_qs(url.query).get("t") or [""])[0].upper()[:10]
                return self._json(engine.detail(t)) if t else self._json({}, 400)
            if path == "/api/history":
                body = engine.history_json
                return self._send(200, body, "application/json") if body else self._json({"ready": False})
            if path == "/api/stream":
                return self.stream()
            f = (WEB / path.lstrip("/")).resolve()
            if WEB.resolve() in f.parents and f.is_file():
                return self._send(200, f.read_bytes(), TYPES.get(f.suffix, "application/octet-stream"))
            self._send(404, b"not found", "text/plain")

        def do_POST(self):
            path = urlparse(self.path).path
            body = self._body()
            if path == "/api/focus":
                t = str(body.get("ticker") or "").upper()[:10] or None
                engine.set_focus(t)
                return self._json({"ok": True, "focus": t})
            if path == "/api/voice":
                engine.voice.set(bool(body.get("on")))
                engine.emit("voice", {"on": engine.voice.on, "name": engine.voice.voice})
                return self._json({"on": engine.voice.on})
            if path == "/api/speak":
                engine.voice.say(str(body.get("text") or "")[:600], urgent=True)
                return self._json({"ok": True})
            if path == "/api/ask":
                q = str(body.get("q") or "").strip()[:2000]
                qid = str(body.get("id") or uuid.uuid4().hex[:10])[:20]
                if not q:
                    return self._json({"error": "empty question"}, 400)
                engine.jarvis.ask(qid, q)
                return self._json({"id": qid})
            if path == "/api/jarvis/reset":
                engine.jarvis.reset()
                return self._json({"ok": True})
            self._json({"error": "not found"}, 404)

        def stream(self):
            q = engine.subscribe()
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Connection", "keep-alive")
            self.end_headers()
            try:
                self.wfile.write(f"event: state\ndata: {dumps(engine.snapshot())}\n\n".encode())
                self.wfile.flush()
                while not engine.stop.is_set():
                    try:
                        event, payload = q.get(timeout=15)
                        self.wfile.write(f"event: {event}\ndata: {payload}\n\n".encode())
                    except queue.Empty:
                        self.wfile.write(b": ping\n\n")
                    self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError, OSError):
                pass
            finally:
                engine.unsubscribe(q)

    return Handler


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--replay", help="replay a past day, YYYY-MM-DD (Yahoo keeps ~30 days of "
                                     "1-minute bars)")
    ap.add_argument("--speed", type=float, default=20.0, help="replay speed (default 20x)")
    ap.add_argument("--start", default="09:25", help="replay start time ET (default 09:25)")
    ap.add_argument("--port", type=int, default=PORT)
    ap.add_argument("--mute", action="store_true", help="start with voice off")
    args = ap.parse_args()

    clock = Clock(args.replay, args.speed, args.start)
    engine = Engine(clock)
    if args.mute:
        engine.voice.set(False)
    engine.start()
    server = ThreadingHTTPServer(("127.0.0.1", args.port), make_handler(engine))
    server.daemon_threads = True
    mode = f"replay of {args.replay} at {clock.speed:g}x" if args.replay else "live"
    print(f"JARVIS is up ({mode}): http://localhost:{args.port}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        engine.stop.set()
        engine.voice.stop()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
