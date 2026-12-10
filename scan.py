#!/usr/bin/env python3
"""Opening range breakout scanner.

After the first 5 minutes of trading it ranks today's best breakout setups and shows,
for each one: ticker, direction (calls or puts), certainty, trigger/stop/target, and why.

  python scan.py --wait            start before 9:30 ET; it scans at 9:36 automatically
  python scan.py                   scan right now (during market hours)
  python scan.py --date 2026-12-08 replay a past day and show what actually happened

Certainty comes from Alpaca history when it's downloaded (python history.py), otherwise
from Yahoo's last ~60 days. Today's live bars always come from Yahoo, because the free
Alpaca plan delays consolidated data by 15 minutes.
"""
from __future__ import annotations

import argparse
import json
import subprocess
import sys
import time as _time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pandas as pd

import alpaca
import calibrate as CAL
import config as C
import data
import enrich
import features as F
from outcomes import TRIGGERED, simulate

OUT_DIR = Path(__file__).parent / "signals"
SCAN_TIME = pd.Timedelta(hours=9, minutes=36)


def log(msg: str) -> None:
    print(msg, file=sys.stderr)


def wait_until(ts: pd.Timestamp) -> None:
    while (remaining := (ts - data.now_ny()).total_seconds()) > 0:
        _time.sleep(min(remaining, 30))


def history_source(top_up: bool):
    """Returns (name, items, spy_dir, yahoo_intraday, yahoo_daily)."""
    keys = alpaca.load_keys()
    if keys and alpaca.has_history(C.UNIVERSE):
        if top_up:
            log("Topping up Alpaca history...")
            try:
                alpaca.update(C.UNIVERSE, C.HISTORY_YEARS)
            except alpaca.AlpacaError as e:
                log(f"Couldn't top up Alpaca history ({e}). Using what's cached.")
        spy5 = alpaca.load("SPY", "5Min")
        spy_dir = F.spy_direction({"SPY": spy5}) if spy5 is not None else pd.Series(dtype=int)
        return "Alpaca", alpaca.iter_items(C.UNIVERSE), spy_dir, None, None
    if keys:
        log("Alpaca history isn't fully downloaded yet (run `python history.py`); "
            "using Yahoo's last ~60 days for now.")
    log("Loading 60 days of 5-minute bars and a year of daily bars from Yahoo...")
    intraday, daily = data.get_intraday(C.UNIVERSE), data.get_daily(C.UNIVERSE)
    items = ((t, intraday[t], daily.get(t)) for t in intraday)
    return "Yahoo", items, F.spy_direction(intraday), intraday, daily


def live_candidates(scan_date, intraday, daily, cal):
    spy_dir = F.spy_direction(intraday)
    rows = []
    for ticker, df5 in intraday.items():
        if ticker not in daily:
            continue
        f = F.ticker_features(ticker, df5, daily[ticker], spy_dir)
        if not f.empty and scan_date in f.index:
            rows.append(f.loc[[scan_date]])
    if not rows:
        return pd.DataFrame(), 0
    today = pd.concat(rows)
    cand = F.add_levels(today[F.passes_filters(today)])
    if not cand.empty:
        cand["score"] = F.score(cand)
    return cand, len(today)


def explain(r, info: dict) -> tuple[list[str], list[str]]:
    """Plain-English reasons (good) and warnings for one setup."""
    up = r.direction > 0
    word, extreme = ("up", "high") if up else ("down", "low")
    good, warn = [], []

    if r.rvol >= 2:
        good.append(f"Volume {r.rvol:.1f}x its normal first 5 minutes")
    else:
        warn.append(f"Volume only {r.rvol:.1f}x its normal first 5 minutes")

    if r.body_ratio >= 0.6 and r.close_loc >= 0.7:
        good.append(f"Strong first candle: closed {word}, body {r.body_ratio:.0%} of its range, "
                    f"finished near the {extreme}")
    elif r.body_ratio < 0.35:
        warn.append(f"Weak first candle (body only {r.body_ratio:.0%} of its range)")

    if r.spy_align > 0:
        good.append(f"SPY also opened {word}")
    elif r.spy_align < 0:
        warn.append("SPY opened the other way")

    catalyst = info.get("earnings_recent") or info.get("headline")
    if info.get("earnings_recent"):
        good.append("Earnings came out since the prior close")
    if info.get("headline"):
        good.append(f"News since the prior close: \"{info['headline']}\"")

    if abs(r.gap_atr) >= 0.3:
        gap_word = "up" if r.gap_atr > 0 else "down"
        text = f"Gapped {gap_word} {abs(r.gap_atr):.1f}x its average daily range"
        if catalyst and (r.gap_atr > 0) == up:
            good.append(text + ", backed by a catalyst")
        elif abs(r.gap_atr) >= 1 and not catalyst:
            warn.append(text + (" with no earnings or news found; big no-news gaps often fade"
                                if info else "; catalyst not checked"))
        elif (r.gap_atr > 0) != up:
            warn.append(text + ", but the first candle is going against the gap")
        else:
            good.append(text)

    if r.or_atr > C.WIDE_OR_ATR:
        warn.append(f"Opening range is already {r.or_atr:.0%} of a normal day's move")
    elif r.or_atr < C.TINY_OR_ATR:
        warn.append("Very small opening range; breakouts this small are often noise")

    if r.ticker in C.INDEX_ETFS:
        warn.append("Index ETF: ORB on these alone has netted about zero after costs")
    if info.get("earnings_soon") is not None:
        warn.append(f"Earnings {info['earnings_soon']:%b %-d} before the nearest expiry "
                    "(implied volatility crush risk)")
    if info.get("has_options") is False:
        warn.append("No listed options found")
    elif info.get("dte") is not None and info["dte"] > C.MAX_DTE_WARN:
        warn.append(f"Nearest expiry is {info['dte']} trading days out")
    return good, warn


def describe(result: str, r: float) -> str:
    return {
        "win": f"broke out and hit the target (+{r:.1f}R)",
        "loss": "broke out, then hit the stop (-1R)",
        "timeout": f"broke out, no target or stop by 3:30 PM ({r:+.2f}R)",
        "no_trigger": "never broke out before noon",
        "skip": "no data",
    }[result]


def render(scan_date, source, cal, picks, infos, outcomes, seen, passed, live) -> str:
    L = [f"ORB signals for {scan_date:%A, %B %-d, %Y} (opening range 9:30-9:35 ET)",
         f"{passed} of {seen} tickers passed the filters (above-normal volume, liquid, "
         "moves enough, clear first candle).", ""]
    if cal:
        L += [f"How this score did from {cal['start']:%b %-d, %Y} to {cal['end']:%b %-d, %Y} "
              f"({cal['days']} trading days, {source} data):",
              f"  {cal['triggered']:,} setups broke out; {cal['base_rate']:.0%} hit the target "
              f"before the stop (average {cal['avg_r']:+.2f}R).",
              "  By score, lowest to highest fifth: "
              + " | ".join(f"{q['win']:.0%} ({q['avg_r']:+.2f}R)" for q in cal["fifths"])]
        top = cal["top"]
        if top:
            line = (f"  Top {cal['top_n']} each day: {top['win']:.0%} of {top['n']:,} breakouts "
                    f"hit the target, average {top['avg_r']:+.2f}R")
            if cal["top_se"]:
                lo, hi = top["avg_r"] - 1.96 * cal["top_se"], top["avg_r"] + 1.96 * cal["top_se"]
                line += f" (95% range for the true average: {lo:+.2f}R to {hi:+.2f}R)"
            L.append(line + ".")
        if cal["w"][1] <= 0:
            L.append("  WARNING: higher scores have NOT done better in this history. Treat the "
                     "ranking with suspicion.")
        L.append("")
    if picks.empty:
        L.append("No setups passed the filters.")
    for i, (_, r) in enumerate(picks.iterrows(), 1):
        info = infos.get(r.ticker, {})
        side, verb = ("CALLS", "above") if r.direction > 0 else ("PUTS", "below")
        cert = f"certainty {r.certainty:.0%}" if pd.notna(r.certainty) else "certainty n/a"
        L.append(f"#{i}  {r.ticker}  {side}  {cert}")
        L.append(f"    Trigger: {r.ticker} trades {verb} ${r.entry:.2f}.  "
                 f"Stop ${r.stop:.2f}.  Target ${r.target:.2f}.")
        if live and info.get("expiry") is not None:
            L.append(f"    Nearest expiry: {info['expiry']:%a %b %-d} ({info['dte']} DTE)")
        good, warn = explain(r, info)
        L += [f"    + {g}" for g in good] + [f"    ! {w}" for w in warn]
        if r.ticker in outcomes:
            L.append(f"    What happened: {describe(*outcomes[r.ticker])}")
        L.append("")
    if outcomes:
        broke = [o for o in outcomes.values() if o[0] in TRIGGERED]
        if broke:
            wins = sum(o[0] == "win" for o in broke)
            avg = sum(o[1] for o in broke) / len(broke)
            L.append(f"Replay result: {len(broke)} of {len(outcomes)} broke out, {wins} hit the "
                     f"target, average {avg:+.2f}R per breakout.")
        else:
            L.append(f"Replay result: none of the {len(outcomes)} setups broke out.")
        L.append("")
    L += ["Certainty = how often past setups with a similar score hit the target before the "
          "stop, once price broke out. It's a historical rate on the stock, not a promise, "
          "and it says nothing about option prices or spreads."]
    return "\n".join(L)


def notify(picks: pd.DataFrame) -> None:
    text = ", ".join(f"{r.ticker} {'calls' if r.direction > 0 else 'puts'} {r.certainty:.0%}"
                     for _, r in picks.head(5).iterrows()) or "No setups today"
    script = f"display notification {json.dumps(text)} with title \"ORB signals\""
    subprocess.run(["osascript", "-e", script], check=False)


class ScanError(Exception):
    pass


def scan(scan_date: pd.Timestamp, live: bool, top: int = C.TOP_N, enrich_top: bool = True,
         wait: bool = False, reveal: bool = True) -> dict:
    """Run one scan. Live scans use today's Yahoo bars; replays use graded history.

    reveal=False leaves out replay outcomes (the HUD replays them bar by bar instead).
    """
    now = data.now_ny()
    ready_at = now.normalize() + SCAN_TIME
    early = live and now < ready_at

    source, items, spy_dir, intraday, daily = history_source(top_up=early)
    log(f"Grading past setups from {source} history...")
    graded, seen = CAL.grade(items, spy_dir, keep_date=None if live else scan_date)
    hist = graded[graded.index < scan_date] if not graded.empty else graded
    cal = CAL.fit(hist, top)

    if live:
        if early:
            if not wait:
                raise ScanError("Too early: the first 5-minute bar isn't finished.")
            log(f"Ready. Waiting until {ready_at:%H:%M} ET...")
            wait_until(ready_at)
        if intraday is None:
            intraday, daily = data.get_intraday(C.UNIVERSE), data.get_daily(C.UNIVERSE)
        for _ in range(6):
            intraday = data.merge_today(intraday, C.UNIVERSE)
            spy = intraday.get("SPY")
            if spy is not None and (F.first_bars(spy).index == scan_date).any():
                break
            log("Today's first bar isn't available yet; retrying in 20s...")
            _time.sleep(20)
        cand, seen = live_candidates(scan_date, intraday, daily, cal)
        trading_days = F.first_bars(intraday["SPY"]).index if "SPY" in intraday else spy_dir.index
    else:
        cand = graded[graded.index == scan_date].copy() if not graded.empty else pd.DataFrame()
        trading_days = spy_dir.index

    if seen == 0:
        msg = f"No data for {scan_date:%Y-%m-%d}."
        if source == "Alpaca" and (end := alpaca.history_end()) is not None and scan_date > end:
            msg += f" Alpaca history ends {end:%Y-%m-%d}; run `python history.py` to update."
        else:
            msg += " Was the market open that day?"
        raise ScanError(msg)

    if not cand.empty:
        cand["certainty"] = CAL.certainty(cal, cand["score"]) if cal else float("nan")
        cand = cand.sort_values("score", ascending=False)
    picks = cand.head(top)

    infos: dict[str, dict] = {}
    if enrich_top and not cand.empty:
        prior = trading_days[trading_days < scan_date]
        since = ((prior[-1] if len(prior) else scan_date - pd.Timedelta(days=1))
                 + pd.Timedelta(hours=16)).tz_localize(data.NY)
        names = cand.head(max(C.ENRICH_N, top))["ticker"].tolist()
        log(f"Checking earnings, news and option expiries for the top {len(names)}...")
        with ThreadPoolExecutor(max_workers=8) as pool:
            infos = dict(zip(names, pool.map(
                lambda t: enrich.lookup(t, scan_date, since, live), names)))

    outcomes: dict[str, tuple[str, float]] = {}
    if not live and reveal:
        outcomes = {r.ticker: (r.result, r.r) for _, r in picks.iterrows()}
    elif live and data.market_state() == "post":
        for _, r in picks.iterrows():
            day = F.regular_session(intraday[r.ticker])
            day = day[day.index.date == scan_date.date()]
            outcomes[r.ticker] = simulate(day, r.direction, r.entry, r.stop, r.target)

    return {"date": scan_date, "source": source, "cal": cal, "cand": cand, "picks": picks,
            "infos": infos, "outcomes": outcomes, "seen": seen, "live": live,
            "intraday": intraday, "daily": daily, "hist": hist}


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--date", help="replay a past day, YYYY-MM-DD")
    ap.add_argument("--top", type=int, default=C.TOP_N, help="how many setups to show")
    ap.add_argument("--wait", action="store_true", help="wait until 9:36 ET, then scan")
    ap.add_argument("--notify", action="store_true", help="macOS notification with the top 5")
    ap.add_argument("--no-enrich", action="store_true",
                    help="skip earnings/news/option lookups (faster)")
    args = ap.parse_args()

    now = data.now_ny()
    live = args.date is None
    scan_date = pd.Timestamp(args.date) if args.date else pd.Timestamp(now.date())
    if live and scan_date.dayofweek >= 5:
        print("The market is closed on weekends. Use --date to replay a past day.")
        return 1
    if live and now < now.normalize() + SCAN_TIME and not args.wait:
        print("Too early: the first 5-minute bar isn't finished. Run with --wait, or after "
              "9:36 ET.")
        return 1
    try:
        res = scan(scan_date, live, args.top, not args.no_enrich, wait=args.wait)
    except ScanError as e:
        print(e)
        return 1

    text = render(scan_date, res["source"], res["cal"], res["picks"], res["infos"],
                  res["outcomes"], res["seen"], len(res["cand"]), live)
    print(text)
    OUT_DIR.mkdir(exist_ok=True)
    out_path = OUT_DIR / f"{scan_date:%Y-%m-%d}.txt"
    out_path.write_text(text + "\n")
    log(f"\nSaved to {out_path.relative_to(Path(__file__).parent)}")
    if args.notify:
        notify(res["picks"])
    return 0


if __name__ == "__main__":
    sys.exit(main())
