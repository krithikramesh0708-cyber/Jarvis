"""Turn raw bars into the numbers the scanner ranks on."""
from __future__ import annotations

from datetime import time

import numpy as np
import pandas as pd

import config as C


def regular_session(df5: pd.DataFrame) -> pd.DataFrame:
    t = df5.index.time
    return df5[(t >= time(9, 30)) & (t < time(16, 0))]


def first_bars(df5: pd.DataFrame) -> pd.DataFrame:
    """The 9:30-9:35 bar for each day, indexed by date."""
    s = regular_session(df5)
    fb = s[s.index.time == C.OR_START].copy()
    fb.index = pd.to_datetime(fb.index.date).astype("datetime64[ns]")
    fb.index.name = "date"
    return fb[~fb.index.duplicated(keep="last")]


def candle_direction(fb: pd.DataFrame):
    """+1 if the first candle closed up, -1 if down, 0 if it's a doji."""
    rng = fb["High"] - fb["Low"]
    body = fb["Close"] - fb["Open"]
    ratio = (body.abs() / rng.replace(0, np.nan)).fillna(0.0)
    direction = np.sign(body).astype(int)
    direction[ratio < C.DOJI_BODY_RATIO] = 0
    return direction, ratio, rng


def daily_features(daily: pd.DataFrame) -> pd.DataFrame:
    """Row for day X holds values known at X's close (ATR, average volume, close)."""
    prev_close = daily["Close"].shift(1)
    true_range = pd.concat([
        daily["High"] - daily["Low"],
        (daily["High"] - prev_close).abs(),
        (daily["Low"] - prev_close).abs(),
    ], axis=1).max(axis=1)
    out = pd.DataFrame({
        "prev_close": daily["Close"],
        "atr": true_range.rolling(14, min_periods=10).mean(),
        "avg_vol": daily["Volume"].rolling(14, min_periods=10).mean(),
    })
    out.index.name = "date"
    return out.dropna()


def ticker_features(ticker: str, df5: pd.DataFrame, daily: pd.DataFrame,
                    spy_dir: pd.Series) -> pd.DataFrame:
    """One row per day: everything we know about this ticker at 9:35."""
    fb = first_bars(df5)
    dfeat = daily_features(daily)
    if len(fb) < 2 or dfeat.empty:
        return pd.DataFrame()

    direction, body_ratio, rng = candle_direction(fb)
    f = pd.DataFrame(index=fb.index)
    f["ticker"] = ticker
    f["o"], f["h"], f["l"], f["c"], f["v"] = (fb["Open"], fb["High"], fb["Low"],
                                              fb["Close"], fb["Volume"])
    # Relative volume: today's first 5 minutes vs the same 5 minutes on prior days only.
    baseline = fb["Volume"].shift(1).rolling(C.RVOL_LOOKBACK_DAYS, min_periods=10).mean()
    f["rvol"] = fb["Volume"] / baseline
    f["direction"] = direction
    f["body_ratio"] = body_ratio
    safe = rng.replace(0, np.nan)
    f["close_loc"] = np.where(direction > 0, (fb["Close"] - fb["Low"]) / safe,
                              (fb["High"] - fb["Close"]) / safe)
    f["or_range"] = rng

    # Daily stats as of the prior close (never today's bar).
    merged = pd.merge_asof(f[[]].reset_index(), dfeat.reset_index(), on="date",
                           direction="backward", allow_exact_matches=False)
    for col in ("prev_close", "atr", "avg_vol"):
        f[col] = merged[col].to_numpy()

    f["gap_atr"] = (f["o"] - f["prev_close"]) / f["atr"]
    f["or_atr"] = f["or_range"] / f["atr"]
    f["atr_pct"] = f["atr"] / f["prev_close"]
    f["spy_dir"] = spy_dir.reindex(f.index).fillna(0).astype(int).to_numpy()
    f["spy_align"] = f["direction"] * f["spy_dir"]
    return f


def passes_filters(f: pd.DataFrame) -> pd.Series:
    is_etf = f["ticker"].isin(C.INDEX_ETFS)
    return (
        (f["direction"] != 0)
        & f["rvol"].notna() & f["atr"].notna()
        & (f["o"] >= C.MIN_PRICE)
        & (f["avg_vol"] >= C.MIN_AVG_DAILY_VOLUME)
        & (f["atr"] >= C.MIN_ATR_DOLLARS)
        & ((f["atr_pct"] >= C.MIN_ATR_PCT) | is_etf)
        & (f["rvol"] >= C.MIN_RVOL)
        & (f["or_range"] > 0)
    )


def score(f: pd.DataFrame) -> pd.Series:
    s = C.W_RVOL * np.clip(np.log2(f["rvol"]), -2, 5)
    s += C.W_BODY * (f["body_ratio"] - 0.5)
    s += C.W_CLOSE_LOC * (f["close_loc"].fillna(0.5) - 0.5)
    s += C.W_SPY * f["spy_align"]
    s -= C.PENALTY_WIDE_OR * (f["or_atr"] > C.WIDE_OR_ATR)
    s -= C.PENALTY_TINY_OR * (f["or_atr"] < C.TINY_OR_ATR)
    s += C.W_STRONG * ((f["rvol"] >= C.STRONG_RVOL) & (f["or_atr"] > C.STRONG_OR_ATR))
    if "ticker" in f:
        s += C.W_LIQUID * f["ticker"].isin(C.LIQUID_NAMES)
    return s


def add_levels(f: pd.DataFrame) -> pd.DataFrame:
    """Breakout trigger, stop (range midpoint) and target (1x range past the trigger)."""
    f = f.copy()
    up = f["direction"] > 0
    move = C.TARGET_OR_MULTIPLE * f["or_range"]
    f["entry"] = np.where(up, f["h"], f["l"])
    f["stop"] = (f["h"] + f["l"]) / 2
    f["target"] = np.where(up, f["h"] + move, f["l"] - move)
    return f


def spy_direction(intraday: dict[str, pd.DataFrame]) -> pd.Series:
    if "SPY" not in intraday:
        return pd.Series(dtype=int)
    direction, _, _ = candle_direction(first_bars(intraday["SPY"]))
    return direction
