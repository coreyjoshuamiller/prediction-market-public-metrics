"""Hyperliquid HIP-4 outcome markets: collect volume for its short-term price markets.

Hyperliquid's public API has no volume history for outcome markets: once a market settles its trades
and candles are gone, and Dune doesn't carry them. So this runs alongside the order-book sampler in
the hourly Action and collects them live:

  python -m pipeline.hyperliquid --duration 3240 --interval 10

- Every 10s, spotMetaAndAssetCtxs lists every live outcome side ("#<10 x outcome + side>") with its
  rolling 24-hour volume; outcomeMeta says what each market is (classify()).
- The public trades websocket gives every fill with both wallets. It's the volume source (since
  2026-11-12): the 24h figures miss trades in a market's last seconds, often large buys near $1. When
  the 24h figures run ahead of the feed (reconnects, the minutes between runs), the gap is added.
- The Yes and No sides print the same trades (No at 1 - the Yes price), so only the Yes side is read:
  contracts are its shares and dollars are valued at the Yes price.
- Per wallet: net position per market (to tell closing fills, the only ones charged, from opening
  ones), estimated fees, and PnL at settlement, totalled per day in data/hyperliquid/wallets/.
- Per wallet, its orders with their times (data/hyperliquid/orders/), for telling automated traders
  from people clicking (pipeline/trader_kind.py).
- Price markets that live longer than a day get volume only, in data/hyperliquid/long_daily.csv.

Markets that list and settle entirely between two runs are missed.

Platform totals (every outcome market, mostly sports) come from DefiLlama's Hyperliquid indexer.
"""
import argparse
import csv
import gzip
import json
import os
import queue
import threading
import time
from collections import defaultdict
from datetime import date, datetime, timedelta, timezone

from . import longdated
from .markets import ASSETS
from .net import get_json, post_json
from .ws import WebSocket

INFO = "https://api.hyperliquid.xyz/info"
DATA = os.path.join(os.path.dirname(__file__), "..", "data")
STATE = os.path.join(DATA, "hyperliquid", "state.json")
VOLUME = os.path.join(DATA, "hyperliquid_volume_daily.csv")
TOTALS = os.path.join(DATA, "hyperliquid_totals_daily.csv")
PERPS = os.path.join(DATA, "hyperliquid_perps_daily.csv")
WALLETS = os.path.join(DATA, "hyperliquid", "wallets")
ORDERS = os.path.join(DATA, "hyperliquid", "orders")
FIELDS = ["d", "asset", "asset_class", "dur", "ctype", "notional", "cash", "fees"]
WS_HOST = "api.hyperliquid.xyz"
# Estimated outcome fees (charged only when closing or settling a position), from observed fills in
# Nov 2026: taker sells mostly paid 0.068% of value, maker sells 0.055-0.06%, settlement 0.134% of
# the $1 payout. Rates fall with a wallet's volume tier and staking, which the public feed doesn't show.
FEE_TAKER, FEE_MAKER, FEE_SETTLE = 0.0007, 0.0006, 0.0014
LLAMA = "https://api.llama.fi/summary/dexs/hyperliquid-outcomes"
LLAMA_FEES = "https://api.llama.fi/summary/fees/hyperliquid-outcomes"
# every Hyperliquid product that charges trading fees, for the platform fee total. DefiLlama's parent
# "hyperliquid" also lists HLP, whose fees are a 1% cut of perps and spot fees: adding it counts them twice.
LLAMA_FEES_ALL = ["hyperliquid-perps", "hyperliquid-spot-orderbook", "hyperliquid-outcomes"]
# spot volume is free on DefiLlama; its perps volume is paid-only, so perps come from Hyperliquid's candles
LLAMA_SPOT = "https://api.llama.fi/summary/dexs/hyperliquid-spot-orderbook"
# longer-dated price markets (longdated.py): volume only, kept apart from the short-term files
LONG = os.path.join(DATA, "hyperliquid", "long_daily.csv")
LONG_FIELDS = ["d", "asset", "asset_class", "horizon", "notional", "cash"]
LONG_TEMPLATES = (*("template:" + t for t in ("binaryPrice", "binaryPriceExternal", "priceTouch", "scalarPrice")),)
LONG_BINS = [(8 * 86400, "1w"), (32 * 86400, "1m"), (float("inf"), "1y")]
PERPS_FROM = "2026-11-10"  # the day before outcome volume collection starts

# a market's life (listing to expiry) is binned up to the dashboard's durations; longer ones are out of
# scope. Deployers list a few minutes before the window opens (a 15-minute market can be listed 16-17
# minutes before it settles), so each bin allows some slack.
DUR_BINS = [(8 * 60, "5m"), (20 * 60, "15m"), (70 * 60, "1h"), (4 * 3600 + 20 * 60, "4h"), (24 * 3600 + 30 * 60, "1d")]
PERIODS = {"5m": "5m", "15m": "15m", "1h": "1h", "4h": "4h", "1d": "1d"}
# "Above X at the end of the window" is an Up/Down market when X is the price when it listed, which is
# how Hyperliquid's daily markets and nearly all deployers' markets are set (checked Dec 2026: ~90% of
# targets were inside the price's range at listing, median distance zero; Kalshi's 15m Up/Down markets
# work the same way). Deployers that list several targets for one window are running a strike ladder.
PRICE_TEMPLATES = {"template:binaryPrice": "Up/Down", "template:binaryPriceExternal": "Up/Down", "template:priceTouch": "Strike"}
# Volume from before December 2026 of the externally settled (Chainlink) markets, which weren't collected
# until then, rebuilt from saved 24h figures. While this file exists, migrate() has yet to run.
BACKFILL = os.path.join(DATA, "hyperliquid", "updown_backfill.csv")
# perps that aren't in markets.ASSETS under their own ticker
PERP_ASSETS = {
    "sp500": ASSETS["spx"], "xyz100": ("XYZ100", "Equities"), "skhx": ASSETS["skhy"], "sndk": ("SNDK", "Equities"),
    "ant": ("Anthropic", "Equities"), "dram": ("DRAM", "Equities"), "rblx": ("RBLX", "Equities"),
}


def info(body):
    return post_json(INFO, body, timeout=30)


def _fields(desc):
    return dict(x.split(":", 1) for x in (desc or "").split("|") if ":" in x)


def _ts(s):
    """'20261110-1826' (UTC) -> epoch seconds."""
    return datetime.strptime(s, "%Y%m%d-%H%M").replace(tzinfo=timezone.utc).timestamp()


def _asset(perp):
    tok = perp.split(":")[-1].lower()
    return PERP_ASSETS.get(tok) or ASSETS.get(tok) or (tok.upper(), "Other")


def _bin(seconds):
    return next((label for limit, label in DUR_BINS if seconds <= limit), None)


def _window(outcome):
    """What a ladder's markets share: everything but the target."""
    f = _fields(outcome["description"])
    return (outcome["name"], outcome.get("venue"), *(f.get(k) for k in ("perp", "instrument", "priceDescription", "time")))


def classify(outcome, question, first_seen, ladders=()):
    """-> [asset, asset_class, dur, ctype] for a short-term price market, else None. first_seen is
    None for markets already listed when collection began: their life can't be known. `ladders` are
    the _window()s listed with more than one target."""
    name, f = outcome["name"], _fields(outcome["description"])
    if name == "Recurring" and f.get("class") == "priceBinary":
        dur, ctype, perp = PERIODS.get(f.get("period")), "Up/Down", f.get("underlying")
    elif name.startswith("Recurring") and question:  # one bucket of a price-range question
        q = _fields(question["description"])
        if q.get("class") != "priceBucket":
            return None
        dur, ctype, perp = PERIODS.get(q.get("period")), "Range", q.get("underlying")
    elif name in PRICE_TEMPLATES and f.get("time") and first_seen:
        dur, ctype, perp = _bin(_ts(f["time"]) - first_seen), PRICE_TEMPLATES[name], f.get("perp") or f.get("shortName")
        if _window(outcome) in ladders:
            ctype = "Strike"
    else:
        return None
    if not dur or not perp:
        return None
    return [*_asset(perp), dur, ctype]


def classify_long(outcome, first_seen):
    """-> [asset, asset_class, horizon, "Long"] for a price market that lives more than a day, else None.
    The horizon is its time from listing (or the start of collection, if listed before) to expiry."""
    f = _fields(outcome["description"])
    name = f.get("perp") or f.get("shortName")
    if outcome["name"] not in LONG_TEMPLATES or not f.get("time") or not name:
        return None
    life = _ts(f["time"]) - first_seen
    if life <= DUR_BINS[-1][0]:
        return None
    asset, cls = _asset(name)
    if cls == "Equities" and asset not in longdated.INDICES:
        asset = "Single stocks"
    return [asset, cls, next(h for limit, h in LONG_BINS if life <= limit), "Long"]


def _load_state():
    if os.path.exists(STATE):
        st = json.load(open(STATE))
    else:
        st = {"coins": {}, "outcomes": {}, "started": time.time()}
    st.setdefault("pos", {})  # outcome -> wallet -> [net Yes shares (negative = No), cash, est. fees]
    st.setdefault("fed", {})  # coin -> [time of the last trade taken from the feed, its trade ids]
    return st


def migrate(state):
    """Once: relabel "above X" history from Strike to Up/Down (see PRICE_TEMPLATES) in the state, the
    volume CSV and the wallet files, and add BACKFILL's volume. True ladders were ~0.3% of that volume
    and can't be told apart in the daily totals, so they're relabelled too."""
    if not os.path.exists(BACKFILL):
        return
    for o in state["outcomes"].values():
        if o.get("key") and o["key"][3] == "Strike":
            o["key"][3] = "Up/Down"
    rows = defaultdict(lambda: [0.0, 0.0, 0.0])
    for path in (VOLUME, BACKFILL):
        for r in csv.DictReader(open(path)):
            k = tuple("Up/Down" if r[f] == "Strike" else r[f] for f in FIELDS[:5])
            for i, f in enumerate(FIELDS[5:]):
                rows[k][i] += float(r.get(f) or 0)
    for name in os.listdir(WALLETS):
        path = os.path.join(WALLETS, name)
        data = json.load(gzip.open(path, "rt"))
        for wallet, w in data.items():
            out = {}
            for k, v in w.items():
                if k.endswith("|Strike"):
                    k = k[:-len("Strike")] + "Up/Down"
                out[k] = [round(a + b, 4) for a, b in zip(out[k], v)] if k in out else v
            data[wallet] = out
        with gzip.open(path, "wt") as fh:
            json.dump(data, fh, separators=(",", ":"))
    with open(VOLUME, "w", newline="") as fh:
        w = csv.writer(fh)
        w.writerow(FIELDS)
        for k in sorted(rows):
            w.writerow([*k, *(round(x, 2) for x in rows[k])])
    with open(STATE, "w") as fh:
        json.dump(state, fh, separators=(",", ":"))
    os.remove(BACKFILL)
    print("hyperliquid: relabelled above-X history as Up/Down")


def _day(ts):
    return datetime.fromtimestamp(ts, timezone.utc).date().isoformat()


class TradeFeed(threading.Thread):
    """Hyperliquid's public trades websocket for every live Yes coin in `want`. Each fill (with
    both wallets) goes on `q`; a subscription first replays the market's recent trades, which
    covers the minutes between runs. Reconnects on any error."""

    def __init__(self):
        super().__init__(daemon=True)
        self.want, self.q, self.stop = set(), queue.Queue(), threading.Event()
        self.errors = 0

    def run(self):
        while not self.stop.is_set():
            ws, subbed = None, set()
            try:
                ws = WebSocket(WS_HOST)
                pinged = time.time()
                while not self.stop.is_set():
                    for coin in list(self.want - subbed):
                        ws.send_json({"method": "subscribe", "subscription": {"type": "trades", "coin": coin}})
                        subbed.add(coin)
                    if time.time() - pinged > 30:  # the server drops connections that are quiet for a minute
                        ws.send_json({"method": "ping"})
                        pinged = time.time()
                    m = ws.recv_json(timeout=2)
                    if m and m.get("channel") == "trades":
                        # oldest first: the replay on subscribe isn't in time order, and booking skips anything older than the last fill
                        for t in sorted(m["data"], key=lambda t: (t["time"], t["tid"])):
                            self.q.put(t)
            except Exception as e:
                self.errors += 1
                print(f"  hyperliquid trade feed: {e}; reconnecting")
                time.sleep(2)
            finally:
                if ws:
                    ws.close()


class Wallets:
    """Per UTC day: each wallet's activity per market key, saved to data/hyperliquid/wallets/<day>.json.gz
    as {wallet: {"asset|class|dur|ctype": [dollars, contracts, maker dollars, fills, est. fees, PnL],
    "_m": [outcome ids traded]}}."""

    def __init__(self):
        self.add = defaultdict(lambda: defaultdict(lambda: defaultdict(lambda: [0.0] * 6)))
        self.markets = defaultdict(lambda: defaultdict(set))
        self.fees = defaultdict(float)  # (day, *key) -> estimated fees, for the volume CSV

    def record(self, day, wallet, key, i, v):
        self.add[day][wallet]["|".join(key)][i] += v

    def save(self):
        os.makedirs(WALLETS, exist_ok=True)
        for day in set(self.add) | set(self.markets):
            path = os.path.join(WALLETS, f"{day}.json.gz")
            data = json.load(gzip.open(path, "rt")) if os.path.exists(path) else {}
            for wallet, keys in self.add.get(day, {}).items():
                w = data.setdefault(wallet, {})
                for k, vals in keys.items():
                    cur = w.setdefault(k, [0] * 6)
                    w[k] = [round(a + b, 4) for a, b in zip(cur, vals)]
            for wallet, oids in self.markets.get(day, {}).items():
                w = data.setdefault(wallet, {})
                w["_m"] = sorted(set(w.get("_m", [])) | oids)
            with gzip.open(path, "wt") as fh:
                json.dump(data, fh, separators=(",", ":"))
        self.add.clear()
        self.markets.clear()


class Orders:
    """Each wallet's orders in in-scope markets during this run, saved to
    data/hyperliquid/orders/<day>/<run>.json.gz as {wallet: [[ms, outcome id, taker, dollars, fills]]},
    dated by the order's first fill. The feed has no order ids, so a wallet's consecutive fills with
    the same key (the transaction hash for a taker, the market and price for a resting order) make
    one order. Each run writes only its own files, so a day's orders aren't rewritten every hour."""

    def __init__(self, run):
        self.run = run
        self.done = defaultdict(lambda: defaultdict(list))  # day -> wallet -> orders
        self.open = {}  # wallet -> [key, day, order] for the order its latest fill belongs to

    def add(self, wallet, key, ms, outcome, taker, dollars):
        cur = self.open.get(wallet)
        if cur and cur[0] == key:
            cur[2][3] += dollars
            cur[2][4] += 1
            return
        if cur:
            self.done[cur[1]][wallet].append(cur[2])
        self.open[wallet] = [key, _day(ms / 1000), [ms, outcome, int(taker), dollars, 1]]

    def save(self):
        days = defaultdict(lambda: defaultdict(list))
        for day, ws in self.done.items():
            for w, orders in ws.items():
                days[day][w] += orders
        for w, (_, day, o) in self.open.items():
            days[day][w].append(o)
        for day, ws in days.items():
            path = os.path.join(ORDERS, day, f"{self.run}.json.gz")
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with gzip.open(path, "wt") as fh:
                json.dump({w: sorted([o[0], o[1], o[2], round(o[3], 2), o[4]] for o in orders) for w, orders in ws.items()},
                          fh, separators=(",", ":"))


def _fill(t, state, outcomes, wallets, added, longs, orders=None):
    """Book one Yes-coin fill: users = [buyer, seller] of Yes. A seller with no Yes is buying No,
    so positions are net Yes shares (negative = No), and a fill that shrinks a position closes it."""
    coin, oid = t["coin"], str(int(t["coin"][1:]) // 10)
    o = outcomes.get(oid)
    if not o or not o.get("key"):
        return False
    ts = t["time"] / 1000
    fed = state["fed"].setdefault(coin, [0, []])
    if ts < fed[0] or (ts == fed[0] and t["tid"] in fed[1]):
        return False  # already booked (the feed replays recent trades on subscribe)
    fed[:] = [ts, fed[1] + [t["tid"]]] if ts == fed[0] else [ts, [t["tid"]]]
    px, sz = float(t["px"]), float(t["sz"])
    day, key = _day(ts), o["key"]
    if key[3] == "Long":
        if ts >= o["long_from"]:
            a = longs[(day, *key[:3])]
            a[0] += sz
            a[1] += sz * px
        return True
    tracked = o.get("tracked")  # the feed has seen this market since it listed: positions are complete
    pos = state["pos"].setdefault(oid, {})
    if ts >= state["feed_started"]:  # volume: earlier trades were counted from the 24h figures
        o["fed_sz"] = o.get("fed_sz", 0) + sz
        o["fed_ntl"] = o.get("fed_ntl", 0) + sz * px
        a = added[(day, *key)]
        a[0] += sz
        a[1] += sz * px
    rate = {True: FEE_TAKER, False: FEE_MAKER}
    for i, (user, d) in enumerate(zip(t["users"], (1, -1))):
        p = pos.setdefault(user, [0.0, 0.0, 0.0])
        taker = (t["side"] == "B") == (d == 1)
        closing = min(sz, abs(p[0])) if p[0] * d < 0 else 0.0
        # dollars on this wallet's own side: closing No / opening Yes at the Yes price's complement or itself
        if d == 1:
            dollars = closing * (1 - px) + (sz - closing) * px
            close_value = closing * (1 - px)
        else:
            dollars = closing * px + (sz - closing) * (1 - px)
            close_value = closing * px
        if not tracked:  # position unknown: value both sides at the Yes price, no fee estimate
            dollars, close_value = sz * px, 0.0
        fee = close_value * rate[taker] * o.get("fs", 1.0)
        p[0] += d * sz
        p[1] -= d * px * sz
        p[2] += fee
        wallets.record(day, user, key, 0, dollars)
        wallets.record(day, user, key, 1, sz)
        if not taker:
            wallets.record(day, user, key, 2, dollars)
        wallets.record(day, user, key, 3, 1)
        wallets.record(day, user, key, 4, fee)
        wallets.markets[day][user].add(int(oid))
        if fee:
            wallets.fees[(day, *key)] += fee
        if orders is not None and ts >= state["orders_from"]:
            orders.add(user, t["hash"] if taker else f"{oid}@{t['px']}", t["time"], int(oid), taker, dollars)
    return True


def _settle(oid, o, state, wallets, now):
    """A settled market: winning shares pay the settlement fee, and each wallet's PnL (cash flows +
    payout - estimated fees) is booked on the settlement day. Returns False to retry later."""
    try:
        r = info({"type": "settledOutcome", "outcome": int(oid)})
        yes = float(r["settleFraction"])
    except Exception:
        o["settle_tries"] = o.get("settle_tries", 0) + 1
        if o["settle_tries"] >= 30:  # no result after ~5 minutes of polls: give up on its PnL
            state["pos"].pop(oid, None)
        return False
    pos = state["pos"].pop(oid, {})
    day, key = _day(now), o["key"]
    # PnL needs every fill: skip markets the feed joined late or covered incompletely
    complete = o.get("tracked") and o.get("fed_sz", 0) >= 0.98 * o.get("ctx_sz", 0)
    for user, (shares, cash, fees) in pos.items():
        payout = shares * yes if shares > 0 else -shares * (1 - yes)  # winning shares are paid $1 each
        fee = payout * FEE_SETTLE * o.get("fs", 1.0) if o.get("tracked") else 0.0
        if fee:
            wallets.record(day, user, key, 4, fee)
            wallets.fees[(day, *key)] += fee
        if complete:
            # net Yes shares x the Yes payout settles both sides (No holders were short Yes)
            wallets.record(day, user, key, 5, cash + shares * yes - fees - fee)
    o["settled"] = yes
    return True


def _save(state, added, fees=None):
    os.makedirs(os.path.dirname(STATE), exist_ok=True)
    with open(STATE, "w") as fh:
        json.dump(state, fh, separators=(",", ":"))
    if not added and not fees:
        return
    rows = {}
    if os.path.exists(VOLUME):
        for r in csv.DictReader(open(VOLUME)):
            rows[tuple(r[k] for k in FIELDS[:5])] = [float(r["notional"]), float(r["cash"]), float(r.get("fees") or 0)]
    for k, (n, c) in added.items():
        cur = rows.setdefault(k, [0.0, 0.0, 0.0])
        cur[0] += n
        cur[1] += c
    for k, f in (fees or {}).items():
        rows.setdefault(k, [0.0, 0.0, 0.0])[2] += f
    with open(VOLUME, "w", newline="") as fh:
        w = csv.writer(fh)
        w.writerow(FIELDS)
        for k in sorted(rows):
            w.writerow([*k, *(round(x, 2) for x in rows[k])])
    added.clear()
    if fees:
        fees.clear()


def _save_long(longs):
    if not longs:
        return
    rows = defaultdict(lambda: [0.0, 0.0])
    if os.path.exists(LONG):
        for r in csv.DictReader(open(LONG)):
            rows[tuple(r[k] for k in LONG_FIELDS[:4])] = [float(r["notional"]), float(r["cash"])]
    for k, (n, c) in longs.items():
        rows[k][0] += n
        rows[k][1] += c
    with open(LONG, "w", newline="") as fh:
        w = csv.writer(fh)
        w.writerow(LONG_FIELDS)
        for k in sorted(rows):
            w.writerow([*k, *(round(x, 2) for x in rows[k])])
    longs.clear()


def collect(duration, interval, meta_every=60, save_every=300):
    state = _load_state()
    migrate(state)
    coins, outcomes = state["coins"], state["outcomes"]
    # with no saved state, the first poll only records where each market's volume stands
    bootstrap = not coins
    added = defaultdict(lambda: [0.0, 0.0])  # (d, asset, class, dur, ctype) -> [contracts, dollars]
    longs = defaultdict(lambda: [0.0, 0.0])  # (d, asset, class, horizon) -> [contracts, dollars]
    end = time.time() + duration
    meta_at = saved_at = 0
    by_id, question_of, ladders = {}, {}, set()
    polls = errors = fills = settled = 0
    feed, wallets = TradeFeed(), Wallets()
    orders = Orders(time.strftime("%H%M%S", time.gmtime()))
    # markets listed after this point are seen by the trade feed from their first fill
    state.setdefault("feed_started", time.time())
    state.setdefault("orders_from", time.time())  # orders before this were backfilled from fills (trader_kind)
    feed.start()
    while True:
        started = time.time()
        try:
            if started - meta_at >= meta_every:
                m = info({"type": "outcomeMeta"})
                by_id = {o["outcome"]: o for o in m["outcomes"]}
                question_of = {o: q for q in m["questions"] for o in q["namedOutcomes"] + [q["fallbackOutcome"]]}
                targets = defaultdict(set)
                for o in m["outcomes"]:
                    if o["name"] in PRICE_TEMPLATES:
                        targets[_window(o)].add(_fields(o["description"]).get("threshold"))
                ladders = {k for k, v in targets.items() if len(v) > 1}
                meta_at = started
            ctxs = [c for c in info({"type": "spotMetaAndAssetCtxs"})[1] if c["coin"].startswith("#") and c["coin"].endswith("0")]
            now = time.time()
            day = _day(now)
            live = set()
            for c in ctxs:
                coin, oid = c["coin"], str(int(c["coin"][1:]) // 10)
                live.add(oid)
                o = outcomes.get(oid)
                if o is None or (o["key"] is None and int(oid) in by_id and o.get("classified") != 2):  # 2 = with classify_long
                    first_seen = o["first_seen"] if o else (None if bootstrap else now)
                    spec = by_id.get(int(oid))
                    key = classify(spec, question_of.get(int(oid)), first_seen, ladders) or classify_long(spec, first_seen or state["started"]) if spec else None
                    o = outcomes[oid] = {"first_seen": first_seen, "key": key, "classified": 2 if spec else 0,
                                         "tracked": bool(first_seen and first_seen >= state["feed_started"]),
                                         "fs": float((spec or {}).get("deployerFeeScale") or 1.0)}
                    if key and key[3] == "Long":  # a new subscription replays older trades: count today's only
                        o["long_from"] = now - now % 86400
                o["last_seen"] = now
                if o["key"]:
                    feed.want.add(coin)
                v, b = float(c["dayNtlVlm"]), float(c["dayBaseVlm"])
                prev = coins.get(coin)
                dv, db = (v - prev["v"], b - prev["b"]) if prev else (v, b)
                coins[coin] = {"v": v, "b": b, "t": now}
                if o["key"] and not bootstrap and (dv > 0 or db > 0):
                    o["ctx_sz"] = o.get("ctx_sz", 0) + max(db, 0)
                    o["ctx_ntl"] = o.get("ctx_ntl", 0) + max(dv, 0)
            polls += 1
            bootstrap = False
            while not feed.q.empty():
                fills += _fill(feed.q.get(), state, outcomes, wallets, added, longs, orders)
            # Volume comes from the trade feed, which also catches trades in a market's last seconds
            # (often large buys near $1 just before settlement) that the 24h figures miss. Where the
            # 24h figures have run ahead of the feed for 30s+ (a reconnect, or before the feed), add the gap.
            for oid in live:
                o = outcomes[oid]
                if not o.get("key") or "ctx_sz" not in o or o["key"][3] == "Long":  # a 24h figure can't be differenced past a day
                    continue
                gap_sz = o["ctx_sz"] - o.get("fed_sz", 0) - o.get("top_sz", 0)
                gap_ntl = o.get("ctx_ntl", 0) - o.get("fed_ntl", 0) - o.get("top_ntl", 0)
                if gap_sz <= 0:
                    o.pop("gap_since", None)
                elif now - o.setdefault("gap_since", now) >= 30:
                    a = added[(day, *o["key"])]
                    a[0] += gap_sz
                    a[1] += max(gap_ntl, 0)
                    o["top_sz"] = o.get("top_sz", 0) + gap_sz
                    o["top_ntl"] = o.get("top_ntl", 0) + max(gap_ntl, 0)
                    o.pop("gap_since", None)
            # a market that has left the live list for 30s has settled
            for oid in [k for k in state["pos"] if k not in live]:
                o = outcomes.get(oid)
                if not o:
                    state["pos"].pop(oid)
                elif now - o["last_seen"] > 30 and _settle(oid, o, state, wallets, now):
                    settled += 1
        except Exception as e:  # keep going: a missed poll is caught up by the next one
            errors += 1
            print(f"  hyperliquid poll failed: {e}")
        if time.time() - saved_at >= save_every or time.time() >= end:
            cutoff = time.time() - 2 * 3600
            for k in [k for k, x in coins.items() if x["t"] < cutoff]:
                del coins[k]
                state["fed"].pop(k, None)
            for k in [k for k, x in outcomes.items() if x.get("last_seen", 0) < time.time() - 3 * 86400]:
                del outcomes[k]
                state["pos"].pop(k, None)
            wallets.save()
            orders.save()
            _save_long(longs)
            _save(state, added, wallets.fees)
            saved_at = time.time()
        if time.time() >= end:
            break
        time.sleep(max(0, interval - (time.time() - started)))
    feed.stop.set()
    print(f"hyperliquid: {polls} polls, {errors} errors, {len(coins)} live sides, {fills} fills, "
          f"{settled} settled, {feed.errors} feed reconnects")


def perps_daily():
    """Add each complete UTC day since the last one on file to PERPS: the dollar volume of every
    Hyperliquid perp market (its own and HIP-3 deployers'), from hourly candles (base volume times the
    hour's typical price). A day is final once it ends, so days on file are never re-read."""
    rows = list(csv.DictReader(open(PERPS))) if os.path.exists(PERPS) else []
    start = date.fromisoformat(rows[-1]["d"]) + timedelta(days=1) if rows else date.fromisoformat(PERPS_FROM)
    today = datetime.now(timezone.utc).date()
    if start >= today:
        return
    backfill = (today - start).days > 1
    coins = []
    for dex in [""] + [d["name"] for d in info({"type": "perpDexs"}) if d]:
        meta, ctxs = info({"type": "metaAndAssetCtxs", **({"dex": dex} if dex else {})})
        # reading only yesterday, a market idle for the last 24 hours had no volume then either
        coins += [m["name"] for m, c in zip(meta["universe"], ctxs) if backfill or float(c.get("dayNtlVlm") or 0) > 0]
    ms = lambda d: int(datetime(d.year, d.month, d.day, tzinfo=timezone.utc).timestamp() * 1000)
    vol, markets = defaultdict(float), defaultdict(int)
    for coin in coins:
        t0 = time.time()
        for attempt in range(4):
            try:
                candles = info({"type": "candleSnapshot", "req": {"coin": coin, "interval": "1h", "startTime": ms(start), "endTime": ms(today) - 1}})
                break
            except Exception:
                if attempt == 3:
                    raise
                time.sleep(2 ** attempt * 5)
        seen = set()
        for k in candles:
            d = datetime.fromtimestamp(k["t"] / 1000, timezone.utc).date().isoformat()
            v = float(k["v"]) * (float(k["h"]) + float(k["l"]) + float(k["c"])) / 3
            if v > 0:
                vol[d] += v
                seen.add(d)
        for d in seen:
            markets[d] += 1
        time.sleep(max(0, (20 + len(candles) / 60) / 19 - (time.time() - t0)))  # 1,200 weight a minute
    with open(PERPS, "a" if rows else "w", newline="") as fh:
        w = csv.writer(fh)
        if not rows:
            w.writerow(["d", "volume", "markets"])
        d = start
        while d < today:
            w.writerow([d.isoformat(), round(vol[d.isoformat()], 2), markets[d.isoformat()]])
            d += timedelta(days=1)
    print(f"  {os.path.basename(PERPS)}: {start} to {today - timedelta(days=1)}, {len(coins)} markets read")


def platform_totals():
    """Every HIP-4 outcome market per UTC day, from DefiLlama (dollars; contracts at $1 each), plus all
    of Hyperliquid: `notional_all` / `cash_all` add perps and spot volume (dollars in both measures, as
    they have no $1 contracts) and `fees_all` is perps, spot and outcome fees."""
    def series(url, kind):
        d = get_json(url, {"excludeTotalDataChartBreakdown": "true", "dataType": kind}, timeout=60)
        return {datetime.fromtimestamp(t, timezone.utc).date().isoformat(): v for t, v in d.get("totalDataChart") or []}
    cash, notional = series(LLAMA, "dailyVolume"), series(LLAMA, "dailyNotionalVolume")
    try:
        perps_daily()
    except Exception as e:
        print(f"  hyperliquid perps volume failed: {e}")
    try:  # a day is left blank until perps and spot both have it
        perps = {r["d"]: float(r["volume"]) for r in csv.DictReader(open(PERPS))} if os.path.exists(PERPS) else {}
        spot = series(LLAMA_SPOT, "dailyVolume")
        other = {d: perps[d] + spot[d] for d in cash if d in perps and d in spot}
    except Exception as e:
        print(f"  hyperliquid spot volume failed: {e}")
        other = {}
    try:  # fees users paid on closing or settling, including front-ends' builder fees
        fees = series(LLAMA_FEES, "dailyFees")
    except Exception as e:
        print(f"  hyperliquid platform fees failed: {e}")
        fees = {}
    try:  # a day is left blank until every product has it, so a late one can't shrink the total
        parts = [series(f"https://api.llama.fi/summary/fees/{s}", "dailyFees") for s in LLAMA_FEES_ALL]
        fees_all = {d: sum(p[d] for p in parts) for d in cash if all(d in p for p in parts)}
    except Exception as e:
        print(f"  hyperliquid exchange-wide fees failed: {e}")
        fees_all = {}
    with open(TOTALS, "w", newline="") as fh:
        w = csv.writer(fh)
        w.writerow(["d", "notional", "cash", "fees", "notional_all", "cash_all", "fees_all"])
        for d in sorted(cash):
            n_, c_ = notional.get(d, 0), cash[d]
            w.writerow([d, round(n_, 2), round(c_, 2), round(fees.get(d, 0), 2),
                        round(n_ + other[d], 2) if d in other else "", round(c_ + other[d], 2) if d in other else "",
                        round(fees_all[d], 2) if d in fees_all else ""])
    print(f"  {os.path.basename(TOTALS)}: {len(cash)} days")


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--duration", type=int, default=0, help="seconds to keep polling (0 = one poll)")
    ap.add_argument("--interval", type=int, default=10)
    args = ap.parse_args()
    collect(args.duration, args.interval)
