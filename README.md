# Short-Term Price Markets dashboard

Polymarket vs Kalshi vs Predict.fun vs Hyperliquid metrics for contracts that settle on a financial price within one day:
Up/Down (5m, 15m, 1h, 4h, daily), above/below strike ladders, price ranges and same-day
touch markets, across crypto, equities, commodities, and FX/rates.

The site is static (`site/`) and served by GitHub Pages. Two GitHub Actions keep it fresh:

| Workflow | Schedule | What it does |
|---|---|---|
| `daily.yml` | triggered from cron (13:40, 16:40, 19:40, 22:40 UTC) and by the order-book chain when data is stale | Runs `pipeline/refresh.py`, which picks **full** (first run of the UTC day: Dune history, fees, Kalshi, Polymarket US, Predict.fun, leaderboards), **light** (a source is still missing yesterday: re-pull Kalshi and Polymarket US, ~1 credit, plus Predict.fun if it's the one missing; max 4 attempts/day) or **skip**. Then commits and deploys |
| `orderbook.yml` | continuous: each run dispatches the next (cron every 3h restarts the chain if it breaks) | Also collects Hyperliquid outcome-market volume every 10s and follows its trade feed (`pipeline/hyperliquid.py`), since its API keeps no history. Samples the live 15m BTC/ETH/SOL/XRP/BNB order books (Polymarket, Kalshi, Predict.fun) once a minute for ~54 minutes, commits, deploys, and after 13:40 UTC triggers `daily.yml` if data is stale |
| `deploy.yml` | on pushes to `site/` code | Redeploys the page |

GitHub's cron is best-effort (runs can be hours late or dropped), which is why the daily refresh has several triggers and decides for itself whether to do anything. State lives in `data/refresh_state.json`. To force a run, use **Actions → Daily refresh → Run workflow** and pick a mode.

## What's on the page

- **Volume by market**: stacked by market (asset × duration), asset, duration, asset class or contract type. Day, week or month buckets, over the last 30 days to 12 months.
- **Traders per market**: unique Polymarket Intl and Predict.fun wallets, makers and takers, per period. Kalshi and Polymarket US don't publish account-level trades.
- **Share of platform volume**: in-scope volume as a % of each venue's total (Polymarket Intl, Polymarket US, Kalshi, Predict.fun), plus a head-to-head of the venues.
- **Volume concentration**: how Polymarket Intl and Predict.fun volume is spread across wallets (7d and 30d windows): share of volume by the top X% of wallets, percentile tiers, wallet-size bands, Gini, and a weekly trend of top 1% / 5% / 10% share. Refreshed weekly by `pipeline/concentration.py`.
- **Top traders**: Polymarket and Predict.fun wallets ranked from on-chain fills, with realized PnL, contracts, maker %, and names / linked X handles from each venue's profiles. 7d (daily) and 30d (weekly) are exact rolling queries; 8 weeks, 13 weeks and all time are sums of stored weekly top lists (`data/leaders_weekly/`, each week queried once when it completes; top 1,000 per week, 2,000 for weeks before 2026-10-26), so a wallet's weeks outside a week's list aren't counted (the page shows the largest such cut-off). Kalshi uses its public Crypto and Financials leaderboards. Predict.fun has no outcome table on Dune, so its PnL reads each token's outcome from mint order (the exchange splits collateral as [Up, Down]; see `queries.predict_leaders`). PnL is net of fees actually paid plus maker rebates: Polymarket's Dune `fee` scaled to DefiLlama's daily totals before 2026-04-29 (`queries._poly_fee_scale`) and rebates estimated per market from its rebate rate (`queries._poly_pnl`); predict.fun's refunds and rebates read from its fee contracts' logs (`queries._predict_fee_rows`). Stored weeks carry `pnl_v`; a long window shows no PnL unless all its weeks have the current one (`leaders.rebuild_pnl` re-does stored weeks; the last 13 were rebuilt on 2026-12-03; predict.fun's 2026-02-02 to 08-24 were rebuilt on 2026-12-30 to 2027-01-01, and its weeks before that carry PnL from an exact per-fill join of refunds and rebates, which matched the current query to within $2.5k a week across the top 2,000 wallets on the 43 weeks both computed; from 2026-12-30, when the next Dune credit cycle has begun, the daily refresh rebuilds Polymarket's older weeks 10 a day, newest first: `PNL_REBUILD_FROM`, `PNL_REBUILD_PER_DAY`).
- **Portfolio**: each listed wallet's cash plus the present value of its open positions, read daily (`pipeline/portfolios.py`). Polymarket: pUSD/USDC.e/USDC balances on Polygon via public RPC plus `data-api.polymarket.com/v2/value` (the v1 data API now returns 410). Predict.fun: USDT on BNB Chain via public RPC plus outcome tokens moved in the last 7 days, valued at payout or last price (`queries.predict_positions`, ~3 Dune credits a day); its GraphQL API now returns 403 to scripts. Hyperliquid: the `portfolio` info request's latest account value (20 weight a wallet, ~12 minutes a day).
- **Trader types**: each Polymarket, Predict.fun and Hyperliquid wallet in those tables gets a Bot or Manual guess with a confidence (`pipeline/trader_kind.py`), scored from how its orders were spaced in the latest 7 days it traded: orders per active hour, the most in one minute, median time between taker orders, hours a day active and longest pause, taker orders in different markets within 2 seconds, markets per day, median order size, and (Polymarket) whether it trades from a plain wallet, which only the API allows. Evidence weights are set by hand, not fitted to known bots. Polymarket and Predict.fun order times come from Dune (`queries.poly_rhythm` / `predict_rhythm`, the listed wallets only); Hyperliquid's from the collector, which records each wallet's orders in `data/hyperliquid/orders/` (backfilled from `userFillsByTime` before December 2026). Each wallet's latest week is kept in `data/trader_rhythm.json`; a wallet with none is scored from its weekly totals, with confidence capped at 80%.
- **Fees**: Gross or Net of maker rebates (`pipeline/rebates.py`). Net subtracts maker rebates only, not referrals, taker rebates, liquidity rewards or market-maker programmes. Polymarket Intl uses its rate by date (100% through 2026-01-14, then 20% crypto, 25% finance) and on-chain payouts for the platform total; Predict.fun uses rebates measured from its fee contracts; Polymarket US uses its filed coefficient, assuming the top tier since 2026-10-19; Kalshi has no per-fill maker rebate on in-scope series, so net = gross. Predict.fun's gross is the recorded fee minus the refund in the same transaction (`queries.predict_fee_flows`), since `OrderFilled.fee` is only the most an order could be charged.
- **Liquidity rewards**: what Kalshi and Polymarket Intl pay for resting orders across their whole platforms, daily, weekly or monthly, by category (`pipeline/rewards.py`). Kalshi is the size of its reward pools (an upper limit). Polymarket is actual on-chain payouts; the category split comes from its posted reward rates (saved daily since 2026-11-09) and, before that, each paid wallet's maker volume.
- **Order book liquidity**: dollars at the best bid and offer, depth within 5¢, spread, and how depth evolves through the 15-minute window.

## Trader overlap page (`site/overlap/`)

A second page, served at `/overlap/`, asks how many traders use both prediction markets and perps on
the same venue. It is built by hand, not by the scheduled workflows:

```bash
python3 -m pipeline.overlap_poly deposits    # Dune: every Perps account and the wallet that funded it (~25 credits)
python3 -m pipeline.overlap_poly wallets     # Dune: every Polymarket wallet each account owns (~25 credits)
python3 -m pipeline.overlap_poly crawl       # Perps API: weekly fills per account (resumable, ~100 minutes)
python3 -m pipeline.overlap_poly queries     # Dune: overlap against prediction-market trades (~4 queries)
python3 -m pipeline.overlap_hl sample        # Hyperliquid: latest trades on every live outcome market
python3 -m pipeline.overlap_hl portfolios    # Hyperliquid: perps volume per outcome wallet (60 a minute)
python3 -m pipeline.overlap_hl leaderboard
python3 -m pipeline.overlap_hl holders       # Hyperliquid: which active perps accounts hold outcome positions (~40 minutes)
python3 -m pipeline.overlap_hl firsts        # Hyperliquid: each outcome wallet's own fill history, by week (several hours)
python3 -m pipeline.overlap_build            # -> site/overlap/data/overlap.json
```

- **Polymarket.** Perps match off-chain, but collateral only enters through the Perps exchange
  contract on Polygon (`0xDCa4…17d2`, from `/v1/info/exchange`). Its Deposit event names the paying
  wallet and the Perps account credited, which lists every account. A Perps account is the user's
  signer address, and a user can own several wallets, so `wallets` finds them all on-chain: deposit
  wallets (factory `0x0000…cc07`, whose creation event carries the owner), Safes
  (`polymarket_polygon.users_safe_proxies`) and email-login proxies (address derived with CREATE2,
  then checked against `users_magic_wallet_proxies`, which has no owner column). Each account's
  weekly activity comes from the public Perps API (`/v1/info/fills?address=`); the leaderboard there
  only lists the top 1,000 per window, so it can't enumerate accounts.
- **Dune limits that shaped the queries.** This plan can't upload private tables and a query can't
  exceed about 1 MB, so the account list travels inside the SQL as 6-byte wallet prefixes (base64)
  and weekly bitmasks (`overlap_poly._cte`). Results are billed by size (about 10 credits per MB), so
  per-account results come back packed, 1,000 accounts to a row.
- **Hyperliquid.** Outcome markets and perps share one account. Outcome traders come from this
  repo's trade feed (price markets, since 2026-11-12) plus one snapshot of the trades the websocket
  replays for every live outcome market. `portfolio` gives each wallet's perps volume over the
  trailing day, week, month and all time. For the other direction, `spotClearinghouseState` lists
  outcome positions as `+<id>` balances at 2 weight a request, so every leaderboard account with
  perps volume in the last month is checked for a current outcome position.

## Data sources

| Data | Source |
|---|---|
| Polymarket Intl (on-chain) trades, markets, resolutions | Dune `polymarket_polygon.market_trades_raw`, `polymarket.gamma_markets_0001` (event and market slugs), `polymarket.markets_raw` (tags, winning tokens) |
| Polymarket US (CFTC-regulated, off-chain) trades | Public daily time-and-sales files: `polymarketexchange.com/files/time-and-sales/manifest.json` |
| Kalshi per-series daily contracts and cash volume, platform totals | Dune `kalshi.market_report` / `kalshi.trade_report` |
| Predict.fun (BNB Chain) fills, Up/Down markets, platform totals | Dune `predict_bnb.*` (decoded contracts): `ctfexchange_evt_orderfilled`, the Chainlink Up/Down adapter's `roundcreated`, UMA `questioninitialized` titles, `conditionpreparation`, `tokenregistered` |
| Kalshi series metadata and event lengths | `api.elections.kalshi.com/trade-api/v2/series` and `/events` |
| Hyperliquid outcome-market volume (HIP-4) | Collected live from `api.hyperliquid.xyz/info` `spotMetaAndAssetCtxs` (24h volume per market) and `outcomeMeta`; state in `data/hyperliquid/state.json` |
| Hyperliquid wallets, trader counts, top traders, concentration, estimated fees | Public trades websocket (`wss://api.hyperliquid.xyz/ws`, both wallets on every fill) followed by the same job; per-wallet daily totals in `data/hyperliquid/wallets/`, positions in `state.json`; `pipeline/hyperliquid_stats.py` |
| Hyperliquid platform totals (whole exchange) and fees | DefiLlama `api.llama.fi/summary/dexs/hyperliquid-outcomes` and `dexs/hyperliquid-spot-orderbook` (volume), `summary/fees/hyperliquid-perps`, `-spot-orderbook` and `-outcomes` (fees); perps volume from `api.hyperliquid.xyz/info` `candleSnapshot` (hourly, every perp on every dex), kept in `data/hyperliquid_perps_daily.csv` |
| Longer-dated price markets (more than a day) | `pipeline/longdated.py`: Polymarket, Kalshi (`trade_report`) and Predict.fun from Dune into `data/long_daily.csv`; Polymarket US rows keyed `__LONG__` in `data/pmus_daily.csv`; Hyperliquid from the live collector in `data/hyperliquid/long_daily.csv` |
| Hyperliquid 15-minute order books | `l2Book` for the busiest 15m “above X” market per asset (BTC, ETH) |
| Kalshi liquidity reward pools | `api.elections.kalshi.com/trade-api/v2/incentive_programs` (public; liquidity pools from 2025-09-24) |
| Polymarket Intl liquidity rewards | Dune `erc20_polygon.evt_Transfer` from its two reward wallets, split using `market_trades_raw` and `polymarket.markets_raw` tags |
| Polymarket Intl posted reward rates (saved daily) | `clob.polymarket.com/rewards/markets/current`, with tags from `gamma-api.polymarket.com/markets` |
| Kalshi leaderboard | `api.elections.kalshi.com/v1/social/leaderboard` (unofficial) |
| Polymarket profiles (name, X handle) | `gamma-api.polymarket.com/public-profile` |
| Order books | Polymarket CLOB `/book`, Kalshi `/markets/{ticker}/orderbook`, Predict.fun REST `/v1/categories/{slug}` then `/v1/markets/{id}/orderbook` (needs `PREDICT_API_KEY`) |
| Predict.fun account names | REST `/v1/account/{address}` (needs `PREDICT_API_KEY`; `pipeline/predict_api.py`). It has no X handle, so `data/predict_profiles.json` keeps the handles it already has and new wallets get none |

## Definitions

- **Notional** counts contracts traded, each worth $1 at settlement. For Polymarket it's taker-side shares per fill; for Kalshi it's contracts. This is the default because it's comparable across venues.
- **Cash** counts dollars paid: the Polymarket taker's USDC, and Kalshi yes-price × contracts.
- Polymarket.com shows roughly 2× these numbers, because it counts both legs of every trade.
- **Polymarket US** is a separate, off-chain exchange that Dune can't see. It's ingested from the exchange's daily time-and-sales files (`pipeline/pmus.py`), which have symbol, price and quantity but no account IDs or taker side. So it has volume only: no trader counts or leaderboard, and cash is price × quantity. Sessions run 5pm–5pm ET, so the latest UTC day fills in a day later.
- **Predict.fun** is a Polymarket-style exchange on BNB Chain (`pipeline/queries.py`, `predict_activity`). Only its Up/Down markets are in scope, found on-chain: 5m/15m rounds from its Chainlink Up/Down adapter (asset from the price feed ID, `markets.PREDICT_FEEDS`) and hourly/daily markets from UMA question titles (`markets.PREDICT_TITLE_WORDS`). Notional is taker-side shares, cash the taker's USDT, fees the on-chain `fee` on every fill (a buyer's fee is in shares, valued at the fill price). A feed or title that isn't mapped yet shows up as an "Other"-class asset and a warning in the refresh log; look up its name via the market's `oracleQuestionId` on REST `/v1/markets/oracle/{id}` and add it. History starts with its first Up/Down market in November 2025.
- Trader counts use Dune's `approx_distinct`, accurate to about 2%.
- Days are UTC. The current partial day is excluded.

## Changing what's in scope

Everything is in `pipeline/markets.py`:
- `ASSETS` maps slug and ticker tokens to an asset label and asset class.
- `POLY_PATTERNS` holds the Polymarket slug regexes.
- `kalshi_classify()` and `KALSHI_SERIES_EXCLUDE` control which Kalshi series count. A series can mix event
  lengths, so `kalshi_series.event_durations()` finds the events that differ from their series (Kalshi's
  `product_metadata.cadence`, else open-to-close time). They get their own rows in `kalshi_series_daily.csv`,
  keyed `KXBTCD|1d` or `KXBTCD|1w`; `|1w` rows go to the longer-dated section only.

After changing scope, re-run the backfill so history is consistent.

## Running locally

```bash
echo "DUNE_API_KEY=..." > .env           # never committed
echo "PREDICT_API_KEY=..." >> .env       # from developers.predict.fun; order books and names, also a GitHub Actions secret
python3 -m pipeline.update --backfill 2025-09-01   # one-time, ~160 Dune credits
python3 -m pipeline.update --daily                 # incremental, ~10–25 credits
python3 -m pipeline.pmus --all                     # one-time Polymarket US backfill (~15GB streamed, free)
python3 -m pipeline.update --backfill-predict 2025-11-01   # one-time Predict.fun backfill, ~75 Dune credits
python3 -m pipeline.orderbook_snapshot             # one order-book sample
python3 -m pipeline.build_orderbook
python3 -m http.server 8765 --directory site
```

No third-party Python packages are needed.

## Costs

Dune bills two things: **execution** (the `execution credits` in each `dune[...]` log line) and the
**results pulled through the API**, by datapoints (rows × columns; about 1 credit per 1,000 on
smaller plans) or by MB. Result size is easy to overlook and can dominate: large one-off pulls in
October 2026 used thousands of credits and hit the account's cycle limit, which makes every query
fail with HTTP 402 (`DuneLimitError`) until the limit is raised or the cycle resets. So queries
return aggregates, not raw rows:

- The daily volume queries re-read month to date (for week/month unique-trader counts) but only
  return day rows for the last 7 days.
- Kalshi returns only in-scope series plus a per-day `__TOTAL__` computed in SQL.
- Predict.fun concentration is a single GROUPING SETS query (~200 rows), not a wallet list.
- Weekly leaderboard pieces keep each week's top 1,000 wallets.

Rough ongoing usage: about 40k datapoints and 35–45 execution credits per daily full refresh, plus
about 35k datapoints and ~40 execution credits on Mondays (30-day leaderboards, a new weekly
leaderboard piece per venue, concentration). Check `dune.com` usage (or `POST /api/v1/usage`)
before any large backfill, and log its result size first.

- **Top-trader PnL and portfolios:** fees-and-rebates PnL made the 7-day leaderboard queries ~2 credits dearer each; Predict.fun positions for portfolios add ~3 a day. Rebuilding stored weeks' PnL costs ~4 credits a week of history for Polymarket and ~8 for predict.fun (13 weeks rebuilt on 2026-12-03 for ~155; predict.fun's weeks before 2026-02-02 were corrected the same week for ~300 by an exact per-fill version, and the 30 after them were rebuilt on 2026-12-30 to 2027-01-01; Polymarket's remaining ~50 weeks go from 2026-12-30 at ~45 credits a day for about 5 days).
- **Trader types:** the 7-day order-timing queries for listed wallets cost about 3 execution credits each for Polymarket and Predict.fun (~6 a day, plus ~0.4 MB of results); the one-time backfill, walking back a week at a time to each listed wallet's latest week, cost about 270 credits in December 2026 (almost all execution: each week costs 1.3–4 credits whatever the wallet count).
- **Fee flows:** Predict.fun's refunds and rebates add about 4 execution credits a day (last 5 days re-read); its one-time backfill cost about 170, with very few result rows. Polymarket's rebate payouts add about 1 a day.
- **One-time backfills:** Predict.fun volume ~75 execution credits + ~170 for results; weekly
  leaderboard pieces ~240 execution + roughly 2,000 for results (2,000 wallets per week at the time).
- **GitHub Actions:** free, because the repo is public.
