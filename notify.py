"""Phone alerts through ntfy.sh (free, no account): install the ntfy app and subscribe to the topic
shown in the dashboard's settings. Off until switched on there."""
from __future__ import annotations

import threading

import requests

import settings as ST

URL = "https://ntfy.sh/"


def _ascii(s: str) -> str:
    return s.replace("→", "->").replace("−", "-").encode("ascii", "ignore").decode()


def send(title: str, body: str, tags: str = "", priority: int = 3) -> bool:
    s = ST.get()
    if not s.get("ntfy_on") or not s.get("ntfy_topic"):
        return False

    def go():
        try:
            requests.post(URL + s["ntfy_topic"], data=body.encode("utf-8"), timeout=8,
                          headers={"Title": _ascii(title)[:120], "Tags": tags, "Priority": str(priority)})
        except requests.RequestException:
            pass

    threading.Thread(target=go, daemon=True).start()
    return True
