"""Settings the dashboard can change (saved in settings.json), applied on top of config.py."""
from __future__ import annotations

import json
import re
import secrets
import threading
from pathlib import Path

import config as C

PATH = Path(__file__).parent / "settings.json"
_lock = threading.Lock()
_cur: dict = {}

DEFAULTS = {
    "top_n": C.TOP_N, "target_mult": C.TARGET_OR_MULTIPLE,
    "opt_max_spread": C.OPT_MAX_SPREAD_PCT, "opt_min_oi": C.OPT_MIN_OI, "opt_max_ask": C.OPT_MAX_ASK,
    "scale_out": C.SCALE_OUT, "chimes": True,
    "ntfy_on": False, "ntfy_topic": "",
    "watchlist": [],
    "budget_on": C.BUDGET_ON, "daily_budget": C.DAILY_BUDGET, "max_trades": C.MAX_TRADES,
    "strat_earnings": C.STRAT_EARNINGS, "strat_index": C.STRAT_INDEX, "strat_fda": C.STRAT_FDA,
}
BOOL = ("scale_out", "chimes", "ntfy_on", "budget_on", "strat_earnings", "strat_index", "strat_fda")
NUM = {"top_n": (3, 25, int), "target_mult": (0.25, 2.0, float), "opt_max_spread": (0.02, 0.5, float),
       "opt_min_oi": (0, 20000, int), "opt_max_ask": (0.25, 20.0, float),
       "daily_budget": (50.0, 100000.0, float), "max_trades": (1, 10, int)}
TICKER = re.compile(r"^[A-Z][A-Z.]{0,5}$")


def _apply(s: dict) -> None:
    C.TOP_N = s["top_n"]
    C.TARGET_OR_MULTIPLE = s["target_mult"]
    C.OPT_MAX_SPREAD_PCT = s["opt_max_spread"]
    C.OPT_MIN_OI = s["opt_min_oi"]
    C.OPT_MAX_ASK = s["opt_max_ask"]
    C.SCALE_OUT = s["scale_out"]
    C.BUDGET_ON, C.DAILY_BUDGET, C.MAX_TRADES = s["budget_on"], s["daily_budget"], s["max_trades"]
    C.STRAT_EARNINGS, C.STRAT_INDEX, C.STRAT_FDA = s["strat_earnings"], s["strat_index"], s["strat_fda"]


def _save(s: dict) -> None:
    PATH.write_text(json.dumps(s, indent=1))


def load() -> dict:
    global _cur
    with _lock:
        s = dict(DEFAULTS)
        try:
            s.update({k: v for k, v in json.loads(PATH.read_text()).items() if k in DEFAULTS})
        except (OSError, ValueError):
            pass
        if not s["ntfy_topic"]:
            # unguessable, so only someone with the topic name can read the alerts
            s["ntfy_topic"] = "jarvis-orb-" + secrets.token_hex(8)
        _cur = s
        _save(s)
        _apply(s)
        return dict(s)


def get() -> dict:
    with _lock:
        return dict(_cur)


def update(patch: dict) -> dict:
    global _cur
    with _lock:
        s = dict(_cur)
        for k, v in (patch or {}).items():
            if k in NUM:
                lo, hi, typ = NUM[k]
                try:
                    s[k] = typ(min(hi, max(lo, typ(v))))
                except (TypeError, ValueError):
                    pass
            elif k in BOOL:
                s[k] = bool(v)
            elif k == "ntfy_topic":
                t = re.sub(r"[^A-Za-z0-9_-]", "", str(v))[:64]
                if len(t) >= 8:
                    s[k] = t
            elif k == "watchlist":
                items = v if isinstance(v, list) else re.split(r"[\s,]+", str(v))
                s[k] = list(dict.fromkeys(x.strip().lstrip("$").upper() for x in items
                                          if TICKER.match(x.strip().lstrip("$").upper())))[:30]
        _cur = s
        _save(s)
        _apply(s)
        return dict(s)
