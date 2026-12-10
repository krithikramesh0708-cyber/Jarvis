"""Grade a setup: did it break out, and did it hit the target before the stop?"""
from __future__ import annotations

import pandas as pd

import config as C

TRIGGERED = ("win", "loss", "timeout")


def exit_time(trigger_bar: pd.Timestamp):
    """When a trade that triggered in the bar starting at trigger_bar has to be flat."""
    if not C.EXIT_AFTER_MIN:
        return C.EXIT_DEADLINE
    return min(C.EXIT_DEADLINE, (trigger_bar + pd.Timedelta(minutes=C.EXIT_AFTER_MIN)).time())


def simulate(day: pd.DataFrame | None, direction: int, entry: float, stop: float,
             target: float) -> tuple[str, float]:
    """Walk the 5-minute bars after 9:35. Returns (result, R multiple).

    R is the distance from the breakout level to the stop: a win is +2R, a stop-out is -1R.
    Assumes the stop fills at its price (real fills can be worse).
    """
    risk = abs(entry - stop)
    if day is None or day.empty or risk <= 0:
        return "skip", 0.0
    bars = day[day.index.time > C.OR_START]
    times = bars.index.time
    high, low, close = (bars["High"].to_numpy(), bars["Low"].to_numpy(),
                        bars["Close"].to_numpy())
    up = direction > 0
    triggered = False
    last_close = None
    exit_at = C.EXIT_DEADLINE
    for i in range(len(bars)):
        t = times[i]
        if not triggered:
            if t >= C.TRIGGER_DEADLINE:
                return "no_trigger", 0.0
            if not (high[i] > entry if up else low[i] < entry):
                continue
            triggered = True
            exit_at = exit_time(bars.index[i])
            # 5-minute bars can't show whether the stop or the breakout came first
            # inside the trigger bar, so judge that bar by where it closed.
            if (close[i] <= stop) if up else (close[i] >= stop):
                return "loss", -1.0
            if (close[i] >= target) if up else (close[i] <= target):
                return "win", abs(target - entry) / risk
            last_close = close[i]
            continue
        if t >= exit_at:
            break
        # If a bar touches both, assume the stop came first (the cautious choice).
        if (low[i] <= stop) if up else (high[i] >= stop):
            return "loss", -1.0
        if (high[i] >= target) if up else (low[i] <= target):
            return "win", abs(target - entry) / risk
        last_close = close[i]
    if not triggered:
        return "no_trigger", 0.0
    r = (last_close - entry) / risk if up else (entry - last_close) / risk
    return "timeout", float(r)
