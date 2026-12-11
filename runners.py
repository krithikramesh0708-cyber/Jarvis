"""News runners: small-cap catalysts as they're filed or wired, scored by how often that kind of announcement
was followed by a 50%+ run (research/sec_types.py measured it on 8-K/6-K filings since April 2026).

Sources, all free and read-only:
  SEC EDGAR current filings (8-K and 6-K, about a minute after filing); the press release is read from exhibit 99.
  Business Wire and PR Newswire RSS (tickers taken from "(NASDAQ: XXXX)" in the release).
Prices: the prior close and 20-day dollar volume from a nightly file (python runners.py refresh), and a live IEX
snapshot from Alpaca for the gap so far. Options: whether Alpaca lists any contracts for the ticker.

    python runners.py refresh     # nightly: prior close + dollar volume for every listed stock, and the SEC ticker map
    python runners.py test        # one polling pass, printed
"""
from __future__ import annotations

import html
import json
import math
import re
import sys
import threading
import time
from pathlib import Path

import pandas as pd
import requests

ROOT = Path(__file__).resolve().parent
CACHE = ROOT / "cache"
MARKET = CACHE / "market_daily.json"
CIKMAP = CACHE / "sec_cik.json"
MODEL = ROOT / "research" / "data" / "cat" / "sec_types_results.json"
NY = "America/New_York"
SEC_UA = {"User-Agent": "orb-research-script research@example.com"}  # SEC asks for a contact; generic on purpose
BROWSER = {"User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36"}
SEC_CURRENT = "https://www.sec.gov/cgi-bin/browse-edgar?action=getcurrent&type={form}&company=&dateb=&owner=include&start={start}&count=100&output=atom"
WIRES = {
    "Business Wire": "https://feed.businesswire.com/rss/home/?rss=G1QFDERJXkJeEFtRWQ==",
    "PR Newswire": "https://www.prnewswire.com/rss/news-releases-list.rss",
    "PR Newswire health": "https://www.prnewswire.com/rss/health-latest-news/health-latest-news-list.rss",
    "PR Newswire finance": "https://www.prnewswire.com/rss/financial-services-latest-news/financial-services-latest-news-list.rss",
}
# Law-firm class-action notices and similar boilerplate: never a catalyst
NOISE = re.compile(r"lost money|class action|deadline alert|lead plaintiff|shareholder alert|investor alert|law offices|law firm|"
                   r"investigation (of|on behalf)|securities fraud|rosen law|pomerantz|levi & korsinsky|bronstein|faruqi|glancy", re.I)
TICK_RX = re.compile(r"\((?:NASDAQ|Nasdaq|NYSE|NYSE American|NYSE MKT|NYSE Arca|Cboe|CBOE)[A-Za-z ]{0,12}:\s*([A-Z]{1,5})\)")

# The same announcement types the study measured (research/sec_types.py), as regexes over a headline or release.
PHRASES = {
    "buyout": ["definitive merger agreement", "to be acquired by", "per share in cash", "tender offer", "agreement to be acquired", "take private", "go private"],
    "fda_approval": ["fda approval", "approved by the fda", "fda has approved", "fda clearance", "510(k) clearance", "receives fda approval", "fda approves"],
    "fda_designation": ["breakthrough therapy designation", "fast track designation", "orphan drug designation", "rare pediatric disease"],
    "trial_positive": ["met its primary endpoint", "met the primary endpoint", "statistically significant", "positive topline", "positive top-line"],
    "trial_negative": ["did not meet", "complete response letter", "clinical hold"],
    "contract": ["purchase order", "contract award", "awarded a contract", "supply agreement", "master services agreement"],
    "partnership": ["strategic partnership", "collaboration agreement", "license agreement", "joint venture"],
    "crypto_treasury": ["digital asset treasury", "bitcoin treasury", "crypto treasury", "treasury reserve"],
    "ai": ["artificial intelligence", "ai infrastructure", "data center", "gpu"],
    "offering": ["registered direct offering", "public offering", "private placement", "at-the-market"],
    "reverse_split": ["reverse stock split", "reverse split"],
    "compliance": ["minimum bid price", "regained compliance", "delisting"],
    "earnings": ["financial results"],
    "buyback": ["share repurchase", "stock repurchase program"],
    "dividend_special": ["special dividend", "special cash dividend"],
    "government": ["department of defense", "department of war", "u.s. army", "u.s. navy", "u.s. air force", "nasa"],
    "big_tech": ["nvidia", "microsoft", "amazon web services", "openai", "google cloud"],
}
TYPE_RX = {k: re.compile("|".join(r"\b" + re.escape(p) + (r"\b" if p[-1].isalnum() else "") for p in v), re.I) for k, v in PHRASES.items()}
LABEL = {"buyout": "buyout", "fda_approval": "FDA approval", "fda_designation": "FDA designation", "trial_positive": "positive trial",
         "trial_negative": "failed trial / CRL", "contract": "contract", "partnership": "partnership", "crypto_treasury": "crypto treasury",
         "ai": "AI", "offering": "offering", "reverse_split": "reverse split", "compliance": "listing compliance", "earnings": "earnings",
         "buyback": "buyback", "dividend_special": "special dividend", "government": "government", "big_tech": "big-tech name"}


_INFO = {"at": 0.0, "v": {}}


def info() -> dict:
    """What the study measured, for the dashboard and Jarvis: the 'hot' cutoff and out-of-sample hit rates."""
    if time.time() - _INFO["at"] > 600:
        try:
            j = json.loads(MODEL.read_text())
            _INFO["v"] = {"ready": True, "hot": j.get("hot"), "base": j.get("base_open"),
                          "top1_hit": (j.get("top1_test") or {}).get("hit"), "top3_hit": (j.get("top3_test") or {}).get("hit"),
                          "top1": j.get("top1_test"), "top3": j.get("top3_test"), "hot_test": j.get("hot_test"), "types": j.get("types", {})}
        except Exception:
            _INFO["v"] = {"ready": False}
        _INFO["at"] = time.time()
    return _INFO["v"]


def classify(text: str) -> list[str]:
    return [k for k, rx in TYPE_RX.items() if rx.search(text or "")]


def _clean(s: str) -> str:
    return re.sub(r"\s+", " ", html.unescape(re.sub(r"<[^>]+>", " ", s or ""))).strip()


class Model:
    """The study's logistic model: P(the stock trades 50%+ above the open that session)."""

    def __init__(self):
        self.ok = False
        try:
            j = json.loads(MODEL.read_text())
            self.cols, self.w, self.b = j["cols"], dict(j["coef"]), j["intercept"]
            self.types = j.get("types", {})
            self.ok = True
        except Exception:
            self.cols, self.w, self.b, self.types = [], {}, 0.0, {}

    def score(self, types: list[str], c0: float | None, dvol: float | None, gap: float | None, form: str = "") -> float | None:
        if not self.ok or not c0:
            return None
        x = {t: 1.0 for t in types}
        x["px_lt1"] = float(c0 < 1); x["px_1_3"] = float(1 <= c0 < 3); x["px_3_10"] = float(3 <= c0 < 10)
        dv = dvol or 0
        x["dv_lt1m"] = float(dv < 1e6); x["dv_1_10m"] = float(1e6 <= dv < 1e7)
        g = gap or 0.0
        x["f6k"] = float(form == "6-K")
        x["gap_10"] = float(g >= 0.1); x["gap_30"] = float(g >= 0.3); x["gap_100"] = float(g >= 1); x["gap_neg"] = float(g < -0.03)
        z = self.b + sum(self.w.get(c, 0.0) * x.get(c, 0.0) for c in self.cols)
        return 1 / (1 + math.exp(-z))


class Runners:
    def __init__(self, keys: tuple[str, str] | None = None, on_update=None):
        self.on_update = on_update
        self.keys = keys
        self.lock = threading.Lock()
        self.recs: dict[str, dict] = {}       # uid -> record
        self.seen: set[str] = set()
        self.status: dict[str, str] = {}
        self.model = Model()
        self.market = self._load(MARKET)
        self.cik = self._cik_map()
        self.opts: dict[str, bool | None] = {}
        self.sec = requests.Session(); self.sec.headers.update(SEC_UA)
        self.web = requests.Session(); self.web.headers.update(BROWSER)
        self.alp = requests.Session()
        if keys:
            self.alp.headers.update({"APCA-API-KEY-ID": keys[0], "APCA-API-SECRET-KEY": keys[1]})

    def _cik_map(self) -> dict:
        """CIK -> ticker. SEC lists every class a company has (common, warrants, units, preferred); keep the one with
        the most dollar volume, which is the common stock."""
        raw = self._load(CIKMAP)
        out: dict[int, str] = {}
        for k, v in raw.items():
            for t in (v if isinstance(v, list) else [v]):
                cur = out.get(int(k))
                if cur is None or (self.market.get(t, [0, 0])[1] > self.market.get(cur, [0, 0])[1]):
                    out[int(k)] = t
        return out

    @staticmethod
    def _load(p: Path) -> dict:
        try:
            return json.loads(p.read_text())
        except Exception:
            return {}

    # ------------------------------------------------------------ records

    def _since(self) -> pd.Timestamp:
        """Catalysts count from 4 PM ET the previous weekday."""
        now = pd.Timestamp.now(tz=NY)
        d = now.normalize() - pd.Timedelta(days=1)
        while d.weekday() >= 5:
            d -= pd.Timedelta(days=1)
        return d + pd.Timedelta(hours=16)

    def add(self, uid: str, ticker: str, src: str, title: str, at, url: str, text: str, form: str = "", items: str = "") -> dict | None:
        if uid in self.seen:
            return None
        self.seen.add(uid)
        at = pd.Timestamp(at)
        at = at.tz_localize(NY) if at.tzinfo is None else at.tz_convert(NY)
        if at < self._since():
            return None
        m = self.market.get(ticker)
        if not m:
            return None
        c0, dvol = m[0], m[1]
        if c0 < 0.5 or dvol < 2e5:  # the study's universe; below this it's untradeable dust
            return None
        types = classify(f"{title} {text}")
        if ("1.01" in items or "2.01" in items) and re.search(r"merger agreement|to be acquired|acquisition of (the )?company", f"{title} {text[:4000]}", re.I):
            types = sorted(set(types) | {"buyout"})
        rec = {"id": uid, "ticker": ticker, "src": src, "title": _clean(title)[:220], "at": at.isoformat(), "url": url,
               "types": types, "form": form, "items": items, "c0": c0, "dvol": dvol, "px": None, "gap": None,
               "p": None, "options": self.opts.get(ticker)}
        rec["p"] = self.model.score(types, c0, dvol, None, form)
        with self.lock:
            # one record per ticker: keep the newest catalyst text, merge types, keep the earliest time
            old = next((r for r in self.recs.values() if r["ticker"] == ticker), None)
            if old:
                # a wire headline beats a filing's; a filing that names a catalyst beats one that doesn't
                if (len(rec["title"]) > 10 and old["src"].startswith("SEC") and not src.startswith("SEC")) or (types and not old["types"]):
                    old["title"], old["url"], old["src"] = rec["title"], url, src
                old["types"] = sorted(set(old["types"]) | set(types))
                old["p"] = self.model.score(old["types"], c0, dvol, old.get("gap"), old.get("form", ""))
                rec = old
            else:
                self.recs[uid] = rec
        return rec

    def list(self, n: int = 60) -> list[dict]:
        with self.lock:
            # filings with a catalyst keyword, or any filing whose stock is already gapping 10%+
            rs = [r for r in self.recs.values() if pd.Timestamp(r["at"]) >= self._since() and (r["types"] or (r.get("gap") or 0) >= 0.1)]
        rs.sort(key=lambda r: (-(r["p"] or 0), r["at"]))
        return rs[:n]

    # ------------------------------------------------------------ sources

    def poll_sec(self, form: str, backfill: bool = False) -> int:
        """The newest 8-K or 6-K filings. On the first pass, page back to yesterday's 4 PM (up to 1,000 filings)."""
        entries = []
        for start in range(0, 1000 if backfill else 100, 100):
            r = self.sec.get(SEC_CURRENT.format(form=form, start=start), timeout=20)
            r.raise_for_status()
            got = re.findall(r"<entry>(.*?)</entry>", r.text, re.S)
            entries += got
            upd = re.findall(r"<updated>(.*?)</updated>", got[-1]) if got else []
            if not got or (upd and pd.Timestamp(upd[0]).tz_convert(NY) < self._since()):
                break
            time.sleep(0.3)
        new = 0
        for e in reversed(entries):
            title = re.search(r"<title>(.*?)</title>", e, re.S)
            link = re.search(r'<link[^>]*href="([^"]+)"', e)
            upd = re.search(r"<updated>(.*?)</updated>", e)
            acc = re.search(r"accession-number=([\d-]+)", e)
            summ = _clean(re.search(r"<summary[^>]*>(.*?)</summary>", e, re.S).group(1)) if "<summary" in e else ""
            if not (title and link and acc):
                continue
            uid = f"sec:{acc.group(1)}"
            if uid in self.seen:
                continue
            m = re.search(r"\((\d{6,10})\)", title.group(1))
            ticker = self.cik.get(int(m.group(1))) if m else None
            mk = self.market.get(ticker) if ticker else None
            # small and mid caps only: a $50+ stock almost never runs 50% on a filing, and it saves SEC requests
            if not mk or mk[0] >= 50:
                self.seen.add(uid)
                continue
            items = " ".join(re.findall(r"Item (\d\.\d\d)", summ))
            text = self._exhibit(link.group(1))
            names = [n.strip() for n in re.findall(r"Item \d\.\d\d:\s*([^\n<]+)", html.unescape(re.search(r"<summary[^>]*>(.*?)</summary>", e, re.S).group(1)) if "<summary" in e else "")]
            co = re.sub(r"^\S+ - |\s*\(\d+\)\s*\(.*$", "", _clean(title.group(1)))
            snip = self._snippet(text, classify(text))
            head = self._headline(text) or (f"{co}: ...{snip}..." if snip else f"{co}: " + ("; ".join(n for n in names if "Financial Statements and Exhibits" not in n) or f"{form} filing"))
            if self.add(uid, ticker, f"SEC {form}", head, upd.group(1) if upd else pd.Timestamp.now(tz=NY), link.group(1), text, form, items):
                new += 1
            time.sleep(0.25)
        return new

    @staticmethod
    def _headline(text: str) -> str:
        """The press release's own headline: the text before its dateline ("CITY, State, Dec. 10, 2026 /PRNewswire/ --").
        Empty unless the dateline comes within the first 600 characters, i.e. the document really starts with a release."""
        t = re.sub(r"^(?:\s*(?:\S*-K\s+\d+\s+\S+\.html?|EX-99\.?\d*|Exhibit\s+99(?:\.\d+)?|\d+\s+[\w.\-]+\.html?|Press\s+Release|News\s+Release|FOR\s+IMMEDIATE\s+RELEASE)\s*)+",
                   "", text[:3000], flags=re.I)
        if re.match(r"\s*(UNITED STATES\s+SECURITIES|REPORT OF FOREIGN|FORM\s+(6|8)-K|Item\s+\d|SECTION\s+\d)", t, re.I):
            return ""  # the filing's cover page, not a press release
        mon = r"(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\.?\s+\d{1,2},?\s+20\d\d"
        m = re.search(rf"/PRNewswire/|\(GLOBE NEWSWIRE\)|\(BUSINESS WIRE\)|/ACCESS ?(?:WIRE|Newswire)/|\(Newsfile Corp|\b{mon}", t[:600])
        if not m:
            return ""
        head = t[:m.start()]
        head = re.sub(rf"(?:\s*\b{mon})?[\s\-–—]*$", "", head)
        letters = [c for c in head if c.isalpha()]
        caps = letters and sum(c.isupper() for c in letters) / len(letters) > 0.8
        # trailing dateline cities ("LEIDEN, Netherlands & CAMBRIDGE, Mass.,"); in an all-caps headline only the
        # last word can be the city, or the headline itself would be eaten
        city = r"[A-Z][A-Z.'\-]+" if caps else r"[A-Z][A-Z.'\-]+(?: [A-Z][A-Z.'\-]+){0,2}"
        for _ in range(3):
            head = re.sub(rf"\s+{city}(?:,\s*[A-Za-z.\- ]{{2,30}}){{0,2}}\s*[,&]\s*$", "", head)
        head = head.strip(" -–—,:")
        return head if 20 <= len(head) <= 260 else ""

    @staticmethod
    def _snippet(text: str, types: list[str]) -> str:
        """The sentence around the first catalyst phrase, so the reason is visible without a clean headline."""
        for k in types:
            m = TYPE_RX[k].search(text)
            if m:
                dot = text.rfind(". ", 0, m.start())
                a = max(dot + 2 if dot >= 0 else 0, m.start() - 120)
                b = text.find(". ", m.end())
                b = min(b if b > 0 else m.end() + 120, m.end() + 120)
                return text[a:b].strip()
        return ""

    def _exhibit(self, index_url: str) -> str:
        """Exhibit 99 (the press release) if there is one, else the main document; first 12,000 characters."""
        try:
            r = self.sec.get(index_url, timeout=20)
            docs = re.findall(r'href="(?:/ix\?doc=)?(/Archives/edgar/data/[^"]+\.(?:htm|html|txt))"[^>]*>[^<]*</a></td>\s*<td[^>]*>([^<]*)</td>', r.text)
            pick = next((d for d, typ in docs if re.search(r"EX-99", typ, re.I)), None) or (docs[0][0] if docs else None)
            if not pick:
                return ""
            time.sleep(0.15)
            t = self.sec.get("https://www.sec.gov" + pick, timeout=20)
            txt = _clean(t.text)
            # the 8-K/6-K cover page (form checkboxes, addresses) ends at the emerging-growth-company box; skip it
            cut = [m.end() for m in re.finditer(r"emerging growth company[^.]{0,400}?(?:\.|☐|☒)", txt[:9000], re.I)]
            body = txt[cut[-1]:] if cut else txt
            return re.sub(r"^[\s☐☒]+", "", body)[:12000]
        except requests.RequestException:
            return ""

    def poll_wires(self) -> int:
        new = 0
        for src, url in WIRES.items():
            try:
                r = self.web.get(url, timeout=15)
                r.raise_for_status()
            except requests.RequestException as e:
                self.status[src] = f"error: {str(e)[:60]}"
                continue
            self.status[src] = "ok"
            for block in reversed(re.findall(r"<item>(.*?)</item>", r.text, re.S)):
                def f(name):
                    m = re.search(rf"<{name}[^>]*>(?:<!\[CDATA\[)?(.*?)(?:\]\]>)?</{name}>", block, re.S)
                    return m.group(1).strip() if m else ""
                title, desc, link, date = _clean(f("title")), _clean(f("description")), f("link"), f("pubDate")
                if NOISE.search(title):
                    continue
                ticks = [t for t in dict.fromkeys(TICK_RX.findall(f"{title} {desc}")) if t in self.market]
                for t in ticks[:2]:
                    if self.add(f"wire:{link}:{t}", t, src, title, date or pd.Timestamp.now(tz=NY), link, desc):
                        new += 1
        return new

    # ------------------------------------------------------------ prices and options

    def quotes(self) -> None:
        """Live price for every ticker on the list (Yahoo 1-minute bars with pre-market; Alpaca IEX as a fallback).
        Before 9:30 the gap is the pre-market price vs yesterday's close; after, it's the official open, which is
        what the model was fit on. Then rescore."""
        ticks = sorted({r["ticker"] for r in self.list(200)})
        if not ticks:
            return
        px, opn = {}, {}
        try:
            import yfinance as yf
            import data as _data
            with _data.YF_LOCK:  # shared with every other Yahoo download (yfinance isn't thread-safe)
                df = yf.download(ticks, period="1d", interval="1m", prepost=True, progress=False, threads=True,
                                 auto_adjust=False, group_by="ticker", timeout=20)
            for t in ticks:
                try:
                    d = df[t] if isinstance(df.columns, pd.MultiIndex) else df
                    d = d.dropna(subset=["Close"])
                    if not len(d):
                        continue
                    px[t] = float(d.Close.iloc[-1])
                    idx = d.index.tz_convert(NY) if d.index.tz is not None else d.index.tz_localize("UTC").tz_convert(NY)
                    reg = d[(idx.hour * 60 + idx.minute) >= 570]
                    if len(reg):
                        opn[t] = float(reg.Open.iloc[0])
                except Exception:
                    continue
        except Exception:
            pass
        miss = [t for t in ticks if t not in px]
        if miss and self.keys:
            try:
                j = self.alp.get("https://data.alpaca.markets/v2/stocks/snapshots", params={"symbols": ",".join(miss[:100]), "feed": "iex"}, timeout=15).json()
                for t in miss:
                    s_ = j.get(t) or {}
                    p = (s_.get("latestTrade") or {}).get("p") or (s_.get("minuteBar") or {}).get("c")
                    if p:
                        px[t] = float(p)
            except Exception:
                pass
        with self.lock:
            for r in self.recs.values():
                t = r["ticker"]
                if t not in px or not r["c0"]:
                    continue
                r["px"] = px[t]
                r["open"] = opn.get(t)
                r["gap"] = (opn[t] if t in opn else px[t]) / r["c0"] - 1
                r["from_open"] = px[t] / opn[t] - 1 if t in opn else None
                r["p"] = self.model.score(r["types"], r["c0"], r["dvol"], r["gap"], r.get("form", ""))
        for t in ticks:
            if t not in self.opts:
                self.opts[t] = self._has_options(t)
                with self.lock:
                    for r in self.recs.values():
                        if r["ticker"] == t:
                            r["options"] = self.opts[t]

    def _has_options(self, t: str) -> bool | None:
        try:
            j = self.alp.get("https://paper-api.alpaca.markets/v2/options/contracts",
                             params={"underlying_symbols": t, "limit": 1, "status": "active",
                                     "expiration_date_lte": (pd.Timestamp.now(tz=NY) + pd.Timedelta(days=75)).strftime("%Y-%m-%d")}, timeout=15).json()
            return bool(j.get("option_contracts"))
        except Exception:
            return None

    # ------------------------------------------------------------ loop

    def run_forever(self, stop: threading.Event):
        nxt = {"sec": 0.0, "wires": 0.0, "quotes": 0.0}
        while not stop.is_set():
            now = time.time()
            hour = pd.Timestamp.now(tz=NY).hour
            if not (4 <= hour < 20):
                stop.wait(60)
                continue
            changed = 0
            if now >= nxt["sec"]:
                for form in ("8-K", "6-K"):
                    try:
                        changed += self.poll_sec(form, backfill=f"SEC {form}" not in self.status or self.status[f"SEC {form}"] != "ok")
                        self.status[f"SEC {form}"] = "ok"
                    except Exception as e:
                        self.status[f"SEC {form}"] = f"error: {str(e)[:60]}"
                nxt["sec"] = now + 30
            if now >= nxt["wires"]:
                changed += self.poll_wires()
                nxt["wires"] = now + 45
            if now >= nxt["quotes"]:
                self.quotes()
                nxt["quotes"] = now + 90
                changed += 1
            if changed and self.on_update:
                self.on_update(self.list())
            stop.wait(2)


# ---------------------------------------------------------------- nightly refresh

def refresh() -> None:
    """Prior close and 20-day average dollar volume for every listed stock (Alpaca), and SEC's CIK -> ticker map."""
    sys.path.insert(0, str(ROOT))
    import alpaca
    keys = alpaca.load_keys()
    s = requests.Session()
    s.headers.update({"APCA-API-KEY-ID": keys[0], "APCA-API-SECRET-KEY": keys[1]})
    a = s.get("https://paper-api.alpaca.markets/v2/assets", params={"status": "active", "asset_class": "us_equity"}, timeout=60).json()
    syms = sorted(x["symbol"] for x in a if x.get("tradable") and x.get("exchange") in ("NASDAQ", "NYSE", "AMEX", "ARCA", "BATS") and x["symbol"].isalpha())
    start = (pd.Timestamp.now(tz=NY) - pd.Timedelta(days=45)).strftime("%Y-%m-%d")
    end = (pd.Timestamp.now(tz="UTC") - pd.Timedelta(minutes=20)).strftime("%Y-%m-%dT%H:%M:%SZ")
    out = {}
    for i in range(0, len(syms), 250):
        params = {"symbols": ",".join(syms[i:i + 250]), "timeframe": "1Day", "start": start, "end": end, "limit": 10000,
                  "adjustment": "split", "feed": "sip"}
        rows: dict[str, list] = {}
        while True:
            for attempt in range(5):
                r = s.get("https://data.alpaca.markets/v2/stocks/bars", params=params, timeout=60)
                if r.status_code == 429:
                    time.sleep(5 * (attempt + 1))
                    continue
                break
            j = r.json()
            for sym, b in (j.get("bars") or {}).items():
                rows.setdefault(sym, []).extend(b)
            if not j.get("next_page_token"):
                break
            params["page_token"] = j["next_page_token"]
        for sym, b in rows.items():
            if len(b) < 5:
                continue
            closes = [x["c"] for x in b]
            dv = [x["c"] * x["v"] for x in b[-20:]]
            out[sym] = [closes[-1], sum(dv) / len(dv)]
        time.sleep(0.4)
    CACHE.mkdir(exist_ok=True)
    MARKET.write_text(json.dumps(out))
    sec = requests.Session(); sec.headers.update(SEC_UA)
    tk = sec.get("https://www.sec.gov/files/company_tickers.json", timeout=30).json()
    cm: dict[int, list] = {}
    for v in tk.values():
        cm.setdefault(int(v["cik_str"]), []).append(v["ticker"])
    CIKMAP.write_text(json.dumps(cm))
    print(f"market file: {len(out)} stocks; SEC ticker map: {len(tk)}")


if __name__ == "__main__":
    if sys.argv[1:] == ["refresh"]:
        refresh()
    elif sys.argv[1:] == ["test"]:
        sys.path.insert(0, str(ROOT))
        import alpaca
        R = Runners(alpaca.load_keys())
        print("wires new:", R.poll_wires())
        for form in ("8-K", "6-K"):
            try:
                print(form, "new:", R.poll_sec(form))
            except Exception as e:
                print(form, "error", e)
        R.quotes()
        for r in R.list(15):
            print(f"{r['at'][11:16]} {r['ticker']:6s} p={r['p'] if r['p'] is None else round(r['p'], 3)} gap={r['gap'] and round(r['gap'], 3)} "
                  f"opt={r['options']} {r['types']} [{r['src']}] {r['title'][:80]}")
