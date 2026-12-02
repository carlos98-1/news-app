// Finds an image for stories whose feed had none: article og:image -> Wikimedia Commons
// stock photo -> source logo. Results are cached per story id in `cache`.
import { features } from "../public/taste.js";

const UA = "news-app/1.0 (personal RSS reader)";
const MAX_NEW = 80;
const CONCURRENCY = 6;

const httpUrl = (x, base) => {
  try {
    const u = new URL(x, base);
    return u.protocol === "http:" || u.protocol === "https:" ? u.href : null;
  } catch { return null; }
};
const unent = (s) => s.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#0?39;/g, "'");

async function fetchHead(url) {
  const res = await fetch(url, { headers: { "user-agent": UA, accept: "text/html" }, signal: AbortSignal.timeout(10_000), redirect: "follow" });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let html = "", n = 0;
  while (n < 300_000) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.length;
    html += dec.decode(value, { stream: true });
  }
  reader.cancel().catch(() => {});
  return { html, finalUrl: res.url || url };
}

function attr(tag, name) {
  const m = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i").exec(tag);
  return m ? unent(m[1] ?? m[2]) : null;
}
function metaImage(html, finalUrl) {
  const metas = html.match(/<meta\b[^>]*>/gi) ?? [];
  for (const key of ["og:image", "og:image:url", "og:image:secure_url", "twitter:image", "twitter:image:src"]) {
    for (const t of metas) {
      const k = (attr(t, "property") ?? attr(t, "name") ?? "").toLowerCase();
      if (k !== key) continue;
      const u = httpUrl(attr(t, "content") ?? "", finalUrl);
      if (u) return u;
    }
  }
  return null;
}
function iconOf(html, finalUrl) {
  let best = null, bestSize = -1;
  for (const t of html.match(/<link\b[^>]*>/gi) ?? []) {
    const rel = (attr(t, "rel") ?? "").toLowerCase();
    if (!rel.includes("icon")) continue;
    const href = httpUrl(attr(t, "href") ?? "", finalUrl);
    if (!href || /\.svg(\?|$)/i.test(href)) continue;
    const size = parseInt(attr(t, "sizes") ?? "0", 10) || (rel.includes("apple-touch") ? 180 : 16);
    if (size > bestSize) { best = href; bestSize = size; }
  }
  return best;
}

// Wikimedia Commons requests run one at a time with a gap between them.
let commonsChain = Promise.resolve();
function commons(q) {
  const run = async () => {
    try {
      const url = "https://commons.wikimedia.org/w/api.php?action=query&format=json&generator=search&gsrnamespace=6&gsrlimit=3" +
        `&gsrsearch=${encodeURIComponent(q + " filetype:bitmap")}&prop=imageinfo&iiprop=url|extmetadata&iiurlwidth=800`;
      const res = await fetch(url, { headers: { "user-agent": UA }, signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      const pages = Object.values(data?.query?.pages ?? {}).sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
      for (const p of pages) {
        const info = p.imageinfo?.[0];
        const image = httpUrl(info?.thumburl ?? "");
        if (!image) continue;
        const artist = unent(String(info.extmetadata?.Artist?.value ?? "").replace(/<[^>]*>/g, "")).replace(/\s+/g, " ").trim().slice(0, 60);
        return { image, kind: "stock", credit: "Wikimedia Commons" + (artist ? " / " + artist : "") };
      }
      return null;
    } finally {
      await new Promise((r) => setTimeout(r, 200));
    }
  };
  const p = commonsChain.then(run);
  commonsChain = p.catch(() => {});
  return p;
}

function stockQuery(item) {
  const f = features(item);
  // Names only (people, places, artists): keyword searches matched unrelated photos.
  return f.names?.length ? f.names.slice(0, 2).join(" ") : "";
}

async function resolve(item) {
  let icon = null;
  try {
    const { html, finalUrl } = await fetchHead(item.link);
    const image = metaImage(html, finalUrl);
    if (image) return { image, kind: "photo" };
    icon = iconOf(html, finalUrl);
  } catch {}
  try {
    const q = stockQuery(item);
    if (q) {
      const r = await commons(q);
      if (r) return r;
    }
  } catch {}
  let host = "";
  try { host = new URL(item.link).hostname; } catch {}
  return { image: icon ?? (host ? `https://www.google.com/s2/favicons?domain=${host}&sz=256` : ""), kind: "logo" };
}

export async function addImages(items, cache) {
  const todo = items.filter((i) => !i.image && !cache[i.id]).slice(0, MAX_NEW);
  const counts = { photo: 0, stock: 0, logo: 0 };
  let next = 0;
  const worker = async () => {
    while (next < todo.length) {
      const item = todo[next++];
      try {
        const r = await resolve(item);
        cache[item.id] = r;
        counts[r.kind]++;
      } catch {}
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  console.log(`images: ${todo.length} looked up (photo ${counts.photo}, stock ${counts.stock}, logo ${counts.logo})`);
}
