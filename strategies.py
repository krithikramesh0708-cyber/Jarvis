"""Extra setups from research/VARIANTS.md, tracked next to the scanner's top 10.

- Earnings gap: earnings since yesterday's close, a gap of 1+ ATR and 3x normal opening volume.
  5-minute range, traded on the first candle's side.
- Index 30-min: SPY and IWM. 30-minute range (9:30-10:00), whichever side breaks first.
- FDA / trial day 1: a biotech 8-K (FDA decision or trial readout) filed since the last session and a
  4%+ gap at the open. 5-minute range, traded in the gap's direction. Liquid names only.

Same trade plan as the scanner: stop at the range midpoint, target 1R past the trigger, no entries
after noon, flat by 3:30. FDA day 2 was tested too and dropped: with alert fills it averaged -0.04R
in the older years.

    python strategies.py earnings    # refresh earnings dates for the universe (the nightly job runs this)
"""
from __future__ import annotations

import json
import re
import sys
import time
from datetime import time as dtime
from pathlib import Path

import pandas as pd
import requests

import config as C

HERE = Path(__file__).parent
NY = "America/New_York"
EARN_CACHE = HERE / "cache" / "earnings_dates.json"

# Tested numbers shown in the dashboard (research/VARIANTS.md). "alert" = bought at the close of the
# 1-minute bar that crossed the level, about as fast as a person can act on an alert.
INFO = {
    "earnings": {
        "name": "Earnings gap", "short": "EARN",
        "rule": "Earnings since yesterday's close, a gap of at least 1 ATR and 3x normal opening volume. "
                "5-minute range, traded on the first candle's side.",
        "tested": [["Older two years, alert fills", 0.490, 0.065, 594],
                   ["Last 12 months, alert fills", 0.502, 0.121, 279]],
        "note": "The most robust setup tested: it held in both periods and at every fill timing. "
                "About 2 a day in earnings season, none otherwise.",
    },
    "index30": {
        "name": "Index 30-min", "short": "30M",
        "rule": "SPY and IWM. 30-minute range (9:30 to 10:00); trade whichever side breaks first.",
        "tested": [["SPY, older two years (5-min bars)", 0.518, 0.042, 485],
                   ["SPY, last 12 months, alert fills", 0.535, 0.080, 243],
                   ["IWM, older two years (5-min bars)", 0.523, 0.088, 470],
                   ["IWM, last 12 months, alert fills", 0.519, 0.120, 239]],
        "note": "Barely cares how fast you get in. Daily expiries with spreads under 1%. One setup each a day at most.",
    },
    "fda": {
        "name": "FDA / trial day 1", "short": "FDA",
        "rule": "A biotech 8-K (FDA decision or trial readout) filed since the last session and a 4%+ gap. "
                "5-minute range, traded in the gap's direction. Price $3+ and $5M+ a day traded.",
        "tested": [["Older two years, alert fills", 0.485, 0.027, 169],
                   ["Last 12 months, alert fills", 0.540, 0.152, 100],
                   ["Last 12 months, filled at the level", 0.634, 0.291, 101]],
        "note": "Strongest of all when filled right at the level, thin with alert fills in the older years. "
                "Trial readouts did best (71% in the last 12 months), approvals worst (50%). "
                "Options are thin and expire weekly or later, so many fail the contract check.",
    },
    "top": {
        "name": "Scanner top picks", "short": "TOP",
        "rule": "The scanner's highest scores. In budget mode only the top few count as budget setups.",
        "tested": [["Top 3 by score, older two years (5-min bars)", 0.496, 0.056, 1192],
                   ["Top 3 by score, last 12 months (5-min bars)", 0.503, 0.085, 614],
                   ["Top 10, last 12 months, alert fills", 0.484, 0.033, 2103]],
        "note": "Most of this edge is in the first minute after the break; buying after the alert keeps about half.",
    },
}
def top_odds() -> dict:
    """How often a daily top N hit target (research/top3.py): {period: [stats for N = 1..6]}."""
    try:
        return json.loads((HERE / "research" / "top3_results.json").read_text())
    except (OSError, ValueError):
        return {}


def top_key(p: dict) -> tuple:
    """Priority for the daily top N, fixed before testing: earnings gap (most volume first), IWM 30-min,
    SPY 30-min, FDA/trial day 1 (biggest gap first), then the scanner's picks by score."""
    s = p.get("strategy")
    if s == "earnings":
        return (0, -(p.get("rvol") or 0.0))
    if s == "index30":
        return (1 if p["ticker"] == "IWM" else 2, 0.0)
    if s == "fda":
        return (3, -abs(p.get("gap_pct") or 0.0))
    return (4, float(p.get("rank") or 99))


KIND_NOTE = {"topline": "Trial readout: the best FDA kind tested (71% hit target in the last 12 months).",
             "approval": "FDA approval: the weakest FDA kind tested (50% in the last 12 months).",
             "crl": "Complete response letter (FDA rejection): few tested cases (8 in the last 12 months)."}
KIND_LABEL = {"topline": "Trial readout", "approval": "FDA approval", "crl": "FDA rejection (CRL)"}


def t_add(t: dtime, minutes: int) -> dtime:
    m = t.hour * 60 + t.minute + minutes
    return dtime(m // 60, m % 60)


def hm(t: dtime) -> str:
    return f"{t.hour}:{t.minute:02d}"


# ---------------------------------------------------------------- setups

def blank(ticker: str, strategy: str, **kw) -> dict:
    """A setup with the same keys as the scanner's picks (hud.Engine.make_pick)."""
    p = {"rank": None, "ticker": ticker, "dir": 0, "side": "EITHER", "certainty": None, "score": None,
         "entry": None, "stop": None, "target": None, "target2": None, "or_high": None, "or_low": None,
         "rvol": None, "gap_atr": None, "or_atr": None, "spy_align": 0, "spy_dir": 0,
         "sector": C.SECTOR_OF.get(ticker, "OTHER"), "reasons": [], "warnings": [], "info": {},
         "status": "armed", "status_ts": None, "trig_ts": None, "last": None, "r_now": 0.0,
         "contract": None, "contracts": None, "levels": None, "runner": None, "opt": None, "_held": None,
         "strategy": strategy, "or_end": "9:35", "either": False}
    p.update(kw)
    return p


def set_side(p: dict, d: int) -> None:
    """Trade levels for direction d (+1 calls, -1 puts, 0 = waiting for the first break)."""
    h, l = p["or_high"], p["or_low"]
    rng, mid = h - l, (h + l) / 2
    p["dir"] = d
    if d == 0:
        p.update(side="EITHER", entry=None, stop=None, target=None, target2=None)
        return
    p["side"] = "CALLS" if d > 0 else "PUTS"
    p["entry"] = h if d > 0 else l
    p["stop"] = mid
    p["target"] = p["entry"] + d * C.TARGET_OR_MULTIPLE * rng
    p["target2"] = p["entry"] + C.RUNNER_R * (p["entry"] - p["stop"])


def or_end_time(p: dict) -> dtime:
    h, m = p.get("or_end", "9:35").split(":")
    return dtime(int(h), int(m))


def build_range(p: dict, bars: pd.DataFrame | None, now: pd.Timestamp) -> bool:
    """Fill in a forming setup's opening range once it's complete. Returns True when it changed."""
    end = or_end_time(p)
    if bars is None or bars.empty or now.time() < end:
        return False
    b = bars[(bars.index.time >= dtime(9, 30)) & (bars.index.time < end) & (bars.index <= now)]
    if b.empty or b.index[-1].time() < t_add(end, -2):  # the range's last minutes aren't in yet
        return False
    h, l = float(b["High"].max()), float(b["Low"].min())
    if not h > l:
        return False
    p["or_high"], p["or_low"] = h, l
    p["status"] = "armed"
    px = float(b["Close"].iloc[-1])
    p["reasons"] = [f"Range {hm(dtime(9, 30))} to {hm(end)}: ${l:.2f} to ${h:.2f} ({(h - l) / px:.2%} of price)",
                    f"Breaks above ${h:.2f}: calls. Breaks below ${l:.2f}: puts. First break wins."]
    set_side(p, 0)
    return True


def resolve_either(p: dict, bars: pd.DataFrame | None, now: pd.Timestamp) -> bool:
    """For a first-break setup, set the side from the first 1-minute bar after the range that trades through
    either edge (both edges in one bar: its close against the midpoint decides). Recomputed from the bars
    each time, so a replay seek backwards un-sets it. Returns True when the side changed."""
    if p.get("or_high") is None:
        return False
    d = 0
    if bars is not None and not bars.empty:
        b = bars[(bars.index.time >= or_end_time(p)) & (bars.index.time < C.TRIGGER_DEADLINE) & (bars.index <= now)]
        h, l = p["or_high"], p["or_low"]
        mid = (h + l) / 2
        for hi, lo, c in zip(b["High"].to_numpy(), b["Low"].to_numpy(), b["Close"].to_numpy()):
            up, dn = hi > h, lo < l
            if up or dn:
                d = 1 if up and not dn else -1 if dn and not up else (1 if c >= mid else -1)
                break
    if d == p["dir"]:
        return False
    set_side(p, d)
    return True


def index_setups() -> list[dict]:
    out = []
    for t, mins in C.INDEX_LEGS:
        end = t_add(dtime(9, 30), mins)
        out.append(blank(t, "index30", either=True, or_end=hm(end), status="forming", sector="INDEX",
                         reasons=[f"The {mins}-minute range forms until {hm(end)} ET."]))
    return out


def earnings_setups(cand: pd.DataFrame, names: set[str]) -> list:
    """Scanner candidates (all that passed the filters) that fit the earnings-gap rule. Returns their rows."""
    if cand is None or cand.empty or not names:
        return []
    m = (cand["ticker"].isin(names) & (cand["gap_atr"].abs() >= C.EARN_GAP_ATR)
         & (cand["rvol"] >= C.EARN_MIN_RVOL) & (cand["direction"] != 0))
    return [r for _, r in cand[m].iterrows()]


def fda_setup(f: dict, daily: pd.DataFrame | None, bars: pd.DataFrame | None, day: pd.Timestamp,
              prev_day: pd.Timestamp) -> tuple[dict | None, str]:
    """One filing -> a day-1 setup, or (None, why not)."""
    t = f["ticker"]
    if daily is None or daily.empty:
        return None, "no daily bars"
    d = daily[daily.index < day]
    if len(d) < 21:
        return None, "less than a month of history"
    prev_close = float(d["Close"].iloc[-1])
    adv = float((d["Close"] * d["Volume"]).iloc[-20:].mean())
    if f["file_date"] <= prev_day.date():  # filed before today: today is day 1 only if yesterday didn't gap
        y = d.iloc[-1]
        if abs(float(y["Open"]) / float(d["Close"].iloc[-2]) - 1) >= C.FDA_MIN_GAP:
            return None, "already gapped yesterday (today is day 2)"
    if prev_close < C.FDA_MIN_PRICE or adv < C.FDA_MIN_DOLLAR_VOL:
        return None, f"too thin (${prev_close:.2f}, ${adv / 1e6:.1f}M a day)"
    if bars is None or bars.empty:
        return None, "no bars today"
    b = bars[(bars.index.time >= dtime(9, 30)) & (bars.index.time < dtime(9, 35))]
    if len(b) < 3:
        return None, "first 5 minutes incomplete"
    o = float(b["Open"].iloc[0])
    gap = o / prev_close - 1
    if abs(gap) < C.FDA_MIN_GAP:
        return None, f"gap only {gap:+.1%}"
    h, l = float(b["High"].max()), float(b["Low"].min())
    if not h > l:
        return None, "flat first 5 minutes"
    kind = f["kind"]
    p = blank(t, "fda", or_high=h, or_low=l, gap_pct=gap, sector="BIOTECH",
              info={"headline": f"{KIND_LABEL.get(kind, kind)}: {f['name']}", "filing_url": f.get("url"),
                    "kind": kind, "file_date": str(f["file_date"])})
    set_side(p, 1 if gap > 0 else -1)
    p["reasons"] = [f"{KIND_LABEL.get(kind, kind)} 8-K filed {f['file_date']:%b %-d}: {f['name']}",
                    f"Gapped {gap:+.1%} at the open from ${prev_close:.2f}; trade with the gap",
                    f"${adv / 1e6:.0f}M a day traded (20-day average)"]
    p["warnings"] = [KIND_NOTE[kind]] if kind in ("approval", "crl") else []
    p["warnings"].append("Biotech options are thin and expire weekly or later: check the spread before buying")
    if kind == "topline":
        p["reasons"].append(KIND_NOTE["topline"])
    return p, "ok"


# ---------------------------------------------------------------- earnings dates

def load_earnings() -> dict[str, list[str]]:
    try:
        return json.loads(EARN_CACHE.read_text()).get("dates", {})
    except (OSError, ValueError):
        return {}


def earnings_age_days() -> float:
    try:
        upd = pd.Timestamp(json.loads(EARN_CACHE.read_text())["updated"])
        return (pd.Timestamp.now(tz=NY) - upd).total_seconds() / 86400
    except (OSError, ValueError, KeyError):
        return 1e9


def earnings_window(day: pd.Timestamp, prev_day: pd.Timestamp, universe: set[str],
                    back: int = 7, ahead: int = 10) -> list[dict]:
    """Earnings around today for the dashboard's earnings city: one row per ticker, the report nearest
    today within the window. group is "today" (counts for today's session), "recent" or "upcoming"."""
    today = earnings_names(day, prev_day)
    d0, d1 = (day - pd.Timedelta(days=back)).date(), (day + pd.Timedelta(days=ahead)).date()
    out = []
    for t, xs in load_earnings().items():
        if t not in universe:
            continue
        best = None
        for s in xs:
            ts = pd.Timestamp(s)
            ts = ts.tz_convert(NY) if ts.tzinfo else ts.tz_localize(NY)
            if not d0 <= ts.date() <= d1:
                continue
            gap = abs((ts.date() - day.date()).days)
            if best is None or gap < best[0]:
                best = (gap, ts)
        if best is None and t not in today:
            continue
        ts = best[1] if best else None
        group = "today" if t in today else "recent" if ts.date() < day.date() else "upcoming"
        out.append({"ticker": t, "group": group, "date": ts.strftime("%Y-%m-%d") if ts is not None else None,
                    "late": bool(ts is not None and ts.hour >= 16), "days": (ts.date() - day.date()).days if ts is not None else 0})
    out.sort(key=lambda r: (abs(r["days"]), r["ticker"]))
    return out


def earnings_names(day: pd.Timestamp, prev_day: pd.Timestamp) -> set[str]:
    """Tickers whose earnings land between the last session's close and today's open
    (after 4 PM counts toward the next session, as in the backtest)."""
    out = set()
    d0, d1 = prev_day.date(), day.date()
    for t, xs in load_earnings().items():
        for s in xs:
            ts = pd.Timestamp(s)
            ts = ts.tz_convert(NY) if ts.tzinfo else ts.tz_localize(NY)
            dd, late = ts.date(), ts.hour >= 16
            if (dd == d1 and not late) or (dd == d0 and late) or d0 < dd < d1:
                out.add(t)
    return out


def refresh_earnings(names: list[str] | None = None, log=print) -> int:
    """Pull earnings dates (past and upcoming) from Yahoo for the universe; merges into the cache."""
    import yfinance as yf
    names = names or [t for t in C.UNIVERSE if t not in C.INDEX_ETFS]
    have = load_earnings()
    got = 0
    for n, t in enumerate(names, 1):
        d = None
        for attempt in range(3):
            try:
                d = yf.Ticker(t).get_earnings_dates(limit=12)
                break
            except Exception:
                time.sleep(2 * (attempt + 1))
        if d is not None and not d.empty:
            xs = {pd.Timestamp(x).tz_convert(NY).isoformat() for x in d.index}
            have[t] = sorted(xs | set(have.get(t, [])))[-24:]
            got += 1
        if n % 50 == 0:
            log(f"earnings dates {n}/{len(names)}")
        time.sleep(0.3)
    if got:
        EARN_CACHE.parent.mkdir(exist_ok=True)
        EARN_CACHE.write_text(json.dumps({"updated": pd.Timestamp.now(tz=NY).isoformat(), "dates": have}))
    return got


# ---------------------------------------------------------------- FDA / trial filings (SEC EDGAR, free)

SEC_UA = {"User-Agent": "orb-research-script research@example.com"}  # SEC asks for a contact; generic on purpose
SEC_FTS = "https://efts.sec.gov/LATEST/search-index"
QUERIES = {
    "crl": ['"complete response letter"'],
    "approval": ['"FDA has approved"', '"Food and Drug Administration (FDA) has approved"',
                 '"FDA approved"', '"received FDA approval"', '"granted accelerated approval"'],
    "topline": ['"topline results"', '"top-line results"', '"topline data"', '"top-line data"'],
}
BIO_SICS = {"2833", "2834", "2835", "2836", "8731"}
TICK = re.compile(r"\(([A-Z][A-Z0-9.\-]{0,6}(?:,\s*[A-Z][A-Z0-9.\-]{0,6})*)\)\s+\(CIK")


def fda_filings(start: pd.Timestamp, end: pd.Timestamp) -> list[dict]:
    """Biotech 8-Ks filed from `start` to `end` (dates) mentioning an FDA decision or trial readout.
    One per filing (crl > approval > topline); earnings releases (item 2.02) dropped."""
    s = requests.Session()
    s.headers.update(SEC_UA)
    best: dict[str, dict] = {}
    pri = {"crl": 0, "approval": 1, "topline": 2}
    for kind, qs in QUERIES.items():
        for q in qs:
            try:
                time.sleep(0.15)
                r = s.get(SEC_FTS, params={"q": q, "forms": "8-K", "dateRange": "custom",
                                           "startdt": f"{start:%Y-%m-%d}", "enddt": f"{end:%Y-%m-%d}"}, timeout=20)
                r.raise_for_status()
                hits = r.json()["hits"]["hits"]
            except (requests.RequestException, ValueError, KeyError):
                continue
            for x in hits:
                src = x.get("_source") or {}
                if not any(c in BIO_SICS for c in src.get("sics") or []) or "2.02" in (src.get("items") or []):
                    continue
                tick, name = None, ""
                for nm in src.get("display_names") or []:
                    m = TICK.search(nm)
                    if m:
                        tick = m.group(1).split(",")[0].strip()
                        name = nm.split("(")[0].strip()
                        break
                adsh = src.get("adsh")
                if not tick or not adsh:
                    continue
                cik = (src.get("ciks") or [""])[0].lstrip("0")
                url = f"https://www.sec.gov/Archives/edgar/data/{cik}/{adsh.replace('-', '')}/" if cik else None
                rec = {"ticker": tick, "kind": kind, "name": name, "adsh": adsh, "url": url,
                       "file_date": pd.Timestamp(src.get("file_date")).date()}
                if adsh not in best or pri[kind] < pri[best[adsh]["kind"]]:
                    best[adsh] = rec
    # one per ticker: the most recent filing, strongest kind on ties
    per: dict[str, dict] = {}
    for rec in sorted(best.values(), key=lambda r: (r["file_date"], -pri[r["kind"]])):
        per[rec["ticker"]] = rec
    return list(per.values())[: C.FDA_MAX_TICKERS]


if __name__ == "__main__":
    if sys.argv[1:] == ["earnings"]:
        print(f"{refresh_earnings(log=lambda m: print(m, flush=True))} tickers with earnings dates")
    else:
        print(__doc__)
