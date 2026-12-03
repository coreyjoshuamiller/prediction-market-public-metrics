"""Each top-trader wallet's portfolio now: cash plus the present value of its open positions, taken
once a day with the leaderboards.

  Polymarket   cash: pUSD (Polymarket's collateral since late 2026), USDC.e and USDC in the wallet
               on Polygon, read from a public RPC. Positions: Polymarket's data API (v2/value),
               every market at its current price.
  Predict.fun  cash: USDT in the wallet on BNB Chain (public RPC). Positions: outcome tokens the
               wallet moved in the last 7 days, net, at their payout if the market has resolved or
               their last fill price if not (Dune, queries.predict_positions; ~3 credits a day).
               Its public API, which would list positions, now refuses scripts (HTTP 403).
  Hyperliquid  the whole account from its info API (`portfolio`, 20 weight a wallet): spot balances
               and outcome positions at mark price plus perps margin with unrealized PnL, on every
               perp exchange. Hyperliquid doesn't split cash from positions there.

Stored in leaders.json as data["portfolios"][venue][wallet] = [total, cash, positions] (cash and
positions are null where not split), with data["portfolios"]["as_of"][venue] = when it was read.
A venue that fails keeps its last snapshot.
"""
import json
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone

from .dune import run_sql
from .net import get_json
from .queries import predict_positions

POLYGON_RPC = "https://polygon-bor-rpc.publicnode.com"
BSC_RPC = "https://bsc-rpc.publicnode.com"
POLY_CASH = {  # token -> decimals
    "0xC011a7E12a19f7B1f670d46F03B03f3342E82DFB": 6,  # pUSD
    "0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174": 6,  # USDC.e
    "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359": 6,  # USDC
}
BSC_USDT = {"0x55d398326f99059fF775485246999027B3197955": 18}
POLY_VALUE = "https://data-api.polymarket.com/v2/value"
PREDICT_DAYS = 7


def _now():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%MZ")


def cash(rpc, tokens, wallets, chunk=100):
    """{wallet: dollars} summed over `tokens`, by batched balanceOf calls."""
    calls = [(w, t, dec) for w in wallets for t, dec in tokens.items()]
    out = {w: 0.0 for w in wallets}
    for i in range(0, len(calls), chunk):
        part = calls[i:i + chunk]
        body = [{"jsonrpc": "2.0", "id": j, "method": "eth_call",
                 "params": [{"to": t, "data": "0x70a08231" + w[2:].lower().rjust(64, "0")}, "latest"]}
                for j, (w, t, _) in enumerate(part)]
        for attempt in range(4):
            try:
                req = urllib.request.Request(rpc, data=json.dumps(body).encode(),
                                             headers={"Content-Type": "application/json", "User-Agent": "pm-metrics/1.0"})
                res = {r["id"]: r for r in json.load(urllib.request.urlopen(req, timeout=60))}
                if any("result" not in r for r in res.values()) or len(res) < len(part):
                    raise ValueError("incomplete batch")
                break
            except Exception:
                if attempt == 3:
                    raise
                time.sleep(2 ** attempt * 3)
        for j, (w, _, dec) in enumerate(part):
            out[w] += int(res[j]["result"] or "0x0", 16) / 10 ** dec
    return out


def polymarket(wallets):
    money = cash(POLYGON_RPC, POLY_CASH, wallets)

    def value(w):
        try:
            return w, float(get_json(POLY_VALUE, {"user": w}, retries=3)["data"]["value"] or 0)
        except Exception:
            return w, None

    with ThreadPoolExecutor(6) as ex:
        pos = dict(ex.map(value, wallets))
    return {w: [money[w] + pos[w], money[w], pos[w]] for w in wallets if pos[w] is not None}


def predict(wallets, today):
    money = cash(BSC_RPC, BSC_USDT, wallets)
    end = today + timedelta(days=1)  # through now
    rows = run_sql(predict_positions(end - timedelta(days=PREDICT_DAYS), end, wallets), label="predict positions")
    pos = {r["trader"]: float(r["positions"] or 0) for r in rows}
    return {w: [money[w] + pos.get(w, 0.0), money[w], pos.get(w, 0.0)] for w in wallets}


def hyperliquid(wallets):
    from .hyperliquid import info

    out, weight, t0 = {}, 0, time.time()
    for w in wallets:
        for attempt in range(4):
            try:
                pf = dict(info({"type": "portfolio", "user": w}))
                break
            except Exception:
                if attempt == 3:
                    pf = None
                    break
                time.sleep(2 ** attempt * 5)
        weight += 20
        if weight >= 1000:  # 1,200 weight a minute per IP
            time.sleep(max(0, 60 - (time.time() - t0)))
            weight, t0 = 0, time.time()
        hist = (pf or {}).get("day", {}).get("accountValueHistory") or []
        if hist:
            out[w] = [float(hist[-1][1]), None, None]
    return out


VENUES = {"polymarket": polymarket, "predict": predict, "hyperliquid": hyperliquid}


def update(data, today, venues=tuple(VENUES)):
    """Fill data["portfolios"] for every wallet listed in leaders `data` (in place)."""
    pf = data.setdefault("portfolios", {})
    as_of = pf.setdefault("as_of", {})
    for venue in venues:
        listed = sorted({r["address"] for w in (data.get(venue) or {}).values() if isinstance(w, dict) for r in w.get("rows", [])})
        if not listed:
            continue
        t = time.time()
        try:
            got = VENUES[venue](listed, today) if venue == "predict" else VENUES[venue](listed)
        except Exception as e:  # keep the last snapshot
            print(f"  {venue} portfolios failed: {e}")
            continue
        pf[venue] = {w: [None if x is None else round(x) for x in v] for w, v in got.items()}
        as_of[venue] = _now()
        print(f"  {venue} portfolios: {len(got)} of {len(listed)} wallets, ${sum(v[0] for v in got.values()):,.0f} in all "
              f"({time.time() - t:.0f}s)")


if __name__ == "__main__":
    import argparse
    from .trader_kind import LEADERS, _load

    ap = argparse.ArgumentParser()
    ap.add_argument("--venues", default=",".join(VENUES))
    args = ap.parse_args()
    data = _load(LEADERS, {})
    update(data, datetime.now(timezone.utc).date(), args.venues.split(","))
    with open(LEADERS, "w") as fh:
        json.dump(data, fh, separators=(",", ":"))
