"""Option chains (free, from Yahoo) and the numbers built from them.

For each stock: expected move, ATM implied volatility, skew, call/put walls, max pain,
put/call ratios, unusual volume, an estimate of dealer gamma exposure (GEX) with its flip
level, and a suggested contract for a breakout. All greeks are computed here with
Black-Scholes from each contract's own price, because Yahoo's IV field is unreliable.

Gamma exposure is an ESTIMATE. It assumes dealers are long the calls and short the puts
that customers trade (the usual public convention). Nobody outside the dealers knows
their real positions, and for single stocks the estimate is noisy.

Yahoo option quotes can be delayed by up to 15 minutes.
"""
from __future__ import annotations

import threading
import time
from concurrent.futures import ThreadPoolExecutor

import numpy as np
import pandas as pd
import yfinance as yf

import config as _C

NY = "America/New_York"
RATE = 0.04                    # risk-free rate used in pricing
N_EXPIRIES = 2                 # how many of the nearest expiries to load per stock
MAX_PREMIUM = 3.00             # suggested contracts must cost at most this per share
DELTA_RANGE = (0.45, 0.60)     # research: 0.45-0.60 delta for short-dated breakout buys
MAX_SPREAD_PCT = 0.10          # skip contracts whose bid-ask spread is over 10% of mid
MIN_T_YEARS = 0.5 / (365 * 24)  # floor time-to-expiry at 30 minutes to keep gamma sane


# ---------------------------------------------------------------- Black-Scholes, vectorized

def _erf(x):
    sign = np.sign(x)
    x = np.abs(x)
    t = 1.0 / (1.0 + 0.3275911 * x)
    y = 1.0 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t
                + 0.254829592) * t * np.exp(-x * x)
    return sign * y


def _ncdf(x):
    return 0.5 * (1.0 + _erf(x / np.sqrt(2.0)))


def _npdf(x):
    return np.exp(-0.5 * x * x) / np.sqrt(2.0 * np.pi)


def bs_price(S, K, T, sig, is_call):
    sq = sig * np.sqrt(T)
    d1 = (np.log(S / K) + (RATE + 0.5 * sig * sig) * T) / sq
    d2 = d1 - sq
    disc = np.exp(-RATE * T)
    call = S * _ncdf(d1) - K * disc * _ncdf(d2)
    put = K * disc * _ncdf(-d2) - S * _ncdf(-d1)
    return np.where(is_call, call, put)


def bs_delta_gamma(S, K, T, sig, is_call):
    sq = sig * np.sqrt(T)
    d1 = (np.log(S / K) + (RATE + 0.5 * sig * sig) * T) / sq
    delta = np.where(is_call, _ncdf(d1), _ncdf(d1) - 1.0)
    gamma = _npdf(d1) / (S * sq)
    return delta, gamma


def implied_vol(price, S, K, T, is_call):
    """Bisection on every contract at once. NaN where the price is below intrinsic."""
    price, K, T, is_call = map(np.asarray, (price, K, T, is_call))
    lo = np.full(price.shape, 0.01)
    hi = np.full(price.shape, 5.0)
    for _ in range(48):
        mid = 0.5 * (lo + hi)
        too_high = bs_price(S, K, T, mid, is_call) > price
        hi = np.where(too_high, mid, hi)
        lo = np.where(too_high, lo, mid)
    iv = 0.5 * (lo + hi)
    intrinsic = np.where(is_call, np.maximum(S - K * np.exp(-RATE * T), 0),
                         np.maximum(K * np.exp(-RATE * T) - S, 0))
    bad = (price <= intrinsic + 1e-4) | (iv <= 0.011) | (iv >= 4.99) | ~np.isfinite(price)
    return np.where(bad, np.nan, iv)


# ---------------------------------------------------------------- fetching

def years_to_expiry(expiry: pd.Timestamp, now: pd.Timestamp) -> float:
    close = pd.Timestamp(expiry.date()).tz_localize(NY) + pd.Timedelta(hours=16)
    return (close - now).total_seconds() / (365 * 86400)


def fetch_chain(ticker: str, now: pd.Timestamp, n_expiries: int = N_EXPIRIES):
    """Returns (spot, chain) for the nearest unexpired expiries, or (None, None)."""
    tk = yf.Ticker(ticker)
    expiries = [pd.Timestamp(e) for e in tk.options]
    expiries = [e for e in expiries if years_to_expiry(e, now) > 0][:n_expiries]
    if not expiries:
        return None, None
    frames, spot = [], None
    for e in expiries:
        oc = tk.option_chain(e.strftime("%Y-%m-%d"))
        und = getattr(oc, "underlying", None) or {}
        spot = spot or und.get("regularMarketPrice")
        for kind, df in (("C", oc.calls), ("P", oc.puts)):
            if df is None or df.empty:
                continue
            d = pd.DataFrame({
                "contract": df["contractSymbol"], "type": kind, "expiry": e,
                "strike": df["strike"].astype(float),
                "bid": df["bid"].fillna(0.0).astype(float),
                "ask": df["ask"].fillna(0.0).astype(float),
                "last": df["lastPrice"].fillna(0.0).astype(float),
                "volume": df["volume"].fillna(0).astype(float),
                "oi": df["openInterest"].fillna(0).astype(float),
                "iv_yahoo": df["impliedVolatility"].astype(float),
            })
            frames.append(d)
    if not frames or not spot:
        return None, None
    return float(spot), pd.concat(frames, ignore_index=True)


# ---------------------------------------------------------------- analysis

def enrich_greeks(chain: pd.DataFrame, spot: float, now: pd.Timestamp) -> pd.DataFrame:
    c = chain.copy()
    c["T"] = [max(years_to_expiry(e, now), MIN_T_YEARS) for e in c["expiry"]]
    two_sided = (c["bid"] > 0) & (c["ask"] >= c["bid"])
    c["mid"] = np.where(two_sided, (c["bid"] + c["ask"]) / 2, c["last"])
    c["spread_pct"] = np.where(two_sided & (c["mid"] > 0), (c["ask"] - c["bid"]) / c["mid"],
                               np.nan)
    is_call = (c["type"] == "C").to_numpy()
    iv = implied_vol(c["mid"].to_numpy(), spot, c["strike"].to_numpy(), c["T"].to_numpy(),
                     is_call)
    fallback = c["iv_yahoo"].where((c["iv_yahoo"] > 0.03) & (c["iv_yahoo"] < 5))
    iv = pd.Series(iv, index=c.index).fillna(fallback)
    # Last resort: the median IV of that expiry, so far-from-money strikes still get greeks.
    iv = iv.fillna(iv.groupby(c["expiry"]).transform("median")).fillna(0.5)
    c["iv"] = iv.to_numpy()
    delta, gamma = bs_delta_gamma(spot, c["strike"].to_numpy(), c["T"].to_numpy(),
                                  c["iv"].to_numpy(), is_call)
    c["delta"], c["gamma"] = delta, gamma
    return c


def _gex_at(prices: np.ndarray, c: pd.DataFrame) -> np.ndarray:
    """Net dealer dollar-gamma per 1% move, at each hypothetical spot price."""
    P = prices[None, :]
    K = c["strike"].to_numpy()[:, None]
    T = c["T"].to_numpy()[:, None]
    sig = c["iv"].to_numpy()[:, None]
    sq = sig * np.sqrt(T)
    d1 = (np.log(P / K) + (RATE + 0.5 * sig * sig) * T) / sq
    gamma = _npdf(d1) / (P * sq)
    sign = np.where(c["type"].to_numpy() == "C", 1.0, -1.0)[:, None]
    oi = c["oi"].to_numpy()[:, None]
    return (sign * gamma * oi * 100 * P * P * 0.01).sum(axis=0)


def _max_pain(near: pd.DataFrame):
    strikes = np.sort(near["strike"].unique())
    if len(strikes) == 0:
        return None
    calls, puts = near[near["type"] == "C"], near[near["type"] == "P"]
    P = strikes[:, None]
    pay = ((np.maximum(P - calls["strike"].to_numpy()[None, :], 0) * calls["oi"].to_numpy()).sum(1)
           + (np.maximum(puts["strike"].to_numpy()[None, :] - P, 0) * puts["oi"].to_numpy()).sum(1))
    return float(strikes[int(np.argmin(pay))])


def _iv_near(c: pd.DataFrame, kind: str, strike: float):
    side = c[(c["type"] == kind) & c["iv"].notna()]
    if side.empty:
        return None
    return float(side.iloc[(side["strike"] - strike).abs().argsort().iloc[0]]["iv"])


def pick_contract(c: pd.DataFrame, direction: int, now: pd.Timestamp):
    """Nearest-expiry contract in the delta range that costs at most MAX_PREMIUM.

    Outside market hours Yahoo has no bid/ask, so the last trade stands in for the price
    and the result is flagged as stale.
    """
    kind = "C" if direction > 0 else "P"
    expiries = sorted(c["expiry"].unique())
    # After 2 PM on expiry day a same-day option has too little time left; use the next one.
    if expiries and years_to_expiry(expiries[0], now) < 2 / (365 * 24) and len(expiries) > 1:
        expiries = expiries[1:]
    for e in expiries:
        side = c[(c["type"] == kind) & (c["expiry"] == e)].copy()
        live = (side["bid"] > 0) & (side["ask"] >= side["bid"])
        stale = not live.any()
        side["price"] = np.where(live, side["ask"], side["last"])
        side = side[(side["price"] > 0) & (live | stale)]
        if side.empty:
            continue
        max_prem = getattr(_C, "OPT_MAX_ASK", MAX_PREMIUM)
        max_spread = getattr(_C, "OPT_MAX_SPREAD_PCT", MAX_SPREAD_PCT)
        absd = side["delta"].abs()
        ok = (absd >= DELTA_RANGE[0]) & (absd <= DELTA_RANGE[1]) & (side["price"] <= max_prem)
        if not stale:
            ok &= side["spread_pct"] <= max_spread
        if ok.any():
            pool = side[ok]
            # closest to 0.52 delta, preferring strikes that have traded today
            key = (pool["delta"].abs() - 0.52).abs() + np.where(pool["volume"] > 0, 0.0, 0.1)
            best = pool.loc[key.idxmin()]
            return _contract_dict(best, None, stale)
        near_atm = side.iloc[(absd - 0.52).abs().argsort().iloc[0]]
        why = []
        if near_atm["price"] > max_prem:
            why.append(f"a ~0.5 delta {'call' if kind == 'C' else 'put'} costs "
                       f"${near_atm['price']:.2f}, over the ${max_prem:.2f} cap")
        if not stale and near_atm["spread_pct"] > max_spread:
            why.append(f"spread is {near_atm['spread_pct']:.0%} of the price")
        return _contract_dict(near_atm, "; ".join(why) or "no contract in the delta range", stale)
    return None


def _contract_dict(row, problem, stale=False):
    kind = "Call" if row["type"] == "C" else "Put"
    return {
        "stale": bool(stale), "price": float(row["price"]),
        "contract": row["contract"], "type": row["type"],
        "expiry": f"{row['expiry']:%Y-%m-%d}", "strike": float(row["strike"]),
        "label": f"{row['expiry']:%b %-d} ${row['strike']:g} {kind}",
        "bid": float(row["bid"]), "ask": float(row["ask"]), "mid": float(row["mid"]),
        "spread_pct": None if pd.isna(row["spread_pct"]) else float(row["spread_pct"]),
        "delta": float(row["delta"]), "iv": float(row["iv"]), "oi": int(row["oi"]),
        "volume": int(row["volume"]), "T": float(row["T"]), "problem": problem,
    }


def option_value(contract: dict, spot: float, hours_later: float = 0.5) -> float:
    """What the contract would be worth at `spot`, IV unchanged, after `hours_later`."""
    T = max(contract["T"] - hours_later / (365 * 24), MIN_T_YEARS)
    return float(bs_price(spot, contract["strike"], T, contract["iv"], contract["type"] == "C"))


def analyze(ticker: str, spot: float, chain: pd.DataFrame, now: pd.Timestamp) -> dict:
    c = enrich_greeks(chain, spot, now)
    c = c[(c["strike"] > spot * 0.6) & (c["strike"] < spot * 1.4)]
    near_exp = c["expiry"].min()
    near = c[c["expiry"] == near_exp]
    calls, puts = c[c["type"] == "C"], c[c["type"] == "P"]

    atm_strike = float(near.iloc[(near["strike"] - spot).abs().argsort().iloc[0]]["strike"])
    atm = near[near["strike"] == atm_strike]
    straddle = atm["mid"].sum() if len(atm) == 2 else None
    atm_iv = atm["iv"].mean() if not atm.empty else None

    grid = np.linspace(spot * 0.88, spot * 1.12, 97)
    prof = _gex_at(grid, c)
    net_gex = float(_gex_at(np.array([spot]), c)[0])
    flip = None
    crossings = np.where(np.diff(np.sign(prof)) != 0)[0]
    if len(crossings):
        i = crossings[np.argmin(np.abs(grid[crossings] - spot))]
        x0, x1, y0, y1 = grid[i], grid[i + 1], prof[i], prof[i + 1]
        flip = float(x0 - y0 * (x1 - x0) / (y1 - y0))

    by_strike = c.assign(g=np.where(c["type"] == "C", 1, -1) * c["gamma"] * c["oi"] * 100
                         * spot * spot * 0.01)
    strikes = (by_strike.groupby(["strike", "type"])["g"].sum().unstack(fill_value=0.0)
               .reindex(columns=["C", "P"], fill_value=0.0))
    strikes = strikes[(strikes.index > spot * 0.9) & (strikes.index < spot * 1.1)]

    call_oi = calls.groupby("strike")["oi"].sum()
    put_oi = puts.groupby("strike")["oi"].sum()
    call_wall = float(call_oi.idxmax()) if len(call_oi) and call_oi.max() > 0 else None
    put_wall = float(put_oi.idxmax()) if len(put_oi) and put_oi.max() > 0 else None

    unusual = c[(c["volume"] >= 500) & (c["volume"] >= 3 * c["oi"].clip(lower=1))]
    unusual = unusual.sort_values("volume", ascending=False).head(5)

    # Skew from the second expiry when the first is same-day (0DTE skew is noisy).
    skew_src = c[c["expiry"] == sorted(c["expiry"].unique())[-1]]
    put_iv, call_iv = _iv_near(skew_src, "P", spot * 0.95), _iv_near(skew_src, "C", spot * 1.05)

    live_quotes = bool(((near["bid"] > 0) & (near["ask"] >= near["bid"])).mean() > 0.3)
    tot_c_oi, tot_p_oi = calls["oi"].sum(), puts["oi"].sum()
    tot_c_v, tot_p_v = calls["volume"].sum(), puts["volume"].sum()
    return {
        "ticker": ticker, "spot": spot, "asof": now.isoformat(), "source": "Yahoo (may lag 15 min)",
        "quotes_live": live_quotes,
        "expiry": f"{near_exp:%Y-%m-%d}",
        "dte": int(np.busday_count(now.date(), near_exp.date())),
        "expiries": [f"{e:%Y-%m-%d}" for e in sorted(c["expiry"].unique())],
        "atm_strike": atm_strike,
        "atm_iv": None if atm_iv is None or pd.isna(atm_iv) else float(atm_iv),
        "expected_move": None if straddle is None else float(straddle),
        "expected_move_pct": None if straddle is None else float(straddle / spot),
        "call_wall": call_wall, "put_wall": put_wall,
        "max_pain": _max_pain(near),
        "pcr_oi": float(tot_p_oi / tot_c_oi) if tot_c_oi else None,
        "pcr_vol": float(tot_p_v / tot_c_v) if tot_c_v else None,
        "call_volume": int(tot_c_v), "put_volume": int(tot_p_v),
        "net_gex": net_gex, "gamma_flip": flip,
        "gex_regime": "positive" if net_gex > 0 else "negative",
        "skew": None if put_iv is None or call_iv is None else float(put_iv - call_iv),
        "unusual": [{"label": f"{r['expiry']:%-m/%-d} ${r['strike']:g}{r['type']}",
                     "volume": int(r["volume"]), "oi": int(r["oi"]), "mid": float(r["mid"])}
                    for _, r in unusual.iterrows()],
        "gex_strikes": [{"strike": float(k), "call": float(v["C"]), "put": float(v["P"])}
                        for k, v in strikes.iterrows()],
        "gex_profile": {"prices": [round(float(x), 2) for x in grid[::4]],
                        "gex": [float(y) for y in prof[::4]]},
        "suggested": {"C": pick_contract(c, 1, now), "P": pick_contract(c, -1, now)},
    }


# ---------------------------------------------------------------- the book

class OptionsBook:
    """Keeps option analytics for many stocks fresh without hammering Yahoo.

    Open interest only changes once a day, so a full sweep runs once; after that only
    the stocks you're looking at refresh often (focus every 60s, picks every 2 min,
    everything else every 30 min).
    """

    def __init__(self, on_update=None, workers: int = 4):
        self.data: dict[str, dict] = {}
        self.fetched: dict[str, float] = {}
        self.errors: dict[str, str] = {}
        self.lock = threading.Lock()
        self.on_update = on_update
        self.pool = ThreadPoolExecutor(max_workers=workers)
        self.focus: str | None = None
        self.picks: list[str] = []
        self.universe: list[str] = []
        self.in_flight: set[str] = set()

    def get(self, ticker: str):
        with self.lock:
            return self.data.get(ticker)

    def refresh(self, ticker: str, now: pd.Timestamp | None = None) -> dict | None:
        now = now or pd.Timestamp.now(tz=NY)
        try:
            spot, chain = fetch_chain(ticker, now)
            if chain is None:
                raise ValueError("no listed options")
            summary = analyze(ticker, spot, chain, now)
        except Exception as e:  # Yahoo hiccups shouldn't kill the dashboard
            with self.lock:
                self.errors[ticker] = str(e)[:120]
                self.fetched[ticker] = time.time()
                self.in_flight.discard(ticker)
            return None
        with self.lock:
            self.data[ticker] = summary
            self.fetched[ticker] = time.time()
            self.errors.pop(ticker, None)
            self.in_flight.discard(ticker)
        if self.on_update:
            self.on_update(ticker, summary)
        return summary

    def _due(self, ticker: str) -> bool:
        age = time.time() - self.fetched.get(ticker, 0)
        if ticker == self.focus:
            return age > 60
        if ticker in self.picks:
            return age > 120
        return age > 1800

    def schedule(self, max_in_flight: int = 6) -> int:
        """Queue whatever is due, focus first. Returns how many were queued.

        Only a few requests are in flight at once, so the focus and the picks never wait
        behind a full-universe sweep.
        """
        order = ([self.focus] if self.focus else []) + self.picks + self.universe
        queued = 0
        for t in dict.fromkeys(x for x in order if x):
            with self.lock:
                if len(self.in_flight) >= max_in_flight:
                    break
                if t in self.in_flight or not self._due(t):
                    continue
                self.in_flight.add(t)
            self.pool.submit(self.refresh, t)
            queued += 1
        return queued

    def run_forever(self, stop: threading.Event, every: float = 1.0):
        while not stop.is_set():
            self.schedule()
            stop.wait(every)
