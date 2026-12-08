"""Turn the score into a 'certainty': how often similar past setups hit their target."""
from __future__ import annotations

import numpy as np
import pandas as pd

import features as F
from outcomes import TRIGGERED, simulate


def grade(items, spy_dir: pd.Series, keep_date: pd.Timestamp | None = None):
    """Score and grade every filtered setup, one ticker at a time.

    items yields (ticker, 5-minute bars, daily bars). Returns (setups, seen), where seen is
    how many tickers had data on keep_date (before filtering).
    """
    frames, seen = [], 0
    for ticker, df5, daily in items:
        if df5 is None or daily is None or df5.empty or daily.empty:
            continue
        f = F.ticker_features(ticker, df5, daily, spy_dir)
        if f.empty:
            continue
        if keep_date is not None and keep_date in f.index:
            seen += 1
        f = f[F.passes_filters(f)]
        if f.empty:
            continue
        f = F.add_levels(f)
        f["score"] = F.score(f)
        session = F.regular_session(df5)
        wanted = set(f.index)
        by_day = {pd.Timestamp(d): g for d, g in session.groupby(session.index.date)
                  if pd.Timestamp(d) in wanted}
        graded = [simulate(by_day.get(d), r.direction, r.entry, r.stop, r.target)
                  for d, r in f.iterrows()]
        f["result"] = [g[0] for g in graded]
        f["r"] = [g[1] for g in graded]
        frames.append(f)
    return (pd.concat(frames) if frames else pd.DataFrame()), seen


def _fit_logistic(x: np.ndarray, y: np.ndarray, iters: int = 50) -> np.ndarray:
    """P(win) = 1 / (1 + exp(-(a + b*score))), fit by Newton's method with a tiny ridge."""
    X = np.column_stack([np.ones_like(x), x])
    w = np.zeros(2)
    for _ in range(iters):
        p = 1.0 / (1.0 + np.exp(-X @ w))
        hess = X.T @ (X * (p * (1 - p))[:, None]) + 1e-3 * np.eye(2)
        grad = X.T @ (y - p) - 1e-3 * w
        step = np.linalg.solve(hess, grad)
        w += step
        if np.abs(step).max() < 1e-8:
            break
    return w


def _summary(g: pd.DataFrame) -> dict:
    return {"n": len(g), "win": float((g["result"] == "win").mean()),
            "avg_r": float(g["r"].mean())}


def fit(hist: pd.DataFrame, top_n: int) -> dict | None:
    if hist.empty:
        return None
    trig = hist[hist["result"].isin(TRIGGERED)]
    if len(trig) < 50:
        return None
    x = trig["score"].to_numpy(float)
    y = (trig["result"] == "win").to_numpy(float)
    w = _fit_logistic(x, y)

    fifth = pd.qcut(trig["score"].rank(method="first"), 5, labels=False)
    fifths = [_summary(g) for _, g in trig.groupby(fifth)]

    rank = hist.groupby(level=0)["score"].rank(ascending=False, method="first")
    top = hist[(rank <= top_n) & hist["result"].isin(TRIGGERED)]
    top_daily = top.groupby(level=0)["r"].mean()
    return {
        "w": w,
        "start": hist.index.min(),
        "end": hist.index.max(),
        "days": hist.index.nunique(),
        "setups": len(hist),
        "triggered": len(trig),
        "base_rate": float(y.mean()),
        "avg_r": float(trig["r"].mean()),
        "fifths": fifths,
        "top_n": top_n,
        "top": _summary(top) if len(top) else None,
        # Standard error of the top-N daily average, to show how much is noise.
        "top_se": float(top_daily.std() / np.sqrt(len(top_daily))) if len(top_daily) > 1 else None,
    }


def certainty(cal: dict, scores: pd.Series) -> pd.Series:
    a, b = cal["w"]
    return 1.0 / (1.0 + np.exp(-(a + b * scores)))
