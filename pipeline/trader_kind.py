"""Bot or manual: a guess, with a confidence, for every wallet in the top-trader tables.

There is no public list of which wallets are run by programs, so this scores how each wallet's
orders were spaced in short-term price markets during the latest 7 days it traded:

  rate       orders per hour it was active, the most orders it filled in one minute, and the median
             time between its taker orders. A person clicking manages a few orders a minute at most.
  stamina    hours of the day it traded, per day active, and its longest pause. People sleep; a
             wallet that never pauses for more than 4 hours across 5+ days isn't one person clicking.
  multitask  taker orders in a different market within 2 seconds of its previous one.
  breadth    markets traded per day (a 5-minute market lists 288 times a day per asset).
  size       median order size: large, infrequent orders look like someone clicking.
  account    Polymarket only: a plain wallet trading directly. Polymarket's website trades through a
             proxy or Safe account, so a plain wallet is placing orders through the API.

Each signal adds evidence for one side (log-odds, set by hand at the anchors below); the guess is
the side the total favours and the confidence is the logistic of the total, capped lower when the
wallet has few orders. These are judgment calls, not a model fitted to known bots, and the page says so.

An order is one order id: Polymarket's order_hash, predict.fun's orderHash (from Dune), and on
Hyperliquid, whose trade feed has no order ids, a wallet's consecutive fills with the same
transaction (taker) or market and price (resting order), recorded by the collector in
data/hyperliquid/orders/. Each wallet's latest week is cached in data/trader_rhythm.json, so a wallet
that hasn't traded lately keeps the label from the last week it did. A listed wallet with no such
week (inactive for longer than the backfill reached) is scored from its weekly totals instead,
with less to go on and a lower cap on confidence.

  python -m pipeline.trader_kind --backfill-weeks 12 [--hl-backfill]   # one-off, then daily via leaders.py
"""
import argparse
import csv
import gzip
import json
import math
import os
import statistics
import time
from collections import Counter, defaultdict
from datetime import date, datetime, timedelta, timezone

from .dune import run_sql
from .queries import poly_rhythm, predict_rhythm

ROOT = os.path.join(os.path.dirname(__file__), "..")
CACHE = os.path.join(ROOT, "data", "trader_rhythm.json")
LEADERS = os.path.join(ROOT, "data", "leaders.json")
HL_ORDERS = os.path.join(ROOT, "data", "hyperliquid", "orders")
HL_WALLETS = os.path.join(ROOT, "data", "hyperliquid", "wallets")
HL_STATE = os.path.join(ROOT, "data", "hyperliquid", "state.json")
WEEKLY_DIR = os.path.join(ROOT, "data", "leaders_weekly")
VENUES = ("polymarket", "predict", "hyperliquid")
DAYS = 7
FEATURES = ["orders", "taker_orders", "markets", "active_days", "active_hours", "peak_minute", "fast_switches",
            "median_order", "median_taker_gap", "max_gap_h"]


# --- features -----------------------------------------------------------------------------------

def rhythm_of(orders):
    """Features of one wallet's orders [[ms, market, taker, dollars, fills], ...], defined as in
    queries._RHYTHM so every venue is scored alike."""
    orders = sorted(orders)
    taker = [o for o in orders if o[2]]
    minutes = Counter(o[0] // 60000 for o in orders)
    gaps = [(b[0] - a[0]) / 1000 for a, b in zip(taker, taker[1:])]
    return {
        "orders": len(orders), "taker_orders": len(taker), "markets": len({o[1] for o in orders}),
        "active_days": len({o[0] // 86400000 for o in orders}),
        "active_hours": len({o[0] // 3600000 for o in orders}),
        "peak_minute": max(minutes.values()),
        "fast_switches": sum(1 for a, b in zip(taker, taker[1:]) if b[1] != a[1] and b[0] - a[0] <= 2000),
        "median_order": statistics.median(o[3] for o in orders),
        "median_taker_gap": statistics.median(gaps) if gaps else None,
        "max_gap_h": max(b[0] - a[0] for a, b in zip(orders, orders[1:])) / 3.6e6 if len(orders) > 1 else None,
    }


def _clean(f):
    return {k: (round(v, 3) if isinstance(v, float) else v) for k, v in f.items()}


def hl_orders(start, end, wallets=None):
    """{wallet: orders} from the collector's (and the backfill's) order files for days in [start, end)."""
    out = defaultdict(list)
    d = start
    while d < end:
        folder = os.path.join(HL_ORDERS, str(d))
        for name in sorted(os.listdir(folder)) if os.path.isdir(folder) else []:
            with gzip.open(os.path.join(folder, name), "rt") as fh:
                for w, orders in json.load(fh).items():
                    if wallets is None or w in wallets:
                        out[w] += orders
        d += timedelta(days=1)
    return out


def rhythm(venue, start, end, wallets):
    """{wallet: features} for the wallets that placed orders in [start, end)."""
    if venue == "hyperliquid":
        found = {w: rhythm_of(o) for w, o in hl_orders(start, end, set(wallets)).items() if o}
    else:
        sql = (poly_rhythm if venue == "polymarket" else predict_rhythm)(start, end, wallets)
        found = {r["trader"]: {k: r[k] for k in FEATURES} for r in run_sql(sql, label=f"{venue} rhythm {start}")}
    return {w: {"start": str(start), "end": str(end), "basis": "orders", **_clean(f)} for w, f in found.items()}


def totals(venue, wallets, today):
    """Fallback for listed wallets with no recent orders on file: the latest week each was in the
    weekly top list (Polymarket, predict.fun) or its days in the collector's wallet files (Hyperliquid)."""
    out = {}
    if venue == "hyperliquid":
        acc = defaultdict(lambda: [0, 0.0, 0.0, set(), []])  # fills, dollars, maker dollars, markets, days
        d = today - timedelta(days=60)
        while d < today:
            path = os.path.join(HL_WALLETS, f"{d}.json.gz")
            if os.path.exists(path):
                for w, data in json.load(gzip.open(path, "rt")).items():
                    if w in wallets:
                        a = acc[w]
                        for k, v in data.items():
                            if not k.startswith("_"):
                                a[0] += v[3]
                                a[1] += v[0]
                                a[2] += v[2]
                        a[3] |= set(data.get("_m", []))
                        a[4].append(d)
            d += timedelta(days=1)
        for w, (fills, vol, maker, mkts, days) in acc.items():
            if fills:
                out[w] = {"basis": "totals", "start": str(days[0]), "end": str(days[-1] + timedelta(days=1)), "orders": int(fills),
                          "fills": int(fills), "volume": vol, "markets": len(mkts), "active_days": len(days),
                          "maker_share": maker / vol if vol else None, "median_order": vol / fills}
        return out
    folder = os.path.join(WEEKLY_DIR, venue)
    for name in sorted(os.listdir(folder), reverse=True) if os.path.isdir(folder) else []:
        if not wallets - set(out):
            break
        with gzip.open(os.path.join(folder, name), "rt") as fh:
            for r in csv.DictReader(fh):
                w = r["trader"]
                if w in wallets and w not in out and int(r["fills"]):
                    vol, fills = float(r["volume"]), int(r["fills"])
                    out[w] = {"basis": "totals", "start": name[:10], "orders": fills, "fills": fills, "volume": vol,
                              "markets": int(r["markets"]), "active_days": 7,
                              "maker_share": float(r["maker_vol"] or 0) / vol if vol else None, "median_order": vol / fills}
    return out


# --- the guess ----------------------------------------------------------------------------------

def _interp(x, pts):
    """Evidence at x, linear in log10(x) between (x, evidence) anchors and flat beyond them."""
    lx = math.log10(max(x, 1e-9))
    pts = [(math.log10(a), e) for a, e in pts]
    if lx <= pts[0][0]:
        return pts[0][1]
    for (x0, e0), (x1, e1) in zip(pts, pts[1:]):
        if lx <= x1:
            return e0 + (e1 - e0) * (lx - x0) / (x1 - x0)
    return pts[-1][1]


def _n(x):
    return f"{x:,.0f}" if x >= 10 else f"{x:.1f}".rstrip("0").rstrip(".")


def _pl(x, word):
    return f"{_n(x)} {word}" + ("" if _n(x) == "1" else "s")


def _dur(sec):
    return f"{_n(sec)}s" if sec < 120 else f"{_n(sec / 60)} min" if sec < 7200 else f"{_n(sec / 3600)} h"


def _usd(x):
    return f"${x:,.0f}" if x >= 10 else f"${x:.2f}"


def evidence(f, account=None):
    """[(signal, log-odds for bot, reason)] for one wallet's features."""
    out = []
    days = max(f.get("active_days") or 1, 1)
    if f["basis"] == "orders":
        oph = f["orders"] / max(f["active_hours"], 1)
        rate = [(_interp(oph, [(3, -1.5), (10, 0), (30, 1.5), (100, 3)]), f"{_pl(oph, 'order')} per hour active"),
                (_interp(f["peak_minute"], [(3, -0.5), (10, 0), (20, 1.5), (60, 3)]), f"up to {_pl(f['peak_minute'], 'order')} in one minute")]
        if f["taker_orders"] >= 20 and f["median_taker_gap"] is not None:
            g = f["median_taker_gap"]
            rate.append((_interp(g, [(1, 2.0), (3, 0.5), (10, 0), (60, -0.3)]), f"{_dur(g)} median between its taker orders"))
        out.append(("rate", *max(rate)))
        hpd = f["active_hours"] / days
        stamina = (_interp(hpd, [(4, -1.0), (8, -0.3), (12, 0), (16, 1.0), (20, 2.5), (23, 3.5)]) * min(1, days / 3),
                   f"trades {_pl(hpd, 'hour')} a day")
        if days >= 5 and f["max_gap_h"] is not None and f["max_gap_h"] < 4 and stamina[0] < 3:
            stamina = (3.0, f"never paused over 4 hours in {days} days")
        out.append(("stamina", *stamina))
        fs = f["fast_switches"]
        out.append(("multitask", _interp(fs + 0.1, [(1, 0), (3, 0.5), (10, 1.5), (50, 3)]),
                    f"{_pl(fs, 'order')} within 2s of one in another market"))
    else:
        per_day = f["fills"] / days
        out.append(("rate", _interp(per_day, [(10, -1.0), (50, 0), (200, 1.0), (1000, 2.0)]), f"{_pl(per_day, 'fill')} a day"))
    mpd = f["markets"] / days
    out.append(("breadth", _interp(mpd, [(5, -0.8), (20, 0), (60, 0.7), (150, 1.5), (400, 2.5)]), f"{_pl(mpd, 'market')} a day"))
    mo = f["median_order"]
    out.append(("size", _interp(mo, [(5, 0.3), (20, 0), (100, -0.4), (500, -1.0), (2000, -1.5)]),
                f"{'median order' if f['basis'] == 'orders' else 'average fill'} {_usd(mo)}"))
    if account == "wallet":
        out.append(("account", 1.5, "trades from a plain wallet, which takes the API"))
    return out


def label(f, account=None):
    """-> {"kind": "bot" | "manual", "kind_conf": 0.5–0.99, "kind_why": reasons, "kind_basis"}"""
    ev = evidence(f, account)
    s = sum(e for _, e, _ in ev)
    p = 1 / (1 + math.exp(-s))
    kind = "bot" if p >= 0.5 else "manual"
    n = f["orders"]
    cap = min(0.99, 0.5 + 0.5 * n / (n + 5), 0.8 if f["basis"] == "totals" else 1)  # few orders, less sure
    conf = min(max(p, 1 - p), cap)
    sign = 1 if kind == "bot" else -1
    why = [r for _, e, r in sorted(ev, key=lambda x: -x[1] * sign) if e * sign > 0.2][:3]
    when = f"{f['start']} to {f['end']}" if f.get("end") else f"week of {f['start']}" if f.get("start") else "latest days"
    return {"kind": kind, "kind_conf": round(conf, 3), "kind_basis": f["basis"],
            "kind_why": f"{'; '.join(why) or 'mixed signals'} ({_pl(n, 'order' if f['basis'] == 'orders' else 'fill')}, {when})"}


# --- refresh ------------------------------------------------------------------------------------

def _load(path, default):
    try:
        return json.load(open(path))
    except (OSError, ValueError):
        return default


def _better(new, old):
    return old is None or old.get("basis") != "orders" or new["orders"] >= min(old["orders"], 20)


def update(data, today, backfill_weeks=0, venues=VENUES, read=True):
    """Label every wallet listed in leaders `data`, as data["kinds"][venue][wallet] = [kind, confidence,
    reasons, basis] (in place). The latest 7 days are read for
    every listed wallet; with backfill_weeks, earlier weeks are read for wallets still missing.
    read=False labels from what's on file without querying anything."""
    cache = _load(CACHE, {})
    for venue in venues:
        rows = [r for w in (data.get(venue) or {}).values() if isinstance(w, dict) for r in w.get("rows", [])]
        listed = {r["address"] for r in rows}
        if not listed:
            continue
        c = {w: f for w, f in cache.get(venue, {}).items() if w in listed}
        if venue == "hyperliquid" and read:
            _hl_gap(listed)
        for k in range(backfill_weeks + 1) if read else []:
            end = today - timedelta(days=DAYS * k)
            want = listed if k == 0 else {w for w in listed if w not in c}
            if not want:
                break
            try:
                fresh = rhythm(venue, end - timedelta(days=DAYS), end, want)
            except Exception as e:  # keep yesterday's labels rather than fail the leaderboard
                print(f"  {venue} trader rhythm failed: {e}")
                break
            for w, f in fresh.items():
                if _better(f, c.get(w)):
                    c[w] = f
        cache[venue] = c
        fallback = totals(venue, listed - set(c), today)
        account = {r["address"]: r.get("account") for r in rows}
        kinds = {}
        for w in listed:
            f = c.get(w) or fallback.get(w)
            if f:
                kinds[w] = label(f, account.get(w))
        for r in rows:  # labels used to sit on every row; once per wallet is a third of the size
            for k in ("kind", "kind_conf", "kind_basis", "kind_why"):
                r.pop(k, None)
        data.setdefault("kinds", {})[venue] = {w: [k["kind"], k["kind_conf"], k["kind_why"], k["kind_basis"]] for w, k in kinds.items()}
        n = Counter(k["kind"] for k in kinds.values())
        print(f"  {venue} trader types: {n['bot']} bot, {n['manual']} manual, {len(listed) - len(kinds)} unscored "
              f"({sum(1 for k in kinds.values() if k['kind_basis'] == 'totals')} from totals)")
    with open(CACHE, "w") as fh:
        json.dump(cache, fh, separators=(",", ":"), sort_keys=True)


# --- Hyperliquid backfill -----------------------------------------------------------------------

HL_MARKER = os.path.join(HL_ORDERS, "backfill.json")  # {"until": ms}: how far the backfill has read


def _hl_gap(wallets):
    """Once the backfill has run, read the stretch between where it stopped and when the collector
    began recording orders, so no orders are missing in between. Runs once, in the daily refresh."""
    since = _load(HL_MARKER, {}).get("until")
    until = _load(HL_STATE, {}).get("orders_from")
    if since and until and since < until * 1000:
        try:
            hl_backfill(wallets, since, int(until * 1000))
        except Exception as e:
            print(f"  hyperliquid order gap failed: {e}")


def hl_backfill(wallets, from_ms, until_ms, max_pages=6):
    """Each wallet's orders in [from_ms, until_ms), before the collector recorded orders, from its
    fills in Hyperliquid's API, into data/hyperliquid/orders/<day>/backfill-<from_ms>.json.gz.
    userFillsByTime pages 2,000 fills oldest first across everything the account trades, perps
    included, so the latest 7 days are read first and earlier days only for wallets with no outcome
    fills in them, and a wallet whose first page shows it would need more than `max_pages` (it trades
    perps heavily) is left to its weekly totals. Markets count when the collector booked them that day."""
    from .hyperliquid import info

    day_of = lambda ms: datetime.fromtimestamp(ms / 1000, timezone.utc).date()
    scope = defaultdict(set)
    d = day_of(from_ms)
    while d <= day_of(until_ms):
        path = os.path.join(HL_WALLETS, f"{d}.json.gz")
        if os.path.exists(path):
            for w in json.load(gzip.open(path, "rt")).values():
                scope[str(d)] |= set(w.get("_m", []))
        d += timedelta(days=1)
    weight, t0 = 0, time.time()

    def page(w, a, b):
        nonlocal weight, t0
        for attempt in range(5):
            try:
                fills = info({"type": "userFillsByTime", "user": w, "startTime": a, "endTime": b})
                break
            except Exception:
                if attempt == 4:
                    raise
                time.sleep(2 ** attempt * 5)
        weight += 20 + len(fills) // 20
        if weight > 1000:  # 1,200 weight a minute per IP
            time.sleep(max(0, 60 - (time.time() - t0)))
            weight, t0 = 0, time.time()
        return fills

    def fills_between(w, a, b):
        out = []
        for _ in range(max_pages):
            got = page(w, a, b)
            out += got
            if len(got) < 2000:
                return out, True
            span = max(f["time"] for f in got) - min(f["time"] for f in got)
            if len(out) == len(got) and (b - a) / max(span, 1) > max_pages:
                return out, False
            a = max(f["time"] for f in got) + 1
        return out, False

    by_day, skipped = defaultdict(dict), 0
    for i, w in enumerate(sorted(wallets), 1):
        mid = max(from_ms, until_ms - DAYS * 86400000)
        fills, done = fills_between(w, mid, until_ms)
        in_scope = lambda f: f["coin"].startswith("#") and int(f["coin"][1:]) // 10 in scope.get(str(day_of(f["time"])), ())
        if done and mid > from_ms and not any(in_scope(f) for f in fills):
            more, done = fills_between(w, from_ms, mid)
            fills += more
        skipped += not done
        orders, seen = {}, set()
        for f in sorted(fills, key=lambda f: f["time"]) if done else []:
            if not in_scope(f) or f["tid"] in seen:
                continue
            seen.add(f["tid"])
            o = orders.setdefault(f["oid"], [f["time"], int(f["coin"][1:]) // 10, int(f["crossed"]), 0.0, 0])
            o[3] += float(f["px"]) * float(f["sz"])
            o[4] += 1
        for o in orders.values():
            by_day[str(day_of(o[0]))].setdefault(w, []).append([o[0], o[1], o[2], round(o[3], 2), o[4]])
        if i % 50 == 0:
            print(f"  hyperliquid backfill: {i}/{len(wallets)} wallets, {skipped} left to weekly totals")
    for day, ws in by_day.items():
        path = os.path.join(HL_ORDERS, day, f"backfill-{from_ms}.json.gz")
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with gzip.open(path, "wt") as fh:
            json.dump({w: sorted(o) for w, o in ws.items()}, fh, separators=(",", ":"))
    with open(HL_MARKER, "w") as fh:
        json.dump({"until": until_ms}, fh)
    print(f"  hyperliquid backfill: {len(wallets)} wallets, {sum(len(ws) for ws in by_day.values())} wallet-days "
          f"with orders, {skipped} trade too much else to page through")


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--backfill-weeks", type=int, default=0)
    ap.add_argument("--venues", default=",".join(VENUES))
    ap.add_argument("--no-read", action="store_true", help="label from data on file, without querying")
    ap.add_argument("--hl-backfill", action="store_true",
                    help="first read Hyperliquid orders from its API, up to when the collector began recording them")
    args = ap.parse_args()
    today = datetime.now(timezone.utc).date()
    data = _load(LEADERS, {})
    if args.hl_backfill:
        hl = {r["address"] for w in (data.get("hyperliquid") or {}).values() if isinstance(w, dict) for r in w.get("rows", [])}
        st = _load(HL_STATE, {})
        until = int(st.get("orders_from", time.time()) * 1000)
        since = _load(HL_MARKER, {}).get("until") or int(st["feed_started"] * 1000)
        if since < until:
            hl_backfill(hl, since, until)
    update(data, today, args.backfill_weeks, args.venues.split(","), read=not args.no_read)
    with open(LEADERS, "w") as fh:
        json.dump(data, fh, separators=(",", ":"))
