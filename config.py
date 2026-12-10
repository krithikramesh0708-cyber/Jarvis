"""Settings for the ORB scanner. Change these to change what it looks for."""
from datetime import time

# Index ETFs: tight option spreads, but ORB on them alone nets to about zero
# after costs in replications, so they have to earn their rank like anything else.
INDEX_ETFS = ["SPY", "QQQ", "IWM"]

# Liquid, optionable US stocks by sector (the sector sets where a stock sits on the HUD
# radar). The scanner skips any ticker Yahoo has no data for.
SECTORS = {
    "MEGA TECH": [
        "AAPL", "MSFT", "NVDA", "AMZN", "META", "GOOGL", "TSLA", "AVGO", "NFLX", "ORCL",
    ],
    "SEMIS": [
        "AMD", "MU", "INTC", "QCOM", "ARM", "TSM", "SMCI", "MRVL", "ON", "NXPI", "TXN",
        "ADI", "LRCX", "AMAT", "KLAC", "ASML", "WDC", "STX",
    ],
    "SOFTWARE": [
        "ADBE", "CRM", "NOW", "SNOW", "SHOP", "PLTR", "CRWD", "PANW", "ZS", "NET", "DDOG",
        "OKTA", "MDB", "TEAM", "WDAY", "INTU", "TTD", "APP", "PATH", "AI", "SNPS", "CDNS",
        "UBER", "LYFT", "ABNB", "DASH", "SPOT", "PINS", "SNAP", "RBLX", "U", "ROKU", "RDDT",
        "DELL", "HPQ", "HPE", "IBM", "CSCO", "ANET",
    ],
    "HIGH BETA": [
        "COIN", "MSTR", "HOOD", "SOFI", "PYPL", "XYZ", "AFRM", "UPST", "MARA", "RIOT",
        "CLSK", "NU", "IONQ", "RGTI", "QBTS", "SOUN", "BBAI", "RKLB", "ASTS", "LUNR",
        "JOBY", "ACHR", "HIMS", "TEM", "OKLO", "SMR", "VST", "CEG", "NRG", "CVNA", "DJT",
    ],
    "CONSUMER": [
        "WMT", "TGT", "COST", "HD", "LOW", "NKE", "SBUX", "MCD", "DIS", "LULU", "ULTA",
        "DECK", "CROX", "ONON", "CELH", "CMG", "CAVA", "CHWY", "ETSY", "EBAY", "BBY", "GME",
        "AMC", "DKNG", "MGM", "WYNN", "LVS", "CZR", "KO", "PEP", "PG",
    ],
    "AUTOS": [
        "F", "GM", "RIVN", "LCID", "NIO",
    ],
    "FINANCE": [
        "JPM", "BAC", "C", "WFC", "GS", "MS", "SCHW", "V", "MA", "AXP",
    ],
    "ENERGY": [
        "XOM", "CVX", "OXY", "SLB", "COP", "FCX", "NEM", "CLF", "AA", "VALE", "ENPH",
        "FSLR", "RUN", "PLUG",
    ],
    "HEALTH": [
        "LLY", "NVO", "UNH", "PFE", "MRK", "JNJ", "ABBV", "CVS", "MRNA", "BMY", "GILD",
        "AMGN", "REGN", "VRTX", "ISRG",
    ],
    "INDUSTRIAL": [
        "BA", "CAT", "DE", "GE", "LMT", "RTX", "UPS", "FDX", "DAL", "UAL", "AAL", "LUV",
        "CCL", "RCL", "NCLH", "T", "VZ", "TMUS", "CMCSA",
    ],
    "INTL": [
        "BABA", "JD", "PDD", "BIDU", "SE", "MELI",
    ],
}
STOCKS = [t for tickers in SECTORS.values() for t in tickers]

UNIVERSE = list(dict.fromkeys(INDEX_ETFS + STOCKS))
SECTOR_OF = {t: s for s, ts in SECTORS.items() for t in ts} | {t: "INDEX" for t in INDEX_ETFS}

# Opening range: the first 5-minute bar (9:30-9:35 ET).
OR_START = time(9, 30)

# Filters, mostly from the stocks-in-play ORB study (Zarattini, Barbon & Aziz 2024).
MIN_PRICE = 5.0
MIN_AVG_DAILY_VOLUME = 1_000_000
MIN_ATR_DOLLARS = 0.50
MIN_ATR_PCT = 0.012           # skip sleepy stocks; not applied to index ETFs
MIN_RVOL = 1.0                # first-5-minute volume at least its 14-day normal
RVOL_LOOKBACK_DAYS = 14
DOJI_BODY_RATIO = 0.10        # first candle body under 10% of its range = no direction

# Trade plan, used for the alert levels and for grading past setups.
TRIGGER_DEADLINE = time(12, 0)    # a breakout after this doesn't count
EXIT_DEADLINE = time(15, 30)      # be flat by 3:30 PM
EXIT_AFTER_MIN = None             # or minutes: also exit this long after the trigger bar starts
# Time-rule test 2026-12-10 (research/time_rules.py, chosen on 2023-12..2025-12, judged on the
# last 12 months): best combo 9:45 cutoff / flat 15:30 hit 50.6% vs 50.1% now, avg R 0.048 vs
# 0.054, 3.6 vs 4.2 hits/day. Too small to beat the +2-point bar, so 12:00 / 15:30 stays.
# Shorter holds (45/60 min, flat 11:00/12:00) all lowered the hit rate.
TARGET_OR_MULTIPLE = 0.5          # target = breakout level +/- 0.5x the opening range
# Stop = middle of the opening range, so the target equals the stop distance (1:1, 1R).
# Out-of-sample research (research/): 1:1 gives the highest honest hit rate, ~50-55% for the top 5.

# Exits after target (research/regimes.py, 2026-12-10, top 10, chosen 2023-12..2025-12, judged on the
# last 12 months): selling half at 1R, moving the stop to breakeven and letting the rest run to 2R
# (or the flat time) averaged +0.064R vs +0.054R for the plain 1:1 exit out of sample (+0.079 vs
# +0.051 in sample). Hit rate is the same 50%; the gain is small and within noise, but never worse.
SCALE_OUT = True
RUNNER_R = 2.0                    # the runner's target, in R

# Options liquidity gate (live 9:35-16:00 ET only): picks whose suggested contract fails are skipped
# and the next setup moves up.
OPT_MAX_SPREAD_PCT = 0.10         # (ask - bid) / mid
OPT_IDEAL_SPREAD_PCT = 0.05
OPT_MIN_OI = 500             # open interest OR today's volume (Yahoo OI is a day old)
OPT_MAX_ASK = 3.00

HISTORY_YEARS = 3    # Alpaca history used for certainty (see history.py)

TOP_N = 10           # how many setups to show
ENRICH_N = 25        # how many top candidates get the slower earnings/options lookups
MAX_DTE_WARN = 3     # warn when the nearest option expiry is further out than this

# Score weights. Relative volume dominates because it has the strongest evidence.
W_RVOL = 1.0          # times log2(relative volume): 2x -> +1, 8x -> +3, 32x -> +5
W_BODY = 1.0          # times (candle body / range - 0.5)
W_CLOSE_LOC = 0.5     # times (how close the candle closed to its extreme - 0.5)
# Setup that held up out of sample: heavy opening volume plus a real opening range.
STRONG_RVOL = 4.0
STRONG_OR_ATR = 0.4
W_STRONG = 1.0       # added to the score when rvol >= STRONG_RVOL and or_atr > STRONG_OR_ATR
# Slight preference for names whose options trade tightest.
LIQUID_NAMES = {"SPY", "QQQ", "IWM", "NVDA", "TSLA", "AAPL", "AMD", "AMZN", "META", "MSFT", "PLTR",
                "COIN", "GOOGL", "NFLX", "AVGO", "MSTR", "SMCI", "MU", "INTC", "BA", "UBER", "SOFI"}
W_LIQUID = 0.2
W_SPY = 0.4           # +0.4 if SPY's first candle points the same way, -0.4 if opposite
WIDE_OR_ATR = 0.6     # opening range already > 60% of a normal day's range...
PENALTY_WIDE_OR = 0.5
TINY_OR_ATR = 0.05    # opening range < 5% of a normal day's range...
PENALTY_TINY_OR = 0.3

# ---- Extra strategies and budget mode (tested in research/VARIANTS.md; see strategies.py)
STRAT_EARNINGS = True     # earnings day, gap of 1+ ATR, 3x opening volume, 5-minute range, first candle's side
EARN_GAP_ATR = 1.0
EARN_MIN_RVOL = 3.0
STRAT_INDEX = True        # SPY and IWM, 30-minute range, whichever side breaks first
INDEX_LEGS = [("SPY", 30), ("IWM", 30)]
STRAT_FDA = True          # biotech 8-K (FDA decision or trial readout) + 4%+ gap: 5-minute range with the gap
FDA_MIN_GAP = 0.04
FDA_MIN_PRICE = 3.0
FDA_MIN_DOLLAR_VOL = 5e6  # 20-day average dollar volume
FDA_MAX_TICKERS = 40      # filings checked per morning
BUDGET_ON = True          # count trades against a daily budget; only budget setups get voice and phone alerts
DAILY_BUDGET = 800.0      # dollars of premium a day
MAX_TRADES = 3            # trades a day; each gets DAILY_BUDGET / MAX_TRADES
# The budget trades are the day's top MAX_TRADES setups by tested edge (strategies.top_key; research/top3.py).
