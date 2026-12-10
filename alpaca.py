"""Alpaca's free market data: years of split-adjusted, consolidated (SIP) bars.

Free accounts can query SIP history up to 15 minutes ago. Bars are cached in
cache/alpaca/ and later runs only download what's new.

Keys come from the environment (ALPACA_API_KEY_ID, ALPACA_API_SECRET_KEY) or from a
.env file next to this script. See .env.example.
"""
from __future__ import annotations

import os
import pickle
import sys
import time as _time
from pathlib import Path

import pandas as pd
import requests

from data import FIELDS, NY, _to_dates
from features import regular_session

BASE_URL = "https://data.alpaca.markets/v2/stocks/bars"
ROOT = Path(__file__).parent
CACHE_DIR = ROOT / "cache" / "alpaca"
MIN_SECONDS_BETWEEN_REQUESTS = 60 / 180   # free plan allows 200 requests a minute
FRESHNESS_LAG = pd.Timedelta(minutes=16)  # free plan can't query the last 15 minutes of SIP
REFETCH = {"5Min": pd.Timedelta(days=1), "1Day": pd.Timedelta(days=5)}
BATCH = 50  # symbols per request when topping up the cache


class AlpacaError(RuntimeError):
    pass


def load_keys() -> tuple[str, str] | None:
    key = os.environ.get("ALPACA_API_KEY_ID")
    secret = os.environ.get("ALPACA_API_SECRET_KEY")
    env_file = ROOT / ".env"
    if (not key or not secret) and env_file.exists():
        for line in env_file.read_text().splitlines():
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            name, value = (part.strip() for part in line.split("=", 1))
            value = value.strip("'\"")
            if name == "ALPACA_API_KEY_ID" and not key:
                key = value
            elif name == "ALPACA_API_SECRET_KEY" and not secret:
                secret = value
    def real(value):  # the .env.example placeholders don't count as keys
        return bool(value) and not value.startswith("your-")

    return (key, secret) if real(key) and real(secret) else None


def _utc(ts: pd.Timestamp) -> str:
    ts = ts.tz_localize(NY) if ts.tzinfo is None else ts
    return ts.tz_convert("UTC").strftime("%Y-%m-%dT%H:%M:%SZ")


class Client:
    def __init__(self, keys: tuple[str, str]):
        self.session = requests.Session()
        self.session.headers.update({"APCA-API-KEY-ID": keys[0],
                                     "APCA-API-SECRET-KEY": keys[1]})
        self._last = 0.0

    def _get(self, params: dict) -> dict:
        for attempt in range(6):
            wait = MIN_SECONDS_BETWEEN_REQUESTS - (_time.monotonic() - self._last)
            if wait > 0:
                _time.sleep(wait)
            self._last = _time.monotonic()
            try:
                resp = self.session.get(BASE_URL, params=params, timeout=30)
            except requests.RequestException:
                _time.sleep(2 ** attempt)
                continue
            if resp.status_code == 429 or resp.status_code >= 500:
                _time.sleep(float(resp.headers.get("Retry-After", 2 ** attempt + 1)))
                continue
            if resp.status_code in (401, 403):
                raise AlpacaError(f"Alpaca refused the request ({resp.status_code}): "
                                  f"{resp.text[:200]}. Check the keys in .env.")
            resp.raise_for_status()
            return resp.json()
        raise AlpacaError("Alpaca kept failing. Try again in a few minutes.")

    def bars(self, symbols: list[str], timeframe: str, start: pd.Timestamp,
             end: pd.Timestamp) -> dict[str, pd.DataFrame]:
        params = {"symbols": ",".join(symbols), "timeframe": timeframe,
                  "start": _utc(start), "end": _utc(end), "limit": 10000,
                  "adjustment": "split", "feed": "sip", "sort": "asc"}
        rows: dict[str, list] = {}
        while True:
            page = self._get(params)
            for sym, bars in (page.get("bars") or {}).items():
                rows.setdefault(sym, []).extend(bars)
            token = page.get("next_page_token")
            if not token:
                break
            params["page_token"] = token
        return {sym: _frame(b) for sym, b in rows.items() if b}


def _frame(bars: list[dict]) -> pd.DataFrame:
    df = pd.DataFrame(bars)
    df.index = pd.DatetimeIndex(pd.to_datetime(df["t"], utc=True)).tz_convert(NY)
    df.index.name = None
    return df.rename(columns={"o": "Open", "h": "High", "l": "Low", "c": "Close",
                              "v": "Volume"})[FIELDS].astype(float)


# ---- cache -------------------------------------------------------------------------

def _path(timeframe: str, sym: str) -> Path:
    return CACHE_DIR / timeframe / f"{sym}.pkl"


def _read(timeframe: str, sym: str) -> dict | None:
    path = _path(timeframe, sym)
    if not path.exists():
        return None
    with open(path, "rb") as f:
        return pickle.load(f)


def _write(timeframe: str, sym: str, df: pd.DataFrame, start, end) -> None:
    path = _path(timeframe, sym)
    path.parent.mkdir(parents=True, exist_ok=True)
    if timeframe == "5Min" and not df.empty:
        df = regular_session(df)
    with open(path, "wb") as f:
        pickle.dump({"df": df, "start": start, "end": end}, f)


def _merge(*frames: pd.DataFrame) -> pd.DataFrame:
    frames = [f for f in frames if f is not None and not f.empty]
    if not frames:
        return pd.DataFrame(columns=FIELDS)
    df = pd.concat(frames)
    return df[~df.index.duplicated(keep="last")].sort_index()


def load(sym: str, timeframe: str) -> pd.DataFrame | None:
    cached = _read(timeframe, sym)
    return None if cached is None or cached["df"].empty else cached["df"]


def has_history(tickers: list[str] | None = None, min_share: float = 0.9) -> bool:
    """True once SPY and at least 90% of `tickers` have 5-minute history cached.

    The coverage check stops a scan from grading on a half-finished download.
    """
    if _read("5Min", "SPY") is None:
        return False
    if not tickers:
        return True
    folder = CACHE_DIR / "5Min"
    have = sum((folder / f"{t}.pkl").exists() for t in tickers)
    return have >= min_share * len(tickers)


def history_end() -> pd.Timestamp | None:
    cached = _read("5Min", "SPY")
    return None if cached is None else cached["end"]


def iter_items(tickers: list[str]):
    """(ticker, 5-minute bars, daily bars) for every cached ticker, one at a time."""
    for t in tickers:
        df5, daily = load(t, "5Min"), load(t, "1Day")
        if df5 is not None and daily is not None:
            yield t, df5, _to_dates(daily)


def update(tickers: list[str], years: float, client: Client | None = None,
           log=lambda msg: print(msg, file=sys.stderr)) -> None:
    """Download anything missing so every ticker has `years` of history up to ~now."""
    if client is None:
        keys = load_keys()
        if keys is None:
            raise AlpacaError("No Alpaca keys found. Copy .env.example to .env and fill it in.")
        client = Client(keys)
    end = pd.Timestamp.now(tz=NY) - FRESHNESS_LAG
    start = (end - pd.Timedelta(days=round(years * 365.25))).normalize()

    for timeframe in ("1Day", "5Min"):
        # Daily bars need extra lookback for the 14-day ATR at the start of the window.
        tf_start = start - pd.Timedelta(days=40) if timeframe == "1Day" else start
        stale: list[str] = []
        fresh_needed = [t for t in tickers
                        if (c := _read(timeframe, t)) is None or c["start"] > tf_start]
        for i, sym in enumerate(fresh_needed, 1):
            log(f"  {timeframe}: downloading {sym} ({i}/{len(fresh_needed)})")
            cached = _read(timeframe, sym)
            got = client.bars([sym], timeframe, tf_start,
                              cached["start"] if cached else end).get(sym)
            if cached:
                _write(timeframe, sym, _merge(got, cached["df"]), tf_start, cached["end"])
            else:
                _write(timeframe, sym, _merge(got), tf_start, end)
        stale = [t for t in tickers if (c := _read(timeframe, t)) is not None and c["end"] < end]
        for i in range(0, len(stale), BATCH):
            chunk = stale[i:i + BATCH]
            since = min(_read(timeframe, t)["end"] for t in chunk) - REFETCH[timeframe]
            log(f"  {timeframe}: topping up {len(chunk)} tickers from {since:%Y-%m-%d}")
            got = client.bars(chunk, timeframe, since, end)
            for sym in chunk:
                cached = _read(timeframe, sym)
                _write(timeframe, sym, _merge(cached["df"], got.get(sym)), cached["start"], end)
