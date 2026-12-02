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

async function spark(symbols) {
  const url = `https://query1.finance.yahoo.com/v8/finance/spark?symbols=${symbols.map(encodeURIComponent).join(",")}&range=1d&interval=5m`;
  const res = await fetch(url, { headers: UA, signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`yahoo ${res.status}`);
  return res.json();
}

function toRow(sym, name, d, fmt) {
  const spk = d?.spark ?? d; // tolerate either shape
  const close = (spk?.close ?? []).filter((v) => typeof v === "number" && isFinite(v));
  if (!close.length) return null;
  const price = close[close.length - 1];
  const prev = typeof spk.chartPreviousClose === "number" ? spk.chartPreviousClose : (typeof spk.previousClose === "number" ? spk.previousClose : null);
  const changePct = prev ? ((price - prev) / prev) * 100 : null;
  const step = Math.max(1, Math.ceil(close.length / 60));
  const points = close.filter((_, i) => i % step === 0 || i === close.length - 1);
  return { symbol: sym, name, price, prevClose: prev, changePct, fmt, points };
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
  const url = "https://www.bankofengland.co.uk/boeapps/database/_iadb-fromshowcolumns.asp?csv.x=yes&Datefrom=01/Jan/2026&Dateto=now&SeriesCodes=IUDBEDR,IUDMNZC&CSVF=TN&UsingCodes=Y&VPD=Y&VFD=N";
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
    const vals = lines.slice(1).map((l) => parseFloat(l.split(",")[col])).filter((v) => isFinite(v));
    if (!vals.length) continue;
    const price = vals[vals.length - 1];
    const prev = vals.length > 1 ? vals[vals.length - 2] : null;
    out.push({ symbol: code, name, price, prevClose: prev, changePct: null, change: prev == null ? null : price - prev, fmt: "rate", points: vals.slice(-60) });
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
    if (g.id === "fx") rs.push(...rates);
    return { id: g.id, name: g.name, kind: g.kind, rows: rs };
  }).filter((g) => g.rows.length);
  const data = { updated: new Date().toISOString(), stale: false, groups };
  cache = { at: Date.now(), data };
  return data;
}
