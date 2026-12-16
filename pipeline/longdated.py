"""Longer-dated price markets: contracts on the same financial prices as the rest of the page, but over
a window of more than a day ("What price will Bitcoin hit in December?", "S&P 500 at year end").

They're kept apart from the short-term data (markets.py) so those totals and shares keep their meaning.
Each market gets a horizon from how it's worded or how its series recurs:

  1w  weekly   one calendar week
  1m  monthly  one calendar month (including "by the end of December")
  1y  longer   anything beyond a month: yearly, quarterly, "before 2027", "when will BTC hit 150k"

In scope: levels of a price or index (hit / above / range / up or down / all-time high), and one price
against another. Out of scope, as they aren't a traded price: central bank decisions, economic data,
retail gasoline, GPU rental indexes, and token or company valuations (FDV, IPO market cap).

  python -m pipeline.longdated --backfill 2025-09-01     Polymarket, Kalshi and predict.fun history
  python -m pipeline.longdated --daily                   the last week (also run by pipeline.update)

Polymarket US comes from its session files (pmus.py) and Hyperliquid from the live collector
(hyperliquid.py), each in its own file; all are put together in build_site.py.
"""
import argparse
import csv
import os
import re
from datetime import date, datetime, timedelta, timezone

from .dune import run_sql
from .markets import ASSETS, MON, poly_classify_sql
from .net import get_json

DATA = os.path.join(os.path.dirname(__file__), "..", "data")
OUT = os.path.join(DATA, "long_daily.csv")
FIELDS = ["venue", "d", "asset", "asset_class", "horizon", "notional", "cash"]
LONG_KEY = "__LONG__"  # marks these markets' rows in pmus_daily.csv

# names that only longer-dated listings use
EXTRA = {
    **{t: (l, "Crypto") for t, l in {
        "monero": "XMR", "xmr": "XMR", "avalanche": "AVAX", "uniswap": "UNI", "uni": "UNI", "pumpfun": "PUMP", "pump": "PUMP",
        "lighter": "LIT", "ansem": "ANSEM", "ethena": "ENA", "aave": "AAVE", "world-liberty-financial": "WLFI", "pepe": "PEPE",
        "trump-coin": "TRUMP", "fartcoin": "FARTCOIN", "bittensor": "TAO", "tao": "TAO", "aster": "ASTER", "trx": "TRX", "strk": "STRK",
        "polkadot": "DOT", "hype": "HYPE", "stellar": "XLM"}.items()},
    "crude-oil": ("WTI Oil", "Commodities"), "crude-oil-cl": ("WTI Oil", "Commodities"), "wti-crude-oil-wti": ("WTI Oil", "Commodities"),
    "gold-gc": ("Gold", "Commodities"), "silver-si": ("Silver", "Commodities"), "natural-gas-ng": ("Nat Gas", "Commodities"),
    **{t: (t.capitalize(), "Commodities") for t in ["corn", "wheat", "soybean", "coffee", "cocoa", "sugar", "lithium", "nickel"]},
    **{f"{n}-{t}": (t.upper(), "Equities") for n, t in [
        ("nvidia", "nvda"), ("microsoft", "msft"), ("google", "googl"), ("tesla", "tsla"), ("apple", "aapl"), ("amazon", "amzn"),
        ("netflix", "nflx"), ("palantir", "pltr"), ("meta", "meta")]},
    "silver-xagusd": ("Silver", "Commodities"), "gold-xauusd": ("Gold", "Commodities"), "crude-oil-wti": ("WTI Oil", "Commodities"),
    "lcattle": ("Live Cattle", "Commodities"),
    "sp-500": ("S&P 500", "Equities"), "es": ("S&P 500", "Equities"), "nikkei": ("Nikkei", "Equities"), "nikkei-225": ("Nikkei", "Equities"),
    "kospi": ("KOSPI", "Equities"), "nvidia": ("NVDA", "Equities"), "tesla": ("TSLA", "Equities"), "apple": ("AAPL", "Equities"),
    "google": ("GOOGL", "Equities"), "goog": ("GOOGL", "Equities"), "amazon": ("AMZN", "Equities"), "microsoft": ("MSFT", "Equities"),
    "netflix": ("NFLX", "Equities"), "palantir": ("PLTR", "Equities"), "strc": ("STRC", "Equities"),
    **{f"{n}-year-treasury-yield": ("UST Yields", "FX & Rates") for n in (2, 5, 7, 10, 20, 30)},
}
NAMES = {**ASSETS, **EXTRA}
# single stocks are stored together: there are dozens, all small, and Dune bills every row returned
INDICES = {"S&P 500", "Nasdaq 100", "Dow", "Russell 2000", "NYSE Comp", "DAX", "Hang Seng", "Nikkei", "FTSE 100", "KOSPI"}


def label(name):
    """ASSETS-style (label, class), with every single stock and ETF as 'Single stocks'."""
    a, c = NAMES[name]
    return ("Single stocks", c) if c == "Equities" and a not in INDICES else (a, c)


def names_sql():
    rows = ",\n    ".join("('%s', '%s', '%s')" % (k, *(x.replace("'", "''") for x in label(k))) for k in NAMES)
    return f"(VALUES\n    {rows}\n  ) AS a(name, asset, asset_class)"


# --- Polymarket: by event slug (or the market's own) ----------------------------------------
MO = rf"(?:{MON[3:-1]}|jan|feb|mar|apr|jun|jul|aug|sept?|oct|nov|dec)"
END = r"(?:-[0-9]{4})?(?:-[0-9]+)*$"
# (regex with the asset as group 1, horizon). First match wins.
POLY = [
    (rf"^what-price-will-(.+?)-hit-{MO}-[0-9]{{1,2}}-(?:{MO}-)?[0-9]{{1,2}}(?:-[0-9]{{4}})?(?:-[0-9]+)*$", "1w"),
    (r"^(?:what-)?(?:price-)?will-(.+?)-hit-week-of-", "1w"),
    (rf"^(.+?)-week-{MO}-[0-9]+", "1w"),
    (rf"^(.+?)-(?:up-or-down|above|close|price|hit)(?:-.*)?-(?:this-week|week(?:ly)?-(?:of-)?{MO})", "1w"),
    (rf"^what-price-will-(.+?)-hit-in-{MO}{END}", "1m"),
    (rf"^(?:what-)?(?:price-)?will-(.+?)-hit-*(?:in|by|by-end-of|by-the-end-of)-{MO}{END}", "1m"),
    (rf"^(.+?)-up-or-down-in-{MO}{END}", "1m"),
    (r"^(.+?)-(?:hit|settle|over-under)-jun-2026", "1y"),  # six-month markets listed in December 2025
    (r"^(.+?)-(?:hit|close|settle|over-under|above)-(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)-[0-9]{4}", "1m"),
    (rf"^(.+?)-above-(?:in|end-of)-{MO}{END}", "1m"),
    (rf"^how-(?:high|low)-will-(?:the-)?(.+?)-(?:go|get)-in-{MO}{END}", "1m"),
    (r"^what-(?:price-)?will-(.+?)-hit-(?:in|by|before|by-end-of)-[0-9]{4}", "1y"),
    (r"^(?:what-)?(?:price-)?will-(.+?)-(?:hit|close-at)-in-[0-9]{4}", "1y"),
    (r"^(.+?)-above-[0-9]+k?-till-", "1y"),
    (r"^how-(?:high|low)-will-(?:the-)?(.+?)-(?:go|get)-(?:(?:before|by|in)-[0-9]{4}|by-)", "1y"),
    (r"^(.+?)-(?:new-)?all-time-high-(?:by|before|in)", "1y"),
    (r"^when-will-(.+?)-(?:hit|reach)-", "1y"),
    (r"^will-(.+?)-(?:hit|reach|dip-to)-[0-9]+[0-9pkmt.]*-(?:or-[0-9]+[0-9pkmt.]*-first|before|by|in)", "1y"),
    (r"^(.+?)-(?:[0-9]+-)?close-price-end-of-[0-9]{4}", "1y"),
    (r"^will-(.+?)-outperform-", "1y"),
]


# every pattern above needs one of these, so most of the listing table is dropped before classifying
P_WORDS = "hit|week|up-or-down|above|close|settle|over-under|will-the-|year-treasury|all-time-high|reach|dip-to|outperform"


def poly_sql(slug):
    """CASE expressions (name, horizon) for a slug column."""
    name = " ".join(f"WHEN regexp_like({slug}, '{rx}') THEN regexp_extract({slug}, '{rx}', 1)" for rx, _ in POLY)
    hz = " ".join(f"WHEN regexp_like({slug}, '{rx}') THEN '{h}'" for rx, h in POLY)
    return f"CASE {name} END", f"CASE {hz} END"


def poly_markets_cte():
    """`lm`: condition_id, asset, asset_class, horizon of every longer-dated price market, leaving out
    whatever the short-term classifier counts (queries._poly_markets_cte: the same choice of slug).
    One pass over the listing table, because Dune re-reads it for every reference."""
    ne, he = poly_sql("ev")
    nm, hm = poly_sql("ms")
    ev_tok, ms_tok = poly_classify_sql("ev")[0], poly_classify_sql("ms")[0]
    short = ", ".join(f"'{k}'" for k in ASSETS)
    return f"""
lg AS (
  SELECT condition_id, max(event_slug) AS ev, max(market_slug) AS ms
  FROM polymarket.gamma_markets_0001
  WHERE regexp_like(event_slug || ' ' || market_slug, '{P_WORDS}')
  GROUP BY 1
),
lc AS (
  SELECT from_hex(substr(condition_id, 3)) AS condition_id, {ne} AS n1, {he} AS h1, {nm} AS n2, {hm} AS h2,
    CASE WHEN ms LIKE '%-week-%' THEN {ms_tok} ELSE coalesce({ev_tok}, {ms_tok}) END AS short_tok
  FROM lg
),
lm AS (
  SELECT lc.condition_id, coalesce(a.asset, b.asset) AS asset, coalesce(a.asset_class, b.asset_class) AS asset_class,
    IF(a.asset IS NOT NULL, lc.h1, lc.h2) AS horizon
  FROM lc
  LEFT JOIN {names_sql()} ON a.name = lc.n1
  LEFT JOIN {names_sql().replace('AS a(', 'AS b(')} ON b.name = lc.n2
  WHERE (lc.n1 IS NOT NULL OR lc.n2 IS NOT NULL) AND (a.asset IS NOT NULL OR b.asset IS NOT NULL)
    AND coalesce(lc.short_tok, '') NOT IN ({short})
)"""


def poly_daily_sql(start, end):
    from .queries import TRADES
    return f"""
WITH {poly_markets_cte()}
SELECT date(tr.block_time) AS d, lm.asset, lm.asset_class, lm.horizon,
  round(sum(tr.shares)) AS notional, round(sum(tr.amount)) AS cash
FROM {TRADES} tr JOIN lm ON lm.condition_id = tr.condition_id
WHERE tr.block_time >= timestamp '{start}' AND tr.block_time < timestamp '{end}' AND tr.is_taker_side
GROUP BY 1, 2, 3, 4
HAVING sum(tr.shares) >= 1
"""


# --- Kalshi: by series ------------------------------------------------------------------------
KALSHI = "https://api.elections.kalshi.com/trade-api/v2"
# after the asset, what a price series' ticker can end in; anything else (KPIs, CEO changes,
# holdings, reserves...) isn't a price market
K_WEEK = r"A?W|HW|MAXW|MINW"
K_MONTH = r"MON|MAXMON|MINMON|MAXMM?|MINMM?|HIGHM|LOWM|(?:10|2|5|7|30)AM|EVENT"  # EVENT: the price after a Fed decision, CPI..., listed weeks ahead
K_LONG = (r"Y|MAXY?|MINY?|MAX[0-9]+|MIN[0-9]+|20[0-9]{5}|[0-9]+VS[0-9]+|VS[A-Z]+|POS|DIRY|(?:MAX)?ATH|PRICE|WHEN|D[0-9]{2}|"
          r"HIT[0-9]+K?|(?:HIT|ABOVE[0-9]*)BY|MAXQ|MINQ|MAX100INAUG|[0-9]{3,5}|[0-9]+YRRATE[0-9]{2}|YLD|Q")
K_EXTRA = {"KXTNOTEW": ("UST Yields", "FX & Rates", "1w"), "KXNGASMAX": ("Nat Gas", "Commodities", "1y"),
           "KXNGASMIN": ("Nat Gas", "Commodities", "1y"), "KXCRYPTORETURNY": ("Multiple coins", "Crypto", "1y")}
K_EXCLUDE = re.compile(r"^KX(MU|META|COIN|HOOD|NVDA|TSLA|AMZN|GOOG|OPEN|LINK(?!M(?:AX|IN)Y)|RATE|OIL|SI(?!LVER))")  # stock names here are KPIs, not prices


def kalshi_classify(series):
    """/series entry -> (asset, asset_class, horizon), or None."""
    t, freq = series["ticker"], series.get("frequency")
    if t in K_EXTRA:
        return K_EXTRA[t]
    if freq in ("fifteen_min", "hourly", "daily") or K_EXCLUDE.match(t):
        return None
    full = re.sub(r"^KX", "", t)
    for key in sorted(NAMES, key=len, reverse=True):
        k = key.upper().replace("-", "")
        if not full.startswith(k):
            continue
        rest = full[len(k):]
        for rx, hz in ((K_WEEK, "1w"), (K_MONTH, "1m"), (K_LONG, "1y")):
            if re.fullmatch(rx, rest):
                return (*label(key), "1w" if freq == "weekly" else hz)
        if not rest and freq in ("weekly", "monthly"):
            return (*label(key), {"weekly": "1w", "monthly": "1m"}[freq])
    return None


def kalshi_series():
    out = {}
    for cat in ("Crypto", "Financials", "Commodities"):
        for s in get_json(f"{KALSHI}/series", {"category": cat}).get("series", []):
            c = kalshi_classify(s)
            if c:
                out[s["ticker"]] = c
    return out


def kalshi_daily_sql(start, end, series):
    vals = ", ".join(f"('{t}', '{a.replace(chr(39), '')}', '{c}', '{h}')" for t, (a, c, h) in sorted(series.items()))
    # contracts come from the trade report too: the market report files some series under another name
    # (KXBTCMAXMON as "KXBTCMAXMON-BTC"); the two agree on volume
    return f"""
WITH k(series, asset, asset_class, horizon) AS (VALUES {vals})
SELECT t.date AS d, k.asset, k.asset_class, k.horizon,
  round(sum(cast(t.contracts_traded AS double))) AS notional,
  round(sum(cast(t.price AS double) * cast(t.contracts_traded AS double)) / 100) AS cash
FROM kalshi.trade_report t JOIN k ON k.series = split_part(t.ticker_name, '-', 1)
WHERE t.date >= '{start}' AND t.date < '{end}'
GROUP BY 1, 2, 3, 4
"""


# --- predict.fun: by question title -----------------------------------------------------------
PMON = r"(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*"
P_VERB = r"(?:reach|dip to|hit|close)"
# the name in a title -> NAMES key; "Gold (GC)" style titles are read by the ticker in brackets
PREDICT = [  # (regex on the title, horizon)
    (rf"(?i)^will .+? {P_VERB}.*\bweek of\b", "1w"),
    (rf"(?i)^will .+? {P_VERB}.*[0-9] {PMON} [0-9]{{1,2}} ?[-–] ?(?:{PMON} )?[0-9]{{1,2}}", "1w"),
    (rf"(?i)^will .+? {P_VERB} .*[0-9] (?:in|by end of|by the end of) {PMON}(?: [0-9]{{4}})?\?*$", "1m"),
    (rf"(?i)^.+ Up or Down in {PMON}", "1m"),
    (rf"(?i)^will .+? {P_VERB} .*[0-9kKmM] (?:by|before|in) ", "1y"),
    (rf"(?i)^will .+? hit \$?[0-9.,]+k? or \$?[0-9.,]+k? first", "1y"),
]
P_SKIP = r"(?i)(FDV|market cap|IPO|valuation|rental|implied vol)"


def predict_daily_sql(start, end):
    """Titles live in two places: UMA adapter questions (yes/no markets) and the neg-risk adapter's
    question data (one-of-many markets). Both name the question that the outcome tokens settle on."""
    hz = " ".join(f"WHEN regexp_like(title, '{rx}') THEN '{h}'" for rx, h in PREDICT)
    title = r"trim(regexp_extract(from_utf8({}), 'title: (.*?), description:', 1))"
    tok = lambda t: f"SELECT token0 AS token, conditionId FROM predict_bnb.{t} UNION ALL SELECT token1, conditionId FROM predict_bnb.{t}"
    fills = lambda t: f"""SELECT evt_block_date AS d, IF(makerAssetId = 0, takerAssetId, makerAssetId) AS token,
    CAST(IF(makerAssetId = 0, takerAmountFilled, makerAmountFilled) AS double) / 1e18 AS sh,
    CAST(IF(makerAssetId = 0, makerAmountFilled, takerAmountFilled) AS double) / 1e18 AS amt
  FROM predict_bnb.{t} WHERE evt_block_date >= DATE '{start}' AND evt_block_date < DATE '{end}' AND taker = contract_address"""
    return f"""
WITH q AS (
  SELECT qid, CASE {hz} END AS horizon,
    lower(coalesce(regexp_extract(title, '\\(([A-Z0-9]{{1,6}})\\)', 1),
                   regexp_extract(title, '(?i)^(?:will )?(?:the price of )?(.+?) (?:reach|dip to|hit|close|up or down)', 1))) AS name
  FROM (
    SELECT questionID AS qid, {title.format('ancillaryData')} AS title FROM predict_bnb.umacompatiblectfadapter_evt_questioninitialized
    UNION ALL
    SELECT questionId, {title.format('data')} FROM predict_bnb.negriskadapter_evt_questionprepared
  ) WHERE NOT regexp_like(title, '{P_SKIP}')
),
lm AS (
  SELECT DISTINCT p.conditionId, a.asset, a.asset_class, q.horizon
  FROM (
    SELECT conditionId, questionId FROM predict_bnb.conditionaltokens_evt_conditionpreparation
    UNION ALL SELECT conditionId, questionId FROM predict_bnb.yieldbearingconditionaltokens_evt_conditionpreparation
  ) p JOIN q ON q.qid = p.questionId AND q.horizon IS NOT NULL
  JOIN {names_sql()} ON a.name = replace(q.name, ' ', '-')
),
tok AS (
  SELECT DISTINCT token, conditionId FROM (
    {tok('ctfexchange_evt_tokenregistered')} UNION ALL {tok('negriskctfexchange_evt_tokenregistered')}
  )
),
f AS ({fills('ctfexchange_evt_orderfilled')} UNION ALL {fills('negriskctfexchange_evt_orderfilled')})
SELECT f.d, lm.asset, lm.asset_class, lm.horizon, round(sum(f.sh)) AS notional, round(sum(f.amt)) AS cash
FROM f JOIN tok ON tok.token = f.token JOIN lm ON lm.conditionId = tok.conditionId
GROUP BY 1, 2, 3, 4 HAVING sum(f.sh) >= 1
"""


# --- storage ------------------------------------------------------------------------------------

def read():
    return list(csv.DictReader(open(OUT))) if os.path.exists(OUT) else []


def store(venue, rows, start, end):
    """Replace `venue`'s days in [start, end) with `rows`."""
    keep = [r for r in read() if not (r["venue"] == venue and str(start) <= r["d"] < str(end))]
    new = [{"venue": venue, "d": str(r["d"])[:10], "asset": r["asset"], "asset_class": r["asset_class"], "horizon": r["horizon"],
            "notional": int(float(r["notional"] or 0)), "cash": int(float(r["cash"] or 0))} for r in rows]
    out = sorted(keep + new, key=lambda r: [r[k] for k in FIELDS[:5]])
    with open(OUT, "w", newline="") as fh:
        w = csv.DictWriter(fh, fieldnames=FIELDS)
        w.writeheader()
        w.writerows(out)
    print(f"  long_daily.csv: {venue} {start} to {end}: {len(new)} rows, {sum(r['notional'] for r in new) / 1e6:,.1f}M contracts")


def window(start, end, venues=("polymarket", "kalshi", "predict")):
    """Each venue on its own: one source being late or broken doesn't hold back the others."""
    for v in venues:
        try:
            sql = {"polymarket": lambda: poly_daily_sql(start, end), "predict": lambda: predict_daily_sql(start, end),
                   "kalshi": lambda: kalshi_daily_sql(start, end, kalshi_series())}[v]()
            store(v, run_sql(sql, label=f"long {v} {start}"), start, end)
        except Exception as e:
            print(f"  longer-dated {v} failed: {e}")


def daily(today):
    """Kalshi reports can land days late, so it re-reads 10 days like the short-term series."""
    window(today - timedelta(days=4), today, ("polymarket",))
    window(today - timedelta(days=10), today, ("kalshi",))
    if today.weekday() == 0:  # under $1M a month since mid-2026, and each query costs ~4 credits
        window(today - timedelta(days=10), today, ("predict",))


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--backfill", help="YYYY-MM-DD")
    ap.add_argument("--venues", default="polymarket,kalshi,predict")
    ap.add_argument("--daily", action="store_true")
    a = ap.parse_args()
    today = datetime.now(timezone.utc).date()
    if a.backfill:
        window(date.fromisoformat(a.backfill), today, a.venues.split(","))
    if a.daily:
        daily(today)
