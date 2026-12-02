// Markets: delayed quotes from api/markets (Mac) or data/markets.json (online), polled every 5 minutes while visible and subscribed.
const POLL_MS = 5 * 60 * 1000;
const SVG = "http://www.w3.org/2000/svg";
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

const tile = (r) => h("div", { class: "mk-tile" },
  h("div", { class: "mk-name" }, r.name),
  priceEl(r),
  h("div", { class: "mk-row" }, change(r), spark(r)));

const stockRow = (r) => h("div", { class: "mk-stock" },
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
const tickRow = (r, stock) => h("div", { class: "tk-row", title: r.name },
  h("span", { class: "tk-name" }, stock ? r.symbol : r.name),
  h("span", { class: "tk-price" }, fmtPrice(r)),
  change(r),
  spark(r, { w: 44, h: 14 }));

// Column row: name and price, then change and full name, then a full-width chart.
const tickCard = (r, stock) => h("div", { class: "tk-card", title: r.name },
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
  if (tickerHost.classList.contains("strip")) {
    const items = () => data.groups.flatMap((g) => g.rows.map((r) => tickRow(r, g.kind === "stock")));
    const track = h("div", { class: "tk-track" }, h("span", { class: "tk-note" }, note), ...items(), h("span", { class: "tk-note", "aria-hidden": "true" }, note), ...items());
    tickerHost.replaceChildren(track);
    return;
  }
  const keep = tickerHost.scrollTop;
  tickerHost.replaceChildren(
    ...data.groups.flatMap((g) => [h("h3", { class: "tk-group" }, g.name), ...g.rows.map((r) => tickCard(r, g.kind === "stock"))]),
    h("p", { class: "tk-note" }, note));
  tickerHost.scrollTop = keep;
}

// Live from the Mac service; online (GitHub Pages) there is no service, so use the
// snapshot the build writes every 30 minutes.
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
