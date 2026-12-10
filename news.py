"""Free live news wire: squawk headlines, market news, press releases, halts, macro data.

Sources (all free, polled):
  FinancialJuice  squawk-style market headlines, usually within seconds   every 10s
                  (its public Telegram page; its RSS feed every 90s as a backup)
  Alpaca/Benzinga company news tagged with tickers (needs Alpaca keys)    every 15s
  Nasdaq halts    trading halts and resumptions                           every 20s
  Nasdaq calendar US economic releases (actual vs expected)               every 2 min
  CNBC, MarketWatch  broader market news                                  every 60s
  PR Newswire     company press releases (kept only if they name a stock we track)

Each headline is tagged with the tickers it mentions and a level:
  alert  mentions one of today's picks, a halt in our universe, or a big macro keyword
  watch  mentions any stock we track
  info   everything else
"""
from __future__ import annotations

import hashlib
import html as htmllib
import json
import re
import threading
import time
from collections import deque
from pathlib import Path

import pandas as pd
import requests

import alpaca
import config as C

NY = "America/New_York"
CACHE = Path(__file__).parent / "cache"
BROWSER = {"User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
                         "(KHTML, like Gecko) Chrome/124.0 Safari/537.36"}
NASDAQ = dict(BROWSER, Accept="application/json, text/plain, */*",
              Origin="https://www.nasdaq.com", Referer="https://www.nasdaq.com/")

MACRO_WORDS = re.compile(
    r"\b(FED|FOMC|POWELL|RATE (CUT|HIKE|DECISION)|CPI|PCE|PPI|PAYROLLS?|NFP|NONFARM|JOBLESS|"
    r"UNEMPLOYMENT|GDP|TARIFFS?|SANCTIONS?|BREAKING|RECESSION|DEFAULT|SHUTDOWN|TREASURY|"
    r"YIELDS?|OPEC|STRIKES?|EXPLOSION|INVADE|INVASION|CEASEFIRE|TRUMP)\b", re.I)

# Hand-made aliases for names that are generic words or that headlines shorten.
ALIASES = {
    "GOOGL": ["Google", "Alphabet", "YouTube", "Waymo"], "META": ["Meta", "Facebook", "Instagram"],
    "XYZ": ["Block Inc", "Cash App"], "SMCI": ["Super Micro", "Supermicro"],
    "LLY": ["Eli Lilly", "Lilly"], "JNJ": ["Johnson & Johnson", "J&J"],
    "JPM": ["JPMorgan", "JP Morgan"], "GS": ["Goldman"], "MS": ["Morgan Stanley"],
    "BAC": ["Bank of America", "BofA"], "WFC": ["Wells Fargo"], "C": ["Citigroup", "Citi"],
    "T": ["AT&T"], "TSM": ["TSMC", "Taiwan Semiconductor"], "BABA": ["Alibaba"],
    "PDD": ["Temu", "Pinduoduo"], "DJT": ["Trump Media"], "MSTR": ["MicroStrategy", "Strategy Inc"],
    "HOOD": ["Robinhood"], "COIN": ["Coinbase"], "DAL": ["Delta Air"], "UAL": ["United Airlines"],
    "AAL": ["American Airlines"], "LUV": ["Southwest Airlines"], "TGT": ["Target Corp"],
    "ARM": ["Arm Holdings"], "AFRM": ["Affirm Holdings"], "RKLB": ["Rocket Lab"],
    "ACHR": ["Archer Aviation"], "SE": ["Sea Ltd", "Sea Limited", "Shopee"],
    "U": ["Unity Software"], "SNAP": ["Snap Inc", "Snapchat"], "NVO": ["Novo Nordisk"],
    "BMY": ["Bristol Myers", "Bristol-Myers"], "TXN": ["Texas Instruments"],
    "WDC": ["Western Digital"], "ADI": ["Analog Devices"], "AMAT": ["Applied Materials"],
    "LRCX": ["Lam Research"], "SCHW": ["Schwab"], "LVS": ["Las Vegas Sands"],
    "MARA": ["MARA Holdings", "Marathon Digital"], "XOM": ["Exxon"], "CVX": ["Chevron"],
    "MCD": ["McDonald's"], "LOW": ["Lowe's"], "NOW": ["ServiceNow"], "GM": ["General Motors"],
    "GE": ["GE Aerospace"], "UNH": ["UnitedHealth"], "F": ["Ford"], "NVDA": ["Nvidia"],
    "AMD": ["AMD"], "SPY": ["S&P 500"], "QQQ": ["Nasdaq 100", "Nasdaq-100"],
    "IWM": ["Russell 2000"], "IBM": ["IBM"], "KLAC": ["KLA"], "HPQ": ["HP Inc"],
    "TTD": ["Trade Desk"], "CSCO": ["Cisco"], "LUNR": ["Intuitive Machines"],
    "ISRG": ["Intuitive Surgical"], "HD": ["Home Depot"], "BBY": ["Best Buy"],
    "FSLR": ["First Solar"], "PLUG": ["Plug Power"], "RCL": ["Royal Caribbean"],
    "NCLH": ["Norwegian Cruise"], "ONON": ["On Holding"], "PANW": ["Palo Alto Networks"],
    "ON": ["onsemi", "ON Semiconductor"], "DIS": ["Disney"], "PG": ["Procter & Gamble", "P&G"],
    "KO": ["Coca-Cola"], "CMCSA": ["Comcast"], "TMUS": ["T-Mobile"], "VZ": ["Verizon"],
    "UPS": ["UPS"], "TSLA": ["Tesla", "Musk"], "AAPL": ["Apple"], "AMZN": ["Amazon"],
    "MSFT": ["Microsoft"], "AVGO": ["Broadcom"], "NFLX": ["Netflix"], "ORCL": ["Oracle"],
}
GENERIC_FIRST = {
    "american", "united", "general", "first", "bank", "international", "new", "global",
    "national", "royal", "advanced", "applied", "analog", "texas", "western", "lam", "on",
    "the", "morgan", "charles", "wells", "eli", "johnson", "bristol", "block", "target",
    "delta", "arm", "affirm", "rocket", "archer", "sea", "unity", "snap", "las", "norwegian",
    "energy", "super", "intuitive", "palo", "southwest", "nu", "c3.ai", "trump", "home",
    "taiwan", "best", "walt", "procter", "plug", "the", "on", "sun", "solar",
}
SUFFIXES = re.compile(
    r"\b(Common Stock|Ordinary Shares|American Depositary Shares?|Depositary Shares?|ADS|"
    r"Class [A-C]|Inc\.?|Incorporated|Corporation|Corp\.?|Company|Co\.|Holdings?|Ltd\.?|"
    r"Limited|plc|N\.V\.|S\.A\.|SE|AG|Group|Technologies|Platforms|Series [A-C])\b", re.I)


def _ts(value) -> pd.Timestamp:
    ts = pd.Timestamp(str(value)) if not isinstance(value, pd.Timestamp) else value
    ts = ts.tz_localize("UTC") if ts.tzinfo is None else ts
    return ts.tz_convert(NY)


def _clean(text: str) -> str:
    text = htmllib.unescape(re.sub(r"<[^>]+>", " ", text or ""))
    return re.sub(r"\s+", " ", text).strip()


def load_names() -> dict[str, str]:
    """Company names for every US stock (Nasdaq's free screener), cached for a week."""
    CACHE.mkdir(exist_ok=True)
    path = CACHE / "names.json"
    if path.exists() and time.time() - path.stat().st_mtime < 7 * 86400:
        return json.loads(path.read_text())
    try:
        r = requests.get("https://api.nasdaq.com/api/screener/stocks?tableonly=true&limit=10000"
                         "&download=true", headers=NASDAQ, timeout=30)
        rows = r.json()["data"]["rows"]
        names = {x["symbol"].strip(): x["name"].strip() for x in rows if x.get("symbol")}
        path.write_text(json.dumps(names))
        return names
    except Exception:
        return json.loads(path.read_text()) if path.exists() else {}


class Tagger:
    """Finds which tracked stocks a headline is about."""

    def __init__(self, tickers: list[str], names: dict[str, str]):
        self.tickers = set(tickers)
        patterns, caps = [], []
        for t in tickers:
            aliases = list(ALIASES.get(t, []))
            name = SUFFIXES.sub("", names.get(t, "")).strip(" ,.-")
            name = re.sub(r"\s+", " ", name)
            if name and len(name) >= 4 and name.lower() not in GENERIC_FIRST:
                aliases.append(name)
                first = name.split()[0]
                if len(first) >= 4 and first.lower() not in GENERIC_FIRST:
                    aliases.append(first)
            for a in dict.fromkeys(aliases):
                # One-word names must be capitalized (headlines capitalize company names),
                # so "target price" or "best in class" don't match Target or Best Buy.
                flags = 0 if " " not in a else re.I
                body = r"(?<![\w$])" + re.escape(a) + r"(?:'s)?(?!\w)"
                patterns.append((re.compile(body, flags), t))
                caps.append((re.compile(body, re.I), t))
        self.patterns = patterns
        self.caps_patterns = caps
        self.cashtag = re.compile(r"(?:\$|\b(?:NASDAQ|NYSE|NYSE American|Nasdaq|NYSEArca)\s*:\s*)"
                                  r"([A-Z]{1,5})\b")

    def tag(self, text: str) -> list[str]:
        found = [m for m in self.cashtag.findall(text) if m in self.tickers]
        letters = [ch for ch in text if ch.isalpha()]
        shouting = letters and sum(ch.isupper() for ch in letters) / len(letters) > 0.7
        found += [t for rx, t in (self.caps_patterns if shouting else self.patterns)
                  if rx.search(text)]
        return list(dict.fromkeys(found))


class Wire:
    def __init__(self, tickers: list[str], on_item=None, maxlen: int = 400):
        self.items: deque = deque(maxlen=maxlen)
        self.seen: set[str] = set()
        self.lock = threading.Lock()
        self.on_item = on_item
        self.names = load_names()
        self.tagger = Tagger(tickers, self.names)
        self.picks: set[str] = set()
        self.universe = set(tickers)
        self.status: dict[str, str] = {}
        self.calendar = {"macro": [], "earnings": []}
        self._macro_actuals: dict[str, str] = {}
        self.session = requests.Session()
        self.session.headers.update(BROWSER)

    # ---------------------------------------------------------------- items

    def add(self, src: str, headline: str, ts, url: str | None = None, kind: str = "news",
            tickers: list[str] | None = None, uid: str | None = None, backlog: bool = False,
            level: str | None = None, extra: dict | None = None) -> dict | None:
        headline = _clean(headline)
        if not headline:
            return None
        uid = uid or hashlib.md5(f"{src}|{headline}".encode()).hexdigest()
        with self.lock:
            if uid in self.seen:
                return None
            self.seen.add(uid)
        tags = list(dict.fromkeys((tickers or []) + self.tagger.tag(headline)))
        if level is None:
            if any(t in self.picks for t in tags) or (kind == "halt" and tags):
                level = "alert"
            elif kind == "news" and MACRO_WORDS.search(headline) and src in ("FinancialJuice",
                                                                              "CNBC", "MarketWatch"):
                us_data = re.search(r"\b(US|U\.S\.)\b.*\b(CPI|PPI|PCE|PAYROLLS?|NFP|NONFARM|"
                                    r"JOBLESS|GDP|RETAIL SALES|UNEMPLOYMENT)\b", headline, re.I)
                big = re.search(r"\b(FED|FOMC|POWELL|BREAKING|TARIFFS?)\b", headline, re.I)
                level = "alert" if (us_data or big) else "watch"
            elif tags:
                level = "watch"
            else:
                level = "info"
        item = {"id": uid, "ts": _ts(ts).isoformat(), "src": src, "headline": headline,
                "url": url, "tickers": tags, "kind": kind, "level": level, "backlog": backlog}
        if extra:
            item.update(extra)
        with self.lock:
            self.items.append(item)
        if self.on_item:
            self.on_item(item)
        return item

    def recent(self, n: int = 60, ticker: str | None = None) -> list[dict]:
        with self.lock:
            items = list(self.items)
        items.sort(key=lambda x: x["ts"])
        if ticker:
            items = [i for i in items if ticker in i["tickers"]]
        return items[-n:]

    # ---------------------------------------------------------------- sources

    def _rss(self, url: str):
        r = self.session.get(url, timeout=15)
        r.raise_for_status()
        out = []
        for block in re.findall(r"<item>(.*?)</item>", r.text, re.S):
            def field(name):
                m = re.search(rf"<{name}[^>]*>(?:<!\[CDATA\[)?(.*?)(?:\]\]>)?</{name}>", block, re.S)
                return m.group(1).strip() if m else ""
            out.append({"title": field("title"), "date": field("pubDate"), "link": field("link"),
                        "guid": field("guid"), "desc": field("description")})
        return out

    @staticmethod
    def _fj_uid(title: str) -> str:
        return "fj:" + re.sub(r"[^A-Z0-9]", "", title.upper())[:120]

    def poll_financialjuice(self, backlog=False):
        for it in reversed(self._rss("https://www.financialjuice.com/feed.ashx?xy=rss")):
            title = re.sub(r"^FinancialJuice:\s*", "", it["title"])
            self.add("FinancialJuice", title, it["date"] or pd.Timestamp.now(tz=NY),
                     it["link"] or None, uid=self._fj_uid(title), backlog=backlog)

    def poll_fj_telegram(self, backlog=False):
        """FinancialJuice's public Telegram page: the same squawk headlines, in caps."""
        from lxml import html as lhtml
        r = self.session.get("https://t.me/s/FinancialJuice", timeout=15)
        r.raise_for_status()
        doc = lhtml.fromstring(r.content)
        for m in doc.xpath('//div[contains(concat(" ", normalize-space(@class), " "), '
                           '" tgme_widget_message ")]'):
            body = m.xpath('.//div[contains(@class, "tgme_widget_message_text")]')
            when = m.xpath('.//time/@datetime')
            if not body or not when:
                continue
            text = body[0].text_content().strip()
            important = text.startswith("\u2757")
            text = re.sub(r"^[\u2757\ufe0f\s]+", "", text)
            text = re.sub(r"(\s*\$[A-Z]+(\|[A-Z]+)*)+\s*$", "", text).strip()
            post = m.get("data-post") or ""
            self.add("FinancialJuice", text, str(when[0]), f"https://t.me/{post}" if post else None,
                     uid=self._fj_uid(text), backlog=backlog,
                     extra={"important": important})

    def poll_cnbc(self, backlog=False):
        for it in reversed(self._rss("https://www.cnbc.com/id/100003114/device/rss/rss.html")):
            self.add("CNBC", it["title"], it["date"], it["link"], backlog=backlog)

    def poll_marketwatch(self, backlog=False):
        for it in reversed(self._rss("https://feeds.content.dowjones.io/public/rss/mw_bulletins")):
            self.add("MarketWatch", it["title"], it["date"], it["link"], backlog=backlog)

    def poll_prnewswire(self, backlog=False):
        for it in reversed(self._rss("https://www.prnewswire.com/rss/news-releases-list.rss")):
            tags = self.tagger.tag(it["title"] + " " + _clean(it["desc"])[:600])
            if tags:
                self.add("PR Newswire", it["title"], it["date"], it["link"], tickers=tags,
                         backlog=backlog)

    def poll_halts(self, backlog=False):
        r = self.session.get("https://www.nasdaqtrader.com/rss.aspx?feed=tradehalts", timeout=15)
        r.raise_for_status()
        for block in reversed(re.findall(r"<item>(.*?)</item>", r.text, re.S)):
            def f(name):
                m = re.search(rf"<ndaq:{name}>(.*?)</ndaq:{name}>", block, re.S)
                return m.group(1).strip() if m else ""
            sym, reason = f("IssueSymbol"), f("ReasonCode")
            date, htime = f("HaltDate"), f("HaltTime")
            resume = f("ResumptionTradeTime")
            try:
                ts = pd.Timestamp(f"{date} {htime[:8]}").tz_localize(NY)
            except Exception:
                ts = pd.Timestamp.now(tz=NY)
            if sym not in self.universe and not backlog:
                level = "info"
            else:
                level = None
            text = f"HALT {sym} ({f('IssueName')[:40]}) reason {reason}"
            if resume:
                text += f", resumes {resume[:8]} ET"
            self.add("Nasdaq halts", text, ts, kind="halt",
                     tickers=[sym] if sym in self.universe else [],
                     uid=f"halt:{sym}:{date}:{htime}:{resume}", backlog=backlog, level=level)

    def poll_alpaca(self, backlog=False):
        keys = alpaca.load_keys()
        if not keys:
            raise RuntimeError("no Alpaca keys")
        r = self.session.get("https://data.alpaca.markets/v1beta1/news",
                             params={"limit": 50, "sort": "desc"},
                             headers={"APCA-API-KEY-ID": keys[0], "APCA-API-SECRET-KEY": keys[1]},
                             timeout=15)
        r.raise_for_status()
        for n in reversed(r.json().get("news", [])):
            syms = [s for s in n.get("symbols", []) if s in self.universe]
            self.add("Benzinga", n.get("headline", ""), n.get("created_at"), n.get("url"),
                     tickers=syms, uid=f"bz:{n.get('id')}", backlog=backlog)

    def poll_calendar(self, backlog=False):
        today = pd.Timestamp.now(tz=NY).strftime("%Y-%m-%d")
        # Nasdaq's economic calendar returns the PREVIOUS day's events for a given date
        # (checked Dec 2026: date=Thursday returned Wednesday's MBA data, date=Friday
        # returned Thursday's CPI and jobless claims). Times are Eastern.
        ask = (pd.Timestamp(today) + pd.Timedelta(days=1)).strftime("%Y-%m-%d")
        r = self.session.get(f"https://api.nasdaq.com/api/calendar/economicevents?date={ask}",
                             headers=NASDAQ, timeout=15)
        rows = (r.json().get("data") or {}).get("rows") or []
        macro = []
        for x in rows:
            if x.get("country") != "United States":
                continue
            try:
                ts = pd.Timestamp(f"{today} {x['gmt']}").tz_localize(NY)
            except Exception:
                continue
            ev = {"ts": ts.isoformat(), "name": _clean(x.get("eventName")),
                  "actual": _clean(x.get("actual")), "consensus": _clean(x.get("consensus")),
                  "previous": _clean(x.get("previous"))}
            macro.append(ev)
            key = ev["name"] + ev["ts"]
            if ev["actual"] and self._macro_actuals.get(key) != ev["actual"]:
                first_time = key not in self._macro_actuals
                self._macro_actuals[key] = ev["actual"]
                exp = f" vs {ev['consensus']} expected" if ev["consensus"] else ""
                self.add("Nasdaq calendar", f"US {ev['name']}: {ev['actual']}{exp} "
                         f"(prior {ev['previous'] or 'n/a'})", ts, kind="macro",
                         uid=f"macro:{key}", backlog=backlog or first_time and backlog,
                         level="alert" if re.search(r"CPI|Payroll|PCE|GDP|Fed|Unemployment|"
                                                    r"Jobless|PPI|Retail Sales", ev["name"], re.I)
                         else "watch")
            elif not ev["actual"]:
                self._macro_actuals.setdefault(key, "")
        self.calendar["macro"] = sorted(macro, key=lambda e: e["ts"])

    def load_earnings(self):
        today = pd.Timestamp.now(tz=NY).strftime("%Y-%m-%d")
        try:
            r = self.session.get(f"https://api.nasdaq.com/api/calendar/earnings?date={today}",
                                 headers=NASDAQ, timeout=15)
            rows = (r.json().get("data") or {}).get("rows") or []
        except Exception:
            rows = []
        when = {"time-pre-market": "before open", "time-after-hours": "after close"}
        self.calendar["earnings"] = [
            {"ticker": x["symbol"], "name": x.get("name", ""), "when": when.get(x.get("time"), "time n/a"),
             "eps_forecast": x.get("epsForecast", "")}
            for x in rows if x.get("symbol") in self.universe]

    # ---------------------------------------------------------------- loop

    SOURCES = [("FinancialJuice", "poll_fj_telegram", 10),
               ("FinancialJuice RSS", "poll_financialjuice", 90), ("Benzinga", "poll_alpaca", 15),
               ("Nasdaq halts", "poll_halts", 20), ("Nasdaq calendar", "poll_calendar", 120),
               ("CNBC", "poll_cnbc", 60), ("MarketWatch", "poll_marketwatch", 60),
               ("PR Newswire", "poll_prnewswire", 60)]

    def run_forever(self, stop: threading.Event):
        self.load_earnings()
        next_at = {name: 0.0 for name, _, _ in self.SOURCES}
        first = {name: True for name, _, _ in self.SOURCES}
        while not stop.is_set():
            for name, method, every in self.SOURCES:
                if time.time() < next_at[name]:
                    continue
                try:
                    getattr(self, method)(backlog=first[name])
                    self.status[name] = "ok"
                    first[name] = False
                    next_at[name] = time.time() + every
                except Exception as e:
                    msg = str(e)
                    self.status[name] = "off (no Alpaca keys)" if "no Alpaca keys" in msg \
                        else f"error: {msg[:80]}"
                    # Back off on errors (5 minutes if rate-limited); recheck keys every 2 min.
                    wait = 300 if "429" in msg else max(every * 4, 120)
                    next_at[name] = time.time() + wait
            stop.wait(1.0)
