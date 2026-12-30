# Jarvis guide

Setup, every screen, and how the scoring works. For the overview, see the [README](../README.md).

After the first 5 minutes of trading, this ranks the day's best opening range breakout setups across about 200 liquid optionable stocks plus SPY/QQQ/IWM. For each setup it gives you:

- **Ticker and direction**: calls if the first 5-minute candle closed up, puts if it closed down.
- **Certainty**: how often past setups with a similar score hit their target before their stop, once they broke out.
- **Trigger, stop and target**: the breakout level (the opening range high for calls, the low for puts), the stop (middle of the opening range) and the target (one opening-range height past the trigger, which is 2× the stop distance).
- **Why**: plain-English reasons (`+`) and warnings (`!`).

It only sends alerts. You decide what to trade and place orders yourself.

## Setup (once)

```bash
git clone https://github.com/krithikramesh0708-cyber/Jarvis.git
cd Jarvis
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
```

### Alpaca history (recommended)

Without Alpaca, certainty is based on Yahoo's last ~50 trading days, which is too little to mean much. With Alpaca's free account it uses years of history.

1. Sign up at alpaca.markets. It's free and needs no deposit.
2. In the dashboard, generate API keys for the Paper Trading account.
3. Copy `.env.example` to `.env` in this folder and paste in your two keys. Keep this file private, and never paste the keys anywhere else.
4. Download the history. The first run of 3 years takes roughly 15–25 minutes; after that, only new days are fetched.

```bash
.venv/bin/python history.py
```

For a longer window, use `--years 5`, or set `HISTORY_YEARS` in `config.py`. When you start a scan with `--wait` before the open, it tops up the history automatically.

## Running it

Start it any time before the open. It loads history and grades past setups while it waits, then scans at 9:36 ET:

```bash
.venv/bin/python scan.py --wait --notify
```

Scan right now (during market hours, after 9:36 ET):

```bash
.venv/bin/python scan.py
```

Replay a past day, including what actually happened to each setup:

```bash
.venv/bin/python scan.py --date 2026-12-08
```

Other options: `--top 5` shows fewer setups, and `--no-enrich` skips the earnings, news and option-expiry lookups to run faster. Each scan is also saved to `signals/YYYY-MM-DD.txt`.

## JARVIS dashboard

A dashboard that runs the same scan, then keeps watching. Start it any time before the open:

```bash
.venv/bin/python hud.py
```

Then open http://localhost:8777 in your browser. To watch it work on a past day at 20× speed:

```bash
.venv/bin/python hud.py --replay 2026-12-09
```

What's on the screen:

- **Setups**: the top 10 from the 9:36 scan, with live status (armed, triggered, target, stopped, expired). Arrow keys move between them.
- **Radar**: every candidate that passed the filters, grouped by sector, with higher scores nearer the center. Click a contact to focus it.
- **Focus panel**: 1-minute chart with the opening range, trigger, stop, target, call/put walls and gamma flip; the reasons and warnings; a suggested contract (delta 0.45–0.60, at most $3) with an estimate of its value at the target and the stop; and the option data (expected move, IV, estimated dealer gamma, gamma flip, max pain, walls, put/call ratios, skew, gamma by strike, unusual volume).
- **Wire**: FinancialJuice (fast macro headlines), Benzinga through Alpaca, Nasdaq trading halts, CNBC, MarketWatch, PR Newswire and the economic calendar in one feed. Headlines on your picks are tagged; click a tag to focus it.
- **Ask Jarvis**: type any question ("why did NVDA just drop?"). It answers with Claude, using everything on the screen plus web search. Press `/` to jump to it.
- **Voice**: a British voice reads the scan, triggers, targets, stops and big headlines. Press `V` or the speaker button to mute.
- **Top 3 today**: the day's three best setups across every strategy, ranked by tested edge: earnings gaps first, then the IWM and SPY 30-minute ranges, FDA/trial day-1 breakouts, then the scanner's picks. The card shows how often a daily top 3 hit in the backtest: at least one target on 81% of days, two or more on 43%, and a green day on 52%. With budget mode on (the default: $800 a day, 3 trades), only these three get voice and phone alerts, and each contract card says how many contracts fit and what limit to set before the breakout.
- **A city per strategy**: the switcher across the top of the Deck flies you between five cities. Scanner (arctic blue, every scan candidate), Earnings (gold Art Deco: today's earnings-gap setups, last week's and upcoming reports; upcoming height = the stock's usual earnings move), FDA (green helix labs: upcoming PDUFA dates and trial readouts, height = the measured odds of approval or a positive readout for that kind of event and company size), Index (slate monuments: SPY, QQQ, IWM and the sector ETFs) and News (magenta broadcast towers: small-cap catalysts, height = the chance that kind of news runs 50%+ from the open). Clicking a ticker that lives in another city flies you there.
- **News runners** (`runners.py`): reads every SEC 8-K and 6-K filed since 4 PM the day before (the press release in exhibit 99), plus Business Wire and PR Newswire. It tags each filing with the kind of catalyst (buyout, FDA approval, trial result, contract, crypto treasury, offering, reverse split...) and scores it with the model in `research/sec_types.py`, which uses the type, the price, the dollar volume and the gap. Prices come from Yahoo's pre-market bars, then the official open. Live only. Top-tier names show up in the feed (no voice) and on the Jarvis page.
- **FDA calendar**: upcoming PDUFA dates and topline readouts from SEC filings, with approval and readout rates by event type and company size, the median move on a good or bad outcome, and how often a good outcome doubled the stock. The nightly job adds the last 10 days of filings.
- **Strategy setups**: the earnings, index and FDA setups listed under the scanner's picks. The Jarvis page shows each strategy's rule and its tested hit rates. Turn them on or off, and set the budget, in Settings; changes apply at the next scan.

Option quotes come from Yahoo and can lag about 15 minutes. With the market closed they're last trades, so IV and expected move can be far off until the open. Gamma numbers are estimates from public open interest, assuming dealers are long calls and short puts; treat them as rough zones. Jarvis needs the Claude command-line tool installed and logged in (`~/.local/bin/claude`), and uses your Claude plan's usage.

## How it picks and scores setups

1. **Filters**, from the stocks-in-play ORB study (Zarattini, Barbon & Aziz 2024): price above $5, average daily volume of at least 1M, ATR of at least $0.50 and at least 1.2% of price (ETFs exempt), first-5-minute volume at or above its 14-day normal, and a first candle that isn't a doji.
2. **Score**, weights set in `config.py`:
   - Relative volume dominates: today's 9:30–9:35 volume divided by the average of the same 5 minutes over the previous 14 days. Doubling the volume adds 1 point.
   - Smaller amounts for a strong first candle and for SPY opening the same way.
   - Penalties for an opening range that is huge or tiny compared with a normal day's range.
3. **Certainty**: every filtered setup in the history is graded with the same trigger, stop and target. That's years of Alpaca data if you've downloaded it, otherwise Yahoo's last ~50 trading days. A logistic curve then maps score to the share that hit the target. The scan date itself is never used, so there is no look-ahead. Today's live bars always come from Yahoo, because Alpaca's free plan delays full-market data by 15 minutes.
4. **Extra checks for the top 25**: earnings since yesterday's close, earnings before the nearest expiry (implied volatility crush risk), the nearest option expiry and its DTE, and news headlines.

The header of every scan shows how the score did recently: the overall hit rate, the hit rate for the highest- and lowest-scoring fifths, and the hit rate for the top 10 each day. **If the highest fifth isn't beating the lowest, the ranking isn't adding anything right now, and the scan says so.**

## Limitations

- **Without Alpaca, only about 50 days of history.** Yahoo serves 5-minute bars for the last 60 days only, which is far too few to separate a real edge from luck. The scan header prints a 95% range for the top picks' true average result: if that range includes zero, the history can't tell whether the ranking works.
- **Two data sources.** History comes from Alpaca and today's bars from Yahoo. Relative volume is a ratio within each source, so the two should line up, but they aren't identical feeds.
- **Stock outcomes, not option outcomes.** Certainty says nothing about option prices, spreads or time decay. The research shows spreads alone can wipe out a small edge.
- **5-minute bars.** Within the bar where the breakout happens, it can't tell whether the stop or the breakout came first, so it judges that bar by its close. On later bars, a bar that touches both the stop and the target counts as a loss. Stops are assumed to fill at their price.
- **Yahoo data is free but unofficial.** It can be delayed, rate-limited or briefly broken. The news lookup currently fails often, so news rarely shows up. Earnings dates and option expiries work.
- **Today's universe applied to the past.** Grading history with today's ticker list slightly flatters past results (survivorship bias).

## Files

| File | What it does |
|---|---|
| `scan.py` | Runs the scan and prints and saves the results |
| `config.py` | Universe, filters, trade plan and score weights |
| `data.py` | Downloads and caches Yahoo data in `cache/` |
| `alpaca.py` | Downloads and caches years of Alpaca history in `cache/alpaca/` |
| `strategies.py` | Earnings-gap, SPY/IWM 30-minute and FDA day-1 setups, the Top 3 ranking, and the nightly earnings-date refresh |
| `history.py` | Command to download or top up the Alpaca history |
| `features.py` | Opening range, relative volume, gap, ATR and score |
| `outcomes.py` | Grades whether a setup hit its target or stop |
| `calibrate.py` | Turns the score into a certainty from past setups |
| `enrich.py` | Earnings, news and option-expiry lookups |
| `hud.py` | The JARVIS dashboard server (scan, breakout watcher, voice, wire, Jarvis) |
| `options_data.py` | Option chains, greeks, gamma levels and suggested contracts |
| `news.py` | Merges the news sources and tags headlines with tickers |
| `jarvis.py` | Sends your questions to Claude with the dashboard's live context |
| `voice.py` | Spoken alerts through the Mac's built-in voice |
| `web/` | The dashboard page |
