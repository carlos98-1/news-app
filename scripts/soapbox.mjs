// Startups & VC: Soapbox (soapbox.vc) has no RSS, so read its sitemap (newest deal first)
// and the Open Graph tags of each deal page. robots.txt allows both; /api/ is off limits.
// Pages already read are cached per URL in `cache` (state.json), so each run only fetches new deals.

const UA = "news-app/1.0 (personal RSS reader)";
const CONCURRENCY = 4;

const get = async (url, accept) => {
  const res = await fetch(url, { headers: { "user-agent": UA, accept }, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
};
const unent = (s) => s.replace(/&amp;/g, "&");
const meta = (html, prop) =>
  new RegExp(`<meta[^>]+(?:property|name)="${prop}"[^>]+content="([^"]*)"`, "i").exec(html)?.[1] ?? "";

async function readDeal(url) {
  const html = await get(url, "text/html");
  return {
    title: meta(html, "og:title"),
    summary: meta(html, "og:description") || meta(html, "description"),
    image: unent(meta(html, "og:image")),
    date: /"datePublished":"([^"]+)"/.exec(html)?.[1] ?? "",
  };
}

export async function soapboxItems(feed, cache) {
  const sitemap = await get(feed.url, "application/xml");
  const urls = [...sitemap.matchAll(/<loc>(https:\/\/www\.soapbox\.vc\/feed\/[^<]+)<\/loc>/g)]
    .map((m) => m[1]).slice(0, feed.max ?? 20);
  if (!urls.length) throw new Error("no deals in sitemap");

  const todo = urls.filter((u) => !cache[u]);
  for (let i = 0; i < todo.length; i += CONCURRENCY) {
    await Promise.all(todo.slice(i, i + CONCURRENCY).map(async (u) => {
      try { cache[u] = await readDeal(u); } catch (e) { console.log(`soapbox: ${u}: ${e.message}`); }
    }));
  }
  const keep = new Set(urls);
  for (const u of Object.keys(cache)) if (!keep.has(u)) delete cache[u];

  return urls.filter((u) => cache[u]?.title).map((u) => ({ ...cache[u], link: u }));
}
