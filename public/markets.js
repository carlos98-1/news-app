// Markets: delayed quotes from api/markets (Mac) or data/markets.json (online), polled every 5 minutes while visible and subscribed.
const POLL_MS = 5 * 60 * 1000;
const SVG = "http://www.w3.org/2000/svg";
import { openDialog, closeDialog, wireDialog } from "./dialog.js";
// Shared store: one data object and one poller, any number of subscribers (Markets tab, For You ticker).
const subs = new Set();
let timer = null;
let data = null;
let loadedAt = 0;
let inflight = null;
let failed = false;
let onVis = null;
let host = null; // Markets tab container
let unsubTab = null;
let sortBy = "size";
let tickerHost = null;
let unsubTicker = null;

function h(tag, props, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v == null || v === false) continue;
    if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
    else n.setAttribute(k, v);
  }
  n.append(...kids.filter((x) => x != null));
  return n;
}

const nf = (d) => new Intl.NumberFormat("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
const FMT = { usd: nf(2), index: nf(2), fx: nf(4), rate: nf(2) };
const fmtPrice = (r) => (r.fmt === "rate" ? `${FMT.rate.format(r.price)}%` : FMT[r.fmt]?.format(r.price) ?? nf(2).format(r.price));

function change(r) {
  let v = r.changePct;
  let txt;
  if (v == null && r.change != null) { v = r.change; txt = `${Math.abs(v).toFixed(2)} pp`; } // rates: percentage points
  else if (v == null) return h("span", { class: "mk-chg flat" }, "–");
  else txt = `${Math.abs(v).toFixed(2)}%`;
  const dir = v > 0 ? "up" : v < 0 ? "down" : "flat";
  const sign = v > 0 ? "▲ +" : v < 0 ? "▼ −" : "● ";
  return h("span", { class: `mk-chg ${dir}` }, sign + txt);
}

function spark(r, size) {
  const pts = r.points ?? [];
  const cls = size?.wide ? "mk-spark wide" : size ? "mk-spark mini" : "mk-spark";
  if (pts.length < 2) return h("span", { class: cls });
  const W = size?.w ?? 80, H = size?.h ?? 28, P = 2;
  let lo = Math.min(...pts), hi = Math.max(...pts);
  const hasPrev = r.prevClose != null && r.prevClose >= lo * 0.995 && r.prevClose <= hi * 1.005 && r.fmt !== "rate";
  if (hasPrev) { lo = Math.min(lo, r.prevClose); hi = Math.max(hi, r.prevClose); }
  const span = hi - lo || 1;
  const y = (v) => (P + (H - 2 * P) * (1 - (v - lo) / span)).toFixed(1);
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  svg.setAttribute("width", W);
  svg.setAttribute("height", H);
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("class", cls);
  if (size?.wide) svg.setAttribute("preserveAspectRatio", "none");
  if (hasPrev) {
    const l = document.createElementNS(SVG, "line");
    for (const [k, v] of [["x1", 0], ["x2", W], ["y1", y(r.prevClose)], ["y2", y(r.prevClose)], ["class", "mk-prev"]]) l.setAttribute(k, v);
    svg.append(l);
  }
  const up = (r.changePct ?? r.change ?? pts[pts.length - 1] - pts[0]) >= 0;
  const line = document.createElementNS(SVG, "polyline");
  const coords = pts.map((v, i) => `${(P + ((W - 2 * P) * i) / (pts.length - 1)).toFixed(1)},${y(v)}`);
  if (size?.wide) {
    const area = document.createElementNS(SVG, "polygon");
    area.setAttribute("points", `${P},${H} ${coords.join(" ")} ${W - P},${H}`);
    area.setAttribute("class", "mk-area");
    area.setAttribute("fill", (r.changePct ?? r.change ?? pts[pts.length - 1] - pts[0]) >= 0 ? "var(--up)" : "var(--down)");
    svg.append(area);
  }
  line.setAttribute("points", coords.join(" "));
  line.setAttribute("fill", "none");
  line.setAttribute("stroke", up ? "var(--up)" : "var(--down)");
  line.setAttribute("stroke-width", "1.5");
  line.setAttribute("stroke-linejoin", "round");
  line.setAttribute("stroke-linecap", "round");
  svg.append(line);
  return svg;
}

// Prices that changed in the latest refresh, keyed by symbol/name: 1 up, -1 down.
let moved = new Map();
const priceEl = (r, cls = "mk-price") => {
  const dir = moved.get(r.symbol ?? r.name);
  return h("span", { class: dir ? `${cls} ${dir > 0 ? "tick-up" : "tick-down"}` : cls }, fmtPrice(r));
};

// Every market row opens the big pop-up: click, or Enter/Space when focused.
const opens = (r, cls) => ({
  class: `${cls} mk-open`, role: "button", tabindex: "0", "aria-label": `${r.name}: open chart`,
  onclick: () => openMarket(r),
  onkeydown: (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openMarket(r); } },
});

const tile = (r) => h("div", opens(r, "mk-tile"),
  h("div", { class: "mk-name" }, r.name),
  priceEl(r),
  h("div", { class: "mk-row" }, change(r), spark(r)));

const stockRow = (r) => h("div", opens(r, "mk-stock"),
  h("div", { class: "mk-id" }, h("b", {}, r.symbol), h("span", { class: "mk-sub" }, r.name)),
  spark(r),
  h("div", { class: "mk-pc" }, priceEl(r), change(r)));

function drawTab() {
  if (!host) return;
  if (!data) {
    host.replaceChildren(failed
      ? h("div", { class: "mk-msg" }, h("p", {}, "Couldn't load market data right now."), h("button", { class: "mk-btn", onclick: () => { failed = false; host.replaceChildren(h("p", { class: "empty" }, "Loading markets…")); load(true); } }, "Retry"))
      : h("p", { class: "empty" }, "Loading markets…"));
    return;
  }
  const time = new Date(data.updated).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
  const head = h("p", { class: "mk-head" }, `Updated ${time} · prices ~15 min delayed${data.stale ? " · showing last known prices" : ""}`);
  const secs = data.groups.map((g) => {
    if (g.kind === "tile") return h("section", { class: "mk-sec" }, h("h2", {}, g.name), h("div", { class: "mk-tiles" }, ...g.rows.map(tile)));
    const rows = g.rows.slice();
    if (sortBy === "movers") rows.sort((a, b) => Math.abs(b.changePct ?? 0) - Math.abs(a.changePct ?? 0));
    const btn = (id, label) => h("button", { class: "mk-btn", "aria-pressed": String(sortBy === id), onclick: () => { sortBy = id; drawTab(); } }, label);
    return h("section", { class: "mk-sec" },
      h("div", { class: "mk-sechead" }, h("h2", {}, g.name), h("div", { class: "mk-toggle", role: "group", "aria-label": "Sort" }, btn("size", "By size"), btn("movers", "Biggest movers"))),
      h("div", { class: "mk-stocks" }, ...rows.map(stockRow)));
  });
  host.replaceChildren(h("div", { class: "markets" }, head, ...secs));
}

// Compact ticker row: short name, price, signed change, mini chart.
const tickRow = (r, stock) => h("div", { ...opens(r, "tk-row"), title: r.name },
  h("span", { class: "tk-name" }, stock ? r.symbol : r.name),
  h("span", { class: "tk-price" }, fmtPrice(r)),
  change(r),
  spark(r, { w: 44, h: 14 }));

// Column row: name and price, then change and full name, then a full-width chart.
const tickCard = (r, stock) => h("div", { ...opens(r, "tk-card"), title: r.name },
  h("div", { class: "tk-top" }, h("span", { class: "tk-name" }, stock ? r.symbol : r.name), priceEl(r, "tk-price")),
  h("div", { class: "tk-sub" }, h("span", {}, stock ? r.name : ""), change(r)),
  spark(r, { w: 300, h: 44, wide: true }));

function drawTicker() {
  if (!tickerHost) return;
  if (!data) {
    tickerHost.replaceChildren(h("p", { class: "tk-msg" }, failed ? "Markets unavailable" : "Loading markets…"));
    return;
  }
  const time = new Date(data.updated).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
  const note = `~15 min delayed · ${time}`;
  // Both layouts scroll by themselves: the content twice over, slid by half its length on a loop.
  const strip = tickerHost.classList.contains("strip");
  const once = () => strip
    ? [h("span", { class: "tk-note" }, note), ...data.groups.flatMap((g) => g.rows.map((r) => tickRow(r, g.kind === "stock")))]
    : [h("p", { class: "tk-note" }, note), ...data.groups.flatMap((g) => [h("h3", { class: "tk-group" }, g.name), ...g.rows.map((r) => tickCard(r, g.kind === "stock"))])];
  // The repeat stays clickable (it's on screen half the time) but out of the tab order and screen readers.
  const copy = h("div", { class: "tk-copy", "aria-hidden": "true" }, ...once());
  for (const n of copy.querySelectorAll("[tabindex]")) n.tabIndex = -1;
  const track = h("div", { class: "tk-track" }, h("div", { class: "tk-copy" }, ...once()), copy);
  const rows = data.groups.reduce((n, g) => n + g.rows.length, 0);
  track.style.setProperty("--tk-dur", `${rows * 2.5}s`); // column: about one card every 2.5s
  // A quote refresh replaces the track: carry on from the same point instead of jumping back.
  const was = tickerHost.querySelector(".tk-track")?.getAnimations()[0];
  const at = was?.currentTime, wasStrip = tickerHost.dataset.layout === "strip";
  const keep = tickerHost.scrollTop;
  tickerHost.replaceChildren(track);
  tickerHost.dataset.layout = strip ? "strip" : "column";
  tickerHost.scrollTop = keep;
  const now = track.getAnimations()[0];
  if (now && at != null && wasStrip === strip) now.currentTime = at;
}

// Live from the Mac service; online (GitHub Pages) there is no service, so use the
// snapshot the build writes every 10 minutes.
async function getQuotes() {
  for (const path of ["api/markets", `data/markets.json?t=${Date.now()}`]) {
    try {
      const res = await fetch(path, { cache: "no-store" });
      if (res.ok) return await res.json();
    } catch {}
  }
  throw new Error("Market data unavailable");
}

async function fetchData() {
  try {
    const next = await getQuotes();
    const before = new Map((data?.groups ?? []).flatMap((g) => g.rows.map((r) => [r.symbol ?? r.name, r.price])));
    moved = new Map(next.groups.flatMap((g) => g.rows
      .filter((r) => before.has(r.symbol ?? r.name) && before.get(r.symbol ?? r.name) !== r.price)
      .map((r) => [r.symbol ?? r.name, r.price > before.get(r.symbol ?? r.name) ? 1 : -1])));
    data = next;
    loadedAt = Date.now();
    failed = false;
  } catch {
    if (!data) failed = true;
  }
  for (const fn of subs) fn();
  moved = new Map(); // animate a change once, not on every later redraw
}

function load(force) {
  if (inflight) return inflight;
  if (!force && data && Date.now() - loadedAt < 60_000) return Promise.resolve();
  inflight = fetchData().finally(() => { inflight = null; });
  return inflight;
}

function subscribe(fn) {
  subs.add(fn);
  fn(); // current data immediately
  if (subs.size === 1) {
    timer = setInterval(() => { if (!document.hidden) load(true); }, POLL_MS);
    onVis = () => { if (!document.hidden) load(); };
    document.addEventListener("visibilitychange", onVis);
  }
  load();
  return () => {
    if (!subs.delete(fn) || subs.size) return;
    clearInterval(timer);
    timer = null;
    document.removeEventListener("visibilitychange", onVis);
    onVis = null;
  };
}

export function renderMarkets(container) {
  host = container;
  unsubTab?.();
  unsubTab = subscribe(drawTab);
}

export function stopMarkets() {
  unsubTab?.();
  unsubTab = null;
  host = null;
}

// For You sidebar / strip. `container` is the aside; its "strip" class selects the layout.
export function mountTicker(container) {
  tickerHost = container;
  unsubTicker?.();
  unsubTicker = subscribe(drawTicker);
}

export function redrawTicker() { drawTicker(); }

export function unmountTicker() {
  unsubTicker?.();
  unsubTicker = null;
  tickerHost = null;
}

// ---------- Market pop-up: big chart with 1D-1Y, stats and related stories ----------

let hooks = { related: () => [], renderStory: null };
// app.js supplies story search and its card renderer, so tapped stories open like anywhere else.
export function initMarketDetail(h) { hooks = h; }

let history = null, historyAt = 0, historyReq = null;
function loadHistory() {
  if (history && Date.now() - historyAt < 30 * 60 * 1000) return Promise.resolve(history);
  return (historyReq ??= fetch(`data/history.json?t=${Date.now()}`, { cache: "no-store" })
    .then((res) => (res.ok ? res.json() : Promise.reject(new Error(String(res.status)))))
    .then((j) => { history = j; historyAt = Date.now(); return j; })
    .finally(() => { historyReq = null; }));
}

const RANGES = [["1d", "1D"], ["5d", "5D"], ["1m", "1M"], ["6m", "6M"], ["1y", "1Y"]];
const DAYS = { "1m": 31, "6m": 183, "1y": 366 };

// {t, c} for a range; undefined while history is loading, null when there is none.
function rangeSeries(r, key) {
  if (key === "1d") return r.fmt === "rate" || !r.points?.length ? null : { t: r.times ?? [], c: r.points };
  if (!history) return historyReq ? undefined : null;
  const s = history.series?.[r.symbol];
  if (key === "5d") return s?.["5d"] ?? null;
  const y = s?.["1y"];
  if (!y?.c.length) return null;
  const cut = y.t[y.t.length - 1] - DAYS[key] * 1440;
  const i = Math.max(0, y.t.findIndex((t) => t >= cut));
  return { t: y.t.slice(i), c: y.c.slice(i) };
}

// Words that find a market in the news. Short or ambiguous tickers use the company name only.
const ALIASES = {
  GOOGL: ["Google", "Alphabet"], META: ["Meta", "Facebook", "Instagram", "WhatsApp"], "BRK-B": ["Berkshire", "Warren Buffett"],
  "^GSPC": ["S&P 500", "Wall Street"], "^IXIC": ["Nasdaq"], "^DJI": ["Dow Jones"], "^FTSE": ["FTSE"],
  "CL=F": ["oil price", "oil prices", "crude"], "BZ=F": ["Brent", "oil price", "oil prices"], "NG=F": ["natural gas", "gas prices", "energy bills"],
  "GC=F": ["gold"], "SI=F": ["silver"], "BTC-USD": ["Bitcoin", "crypto"], "ETH-USD": ["Ethereum"],
  "GBPUSD=X": ["pound", "sterling"], "GBPEUR=X": ["pound", "sterling", "euro"],
  IUDBEDR: ["interest rates", "Bank of England", "base rate"], IUDMNZC: ["gilt", "gilts", "borrowing costs"],
  NVDA: ["Nvidia"], TSLA: ["Tesla", "Elon Musk"], AMZN: ["Amazon"], MSFT: ["Microsoft"], AAPL: ["Apple", "iPhone"],
};
const termsFor = (r) => [...new Set([r.name.replace(/\s*\(.*\)/, ""), ...(ALIASES[r.symbol] ?? [])])];

const fmtTime = (min, key) => {
  const d = new Date(min * 60000);
  if (key === "1d") return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (key === "5d") return d.toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" });
  return d.toLocaleDateString([], { day: "numeric", month: "short", year: "numeric" });
};
const pct = (a, b) => (b ? ((a - b) / b) * 100 : null);
const signed = (v) => (v == null ? "–" : `${v > 0 ? "+" : v < 0 ? "−" : ""}${Math.abs(v).toFixed(2)}%`);

let dlg = null, cur = null, curRange = "1d";
const isSheet = () => matchMedia("(max-width: 600px)").matches;

function buildDialog() {
  dlg = h("dialog", { id: "market", class: "mkd", "aria-labelledby": "mkd-name", tabindex: "-1" });
  dlg.innerHTML = `
    <div class="mkd-grab" aria-hidden="true"></div>
    <header class="mkd-head">
      <div class="mkd-title"><h2 id="mkd-name"></h2><span class="mkd-sym"></span></div>
      <button class="icon-btn mkd-close" aria-label="Close" title="Close (Esc)"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg></button>
    </header>
    <div class="mkd-quote"><span class="mkd-price"></span><span class="mkd-today"></span></div>
    <div class="seg" role="tablist" aria-label="Chart range"><span class="seg-pill" aria-hidden="true"></span></div>
    <div class="mkd-chart">
      <div class="mkd-readout" aria-live="polite"></div>
      <div class="mkd-plot"></div>
      <div class="mkd-cross" aria-hidden="true"><i></i><b></b></div>
    </div>
    <dl class="mkd-stats"></dl>
    <section class="mkd-news"></section>`;
  const seg = dlg.querySelector(".seg");
  for (const [key, label] of RANGES) {
    seg.append(h("button", { class: "seg-btn", role: "tab", "data-range": key, onclick: () => setRange(key) }, label));
  }
  dlg.querySelector(".mkd-close").addEventListener("click", () => closeDialog(dlg, closeMs()));
  wireDialog(dlg, closeMs);
  wireCrosshair();
  wireSheetDrag();
  document.body.append(dlg);
}
const closeMs = () => (isSheet() ? 350 : 150);

export function openMarket(r) {
  if (!dlg) buildDialog();
  cur = r;
  dlg.querySelector("#mkd-name").textContent = r.name;
  dlg.querySelector(".mkd-sym").textContent = /^[A-Z]{1,5}(-[A-Z])?$/.test(r.symbol ?? "") && r.fmt !== "rate" ? r.symbol : ""; // companies only
  dlg.querySelector(".mkd-price").textContent = fmtPrice(r);
  dlg.querySelector(".mkd-today").replaceChildren(change(r), h("span", { class: "mkd-muted" }, r.fmt === "rate" ? " since last change" : " today"));
  curRange = r.fmt === "rate" ? "6m" : "1d";
  renderNews();
  openDialog(dlg);
  dlg.focus({ preventScroll: true }); // focus the sheet itself, not the close button
  dlg.scrollTop = 0;
  setRange(curRange, { snap: true });
  loadHistory().then(() => cur === r && setRange(curRange, { redraw: false }), () => {}).finally(() => cur === r && updateSeg());
  updateSeg();
}

function updateSeg() {
  for (const b of dlg.querySelectorAll(".seg-btn")) {
    const key = b.dataset.range;
    const data = rangeSeries(cur, key);
    b.disabled = data === null;
    b.classList.toggle("loading", data === undefined);
    b.title = data === null ? "No data for this range" : "";
    b.setAttribute("aria-selected", String(key === curRange));
  }
}

function setRange(key, { snap = false, redraw = true } = {}) {
  curRange = key;
  updateSeg();
  const pill = dlg.querySelector(".seg-pill");
  const btn = dlg.querySelector(`.seg-btn[data-range="${key}"]`);
  if (snap) pill.classList.add("snap");
  requestAnimationFrame(() => {
    pill.style.width = `${btn.offsetWidth}px`;
    pill.style.transform = `translateX(${btn.offsetLeft}px)`;
    if (snap) { void pill.offsetWidth; pill.classList.remove("snap"); }
  });
  if (redraw || !dlg.querySelector(".mkd-plot svg")) drawChart();
}

let plot = null; // {t, c, lo, hi} of what is drawn, for the crosshair
function drawChart() {
  const data = rangeSeries(cur, curRange);
  const host = dlg.querySelector(".mkd-plot");
  const stats = dlg.querySelector(".mkd-stats");
  if (!data || data.c.length < 2) {
    plot = null;
    host.replaceChildren(h("p", { class: "mkd-empty" }, data === undefined ? "Loading history…" : "No chart for this range yet."));
    stats.replaceChildren();
    dlg.querySelector(".mkd-readout").textContent = "";
    return;
  }
  const W = 640, H = 240, P = 6;
  const prev = curRange === "1d" && cur.prevClose != null && cur.fmt !== "rate" ? cur.prevClose : null;
  let lo = Math.min(...data.c), hi = Math.max(...data.c);
  if (prev != null) { lo = Math.min(lo, prev); hi = Math.max(hi, prev); }
  const pad = (hi - lo || Math.abs(hi) * 0.01 || 1) * 0.08;
  lo -= pad; hi += pad;
  const x = (i) => P + ((W - 2 * P) * i) / (data.c.length - 1);
  const y = (v) => H - P - ((H - 2 * P) * (v - lo)) / (hi - lo);
  const first = data.c[0], last = data.c[data.c.length - 1];
  const up = (curRange === "1d" && prev != null ? last - prev : last - first) >= 0;
  const color = up ? "var(--up)" : "var(--down)";
  const pts = data.c.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(" ");
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  svg.setAttribute("preserveAspectRatio", "none");
  svg.setAttribute("aria-hidden", "true");
  svg.innerHTML = `
    <defs><linearGradient id="mkd-fill" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="${color}" stop-opacity="0.28"/><stop offset="1" stop-color="${color}" stop-opacity="0"/>
    </linearGradient></defs>
    ${[0.25, 0.5, 0.75].map((f) => `<line class="mkd-grid" x1="0" x2="${W}" y1="${H * f}" y2="${H * f}"/>`).join("")}
    ${prev != null ? `<line class="mk-prev" x1="0" x2="${W}" y1="${y(prev).toFixed(1)}" y2="${y(prev).toFixed(1)}"/>` : ""}
    <polygon class="mkd-area" points="${P},${H} ${pts} ${W - P},${H}" fill="url(#mkd-fill)"/>
    <polyline class="mkd-line" points="${pts}" pathLength="1" fill="none" stroke="${color}"/>`;
  host.replaceChildren(svg);
  plot = { ...data, lo, hi, H, color };

  const label = { "1d": "today", "5d": "past 5 days", "1m": "past month", "6m": "past 6 months", "1y": "past year" }[curRange];
  const base = curRange === "1d" && prev != null ? prev : first;
  const rangeChg = cur.fmt === "rate" ? last - base : pct(last, base);
  const chgText = cur.fmt === "rate" ? `${rangeChg > 0 ? "+" : rangeChg < 0 ? "−" : ""}${Math.abs(rangeChg).toFixed(2)} pp` : signed(rangeChg);
  const readout = dlg.querySelector(".mkd-readout");
  readout.dataset.idle = `${chgText} ${label}`;
  readout.textContent = readout.dataset.idle;
  readout.className = `mkd-readout ${rangeChg > 0 ? "up" : rangeChg < 0 ? "down" : ""}`;

  const fmt = (v) => fmtPrice({ ...cur, price: v });
  const rows = [["Open", fmt(first)], ["High", fmt(Math.max(...data.c))], ["Low", fmt(Math.min(...data.c))]];
  if (prev != null) rows.push(["Prev close", fmt(prev)]);
  rows.push([`Change (${RANGES.find(([k]) => k === curRange)[1]})`, chgText]);
  stats.replaceChildren(...rows.map(([k, v]) => h("div", {}, h("dt", {}, k), h("dd", {}, v))));
}

// Pointer/touch crosshair: nearest point's price and time replace the range summary.
function wireCrosshair() {
  const box = dlg.querySelector(".mkd-chart");
  const cross = dlg.querySelector(".mkd-cross");
  const readout = dlg.querySelector(".mkd-readout");
  const show = (e) => {
    const area = dlg.querySelector(".mkd-plot svg");
    if (!plot || !area) return;
    const r = area.getBoundingClientRect();
    const f = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
    const i = Math.round(f * (plot.c.length - 1));
    const v = plot.c[i];
    const yPx = ((plot.H - 6 - ((plot.H - 12) * (v - plot.lo)) / (plot.hi - plot.lo)) / plot.H) * r.height;
    cross.style.setProperty("--x", `${(r.left - box.getBoundingClientRect().left) + (i / (plot.c.length - 1)) * r.width}px`);
    cross.style.setProperty("--y", `${(r.top - box.getBoundingClientRect().top) + yPx}px`);
    cross.style.setProperty("--c", plot.color);
    cross.classList.add("on");
    readout.textContent = `${fmtPrice({ ...cur, price: v })} · ${plot.t[i] ? fmtTime(plot.t[i], curRange) : ""}`;
  };
  const hide = () => { cross.classList.remove("on"); if (readout.dataset.idle) readout.textContent = readout.dataset.idle; };
  box.addEventListener("pointermove", show);
  box.addEventListener("pointerdown", show);
  box.addEventListener("pointerleave", hide);
  box.addEventListener("pointerup", (e) => { if (e.pointerType !== "mouse") hide(); });
}

// iPhone sheet: drag the handle or header down to dismiss; it follows the finger, then
// either closes or springs back (CSS transitions from wherever it was let go).
function wireSheetDrag() {
  let start = null, dy = 0;
  const grab = (e) => {
    if (!isSheet() || !e.target.closest(".mkd-grab, .mkd-head") || e.target.closest("button")) return;
    start = e.clientY; dy = 0;
    dlg.classList.add("dragging");
    dlg.setPointerCapture?.(e.pointerId);
  };
  dlg.addEventListener("pointerdown", grab);
  dlg.addEventListener("pointermove", (e) => {
    if (start == null) return;
    dy = Math.max(0, e.clientY - start);
    dlg.style.transform = `translateY(${dy}px)`;
  });
  const end = () => {
    if (start == null) return;
    start = null;
    dlg.classList.remove("dragging");
    if (dy > 110) closeDialog(dlg, 350);
    dlg.style.transform = "";
  };
  dlg.addEventListener("pointerup", end);
  dlg.addEventListener("pointercancel", end);
}

function renderNews() {
  const box = dlg.querySelector(".mkd-news");
  const items = hooks.related(termsFor(cur));
  box.replaceChildren(...(items.length && hooks.renderStory
    ? [h("h3", { class: "section-title" }, "In the news"), ...items.map(hooks.renderStory)]
    : []));
}
