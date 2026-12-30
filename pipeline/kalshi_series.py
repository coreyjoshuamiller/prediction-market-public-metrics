"""Build the Kalshi series -> (asset, class, duration, type) map from the public API."""
import json
import os
import re
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone

from .markets import kalshi_classify
from .net import get_json

KALSHI = "https://api.elections.kalshi.com/trade-api/v2"
CATEGORIES = ["Crypto", "Financials", "Commodities", "Economics"]
OUT = os.path.join(os.path.dirname(__file__), "..", "data", "kalshi_series.json")
FEES_OUT = os.path.join(os.path.dirname(__file__), "..", "data", "kalshi_fees.json")

# Kalshi's published fee formula: fee = rate x contracts x P x (1 - P), rounded up to the cent
# per order. Taker rate is 7% x the series' fee_multiplier; series with maker fees also charge
# makers 1.75% x multiplier (every trade has one maker, so both apply to each fill).
TAKER_RATE, MAKER_RATE = 0.07, 0.0175


def build_fees():
    """-> {series: combined fee rate} for series that differ from the default 0.07."""
    out = {}
    for s in get_json(f"{KALSHI}/series").get("series", []):
        mult = float(s.get("fee_multiplier") if s.get("fee_multiplier") is not None else 1)
        rate = TAKER_RATE * mult + (MAKER_RATE * mult if "maker_fees" in (s.get("fee_type") or "") else 0)
        if abs(rate - TAKER_RATE) > 1e-9:
            out[s["ticker"]] = round(rate, 6)
    with open(FEES_OUT, "w") as f:
        json.dump(dict(sorted(out.items())), f, indent=0)
    return out


def build():
    out = {}
    for cat in CATEGORIES:
        for s in get_json(f"{KALSHI}/series", {"category": cat}).get("series", []):
            c = kalshi_classify(s)
            if c:
                out[s["ticker"]] = {**c, "title": s.get("title"), "category": cat}
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    with open(OUT, "w") as f:
        json.dump(dict(sorted(out.items())), f, indent=1)
    return out


# One series can hold events of different lengths: KXBTCD lists every hour, every day at 5pm ET and
# every Friday for a week. Most events carry Kalshi's own label; the rest go by how long they ran.
CADENCE = {"hourly": "1h", "intraday": "1h", "daily": "1d", "weekly": "1w"}
WEEK_HOURS = 100  # a Friday S&P event runs 161 hours, a Monday one 66 over a weekend (90 over a holiday weekend)


def _event_dur(event, default, crypto):
    """An event's length ("1h", "1d", "1w"), or None if it can't be told apart from its series' `default`."""
    t = event["event_ticker"]
    label = CADENCE.get((event.get("product_metadata") or {}).get("cadence"))
    if label == "1h" and re.search(r"-\d\d[A-Z]{3}\d\d$", t):  # KXDJI's one close a day is labeled hourly
        return "1d"
    if label:
        return label
    at = [[datetime.fromisoformat(m[k].replace("Z", "+00:00")) for k in ("open_time", "close_time")] for m in event.get("markets") or []]
    if at and (max(c for _, c in at) - min(o for o, _ in at)).total_seconds() / 3600 >= WEEK_HOURS:
        return "1w"
    # index hours (KXINXU) all list the afternoon before, so only crypto's 5pm event is a daily one
    return "1d" if default == "1h" and crypto and re.search(r"-\d\d[A-Z]{3}\d\d17$", t) else None


def _events(ticker, since, nested):
    out, cursor = [], ""
    while True:
        j = get_json(f"{KALSHI}/events", {"series_ticker": ticker, "limit": 200, "min_close_ts": since, **({"cursor": cursor} if cursor else {}),
                                          **({"with_nested_markets": "true"} if nested else {})}, retries=7)
        out += j.get("events", [])
        cursor = j.get("cursor")
        if not cursor or not j.get("events"):
            return out


def event_durations(series, start):
    """{event ticker: "1h"/"1d"/"1w"} for events closing from `start` on whose length isn't their series' own."""
    since = int(datetime(start.year, start.month, start.day, tzinfo=timezone.utc).timestamp())

    def one(t):
        s = series[t]
        events = _events(t, since, False)
        if any((e.get("product_metadata") or {}).get("cadence") not in CADENCE for e in events):
            events = _events(t, since, True)
        durs = {e["event_ticker"]: _event_dur(e, s["duration"], s["asset_class"] == "Crypto") for e in events}
        return {k: d for k, d in durs.items() if d and d != s["duration"]}

    out = {}
    with ThreadPoolExecutor(4) as ex:
        for r in ex.map(one, [t for t, s in series.items() if s["duration"] != "15m"]):
            out.update(r)
    return out


def split_key(key):
    """A kalshi_series_daily.csv key -> (series, length or None): "KXBTCD|1w" is KXBTCD's weeklong events."""
    s, _, dur = key.partition("|")
    return s, dur or None


def load():
    if not os.path.exists(OUT):
        return build()
    return json.load(open(OUT))


if __name__ == "__main__":
    m = build()
    for t, v in m.items():
        print(f"{t:18} {v['asset']:12} {v['asset_class']:12} {v['duration']:4} {v['ctype']:8} {v['title']}")
    print(len(m), "series")
