"""Slower per-ticker lookups for the top candidates: earnings, news and option expiries."""
from __future__ import annotations

import numpy as np
import pandas as pd
import yfinance as yf

NY = "America/New_York"


def _news_item(item: dict):
    content = item.get("content", item)
    title = content.get("title")
    pub = content.get("pubDate") or content.get("displayTime")
    if pub:
        ts = pd.Timestamp(pub)
    elif item.get("providerPublishTime"):
        ts = pd.Timestamp(item["providerPublishTime"], unit="s")
    else:
        return title, None
    ts = ts.tz_localize("UTC") if ts.tzinfo is None else ts
    return title, ts.tz_convert(NY)


def lookup(ticker: str, scan_date: pd.Timestamp, since: pd.Timestamp,
           live: bool) -> dict:
    """since = prior trading day's 4 PM close; cutoff = 9:35 on the scan date."""
    info = {"headline": None, "earnings_recent": False, "earnings_soon": None,
            "expiry": None, "dte": None, "has_options": None}
    cutoff = (scan_date + pd.Timedelta(hours=9, minutes=35)).tz_localize(NY)
    tk = yf.Ticker(ticker)

    # Option expiries only reflect today's listings, so skip them when replaying old days.
    if live:
        try:
            expiries = [pd.Timestamp(e) for e in tk.options]
            future = [e for e in expiries if e >= scan_date]
            info["has_options"] = bool(future)
            if future:
                info["expiry"] = future[0]
                info["dte"] = int(np.busday_count(scan_date.date(), future[0].date()))
        except Exception:
            pass

    try:
        dates = tk.get_earnings_dates(limit=8)
        if dates is not None and not dates.empty:
            for ts in pd.DatetimeIndex(dates.index):
                ts = ts.tz_localize(NY) if ts.tzinfo is None else ts.tz_convert(NY)
                if since <= ts <= cutoff:
                    info["earnings_recent"] = True
                elif ts > cutoff and info["expiry"] is not None:
                    if ts.tz_localize(None).normalize() <= info["expiry"]:
                        info["earnings_soon"] = ts
    except Exception:
        pass

    try:
        for item in tk.get_news(count=10) or []:
            title, ts = _news_item(item)
            if title and ts is not None and since <= ts <= cutoff:
                info["headline"] = title
                break
    except Exception:
        pass  # Yahoo's news endpoint is flaky; the scan works without it.
    return info
