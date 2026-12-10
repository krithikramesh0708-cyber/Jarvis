"""Every past day the scanner could have run: what its top setups did, and what that day showed.

Takes the graded history the scan already builds (one row per setup that passed the filters, with
its result), keeps each day's top N by score exactly as the scanner would have ranked them, and
returns a compact summary per day plus patterns that hold across all days.

The lessons are rule-based notes on how that day's winners differed from its losers. One day is a
small sample; the patterns block carries the counts that make a pattern worth trusting.
"""
from __future__ import annotations

import numpy as np
import pandas as pd

import config as C
from outcomes import TRIGGERED

_T, _F = C.TRIGGER_DEADLINE, C.EXIT_DEADLINE
CUTOFF_WORDS = "noon" if (_T.hour, _T.minute) == (12, 0) else f"{_T.hour % 12 or 12}:{_T.minute:02d}"
EXIT_WORDS = (f"{C.EXIT_AFTER_MIN} min after entry" if C.EXIT_AFTER_MIN
              else f"{_F.hour % 12 or 12}:{_F.minute:02d}")

CODE = {"win": "w", "loss": "l", "timeout": "t", "no_trigger": "n", "skip": "n"}
WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri"]


def _pct(k: int, n: int) -> str:
    return f"{k}/{n}"


def _group(rows: pd.DataFrame, label: str) -> dict:
    trig = rows[rows["result"].isin(TRIGGERED)]
    n = len(trig)
    return {"label": label, "n": n, "setups": len(rows),
            "trig": n / len(rows) if len(rows) else None,
            "win": float((trig["result"] == "win").mean()) if n else None,
            "avg_r": float(trig["r"].mean()) if n else None}


def _buckets(top: pd.DataFrame, col: str, edges: list[float], labels: list[str], absval=False) -> list[dict]:
    v = top[col].abs() if absval else top[col]
    cut = pd.cut(v, [-np.inf, *edges, np.inf], labels=labels)
    return [_group(top[cut == lab], lab) for lab in labels]


def patterns(top: pd.DataFrame) -> list[dict]:
    """How the top setups did, split a few ways, over every past day."""
    wd = top.index.dayofweek
    return [
        {"key": "spy", "title": "With or against SPY",
         "note": "Did the breakout go the same way SPY opened?",
         "rows": [_group(top[top["spy_align"] > 0], "With SPY"),
                  _group(top[top["spy_align"] < 0], "Against SPY"),
                  _group(top[top["spy_align"] == 0], "SPY flat")]},
        {"key": "rvol", "title": "Opening volume",
         "note": "First 5 minutes vs that stock's normal",
         "rows": _buckets(top, "rvol", [1.5, 2.5, 4], ["Under 1.5×", "1.5–2.5×", "2.5–4×", "Over 4×"])},
        {"key": "or", "title": "Opening range size",
         "note": "First 5 minutes as a share of a normal day's move",
         "rows": _buckets(top, "or_atr", [0.25, 0.5, 0.75], ["Under 25%", "25–50%", "50–75%", "Over 75%"])},
        {"key": "gap", "title": "Gap at the open",
         "note": "Overnight gap, in normal days' moves",
         "rows": _buckets(top, "gap_atr", [0.25, 0.75], ["Under 0.25", "0.25–0.75", "Over 0.75"], absval=True)},
        {"key": "side", "title": "Calls or puts",
         "note": "Direction of the breakout",
         "rows": [_group(top[top["direction"] > 0], "Calls"), _group(top[top["direction"] < 0], "Puts")]},
        {"key": "day", "title": "Day of the week", "note": "",
         "rows": [_group(top[wd == i], name) for i, name in enumerate(WEEKDAYS)]},
    ]


def _avg(s: pd.Series) -> float:
    return float(s.mean()) if len(s) else float("nan")


def lessons(day: pd.DataFrame, long: dict) -> tuple[str, list[str]]:
    """A short tag and up to three plain-language notes for one day's top setups."""
    trig = day[day["result"].isin(TRIGGERED)]
    wins, stops = trig[trig["result"] == "win"], trig[trig["result"] == "loss"]
    outs = trig[trig["result"] == "timeout"]
    notes: list[tuple[float, str]] = []
    tag = ""

    if trig.empty:
        return "No breakouts", ["Nothing in the top setups broke out before " + CUTOFF_WORDS + ". Opens like this "
                                "usually mean a range-bound day, and the right trade was none."]

    # trades that went with SPY vs against it
    w_al, a_al = trig[trig["spy_align"] > 0], trig[trig["spy_align"] < 0]
    if len(w_al) and len(a_al):
        hw, ha = (w_al["result"] == "win").sum(), (a_al["result"] == "win").sum()
        rw, ra = hw / len(w_al), ha / len(a_al)
        if abs(rw - ra) >= 0.34:
            better = "with" if rw > ra else "against"
            lr = long.get("with"), long.get("against")
            tail = ("" if None in lr else
                    f" Over every past day it's {lr[0]:.0%} with vs {lr[1]:.0%} against, so it holds up."
                    if lr[0] - lr[1] >= 0.05 and better == "with" else
                    f" Over every past day the gap is small ({lr[0]:.0%} with vs {lr[1]:.0%} against), "
                    f"so treat this as one day's noise.")
            notes.append((abs(rw - ra) + 0.3,
                          f"Trades {better} SPY's direction did better: {_pct(hw, len(w_al))} hit with it, "
                          f"{_pct(ha, len(a_al))} against it.{tail}"))
            if better == "with" and ha == 0 and len(a_al) >= 2:
                tag = "Fighting SPY failed"
    elif len(a_al) >= 2 and (a_al["result"] == "win").sum() == 0:
        notes.append((0.8, f"Every breakout that fought SPY's direction ({len(a_al)}) missed the target."))
        tag = tag or "Fighting SPY failed"

    # calls vs puts
    calls, puts = trig[trig["direction"] > 0], trig[trig["direction"] < 0]
    if len(calls) >= 2 and len(puts) >= 2:
        hc, hp = (calls["result"] == "win").sum(), (puts["result"] == "win").sum()
        if abs(hc / len(calls) - hp / len(puts)) >= 0.5:
            side = "Puts" if hp / len(puts) > hc / len(calls) else "Calls"
            notes.append((0.7, f"{side} had the day: calls went {_pct(hc, len(calls))}, puts {_pct(hp, len(puts))}."))

    # opening volume: winners vs stops
    enough = (len(wins) >= 2 and len(stops) >= 1) or (len(wins) >= 1 and len(stops) >= 2)
    if enough:
        ow, os_ = _avg(wins["or_atr"]), _avg(stops["or_atr"])
        lo, hi = long.get("or_lo"), long.get("or_hi")
        tail = f" That's the long-run pattern too: ranges under 25% hit {lo:.0%}, over 75% only {hi:.0%}." if lo and hi else ""
        if os_ > ow * 1.3:
            notes.append((0.75 + min(os_ / max(ow, 0.05) - 1, 1) * 0.2,
                          f"Tighter opening ranges worked: winners' first 5 minutes covered {ow:.0%} of a normal "
                          f"day's move, the stops' {os_:.0%}.{tail}"))
            tag = tag or "Tight ranges won"
        elif ow > os_ * 1.3:
            notes.append((0.4, f"Wide opening ranges worked today ({ow:.0%} of a normal day for winners vs {os_:.0%} "
                               f"for stops), against the long-run pattern."))
        gw, gs = _avg(wins["gap_atr"].abs()), _avg(stops["gap_atr"].abs())
        if gs > gw * 1.6 and gs > 0.5:
            notes.append((0.5, f"Big gaps faded: the stops had gapped {gs:.1f} normal days' moves overnight, "
                               f"winners {gw:.1f}. A large gap often uses up the move before the breakout."))
    if enough:
        vw, vs = _avg(wins["rvol"]), _avg(stops["rvol"])
        if vw > vs * 1.3:
            notes.append((0.6 + min(vw / vs - 1, 1) * 0.3,
                          f"Volume mattered: winners opened on {vw:.1f}× their normal volume, the stops on {vs:.1f}×."))
            tag = tag or "Volume mattered"
        elif vs > vw * 1.3:
            notes.append((0.45, f"Heavy opening volume didn't help: the stops averaged {vs:.1f}× normal volume, "
                                f"winners {vw:.1f}×."))

    # wide opening ranges
    wide = trig[trig["or_atr"] > 0.6]
    if len(wide) >= 2:
        hw = (wide["result"] == "win").sum()
        if hw == 0:
            notes.append((0.65, f"Wide opening ranges failed: {len(wide)} setups whose first 5 minutes already "
                                f"covered over 60% of a normal day's move all missed the target."))
            tag = tag or "Wide ranges failed"
        elif hw / len(wide) >= 0.67:
            notes.append((0.5, f"Big opening ranges kept going: {_pct(hw, len(wide))} of the wide ones still hit target."))

    # breakouts that stalled
    if len(outs) >= 2 and len(outs) >= len(trig) / 4:
        names = ", ".join(f"{r.ticker} {r.r:+.1f}R" for r in outs.sort_values("r", ascending=False).head(3).itertuples())
        ar = float(outs["r"].mean())
        how = (f"They were up at {EXIT_WORDS}, so scaling out partway to target would have banked it." if ar > 0.4 else
               "They drifted back toward the stop, so cutting a stalled breakout early would have saved risk." if ar < -0.3 else
               "They went nowhere, tying up the premium while time decay ate it.")
        notes.append((0.62 + 0.1 * (len(outs) >= len(trig) / 2),
                      f"{len(outs)} broke out but never reached target or stop by {EXIT_WORDS} ({names}). {how}"))
        if len(outs) >= len(trig) / 2:
            tag = tag or "Breakouts stalled"

    # did the ranking help?
    top3, rest = trig[trig["rk"] <= 3], trig[trig["rk"] > 3]
    if len(top3) >= 2 and len(rest) >= 2:
        h3, hr = (top3["result"] == "win").sum(), (rest["result"] == "win").sum()
        if h3 / len(top3) - hr / len(rest) >= 0.5:
            notes.append((0.55, f"The ranking worked: the top 3 went {_pct(h3, len(top3))}, the rest {_pct(hr, len(rest))}."))
        elif hr / len(rest) - h3 / len(top3) >= 0.5:
            notes.append((0.5, f"The ranking didn't help: the top 3 went {_pct(h3, len(top3))}, "
                               f"ranks 4 to {len(day)} went {_pct(hr, len(rest))}."))

    hits = len(wins)
    if hits >= 5:
        tag = "Trend day"
        notes.append((0.9, f"Trend day: {hits} of the top {len(day)} hit target. Breakouts followed through "
                           f"almost across the board."))
    elif len(trig) >= 4 and hits == 0:
        tag = "Chop day"
        notes.append((0.85, f"Chop day: {len(trig)} broke out and none reached target. Breakouts reversed, "
                            f"so the stop was the right exit."))
    elif len(stops) >= 4 and hits <= 1:
        tag = "Stops won"
        notes.append((0.8, f"Stops dominated: {len(stops)} of {len(trig)} breakouts reversed into the stop. "
                           f"On days like this, waiting for a second push or skipping beat chasing."))

    spy_dir = int(day["spy_dir"].iloc[0])
    if spy_dir == 0 and long.get("flat") is not None:
        notes.append((0.42, f"SPY opened flat. Over every past day, breakouts with a flat SPY hit only "
                            f"{long['flat']:.0%} and averaged below zero R."))

    lead = day[day["rk"] == 1]
    if len(lead):
        L = lead.iloc[0]
        if L["result"] == "win":
            notes.append((0.3, f"The #1 setup, {L['ticker']}, hit target."))
        elif L["result"] == "loss":
            notes.append((0.32, f"The #1 setup, {L['ticker']}, stopped out."))

    if not notes:
        best = trig.sort_values("r", ascending=False).iloc[0]
        notes.append((0.1, f"No single factor separated the winners from the stops. Best result: "
                           f"{best['ticker']} at {best['r']:+.1f}R."))
    notes.sort(key=lambda t: -t[0])
    return tag or ("Mixed day" if hits else "Nothing hit"), [n for _, n in notes[:3]]


def build(hist: pd.DataFrame, top_n: int) -> dict | None:
    """Per-day summaries (newest first) and all-day patterns from the graded history."""
    if hist is None or hist.empty:
        return None
    rank = hist.groupby(level=0)["score"].rank(ascending=False, method="first")
    top = hist[rank <= top_n].copy()
    top["rk"] = rank[rank <= top_n]

    pats = patterns(top)
    spy = {r["label"]: r["win"] for r in pats[0]["rows"]}
    orr = {r["label"]: r["win"] for r in pats[2]["rows"]}
    long = {"with": spy.get("With SPY"), "against": spy.get("Against SPY"), "flat": spy.get("SPY flat"),
            "or_lo": orr.get("Under 25%"), "or_hi": orr.get("Over 75%")}

    days = []
    for d, g in top.groupby(level=0):
        g = g.sort_values("rk")
        trig = g[g["result"].isin(TRIGGERED)]
        tag, notes = lessons(g, long)
        days.append({
            "d": f"{pd.Timestamp(d):%Y-%m-%d}",
            "spy": int(g["spy_dir"].iloc[0]),
            "hit": int((g["result"] == "win").sum()),
            "stop": int((g["result"] == "loss").sum()),
            "out": int((g["result"] == "timeout").sum()),
            "none": int((~g["result"].isin(TRIGGERED)).sum()),
            "r": round(float(trig["r"].sum()), 2) if len(trig) else 0.0,
            "tag": tag, "notes": notes,
            "picks": [[r.ticker, int(r.direction), CODE.get(r.result, "n"), round(float(r.r), 2),
                       round(float(r.rvol), 1), round(float(r.or_atr), 2), round(float(r.gap_atr), 2),
                       int(r.spy_align)] for r in g.itertuples()],
        })
    days.reverse()

    trig = top[top["result"].isin(TRIGGERED)]
    daily_hits = top.groupby(level=0)["result"].apply(lambda s: int((s == "win").sum()))
    return {
        "top_n": top_n, "days": days, "patterns": pats, "long": long,
        "total": {"days": len(days), "setups": len(top), "triggered": len(trig),
                  "hits": int((trig["result"] == "win").sum()),
                  "win": float((trig["result"] == "win").mean()) if len(trig) else None,
                  "avg_r": float(trig["r"].mean()) if len(trig) else None,
                  "hits_per_day": float(daily_hits.mean()),
                  "recent_hits_per_day": float(daily_hits.iloc[-20:].mean()),
                  "best": int(daily_hits.max()),
                  "zero_days": int((daily_hits == 0).sum())},
    }
