/* Short-Term Price Markets dashboard. Data: data/metrics.json, data/leaders.json, data/orderbook.json */
(() => {
  "use strict";

  // ---------- state ----------
  const state = {
    range: 90, gran: "day", group: "market", cls: "", measure: "notional",
    lbPlatform: "polymarket", lbWindow: "7d", obAsset: "BTC", obRes: "recent", obSide: "both", obBand: 2,
    concWindow: "30d", concScale: "log", concVenue: "polymarket", feeBasis: "gross", rewardGran: "week", longVenue: "all",
  };
  const PREF_KEY = "stpm-prefs";
  try { Object.assign(state, JSON.parse(localStorage.getItem(PREF_KEY) || "{}")); } catch (e) {}
  const savePrefs = () => { try { localStorage.setItem(PREF_KEY, JSON.stringify(state)); } catch (e) {} };

  let M = null, L = null, OB = null, C = null;
  const charts = {};
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => [...el.querySelectorAll(s)];
  const css = (v) => getComputedStyle(document.documentElement).getPropertyValue(v).trim();
  // Split charts list series until "Other" is <= OTHER_MAX of the view's volume. That can need
  // ~20 series, past the 8 base hues, so the palette extends to 3 tones of each hue (24 slots).
  const OTHER_MAX = 0.03;
  const PALETTE_SIZE = 24;
  const FEW = 5; // a split with this few values (duration, class, type) lists them all
  const PLATFORMS = { polymarket: "Polymarket Intl", polymarket_us: "Polymarket US", kalshi: "Kalshi", predict: "Predict.fun", hyperliquid: "Hyperliquid" };
  // venues with volume history (Polymarket US has no order-book or trader data)
  const VENUES = ["polymarket", "polymarket_us", "kalshi", "predict", "hyperliquid"];
  // venues with fee data (Hyperliquid's outcome fees aren't published per market)
  const FEE_VENUES = ["polymarket", "polymarket_us", "kalshi", "predict", "hyperliquid"];
  // venues with on-chain fills, so unique-wallet counts
  const TRADER_VENUES = ["polymarket", "predict", "hyperliquid"];
  const VENUE_COLOR = { polymarket: "--poly", polymarket_us: "--poly-us", kalshi: "--kalshi", predict: "--predict", hyperliquid: "--hyperliquid" };
  const venueColor = (p) => css(VENUE_COLOR[p]);
  const hasVenue = (p) => !!M?.[p]?.series;
  // first day a venue had any short-term price volume (Polymarket US listed its first Up/Down markets on 2026-09-22)
  const firstScopeCache = {};
  function firstScopeIdx(p) {
    if (p in firstScopeCache) return firstScopeCache[p];
    let first = Infinity;
    for (const s of M[p].series) { const i = s.notional.findIndex((v) => v > 0); if (i >= 0 && i < first) first = i; }
    return (firstScopeCache[p] = first);
  }
  // first day with fee figures: Hyperliquid's are estimated from its trade feed, which started after its volume
  function firstFeeIdx(p) {
    const from = M[p].fees_from;
    if (!from) return firstScopeIdx(p);
    const i = M.days.indexOf(from);
    return i >= 0 ? i : from > M.days[M.days.length - 1] ? Infinity : 0;
  }
  const GROUP_LABEL = { market: "market", asset: "asset", dur: "duration", cls: "asset class", ctype: "contract type" };
  const TRADER_DIM = { market: "market", asset: "asset", dur: "duration", cls: "class", ctype: "type" };

  // ---------- formatting ----------
  const fmtCompact = (v, prefix = "") => {
    if (v == null || isNaN(v)) return "–";
    const a = Math.abs(v), s = v < 0 ? "-" : "";
    if (a >= 1e9) return `${s}${prefix}${(a / 1e9).toFixed(a >= 1e10 ? 1 : 2)}B`;
    if (a >= 1e6) return `${s}${prefix}${(a / 1e6).toFixed(a >= 1e7 ? 1 : 2)}M`;
    if (a >= 1e3) return `${s}${prefix}${(a / 1e3).toFixed(a >= 1e4 ? 0 : 1)}K`;
    return `${s}${prefix}${Math.round(a)}`;
  };
  const fmtUsd = (v) => fmtCompact(v, "$");
  const fmtInt = (v) => (v == null ? "–" : Math.round(v).toLocaleString("en-US"));
  const fmtPct = (v, d = 1) => (v == null || !isFinite(v) ? "–" : `${v.toFixed(d)}%`);
  // a share small enough to round to 0.0% (Hyperliquid's of its whole exchange) keeps two significant figures
  const fmtShare = (v) => (v != null && v > 0 && v < 0.1 ? `${v.toPrecision(2)}%` : fmtPct(v));
  const measureLabel = () => (state.measure === "notional" ? "Notional ($1 contracts)" : "Cash traded ($)");
  const fmtDate = (iso, gran = state.gran) => {
    const d = new Date(iso + "T00:00:00Z");
    const opt = gran === "month" ? { month: "short", year: "2-digit", timeZone: "UTC" } : { month: "short", day: "numeric", timeZone: "UTC" };
    return d.toLocaleDateString("en-US", opt);
  };

  // ---------- time bucketing ----------
  const bucketOf = (iso, gran) => {
    if (gran === "day") return iso;
    const d = new Date(iso + "T00:00:00Z");
    if (gran === "month") return iso.slice(0, 8) + "01";
    const wd = (d.getUTCDay() + 6) % 7; // Monday = 0
    d.setUTCDate(d.getUTCDate() - wd);
    return d.toISOString().slice(0, 10);
  };

  function timeFrame(days = M.days, gran = state.gran) {
    const last = days.length - 1;
    let from = Math.max(0, last - state.range + 1);
    // don't start on a partial week/month: skip ahead to the first bucket boundary
    if (gran !== "day" && from > 0) {
      while (from < last && bucketOf(days[from], gran) === bucketOf(days[from - 1], gran)) from++;
    }
    const idx = [];
    for (let i = from; i <= last; i++) idx.push(i);
    const buckets = [], bIndex = {}, dayToBucket = {};
    idx.forEach((i) => {
      const b = bucketOf(days[i], gran);
      if (!(b in bIndex)) { bIndex[b] = buckets.length; buckets.push(b); }
      dayToBucket[i] = bIndex[b];
    });
    // the trailing bucket is partial if the data doesn't reach the end of that week/month
    const nextDay = new Date(days[last] + "T00:00:00Z"); nextDay.setUTCDate(nextDay.getUTCDate() + 1);
    const partialLast = gran !== "day" && bucketOf(nextDay.toISOString().slice(0, 10), gran) === buckets[buckets.length - 1];
    return { idx, buckets, dayToBucket, from, last, partialLast, gran };
  }
  const bucketLabels = (tf) => tf.buckets.map((b, i) => fmtDate(b, tf.gran) + (tf.partialLast && i === tf.buckets.length - 1 ? " (partial)" : ""));
  // dim the still-running bucket so a half-finished week doesn't read as a collapse
  function markPartial(series, tf) {
    if (!tf.partialLast) return series;
    const i = tf.buckets.length - 1;
    for (const s of series) {
      if (s.type !== "bar") continue;
      const v = s.data[i];
      if (v == null) continue;
      const o = typeof v === "object" ? v : { value: v };
      o.itemStyle = { ...(o.itemStyle || {}), opacity: 0.4 };
      s.data[i] = o;
    }
    return series;
  }

  // ---------- series grouping ----------
  const keyOf = (s, group) => (group === "market" ? `${s.asset} ${s.dur}` : s[group]);
  const inClass = (s) => !state.cls || s.cls === state.cls;

  // Stable, class-aware entity order -> color slot. Color follows the entity, never its rank in the current window.
  function entityOrder(group) {
    const all = M.order[group] || [];
    if (!state.cls) return all;
    const present = new Set();
    for (const p of VENUES.filter(hasVenue)) for (const s of M[p].series) if (inClass(s)) present.add(keyOf(s, group));
    return all.filter((k) => present.has(k));
  }
  // slot i: hue (i % 8), tone (i / 8): base, then a contrasting tone, then the opposite tone.
  // Consecutive slots always differ in hue, so neighbouring stack segments stay distinct.
  function mixHex(a, b, t) {
    const pa = a.match(/\w\w/g).map((h) => parseInt(h, 16)), pb = b.match(/\w\w/g).map((h) => parseInt(h, 16));
    return "#" + pa.map((v, i) => Math.round(v + (pb[i] - v) * t).toString(16).padStart(2, "0")).join("");
  }
  function paletteColor(i) {
    const base = css(`--series-${(i % 8) + 1}`);
    const tier = Math.floor(i / 8);
    if (!tier) return base;
    const dark = document.documentElement.dataset.theme === "dark" ||
      (document.documentElement.dataset.theme !== "light" && matchMedia("(prefers-color-scheme: dark)").matches);
    const [toward, amt] = (tier === 1) === dark ? ["#ffffff", 0.42] : ["#000000", 0.38];
    return mixHex(base, toward, amt);
  }
  // One color map per view, shared by both venues' charts: every listed entity (union across
  // venues, in stable overall-rank order) gets its own slot, so the same market matches across panels.
  // Slots come from the volume view first, so a market keeps the same color in the fee charts;
  // markets that only make the fee charts' cut get the next free slots.
  function colorFor(group, tf) {
    const map = {};
    const keys = shownKeys(group, tf);
    for (const k of shownKeys(group, tf, undefined, "fees")) if (!keys.includes(k)) keys.push(k);
    keys.slice(0, PALETTE_SIZE).forEach((k, i) => (map[k] = paletteColor(i)));
    return (k) => map[k] || css("--other");
  }
  // Largest entities in the current view (range, class, measure) until the remainder is <= OTHER_MAX.
  function shownKeys(group, tf, platforms = VENUES.filter(hasVenue), measure = state.measure) {
    const keep = new Set();
    for (const p of platforms) {
      const tot = {};
      for (const s of M[p].series) {
        if (!inClass(s)) continue;
        const k = keyOf(s, group), vals = s[measure] || [];
        let v = 0;
        for (const i of tf.idx) v += vals[i] || 0;
        tot[k] = (tot[k] || 0) + v;
      }
      const all = Object.values(tot).reduce((a, b) => a + b, 0);
      const otherMax = Object.keys(tot).length <= FEW ? 0 : OTHER_MAX;
      let rest = all;
      for (const [k, v] of Object.entries(tot).sort((a, b) => b[1] - a[1])) {
        if (!all || rest / all <= otherMax || keep.size >= PALETTE_SIZE) break;
        if (v > 0 && k !== "Other") keep.add(k); // a class really named "Other" joins the remainder
        rest -= v;
      }
    }
    // stable stacking order: the entity's overall rank, not its rank in this window
    return entityOrder(group).filter((k) => keep.has(k));
  }

  function aggregate(platform, tf, group, keys, measure = state.measure) {
    const keep = new Set(keys);
    const out = {};
    const nb = tf.buckets.length;
    for (const s of M[platform].series) {
      if (!inClass(s)) continue;
      let k = keyOf(s, group);
      if (!keep.has(k)) k = "Other";
      const arr = (out[k] ||= new Array(nb).fill(0));
      const vals = s[measure] || [];
      for (const i of tf.idx) arr[tf.dayToBucket[i]] += vals[i] || 0;
    }
    return out;
  }
  function scopeTotal(platform, tf, measure = state.measure) {
    const arr = new Array(tf.buckets.length).fill(0);
    for (const s of M[platform].series) {
      if (!inClass(s)) continue;
      for (const i of tf.idx) arr[tf.dayToBucket[i]] += (s[measure] || [])[i] || 0;
    }
    return arr;
  }
  function platformTotal(platform, tf, measure = state.measure) {
    const arr = new Array(tf.buckets.length).fill(0);
    const vals = M[platform].totals[measure] || [];
    for (const i of tf.idx) arr[tf.dayToBucket[i]] += vals[i] || 0;
    return arr;
  }
  const sumRange = (arr, from, to) => { let t = 0; for (let i = from; i <= to; i++) t += arr[i] || 0; return t; };
  // only the days a venue's own total is in, so a share never sets a day's scope against a missing
  // total (Hyperliquid's comes from DefiLlama, which can post the latest day after the refresh)
  const withTotal = (p, tf, measure) => ({ ...tf, idx: tf.idx.filter((i) => (M[p].totals[measure] || [])[i] > 0) });
  // Hyperliquid's platform totals are the whole exchange, so its shares are tiny
  const HL_POOL_NOTE = "Hyperliquid: of the whole exchange, perps and spot included";

  // ---------- chart chrome ----------
  function baseOption() {
    const text = css("--text-secondary"), muted = css("--text-muted"), grid = css("--grid"), axis = css("--axis");
    return {
      animation: false,
      textStyle: { fontFamily: 'system-ui, -apple-system, "Segoe UI", sans-serif', color: text },
      grid: { left: 8, right: 16, top: 12, bottom: 8, containLabel: true },
      tooltip: {
        trigger: "axis", confine: true,
        backgroundColor: css("--surface-1"), borderColor: css("--border"), borderWidth: 1,
        textStyle: { color: css("--text-primary"), fontSize: 12 },
        axisPointer: { type: "line", lineStyle: { color: axis, width: 1 } },
        extraCssText: "box-shadow:0 4px 16px rgba(0,0,0,.12);border-radius:8px;",
      },
      xAxis: {
        type: "category", axisLine: { lineStyle: { color: axis } }, axisTick: { show: false },
        axisLabel: { color: muted, fontSize: 11, hideOverlap: true, formatter: (v) => String(v).replace(" (partial)", "\n(partial)") },
      },
      yAxis: {
        type: "value", splitLine: { lineStyle: { color: grid, width: 1 } },
        axisLabel: { color: muted, fontSize: 11 }, axisLine: { show: false },
      },
    };
  }

  // Tooltip: values lead, labels follow; line keys, sorted by value; skip zeros.
  // pct: also show each bar segment's share of the stacked total (only meaningful when parts are additive)
  function tooltipFormatter(valueFmt, { total = true, pct = false } = {}) {
    return (params) => {
      const ps = [].concat(params);
      if (!ps.length) return "";
      const title = ps[0].axisValueLabel ?? ps[0].name;
      const shown = ps.filter((p) => p.value != null && p.value !== 0 && p.value !== "-").sort((a, b) => b.value - a.value);
      const sum = shown.filter((p) => p.seriesType === "bar").reduce((a, p) => a + p.value, 0);
      const muted = css("--text-secondary");
      const rows = shown.map((p) => {
        const share = pct && sum && p.seriesType === "bar" ? fmtShare((p.value / sum) * 100) : "";
        return `<div style="display:flex;align-items:center;gap:8px;min-width:190px">
            <span style="width:12px;height:2px;background:${p.color};flex:none;border-radius:1px"></span>
            <b style="font-variant-numeric:tabular-nums">${valueFmt(p.value)}</b>
            <span style="color:${muted};flex:1">${escapeHtml(p.seriesName)}</span>
            ${share ? `<span style="color:${muted};font-variant-numeric:tabular-nums;margin-left:12px">${share}</span>` : ""}</div>`;
      });
      const tot = total && sum ? `<div style="margin-top:4px;padding-top:4px;border-top:1px solid ${css("--grid")}"><b>${valueFmt(sum)}</b> <span style="color:${muted}">Total</span></div>` : "";
      return `<div style="font-size:12px;color:${muted};margin-bottom:4px">${escapeHtml(title)}</div>${rows.join("")}${tot}`;
    };
  }
  const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  // ---------- figure cards ----------
  function card(name, { title, note, keyColor, short } = {}) {
    const fig = $(`figure[data-chart="${name}"]`);
    if (!fig.dataset.ready) {
      fig.innerHTML = `
        <figcaption>
          <span class="title"></span>
          <span style="display:flex;gap:12px;align-items:baseline"><span class="note"></span>
          <button class="table-toggle" type="button" aria-pressed="false">Table</button></span>
        </figcaption>
        <div class="legend" role="group" aria-label="Series"></div>
        <div class="chart${short ? " short" : ""}" role="img"></div>
        <div class="table-view"></div>`;
      $(".table-toggle", fig).addEventListener("click", (e) => {
        const on = fig.classList.toggle("show-table");
        e.currentTarget.setAttribute("aria-pressed", String(on));
        e.currentTarget.textContent = on ? "Chart" : "Table";
        if (!on) charts[name]?.resize();
      });
      fig.dataset.ready = "1";
    }
    const t = $(".title", fig);
    t.textContent = "";
    if (keyColor) { const k = document.createElement("span"); k.className = "key"; k.style.background = keyColor; t.appendChild(k); }
    t.appendChild(document.createTextNode(title || ""));
    $(".note", fig).textContent = note || "";
    const el = $(".chart", fig);
    el.setAttribute("aria-label", title || name);
    return { fig, el };
  }

  // series switched off in a chart's legend, kept when the page filters redraw it
  const off = {};
  // the given series names still on; if none would be left, all come back on
  function visibleOf(name, names) {
    const hidden = off[name];
    if (!hidden) return names;
    const on = names.filter((n) => !hidden.has(n));
    if (on.length) return on;
    names.forEach((n) => hidden.delete(n));
    return names;
  }

  // Apply the legend's choices to the option. ECharts ignores them unless a legend component exists, so there is a hidden one.
  function applyVisible(name, cfg, option) {
    const names = option.series.filter((s) => !s.noLegend).map((s) => s.name);
    const on = new Set(visibleOf(name, names));
    option.legend = { show: false, selected: Object.fromEntries(names.map((n) => [n, on.has(n)])) };
    const shown = option.series.filter((s) => s.noLegend || on.has(s.name));
    if (option.series.some((s) => s.roundTop)) roundTops(option.series, shown);
    if (cfg.fitAxis) option.yAxis.max = cfg.fitAxis(shown.map((s) => s.data.map(rawVal)));
    return shown;
  }

  // labels at the ends of lines: stack any that would collide upwards, so none lands on the x-axis
  function spreadEndLabels(ch, series) {
    const labels = series.filter((s) => s.endLabel?.show).map((s) => {
      const last = s.data.filter((v) => v != null).pop();
      return last == null ? null : { name: s.name, y: ch.convertToPixel({ yAxisIndex: 0 }, last) };
    }).filter(Boolean).sort((a, b) => b.y - a.y);
    if (!labels.length) return;
    let limit = ch.convertToPixel({ yAxisIndex: 0 }, 0) - 4;
    const offset = {};
    for (const l of labels) { const y = Math.min(l.y, limit); offset[l.name] = [0, y - l.y]; limit = y - 13; }
    ch.setOption({ series: labels.map((l) => ({ name: l.name, endLabel: { offset: offset[l.name] } })) });
  }

  function renderChart(name, cfg, option, table) {
    const { fig, el } = card(name, cfg);
    const empty = $(".empty", el);
    fig.classList.toggle("is-empty", !!cfg.empty);
    if (cfg.empty) {
      fig.classList.remove("show-table");
      charts[name]?.dispose(); delete charts[name];
      el.innerHTML = `<div class="empty">${cfg.empty}</div>`;
      $(".legend", fig).innerHTML = "";
      $(".table-view", fig).innerHTML = "";
      return;
    }
    if (empty) el.innerHTML = "";
    let ch = charts[name];
    if (!ch || ch.getDom() !== el) { ch = charts[name] = echarts.init(el, null, { renderer: "canvas" }); }
    const shown = applyVisible(name, cfg, option);
    ch.setOption(option, { notMerge: true });
    spreadEndLabels(ch, shown);
    renderLegend(fig, option, (series) => {
      const hidden = (off[name] ||= new Set());
      if (!hidden.delete(series)) hidden.add(series);
      if (cfg.redraw) return cfg.redraw();
      const now = applyVisible(name, cfg, option);
      ch.setOption({ legend: option.legend, yAxis: { max: option.yAxis.max ?? null }, series: option.series });
      spreadEndLabels(ch, now);
      $$(".legend button", fig).forEach((b) => b.setAttribute("aria-pressed", String(option.legend.selected[b.dataset.series])));
    });
    renderTable(fig, table);
  }

  function renderLegend(fig, option, toggle) {
    const box = $(".legend", fig);
    const focused = box.contains(document.activeElement) ? document.activeElement.dataset.series : null;
    box.innerHTML = "";
    const series = option.series.filter((s) => !s.noLegend);
    if (series.length < 2) return;
    for (const s of series) {
      const b = document.createElement("button");
      b.type = "button";
      b.dataset.series = s.name;
      b.title = "Show or hide in this chart";
      b.setAttribute("aria-pressed", String(option.legend.selected[s.name]));
      const sw = document.createElement("span");
      sw.className = "key";
      sw.style.background = s.itemStyle?.color || s.lineStyle?.color;
      if (s.type === "line") { sw.style.height = "2px"; sw.style.width = "12px"; sw.style.borderRadius = "1px"; }
      b.append(sw, document.createTextNode(s.name));
      b.addEventListener("click", () => toggle(s.name));
      box.appendChild(b);
      if (s.name === focused) b.focus({ preventScroll: true }); // a redraw rebuilds the buttons
    }
  }

  function renderTable(fig, table) {
    const box = $(".table-view", fig);
    box.innerHTML = "";
    if (!table) return;
    const t = document.createElement("table");
    t.className = "data";
    const thead = t.createTHead().insertRow();
    table.cols.forEach((c, i) => { const th = document.createElement("th"); th.textContent = c; if (i) th.className = "num"; thead.appendChild(th); });
    const tb = t.createTBody();
    table.rows.forEach((r) => {
      const tr = tb.insertRow();
      r.forEach((v, i) => { const td = tr.insertCell(); td.textContent = v; if (i) td.className = "num"; });
    });
    box.appendChild(t);
  }

  const barSeries = (name, data, color, stack = "s") => ({
    name, type: "bar", stack, data, barMaxWidth: 24,
    itemStyle: { color, borderColor: css("--surface-1"), borderWidth: 1, borderRadius: 0 },
    emphasis: { focus: "none", itemStyle: { opacity: 0.85 } },
  });
  const lineSeries = (name, data, color, extra = {}) => ({
    name, type: "line", data, symbol: "circle", symbolSize: 7, showSymbol: false, connectNulls: false,
    lineStyle: { width: 2, color, cap: "round", join: "round" }, itemStyle: { color, borderColor: css("--surface-1"), borderWidth: 2 },
    ...extra,
  });
  // round the data-end of the top visible segment of each stacked column
  function roundTops(series, shown = series) {
    const bars = series.filter((s) => s.type === "bar"), on = new Set(shown);
    const n = bars[0]?.data.length || 0;
    for (let i = 0; i < n; i++) {
      let top = true;
      for (let j = bars.length - 1; j >= 0; j--) {
        const v = bars[j].data[i];
        if (!rawVal(v)) continue;
        const isTop = top && on.has(bars[j]);
        if (isTop) top = false;
        if (isTop || typeof v === "object") {
          bars[j].data[i] = { value: rawVal(v), itemStyle: { ...v.itemStyle, borderRadius: isTop ? [4, 4, 0, 0] : 0 } };
        }
      }
    }
    bars.forEach((s) => { s.roundTop = true; });
    return series;
  }
  const rawVal = (v) => (v && typeof v === "object" ? v.value : v);

  // ---------- sections ----------
  function drawTiles(box, tiles) {
    box.innerHTML = "";
    for (const t of tiles) {
      const el = document.createElement("div");
      el.className = "tile";
      const lab = document.createElement("div"); lab.className = "label";
      if (t.key) { const k = document.createElement("span"); k.className = "key"; k.style.background = t.key; lab.appendChild(k); }
      lab.appendChild(document.createTextNode(t.label));
      const val = document.createElement("div"); val.className = "value"; val.textContent = t.value;
      el.append(lab, val);
      const dl = document.createElement("div"); dl.className = "delta";
      if (t.delta != null && isFinite(t.delta)) {
        dl.classList.add(t.delta >= 0 ? "up" : "down");
        dl.textContent = `${t.delta >= 0 ? "▲" : "▼"} ${Math.abs(t.delta).toFixed(1)}% vs prior ${state.range}d`;
      } else dl.textContent = t.note || `last ${state.range} days · ${state.measure}`;
      el.appendChild(dl);
      box.appendChild(el);
    }
  }

  function renderTiles(tf) {
    const box = $("#tiles");
    const n = tf.buckets.length;
    // previous equal-length window for deltas
    const prevTf = { idx: [], dayToBucket: {}, buckets: [0] };
    for (let i = Math.max(0, tf.from - state.range); i < tf.from; i++) { prevTf.idx.push(i); prevTf.dayToBucket[i] = 0; }
    const hasPrev = tf.from - state.range >= 0;
    const tiles = [];
    for (const p of VENUES.filter(hasVenue)) {
      const f0 = firstScopeIdx(p);
      const launched = f0 > tf.from ? M.days[f0] : null; // listed mid-window: measure since launch
      const vtf = launched ? { ...tf, idx: tf.idx.filter((i) => i >= f0) } : tf;
      const cur = sumRange(scopeTotal(p, vtf), 0, n - 1);
      const prev = hasPrev && !launched ? scopeTotal(p, prevTf)[0] : null;
      const tot = sumRange(platformTotal(p, vtf), 0, n - 1);
      const curShare = sumRange(scopeTotal(p, withTotal(p, vtf, state.measure)), 0, n - 1);
      const since = launched ? `since ${fmtDate(launched, "day")} ${M[p].collected_from ? "(collection start)" : "launch"}` : null;
      tiles.push({ label: `${PLATFORMS[p]} volume`, key: venueColor(p), value: fmtUsd(cur), delta: prev ? (cur / prev - 1) * 100 : null, note: since });
      const pool = p === "hyperliquid" ? "perps and spot included" : null;
      tiles.push({ label: `${PLATFORMS[p]} share of platform`, key: venueColor(p), value: fmtShare(tot ? (curShare / tot) * 100 : null),
        note: [pool, since].filter(Boolean).join(" · ") || null });
    }
    // average daily unique traders in scope (total or class), for venues with on-chain fills
    for (const p of TRADER_VENUES.filter(hasVenue)) {
      const tr = M[p].traders?.day || {};
      const src = state.cls ? tr.class?.[state.cls] : tr.total?.All;
      let s = 0, c = 0;
      if (src) for (const i of tf.idx) { const v = src[M.days[i]]; if (v != null) { s += v; c++; } }
      tiles.push({ label: `${PLATFORMS[p]} avg daily traders`, key: venueColor(p), value: c ? fmtInt(s / c) : "–" });
    }
    const pv = ["polymarket", "polymarket_us"].filter(hasVenue).reduce((a, p) => a + sumRange(scopeTotal(p, tf), 0, n - 1), 0);
    const kv = sumRange(scopeTotal("kalshi", tf), 0, n - 1);
    tiles.push({ label: "Kalshi : Polymarket (Intl + US)", value: pv ? `${(kv / pv).toFixed(1)}×` : "–" });

    drawTiles(box, tiles);
  }

  function renderStacks(tf, prefix, measure, note, noun, venues = VENUES) {
    const color = colorFor(state.group, tf);
    const cats = bucketLabels(tf);
    for (const p of venues.filter(hasVenue)) {
      const shown = shownKeys(state.group, tf, [p], measure);
      const agg = aggregate(p, tf, state.group, shown, measure);
      const keys = [...shown.filter((k) => agg[k]), ...(agg.Other ? ["Other"] : [])];
      const series = markPartial(roundTops(keys.map((k) => barSeries(k, agg[k].slice(), color(k)))), tf);
      const opt = baseOption();
      opt.xAxis.data = cats;
      opt.yAxis.axisLabel.formatter = (v) => fmtUsd(v);
      opt.tooltip.formatter = tooltipFormatter(fmtUsd, { pct: true });
      opt.series = series;
      const table = { cols: ["Period", ...keys, "Total"], rows: tf.buckets.map((b, i) => [b, ...keys.map((k) => fmtUsd(agg[k][i])), fmtUsd(keys.reduce((a, k) => a + agg[k][i], 0))]) };
      const empty = keys.length ? null : `<strong>No ${PLATFORMS[p]} ${noun}</strong><span>No markets in this asset class on ${PLATFORMS[p]} for the range.</span>`;
      renderChart(`${prefix}-${p}`, { title: PLATFORMS[p], note: typeof note === "function" ? note(p) : note, keyColor: venueColor(p), empty }, opt, table);
    }
  }
  const renderVolume = (tf) => renderStacks(tf, "vol", state.measure, measureLabel(), "volume");

  function renderTraders(tf) {
    const dimName = TRADER_DIM[state.group];
    const period = state.gran;
    const color = colorFor(state.group, tf);
    // class filter can only be honoured when the split is by an entity that belongs to one class
    const classOff = state.cls && !["market", "asset", "cls"].includes(state.group);
    const classNote = classOff ? " · class filter not applied to this split" : "";
    const cats = bucketLabels(tf);
    for (const p of TRADER_VENUES.filter(hasVenue)) {
      const T = M[p].traders?.[period]?.[dimName] || {};
      // same markets the venue's volume chart lists (no "Other": unique counts don't add up)
      let keys = shownKeys(state.group, tf, [p]).filter((k) => T[k]);
      if (classOff) keys = (M.order[state.group] || []).filter((k) => T[k]);
      const series = keys.map((k) => barSeries(k, tf.buckets.map((b) => T[k][b] ?? 0), color(k)));
      markPartial(roundTops(series), tf);
      const totSrc = state.cls ? M[p].traders?.[period]?.class?.[state.cls] : M[p].traders?.[period]?.total?.All;
      if (totSrc) series.push({ ...lineSeries("All (unique)", tf.buckets.map((b) => totSrc[b] ?? null), css("--text-secondary")), stack: null, noLegend: false });
      const opt = baseOption();
      opt.xAxis.data = cats;
      opt.yAxis.axisLabel.formatter = (v) => fmtCompact(v);
      opt.tooltip.formatter = tooltipFormatter(fmtInt, { total: false });
      opt.series = series;
      const table = { cols: ["Period", ...keys, "All (unique)"], rows: tf.buckets.map((b) => [b, ...keys.map((k) => fmtInt(T[k][b])), fmtInt(totSrc?.[b])]) };
      const avail = entityOrder(state.group).filter((k) => T[k]).length;
      const hidden = keys.length < avail ? ` · ${keys.length} largest by volume` : "";
      renderChart(`tr-${p}`, { title: PLATFORMS[p], note: `Unique wallets per ${period}${hidden}${classNote}`, keyColor: venueColor(p), empty: keys.length ? null : "<strong>No trader data for this selection</strong>" }, opt, table);
    }
  }

  function renderShareLines(tf, measure, shareChart, shareTitle, totalsChart, totalsTitle, note, allVenues = VENUES, startIdx = firstScopeIdx) {
    const cats = bucketLabels(tf);
    const share = {}, scope = {};
    const venues = allVenues.filter(hasVenue);
    for (const p of venues) {
      const tot = platformTotal(p, tf, measure);
      const firstBucket = tf.dayToBucket[startIdx(p)] ?? (startIdx(p) > tf.last ? Infinity : 0);
      scope[p] = scopeTotal(p, tf, measure).map((v, i) => (i >= firstBucket ? v : null));
      share[p] = scopeTotal(p, withTotal(p, tf, measure), measure)
        .map((v, i) => (tot[i] && i >= firstBucket ? +((v / tot[i]) * 100).toFixed(4) : null));
    }
    const poolNote = venues.includes("hyperliquid") ? ` · ${HL_POOL_NOTE}` : "";
    const opt = baseOption();
    opt.xAxis.data = cats; opt.xAxis.boundaryGap = false;
    opt.yAxis.axisLabel.formatter = (v) => `${v}%`;
    opt.tooltip.formatter = tooltipFormatter(fmtShare, { total: false });
    opt.series = venues.map((p) => lineSeries(PLATFORMS[p], share[p], venueColor(p), {
      endLabel: { show: true, formatter: (x) => fmtShare(x.value), color: css("--text-secondary"), fontSize: 11 },
    }));
    opt.grid.right = 60; // room for an end label as long as "0.0063%"
    renderChart(shareChart, { title: shareTitle, note: note + (state.cls ? ` · ${state.cls}` : "") + poolNote }, opt,
      { cols: ["Period", ...venues.map((p) => PLATFORMS[p])], rows: tf.buckets.map((b, i) => [b, ...venues.map((p) => fmtShare(share[p][i]))]) });

    const opt2 = baseOption();
    opt2.xAxis.data = cats; opt2.xAxis.boundaryGap = false;
    opt2.yAxis.axisLabel.formatter = (v) => fmtUsd(v);
    opt2.tooltip.formatter = tooltipFormatter(fmtUsd, { total: false });
    opt2.series = venues.map((p) => lineSeries(PLATFORMS[p], scope[p], venueColor(p),
      { areaStyle: { color: venueColor(p), opacity: 0.08 } }));
    renderChart(totalsChart, { title: totalsTitle, note }, opt2,
      { cols: ["Period", ...venues.map((p) => PLATFORMS[p])], rows: tf.buckets.map((b, i) => [b, ...venues.map((p) => fmtUsd(scope[p][i]))]) });
  }
  // ---------- Up/Down volume across venues ----------
  // Up/Down markets only, stacked by venue, each segment labelled with its share of the bar
  function renderUpDownStack(tf, { id, key, title, note, venues, startIdx = () => 0 }) {
    const nb = tf.buckets.length;
    const vol = {};
    for (const p of venues.filter(hasVenue)) {
      const arr = new Array(nb).fill(0);
      const i0 = startIdx(p);
      for (const s of M[p].series) {
        if (s.ctype !== "Up/Down" || !inClass(s)) continue;
        const vals = s[key] || [];
        for (const i of tf.idx) if (i >= i0) arr[tf.dayToBucket[i]] += vals[i] || 0;
      }
      if (arr.some((v) => v > 0)) vol[p] = arr;
    }
    renderShareStack(tf, { id, title, note: note + (state.cls ? ` · ${state.cls}` : ""),
      parts: Object.keys(vol).map((p) => ({ name: PLATFORMS[p], color: venueColor(p), vals: vol[p] })),
      empty: "<strong>Nothing for this selection</strong><span>No venue lists Up/Down markets in this asset class.</span>" });
  }

  // Stacked bars where every part is labelled with its share of the bar, plus a table of amounts and shares.
  // parts: [{name, color, vals: [per bucket], label?: text color}]; lead: the part the note names (default the largest)
  // Parts switched off in the legend leave the totals, shares and table too.
  function renderShareStack(tf, args) {
    const { id, title, note, parts, empty, lead } = args;
    const nb = tf.buckets.length;
    const every = parts.filter((p) => p.vals.some((v) => v > 0));
    const on = new Set(visibleOf(id, every.map((p) => p.name)));
    const shown = every.filter((p) => on.has(p.name));
    const tot = tf.buckets.map((_, i) => shown.reduce((a, p) => a + p.vals[i], 0));
    const share = (p, i) => (tot[i] ? (p.vals[i] / tot[i]) * 100 : null);
    // labels only where each bar has room for one (tooltip and table always give every share)
    const width = $(`figure[data-chart="${id}"]`)?.clientWidth || 800;
    const showLabels = (width - 80) / nb >= 30, tallest = Math.max(...tot);
    const opt = baseOption();
    opt.xAxis.data = bucketLabels(tf);
    opt.yAxis.axisLabel.formatter = (v) => fmtUsd(v);
    opt.tooltip.formatter = tooltipFormatter(fmtUsd, { pct: true });
    opt.series = markPartial(roundTops(every.map((p) => ({
      ...barSeries(p.name, p.vals.map((v) => v || null), p.color),
      barMaxWidth: 40, barMinHeight: 5, // a part at 0.1% of the bar would otherwise be invisible
      label: {
        show: showLabels, position: "inside", fontSize: 10, color: p.label || "#fff",
        formatter: (x) => { const sh = share(p, x.dataIndex); return sh >= 12 && p.vals[x.dataIndex] > tallest * 0.04 ? `${Math.round(sh)}%` : ""; },
      },
    }))), tf);
    const sum = (p) => sumRange(p.vals, 0, nb - 1);
    const all = sumRange(tot, 0, nb - 1);
    const top = shown.find((p) => p.name === lead) || (shown.length ? shown.reduce((a, p) => (sum(p) > sum(a) ? p : a)) : null);
    renderChart(id, {
      title, empty: shown.length ? null : empty, redraw: () => renderShareStack(tf, args),
      note: `${note}${top ? ` · ${fmtUsd(all)} ${shown.length < every.length ? "selected" : "in range"}, ${top.name} ${fmtShare((sum(top) / all) * 100)}` : ""}`,
    }, opt, {
      cols: ["Period", ...shown.flatMap((p) => [p.name, "%"]), "Total"],
      rows: tf.buckets.map((b, i) => [b, ...shown.flatMap((p) => [fmtUsd(p.vals[i]), fmtShare(share(p, i))]), fmtUsd(tot[i])]),
    });
  }
  const renderUpDown = (tf) =>
    renderUpDownStack(tf, { id: "updown-venues", key: state.measure, title: "Up/Down volume by venue", note: measureLabel(), venues: VENUES });

  const renderShare = (tf) =>
    renderShareLines(tf, state.measure, "share", "Share of platform volume", "totals", "Short-term price volume by venue", measureLabel());

  // ---------- longer-dated price markets, next to the short-term ones ----------
  const HORIZONS = [["1d", "Up to a day"], ["1w", "Weekly"], ["1m", "Monthly"], ["1y", "Over a month"]];
  // dark or white text, whichever reads better on a #rrggbb fill
  const inkOn = (hex) => {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
    return 0.299 * r + 0.587 * g + 0.114 * b > 150 ? "#111" : "#fff";
  };
  const horizonColor = (h) => (h === "1d" ? css("--other") : css(`--band-${{ "1w": 1, "1m": 2, "1y": 3 }[h]}`));

  function renderLong(tf) {
    if (!M.long) return;
    setPressed("#f-long-venue", state.longVenue);
    const nb = tf.buckets.length, venues = VENUES.filter((p) => hasVenue(p) && M.long[p]);
    const add = (out, s) => { const v = s[state.measure] || []; for (const i of tf.idx) out[tf.dayToBucket[i]] += v[i] || 0; return out; };
    const sum = (a) => a.reduce((x, y) => x + y, 0);
    const none = () => new Array(nb).fill(0);
    // volume per venue and horizon; "1d" is everything in the sections above
    const vol = {};
    for (const p of venues) {
      vol[p] = Object.fromEntries(HORIZONS.map(([h]) => [h, none()]));
      M[p].series.filter(inClass).forEach((s) => add(vol[p]["1d"], s));
      M.long[p].filter(inClass).forEach((s) => add(vol[p][s.hz], s));
    }
    const picked = state.longVenue === "all" ? venues : venues.filter((p) => p === state.longVenue);
    const over = (ps, h) => tf.buckets.map((_, i) => ps.reduce((a, p) => a + vol[p][h][i], 0));
    const longer = HORIZONS.slice(1);
    const longOf = (p) => tf.buckets.map((_, i) => longer.reduce((a, [h]) => a + vol[p][h][i], 0));
    const who = state.longVenue === "all" ? "All venues" : PLATFORMS[state.longVenue];
    const cls = state.cls ? ` · ${state.cls}` : "";
    const empty = `<strong>No longer-dated volume for this selection</strong><span>Try another venue, range or asset class.</span>`;

    const tots = Object.fromEntries(HORIZONS.map(([h]) => [h, sum(over(picked, h))]));
    const all = sum(Object.values(tots)), longTot = all - tots["1d"];
    const pct = (v) => fmtShare(all ? (v / all) * 100 : null);
    drawTiles($("#long-tiles"), [
      { label: "Longer-dated, all", value: fmtUsd(longTot), note: `${pct(longTot)} of ${fmtUsd(all)} in price markets · last ${state.range} days` },
      ...HORIZONS.map(([h, name]) => ({ label: name, key: horizonColor(h), value: fmtUsd(tots[h]), note: `${pct(tots[h])} of price markets · ${who}` })),
    ]);

    const parts = (ps, hs) => hs.map(([h, name]) => ({ name, color: horizonColor(h), vals: over(ps, h), label: inkOn(horizonColor(h)) }));
    renderShareStack(tf, { id: "long-all", title: `All price markets by length: ${who}`, note: measureLabel() + cls, parts: parts(picked, HORIZONS), lead: "Up to a day", empty });
    renderShareStack(tf, { id: "long-horizon", title: `Longer-dated only: ${who}`, note: measureLabel() + cls, parts: parts(picked, longer), empty });
    renderShareStack(tf, { id: "long-venue", title: "Longer-dated volume by venue", note: measureLabel() + cls, empty,
      parts: venues.map((p) => ({ name: PLATFORMS[p], color: venueColor(p), vals: longOf(p) })) });

    // which assets: the five largest over the range, the rest together
    const byAsset = {};
    for (const p of picked) for (const s of M.long[p].filter(inClass)) add(byAsset[s.asset] ||= none(), s);
    const names = Object.keys(byAsset).filter((a) => a !== "Other").sort((a, b) => sum(byAsset[b]) - sum(byAsset[a]));
    const rest = [...names.slice(5), "Other"].filter((a) => byAsset[a]);
    // each asset's usual color where it's free, so two never share one
    const used = new Set(), slot = {};
    for (const a of names.slice(0, 5)) {
      let i = Math.max(0, M.order.asset.indexOf(a)) % 8;
      while (used.has(i)) i = (i + 1) % 8;
      used.add(i); slot[a] = i;
    }
    renderShareStack(tf, { id: "long-asset", title: `Longer-dated volume by asset: ${who}`, note: measureLabel() + cls, empty,
      parts: [...names.slice(0, 5).map((a) => ({ name: a, color: paletteColor(slot[a]), vals: byAsset[a] })),
        { name: "Other", color: css("--other"), vals: tf.buckets.map((_, i) => rest.reduce((x, a) => x + byAsset[a][i], 0)) }] });

    // how much of each venue's price-market volume is longer-dated
    const opt = baseOption();
    opt.xAxis.data = bucketLabels(tf); opt.xAxis.boundaryGap = false;
    opt.yAxis.axisLabel.formatter = (v) => `${v}%`;
    opt.tooltip.formatter = tooltipFormatter(fmtShare, { total: false });
    opt.grid.right = 60;
    const shares = Object.fromEntries(venues.map((p) => {
      const from = firstScopeIdx(p); // before a venue listed short-term markets the share is 100% by definition
      const first = from > tf.last ? Infinity : tf.dayToBucket[from] ?? 0, l = longOf(p);
      return [p, l.map((v, i) => (i >= first && v + vol[p]["1d"][i] ? +((v / (v + vol[p]["1d"][i])) * 100).toFixed(4) : null))];
    }));
    opt.series = venues.map((p) => lineSeries(PLATFORMS[p], shares[p], venueColor(p),
      { endLabel: { show: true, formatter: (x) => fmtShare(x.value), color: css("--text-secondary"), fontSize: 11 } }));
    renderChart("long-share", { title: "Markets longer than a day: % of each venue's price-market volume", note: `The rest is markets of a day or less · ${measureLabel()}${cls}` }, opt,
      { cols: ["Period", ...venues.map((p) => PLATFORMS[p])], rows: tf.buckets.map((b, i) => [b, ...venues.map((p) => fmtShare(shares[p][i]))]) });

    // totals for the range: every venue x horizon, with its share of the venue's price markets
    const line = (name, ps) => {
      const v = HORIZONS.map(([h]) => sum(over(ps, h))), t = sum(v), l = t - v[0];
      const cell = (x) => [fmtUsd(x), fmtShare(t ? (x / t) * 100 : null)];
      return [name, ...v.flatMap(cell), ...cell(l), fmtUsd(t)];
    };
    const box = $("#long-table");
    box.innerHTML = `<div class="table-view" style="display:block;max-height:none"></div>`;
    renderTable(box, { cols: ["Venue", ...HORIZONS.flatMap(([, n]) => [n, "%"]), "All longer-dated", "%", "All price markets"],
      rows: [...venues.map((p) => line(PLATFORMS[p], [p])), line("All venues", venues)] });
    $("table", box).rows[venues.length + 1].style.fontWeight = "600";
  }

  // ---------- fees ----------
  const FEE_BASIS = {
    polymarket: "actual fees (on-chain)",
    polymarket_us: "estimated from fee schedule",
    kalshi: "estimated from fee schedule",
    predict: "actual fees (on-chain)",
    hyperliquid: "estimated from the trade feed",
  };
  // how each venue's net figure is reached, shown on its fee chart in the Net view
  const NET_BASIS = {
    polymarket: "net of maker rebates (published rate)",
    polymarket_us: "net of maker rebates (assumes top tier)",
    kalshi: "no maker rebate on these markets",
    predict: "net of maker rebates (on-chain)",
    hyperliquid: "no maker rebates on outcome markets",
  };
  function renderFees(tf) {
    const net = state.feeBasis === "net";
    const feeKey = net ? "fees_net" : "fees", word = net ? "Net fees" : "Gross fees";
    setPressed("#f-fee-basis", state.feeBasis);
    const n = tf.buckets.length;
    const tiles = [];
    const venues = FEE_VENUES.filter((p) => hasVenue(p) && firstFeeIdx(p) <= tf.last);
    for (const p of venues) {
      const f0 = firstFeeIdx(p);
      const launched = f0 > tf.from ? M.days[f0] : null;
      const vtf = launched ? { ...tf, idx: tf.idx.filter((i) => i >= f0) } : tf;
      const fees = sumRange(scopeTotal(p, vtf, feeKey), 0, n - 1);
      const shareFees = sumRange(scopeTotal(p, withTotal(p, vtf, feeKey), feeKey), 0, n - 1);
      const allFees = sumRange(platformTotal(p, vtf, feeKey), 0, n - 1);
      const cash = sumRange(scopeTotal(p, vtf, "cash"), 0, n - 1);
      const since = launched ? `since ${fmtDate(launched, "day")} ${M[p].fees_from ? "(first full day of fee data)" : "launch"}` : `last ${state.range} days`;
      tiles.push({ label: `${PLATFORMS[p]} ${net ? "net fees" : "fees"}`, key: venueColor(p), value: fmtUsd(fees),
        note: `${cash ? `$${((fees / cash) * 100).toFixed(2)} per $100 traded` : "–"} · ${since}` });
      tiles.push({ label: `${PLATFORMS[p]} share of platform fees`, key: venueColor(p), value: fmtShare(allFees ? (shareFees / allFees) * 100 : null),
        note: `of ${fmtUsd(allFees)} ${p === "hyperliquid" ? "across perps, spot and outcome markets" : "total"} · ${net ? NET_BASIS[p] : FEE_BASIS[p]}` });
    }
    drawTiles($("#fee-tiles"), tiles);
    renderStacks(tf, "fee", feeKey, (p) => `${word} · ${net ? NET_BASIS[p] : FEE_BASIS[p]}`, "fees", venues);
    renderShareLines(tf, feeKey, "fee-share", "Share of platform fees", "fee-totals", "Short-term price fees by venue", word, venues, firstFeeIdx);
    renderUpDownStack(tf, { id: "updown-fees", key: feeKey, title: `Up/Down ${word.toLowerCase()} by venue`, note: word, venues: FEE_VENUES, startIdx: firstFeeIdx });
  }

  // ---------- liquidity rewards ----------
  const REWARD_VENUES = ["kalshi", "polymarket"];
  const REWARD_NOTE = { kalshi: "Most its pools could pay", polymarket: "Actual payouts · categories estimated" };
  function renderRewards() {
    const R = M.rewards;
    if (!R) return;
    setPressed("#f-rw-gran", state.rewardGran);
    const tf = timeFrame(R.days, state.rewardGran);
    const cats = bucketLabels(tf);
    const color = (c) => (c === "Not attributed" ? css("--other") : paletteColor(R.categories.indexOf(c)));
    const bucket = (vals) => {
      const out = tf.buckets.map(() => 0);
      for (const i of tf.idx) out[tf.dayToBucket[i]] += vals[i] || 0;
      return out;
    };
    const perCat = {}, venueTotal = {}, catTotal = {};
    for (const p of REWARD_VENUES) {
      perCat[p] = Object.fromEntries(R.categories.map((c) => [c, bucket(R[p][c])]));
      venueTotal[p] = tf.buckets.map((_, i) => R.categories.reduce((a, c) => a + perCat[p][c][i], 0));
      catTotal[p] = Object.fromEntries(R.categories.map((c) => [c, perCat[p][c].reduce((a, b) => a + b, 0)]));
    }
    const sum = (a) => a.reduce((x, y) => x + y, 0);
    const since = (p) => (R[`${p}_first`] > R.days[tf.from] ? `since ${fmtDate(R[`${p}_first`], "day")}` : `last ${state.range} days`);

    const tiles = [];
    for (const p of REWARD_VENUES) {
      const total = sum(venueTotal[p]);
      const named = R.categories.filter((c) => c !== "Not attributed");
      const top = named.reduce((a, c) => (catTotal[p][c] > catTotal[p][a] ? c : a), named[0]);
      tiles.push({ label: `${PLATFORMS[p]} liquidity rewards`, key: venueColor(p), value: fmtUsd(total), note: `${since(p)} · ${REWARD_NOTE[p].toLowerCase()}` });
      tiles.push({ label: `${PLATFORMS[p]} largest category`, key: venueColor(p), value: top, note: `${fmtPct(total ? (catTotal[p][top] / total) * 100 : null)} of its rewards` });
    }
    drawTiles($("#rw-tiles"), tiles);

    for (const p of REWARD_VENUES) {
      const keys = R.categories.filter((c) => catTotal[p][c] > 0);
      const opt = baseOption();
      opt.xAxis.data = cats;
      opt.yAxis.axisLabel.formatter = (v) => fmtUsd(v);
      opt.tooltip.formatter = tooltipFormatter(fmtUsd, { pct: true });
      opt.series = markPartial(roundTops(keys.map((c) => barSeries(c, perCat[p][c].slice(), color(c)))), tf);
      const split = p === "polymarket" && R.poly_rates_from ? tf.buckets.indexOf(bucketOf(R.poly_rates_from, tf.gran)) : -1;
      if (split >= 0 && opt.series[0]) {
        opt.grid.top = 30;
        opt.series[0].markLine = {
          silent: true, symbol: "none", lineStyle: { color: css("--text-muted"), type: "dashed", width: 1 },
          label: { formatter: "Posted rates →", color: css("--text-secondary"), fontSize: 11, position: "end", rotate: 0 },
          data: [{ xAxis: split }],
        };
      }
      renderChart(`rw-${p}`, { title: PLATFORMS[p], note: REWARD_NOTE[p], keyColor: venueColor(p), empty: keys.length ? null : `<strong>No ${PLATFORMS[p]} rewards in this range</strong>` }, opt, {
        cols: ["Period", ...keys, "Total"],
        rows: tf.buckets.map((b, i) => [b, ...keys.map((c) => fmtUsd(perCat[p][c][i])), fmtUsd(venueTotal[p][i])]),
      });
    }

    const vOpt = baseOption();
    vOpt.xAxis.data = cats;
    vOpt.yAxis.axisLabel.formatter = (v) => fmtUsd(v);
    vOpt.tooltip.formatter = tooltipFormatter(fmtUsd, { total: false });
    vOpt.series = markPartial(REWARD_VENUES.map((p) => barSeries(PLATFORMS[p], venueTotal[p].slice(), venueColor(p), null)), tf);
    renderChart("rw-venues", { title: "Kalshi and Polymarket Intl", note: `Total per ${state.rewardGran}` }, vOpt, {
      cols: ["Period", ...REWARD_VENUES.map((p) => PLATFORMS[p])],
      rows: tf.buckets.map((b, i) => [b, ...REWARD_VENUES.map((p) => fmtUsd(venueTotal[p][i]))]),
    });

    const order = R.categories.filter((c) => catTotal.kalshi[c] + catTotal.polymarket[c] > 0)
      .sort((a, b) => (a === "Not attributed") - (b === "Not attributed") || catTotal.kalshi[b] + catTotal.polymarket[b] - catTotal.kalshi[a] - catTotal.polymarket[a]);
    const cOpt = baseOption();
    const muted = css("--text-muted");
    cOpt.yAxis = { type: "category", inverse: true, data: order, axisLine: { lineStyle: { color: css("--axis") } }, axisTick: { show: false }, axisLabel: { color: muted, fontSize: 11 } };
    cOpt.xAxis = { type: "value", splitLine: { lineStyle: { color: css("--grid"), width: 1 } }, axisLabel: { color: muted, fontSize: 11, hideOverlap: true, formatter: (v) => fmtUsd(v) } };
    cOpt.grid.left = 20;
    cOpt.tooltip.axisPointer = { type: "shadow", shadowStyle: { color: css("--grid"), opacity: 0.4 } };
    cOpt.tooltip.formatter = tooltipFormatter(fmtUsd, { total: false });
    cOpt.series = REWARD_VENUES.map((p) => ({ ...barSeries(PLATFORMS[p], order.map((c) => catTotal[p][c]), venueColor(p), null), barGap: "10%", barMaxWidth: 14 }));
    renderChart("rw-categories", { title: "By category", note: `Last ${state.range} days` }, cOpt, {
      cols: ["Category", ...REWARD_VENUES.map((p) => PLATFORMS[p])],
      rows: order.map((c) => [c, ...REWARD_VENUES.map((p) => fmtUsd(catTotal[p][c]))]),
    });
  }

  // ---------- concentration ----------
  const pctSmart = (v) => fmtPct(v, v != null && Math.abs(v) < 1 ? 2 : 1);
  const POW10 = ["$1", "$10", "$100", "$1K", "$10K", "$100K", "$1M", "$10M", "$100M", "$1B"];
  const bandLabel = (k) => (k === 0 ? "<$10" : `${POW10[k]}+`);
  const bandRange = (k) => (k === 0 ? "under $10" : `${POW10[k]} to ${POW10[k + 1]}`);
  // window end dates are exclusive
  const windowLabel = (w) => {
    const last = new Date(w.end + "T00:00:00Z"); last.setUTCDate(last.getUTCDate() - 1);
    return `${fmtDate(w.start, "day")} – ${fmtDate(last.toISOString().slice(0, 10), "day")}`;
  };
  // volume of the top `rank` wallets, interpolated between curve points
  function topVolume(w, rank) {
    const c = w.curve;
    if (rank <= c[0][0]) return c[0][1] * (rank / c[0][0]);
    for (let i = 1; i < c.length; i++) {
      if (rank <= c[i][0]) { const [r0, v0] = c[i - 1], [r1, v1] = c[i]; return v0 + ((v1 - v0) * (rank - r0)) / (r1 - r0); }
    }
    return w.volume;
  }
  // how many of the top wallets it takes to reach `share` (0–1) of volume
  function walletsForShare(w, share) {
    const target = share * w.volume, c = w.curve;
    if (target <= c[0][1]) return c[0][0];
    for (let i = 1; i < c.length; i++) {
      if (c[i][1] >= target) { const [r0, v0] = c[i - 1], [r1, v1] = c[i]; return Math.ceil(r0 + ((r1 - r0) * (target - v0)) / (v1 - v0)); }
    }
    return w.wallets;
  }
  const tierSum = (w, from, to, k) => w.tiers.slice(from, to).reduce((a, t) => a + t[k], 0);

  // horizontal grouped bars: share of wallets vs share of volume per group, largest wallets on top
  function shareBars(name, title, note, w, groups, label, detail) {
    const opt = baseOption();
    const muted = css("--text-muted");
    opt.yAxis = { type: "category", inverse: true, data: groups.map(label), axisLine: { lineStyle: { color: css("--axis") } }, axisTick: { show: false }, axisLabel: { color: muted, fontSize: 11 } };
    opt.xAxis = { type: "value", max: 100, splitLine: { lineStyle: { color: css("--grid"), width: 1 } }, axisLabel: { color: muted, fontSize: 11, formatter: (v) => `${v}%` } };
    opt.grid.right = 52;
    opt.tooltip.axisPointer = { type: "shadow", shadowStyle: { color: css("--grid"), opacity: 0.4 } };
    const bar = (nm, vals, color) => ({
      ...barSeries(nm, vals, color, null), barGap: "10%", barMaxWidth: 14,
      label: { show: true, position: "right", fontSize: 11, color: css("--text-secondary"), formatter: (p) => pctSmart(p.value) },
    });
    opt.series = [
      bar("Share of wallets", groups.map((g) => (g.wallets / w.wallets) * 100), css("--other")),
      bar("Share of volume", groups.map((g) => (g.volume / w.volume) * 100), venueColor(state.concVenue)),
    ];
    opt.tooltip.formatter = (ps) => {
      const g = groups[[].concat(ps)[0].dataIndex], m = css("--text-secondary");
      const row = (b, t) => `<div><b style="font-variant-numeric:tabular-nums">${b}</b> <span style="color:${m}">${t}</span></div>`;
      return `<div style="font-size:12px;color:${m};margin-bottom:4px">${escapeHtml(detail(g))}</div>` +
        row(fmtInt(g.wallets), `wallets (${pctSmart((g.wallets / w.wallets) * 100)})`) +
        row(fmtUsd(g.volume), `traded (${pctSmart((g.volume / w.volume) * 100)} of volume)`) +
        row(fmtUsd(g.volume / g.wallets), "average per wallet") +
        row(fmtPct((g.maker_volume / g.volume) * 100, 0), "of it from resting (maker) orders");
    };
    renderChart(name, { title, note }, opt, {
      cols: ["Group", "Wallets", "% of wallets", "Volume", "% of volume", "Avg per wallet", "Maker %"],
      rows: groups.map((g) => [label(g), fmtInt(g.wallets), pctSmart((g.wallets / w.wallets) * 100), fmtUsd(g.volume),
        pctSmart((g.volume / w.volume) * 100), fmtUsd(g.volume / g.wallets), fmtPct((g.maker_volume / g.volume) * 100, 0)]),
    });
  }

  function renderConcentration() {
    setPressed("#f-conc-window", state.concWindow);
    setPressed("#f-conc-scale", state.concScale);
    setPressed("#f-conc-venue", state.concVenue);
    // Polymarket Intl sits at the top level of concentration.json, other venues under their key
    const CV = state.concVenue === "polymarket" ? C : C?.[state.concVenue];
    const w = CV?.windows?.[state.concWindow];
    const none = "<strong>Concentration data not built yet</strong><span>It's refreshed weekly by the daily pipeline.</span>";
    if (!w) {
      $("#conc-tiles").innerHTML = "";
      for (const c of ["conc-curve", "conc-tiers", "conc-bands", "conc-weekly"]) renderChart(c, { title: "", empty: none });
      return;
    }
    const n = w.wallets, span = windowLabel(w);
    const top1 = tierSum(w, 0, 2, "volume") / w.volume, top1n = tierSum(w, 0, 2, "wallets");
    const top10 = tierSum(w, 0, 4, "volume") / w.volume, top10n = tierSum(w, 0, 4, "wallets");
    const bottom = w.tiers[w.tiers.length - 1];
    const k90 = walletsForShare(w, 0.9), k50 = walletsForShare(w, 0.5);
    const top1Maker = tierSum(w, 0, 2, "maker_volume") / tierSum(w, 0, 2, "volume");

    $("#conc-lede").textContent = `How dollars traded in short-term price markets are spread across wallets. ` +
      `From ${span}, ${fmtInt(n)} wallets traded ${fmtUsd(w.volume)}. Half of it came from just ${fmtInt(k50)} wallets (${pctSmart((k50 / n) * 100)}). ` +
      `The top 1% (${fmtInt(top1n)} wallets) traded ${fmtPct(top1 * 100)}, and ${fmtPct(top1Maker * 100, 0)} of their volume came from resting (maker) orders, the signature of market makers. ` +
      `Half of all wallets traded under ${fmtUsd(bottom.max)} each and together made up ${pctSmart((bottom.volume / w.volume) * 100)} of volume. ` +
      `${PLATFORMS[state.concVenue]}${state.concVenue === "hyperliquid" ? `, from its public trade feed since ${CV.since}` : ""}. Kalshi and Polymarket US don't publish account-level trades.`;

    drawTiles($("#conc-tiles"), [
      { label: "Wallets that traded", value: fmtInt(n), note: `${fmtUsd(w.volume)} traded · ${span}` },
      { label: "Top 1% of wallets", value: fmtPct(top1 * 100), note: `of volume · ${fmtInt(top1n)} wallets, ≥ ${fmtUsd(w.tiers[1].min)} each` },
      { label: "Top 10% of wallets", value: fmtPct(top10 * 100), note: `of volume · ${fmtInt(top10n)} wallets, ≥ ${fmtUsd(w.tiers[3].min)} each` },
      { label: "Bottom 50% of wallets", value: pctSmart((bottom.volume / w.volume) * 100), note: `of volume · ${fmtInt(bottom.wallets)} wallets, < ${fmtUsd(bottom.max)} each` },
      { label: "90% of volume came from", value: `top ${pctSmart((k90 / n) * 100)}`, note: `of wallets · ${fmtInt(k90)} wallets` },
      { label: "Gini coefficient", value: w.gini.toFixed(2), note: "0 = every wallet trades the same, 1 = one wallet trades it all" },
    ]);

    // cumulative share of volume vs top % of wallets
    const log = state.concScale === "log";
    const pts = w.curve.map(([r, v]) => [(r / n) * 100, (v / w.volume) * 100]);
    const xmin = log ? Math.pow(10, Math.floor(Math.log10(100 / n))) : 0;
    const marks = (log ? [0.1, 1, 10] : [5, 20, 50]).map((p) => [p, (topVolume(w, (p / 100) * n) / w.volume) * 100]);
    const muted = css("--text-muted"), poly = venueColor(state.concVenue);
    const opt = baseOption();
    opt.xAxis = {
      type: log ? "log" : "value", min: xmin, max: 100,
      name: "Top % of wallets, ranked by volume", nameLocation: "middle", nameGap: 26, nameTextStyle: { color: muted, fontSize: 11 },
      axisLine: { lineStyle: { color: css("--axis") } }, axisTick: { show: false }, splitLine: { show: false },
      axisLabel: { color: muted, fontSize: 11, formatter: (v) => `${+v.toPrecision(2)}%` },
    };
    opt.grid.bottom = 28;
    opt.yAxis.max = 100;
    opt.yAxis.axisLabel.formatter = (v) => `${v}%`;
    opt.series = [
      lineSeries("Share of volume", pts, poly, { areaStyle: { color: poly, opacity: 0.08 } }),
      lineSeries("Equal split", [[xmin || 100 / n, xmin || 100 / n], ...pts.map(([x]) => [x, x])], muted,
        { lineStyle: { width: 1.5, color: muted, type: "dashed" } }),
      { name: "marks", type: "scatter", data: marks, noLegend: true, silent: true, z: 5, symbolSize: 8,
        itemStyle: { color: poly, borderColor: css("--surface-1"), borderWidth: 2 },
        // the curve is concave: left of a point (log) or below-right of it (linear) is empty space
        label: { show: true, position: log ? "left" : [8, 10], distance: 8, fontSize: 11, color: css("--text-secondary"),
          formatter: (p) => `Top ${p.value[0]}% → ${p.value[1].toFixed(0)}%` } },
    ];
    opt.tooltip.formatter = (params) => {
      const p = [].concat(params).find((x) => x.seriesName === "Share of volume");
      if (!p) return "";
      const [x, y] = p.value, m = css("--text-secondary");
      return `<div style="font-size:12px;color:${m};margin-bottom:4px">Top ${pctSmart(x)} of wallets (${fmtInt((x / 100) * n)})</div>
        <div><b>${fmtPct(y)}</b> <span style="color:${m}">of volume · ${fmtUsd((y / 100) * w.volume)}</span></div>`;
    };
    renderChart("conc-curve", { title: "Share of volume by the top wallets", note: `${span} · ${log ? "log" : "linear"} wallet axis` }, opt, {
      cols: ["Top % of wallets", "Wallets", "% of volume"],
      rows: [0.01, 0.1, 0.5, 1, 2, 5, 10, 20, 50, 100].filter((p) => (p / 100) * n >= 1)
        .map((p) => [`${p}%`, fmtInt((p / 100) * n), fmtPct((topVolume(w, (p / 100) * n) / w.volume) * 100)]),
    });

    shareBars("conc-tiers", "Volume by wallet percentile", `Wallets ranked by volume · ${span}`, w, w.tiers, (t) => t.label,
      (t) => `${t.label} of wallets · ${fmtUsd(t.min)} to ${fmtUsd(t.max)} each`);
    shareBars("conc-bands", "Volume by wallet size", `Dollars each wallet traded · ${span}`, w, w.bands, (b) => bandLabel(b.k),
      (b) => `Wallets that traded ${bandRange(b.k)}`);

    // trend: share of each week's volume from the top wallets, over the selected range
    const from = M ? bucketOf(M.days[Math.max(0, M.days.length - state.range)], "week") : "";
    const weeks = (CV.weekly || []).filter((x) => x.week >= from);
    const wopt = baseOption();
    wopt.xAxis.data = weeks.map((x) => fmtDate(x.week, "day"));
    wopt.xAxis.boundaryGap = false;
    wopt.yAxis.max = 100;
    wopt.yAxis.axisLabel.formatter = (v) => `${v}%`;
    const lines = [["Top 10%", "top10", 3], ["Top 5%", "top5", 2], ["Top 1%", "top1", 1], ["Top 10 wallets", "top10w", 4]];
    wopt.series = lines.map(([nm, k, c]) => lineSeries(nm, weeks.map((x) => +(x[k] * 100).toFixed(2)), css(`--series-${c}`)));
    const base = tooltipFormatter((v) => fmtPct(v), { total: false });
    wopt.tooltip.formatter = (ps) => {
      const x = weeks[[].concat(ps)[0].dataIndex], m = css("--text-secondary");
      return base(ps) + `<div style="margin-top:4px;padding-top:4px;border-top:1px solid ${css("--grid")};color:${m}">
        ${fmtInt(x.wallets)} wallets · ${fmtUsd(x.volume)} · Gini ${x.gini.toFixed(3)}</div>`;
    };
    renderChart("conc-weekly", {
      title: "Concentration over time", note: "Share of each week's volume · weeks start Monday",
      empty: weeks.length ? null : "<strong>No complete weeks in this range</strong>",
    }, wopt, {
      cols: ["Week", "Wallets", "Volume", "Top 1%", "Top 5%", "Top 10%", "Top 10 wallets", "Gini"],
      rows: weeks.map((x) => [x.week, fmtInt(x.wallets), fmtUsd(x.volume), ...["top1", "top5", "top10", "top10w"].map((k) => fmtPct(x[k] * 100)), x.gini.toFixed(3)]),
    });
  }

  // ---------- leaders ----------
  const LB_WINDOWS = {
    polymarket: [["7d", "7 days"], ["30d", "30 days"], ["8w", "8 weeks"], ["13w", "13 weeks"], ["all", "All time"]],
    predict: [["7d", "7 days"], ["30d", "30 days"], ["8w", "8 weeks"], ["13w", "13 weeks"], ["all", "All time"]],
    hyperliquid: [["7d", "7 days"], ["30d", "30 days"], ["all", "Since collection began"]],
    kalshi: [["Crypto|monthly", "Crypto · month"], ["Crypto|all_time", "Crypto · all time"], ["Financials|monthly", "Financials · month"], ["Financials|all_time", "Financials · all time"]],
  };
  let lbSort = { key: "volume", dir: -1 };
  // bot or manual: a guess from how each wallet's orders were spaced (pipeline/trader_kind.py)
  function kindCell(r) {
    const s = document.createElement("span");
    s.textContent = r.kind === "bot" ? "Bot" : r.kind === "manual" ? "Manual" : "–";
    if (r.kind_why) {
      s.className = "kind";
      s.title = (r.kind_basis === "totals" ? "From its totals; no order times on file: " : "") + r.kind_why;
    }
    return s;
  }
  const KIND_COLS = [
    { k: "kind", t: "Type", render: kindCell },
    { k: "kind_conf", t: "Confidence", num: true, f: (v) => (v == null ? "–" : `${Math.round(v * 100)}%`) },
  ];
  // cash plus open positions now, read once a day (pipeline/portfolios.py)
  function portfolioCell(r) {
    const s = document.createElement("span");
    s.textContent = fmtUsd(r.portfolio);
    if (r.portfolio != null) {
      const asOf = L.portfolios?.as_of?.[state.lbPlatform];
      s.title = (r.pf_cash != null ? `Cash ${fmtUsd(r.pf_cash)} + open positions ${fmtUsd(r.pf_pos)}` : "Whole account value")
        + (asOf ? `, as of ${asOf.replace("T", " ").replace("Z", "")} UTC` : "");
    }
    return s;
  }
  const PORTFOLIO_COL = { k: "portfolio", t: "Portfolio", num: true, render: portfolioCell };
  const PORTFOLIO_NOTE = {
    polymarket: "cash (pUSD and USDC in the wallet) plus the current value of its open positions in every Polymarket market, from Polymarket's data API",
    predict: "USDT in the wallet plus its outcome tokens at their payout, or last price if the market is still open; only tokens it moved in the last 7 days count, which covers every short-term market but can miss older positions in longer ones",
    hyperliquid: "the whole Hyperliquid account: spot balances and outcome positions at mark price plus perps margin with unrealized PnL, on every perp exchange",
  };
  function portfolioNote() {
    const asOf = L.portfolios?.as_of?.[state.lbPlatform];
    if (!asOf) return "";
    return ` “Portfolio” is what the wallet holds now, as of ${asOf.replace("T", " ").replace("Z", "")} UTC: ${PORTFOLIO_NOTE[state.lbPlatform]}. Hover it for the split. It's the whole wallet, not only short-term markets.`;
  }
  function kindNote(rows) {
    const kinds = L.kinds?.[state.lbPlatform] || {};
    const scored = rows.map((r) => kinds[r.address]).filter(Boolean);
    if (!scored.length) return "";
    const bots = scored.filter((k) => k[0] === "bot").length;
    return ` “Type” is a guess at whether the wallet trades through a program (Bot) or by hand (Manual), from how its orders were spaced in the latest week it traded; ${bots} of these ${rows.length} look automated. Hover a type for the signals behind it, and see the notes below for how it's scored.`;
  }
  // long windows are sums of stored weekly top lists (pipeline/leaders.py)
  function weeklyNote(w) {
    if (!w?.weekly) return "";
    const pnl = "pnl_from" in w
      ? ` PnL is blank in this window for now: weeks before ${w.pnl_from || "December 2026"} were stored before fees were corrected and rebates added, and are being rebuilt.`
      : "";
    const last = new Date(w.end + "T00:00:00Z"); last.setUTCDate(last.getUTCDate() - 1);
    return ` This window adds up ${w.weekly.weeks} complete Monday–Sunday weeks, ${w.start} to ${last.toISOString().slice(0, 10)}. Each week keeps at least its top ${fmtInt(w.weekly.per_week)} wallets, so a wallet's weeks outside that list aren't counted; that's at most ${fmtUsd(w.weekly.max_unlisted_week_volume)} in any one week, which only matters near the bottom of the table.${pnl}`;
  }

  function renderLeaders() {
    const seg = $("#f-lb-window");
    const wins = LB_WINDOWS[state.lbPlatform];
    if (!wins.some(([v]) => v === state.lbWindow)) state.lbWindow = wins[0][0];
    seg.innerHTML = "";
    for (const [v, label] of wins) {
      const b = document.createElement("button"); b.dataset.v = v; b.textContent = label;
      b.setAttribute("aria-pressed", String(v === state.lbWindow));
      b.addEventListener("click", () => { state.lbWindow = v; savePrefs(); renderLeaders(); });
      seg.appendChild(b);
    }
    setPressed("#f-lb-platform", state.lbPlatform);
    const box = $("#leaders-table");
    box.innerHTML = "";
    const lede = $("#leaders-lede");
    if (!L) { box.innerHTML = `<div class="empty">Leaderboard data not built yet.</div>`; return; }

    let cols, rows;
    if (state.lbPlatform === "polymarket") {
      const w = L.polymarket?.[state.lbWindow];
      lede.textContent = `Wallets ranked by dollars traded in short-term price markets (all asset classes), ${w ? `${w.start} to ${w.end}` : ""}. “Volume” is the USDC the wallet paid or received on its own side of every fill, buys and sells, as maker or taker; “Contracts” is the shares on those fills, each worth $1 at settlement, so a wallet buying cheap contracts has far more contracts than dollars. PnL is realized on markets that resolved in the window: trade cashflows plus $1 per winning share, net of the fees the wallet paid, plus the maker rebates its resting orders earned. Polymarket pays rebates daily without naming the market, so they're estimated the way it pools them: its rebate rate (20% of taker fees on crypto, 25% on finance, all of them before January 15, 2026) times the market's fees, shared by each wallet's part of the market's maker volume. “Maker %” is the share of a wallet's volume from resting orders; near 100% usually means a market maker. The X link appears when the trader has connected X to their Polymarket profile.`;
      rows = w?.rows || [];
      const withX = rows.filter((r) => r.x).length, withXmtp = rows.filter((r) => r.xmtp).length;
      const withProf = rows.filter((r) => r.profiles?.length).length, email = rows.filter((r) => r.account === "email").length;
      lede.textContent += ` ${withX} of these ${rows.length} wallets link an X account, ${withXmtp} can be messaged over XMTP, and ${withProf} have a public ENS/Farcaster/Lens profile. ${email} use Polymarket's email login, whose custodied key can't hold either. Contact only shows channels traders opted into; nothing is traced or de-anonymized.` + portfolioNote() + kindNote(rows) + weeklyNote(w);
      cols = [
        { k: "rank", t: "#", num: true },
        { k: "name", t: "Trader", render: traderCell },
        { k: "x", t: "Contact", render: contactCell },
        ...KIND_COLS,
        { k: "volume", t: "Volume", num: true, f: fmtUsd },
        { k: "notional", t: "Contracts", num: true, f: fmtCompact },
        { k: "pnl", t: "Realized PnL", num: true, f: fmtUsd, cls: (r) => (r.pnl > 0 ? "pos" : r.pnl < 0 ? "neg" : "") },
        PORTFOLIO_COL,
        { k: "fills", t: "Fills", num: true, f: fmtInt },
        { k: "markets", t: "Markets", num: true, f: fmtInt },
        { k: "maker_share", t: "Maker %", num: true, f: (v) => (v == null ? "–" : `${Math.round(v * 100)}%`) },
        { k: "top_market", t: "Most traded", f: (v) => v || "–" },
      ];
    } else if (state.lbPlatform === "predict") {
      const w = L.predict?.[state.lbWindow];
      rows = w?.rows || [];
      const withX = rows.filter((r) => r.x).length, named = rows.filter((r) => r.name).length;
      lede.textContent = `Wallets ranked by dollars (USDT) traded in Predict.fun's Up/Down markets, ${w ? `${w.start} to ${w.end}` : ""}, counting the wallet's own side of every fill, buys and sells; “Contracts” is the shares on those fills, each worth $1 at settlement. PnL is realized on markets that resolved: trade cashflows plus $1 per winning share, net of the fees actually charged, plus maker rebates, with each share's outcome read from the order Predict.fun mints them in. Fills record the most an order can be charged and Predict.fun's fee contracts refund the rest in the same transaction (all of a maker's fee), so refunds and rebates are read from those contracts. “Maker %” is the share of a wallet's volume from resting orders. Names and X handles are what traders set on their Predict.fun accounts (${named} of these ${rows.length} have a name, ${withX} link X). The trader link opens the wallet on BscScan.` + portfolioNote() + kindNote(rows) + weeklyNote(w);
      cols = [
        { k: "rank", t: "#", num: true },
        { k: "name", t: "Trader", render: traderCell },
        { k: "x", t: "X", render: (r) => (r.x ? link(`https://x.com/${r.x}`, `@${r.x}`) : dash()) },
        ...KIND_COLS,
        { k: "volume", t: "Volume", num: true, f: fmtUsd },
        { k: "notional", t: "Contracts", num: true, f: fmtCompact },
        { k: "pnl", t: "Realized PnL", num: true, f: fmtUsd, cls: (r) => (r.pnl > 0 ? "pos" : r.pnl < 0 ? "neg" : "") },
        PORTFOLIO_COL,
        { k: "fills", t: "Fills", num: true, f: fmtInt },
        { k: "markets", t: "Markets", num: true, f: fmtInt },
        { k: "maker_share", t: "Maker %", num: true, f: (v) => (v == null ? "–" : `${Math.round(v * 100)}%`) },
        { k: "top_market", t: "Most traded", f: (v) => v || "–" },
      ];
    } else if (state.lbPlatform === "hyperliquid") {
      const w = L.hyperliquid?.[state.lbWindow];
      rows = w?.rows || [];
      lede.textContent = `Wallets ranked by dollars traded in Hyperliquid's short-term price outcome markets, ${w ? `${w.start} to ${w.end}` : "once the trade feed has a full day"}. Hyperliquid keeps no history of these trades, so this is built from its public trade feed, collected since ${w ? w.start : "November 2026"} while the hourly job runs. “Volume” is the dollars on the wallet's own side of every fill (a No buyer pays 1 minus the Yes price); “Contracts” is the shares on those fills, each worth $1 at settlement. PnL is realized on markets that settled: trade cashflows plus the payout, net of estimated fees, and only for markets the feed saw from listing to settlement. Hyperliquid pays no maker rebates on these markets. “Maker %” is the share of a wallet's volume from resting orders. Hyperliquid accounts have no public names; the link opens the wallet in Hyperliquid's explorer.` + portfolioNote() + kindNote(rows);
      cols = [
        { k: "rank", t: "#", num: true },
        { k: "name", t: "Trader", render: traderCell },
        ...KIND_COLS,
        { k: "volume", t: "Volume", num: true, f: fmtUsd },
        { k: "notional", t: "Contracts", num: true, f: fmtCompact },
        { k: "pnl", t: "Realized PnL", num: true, f: fmtUsd, cls: (r) => (r.pnl > 0 ? "pos" : r.pnl < 0 ? "neg" : "") },
        PORTFOLIO_COL,
        { k: "fills", t: "Fills", num: true, f: fmtInt },
        { k: "markets", t: "Markets", num: true, f: fmtInt },
        { k: "maker_share", t: "Maker %", num: true, f: (v) => (v == null ? "–" : `${Math.round(v * 100)}%`) },
        { k: "top_market", t: "Most traded", f: (v) => v || "–" },
      ];
    } else {
      const w = L.kalshi?.[state.lbWindow];
      lede.textContent = "Kalshi doesn't publish trades by account, so this is Kalshi's own public leaderboard for the category. That includes weekly and other markets beyond the short-term ones, and only traders who opted into a public profile. Volume is in contracts. PnL is Kalshi's projected PnL, shown when the trader is also in the category's top 100 by PnL. Kalshi profiles don't expose linked X accounts.";
      rows = w?.rows || [];
      cols = [
        { k: "rank", t: "#", num: true },
        { k: "name", t: "Trader", render: (r) => link(r.url, r.name) },
        { k: "volume_contracts", t: "Volume (contracts)", num: true, f: fmtCompact },
        { k: "pnl", t: "PnL", num: true, f: fmtUsd, cls: (r) => (r.pnl > 0 ? "pos" : r.pnl < 0 ? "neg" : "") },
      ];
    }
    const kinds = L.kinds?.[state.lbPlatform], pfs = L.portfolios?.[state.lbPlatform];
    if (kinds || pfs) rows = rows.map((r) => {
      const k = kinds?.[r.address], p = pfs?.[r.address];
      return { ...r, ...(k && { kind: k[0], kind_conf: k[1], kind_why: k[2], kind_basis: k[3] }),
        ...(p && { portfolio: p[0], pf_cash: p[1], pf_pos: p[2] }) };
    });
    const sortCol = cols.find((c) => c.k === lbSort.key) ? lbSort.key : "rank";
    rows = [...rows].sort((a, b) => {
      const x = a[sortCol], y = b[sortCol];
      if (x == null) return 1; if (y == null) return -1;
      return (typeof x === "string" ? x.localeCompare(y) : x - y) * (sortCol === "rank" ? 1 : lbSort.dir);
    });
    const t = document.createElement("table"); t.className = "data";
    const hr = t.createTHead().insertRow();
    for (const c of cols) {
      const th = document.createElement("th");
      th.textContent = c.t + (sortCol === c.k && c.k !== "rank" ? (lbSort.dir < 0 ? " ↓" : " ↑") : "");
      if (c.num) th.className = "num";
      th.addEventListener("click", () => { lbSort = { key: c.k, dir: lbSort.key === c.k ? -lbSort.dir : -1 }; renderLeaders(); });
      hr.appendChild(th);
    }
    const tb = t.createTBody();
    for (const r of rows) {
      const tr = tb.insertRow();
      for (const c of cols) {
        const td = tr.insertCell();
        if (c.num) td.className = "num";
        if (c.cls) td.classList.add(...[c.cls(r)].filter(Boolean));
        if (c.render) td.appendChild(c.render(r));
        else td.textContent = c.f ? c.f(r[c.k]) : r[c.k] ?? "–";
      }
    }
    if (!rows.length) box.innerHTML = `<div class="empty">No rows for this window.</div>`;
    else box.appendChild(t);
  }
  function contactCell(r) {
    const d = document.createElement("div");
    d.style.cssText = "display:flex;gap:8px;align-items:center;flex-wrap:wrap";
    if (r.x) d.appendChild(link(`https://x.com/${r.x}`, `@${r.x}`));
    for (const p of r.profiles || []) d.appendChild(link(p.url, p.name));
    if (r.xmtp) {
      const b = document.createElement("button");
      b.type = "button"; b.className = "chip";
      b.textContent = "XMTP";
      b.title = `Copy ${r.xmtp}. Message it from any XMTP app (e.g. xmtp.chat, the Base app).`;
      b.addEventListener("click", async () => {
        try { await navigator.clipboard.writeText(r.xmtp); b.textContent = "Copied"; } catch (e) { b.textContent = r.xmtp; }
        setTimeout(() => (b.textContent = "XMTP"), 1500);
      });
      d.appendChild(b);
    }
    if (!d.childNodes.length) {
      const m = dash();
      if (r.account === "email") { m.textContent = "email login"; m.title = "Polymarket email account: its signing key is custodied, so it can't hold XMTP or ENS"; }
      d.appendChild(m);
    }
    return d;
  }
  function link(href, text) { const a = document.createElement("a"); a.href = href; a.target = "_blank"; a.rel = "noopener"; a.textContent = text; return a; }
  function dash() { const s = document.createElement("span"); s.className = "addr"; s.textContent = "–"; return s; }
  function traderCell(r) {
    const d = document.createElement("div"); d.className = "trader";
    if (r.image) { const img = document.createElement("img"); img.src = r.image; img.alt = ""; img.loading = "lazy"; img.onerror = () => img.replaceWith(Object.assign(document.createElement("span"), { className: "avatar-fallback" })); d.appendChild(img); }
    else d.appendChild(Object.assign(document.createElement("span"), { className: "avatar-fallback" }));
    const col = document.createElement("div");
    col.appendChild(link(r.url, r.name || `${r.address.slice(0, 6)}…${r.address.slice(-4)}`));
    if (r.verified) col.appendChild(document.createTextNode(" ✓"));
    if (r.name) { const a = document.createElement("div"); a.className = "addr"; a.textContent = `${r.address.slice(0, 6)}…${r.address.slice(-4)}`; col.appendChild(a); }
    d.appendChild(col);
    return d;
  }

  // round an axis top up to 1, 2, 2.5 or 5 × a power of ten
  function niceCeil(v) {
    const e = Math.pow(10, Math.floor(Math.log10(v)));
    return [1, 2, 2.5, 5, 10].map((m) => m * e).find((x) => x >= v);
  }

  // ---------- liquidity ----------
  const BANDS = [1, 2, 5];
  const OB_VENUES = ["polymarket", "kalshi", "predict", "hyperliquid"];
  const OB_ASSETS = { predict: ["BTC", "ETH", "BNB"], hyperliquid: ["BTC", "ETH"] }; // venues without a 15m market for every asset
  const SIDE_LABEL = { both: "bid + offer", bid: "bid", ask: "offer" };

  function renderLiquidity() {
    setPressed("#f-ob-asset", state.obAsset);
    setPressed("#f-ob-res", state.obRes);
    setPressed("#f-ob-side", state.obSide);
    setPressed("#f-ob-band", state.obBand);
    const fmtTs = (s) => (s ? s.slice(0, 16).replace("T", " ") + " UTC" : "–");
    $("#ob-first").textContent = fmtTs(OB?.first_sample);
    $("#ob-depth-first").textContent = fmtTs(OB?.first_depth_sample);
    const block = OB?.[state.obRes] || {};
    const per = state.obRes === "recent" ? "5 min" : "hour";
    const tsFmt = (t) => {
      const d = new Date(t * 1000);
      return state.obRes === "recent"
        ? d.toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone: "UTC" })
        : d.toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", timeZone: "UTC" });
    };
    const iso = (t) => new Date(t * 1000).toISOString().slice(0, 16);
    const platColor = venueColor;
    const depthKey = (c) => `${state.obSide}_${c}c_usd`;
    const pair = {};
    for (const p of OB_VENUES) pair[p] = block[`${p}|${state.obAsset}`];
    // Each chart gets its own axis: venues differ ~100x in typical depth, and one quote can be
    // 100x a venue's norm, so the axis tops out at the 99th percentile and rare spikes run off the top
    // (tooltip and table keep the real values).
    const axisTop = (arrays) => {
      const xs = arrays.flatMap((a) => (a || []).filter((v) => v != null)).sort((a, b) => a - b);
      if (!xs.length) return { max: null, clipped: false };
      const max = xs[xs.length - 1], p99 = xs[Math.floor((xs.length - 1) * 0.99)];
      return max > p99 * 1.5 && p99 > 0 ? { max: p99 * 1.15, clipped: true } : { max: max * 1.05 || null, clipped: false };
    };
    const fitAxis = (arrays) => { const { max } = axisTop(arrays); return max ? niceCeil(max) : null; };
    const noData = `<strong>No snapshots yet</strong><span>The collector samples every minute. Charts fill in as data accumulates.</span>`;
    const timeOpt = (d, top) => {
      const opt = baseOption();
      opt.xAxis.data = d.t.map(tsFmt); opt.xAxis.boundaryGap = false;
      if (top.max) opt.yAxis.max = niceCeil(top.max);
      opt.yAxis.axisLabel.formatter = (v) => fmtUsd(v);
      opt.tooltip.formatter = tooltipFormatter(fmtUsd, { total: false });
      opt.dataZoom = [{ type: "inside" }];
      return opt;
    };

    const notListed = (p) => `<strong>No ${state.obAsset} 15m market on ${PLATFORMS[p]}</strong><span>It lists 15-minute Up/Down markets on ${OB_ASSETS[p].join(", ")}.</span>`;
    for (const p of OB_VENUES) {
      const d = pair[p];
      const missing = OB_ASSETS[p] && !OB_ASSETS[p].includes(state.obAsset) ? notListed(p) : noData;
      // top of book
      const topTitle = `${PLATFORMS[p]}: $ at best bid / best offer`;
      if (!d) renderChart(`ob-top-${p}`, { title: topTitle, keyColor: platColor(p), empty: missing });
      else {
        const top = axisTop([d.bid_usd, d.ask_usd]);
        const opt = timeOpt(d, top);
        opt.series = [lineSeries("Bid (buy Up)", d.bid_usd, css("--series-1")), lineSeries("Offer (sell Up)", d.ask_usd, css("--series-2"))];
        renderChart(`ob-top-${p}`, { title: topTitle, note: `${state.obAsset} 15m · median per ${per}${top.clipped ? " · rare spikes cut off" : ""}`, keyColor: platColor(p), fitAxis }, opt,
          { cols: ["Time (UTC)", "Bid $", "Offer $"], rows: d.t.map((t, i) => [iso(t), fmtUsd(d.bid_usd[i]), fmtUsd(d.ask_usd[i])]) });
      }
      // depth within 1/2/5c of the midpoint, one line per band
      const depthTitle = `${PLATFORMS[p]}: depth near mid`;
      const hasDepth = d && BANDS.some((c) => (d[depthKey(c)] || []).some((v) => v != null));
      if (!hasDepth) renderChart(`ob-depth-${p}`, { title: depthTitle, keyColor: platColor(p), empty: missing });
      else {
        const top = axisTop(BANDS.map((c) => d[depthKey(c)]));
        const opt = timeOpt(d, top);
        opt.series = BANDS.map((c, i) => lineSeries(`Within ${c}¢`, d[depthKey(c)], css(`--band-${i + 1}`)));
        renderChart(`ob-depth-${p}`, { title: depthTitle, note: `${state.obAsset} 15m · ${SIDE_LABEL[state.obSide]} · per ${per}${top.clipped ? " · rare spikes cut off" : ""}`, keyColor: platColor(p), fitAxis }, opt,
          { cols: ["Time (UTC)", ...BANDS.map((c) => `≤${c}¢ $`)], rows: d.t.map((t, i) => [iso(t), ...BANDS.map((c) => fmtUsd(d[depthKey(c)][i]))]) });
      }
    }

    // spread, all venues on one time axis
    const obShown = OB_VENUES.filter((p) => pair[p]);
    const times = [...new Set(obShown.flatMap((p) => pair[p].t))].sort((a, b) => a - b);
    if (!times.length) renderChart("ob-spread", { title: "Bid–offer spread", empty: noData });
    else {
      const opt = baseOption();
      opt.xAxis.data = times.map(tsFmt); opt.xAxis.boundaryGap = false;
      opt.yAxis.axisLabel.formatter = (v) => `${v}¢`;
      opt.tooltip.formatter = tooltipFormatter((v) => `${(+v).toFixed(1)}¢`, { total: false });
      opt.dataZoom = [{ type: "inside" }];
      opt.series = obShown.map((p) => {
        const m = new Map(pair[p].t.map((t, i) => [t, pair[p].spread_c[i]]));
        return lineSeries(PLATFORMS[p], times.map((t) => m.get(t) ?? null), platColor(p));
      });
      renderChart("ob-spread", { title: "Bid–offer spread", note: `${state.obAsset} 15m · cents` }, opt,
        { cols: ["Time (UTC)", ...obShown.map((p) => PLATFORMS[p])], rows: times.map((t, i) => [iso(t), ...opt.series.map((x) => x.data[i] ?? "–")]) });
    }

    // how depth (selected band and side) evolves through the 15-minute window
    const key = depthKey(state.obBand);
    const prof = OB_VENUES.map((p) => OB?.profile?.[`${p}|${state.obAsset}`]);
    const profTitle = "Depth through the 15-minute window";
    if (!prof.some((d) => d && (d[key] || []).some((v) => v != null))) renderChart("ob-profile", { title: profTitle, empty: noData });
    else {
      const mins = Array.from({ length: 15 }, (_, i) => i);
      const opt = baseOption();
      opt.xAxis.data = mins.map((m) => `${m}–${m + 1}m`);
      opt.xAxis.name = "minutes into window"; opt.xAxis.nameLocation = "middle"; opt.xAxis.nameGap = 28;
      opt.xAxis.nameTextStyle = { color: css("--text-muted"), fontSize: 11 };
      opt.grid.bottom = 28;
      opt.yAxis.axisLabel.formatter = (v) => fmtUsd(v);
      opt.tooltip.formatter = tooltipFormatter(fmtUsd, { total: false });
      const profShown = OB_VENUES.map((p, j) => [p, prof[j]]).filter(([, d]) => d);
      opt.series = profShown.map(([p, d]) => {
        const m = new Map(d.minute.map((x, i) => [x, d[key]?.[i]]));
        return lineSeries(PLATFORMS[p], mins.map((x) => m.get(x) ?? null), platColor(p), { showSymbol: true });
      });
      renderChart("ob-profile", { title: profTitle, note: `${state.obAsset} · ${SIDE_LABEL[state.obSide]} within ${state.obBand}¢ of mid · median, last 14d` }, opt,
        { cols: ["Minute", ...profShown.map(([p]) => PLATFORMS[p])], rows: mins.map((m, i) => [`${m}`, ...opt.series.map((x) => fmtUsd(x.data[i]))]) });
    }
  }

  // ---------- controls ----------
  function setPressed(sel, v) { $$(`${sel} button`).forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.v === String(v)))); }
  function bindSeg(sel, key, render, cast = (x) => x) {
    $$(`${sel} button`).forEach((b) => b.addEventListener("click", () => {
      state[key] = cast(b.dataset.v); savePrefs(); setPressed(sel, state[key]); render();
    }));
  }

  function renderAll() {
    if (!M) return;
    // coarse granularity for long ranges keeps bars legible
    const tf = timeFrame();
    setPressed("#f-range", state.range); setPressed("#f-gran", state.gran); setPressed("#f-group", state.group); setPressed("#f-measure", state.measure);
    $("#f-cls").value = state.cls;
    renderTiles(tf);
    renderVolume(tf);
    renderTraders(tf);
    renderUpDown(tf);
    renderShare(tf);
    renderFees(tf);
    renderLong(tf);
    renderRewards();
    renderConcentration();
  }

  function renderNotes() {
    $("#notes").innerHTML = `
      <p><b>Scope.</b> Markets that settle on a financial price within one day: Polymarket Up/Down (5m, 15m, 1h, 4h, daily), “above X” strike ladders (hourly and daily), price-range and same-day “reach / dip to” markets; Kalshi 15-minute Up/Down plus hourly and daily above/below and range markets; every Predict.fun Up/Down market (5m, 15m, 1h, daily); Hyperliquid outcome markets on a price that settle within a day of listing: its own daily Up/Down and price-range markets, and the Up/Down and strike markets other deployers list on its exchange. Covers crypto, equity indices and single stocks, commodities, and FX and Treasury yields. Weekly, monthly and longer-dated markets are kept out of every section except “Longer-dated price markets”. Kalshi lists hourly, daily and week-long events inside one series (its Bitcoin above/below series has all three), so each event is placed by Kalshi's own hourly, daily or weekly label, and by how long it ran where it has none. Its hourly S&amp;P 500 and Nasdaq markets count as hourly although they list the afternoon before.</p>
      <p><b>Longer-dated price markets.</b> Markets on the same kinds of prices that run for more than a day: “What price will Bitcoin hit in December?”, weekly and monthly closes and ranges, year-end levels, all-time highs, “when will BTC hit $150K”. <i>Weekly</i> covers one week (Friday to Friday on Kalshi), <i>Monthly</i> one calendar month, and <i>Over a month</i> everything longer, including quarterly, yearly and “before 2027” markets. They're sorted by how the market is worded on Polymarket and Predict.fun, by series and event on Kalshi and by symbol on Polymarket US; on Hyperliquid, by the time from listing to expiry (up to 8 days, up to 32 days, longer). A market counts under its full term, however close to expiry it traded. Kalshi's “after economic events” markets, a price right after a Fed decision or CPI release and usually listed weeks ahead, count as Monthly. Central-bank decisions, economic data, retail gasoline, GPU rental prices, and token or company valuations (FDV, IPO market cap) are left out, as none is a traded price. Single stocks are grouped together. Hyperliquid's figures before December 16, 2026 are rebuilt from saved 24-hour volumes, so days are approximate. Predict.fun's daily “above X” markets, about $21M in March 2026, are in neither group. Volume only: fees and traders aren't tracked for these.</p>
      <p><b>Volume.</b> <i>Notional</i> counts contracts traded, each paying $1 if it wins. For Polymarket and Predict.fun that's shares on the taker side of each fill; for Kalshi it's contracts from Kalshi's daily market report. <i>Cash</i> is dollars paid: the taker's USDC on Polymarket Intl and USDT on Predict.fun, from on-chain fills. On Kalshi and Polymarket US it's the traded (yes-side) price × contracts, because neither publishes which side the taker was on. Polymarket's own site shows roughly 2× these numbers because it counts both sides of every trade.</p>
      <p><b>Venues.</b> <i>Polymarket Intl</i> is the on-chain exchange (Polygon), read from Dune. <i>Polymarket US</i> is the CFTC-regulated US exchange; it trades off-chain, so it comes from the exchange's public daily time-and-sales files. It lists Up/Down markets from 5 minutes to a day, plus hourly and daily “above X” and range markets, on crypto, gold, silver, oil and natural gas; BTC Up/Down is nearly all of it. Those files have no account IDs or taker side, so Polymarket US has no trader counts or leaderboard, and its cash is price × quantity. Its sessions run 5pm–5pm ET, so the most recent UTC day fills in a day later. <i>Predict.fun</i> is an on-chain exchange on BNB Chain, built on the same contract design as Polymarket and read from Dune. Its markets are identified on-chain: 5m and 15m rounds from its Chainlink Up/Down contract (by price feed), hourly and daily markets from the title stored with each UMA question. History starts with its first Up/Down market in November 2025; its 15m BTC series stopped on April 2, 2026 and relaunched on Chainlink pricing on April 27.</p>
      <p><b>Hyperliquid.</b> Hyperliquid's outcome markets (HIP-4) trade on its own exchange, and its public API keeps no volume history once a market settles. So volume is collected live during the hourly order-book job. Until November 12, 2026 it came from how much each live market's 24-hour volume grew between checks every 10 seconds, which missed trades in a market's last seconds before settling (often large buys near $1). Since then it comes from Hyperliquid's public trade feed, with the 24-hour figures filling any gap the feed missed. History starts with the first full day of collection, November 11, 2026. Hyperliquid words its markets as “above X”. They count as Up/Down here, like Kalshi's 15-minute markets, because X is set to the price when the market lists; where a deployer lists several targets for one window, those are strike markets. Volume before December 16, 2026 can't be split that finely, so it all counts as Up/Down (strike ladders were about 0.3% of it). Markets settled on Chainlink prices were added on that date too; their earlier volume is rebuilt from saved 24-hour figures, without wallets or fees. Markets that list and settle entirely between two runs of the job, a few minutes at most, are missed. Its Yes and No order books show the same trades, so contracts are counted once and cash values each contract at its Yes price. Durations are each market's time from listing to settlement, rounded up to the nearest of 5m, 15m, 1h, 4h and 1d, with a few minutes' slack because markets are listed shortly before their window opens (until November 13, 2026, without the slack, so some 15m and 1h markets were counted one bucket longer). Platform volume totals, for the volume share, are the whole exchange: every outcome market (mostly sports) and spot pair from DefiLlama, plus every perp market, Hyperliquid's own and those HIP-3 deployers list, from Hyperliquid's hourly candles (each hour's volume at its typical price; DefiLlama's perps volume is paid-only). Perps and spot have no $1 contracts, so their dollar volume counts in both measures, and outcome cash is valued at each fill's price. Wallets come from Hyperliquid's public trade feed, which the same job follows (it shows both wallets on every fill), from ${M?.hyperliquid?.traders_from ? fmtDate(M.hyperliquid.traders_from, "day") : "the start of collection"}: they drive the trader counts, concentration and top traders. Fees are estimated. Outcome markets charge only when a position is closed or settled, with no maker rebates, so the feed tracks each wallet's position in each market and applies the typical rates seen on real fills: 0.07% of value for a taker closing, 0.06% for a maker, 0.14% of the payout at settlement, times the market's fee scale. Actual rates fall with a wallet's volume tier and staking, so this likely overstates fees a little for the largest traders. Estimates start the day after the feed's first full day, when every market in scope has been seen from listing. The platform fee total, for the fee share, is all of Hyperliquid's fees from DefiLlama: perps, spot and outcome markets, including front-ends' builder fees (its perps figure also counts priority fees and Hyperliquid's share of stablecoin reserve yield). DefiLlama's HLP line is left out because it is a cut of those same fees. The same total is used for Gross and Net.</p>
      <p><b>Fees.</b> <i>Gross</i> is what takers are charged. Polymarket Intl fees are the actual fees recorded on each on-chain fill. Takers pay them; makers pay none. Predict.fun's fills record the most an order could be charged and the excess is refunded to the taker in the same transaction, so its gross is the recorded fee minus those refunds, measured per day from its fee contracts. Its fees are charged in shares when buying, valued here at the fill price. Kalshi and Polymarket US don't publish fees, so they're estimated per trade from each venue's published formula, rate × contracts × price × (1 − price). Kalshi's rate is 7% for takers × the series' fee multiplier, plus 1.75% on series that also charge makers. Polymarket US uses its dated schedule, currently 6.95%. Kalshi rounds each order's fee up to the next cent, so its estimate runs slightly low. Kalshi's fee settings are today's, applied to all history. <i>Net</i> is gross minus maker rebates, and nothing else: referral rewards, taker rebates, liquidity rewards and market-maker programmes aren't subtracted. Polymarket Intl: all crypto fees through January 14, 2026, then the published 20% for crypto and 25% for finance, checked against rebates paid on sample markets; its platform total uses the rebates actually paid on-chain. Predict.fun: rebates actually paid, measured per day on-chain (25% of fees on Up/Down markets since July 16, 2026). Polymarket US: its filed schedule, a coefficient of 0.0125 until October 19, 2026, then tiers by each maker's prior-month volume. Trades don't show who the maker was, so all maker volume is assumed to earn the top tier (0.0104, about 15% of the taker fee), which makes net a low estimate. Kalshi: its fee schedule has no per-fill maker rebate on these markets, so net equals gross. “Share of platform fees” uses the same basis for both the short-term fees and the venue's total. “Share of platform fees” divides short-term fees by the venue's total fees, calculated the same way.</p>
      <p><b>Liquidity rewards.</b> Rewards for resting orders across each venue's whole platform, not only the short-term price markets above. Maker rebates, referrals, holding rewards and volume incentives aren't included. <i>Kalshi</i> lists a reward pool for each market. Each pool that was marked paid, is still running or ended in the last two days is spread evenly over its period and assigned to its series' category. Kalshi publishes pool sizes but not amounts paid, and a market without two-sided depth pays less than its pool, so these are upper limits. Kalshi's list starts with pools from September 24, 2025. <i>Polymarket Intl</i> totals are actual on-chain payouts from its two reward wallets, dated to the day earned, without transfers to its own treasury. They include occasional extra batches paid to thousands of wallets, such as $563K on August 7, 2026. Payouts don't name a market, so the category split is an estimate made two ways, with a dashed line on the chart where the method changes. From November 9, 2026, each day's payouts are split by the reward rates Polymarket posts for each market, saved once a day, so markets that open and close between saves are missed. Polymarket doesn't keep those rates for closed markets, so before that date each wallet's payout is split by where it made markets that day. That favors markets that fill often: in a check in early November 2026, politics was 53% of this estimate and 38% of posted reward rates. Wallets with no fills that day are shown as <i>Not attributed</i>. Polymarket US rewards aren't public. Categories combine each venue's own labels, so they line up only approximately.</p>
      <p><b>Traders.</b> Unique Polymarket Intl and Predict.fun wallets, makers and takers, from on-chain fills. Counts use approximate distinct counting, accurate to about 2%. Hyperliquid counts are exact over its public trade feed, which misses trades in the minute or two between hourly runs, so they can be slightly low. Kalshi doesn't publish account-level trades.</p>
      <p><b>Concentration.</b> Each Polymarket Intl or Predict.fun wallet's volume is the dollars (USDC or USDT) it paid or received on its own side of every fill in these markets, as maker or taker, the same measure as the Top traders table. Every fill has two sides, so wallet volumes add up to about 2× the taker-side cash shown in the volume charts. Wallets are ranked by exact volume; percentile tiers round up, so the top 1% of 250 wallets is 3. A wallet isn't necessarily a person: one trader can run several wallets, which would make true concentration higher. The Gini coefficient is exact over all wallets. The 7-day and 30-day windows end on the date shown and refresh weekly; the trend uses complete Monday–Sunday weeks.</p>
      <p><b>Top traders' PnL.</b> Realized on markets that resolved, net of fees actually paid and plus maker rebates. <i>Polymarket Intl</i>: the fee on each fill, scaled before April 29, 2026 to Polymarket's daily fee totals like the fee charts (Dune's fee field overstates them 18–40× before then); rebates are estimated per market from its rebate rate, because payouts don't name the market. <i>Predict.fun</i>: fills record the most an order can be charged, and its fee contracts refund the rest in the same transaction and pay maker rebates, often in shares of the other outcome, which then pay out like any share. Makers' fees are refunded in full. Refunds of takers' fees on sells come back in USDT and can't be tied to a market, so they're left out (about 2% of taker fees). <i>Hyperliquid</i>: estimated fees (see Hyperliquid above); its outcome markets pay no maker rebates. Long windows add up stored weeks; those stored before December 2026 are being rebuilt with this definition, and a window shows no PnL until all its weeks are.</p>
      <p><b>Trader types.</b> The Bot or Manual guess in the Top traders tables comes from how each wallet's orders in these markets were spaced in the latest 7 days it traded them. An order is one order ID, however many fills it took. Hyperliquid's trade feed has no order IDs, so there a wallet's back-to-back fills in one transaction, or at one price for a resting order, count as one order. Hyperliquid orders from before the job began recording them, in early December 2026, come from each wallet's fills in Hyperliquid's API. A few wallets trade perps so heavily that their fills are too many to page through; they're scored from their totals until the job has a week of their orders. Six signals point one way or the other. <i>Rate</i>: orders per hour the wallet was active, the most orders in any one minute, and the median time between its taker orders (ones that filled at once against the book). A person clicking manages a few orders a minute at most. <i>Stamina</i>: hours of the day it trades, per active day, and its longest pause. A wallet that never stops for more than 4 hours across 5 or more days isn't one person. <i>Multitasking</i>: taker orders in a different market within 2 seconds of its previous one. <i>Breadth</i>: markets traded per day. A 5-minute market lists 288 times a day for each asset. <i>Size</i>: the median order. Larger, less frequent orders look like someone clicking. <i>Account</i>, Polymarket only: a plain wallet trading directly. Polymarket's website trades through a proxy or Safe account, so a plain wallet is placing orders through the API. Each signal adds evidence for one side, weighted by hand, and the confidence is how far the total leans, capped lower when a wallet has few orders. It isn't measured against wallets known to be bots, because no such list is public, so read it as a reasoned guess. A team taking turns at one wallet would look like a bot, and a slow program placing a few large orders would look manual. Wallets that haven't traded these markets in a while keep the label from the last week they did. A wallet with no order times on file is scored from its fills, markets and dollars per fill (in its latest listed week, or on Hyperliquid its recent days), with confidence capped at 80%.</p>
      <p><b>Sources.</b> Polymarket Intl and Predict.fun on-chain trades and Kalshi daily reports via Dune; Polymarket US time-and-sales files from polymarketexchange.com; Polymarket profiles via the Gamma API; Kalshi series metadata and leaderboard via Kalshi's public API; order books from the Polymarket CLOB and Kalshi APIs and Predict.fun's REST API, which also supplies Predict.fun account names. History refreshes daily and order-book snapshots hourly. Days are UTC; the current partial day is excluded.</p>`;
  }

  async function load() {
    const get = (u) => fetch(u, { cache: "no-cache" }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    [M, L, OB, C] = await Promise.all([get("data/metrics.json"), get("data/leaders.json"), get("data/orderbook.json"), get("data/concentration.json")]);
    const upd = [M?.updated, OB?.updated].filter(Boolean).map((s) => s.replace("T", " ").slice(0, 16) + " UTC");
    $("#updated").textContent = M ? `History updated ${upd[0]}${upd[1] ? ` · order books ${upd[1]}` : ""}` : "No data yet";
    // Kalshi has no in-scope maker rebate, so its net series are its gross series
    if (M) for (const p of FEE_VENUES.filter(hasVenue)) {
      for (const s of M[p].series) s.fees_net ||= s.fees;
      M[p].totals.fees_net ||= M[p].totals.fees;
    }
    renderNotes();
    renderAll();
    renderLeaders();
    renderLiquidity();
  }

  bindSeg("#f-range", "range", renderAll, Number);
  bindSeg("#f-gran", "gran", renderAll);
  bindSeg("#f-group", "group", renderAll);
  bindSeg("#f-measure", "measure", renderAll);
  $("#f-cls").addEventListener("change", (e) => { state.cls = e.target.value; savePrefs(); renderAll(); });
  bindSeg("#f-fee-basis", "feeBasis", () => renderFees(timeFrame()));
  bindSeg("#f-long-venue", "longVenue", () => renderLong(timeFrame()));
  bindSeg("#f-rw-gran", "rewardGran", renderRewards);
  bindSeg("#f-conc-window", "concWindow", renderConcentration);
  bindSeg("#f-conc-venue", "concVenue", renderConcentration);
  bindSeg("#f-conc-scale", "concScale", renderConcentration);
  bindSeg("#f-lb-platform", "lbPlatform", renderLeaders);
  bindSeg("#f-ob-asset", "obAsset", renderLiquidity);
  bindSeg("#f-ob-res", "obRes", renderLiquidity);
  bindSeg("#f-ob-side", "obSide", renderLiquidity);
  bindSeg("#f-ob-band", "obBand", renderLiquidity, Number);

  window.addEventListener("resize", () => Object.values(charts).forEach((c) => c.resize()));
  window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => { renderAll(); renderLiquidity(); });
  load();
})();
