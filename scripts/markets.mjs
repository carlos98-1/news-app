// Market data for the Markets tab: Yahoo Finance spark (delayed quotes) + Bank of England rates.
const UA = { "user-agent": "Mozilla/5.0" };
const TTL = 5 * 60 * 1000;
const BOE_TTL = 6 * 60 * 60 * 1000;

const TOP50 = `AAPL Apple|NVDA Nvidia|MSFT Microsoft|GOOGL Alphabet|AMZN Amazon|META Meta|AVGO Broadcom|TSLA Tesla|BRK-B Berkshire Hathaway|JPM JPMorgan Chase|LLY Eli Lilly|V Visa|WMT Walmart|ORCL Oracle|MA Mastercard|XOM ExxonMobil|NFLX Netflix|COST Costco|JNJ Johnson & Johnson|PLTR Palantir|HD Home Depot|ABBV AbbVie|BAC Bank of America|PG Procter & Gamble|AMD AMD|UNH UnitedHealth|KO Coca-Cola|GE GE Aerospace|CSCO Cisco|CVX Chevron|IBM IBM|WFC Wells Fargo|MU Micron|CRM Salesforce|MS Morgan Stanley|PM Philip Morris|TMUS T-Mobile US|GS Goldman Sachs|CAT Caterpillar|AXP American Express|MCD McDonald's|ABT Abbott|LIN Linde|MRK Merck|RTX RTX|PEP PepsiCo|DIS Disney|INTU Intuit|NOW ServiceNow|T AT&T`
  .split("|").map((s) => { const i = s.indexOf(" "); return [s.slice(0, i), s.slice(i + 1)]; });

const GROUPS = [
  { id: "indices", name: "Indices", kind: "tile", fmt: "index", syms: [["^GSPC", "S&P 500"], ["^IXIC", "Nasdaq"], ["^DJI", "Dow Jones"], ["^FTSE", "FTSE 100"]] },
  { id: "commodities", name: "Commodities", kind: "tile", fmt: "usd", syms: [["GC=F", "Gold"], ["SI=F", "Silver"], ["CL=F", "Oil (WTI)"], ["BZ=F", "Oil (Brent)"], ["NG=F", "Natural gas"]] },
  { id: "crypto", name: "Crypto", kind: "tile", fmt: "usd", syms: [["BTC-USD", "Bitcoin"], ["ETH-USD", "Ethereum"]] },
  { id: "fx", name: "Currencies & UK rates", kind: "tile", fmt: "fx", syms: [["GBPUSD=X", "GBP/USD"], ["GBPEUR=X", "GBP/EUR"]] },
  { id: "top50", name: "Top 50 S&P 500", kind: "stock", fmt: "usd", syms: TOP50 },
];

async function spark(symbols, range = "1d", interval = "5m") {
  const url = `https://query1.finance.yahoo.com/v8/finance/spark?symbols=${symbols.map(encodeURIComponent).join(",")}&range=${range}&interval=${interval}`;
  const res = await fetch(url, { headers: UA, signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`yahoo ${res.status}`);
  return res.json();
}

// Close prices with their timestamps (unix minutes), dropping gaps Yahoo leaves as null.
function series(d) {
  const spk = d?.spark ?? d; // tolerate either shape
  const t = [], c = [];
  (spk?.close ?? []).forEach((v, i) => {
    if (typeof v !== "number" || !isFinite(v)) return;
    t.push(Math.round((spk.timestamp?.[i] ?? 0) / 60));
    c.push(+v.toPrecision(6));
  });
  return { spk, t, c };
}

function toRow(sym, name, d, fmt) {
  const { spk, t, c: close } = series(d);
  if (!close.length) return null;
  const price = close[close.length - 1];
  const prev = typeof spk.chartPreviousClose === "number" ? spk.chartPreviousClose : (typeof spk.previousClose === "number" ? spk.previousClose : null);
  const changePct = prev ? ((price - prev) / prev) * 100 : null;
  const step = Math.max(1, Math.ceil(close.length / 60));
  const keep = (_, i) => i % step === 0 || i === close.length - 1;
  return { symbol: sym, name, price, prevClose: prev, changePct, fmt, points: close.filter(keep), times: t.filter(keep) };
}

let cache = null; // {at, data}
async function fetchYahoo() {
  const all = GROUPS.flatMap((g) => g.syms.map(([s, n]) => [s, n, g.fmt]));
  const rows = new Map();
  for (let i = 0; i < all.length; i += 20) {
    const batch = all.slice(i, i + 20);
    try {
      const json = await spark(batch.map((b) => b[0]));
      for (const [s, n, f] of batch) {
        const r = toRow(s, n, json[s], f);
        if (r) rows.set(s, r);
      }
    } catch (e) {
      console.error("markets batch failed:", e.message);
    }
  }
  return rows;
}

let boe = null; // {at, rows}
async function fetchBoE() {
  const from = new Date(Date.now() - 366 * 864e5);
  const datefrom = `${String(from.getUTCDate()).padStart(2, "0")}/${from.toLocaleString("en-GB", { month: "short", timeZone: "UTC" })}/${from.getUTCFullYear()}`;
  const url = `https://www.bankofengland.co.uk/boeapps/database/_iadb-fromshowcolumns.asp?csv.x=yes&Datefrom=${datefrom}&Dateto=now&SeriesCodes=IUDBEDR,IUDMNZC&CSVF=TN&UsingCodes=Y&VPD=Y&VFD=N`;
  const res = await fetch(url, {
    headers: { "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36", accept: "text/csv,*/*" },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`boe ${res.status}`);
  const lines = (await res.text()).split(/\r?\n/).filter((l) => l.trim());
  const head = lines[0].split(",").map((s) => s.trim().replace(/"/g, ""));
  const out = [];
  for (const [code, name] of [["IUDBEDR", "Bank Rate"], ["IUDMNZC", "UK 10y gilt yield"]]) {
    const col = head.indexOf(code);
    if (col < 0) continue;
    const dated = lines.slice(1).map((l) => l.split(",")).map((f) => [Date.parse(f[0].replace(/"/g, "")), parseFloat(f[col])])
      .filter(([d, v]) => isFinite(d) && isFinite(v));
    if (!dated.length) continue;
    const vals = dated.map(([, v]) => v);
    const price = vals[vals.length - 1];
    const prev = vals.length > 1 ? vals[vals.length - 2] : null;
    out.push({ symbol: code, name, price, prevClose: prev, changePct: null, change: prev == null ? null : price - prev, fmt: "rate", points: vals.slice(-60),
      history: { t: dated.map(([d]) => Math.round(d / 60000)), c: vals } });
  }
  return out;
}

async function getBoE() {
  if (boe && Date.now() - boe.at < BOE_TTL) return boe.rows;
  try {
    const rows = await fetchBoE();
    boe = { at: Date.now(), rows };
    return rows;
  } catch (e) {
    console.error("BoE fetch failed:", e.message);
    if (boe) return boe.rows;
    boe = { at: Date.now() - BOE_TTL + 10 * 60 * 1000, rows: [] }; // retry in 10 min
    return [];
  }
}

export async function getMarkets() {
  if (cache && Date.now() - cache.at < TTL) return cache.data;
  const rows = await fetchYahoo();
  if (!rows.size) {
    if (cache) return { ...cache.data, stale: true };
    throw new Error("no market data");
  }
  const rates = await getBoE();
  const groups = GROUPS.map((g) => {
    const rs = g.syms.map(([s]) => rows.get(s)).filter(Boolean);
    if (g.id === "fx") rs.push(...rates.map(({ history, ...r }) => r)); // history goes to history.json only
    return { id: g.id, name: g.name, kind: g.kind, rows: rs };
  }).filter((g) => g.rows.length);
  const data = { updated: new Date().toISOString(), stale: false, groups };
  cache = { at: Date.now(), data };
  return data;
}

// Day details for the pop-up's stats from Yahoo's chart endpoint (one symbol per request):
// exchange, currency, today's open/high/low/volume, average volume and the 52-week range.
const num = (v) => (typeof v === "number" && isFinite(v) ? v : null);
async function details(sym) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?range=1y&interval=1d`;
  const res = await fetch(url, { headers: UA, signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`yahoo ${res.status}`);
  const r = (await res.json())?.chart?.result?.[0];
  const m = r?.meta;
  if (!m) throw new Error("no meta");
  const q = r.indicators?.quote?.[0] ?? {};
  const vals = (a) => (a ?? []).filter((v) => num(v) != null);
  const vols = vals(q.volume).slice(-63); // about 3 months of trading days
  const highs = vals(q.high), lows = vals(q.low);
  const info = {
    exchange: m.fullExchangeName ?? m.exchangeName ?? null,
    currency: m.currency ?? null,
    open: num(q.open?.at(-1)),
    high: num(m.regularMarketDayHigh) ?? num(q.high?.at(-1)),
    low: num(m.regularMarketDayLow) ?? num(q.low?.at(-1)),
    volume: num(m.regularMarketVolume) ?? num(q.volume?.at(-1)),
    avgVolume: vols.length ? Math.round(vols.reduce((a, b) => a + b, 0) / vols.length) : null,
    hi52: num(m.fiftyTwoWeekHigh) ?? (highs.length ? Math.max(...highs) : null),
    lo52: num(m.fiftyTwoWeekLow) ?? (lows.length ? Math.min(...lows) : null),
  };
  for (const k of Object.keys(info)) if (info[k] == null) delete info[k];
  return info;
}

// Longer history for the market pop-up: 5 days hourly, a year daily and 5 years weekly per symbol,
// plus day details and the Bank of England rates' daily year. Written to data/history.json by the
// build every 10 minutes.
export async function getHistory() {
  const syms = GROUPS.flatMap((g) => g.syms.map(([s]) => s));
  const out = {};
  // A few at a time, so 60-odd requests don't hit Yahoo all at once.
  for (let i = 0; i < syms.length; i += 6) {
    await Promise.all(syms.slice(i, i + 6).map((s) => details(s)
      .then((info) => { if (Object.keys(info).length) (out[s] ??= {}).info = info; })
      .catch((e) => console.error(`details ${s} failed:`, e.message))));
  }
  for (const [key, range, interval] of [["5d", "5d", "1h"], ["1y", "1y", "1d"], ["5y", "5y", "1wk"]]) {
    for (let i = 0; i < syms.length; i += 20) {
      const batch = syms.slice(i, i + 20);
      try {
        const json = await spark(batch, range, interval);
        for (const s of batch) {
          const { t, c } = series(json[s]);
          if (c.length > 1) (out[s] ??= {})[key] = { t, c };
        }
      } catch (e) {
        console.error(`history ${key} batch failed:`, e.message);
      }
    }
  }
  for (const r of await getBoE()) if (r.history?.c.length > 1) out[r.symbol] = { "1y": r.history };
  if (!Object.values(out).some((s) => s["1y"] || s["5d"])) throw new Error("no history");
  return { updated: new Date().toISOString(), series: out };
}
