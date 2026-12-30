<div align="center">

<img src="docs/media/banner.svg" alt="Jarvis: the market opens, 200 stocks, one screen" width="100%">

<br>

**Jarvis watches about 200 stocks through the first minutes of the trading day, ranks the breakouts worth a look,<br>and tracks each one live. Ask it anything on screen, by voice or text.**

<br>

<img alt="Python" src="https://img.shields.io/badge/Python-3.9+-3776ab?logo=python&logoColor=white">
<img alt="NumPy and pandas" src="https://img.shields.io/badge/NumPy-pandas-013243?logo=numpy&logoColor=white">
<img alt="JavaScript front end" src="https://img.shields.io/badge/front%20end-JavaScript-f7df1e?logo=javascript&logoColor=black">
<img alt="Q&A by Claude" src="https://img.shields.io/badge/Q%26A-Claude-d97757">
<img alt="Alerts only" src="https://img.shields.io/badge/trades-never-5fe3ff">

<br><br>

[**How it works**](#how-it-works) · [**Does it work?**](#does-it-work) · [**Tour**](#a-tour) · [**Under the hood**](#under-the-hood) · [**Run it**](#run-it) · [**Full guide**](docs/GUIDE.md)

<br>

<img src="docs/media/deck.webp" alt="Orbiting the city of stocks, then flying into one tower to see its levels, chart and options data" width="100%">

<sub>A replay of December 9, 2026. Every tower is a stock; the tall ones are the day's top setups.</sub>

</div>

<br>

## How it works

<table>
<tr>
<td width="33%" valign="top">

### 01 · Scan
At 9:36 ET it takes each stock's **opening range**, the high and low of the first five minutes, and keeps the ones trading on unusual volume.

</td>
<td width="33%" valign="top">

### 02 · Score
Each setup gets a trigger, a stop and a target, plus a **certainty**: how often past setups with a similar score got to the target first.

</td>
<td width="33%" valign="top">

### 03 · Track
It follows every breakout minute by minute with options data and news alongside, and speaks up when something triggers. **You decide what to do.**

</td>
</tr>
</table>

<br>

## Does it work?

I tested **357 versions** of the strategy on three years of price data. Rules were chosen on the first two years, then judged on the last 12 months.

<img src="docs/media/edge.svg" alt="Average result per trade by strategy. Last 12 months: scanner +0.05R, IWM +0.11R, earnings +0.10R, FDA +0.29R" width="100%">

A small edge, not a money printer. The scanner hits its target about half the time. FDA days did best, but they're rare and hard to trade. For two of the four strategies, the last-12-month range still includes zero.

<img src="docs/media/timing.svg" alt="The average result falls from +0.059R at the breakout price to +0.033R when the alert arrives" width="100%">

Speed matters more than stock picking. Buying when the alert arrives, instead of at the breakout price, gives up almost half of the average gain.

<br>

## A tour

### Ask it anything

<img src="docs/media/ask.webp" alt="Asking why SNPS triggered and getting an answer from the live levels, volume and options data" width="100%">

Jarvis sends your question to Claude along with everything on screen, so the answer uses the actual levels, volume and options data, and says what could be wrong with the setup.

### Go inside a stock

<img src="docs/media/inside.jpg" alt="Inside SNPS: price levels on a 3D tower, a one-minute chart, and gamma by strike" width="100%">

The trigger, stop and target sit on the tower next to the options levels: expected move, implied volatility, call and put walls, and the estimated price where dealer hedging flips.

### Grade every day

<img src="docs/media/history.jpg" alt="A calendar of backtested days with hit rates by volume, range size and direction" width="100%">

Every past day is replayed with the same rules, so you can see what separates good days from bad ones.

<br>

## Under the hood

```mermaid
flowchart LR
  Y["Yahoo Finance<br/>live bars, option chains"] --> F["features.py<br/>opening range, volume, ATR"]
  A["Alpaca<br/>3 years of 5-minute bars"] --> F
  F --> O["outcomes.py<br/>target or stop first?"]
  O --> K["calibrate.py<br/>logistic fit: score to certainty"]
  F --> H["hud.py<br/>live server"]
  K --> H
  Y --> G["options_data.py<br/>IV, delta, gamma exposure"]
  G --> H
  N["news.py + runners.py<br/>headlines, halts, SEC filings"] --> H
  H <-->|server-sent events| W["web/<br/>3D dashboard"]
  W -->|question| J["jarvis.py<br/>Claude + live context"]
```

| Area | What it does |
|---|---|
| `features.py` · `outcomes.py` | Turns raw bars into setups, then replays each one to see whether it reached the target or the stop first. If one bar touches both, it counts as a loss. |
| `calibrate.py` | Logistic regression fitted with Newton's method, mapping score to win rate. The day being scanned is never in its own training data. |
| `options_data.py` | Solves for implied volatility, computes Black-Scholes delta and gamma, and estimates net dealer gamma across a range of prices. |
| `strategies.py` | Earnings gaps, SPY and IWM 30-minute ranges, and FDA news days. |
| `news.py` · `runners.py` | Merges news feeds, trading halts and SEC filings, and tags each item with its tickers. |
| `hud.py` · `web/` | A Python standard-library web server that streams updates to a JavaScript front end. |

<br>

## Run it

```bash
git clone https://github.com/krithikramesh0708-cyber/Jarvis.git
cd Jarvis
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
.venv/bin/python hud.py --replay 2026-12-09
```

Open **http://localhost:8777** and give the first scan a minute or two. No keys needed: without them it uses Yahoo's last 50 or so days, so replay a recent date. A free Alpaca account adds the full history. Questions need the Claude command-line tool, and spoken alerts use the Mac's built-in voice. The [guide](docs/GUIDE.md) covers all of it.

<details>
<summary><b>What the backtest can't tell you</b></summary>
<br>

- Results are for the stock's move. Option spreads and time decay can wipe out an edge this small.
- With 357 versions tested, some look good by chance.
- The stock list is today's, applied to the past, which flatters older results a little.
- Gamma levels are estimates from public open interest.

</details>

<br>

<div align="center"><sub>A research project by Krithik Ramesh. Not financial advice.</sub></div>
