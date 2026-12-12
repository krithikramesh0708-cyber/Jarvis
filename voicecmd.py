"""Voice commands for JARVIS: turns a spoken sentence into a dashboard action and a short spoken reply.

parse() handles navigation itself (instant, no AI): "zoom in on JP Morgan", "show me Nvidia", "take me to the FDA
city", "closest FDA date", "go to history", "stop". Anything else is a question for Claude, answered in voice mode
(see jarvis.VOICE_SYSTEM). "this" / "it" in a question means the stock on screen.
"""
from __future__ import annotations

import difflib
import re

import config as C
import news

WAKE = re.compile(r"^\s*(?:(?:hey|hi|ok|okay|yo)[\s,]+)?(?:jarvis|jervis|travis|service)\b[\s,.!?]*", re.I)
SUFFIX = re.compile(r"\b(common stock|ordinary shares?|class [abc]|american depositary shares?|ads|depositary|inc|incorporated|"
                    r"corp|corporation|co|company|holdings?|group|plc|ltd|limited|n\.?v|s\.?a|the|& co|and co|"
                    r"technologies|technology|platforms|international|enterprises|pharmaceuticals?|therapeutics|"
                    r"biosciences?|bio|financial|bancorp|series a|units?|warrants?)\b\.?", re.I)
WORLDS = {"fda": "fda", "f d a": "fda", "biotech": "fda", "pharma": "fda", "earnings": "earnings", "earning": "earnings",
          "news": "news", "catalyst": "news", "catalysts": "news", "runners": "news", "index": "index", "indexes": "index", "indices": "index",
          "etf": "index", "etfs": "index", "scanner": "scan", "scan": "scan", "main": "scan", "orb": "scan", "breakout": "scan", "breakouts": "scan"}
WORLD_NAME = {"fda": "the FDA city", "earnings": "the earnings city", "news": "the news city", "index": "the index city", "scan": "the scanner city"}
PAGES = {"history": "history", "deck": "command", "home": "command", "command": "command", "dashboard": "command",
         "jarvis": "jarvis", "chat": "jarvis", "wire": "wire", "news feed": "wire", "news wire": "wire", "pre market": "premarket", "premarket": "premarket"}
NAV = r"(?:zoom (?:in )?(?:on|into|in to)|zoom in|take me (?:to|into|inside)|go (?:to|into|inside)|fly (?:me )?(?:to|into)|bring up|pull up|show me|open|look at|focus on|switch to|jump to|find)"
SPECIAL = {"s and p": "SPY", "s&p": "SPY", "s and p 500": "SPY", "the market": "SPY", "nasdaq": "QQQ", "the nasdaq": "QQQ",
           "q's": "QQQ", "qs": "QQQ", "cubes": "QQQ", "russell": "IWM", "small caps": "IWM", "the dow": "DIA", "dow jones": "DIA",
           "bitcoin etf": "IBIT", "gold": "GLD", "jpmorgan": "JPM", "jp morgan": "JPM", "chase": "JPM", "google": "GOOGL",
           "alphabet": "GOOGL", "facebook": "META", "nvidia": "NVDA", "super micro": "SMCI", "micro strategy": "MSTR", "strategy": "MSTR"}


def strip_wake(text: str) -> str:
    return WAKE.sub("", text or "").strip()


def _clean_name(n: str) -> str:
    n = re.sub(r"\(.*?\)", " ", n)
    n = SUFFIX.sub(" ", n)
    n = re.sub(r"[^a-z0-9& ]+", " ", n.lower())
    return re.sub(r"\s+", " ", n).strip()


class Resolver:
    """Spoken company names and tickers -> ticker, for the stocks JARVIS knows about."""

    def __init__(self):
        self.names = news.load_names()
        self.alias: dict[str, str] = {}
        self.known: set[str] = set()

    def refresh(self, tickers):
        tickers = set(tickers) | set(C.UNIVERSE)
        if tickers == self.known:
            return
        self.known = tickers
        al, firsts = {}, {}
        for t in tickers:
            nm = _clean_name(self.names.get(t, ""))
            if nm:
                al.setdefault(nm, t)
                first = nm.split()[0]
                if len(first) >= 4 and first not in ("american", "united", "first", "general", "new", "global", "national"):
                    firsts.setdefault(first, set()).add(t)
        for f, ts in firsts.items():  # "morgan" is both JPMorgan and Morgan Stanley: skip first words that collide
            if len(ts) == 1:
                al.setdefault(f, next(iter(ts)))
            for a in news.ALIASES.get(t, []):
                al[_clean_name(a) or a.lower()] = t
        for t in tickers:  # spoken letters: "n v d a", and the ticker as a word ("amd", "spy")
            al.setdefault(" ".join(t.lower()), t)
            if len(t) >= 3:
                al.setdefault(t.lower(), t)
        for k, t in SPECIAL.items():
            if t in tickers:
                al[k] = t
        self.alias = al

    def find(self, text: str) -> str | None:
        low = " " + re.sub(r"[^a-z0-9& ]+", " ", text.lower()) + " "
        low = re.sub(r"\s+", " ", low)
        joined = re.sub(r"(?<= )((?:[a-z] ){2,})", lambda m: m.group(1).replace(" ", "") + " ", low)  # "j p morgan" -> "jp morgan"
        if joined != low:
            hit = self.find_exact(joined)
            if hit:
                return hit
        return self.find_exact(low) or self.find_fuzzy(low)

    def find_exact(self, low: str) -> str | None:
        best = None
        common = {"on", "it", "a", "an", "all", "now", "are", "be", "go", "so", "key", "low", "see", "well", "life", "real", "open", "find", "show", "look"}
        for a, t in self.alias.items():
            if a in common or (len(a) < 3 and " " not in a):
                continue
            if f" {a} " in low and (best is None or len(a) > len(best[0])):
                best = (a, t)
        return best[1] if best else None

    def find_fuzzy(self, low: str) -> str | None:
        words = low.split()  # fuzzy: "j p morgan", "nvidea", "palanteer"
        grams = {" ".join(words[i:i + n]) for n in (1, 2, 3) for i in range(len(words) - n + 1)}
        grams = {g for g in grams if len(g) >= 4}
        keys = [a for a in self.alias if len(a) >= 4]
        hit, score = None, 0.0
        for g in grams:
            for m in difflib.get_close_matches(g, keys, n=1, cutoff=0.78):
                s = difflib.SequenceMatcher(None, g, m).ratio()
                if s > score:
                    hit, score = m, s
        return self.alias[hit] if hit else None


def _money(x: float) -> str:
    if x >= 100:
        return f"about {x:,.0f} dollars"
    if x >= 10:
        return f"about {x:.1f} dollars".replace(".0 ", " ")
    return f"about {x:.2f} dollars"


def _pct(p: float) -> str:
    a = abs(p) * 100
    if a < 0.15:
        return "roughly flat on the day"
    word = "up" if p > 0 else "down"
    return f"{word} {a:.1f} percent today" if a < 10 else f"{word} {a:.0f} percent today"


def _date(s: str) -> str:
    import pandas as pd
    d = pd.Timestamp(s)
    n = d.day
    suf = "th" if 11 <= n <= 13 else {1: "st", 2: "nd", 3: "rd"}.get(n % 10, "th")
    return f"{d:%A}, {d:%B} {n}{suf}"


def _short(name: str, t: str) -> str:
    nm = re.sub(r"\(.*?\)|\bCIK\b.*", " ", name or "")
    nm = SUFFIX.sub(" ", nm)
    nm = re.sub(r"[^A-Za-z0-9&' .-]+", " ", nm)
    nm = re.sub(r"\s+", " ", nm).strip(" .,-")
    if not nm:
        return t
    nm = " ".join(w.capitalize() if w.isupper() and len(w) > 3 else w for w in nm.split()[:3])
    return nm


def parse(text: str, focus: str | None, eng) -> dict:
    """-> {"heard", "action": {...} | None, "say": str | None, "question": str | None}."""
    raw = strip_wake(text)
    low = raw.lower().strip(" .!?")
    out = {"heard": raw, "action": None, "say": None, "question": None}
    if not low:
        out["say"] = "Yes?"
        return out
    if re.fullmatch(r"(stop|stop talking|quiet|be quiet|shut up|never ?mind|cancel|that's all|thanks|thank you)( jarvis)?", low):
        out["action"] = {"type": "hush"}
        out["say"] = None if low.startswith(("stop", "quiet", "be quiet", "shut", "cancel")) else "Anytime."
        return out
    R = eng.resolver
    R.refresh(eng.voice_tickers())

    # the closest FDA date / trial readout
    if re.search(r"\b(closest|nearest|next|upcoming|soonest|earliest|first)\b", low) and re.search(r"\b(fda|f d a|pdufa|approval|decision|trial|readout|catalyst|biotech)\b", low):
        cal = sorted(eng.fda_cal, key=lambda e: e["when"])
        want_trial = bool(re.search(r"\b(trial|readout|data)\b", low))
        cal = [e for e in cal if (e["kind"] != "pdufa") == want_trial] or cal
        if not cal:
            out["say"] = "I don't have any upcoming FDA dates loaded right now."
            return out
        e = cal[0]
        same = [x for x in cal if x["when"] == e["when"]]
        who = _short(e.get("name", ""), e["ticker"])
        kind = "an FDA decision" if e["kind"] == "pdufa" else "a trial readout"
        odds = f" Companies its size get a good result about {round(e['p'] * 100)} percent of the time." if e.get("p") else ""
        n = len(same) - 1
        more = "" if not n else " One other lands the same day." if n == 1 else f" {n} others land the same day."
        out["action"] = {"type": "fda", "ticker": e["ticker"], "world": "fda"}
        out["say"] = f"The closest one is {who}, {kind} on {_date(e['when'])}.{odds}{more}"
        return out

    # a city
    wv = r"(f d a|fda|biotech|pharma|earnings?|news|catalysts?|runners|index|indexes|indices|etfs?|scanner|scan|main|orb|breakouts?)"
    go = (r"(?:can you |could you |please |let's |lets )?(?:take (?:me|us) (?:to|into|over to|back to)|bring (?:me|us) to|go (?:back )?(?:to|into|over to)"
          r"|fly (?:me |us )?(?:to|into|over to)|switch (?:over )?to|head (?:over |back )?to|move (?:over )?to|jump (?:over )?to|show me|open(?: up)?"
          r"|bring up|pull up|zoom (?:in )?(?:on|into)|visit)")
    m = (re.search(rf"\b{go}\s+(?:the\s+)?{wv}(?:\s+(?:city|world|town|district|map|page|screen|section|one|view))?(?:\s+(?:please|now|jarvis))?$", low)
         or re.search(rf"\b(?:the\s+)?{wv}\s+(?:city|world|town|district|map)\b", low))
    if m:
        w = WORLDS.get(m.group(1)) or WORLDS.get(m.group(1).rstrip("s")) or "scan"
        out["action"] = {"type": "world", "world": w}
        out["say"] = f"Heading to {WORLD_NAME[w]}."
        return out

    # a page
    m = re.fullmatch(rf"(?:{NAV}|back to|go back to)?\s*(?:the\s+)?(history|deck|home|command|dashboard|jarvis|chat|wire|news feed|news wire|pre ?market)(?: page| tab| screen)?", low)
    if m:
        p = PAGES[m.group(1).replace("pre market", "premarket")]
        out["action"] = {"type": "page", "page": p}
        return out

    # a stock
    t = R.find(low)
    nav = re.search(rf"^(?:can you |could you |please )?{NAV}\b", low) or re.fullmatch(r"[a-z .&'-]{2,40}", low) and t and len(low.split()) <= 4 and not re.search(r"\b(why|what|how|when|who|is|are|does|did)\b", low)
    if t and nav:
        dive = bool(re.search(r"\b(zoom|inside|into|take me|go to|fly|open|move to)\b", low))
        out["action"] = {"type": "ticker", "ticker": t, "mode": "dive" if dive else "focus"}
        out["say"] = eng.voice_summary(t)
        return out

    # a question: "this" / "it" means the stock on screen
    q = raw
    if not t and focus and re.search(r"\b(this|it|it's|its|this one|that one|the stock|that stock|this stock)\b", low):
        q = f"{raw} (\"this\"/\"it\" = {focus}, the stock on screen)"
    out["question"] = q
    out["ticker"] = t or None
    return out
