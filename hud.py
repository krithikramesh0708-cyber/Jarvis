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
import voicecmd
from outcomes import exit_time
import data
import jarvis
import news
import options_data as O
import history_days as HD
import extras as X
import notify
import playbook as PB
import runners as RN
import settings as ST
import scan as S
import strategies as SG
import voice

NY = "America/New_York"
ROOT = Path(__file__).parent
WEB = ROOT / "web"
PORT = int(os.environ.get("PORT", 8777))
YF_LOCK = data.YF_LOCK          # one lock for every Yahoo download in the app (yfinance isn't thread-safe)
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


try:  # each stock's average absolute earnings-day move over its last 8 reports (research/pead.py)
    EARN_MOVES = json.loads((ROOT / "cache" / "earn_moves.json").read_text())
except Exception:
    EARN_MOVES = {}


def hft_info() -> dict:
    """The Kalshi paper bot's live state and the HFT research summary (hft/), for the Jarvis page."""
    out = {}
    for k, f in (("paper", "paper_state.json"), ("research", "hft_summary.json")):
        p = ROOT / "hft" / "data" / f
        try:
            out[k] = json.loads(p.read_text()) if p.exists() else None
        except (OSError, ValueError):
            out[k] = None
    if out.get("paper"):
        out["paper"]["age_s"] = round(time.time() - out["paper"].get("t", 0))
    return out


def load_fda_cal() -> list[dict]:
    """Upcoming PDUFA dates and trial readouts with measured odds (research/fda_cal.py, rebuilt nightly)."""
    f = ROOT / "research" / "data" / "cat" / "fda_calendar.json"
    try:
        j = json.loads(f.read_text())
        today = pd.Timestamp.now(tz=NY).strftime("%Y-%m-%d")
        return [e for e in j.get("events", []) if e["when"] >= today]
    except Exception:
        return []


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


def daily_bars(tickers: list[str], day: pd.Timestamp, days: int = 120) -> dict[str, pd.DataFrame]:
    """Daily bars (Yahoo) for the few months up to `day`, indexed by date."""
    if not tickers:
        return {}
    start = (day - pd.Timedelta(days=days)).strftime("%Y-%m-%d")
    end = (day + pd.Timedelta(days=1)).strftime("%Y-%m-%d")
    with YF_LOCK:
        df = yf.download(tickers, start=start, end=end, interval="1d", group_by="ticker",
                         auto_adjust=False, progress=False, threads=True)
    return {t: data._to_dates(d) for t, d in data._split(df, tickers).items()}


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
    b = bars[(bars.index.time >= SG.or_end_time(pick)) & (bars.index <= now)]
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

    def seek(self, hhmm: str) -> bool:
        """Replay only: jump the clock to HH:MM ET on the replay day."""
        if self.replay is None:
            return False
        h, m = map(int, hhmm.split(":"))
        t = (self.replay + pd.Timedelta(hours=h, minutes=m)).tz_localize(NY)
        lo = (self.replay + pd.Timedelta(hours=9, minutes=25)).tz_localize(NY)
        self.sim0, self.real0 = min(max(t, lo), self.end), time.time()
        return True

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
        # news runners: small-cap catalysts from SEC filings and press wires, live only (no history to replay)
        self.runners = None if self.replay else RN.Runners(alpaca.load_keys(), on_update=self.on_runners)
        self.runner_list: list[dict] = []
        self.runner_told: set[str] = set()
        self.fda_cal = load_fda_cal()
        self.book.universe = list(C.UNIVERSE)
        self.jarvis = jarvis.Jarvis(self.context, lambda m: self.emit("jarvis", m))
        self.jarvis.speak = lambda text: self.voice.say(text, force=True)
        self.resolver = voicecmd.Resolver()
        self.prev_cache: dict[str, float] = {}
        self.events: deque = deque(maxlen=200)
        self.picks: list[dict] = []
        self.radar: list[dict] = []
        self.scan_state = {"status": "waiting", "message": "", "header": None, "passed": 0,
                           "seen": 0, "at": None, "source": None}
        self.pending_scan = None          # replay: results held until 9:36 sim time
        self.scan_t0 = None               # when the current scan attempt was due (for the stuck-scan watchdog)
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
        self.bench: list[dict] = []        # next setups, promoted when a pick fails the options gate
        self.skipped: list[dict] = []      # picks the options gate dropped
        self.watch: list[dict] = []        # watchlist names (tracked even outside the top N)
        self.raw: dict[tuple, dict] = {}   # latest suggested contract per (ticker, direction), for P&L estimates
        self.strats: list[dict] = []       # strategy setups: earnings gap, index 30-min, FDA/trial day 1
        self.strat_state = {"status": "waiting", "note": "", "skipped": []}
        self._budget_sent = None
        self.top_keys: list[str] = []      # the day's top MAX_TRADES setups (the budget trades)
        self.earn_cal: list[dict] = []     # earnings around today, for the dashboard's earnings city
        self.last_res: dict | None = None
        self.regime_ref = X.load_regimes()
        self.regime: dict | None = None
        self.premarket: dict | None = None
        self._pm_at = 0.0
        self.recap: dict | None = None
        self.recap_day = None
        self.health: dict = {}
        self.quiet_until = 0.0             # after a replay seek: update quietly, no announcements
        self.warned: set = set()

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
            "rules": rules(), "skipped": self.skipped, "watch": self.watch, "regime": self.regime,
            "premarket": self.premarket, "recap": self.recap, "health": self.health,
            "settings": ST.get(), "gate_live": self.gate_live(),
            "strats": self.strats, "strat_info": SG.INFO, "strat_state": self.strat_state,
            "budget": self.budget_state(), "top_odds": SG.top_odds(), "earn_cal": self.earn_cal,
            "runners": self.runner_list, "runner_info": RN.info(), "fda_cal": self.fda_cal, "earn_moves": EARN_MOVES,
        }

    # ------------------------------------------------------------ news + options callbacks

    def on_news(self, item: dict):
        if item.get("backlog"):
            return
        self.emit("feed", item)
        for t in item.get("tickers") or []:
            for p in self.setups_for(t):
                self.label(p)
                if self.shown(p):
                    self.emit("pick", p)
        if (not self.replay and item["level"] == "alert"
                and time.time() - self.last_news_voice > 25):
            self.last_news_voice = time.time()
            prefix = {"halt": "Trading halt.", "macro": "Data."}.get(item["kind"], "Headline.")
            self.voice.say(f"{prefix} {item['headline'][:160]}")

    def find_pick(self, ticker: str) -> dict | None:
        for group in (self.picks, self.strats, self.bench, self.watch):
            for p in group:
                if p["ticker"] == ticker and "entry" in p:
                    return p
        return None

    def setups_for(self, ticker: str) -> list[dict]:
        return [p for group in (self.picks, self.strats, self.bench, self.watch) for p in group
                if p["ticker"] == ticker and "entry" in p]

    def shown(self, p: dict) -> bool:
        return any(p is q for g in (self.picks, self.watch, self.strats) for q in g)

    def attach_contract(self, p: dict, s: dict):
        """Suggested contract for a setup; a first-break setup still waiting for its side gets both."""
        if p.get("either") and p["dir"] == 0:
            both = None
            if p.get("or_high") is not None:
                both = {}
                for d, k in ((1, "up"), (-1, "dn")):
                    q = dict(p)
                    SG.set_side(q, d)
                    both[k] = self.preview(q, s)
            p["contracts"], p["contract"] = both, None
        else:
            sug = (s.get("suggested") or {}).get("C" if p["dir"] > 0 else "P")
            if sug:
                self.raw[(p["ticker"], p["dir"])] = sug
            p["contract"], p["contracts"] = self.preview(p, s), None
        p["levels"] = self.levels(s)
        self.label(p)

    def book_list(self) -> list[str]:
        return list(dict.fromkeys([p["ticker"] for p in self.picks] + [b["ticker"] for b in self.bench[:4]]
                                  + [w["ticker"] for w in self.watch if "entry" in w]
                                  + [x["ticker"] for x in self.strats] + ["SPY"]))

    def label(self, p: dict):
        p["playbook"] = PB.for_pick(p, self.book.get(p["ticker"]), self.wire.recent(20, ticker=p["ticker"]))

    def on_runners(self, lst: list[dict]):
        self.runner_list = lst
        self.emit("runners", lst)
        # one quiet feed line per ticker when a catalyst scores in the model's top tier; no voice (most runners
        # are small caps without options, so they are information, not trades)
        hot = RN.info().get("hot")
        if hot is None:
            return
        for r in lst:
            if (r.get("p") or 0) >= hot and r["ticker"] not in self.runner_told:
                self.runner_told.add(r["ticker"])
                kinds = ", ".join(RN.LABEL.get(t, t) for t in r["types"][:2]) or "news"
                gap = f", {r['gap']:+.0%} so far" if r.get("gap") is not None else ""
                opt = "has options" if r.get("options") else "no options" if r.get("options") is False else "options unknown"
                self.log_event(f"News runner {r['ticker']} ({kinds}{gap}): {r['p']:.0%} of past catalysts like this ran 50%+ from the open. "
                               f"{opt}. {r['title'][:90]}", tickers=[r["ticker"]], level="watch", kind="news")

    def on_options(self, ticker: str, summary: dict):
        hits = self.setups_for(ticker)
        for pick in hits:
            self.attach_contract(pick, summary)
            if self.shown(pick):
                self.emit("pick", pick)
        if hits:
            self.apply_gate()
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
        mid = c.get("mid") or (((c.get("bid") or 0) + (c.get("ask") or 0)) / 2)
        out["mid"] = mid if mid and mid > 0 and not c.get("stale") else None
        out["limit"] = round(mid, 2) if out["mid"] else None
        checks, fails = self.gate_check(c)
        if self.replay:
            out["gate"] = {"ok": None, "checks": checks,
                           "note": "Replay: this is today's live chain, so nothing gets skipped."}
        elif c.get("stale") or not self.gate_live():
            out["gate"] = {"ok": None, "checks": checks,
                           "note": "Overnight or stale quote: recheck after the open."}
        else:
            out["gate"] = {"ok": not fails, "checks": checks, "why": "; ".join(f["why"] for f in fails)}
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

    # ------------------------------------------------------------ options liquidity gate

    def gate_live(self) -> bool:
        now = self.clock.now()
        return not self.replay and now.dayofweek < 5 and dtime(9, 35) <= now.time() < dtime(16, 0)

    @staticmethod
    def gate_check(c: dict):
        sp, oi, ask, d = c.get("spread_pct"), c.get("oi") or 0, c.get("ask") or 0, abs(c.get("delta") or 0)
        vol = c.get("volume") or 0  # Yahoo's open interest is yesterday's; on a same-day option today's volume is the real liquidity
        checks = [
            {"k": "spread", "v": sp, "ok": sp is not None and sp <= C.OPT_MAX_SPREAD_PCT,
             "ideal": sp is not None and sp <= C.OPT_IDEAL_SPREAD_PCT,
             "why": f"spread {sp:.1%} is over {C.OPT_MAX_SPREAD_PCT:.0%}" if sp is not None else "no spread"},
            {"k": "oi", "v": oi, "vol": vol, "ok": oi >= C.OPT_MIN_OI or vol >= C.OPT_MIN_OI,
             "why": f"open interest {oi:,} and volume {vol:,} are both under {C.OPT_MIN_OI:,}"},
            {"k": "ask", "v": ask, "ok": 0 < ask <= C.OPT_MAX_ASK,
             "why": f"ask ${ask:.2f} is over ${C.OPT_MAX_ASK:.2f}"},
            {"k": "delta", "v": c.get("delta"), "ok": O.DELTA_RANGE[0] <= d <= O.DELTA_RANGE[1],
             "why": "no contract in the 0.45-0.60 delta range"},
        ]
        return checks, [x for x in checks if not x["ok"]]

    def still_armed(self, p: dict, now: pd.Timestamp) -> bool:
        """Only a pick that hasn't broken out yet can be skipped. After a late start the bars already show
        the morning, and a setup that played out stays on the list however thin its contract is now."""
        b = self.bars_for(p["ticker"])
        if b is None or b.empty:
            return False  # can't tell: leave it alone
        try:
            return track(b, p, now)[0] == "armed"
        except Exception:
            return False

    def apply_gate(self):
        """Live 9:35 to the entry cutoff: drop picks that haven't triggered and whose contract fails the
        options check; promote the next setup."""
        now = self.clock.now()
        if not self.gate_live() or now.time() >= C.TRIGGER_DEADLINE:
            return
        dropped, promoted, keep = [], [], set()
        fails = lambda p: (p["status"] == "armed" and p["ticker"] not in keep
                           and ((p.get("contract") or {}).get("gate") or {}).get("ok") is False)
        for _ in range(40):
            with self.lock:
                bad = next((p for p in self.picks if fails(p)), None)
            if bad is None:
                break
            if not self.still_armed(bad, now):   # reads bars, so outside the lock
                keep.add(bad["ticker"])
                continue
            with self.lock:
                if bad not in self.picks:
                    continue
                self.picks.remove(bad)
                bad["skipped_why"] = bad["contract"]["gate"].get("why") or "failed the options check"
                bad["skipped_at"] = now.isoformat()
                self.skipped.append(bad)
                dropped.append(bad)
                if self.bench:
                    nxt = self.bench.pop(0)
                    nxt["promoted_at"] = now.isoformat()
                    s = self.book.get(nxt["ticker"])
                    if s:
                        nxt["contract"], nxt["levels"] = self.preview(nxt, s), self.levels(s)
                    self.picks.append(nxt)
                    promoted.append(nxt)
        if not dropped:
            return
        with self.lock:
            for i, p in enumerate(self.picks, 1):
                p["rank"] = i
            self.book.picks = self.book_list()
            self.wire.picks = set(self.book.picks)
        self.emit("scan", {"scan": self.scan_state, "picks": self.picks, "radar": self.radar,
                           "skipped": self.skipped})
        for i, b in enumerate(dropped):
            up = promoted[i]["ticker"] if i < len(promoted) else None
            self.log_event(f"Skipped {b['ticker']} {b['side'].lower()}: {b['skipped_why']}."
                           + (f" {up} moved up." if up else ""), [b["ticker"]] + ([up] if up else []),
                           level="watch")

    # ------------------------------------------------------------ scanning

    def make_pick(self, rank: int, r, info: dict) -> dict:
        good, warn = S.explain(r, info)
        p = {"rank": rank, "ticker": r.ticker, "dir": int(r.direction),
             "side": "CALLS" if r.direction > 0 else "PUTS",
             "certainty": float(r.certainty) if pd.notna(r.certainty) else None,
             "score": float(r.score), "entry": float(r.entry), "stop": float(r.stop),
             "target": float(r.target), "or_high": float(r.h), "or_low": float(r.l),
             "rvol": float(r.rvol), "gap_atr": float(r.gap_atr), "or_atr": float(r.or_atr),
             "spy_align": int(getattr(r, "spy_align", 0) or 0), "spy_dir": int(getattr(r, "spy_dir", 0) or 0),
             "sector": C.SECTOR_OF.get(r.ticker, "OTHER"), "reasons": good, "warnings": warn,
             "info": {"headline": info.get("headline"),
                      "earnings_recent": info.get("earnings_recent"),
                      "earnings_soon": info.get("earnings_soon"),
                      "expiry": info.get("expiry"), "dte": info.get("dte")},
             "status": "armed", "status_ts": None, "trig_ts": None, "last": None,
             "r_now": 0.0, "contract": None, "levels": None, "runner": None, "opt": None, "_held": None,
             "key": r.ticker, "strategy": None}
        p["target2"] = p["entry"] + C.RUNNER_R * (p["entry"] - p["stop"])
        return p

    def build_watch(self, res: dict | None):
        wl = ST.get().get("watchlist") or []
        out = []
        cand = res["cand"] if res else pd.DataFrame()
        top = {p["ticker"] for p in self.picks}
        for t in wl:
            if t in top:
                continue
            rows = cand[cand["ticker"] == t] if not cand.empty else cand
            if rows is not None and len(rows):
                r = rows.iloc[0]
                rank = int((cand["score"] > r.score).sum()) + 1
                p = self.make_pick(rank, r, (res.get("infos") or {}).get(t, {}))
                p["watch"] = True
                old = next((w for w in self.watch if w["ticker"] == t and "entry" in w), None)
                if old:
                    for k in ("status", "status_ts", "trig_ts", "last", "r_now", "contract", "levels",
                              "runner", "opt", "_held", "budget", "gate_ok_trig"):
                        p[k] = old.get(k)
                out.append(p)
            else:
                why = "no scan yet" if not res else "didn't pass today's filters (no setup)"
                out.append({"ticker": t, "watch": True, "status": "no_setup", "why": why,
                            "sector": C.SECTOR_OF.get(t, "OTHER")})
        self.watch = out
        return out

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
        picks = [self.make_pick(rank, r, res["infos"].get(r.ticker, {}))
                 for rank, (_, r) in enumerate(res["picks"].iterrows(), 1)]
        cand = res["cand"]
        n = len(picks)
        bench = [self.make_pick(n + i, r, res["infos"].get(r.ticker, {}))
                 for i, (_, r) in enumerate(cand.iloc[n:n + 15].iterrows(), 1)] if len(cand) > n else []
        radar = []
        for rank, (_, r) in enumerate(cand.iterrows(), 1):
            radar.append({"ticker": r.ticker, "dir": int(r.direction), "rank": rank,
                          "score": float(r.score), "sector": C.SECTOR_OF.get(r.ticker, "OTHER"),
                          "certainty": float(r.certainty) if pd.notna(r.certainty) else None,
                          "rvol": float(r.rvol)})
        with self.lock:
            self.published_at = self.clock.now()
            self.picks, self.radar, self.bench, self.skipped = picks, radar, bench, []
            self.last_res = res
            self.scan_state = {"status": "done", "message": "", "header": header,
                               "passed": len(cand), "seen": res["seen"],
                               "at": self.clock.now().isoformat(), "source": res["source"]}
        self.build_watch(res)
        with self.lock:
            self.strats = []
            self.strat_state = {"status": "running", "note": "Checking earnings, index ranges and FDA filings...",
                                "skipped": []}
        self.book.picks = self.book_list()
        self.wire.picks = set(self.book.picks)
        for p in picks + bench + self.watch:  # options already loaded? attach them now
            if "entry" not in p:
                continue
            s = self.book.get(p["ticker"])
            if s:
                self.attach_contract(p, s)
            else:
                self.label(p)
        if picks and not self.focus:
            self.focus = picks[0]["ticker"]
            self.book.focus = self.focus
        self.emit("scan", {"scan": self.scan_state, "picks": self.picks, "radar": self.radar,
                           "focus": self.focus, "skipped": self.skipped, "watch": self.watch,
                           "strats": self.strats, "strat_state": self.strat_state})
        self.top_keys = []  # set once the strategy setups are in, so the ranking sees everything
        threading.Thread(target=self.build_strats, args=(res,), daemon=True).start()
        self.apply_gate()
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

    # ------------------------------------------------------------ strategy setups (strategies.py)

    @staticmethod
    def prev_session(res: dict, day: pd.Timestamp) -> pd.Timestamp:
        try:
            idx = pd.DatetimeIndex((res.get("daily") or {})["SPY"].index)
            idx = (idx.tz_localize(None) if idx.tz is not None else idx).normalize()
            prior = idx[idx < day.normalize()]
            if len(prior):
                return prior[-1]
        except Exception:
            pass
        return day - pd.offsets.BDay(1)

    def enrich_earn(self, res: dict, day: pd.Timestamp):
        """For the earnings city: how each report's stock reacted (the gap and the first day's close, from
        the close before the report) and, for upcoming ones, the option chain's ATM IV. Daily bars only."""
        daily = res.get("daily") or {}
        for r in self.earn_cal:
            t = r["ticker"]
            r["name"] = self.wire.names.get(t, "")
            book = self.book.get(t) or {}
            if book.get("atm_iv") is not None and book.get("dte", 0) >= 1:  # a same-day expiry's IV is noise
                r["iv"] = round(float(book["atm_iv"]), 4)
            d = daily.get(t)
            if d is None or d.empty or not r.get("date"):
                continue
            try:
                rep = pd.Timestamp(r["date"]).normalize()
                d = d[d.index <= day.normalize()]
                r["px"] = round(float(d["Close"].iloc[-1]), 4)
                after = d[d.index > rep] if r.get("late") else d[d.index >= rep]
                if after.empty:
                    continue
                rd = after.index[0]
                before = d[d.index < rd]
                if before.empty:
                    continue
                c0 = float(before["Close"].iloc[-1])
                r["react_day"] = f"{rd:%Y-%m-%d}"
                r["gap"] = round(float(after["Open"].iloc[0]) / c0 - 1, 4)
                r["react"] = round(float(after["Close"].iloc[0]) / c0 - 1, 4)
                r["since"] = round(float(d["Close"].iloc[-1]) / c0 - 1, 4)
            except Exception:
                continue

    def build_strats(self, res: dict):
        """Earnings gaps from the scan's candidates, the SPY/IWM 30-minute legs, and FDA/trial day-1
        setups from this morning's SEC filings. Runs after the picks are out."""
        day = self.clock.day
        prev = self.prev_session(res, day)
        out, notes, skipped, tagged = [], [], [], []
        infos = res.get("infos") or {}
        if C.STRAT_EARNINGS:
            try:
                names = SG.earnings_names(day, prev)
                try:
                    self.earn_cal = SG.earnings_window(day, prev, set(C.SECTOR_OF))
                    self.enrich_earn(res, day)
                except Exception as e:  # the city is decoration; never let it stop the setups
                    print(f"earnings window: {e}", flush=True)
                if not self.replay:
                    names |= {e["ticker"] for e in self.wire.calendar.get("earnings", [])
                              if e.get("when") == "before open"}
                names |= {t for t, i in infos.items() if i.get("earnings_recent")}
                cand = res["cand"]
                top = {p["ticker"]: p for p in self.picks}
                rows = SG.earnings_setups(cand, names)
                for r in rows:
                    if r.ticker in top:  # already a top pick: tag it instead of listing it twice
                        top[r.ticker]["strategy"] = "earnings"
                        tagged.append(top[r.ticker])
                        continue
                    p = self.make_pick(int((cand["score"] > r.score).sum()) + 1, r, infos.get(r.ticker, {}))
                    p.update(strategy="earnings", strat=True, key=f"earnings:{r.ticker}")
                    out.append(p)
                notes.append(f"{len(rows)} earnings gap{'' if len(rows) == 1 else 's'} "
                             f"({len(names)} reported since the last close)")
            except Exception as e:
                notes.append(f"earnings check failed: {e}")
        if C.STRAT_INDEX:
            for p in SG.index_setups():
                p.update(strat=True, key=f"index30:{p['ticker']}")
                out.append(p)
        if C.STRAT_FDA:
            nf, fil = 0, []
            try:
                fil = SG.fda_filings(prev, day)
                todo = {f["ticker"]: f for f in fil}
                daily = daily_bars(list(todo), day) if todo else {}
                for attempt in range(5):  # live at 9:36 the first minutes can lag; retry those
                    bars = fetch_1m(list(todo), day) if todo else {}
                    again = {}
                    for t, f in todo.items():
                        p, why = SG.fda_setup(f, daily.get(t), bars.get(t), day, prev)
                        if p is not None:
                            p.update(strat=True, key=f"fda:{t}")
                            out.append(p)
                            self.bars[t] = bars[t]
                            nf += 1
                        elif why in ("no bars today", "first 5 minutes incomplete") and not self.replay and attempt < 4:
                            again[t] = f
                        else:
                            skipped.append({"ticker": t, "kind": f["kind"], "name": f["name"], "why": why,
                                            "url": f.get("url")})
                    todo = again
                    if not todo or self.stop.wait(30):
                        break
            except Exception as e:
                notes.append(f"FDA check failed: {e}")
            notes.append(f"{nf} FDA/trial setup{'' if nf == 1 else 's'} from {len(fil)} biotech filings")
        if self.replay:
            need = [p["ticker"] for p in out if p["ticker"] not in self.bars]
            if need:
                try:
                    self.bars.update(fetch_1m(need, day))
                except Exception:
                    pass
        self.top_keys = self.compute_top(self.picks, out)  # before the setups appear, so no alert goes out unranked
        with self.lock:
            self.strats = out  # status stays "running" until the top list is announced
        names = [f"{p['ticker']} ({SG.INFO[p['strategy']]['short'].lower()})" for p in out if p["strategy"] != "index30"]
        names += [f"{p['ticker']} (earnings, already a top pick)" for p in tagged]
        legs = [p["ticker"] for p in out if p["strategy"] == "index30"]
        msg = "Strategy setups: " + (", ".join(names) if names else "no earnings or FDA setups today")
        if legs:
            msg += f"; {' and '.join(legs)} 30-minute ranges set at 10:00"
        self.log_event(msg + ".", [p["ticker"] for p in out][:6], level="watch")
        byk = {(p.get("key") or p["ticker"]): p for p in self.tracked()}
        tops = [byk[k] for k in self.top_keys if k in byk]
        if tops:
            words = [f"{p['ticker']} 30-minute range" if p.get("strategy") == "index30"
                     else f"{p['ticker']} {p['side'].lower()}" for p in tops]
            self.log_event(f"Top {len(tops)} today: " + ", ".join(
                f"{w} ({SG.INFO.get(p.get('strategy') or 'top', SG.INFO['top'])['name'].lower()})" for w, p in zip(words, tops)) + ".",
                [p["ticker"] for p in tops], speak=f"Top {len(tops)} today: " + ", ".join(words) + ".")
        with self.lock:
            self.strat_state = {"status": "done", "note": "; ".join(notes), "skipped": skipped}
        self.book.picks = self.book_list()
        self.wire.picks = set(self.book.picks)
        for p in out:
            s = self.book.get(p["ticker"])
            if s:
                self.attach_contract(p, s)
            else:
                self.label(p)
        self.assign_budget(self.tracked())
        self.emit("strats", {"strats": self.strats, "state": self.strat_state, "budget": self.budget_state(),
                             "earn_cal": self.earn_cal})
        for p in tagged:
            self.emit("pick", p)

    # ------------------------------------------------------------ budget mode

    def refresh_top(self) -> bool:
        """The day's top MAX_TRADES setups by tested edge (strategies.top_key, research/top3.py). One per
        ticker. A member that triggered stays; one whose contract fails the check before it triggers gives
        its place to the next. Returns True when the list changed."""
        sel = self.compute_top(self.picks, self.strats)
        if sel == self.top_keys:
            return False
        self.top_keys = sel
        return True

    def compute_top(self, picks: list[dict], strats: list[dict]) -> list[str]:
        pool: dict[str, dict] = {}
        for p in list(picks) + list(strats):
            best = pool.get(p["ticker"])
            if best is None or SG.top_key(p) < SG.top_key(best):
                pool[p["ticker"]] = p
        byk = {(p.get("key") or p["ticker"]): p for p in pool.values()}
        failed = lambda p: (self.gate_live() and p["status"] == "armed"
                            and ((p.get("contract") or {}).get("gate") or {}).get("ok") is False)
        sel = [k for k in self.top_keys if k in byk and byk[k].get("trig_ts")]
        for p in sorted(pool.values(), key=SG.top_key):
            k = p.get("key") or p["ticker"]
            if len(sel) >= C.MAX_TRADES:
                break
            if k not in sel and not failed(p):
                sel.append(k)
        sel.sort(key=lambda k: SG.top_key(byk[k]))
        return sel

    def budget_eligible(self, p: dict) -> bool:
        return (p.get("key") or p["ticker"]) in self.top_keys

    def assign_budget(self, group: list[dict]) -> bool:
        """Trades count in the order they trigger: the first MAX_TRADES budget setups whose contract passed
        the check at the trigger get a slot; later ones are over budget."""
        taken = sorted((p for p in group if self.budget_eligible(p) and p.get("trig_ts")
                        and p["status"] in ("triggered", "win", "loss", "timeout")
                        and p.get("gate_ok_trig") is not False), key=lambda p: p["trig_ts"])
        slot = {id(p): i for i, p in enumerate(taken, 1)}
        changed = False
        for p in group:
            i = slot.get(id(p))
            b = {"eligible": self.budget_eligible(p), "slot": i if i and i <= C.MAX_TRADES else None,
                 "over": bool(i and i > C.MAX_TRADES)}
            if p.get("budget") != b:
                p["budget"], changed = b, True
        return changed

    def budget_state(self) -> dict:
        group = self.tracked()
        taken = sorted((p for p in group if (p.get("budget") or {}).get("slot")), key=lambda p: p["budget"]["slot"])
        byk = {(p.get("key") or p["ticker"]): p for p in group}
        top = [byk[k] for k in self.top_keys if k in byk]
        return {"on": C.BUDGET_ON, "daily": C.DAILY_BUDGET, "max": C.MAX_TRADES,
                "per_trade": C.DAILY_BUDGET / max(C.MAX_TRADES, 1), "used": len(taken),
                "taken": [{"ticker": p["ticker"], "side": p["side"], "status": p["status"],
                           "key": p.get("key") or p["ticker"]} for p in taken],
                "top": [{"key": p.get("key") or p["ticker"], "ticker": p["ticker"], "strategy": p.get("strategy"),
                         "side": p["side"], "dir": p["dir"], "status": p["status"], "rank": p.get("rank"),
                         "slot": (p.get("budget") or {}).get("slot"), "r_now": p.get("r_now"),
                         "or_end": p.get("or_end"), "ranged": p.get("or_high") is not None} for p in top]}

    def run_scan(self):
        live = not self.replay
        day = self.clock.day
        with self.lock:
            self.scan_state.update(status="running", message="Grading past setups...")
        self.emit("scan", {"scan": self.scan_state})
        try:
            res = S.scan(day, live=live, top=C.TOP_N, wait=live, reveal=False)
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
            tickers = res["cand"]["ticker"].head(C.TOP_N + 15).tolist() if not res["cand"].empty else []
            tickers = list(dict.fromkeys(tickers + (ST.get().get("watchlist") or [])))
            self.bars = fetch_1m(tickers, day)
            with self.lock:
                self.scan_state.update(status="ready", message="Scan ready; releases at 9:36.")
            self.pending_scan = res
        else:
            with self.lock:
                if self.scan_state.get("status") not in ("running",) and self.picks:
                    return  # another attempt already published today's scan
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
        scanned, worker, retries = None, None, 0
        while not self.stop.is_set():
            now = self.clock.now()
            stuck = (worker is not None and worker.is_alive() and self.scan_state["status"] == "running"
                     and now.time() >= dtime(9, 46) and retries < 3
                     and (now - self.scan_t0).total_seconds() > 600)
            if stuck:  # still "running" 10 minutes after the 9:36 scan should have finished: start it again
                retries += 1
                print(f"scan: still running at {now:%H:%M} ET, starting it again (retry {retries})", flush=True)
                self.scan_t0 = now
                worker = threading.Thread(target=self.run_scan, daemon=True)
                worker.start()
            elif now.dayofweek < 5 and scanned != now.date() and now.time() >= dtime(6, 0):
                scanned, retries = now.date(), 0
                self.scan_t0 = max(now, now.normalize() + pd.Timedelta(hours=9, minutes=36))
                worker = threading.Thread(target=self.run_scan, daemon=True)
                worker.start()
            elif now.dayofweek >= 5 and self.scan_state["status"] == "waiting":
                with self.lock:
                    self.scan_state.update(message="Weekend: no scan. Try replay mode "
                                                   "(python hud.py --replay YYYY-MM-DD).")
                self.emit("scan", {"scan": self.scan_state})
            self.stop.wait(30)

    # ------------------------------------------------------------ watching picks

    def tracked(self) -> list[dict]:
        return list(self.picks) + [w for w in self.watch if "entry" in w] + list(self.strats)

    @staticmethod
    def trigger_time(bars: pd.DataFrame | None, p: dict, now: pd.Timestamp):
        if bars is None or bars.empty:
            return None
        b = bars[(bars.index.time >= SG.or_end_time(p)) & (bars.index <= now)]
        hit = b[(b["High"] > p["entry"]) if p["dir"] > 0 else (b["Low"] < p["entry"])]
        return hit.index[0] if len(hit) else None

    def opt_track(self, p: dict, now: pd.Timestamp) -> bool:
        """Estimated value of the contract held since the trigger (Black-Scholes, IV unchanged)."""
        held = p.get("_held")
        st = p["status"]
        if not held or st not in ("triggered", "win", "loss", "timeout") or not p.get("trig_ts"):
            return False
        if (p.get("opt") or {}).get("done"):
            return False
        if abs(held.get("strike", 0) / p["entry"] - 1) > 0.08:
            return False  # replay: today's chain doesn't fit the replayed price
        try:
            t0 = pd.Timestamp(p["trig_ts"])
            end = now
            rn = p.get("runner") or {}
            if st in ("loss", "timeout") and p.get("status_ts"):
                end = pd.Timestamp(p["status_ts"])
            elif st == "win" and (not C.SCALE_OUT or rn.get("state") not in (None, "running")):
                end = pd.Timestamp(rn["ts"]) if C.SCALE_OUT and rn.get("ts") else pd.Timestamp(p["status_ts"])
            hrs = max(0.0, (end - t0).total_seconds() / 3600)
            v0 = O.option_value(held, p["entry"], 0.0)
            done = st in ("loss", "timeout")
            if st == "loss":
                v = O.option_value(held, p["stop"], hrs)
            elif st == "timeout":
                v = O.option_value(held, p["last"] or p["entry"], hrs)
            elif st == "win":
                if C.SCALE_OUT:
                    second = {"target2": p["target2"], "breakeven": p["entry"]}.get(
                        rn.get("state"), p["last"] or p["target"])
                    v = 0.5 * O.option_value(held, p["target"], hrs) + 0.5 * O.option_value(held, second, hrs)
                    done = rn.get("state") in ("target2", "breakeven", "flat")
                else:
                    v, done = O.option_value(held, p["target"], hrs), True
            else:
                v = O.option_value(held, p["last"] or p["entry"], hrs)
        except Exception:
            return False
        new = {"label": held.get("label"), "entry": round(v0, 2), "now": round(v, 2),
               "pnl": (v / v0 - 1) if v0 > 0 else None, "done": done}
        if new == p.get("opt"):
            return False
        p["opt"] = new
        return True

    def flat_warning(self, now: pd.Timestamp, group: list[dict]):
        ex = C.EXIT_DEADLINE
        mins, flat = now.hour * 60 + now.minute, ex.hour * 60 + ex.minute
        key = (f"{self.clock.day:%Y-%m-%d}", "flat5")
        if not (flat - 5 <= mins < flat) or key in self.warned:
            return
        open_ = [p["ticker"] for p in group if p["status"] == "triggered"
                 or (p["status"] == "win" and (p.get("runner") or {}).get("state") == "running")]
        if not open_:
            return
        self.warned.add(key)
        txt = f"5 minutes to flat by {_hm(ex)}: {', '.join(open_)} still open."
        self.log_event(txt, open_, speak=f"Five minutes to flat. Close {', '.join(open_)}.")
        notify.send("JARVIS: 5 minutes to flat", txt, tags="alarm_clock", priority=4)

    def watch_loop(self):
        while not self.stop.is_set():
            now = self.clock.now()
            group = self.tracked()
            tickers = [p["ticker"] for p in group]
            if tickers and not self.replay and data.market_state(now) != "pre":
                if time.time() - self.bars_fetched.get("_picks", 0) > 15:
                    try:
                        fresh = fetch_1m(tickers, self.clock.day)
                        self.bars.update(fresh)
                    except Exception:
                        pass
                    self.bars_fetched["_picks"] = time.time()
            quiet = time.time() < self.quiet_until
            changed, early, strat_changed, pending, pending_run = False, [], False, [], []
            for p in group:
                b = self.bars.get(p["ticker"])
                if b is not None and not b.empty:
                    upto = b[b.index <= now]
                    if not upto.empty:
                        last = float(upto["Close"].iloc[-1])
                        if last != p["last"]:
                            p["last"], changed = last, True
                if p.get("either"):
                    if p.get("or_high") is None:
                        if not SG.build_range(p, b, now):
                            continue
                        strat_changed = changed = True
                        s_ = self.book.get(p["ticker"])
                        if s_:
                            self.attach_contract(p, s_)
                    if SG.resolve_either(p, b, now):
                        strat_changed = changed = True
                        p["_held"] = None
                        s_ = self.book.get(p["ticker"])
                        if s_:
                            self.attach_contract(p, s_)
                    if p["dir"] == 0:
                        st0 = "armed" if now.time() < C.TRIGGER_DEADLINE else "no_trigger"
                        if st0 != p["status"]:
                            old, p["status"], p["status_ts"] = p["status"], st0, now.isoformat()
                            p["trig_ts"], p["runner"], p["opt"] = None, None, None
                            changed = True
                            if not quiet and st0 == "no_trigger":
                                pending.append((p, old, st0, 0.0, now))
                        continue
                status, ts, r = track(b, p, now)
                if status == "triggered":
                    p["r_now"] = r
                if status != p["status"]:
                    old, p["status"] = p["status"], status
                    p["status_ts"] = ts.isoformat() if ts is not None else None
                    if status in ("armed", "no_trigger"):
                        p["trig_ts"], p["runner"], p["opt"], p["_held"] = None, None, None, None
                        p.pop("gate_ok_trig", None)
                    elif status == "triggered":
                        p["trig_ts"] = p["status_ts"]
                    elif not p.get("trig_ts") or old == "armed":
                        tt = self.trigger_time(b, p, now)
                        p["trig_ts"] = tt.isoformat() if tt is not None else p["status_ts"]
                    if status in ("triggered", "win", "loss", "timeout") and "gate_ok_trig" not in p:
                        p["gate_ok_trig"] = ((p.get("contract") or {}).get("gate") or {}).get("ok")
                    if status in ("triggered", "win", "loss", "timeout") and not p.get("_held") \
                            and self.raw.get((p["ticker"], p["dir"])):
                        p["_held"] = dict(self.raw[(p["ticker"], p["dir"])])
                    if status != "win":
                        p["runner"] = None
                    if (p.get("opt") or {}).get("done") is False or status in ("win", "loss", "timeout"):
                        p["opt"] = None if not (p.get("opt") or {}).get("done") else p["opt"]
                    p["r_now"] = r
                    changed = True
                    if not quiet:
                        pending.append((p, old, status, r, ts))
                if C.SCALE_OUT and p["status"] == "win" and p.get("status_ts"):
                    st, rts, rr_ = X.runner(b, p, pd.Timestamp(p["status_ts"]), now, C.EXIT_DEADLINE)
                    cur = p.get("runner") or {}
                    if st != cur.get("state") or abs(rr_ - (cur.get("r") or 0)) > 0.04:
                        p["runner"] = {"state": st, "ts": rts.isoformat() if rts is not None else None,
                                       "r": round(rr_, 2)}
                        changed = True
                        if st != cur.get("state") and st != "running" and not quiet:
                            pending_run.append((p, st, rr_, rts))
                if self.opt_track(p, now):
                    changed = True
            if self.strat_state.get("status") == "done":
                self.refresh_top()
            if self.assign_budget(group):
                changed = True
            for args in pending:
                self.announce(*args, early)
            for args in pending_run:
                self.announce_runner(*args, early)
            if early:
                self.log_event("Already moving before the 9:36 scan: " + "; ".join(early) + ".",
                               [e.split()[0] for e in early],
                               speak=f"Heads up: {len(early)} picks moved before the scan.")
            if not quiet:
                self.flat_warning(now, group)
            if changed:
                self.emit("picks", [{k: p.get(k) for k in ("ticker", "key", "status", "status_ts", "trig_ts", "last",
                                                           "r_now", "runner", "opt", "budget")} for p in group])
            if strat_changed:
                self.emit("strats", {"strats": self.strats, "state": self.strat_state})
            bs = dumps(self.budget_state())
            if bs != self._budget_sent:
                self._budget_sent = bs
                self.emit("budget", self.budget_state())
            self.stop.wait(1.0 if self.replay else 3.0)

    def _since(self, p):
        since = self.published_at
        if p.get("promoted_at"):
            pa = pd.Timestamp(p["promoted_at"])
            since = max(since, pa) if since is not None else pa
        return since

    def announce(self, p, old, status, r, ts, early=None):
        t, side = p["ticker"], p["side"].lower()
        verb = "above" if p["dir"] > 0 else "below"
        strat = SG.INFO.get(p.get("strategy") or "", {}).get("name")
        pre = "Watchlist: " if p.get("watch") else f"{strat}: " if strat else ""
        lvl = "watch" if p.get("watch") else "alert"
        bud = p.get("budget") or {}
        if C.BUDGET_ON and status != "no_trigger" and not bud.get("slot"):
            # Not one of today's budget trades: log it quietly, no voice or phone push.
            why = (f"over today's {C.MAX_TRADES}-trade budget" if bud.get("over")
                   else "contract failed the check" if p.get("gate_ok_trig") is False and bud.get("eligible")
                   else f"not in today's top {C.MAX_TRADES}")
            word = {"triggered": f"broke {verb} ${p['entry']:.2f}", "win": "hit target",
                    "loss": "stopped out", "timeout": "flat at the close of the window"}.get(status, status)
            since = self._since(p)
            if early is not None and ts is not None and since is not None and ts < since:
                return
            self.log_event(f"{pre}{t} {side} {word} ({why}: skip).", [t], level="info", ts=ts)
            return
        if C.BUDGET_ON and status == "triggered" and bud.get("slot"):
            pre = f"Trade {bud['slot']} of {C.MAX_TRADES}. {pre}"
        since = self._since(p)
        if early is not None and ts is not None and since is not None and ts < since:
            # Happened before the scan was out (the 9:35 bar): one summary line, not ten.
            label = {"triggered": "triggered", "win": "triggered and hit target",
                     "loss": "triggered and stopped out"}.get(status, status.replace("_", " "))
            early.append(f"{t} {label} at {ts:%H:%M}")
            return
        c = p.get("contract") or {}
        con = (f" {c['label']}, limit ~${c['limit']:.2f} (don't chase above mid)" if c.get("label") and c.get("limit")
               else f" {c['label']}" if c.get("label") else "")
        if status == "triggered":
            slot = f"Trade {bud['slot']}. " if C.BUDGET_ON and bud.get("slot") else ""
            self.log_event(f"{pre}{t} broke {verb} ${p['entry']:.2f}: trigger hit ({side}).", [t],
                           speak=f"{slot}{t} triggered {verb} {p['entry']:.2f}.", ts=ts, level=lvl)
            notify.send(f"{pre}{t} {side} triggered",
                        f"Broke {verb} ${p['entry']:.2f}. Stop ${p['stop']:.2f}, target ${p['target']:.2f}.{con}",
                        tags="rocket", priority=4)
        elif status == "win":
            lead = f"{t} broke {verb} ${p['entry']:.2f} and " if old == "armed" else f"{t} "
            so = (f" Sell half; stop to breakeven ${p['entry']:.2f}; runner to ${p['target2']:.2f} (2R)."
                  if C.SCALE_OUT else "")
            self.log_event(f"{pre}{lead}hit target ${p['target']:.2f} (+1R).{so}", [t],
                           speak=f"{t} hit target." + (" Sell half." if C.SCALE_OUT else ""), ts=ts, level=lvl)
            notify.send(f"{pre}{t} hit target", f"Target ${p['target']:.2f} (+1R).{so}", tags="dart", priority=4)
        elif status == "loss":
            lead = f"{t} broke {verb} ${p['entry']:.2f} but " if old == "armed" else f"{t} "
            self.log_event(f"{pre}{lead}stopped out at ${p['stop']:.2f} (-1R).", [t],
                           speak=f"{t} stopped out.", ts=ts, level=lvl)
            notify.send(f"{pre}{t} stopped out", f"Stop ${p['stop']:.2f} hit (-1R).", tags="x", priority=3)
        elif status == "timeout":
            why = (f"{C.EXIT_AFTER_MIN} min after entry" if C.EXIT_AFTER_MIN and ts is not None
                   and ts.time() < C.EXIT_DEADLINE else f"{_hm(C.EXIT_DEADLINE)} PM")
            self.log_event(f"{pre}{t} still open at {why}: be flat. {r:+.2f}R.", [t], level="alert",
                           speak=f"{t}: be flat now.", ts=ts)
            notify.send(f"{pre}{t}: be flat", f"Still open at {why}: close it ({r:+.2f}R).",
                        tags="alarm_clock", priority=4)
        elif status == "no_trigger":
            self.log_event(f"{pre}{t} never broke out before {rules()['trigger_words']}; setup expired.", [t],
                           level="info", ts=ts)

    def announce_runner(self, p, st, r, ts, early=None):
        t = p["ticker"]
        since = self._since(p)
        if early is not None and ts is not None and since is not None and ts < since:
            return
        if st == "target2":
            msg = f"{t} runner hit 2R ${p['target2']:.2f}: close the rest."
        elif st == "breakeven":
            msg = f"{t} runner came back to breakeven ${p['entry']:.2f}: rest out at 0R (trade +0.5R)."
        else:
            msg = f"{t} runner flat at {_hm(C.EXIT_DEADLINE)}: {r:+.2f}R on the second half."
        self.log_event(msg, [t], speak=msg.split(":")[0] + ".", ts=ts, level="watch")
        notify.send(f"{t} runner", msg, tags="checkered_flag", priority=3)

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
            now = self.clock.now()
            try:
                reg = X.regime(self.regime_ref, self.strip, self.strip_prev, self.strip_bars.get("SPY"),
                               self.book.get("SPY"), now, PB.for_day(self.wire.calendar, now.isoformat()))
                blob = dumps(reg)
                if blob != getattr(self, "_reg_sent", None):
                    self._reg_sent, self.regime = blob, reg
                    self.emit("regime", reg)
            except Exception as e:
                print(f"regime: {e}", flush=True)
            if self.replay:
                health = {"mode": "replay"}
            else:
                t_now = time.time()
                age = lambda k: round(t_now - self.bars_fetched[k]) if self.bars_fetched.get(k) else None
                ch = [t_now - self.book.fetched[p["ticker"]] for p in self.picks if self.book.fetched.get(p["ticker"])]
                bad = [k for k, v in self.wire.status.items() if v != "ok"]
                health = {"mode": "live", "market": data.market_state(now), "bars": age("_picks"),
                          "strip": age("_strip"), "chain": round(max(ch)) if ch else None,
                          "news_ok": len(self.wire.status) - len(bad), "news_n": len(self.wire.status),
                          "news_bad": bad[:4]}
            if health != self.health:
                self.health = health
                self.emit("health", health)
            # wait until every pick has a final result (a server started late needs a minute to catch up)
            settled = all(p.get("status") not in ("armed", "forming", "triggered") for p in self.picks)
            if (self.picks and now.time() >= dtime(16, 0) and self.recap_day != self.clock.day
                    and (settled or now.time() >= dtime(16, 15)) and (self.replay or now.dayofweek < 5)):
                self.recap_day = self.clock.day
                threading.Thread(target=self.make_recap, daemon=True).start()
            self.stop.wait(5.0)

    # ------------------------------------------------------------ 4:00 recap

    def make_recap(self):
        lessons = None
        try:
            rows = [{"ticker": p["ticker"], "direction": p["dir"],
                     "result": {"armed": "no_trigger", "triggered": "timeout"}.get(p["status"], p["status"]),
                     "r": -1.0 if p["status"] == "loss" else 1.0 if p["status"] == "win" else p.get("r_now") or 0.0,
                     "rvol": p["rvol"], "or_atr": p["or_atr"], "gap_atr": p["gap_atr"],
                     "spy_align": p.get("spy_align", 0), "spy_dir": p.get("spy_dir", 0), "rk": p["rank"],
                     "score": p["score"]} for p in self.picks]
            df = pd.DataFrame(rows, index=pd.DatetimeIndex([self.clock.day] * len(rows)))
            lessons = HD.lessons(df, (self.history or {}).get("long") or {})
        except Exception as e:
            print(f"recap lessons: {e}", flush=True)
        rc = X.recap(self.clock.day, self.picks, "replay" if self.replay else "live", self.regime, lessons)
        self.recap = rc
        self.emit("recap", rc)
        msg = (f"Day recap: {rc['hit']} hit target, {rc['stop']} stopped, {rc['flat']} flat, "
               f"{rc['none']} never triggered ({rc['total_r']:+.2f}R).")
        self.log_event(msg, [x["ticker"] for x in rc["picks"] if x["status"] == "win"][:4], level="info",
                       speak=f"Day recap. {rc['hit']} targets, {rc['stop']} stops.")
        notify.send("JARVIS day recap", msg, tags="memo", priority=2)
        if self.replay:
            return
        X.save_day(rc)
        text = X.jarvis_recap(rc, jarvis.CLAUDE, jarvis.MODEL)
        if text:
            rc["jarvis"] = text
            X.save_day(rc)
            self.emit("recap", rc)

    # ------------------------------------------------------------ pre-market

    def premarket_loop(self):
        built_replay = False
        while not self.stop.is_set():
            now = self.clock.now()
            if self.replay:
                due = not built_replay
            else:
                pre = now.dayofweek < 5 and dtime(4, 0) <= now.time() < dtime(9, 31)
                due = (pre and time.time() - self._pm_at > 300) or self.premarket is None
            if due:
                self._pm_at = time.time()
                built_replay = True
                try:
                    day = self.clock.day
                    bars = fetch_1m(list(C.UNIVERSE), day, prepost=True)
                    prev = prev_closes(list(C.UNIVERSE), day)
                    if self.replay:
                        cut = day.tz_localize(NY) + pd.Timedelta(hours=9, minutes=31)
                        bars = {t: b[b.index < cut] for t, b in bars.items()}
                    pm = X.premarket(list(C.UNIVERSE), bars, prev, self.wire.recent(400), self.wire.calendar,
                                     now, self.wire.names)
                    if self.replay:
                        pm["note"] = ("Replay: gaps and pre-market volume are from the replay day; headlines, "
                                      "earnings and the calendar are today's live feeds.")
                    self.premarket = pm
                    self.emit("premarket", pm)
                except Exception as e:
                    print(f"premarket: {e}", flush=True)
            self.stop.wait(15.0)

    # ------------------------------------------------------------ replay seek + settings

    def seek(self, hhmm: str) -> bool:
        if not re.match(r"^\d{1,2}:\d{2}$", hhmm or "") or not self.clock.seek(hhmm):
            return False
        self.quiet_until = time.time() + 3.0
        now = self.clock.now().isoformat()
        self.events = deque([e for e in self.events if e["ts"] <= now], maxlen=200)
        if self.clock.now().time() < dtime(16, 0):
            self.recap_day, self.recap = None, None
        self.warned.clear()
        self.emit("state", self.snapshot())
        return True

    def ensure_bars(self, tickers: list[str]):
        need = [t for t in tickers if t not in self.bars]
        if need:
            try:
                self.bars.update(fetch_1m(need, self.clock.day))
            except Exception:
                pass

    # ------------------------------------------------------------ focus + detail

    def set_focus(self, ticker: str | None):
        self.focus = ticker
        self.book.focus = ticker
        if ticker:
            s = self.book.get(ticker)
            if s is None or time.time() - self.book.fetched.get(ticker, 0) > 60:
                threading.Thread(target=self.book.refresh, args=(ticker,), daemon=True).start()

    # ------------------------------------------------------------- voice commands
    def voice_tickers(self) -> list[str]:
        """Every stock the dashboard can show: universe, picks, strategy setups, catalysts, FDA dates."""
        out = [p["ticker"] for p in self.picks] + [p["ticker"] for p in getattr(self, "strats", [])]
        out += [r.get("ticker") for r in self.runner_list if r.get("ticker")] + [e["ticker"] for e in self.fda_cal]
        return [t for t in out if t]

    def voice_summary(self, t: str) -> str:
        """One or two spoken sentences on a stock: price, today's move, and the one thing worth knowing."""
        name = voicecmd._short(self.wire.names.get(t, ""), t)
        last, prev = None, None
        try:
            b = self.bars_for(t)
            if b is not None and not b.empty:
                sess = b[(b.index.time >= dtime(9, 30)) & (b.index.time < dtime(16, 0))]
                last = float((sess if not sess.empty else b)["Close"].iloc[-1])
        except Exception:
            pass
        if last is None:
            s = self.book.get(t)
            if s and s.get("spot"):
                last = float(s["spot"])
        key = f"{t}|{self.clock.day:%Y-%m-%d}"
        if key not in self.prev_cache:  # the last two daily closes before today
            try:
                with YF_LOCK:
                    d = yf.download(t, period="10d", interval="1d", auto_adjust=False, progress=False)
                d = data._to_dates(d.droplevel(1, axis=1) if isinstance(d.columns, pd.MultiIndex) else d)
                d = d[d.index < self.clock.day]["Close"].dropna()
                self.prev_cache[key] = (float(d.iloc[-1]), float(d.iloc[-2])) if len(d) >= 2 else None
            except Exception:
                self.prev_cache[key] = None
        closes = self.prev_cache[key]
        first = f"Here's {name}."
        if last is not None and closes and dtime(9, 30) <= self.clock.now().time() and self.clock.now().dayofweek < 5:
            first = f"Here's {name}, at {voicecmd._money(last)}, {voicecmd._pct(last / closes[0] - 1)}."
        elif closes:  # before the open: yesterday's close and move
            move = voicecmd._pct(closes[0] / closes[1] - 1).replace(" today", "")
            first = f"Here's {name}. It closed last session at {voicecmd._money(closes[0])}, {move}."
        elif last is not None:
            first = f"Here's {name}, at {voicecmd._money(last)}."
        extra = ""
        p = next((x for x in self.picks if x["ticker"] == t), None) or next((x for x in getattr(self, "strats", []) if x["ticker"] == t), None)
        status = {"triggered": "it's broken out and the trade is live", "win": "it already hit its target today",
                  "loss": "it stopped out earlier", "armed": "it's armed and waiting for the breakout",
                  "waiting": "it's on today's list, waiting for the breakout"}
        if p and p.get("status") in status:
            side = "calls" if (p.get("dir") or 0) > 0 else "puts"
            extra = f"It's one of today's setups for {side}, and {status[p['status']]}."
        else:
            hl = self.wire.recent(3, ticker=t)
            if hl:
                h = re.sub(r"\$[A-Z]{1,5}\b", "", hl[0]["headline"])
                h = re.sub(r"\s+", " ", h).strip()
                h = re.split(r"(?<=[a-z0-9)])[.;] ", h)[0].rstrip(". ")
                extra = f"Latest headline: {h[:130]}."
            else:
                s = self.book.get(t)
                if s and s.get("expected_move_pct"):
                    extra = f"Options are pricing about a {s['expected_move_pct'] * 100:.1f} percent move."
        return f"{first} {extra}".strip()

    def voice_command(self, text: str, focus: str | None) -> dict:
        r = voicecmd.parse(text, focus, self)
        if r.get("action", {}) and r["action"].get("type") == "hush":
            self.voice.stop()
        if r.get("question"):
            qid = "v" + uuid.uuid4().hex[:9]
            r["ask"] = qid
            self.jarvis.ask(qid, r["question"], voice=True)
        elif r.get("say"):
            self.voice.say(r["say"], force=True)
        return r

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
        pick = self.find_pick(ticker)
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
            lines.append("No intraday bars yet today.")
            self.voice_summary(t)  # fills the last-two-closes cache
            closes = self.prev_cache.get(f"{t}|{self.clock.day:%Y-%m-%d}")
            if closes:
                lines.append(f"Last session closed at {closes[0]:.2f}, {closes[0] / closes[1] - 1:+.2%} vs the session before ({closes[1]:.2f}).")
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
        if self.strats or self.strat_state.get("note"):
            L.append("STRATEGY SETUPS (tested in research/VARIANTS.md; same 1:1 plan, stop at the range midpoint): "
                     + (self.strat_state.get("note") or ""))
            for p in self.strats:
                nm = SG.INFO[p["strategy"]]["name"]
                st = p["status"] + (f" since {p['status_ts'][11:16]}" if p.get("status_ts") else "")
                if p.get("or_high") is None:
                    lv = f"range forms until {p.get('or_end')}"
                elif p["dir"] == 0:
                    lv = f"waiting for the first break: above {p['or_high']:.2f} calls, below {p['or_low']:.2f} puts"
                else:
                    lv = f"{p['side']} trigger {p['entry']:.2f} stop {p['stop']:.2f} target {p['target']:.2f}"
                L.append(f"  [{nm}] {p['ticker']}: {st}; {lv}. {'; '.join(p.get('reasons') or [])}")
            for k in self.strat_state.get("skipped") or []:
                L.append(f"  FDA filing not traded: {k['ticker']} ({k['kind']}): {k['why']}")
            L.append("  Tested: " + " | ".join(
                f"{v['name']}: " + ", ".join(f"{a} {h:.0%} hit {r:+.2f}R (n={n})" for a, h, r, n in v["tested"])
                for v in SG.INFO.values()))
        b = self.budget_state()
        if b["top"]:
            L.append(f"TOP {len(b['top'])} TODAY (ranked by tested edge: earnings gap, IWM 30-min, SPY 30-min, FDA day 1, then "
                     "scanner score): " + ", ".join(f"{x['ticker']} {x['side'].lower()} [{x['strategy'] or 'scanner'}] ({x['status']})"
                                                      for x in b["top"]) + ".")
            odds = SG.top_odds()
            n = len(b["top"])
            for period, rows in odds.items():
                r_ = next((x for x in rows if x["n"] == n), None)
                if r_:
                    L.append(f"  Backtest of a daily top {n}, {period}: at least 1 hit target on {r_['p_ge1']:.0%} of days, "
                             f"2+ on {r_['p_ge2']:.0%}, day ended green on {r_['p_net_pos']:.0%}, average {r_['net_r_day']:+.2f}R a day.")
        if b["on"]:
            L.append(f"BUDGET MODE: ${b['daily']:.0f} a day, {b['max']} trades (${b['per_trade']:.0f} each); the budget trades "
                     f"are the top {b['max']} above. Used {b['used']}: "
                     + (", ".join(f"{x['ticker']} {x['side'].lower()} ({x['status']})" for x in b["taken"]) or "none") + ".")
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
        if self.runner_list:
            ri = RN.info()
            L.append("NEWS RUNNERS (small-cap catalysts since 4 PM ET yesterday, from SEC 8-K/6-K filings and press wires. "
                     "p = share of past catalysts with the same type, price, liquidity and gap that traded 50%+ above the open "
                     f"that day; out of sample the model's top pick each day did that {ri.get('top1_hit', 0) or 0:.0%} of the time. "
                     "Most are small caps; many have no listed options):")
            for r in self.runner_list[:14]:
                L.append(f"  {r['at'][11:16]} {r['ticker']} p={(r.get('p') or 0):.0%} types={','.join(r['types']) or 'none'} "
                         f"prior close ${r['c0']:.2f} gap {('%+.0f%%' % (100 * r['gap'])) if r.get('gap') is not None else 'n/a'} "
                         f"options={r.get('options')} [{r['src']}] {r['title'][:140]}")
        if self.fda_cal:
            L.append("FDA CALENDAR (upcoming PDUFA dates and trial readouts from SEC filings. p = measured approval rate "
                     "(PDUFA) or positive-readout rate (topline) for that kind of event and company size, 2024-2026; "
                     "up_med = median one-day move on a good outcome, p_double = share of good outcomes that doubled):")
            for e in self.fda_cal[:18]:
                cap = f"${e['cap'] / 1e6:,.0f}M" if e.get("cap") else "cap n/a"
                L.append(f"  {e['when']} ({e['prec']}) {e['ticker']} {e['kind']} p={e['p']:.0%} {cap} up_med={e.get('up_med')} "
                         f"p_double={e.get('p_double')} down_med={e.get('down_med')} options={e.get('options')} flags={e.get('flags')}")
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
        if SG.earnings_age_days() > 3:  # the nightly job keeps this fresh; catch up if it missed
            threading.Thread(target=SG.refresh_earnings, kwargs={"log": lambda m: print(m, flush=True)},
                             daemon=True).start()
        if self.runners:
            threading.Thread(target=lambda: self.runners.run_forever(self.stop), daemon=True).start()
        for target in (lambda: self.wire.run_forever(self.stop),
                       lambda: self.book.run_forever(self.stop),
                       self.scan_loop, self.watch_loop, self.strip_loop, self.status_loop,
                       self.premarket_loop):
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
            if path == "/api/hft":
                return self._json(hft_info())
            if path == "/api/voice/state":
                return self._json({"speaking": engine.voice.busy(), "thinking": engine.jarvis.busy.locked()})
            if path == "/api/detail":
                t = (parse_qs(url.query).get("t") or [""])[0].upper()[:10]
                return self._json(engine.detail(t)) if t else self._json({}, 400)
            if path == "/api/history":
                body = engine.history_json
                return self._send(200, body, "application/json") if body else self._json({"ready": False})
            if path == "/api/stream":
                return self.stream()
            if path == "/api/settings":
                return self._json(ST.get())
            if path == "/api/days":
                return self._json({"days": X.load_days(), "journal": X.journal()})
            if path == "/api/journal":
                return self._json(X.journal())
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
            if path == "/api/voice/cmd":
                text = str(body.get("text") or "").strip()[:400]
                focus = (str(body.get("focus") or "").upper()[:10]) or None
                return self._json(engine.voice_command(text, focus))
            if path == "/api/voice/hush":
                engine.voice.stop()
                engine.jarvis.cancel_voice()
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
            if path == "/api/settings":
                old = ST.get()
                new = ST.update(body)
                if new["watchlist"] != old["watchlist"]:
                    engine.build_watch(engine.last_res)
                    threading.Thread(target=engine.ensure_bars,
                                     args=([w["ticker"] for w in engine.watch],), daemon=True).start()
                    engine.book.picks = list(dict.fromkeys(engine.book.picks + [w["ticker"] for w in engine.watch]))
                    engine.emit("watch", engine.watch)
                engine.emit("settings", new)
                return self._json(new)
            if path == "/api/rescan":
                threading.Thread(target=engine.run_scan, daemon=True).start()
                return self._json({"ok": True})
            if path == "/api/seek":
                return self._json({"ok": engine.seek(str(body.get("t") or ""))})
            if path == "/api/notify-test":
                s = ST.get()
                if not s.get("ntfy_on"):
                    return self._json({"ok": False, "error": "Phone alerts are off. Switch them on first."})
                notify.send("JARVIS test alert", "Phone alerts are working.", tags="white_check_mark")
                return self._json({"ok": True})
            if path == "/api/journal":
                try:
                    row = X.journal_add(body)
                except (ValueError, TypeError) as e:
                    return self._json({"error": str(e)}, 400)
                return self._json(row)
            if path == "/api/journal/delete":
                return self._json({"ok": X.journal_delete(str(body.get("id") or ""))})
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

    ST.load()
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
