"""Sample top-of-book liquidity for the live 15-minute Up/Down markets on Polymarket, Kalshi
and predict.fun, and Hyperliquid's 15-minute "above X" markets (X = the price at listing).

Each sample records, for the "Up"/YES side of the currently-live 15m window:
best bid/ask, $ resting at the best bid/ask, and $ resting on each side within 1c, 2c and 5c
of the midpoint.

Usage:
  python -m pipeline.orderbook_snapshot                 # one sample
  python -m pipeline.orderbook_snapshot --duration 3300 --interval 60   # loop (used by the hourly Action)
"""
import argparse
import csv
import json
import os
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone

from .net import get_json, post_json
from .predict_api import rest

ASSETS = ["BTC", "ETH", "SOL", "XRP", "BNB"]
PLATFORM_ASSETS = {"predict": ["BTC", "ETH", "BNB"], "hyperliquid": ["BTC", "ETH"]}  # venues that don't list every asset
WINDOW = 900  # 15 minutes
DEPTH_BANDS = (1, 2, 5)  # cents from the midpoint
OUT_DIR = os.path.join(os.path.dirname(__file__), "..", "data", "orderbook")
FIELDS = [
    "ts", "platform", "asset", "market", "window_start", "secs_into_window",
    "best_bid", "best_ask", "bid_usd", "ask_usd",
    *[f"{side}_{c}c_usd" for c in DEPTH_BANDS for side in ("bid", "ask")],
]

GAMMA = "https://gamma-api.polymarket.com"
CLOB = "https://clob.polymarket.com"
KALSHI = "https://api.elections.kalshi.com/trade-api/v2"

_market_cache = {}


def _summarize(bids, asks):
    """bids/asks: lists of (price, shares). Returns top-of-book metrics in USD (shares * price)."""
    bids = sorted(bids, key=lambda x: -x[0])
    asks = sorted(asks, key=lambda x: x[0])
    if not bids or not asks:
        return None
    bb, ba = bids[0][0], asks[0][0]
    mid = (bb + ba) / 2
    out = {
        "best_bid": round(bb, 4),
        "best_ask": round(ba, 4),
        "bid_usd": round(bids[0][0] * bids[0][1], 2),
        "ask_usd": round(asks[0][0] * asks[0][1], 2),
    }
    for c in DEPTH_BANDS:
        band = c / 100 + 1e-9
        out[f"bid_{c}c_usd"] = round(sum(p * s for p, s in bids if p >= mid - band), 2)
        out[f"ask_{c}c_usd"] = round(sum(p * s for p, s in asks if p <= mid + band), 2)
    return out


def polymarket_market(asset, window_start):
    key = ("polymarket", asset, window_start)
    if key not in _market_cache:
        slug = f"{asset.lower()}-updown-15m-{window_start}"
        events = get_json(f"{GAMMA}/events", {"slug": slug})
        if not events:
            return None
        m = events[0]["markets"][0]
        outcomes = json.loads(m["outcomes"])
        tokens = json.loads(m["clobTokenIds"])
        _market_cache[key] = (slug, tokens[outcomes.index("Up")])
    return _market_cache[key]


def polymarket_sample(asset, window_start):
    mk = polymarket_market(asset, window_start)
    if not mk:
        return None
    slug, token = mk
    book = get_json(f"{CLOB}/book", {"token_id": token})
    bids = [(float(o["price"]), float(o["size"])) for o in book.get("bids", [])]
    asks = [(float(o["price"]), float(o["size"])) for o in book.get("asks", [])]
    s = _summarize(bids, asks)
    return s and {"market": slug, **s}


def kalshi_market(asset, window_start):
    key = ("kalshi", asset, window_start)
    if key not in _market_cache:
        res = get_json(f"{KALSHI}/markets", {"series_ticker": f"KX{asset}15M", "status": "open", "limit": 5})
        live = None
        for m in res.get("markets", []):
            ot = datetime.fromisoformat(m["open_time"].replace("Z", "+00:00")).timestamp()
            if int(ot) == window_start:
                live = m["ticker"]
        if not live:
            return None
        _market_cache[key] = live
    return _market_cache[key]


def kalshi_sample(asset, window_start):
    ticker = kalshi_market(asset, window_start)
    if not ticker:
        return None
    ob = get_json(f"{KALSHI}/markets/{ticker}/orderbook").get("orderbook_fp") or {}
    bids = [(float(p), float(q)) for p, q in ob.get("yes_dollars") or []]
    # A NO bid at p is a YES offer at 1 - p
    asks = [(round(1 - float(p), 4), float(q)) for p, q in ob.get("no_dollars") or []]
    s = _summarize(bids, asks)
    return s and {"market": ticker, **s}


def predict_market(asset, window_start):
    key = ("predict", asset, window_start)
    if key not in _market_cache:
        # categories are addressable by slug
        slug = f"{asset.lower()}-updown-15m-{window_start}"
        cat = rest(f"/categories/{slug}")
        if not cat or not cat.get("markets"):
            return None
        m = cat["markets"][0]
        # the book is quoted for the Yes side, indexSet 1; don't record Down prices as Up if that moves
        up = next(o for o in m["outcomes"] if o["name"] == "Up")
        if up["indexSet"] != 1:
            raise RuntimeError(f"{slug}: Up is indexSet {up['indexSet']}, book would quote Down")
        _market_cache[key] = (slug, m["id"])
    return _market_cache[key]


def predict_sample(asset, window_start):
    mk = predict_market(asset, window_start)
    if not mk:
        return None
    slug, market_id = mk
    ob = rest(f"/markets/{market_id}/orderbook") or {}
    s = _summarize([(float(p), float(q)) for p, q in ob.get("bids") or []],
                   [(float(p), float(q)) for p, q in ob.get("asks") or []])
    return s and {"market": slug, **s}


HL_INFO = "https://api.hyperliquid.xyz/info"
_hl_lock = threading.Lock()
_hl_cache = {}


def _hl_markets(window_start):
    """{asset: Yes coin} for Hyperliquid's busiest 15-minute "above X" market on each asset that settles
    at the end of this window. Several deployers can list one each; Hyperliquid's books for
    Yes and No are merged, so the Yes book is the whole book."""
    with _hl_lock:
        if _hl_cache.get("window") != window_start or time.time() - _hl_cache.get("at", 0) > 50:
            meta = post_json(HL_INFO, {"type": "outcomeMeta"}, timeout=30)
            vol = {c["coin"]: float(c["dayNtlVlm"]) for c in post_json(HL_INFO, {"type": "spotMetaAndAssetCtxs"}, timeout=30)[1]
                   if c["coin"].startswith("#")}
            expiry = datetime.fromtimestamp(window_start + WINDOW, timezone.utc).strftime("%Y%m%d-%H%M")
            best = {}
            for o in meta["outcomes"]:
                f = dict(x.split(":", 1) for x in (o.get("description") or "").split("|") if ":" in x)
                coin = f"#{o['outcome'] * 10}"
                if o["name"] == "template:binaryPrice" and f.get("time") == expiry and coin in vol:
                    asset = (f.get("perp") or "").split(":")[-1].upper()
                    if vol[coin] >= best.get(asset, (None, -1))[1]:
                        best[asset] = (coin, vol[coin])
            _hl_cache.update(window=window_start, at=time.time(), coins={a: c for a, (c, _) in best.items()})
        return _hl_cache["coins"]


def hyperliquid_sample(asset, window_start):
    coin = _hl_markets(window_start).get(asset)
    if not coin:
        return None
    bids, asks = post_json(HL_INFO, {"type": "l2Book", "coin": coin}, timeout=30)["levels"]
    s = _summarize([(float(x["px"]), float(x["sz"])) for x in bids], [(float(x["px"]), float(x["sz"])) for x in asks])
    return s and {"market": coin, **s}


SAMPLERS = {"polymarket": polymarket_sample, "kalshi": kalshi_sample, "predict": predict_sample,
            "hyperliquid": hyperliquid_sample}


def _migrate_header(path):
    """If today's file was started with an older column set, rewrite it with the current one
    (columns it didn't have are left blank) so appended rows line up."""
    if not os.path.exists(path):
        return
    with open(path) as f:
        r = csv.DictReader(f)
        if r.fieldnames == FIELDS:
            return
        old = list(r)
    with open(path, "w", newline="") as f:
        w = csv.DictWriter(f, fieldnames=FIELDS, extrasaction="ignore")
        w.writeheader()
        w.writerows(old)


def sample_once():
    now = time.time()
    window_start = int(now // WINDOW * WINDOW)
    ts = datetime.fromtimestamp(now, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    jobs = [(p, a) for p in SAMPLERS for a in PLATFORM_ASSETS.get(p, ASSETS)]

    def run(job):
        platform, asset = job
        fn = SAMPLERS[platform]
        try:
            r = fn(asset, window_start)
        except Exception as e:  # one flaky venue shouldn't kill the whole sample
            print(f"  {platform} {asset}: {e}")
            return None
        return r and {
            "ts": ts, "platform": platform, "asset": asset,
            "window_start": window_start, "secs_into_window": int(now - window_start), **r,
        }

    with ThreadPoolExecutor(len(jobs)) as ex:
        rows = [r for r in ex.map(run, jobs) if r]

    os.makedirs(OUT_DIR, exist_ok=True)
    path = os.path.join(OUT_DIR, ts[:10] + ".csv")
    _migrate_header(path)
    new = not os.path.exists(path)
    with open(path, "a", newline="") as f:
        w = csv.DictWriter(f, fieldnames=FIELDS)
        if new:
            w.writeheader()
        w.writerows(rows)
    print(f"{ts} wrote {len(rows)} rows -> {os.path.relpath(path)}")
    for p in SAMPLERS:
        if not any(r["platform"] == p for r in rows):
            print(f"  WARNING: {p} returned 0 rows")
    return rows


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--duration", type=int, default=0, help="seconds to keep sampling (0 = one sample)")
    ap.add_argument("--interval", type=int, default=60)
    args = ap.parse_args()
    end = time.time() + args.duration
    samples = 0
    with_rows = set()
    while True:
        started = time.time()
        rows = sample_once()
        samples += 1
        with_rows.update(r["platform"] for r in rows)
        if time.time() + args.interval > end:
            break
        time.sleep(max(0, args.interval - (time.time() - started)))
    # single empty samples are routine; a venue empty for a whole run has stopped. The ::warning::
    # prefix makes this an annotation on the Actions run, which stays green so the chain continues.
    for p in SAMPLERS:
        if p not in with_rows:
            print(f"::warning::{p} returned 0 rows in all {samples} samples this run")


if __name__ == "__main__":
    main()
