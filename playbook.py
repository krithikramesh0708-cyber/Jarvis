"""Labels for each setup beyond plain ORB, with how strong the evidence is behind each.

ORB stays the main strategy; these say what kind of move it might be. Strength:
  fact      something that happened (a halt, a data release)
  moderate  supported by published research, but the effect is modest
  weak      a heuristic from price and volume only
"""
from __future__ import annotations

import re

KEY_MACRO = re.compile(r"CPI|Payroll|PCE|GDP|FOMC|Fed |Powell|Unemployment|Jobless|PPI|Retail Sales|ISM", re.I)


def _lab(name, strength, why):
    return {"name": name, "strength": strength, "why": why}


def for_pick(p: dict, opt: dict | None, news: list[dict]) -> list[dict]:
    out = []
    d, gap, rvol = p.get("dir", 1), p.get("gap_atr") or 0.0, p.get("rvol") or 0.0
    info = p.get("info") or {}
    has_news = bool(info.get("headline")) or any(n.get("kind") != "halt" for n in news)
    if any(n.get("kind") == "halt" for n in news):
        out.append(_lab("Halted today", "fact",
                        "A trading halt hit this name today. Spreads widen and moves gap after halts."))
    if info.get("earnings_recent") and abs(gap) >= 1:
        if (gap > 0) == (d > 0):
            out.append(_lab("Earnings gap-and-go", "moderate",
                            f"Gapped {gap:+.1f} ATR on earnings and the first candle went the same way. "
                            "Post-earnings drift is one of the best-documented effects (Bernard & Thomas), "
                            "though most of it plays out over days, not minutes."))
        else:
            out.append(_lab("Earnings gap fade", "weak",
                            f"Gapped {gap:+.1f} ATR on earnings but the first candle went against the gap. "
                            "Fades can work intraday, but they fight post-earnings drift."))
    elif has_news and rvol >= 3:
        out.append(_lab("News momentum", "moderate",
                        f"Fresh news with {rvol:.1f}x opening volume. Moves with news behind them tend to "
                        "continue more than moves without (Chan 2003)."))
    elif abs(gap) >= 1 and not has_news and (gap > 0) != (d > 0):
        out.append(_lab("No-news gap fade", "moderate",
                        f"Gapped {gap:+.1f} ATR with no headline and the first candle went back into the gap. "
                        "Gaps without news reverse more often than gaps with news (Chan 2003)."))
    if d > 0 and gap >= 1.5 and rvol >= 5:
        out.append(_lab("Possible short squeeze", "weak",
                        f"Big gap up ({gap:+.1f} ATR) on {rvol:.1f}x volume. Live short-interest data isn't "
                        "free, so this is a guess from price and volume alone."))
    if opt:
        spot = opt.get("spot") or 0
        flip, cw, pw = opt.get("gamma_flip"), opt.get("call_wall"), opt.get("put_wall")
        if opt.get("gex_regime") == "negative" and flip and ((d > 0 and spot > flip) or (d < 0 and spot < flip)):
            out.append(_lab("Gamma tailwind", "moderate",
                            f"Dealers look short gamma (estimated from open interest) and price is on the "
                            f"{'upside' if d > 0 else 'downside'} of the {flip:g} flip, so their hedging can "
                            "add to the move (Barbon & Buraschi 2021). The estimate assumes who holds what."))
        if d > 0 and cw and spot and 0 < cw / spot - 1 < 0.012:
            out.append(_lab(f"Call wall overhead ${cw:g}", "moderate",
                            "Heavy call open interest just above can slow or cap the move, more so near expiry."))
        if d < 0 and pw and spot and 0 < 1 - pw / spot < 0.012:
            out.append(_lab(f"Put wall below ${pw:g}", "moderate",
                            "Heavy put open interest just below can slow or floor the move."))
        mp = opt.get("max_pain")
        if opt.get("dte") == 0 and mp and spot and abs(mp / spot - 1) < 0.005:
            out.append(_lab(f"Expiry pin near ${mp:g}", "moderate",
                            "On expiry day prices tend to cluster near big open-interest strikes "
                            "(Ni, Pearson & Poteshman 2005), which can stall a breakout."))
    return out


def for_day(calendar: dict, now_iso: str) -> list[dict]:
    seen, out = set(), []
    for e in (calendar or {}).get("macro", []):
        if KEY_MACRO.search(e.get("name", "")) and e["name"] not in seen:
            seen.add(e["name"])
            out.append(e)
    if not out:
        return []
    names = ", ".join(f"{e['name']} {e['ts'][11:16]}" for e in out[:3])
    return [_lab("Macro day", "fact",
                 f"Big US data today ({names} ET). Market-wide moves around the release can run over or "
                 "reverse single-stock breakouts, so expect noise near those times.")]
