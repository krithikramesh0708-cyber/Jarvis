"""Download free market data from Yahoo Finance (via yfinance) and cache it."""
from __future__ import annotations

import pickle
import warnings
from pathlib import Path

import threading

import pandas as pd
import yfinance as yf

warnings.filterwarnings("ignore")

NY = "America/New_York"
CACHE_DIR = Path(__file__).parent / "cache"
FIELDS = ["Open", "High", "Low", "Close", "Volume"]


def now_ny() -> pd.Timestamp:
    return pd.Timestamp.now(tz=NY)


def market_state(ts: pd.Timestamp | None = None) -> str:
    """'pre' before 9:30 ET, 'open' until 16:05, 'post' after. Used in cache names."""
    ts = ts or now_ny()
    minutes = ts.hour * 60 + ts.minute
    if minutes < 9 * 60 + 30:
        return "pre"
    if minutes < 16 * 60 + 5:
        return "open"
    return "post"


def _split(df: pd.DataFrame, tickers: list[str]) -> dict[str, pd.DataFrame]:
    out: dict[str, pd.DataFrame] = {}
    if df is None or df.empty:
        return out
    level0 = set(df.columns.get_level_values(0)) if isinstance(df.columns, pd.MultiIndex) else set()
    for t in tickers:
        if level0:
            if t not in level0:
                continue
            sub = df[t]
        elif len(tickers) == 1:
            sub = df
        else:
            continue
        sub = sub[FIELDS].dropna(subset=["Open", "High", "Low", "Close"])
        if not sub.empty:
            out[t] = sub.copy()
    return out


# yfinance keeps module-level state during a download; two downloads at once can corrupt it and leave one of them
# waiting forever. Every Yahoo download in the app goes through this one lock.
YF_LOCK = threading.RLock()


def _download(tickers: list[str], **kwargs) -> dict[str, pd.DataFrame]:
    with YF_LOCK:
        df = yf.download(tickers, group_by="ticker", auto_adjust=False, progress=False,
                         threads=True, timeout=20, **kwargs)
    return _split(df, tickers)


def _to_ny(df: pd.DataFrame) -> pd.DataFrame:
    idx = pd.DatetimeIndex(df.index)
    idx = idx.tz_localize("UTC") if idx.tz is None else idx
    df = df.copy()
    df.index = idx.tz_convert(NY)
    return df


def _to_dates(df: pd.DataFrame) -> pd.DataFrame:
    idx = pd.DatetimeIndex(df.index)
    if idx.tz is not None:
        idx = idx.tz_convert(NY).tz_localize(None)
    df = df.copy()
    df.index = idx.normalize().astype("datetime64[ns]")
    return df


def _cached(name: str, build):
    CACHE_DIR.mkdir(exist_ok=True)
    path = CACHE_DIR / f"{name}.pkl"
    if path.exists():
        with open(path, "rb") as f:
            return pickle.load(f)
    data = build()
    with open(path, "wb") as f:
        pickle.dump(data, f)
    return data


def get_intraday(tickers: list[str]) -> dict[str, pd.DataFrame]:
    """5-minute bars for the last 60 days (Yahoo's limit), in New York time."""
    key = f"5m_{now_ny().date()}_{market_state()}"
    raw = _cached(key, lambda: _download(tickers, period="60d", interval="5m", prepost=False))
    return {t: _to_ny(df) for t, df in raw.items()}


def merge_today(intraday: dict[str, pd.DataFrame], tickers: list[str]) -> dict[str, pd.DataFrame]:
    """Replace today's bars with a fresh download (used for the live 9:36 scan)."""
    today = now_ny().date()
    fresh = _download(tickers, period="1d", interval="5m", prepost=False)
    out = dict(intraday)
    for t, df in fresh.items():
        df = _to_ny(df)
        df = df[df.index.date == today]
        old = out.get(t)
        if old is not None:
            old = old[old.index.date != today]
            out[t] = pd.concat([old, df])
        else:
            out[t] = df
    return out


def get_daily(tickers: list[str]) -> dict[str, pd.DataFrame]:
    """Daily bars for the last year, indexed by date."""
    key = f"1d_{now_ny().date()}_{market_state()}"
    raw = _cached(key, lambda: _download(tickers, period="1y", interval="1d"))
    return {t: _to_dates(df) for t, df in raw.items()}
