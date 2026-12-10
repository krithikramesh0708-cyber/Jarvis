"""Helpers for the dashboard: market regime ("breakout weather"), the scale-out runner, the
pre-market snapshot, the 4:00 recap, and the trade journal and saved live days."""
from __future__ import annotations

import json
import subprocess
import threading
import uuid
from datetime import time as dtime
from pathlib import Path

import pandas as pd

import config as C

ROOT = Path(__file__).parent
DATA = ROOT / "data"
DAYS = DATA / "days"
JOURNAL = DATA / "journal.json"
REGIMES = ROOT / "research" / "regimes.json"
_jlock = threading.Lock()


# ---------------------------------------------------------------- regime

def load_regimes() -> dict | None:
    try:
        return json.loads(REGIMES.read_text())
    except (OSError, ValueError):
        return None


def _bucket(ref, group, name):
    x = ((ref or {}).get("regimes") or {}).get(group, {}).get(name)
    return (x or {}).get("all") or {}


def regime(ref: dict | None, strip: list[dict], strip_prev: dict, spy_bars: pd.DataFrame | None,
           spy_opt: dict | None, now: pd.Timestamp, day_labels: list[dict]) -> dict:
    st = {s["sym"]: s for s in strip}
    vix, spy = st.get("^VIX") or {}, st.get("SPY") or {}
    vix_chg, spy_chg = vix.get("chg"), spy.get("chg")
    vix_prev = strip_prev.get("^VIX")
    gex = (spy_opt or {}).get("gex_regime")
    groups = (ref or {}).get("regimes") or {}
    base_n = sum(v["all"]["n"] for v in groups.get("vix_open", {}).values()) or 0
    base = (sum(v["all"]["hit"] * v["all"]["n"] for v in groups.get("vix_open", {}).values()) / base_n
            if base_n else None)
    factors = []

    def add(label, group, name, value):
        b = _bucket(ref, group, name)
        if b.get("n"):
            factors.append({"factor": label, "bucket": name, "value": value, "hit": b["hit"], "n": b["n"],
                            "delta": (b["hit"] - base) if base is not None else None})

    if vix_chg is not None:
        name = ("rising (VIX up 3%+ at the open)" if vix_chg >= 0.03 else
                "falling (VIX down 3%+)" if vix_chg <= -0.03 else "flat")
        add("VIX today", "vix_open", name, f"{vix_chg:+.1%}")
    if vix_prev:
        name = "under 15" if vix_prev < 15 else "15-20" if vix_prev < 20 else "20-25" if vix_prev < 25 else "25+"
        add("VIX level", "vix_level", name, f"{vix_prev:.1f}")
    if spy_bars is not None and not spy_bars.empty and now.time() >= dtime(9, 35):
        fb = spy_bars[(spy_bars.index.time >= dtime(9, 30)) & (spy_bars.index.time < dtime(9, 35))]
        if len(fb) >= 3:
            mv = float(fb["Close"].iloc[-1] / fb["Open"].iloc[0] - 1)
            # 0.15 ATR at SPY's typical ~0.9% daily range
            add("SPY first 5 min", "spy_open",
                "SPY first bar big (>0.15 ATR)" if abs(mv) > 0.00135 else "SPY first bar small", f"{mv:+.2%}")
    ds = [f["delta"] for f in factors if f["delta"] is not None]
    avg = sum(ds) / len(ds) if ds else 0.0
    verdict = ("Slightly better than usual for ORB" if avg >= 0.01 else
               "Slightly worse than usual for ORB" if avg <= -0.01 else "An ordinary day for ORB")
    storm = gex == "negative" or (vix_chg is not None and vix_chg >= 0.03)
    if gex == "negative":
        chip = "Breakout weather: dealers short gamma"
    elif vix_chg is not None and vix_chg >= 0.03:
        chip = "Breakout weather: VIX rising"
    else:
        chip = "Calm tape"
    vb = next((f for f in factors if f["factor"] == "VIX today"), None)
    sub = (f"ORB hit {vb['hit']:.0%} on days VIX opened {vb['bucket'].split(' (')[0]} "
           f"vs {base:.0%} on all days ({vb['n']:,} trades, 3 years)" if vb and base else "")
    if gex == "negative":
        sub = ("SPY dealers look short gamma, so hedging adds to moves. No gamma history to test it on; "
               + sub)
    return {"sky": "storm" if storm else "calm", "edge": bool(spy_chg is not None and spy_chg <= -0.01),
            "chip": chip, "chip_sub": sub, "factors": factors, "base": base, "verdict": verdict,
            "verdict_delta": avg, "gex": gex, "net_gex": (spy_opt or {}).get("net_gex"),
            "vix_chg": vix_chg, "spy_chg": spy_chg, "day_labels": day_labels,
            "note": "Each factor moves the 3-year hit rate by only a couple of points: read it as weather, "
                    "not a signal."}


# ---------------------------------------------------------------- scale-out runner

def runner(bars: pd.DataFrame | None, p: dict, since: pd.Timestamp, now: pd.Timestamp, exit_at: dtime):
    """After the 1R target: the second half with a breakeven stop, out at RUNNER_R or the flat time.
    Returns (state, ts, runner_R) with state running / breakeven / target2 / flat."""
    up = p["dir"] > 0
    entry, risk = p["entry"], abs(p["entry"] - p["stop"]) or 1e-9
    t2 = entry + (C.RUNNER_R * risk if up else -C.RUNNER_R * risk)
    if bars is None or bars.empty:
        return "running", None, 0.0
    b = bars[(bars.index >= since) & (bars.index <= now)]
    last = None
    for i, (ts, h, l, c) in enumerate(zip(b.index, b["High"].to_numpy(), b["Low"].to_numpy(), b["Close"].to_numpy())):
        if ts.time() >= exit_at:
            r = ((last - entry) if up else (entry - last)) / risk if last is not None else 1.0
            return "flat", ts, r
        if (h >= t2) if up else (l <= t2):
            return "target2", ts, C.RUNNER_R
        if i > 0 and ((l <= entry) if up else (h >= entry)):
            return "breakeven", ts, 0.0
        last = c
    if last is None:
        return "running", None, 1.0
    r = ((last - entry) if up else (entry - last)) / risk
    if now.time() >= exit_at:
        return "flat", now, r
    return "running", None, r


# ---------------------------------------------------------------- pre-market

def premarket(tickers: list[str], bars: dict, prev: dict, wire_recent: list[dict], calendar: dict,
              now: pd.Timestamp, picks_names: dict) -> dict:
    rows = []
    open_t = dtime(9, 30)
    for t in tickers:
        b, pc = bars.get(t), prev.get(t)
        if b is None or b.empty or not pc:
            continue
        pre = b[b.index.time < open_t]
        sess = b[b.index.time >= open_t]
        if not sess.empty:
            px, when = float(sess["Open"].iloc[0]), "open"
        elif not pre.empty:
            px, when = float(pre["Close"].iloc[-1]), "pre"
        else:
            continue
        gap = px / pc - 1
        vol = int(pre["Volume"].sum()) if not pre.empty else 0
        rows.append({"ticker": t, "gap": gap, "price": px, "prev": pc, "pre_vol": vol, "at": when})
    rows.sort(key=lambda r: -abs(r["gap"]))
    gappers = [r for r in rows if abs(r["gap"]) >= 0.02][:24]
    names = {g["ticker"] for g in gappers}
    start = (now.normalize() - pd.Timedelta(hours=8)).isoformat()
    heads = [n for n in wire_recent if n["ts"] >= start and n["ts"][11:16] < "09:30"
             and (set(n.get("tickers") or []) & names or n.get("level") == "alert")]
    for g in gappers:
        g["headline"] = next((n["headline"] for n in reversed(heads) if g["ticker"] in (n.get("tickers") or [])), None)
        g["name"] = picks_names.get(g["ticker"], "")
    return {"at": now.isoformat(), "gappers": gappers, "n": len(rows),
            "earnings": [e for e in calendar.get("earnings", []) if e.get("when") == "before open"],
            "macro": calendar.get("macro", []), "headlines": heads[-30:][::-1]}


# ---------------------------------------------------------------- recap

def recap(day: pd.Timestamp, picks: list[dict], mode: str, regime_info: dict | None,
          lessons: tuple[str, list[str]] | None) -> dict:
    rows, total = [], 0.0
    for p in picks:
        st = p["status"]
        r = p.get("r_final")
        if r is None:
            r = p.get("r_now") or 0.0
            if st == "loss":
                r = -1.0
            elif st == "win":
                rn = p.get("runner") or {}
                r = 0.5 + 0.5 * rn.get("r", 1.0) if C.SCALE_OUT else 1.0
        if st in ("win", "loss", "timeout", "triggered"):
            total += r
        rows.append({"ticker": p["ticker"], "side": p["side"], "rank": p["rank"], "status": st,
                     "r": round(r, 2) if st in ("win", "loss", "timeout", "triggered") else None,
                     "trig": (p.get("trig_ts") or "")[11:16], "runner": (p.get("runner") or {}).get("state"),
                     "opt_pnl": (p.get("opt") or {}).get("pnl")})
    trig = [x for x in rows if x["r"] is not None]
    hit = sum(x["status"] == "win" for x in rows)
    stop = sum(x["status"] == "loss" for x in rows)
    tag, notes = lessons or ("", [])
    return {"date": f"{day:%Y-%m-%d}", "mode": mode, "made": pd.Timestamp.now(tz="America/New_York").isoformat(),
            "picks": rows, "triggered": len(trig), "hit": hit, "stop": stop,
            "flat": sum(x["status"] == "timeout" for x in rows),
            "none": sum(x["status"] in ("no_trigger", "armed") for x in rows),
            "total_r": round(total, 2), "tag": tag, "notes": notes,
            "regime": (regime_info or {}).get("chip"), "verdict": (regime_info or {}).get("verdict"),
            "jarvis": None}


def jarvis_recap(rc: dict, claude_path: Path, model: str, timeout: int = 150) -> str | None:
    """A short plain-language recap from Claude, or None if it isn't available."""
    if not claude_path.exists():
        return None
    lines = [f"{x['ticker']} {x['side']} #{x['rank']}: {x['status']}"
             + (f" {x['r']:+.2f}R" if x["r"] is not None else "") + (f", triggered {x['trig']}" if x["trig"] else "")
             + (f", runner {x['runner']}" if x["runner"] else "") for x in rc["picks"]]
    prompt = ("You are JARVIS, writing a 4 PM recap for a retail options trader who buys short-dated calls "
              "and puts on 5-minute opening range breakouts (target 1R at 1:1, stop at the range midpoint, "
              "half off at target with the rest running to 2R). Write 4-6 short sentences in plain words: what "
              "hit, what didn't, and the most likely why, using only the facts below. No advice, no hype, "
              "no bullet points.\n\n"
              f"Date {rc['date']}. Market: {rc.get('regime') or 'n/a'}; {rc.get('verdict') or ''}.\n"
              f"Results: {rc['hit']} hit target, {rc['stop']} stopped, {rc['flat']} flat at the close, "
              f"{rc['none']} never triggered. Total {rc['total_r']:+.2f}R.\n" + "\n".join(lines)
              + ("\nRule-based notes: " + " ".join(rc["notes"]) if rc["notes"] else ""))
    try:
        out = subprocess.run([str(claude_path), "-p", prompt, "--model", model, "--output-format", "text",
                              "--strict-mcp-config", "--setting-sources", "project", "--no-session-persistence",
                              "--tools", ""], cwd=str(ROOT), capture_output=True, text=True,
                             timeout=timeout, stdin=subprocess.DEVNULL)
    except (OSError, subprocess.TimeoutExpired):
        return None
    text = (out.stdout or "").strip()
    return text[:2000] if out.returncode == 0 and text else None


def save_day(rc: dict) -> None:
    DAYS.mkdir(parents=True, exist_ok=True)
    (DAYS / f"{rc['date']}.json").write_text(json.dumps(rc, indent=1, default=str))


def load_days(n: int = 120) -> list[dict]:
    if not DAYS.exists():
        return []
    out = []
    for f in sorted(DAYS.glob("*.json"), reverse=True)[:n]:
        try:
            out.append(json.loads(f.read_text()))
        except (OSError, ValueError):
            pass
    return out


# ---------------------------------------------------------------- journal

def journal() -> list[dict]:
    try:
        return json.loads(JOURNAL.read_text())
    except (OSError, ValueError):
        return []


def journal_add(t: dict) -> dict:
    def num(v):
        try:
            return float(v)
        except (TypeError, ValueError):
            return None
    row = {"id": uuid.uuid4().hex[:10],
           "date": str(t.get("date") or pd.Timestamp.now(tz="America/New_York").strftime("%Y-%m-%d"))[:10],
           "ticker": str(t.get("ticker") or "").upper().strip()[:8],
           "side": "CALLS" if str(t.get("side", "")).upper().startswith("C") else "PUTS",
           "contract": str(t.get("contract") or "")[:40], "qty": int(num(t.get("qty")) or 1),
           "entry": num(t.get("entry")), "exit": num(t.get("exit")), "notes": str(t.get("notes") or "")[:300],
           "scanner": bool(t.get("scanner"))}
    if not row["ticker"] or row["entry"] is None:
        raise ValueError("ticker and entry price are required")
    with _jlock:
        rows = journal()
        rows.append(row)
        DATA.mkdir(exist_ok=True)
        JOURNAL.write_text(json.dumps(rows, indent=1))
    return row


def journal_delete(rid: str) -> bool:
    with _jlock:
        rows = journal()
        keep = [r for r in rows if r["id"] != rid]
        JOURNAL.write_text(json.dumps(keep, indent=1))
        return len(keep) != len(rows)
