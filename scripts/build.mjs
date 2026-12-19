// Fetches every feed in sources.json, filters/scores/dedupes the items and writes
// public/data/news.json (+ releases.json). Run state (first-seen times, sent alerts,
// "why this matters" cache) lives in data/state.json between runs.
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import { XMLParser } from "fast-xml-parser";
import { addWhy } from "./why.mjs";
import { addImages } from "./images.mjs";
import { notifyBig } from "./notify.mjs";
import { updateReleases } from "./releases.mjs";
import { getMarkets, getHistory } from "./markets.mjs";
import { soapboxItems } from "./soapbox.mjs";

const ROOT = new URL("../", import.meta.url);
const at = (rel) => new URL(rel, ROOT);
const UA = "news-app/1.0 (personal RSS reader)";
const DAY = 864e5;

export async function readJSON(rel, fallback) {
  try {
    return JSON.parse(await readFile(at(rel), "utf8"));
  } catch (e) {
    if (e.code === "ENOENT") return fallback;
    throw e;
  }
}

export async function writeJSON(rel, value) {
  await mkdir(new URL(".", at(rel)), { recursive: true });
  await writeFile(at(rel), JSON.stringify(value) + "\n");
}

// ---------- feed parsing ----------

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  textNodeName: "#text",
  htmlEntities: true,
});
const list = (x) => (x == null ? [] : Array.isArray(x) ? x : [x]);
const text = (v) => (v == null ? "" : typeof v === "object" ? String(v["#text"] ?? "") : String(v));

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", hellip: "…", mdash: "—", ndash: "–", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", pound: "£" };
function decode(s) {
  return s.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, e) => {
    if (e[0] === "#") {
      const n = e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}
// Strip markup and collapse whitespace. Decoded twice because feeds often double-escape.
const clean = (s) => decode(decode(String(s)).replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();

function imageOf(i) {
  const cands = [...list(i["media:content"]), ...list(i["media:thumbnail"]), ...list(i.enclosure)];
  for (const c of cands) {
    const url = c?.["@_url"];
    const type = c?.["@_type"] ?? c?.["@_medium"] ?? "image";
    if (url && /image/.test(type)) return url;
  }
  return null;
}

// First <img src> in raw (un-cleaned) markup; entity-decoded in case the feed escaped it.
function imgInHtml(...parts) {
  for (const p of parts) {
    const raw = text(p);
    if (!raw) continue;
    for (const h of [raw, decode(raw)]) {
      const m = /<img\b[^>]*?\bsrc\s*=\s*["']([^"']+)["']/i.exec(h);
      if (m) return decode(m[1]);
    }
  }
  return null;
}

function rssItem(i) {
  return {
    title: text(i.title),
    link: text(i.link) || (/^https?:/.test(text(i.guid)) ? text(i.guid) : ""),
    date: text(i.pubDate || i["dc:date"] || i.published),
    summary: text(i.description || i["content:encoded"]),
    image: imageOf(i) ?? imgInHtml(i["content:encoded"], i.description, i.content, i.summary),
  };
}

function atomItem(e) {
  const links = list(e.link);
  const link = links.find((l) => !l["@_rel"] || l["@_rel"] === "alternate") ?? links[0];
  return {
    title: text(e.title),
    link: link?.["@_href"] ?? "",
    date: text(e.published || e.updated),
    summary: text(e.summary || e.content),
    image: imageOf(e) ?? imgInHtml(e.content, e.summary, e["content:encoded"]),
  };
}

export function parseFeed(xml) {
  const doc = parser.parse(xml);
  if (doc.rss) return list(doc.rss.channel?.item).map(rssItem);
  if (doc.feed) return list(doc.feed.entry).map(atomItem);
  if (doc["rdf:RDF"]) return list(doc["rdf:RDF"].item).map(rssItem);
  throw new Error("not an RSS/Atom feed");
}

async function fetchFeed(feed, st) {
  if (feed.type === "soapbox") return soapboxItems(feed, (st.soapbox ??= {}));
  const res = await fetch(feed.url, {
    headers: { "user-agent": UA, accept: "application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.5" },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return parseFeed(await res.text());
}

// ---------- normalising, filtering, scoring ----------

function safeUrl(s) {
  try {
    const u = new URL(String(s).trim());
    return u.protocol === "https:" || u.protocol === "http:" ? u.href : null;
  } catch {
    return null;
  }
}

const rx = (patterns) => patterns.map((p) => new RegExp(p, "i"));
const dedupeKey = (title) => title.toLowerCase().replace(/[^a-z0-9]+/g, "").slice(0, 60);

export async function build({ now = Date.now() } = {}) {
  const sources = await readJSON("sources.json");
  const state = await readJSON("data/state.json", null);
  const firstRun = state === null;
  const st = { seen: {}, sent: {}, why: {}, mbids: {}, releases: {}, images: {}, ...state };

  const boosts = sources.boost.map((b) => ({ re: new RegExp(b.match, "i"), weight: b.weight }));
  const big = rx(sources.big);
  const maxAge = (sources.maxAgeDays ?? 7) * DAY;

  // Reddit blocks GitHub's servers, so its feeds only run on your Mac (CI is set on GitHub Actions).
  const isReddit = (feed) => /(^|\.)reddit\.com$/.test(new URL(feed.url).hostname);
  const jobs = sources.categories.flatMap((cat) => cat.feeds.map((feed) => ({ cat, feed })))
    .filter((j) => !(process.env.CI && isReddit(j.feed)));
  // Reddit turns away bursts of requests (HTTP 429), so its feeds go one at a time, 2s apart.
  let redditQueue = Promise.resolve();
  const queued = (feed) => {
    const run = redditQueue.then(() => fetchFeed(feed, st));
    redditQueue = run.catch(() => {}).then(() => new Promise((r) => setTimeout(r, 2000)));
    return run;
  };
  const results = await Promise.allSettled(jobs.map((j) => (isReddit(j.feed) ? queued(j.feed) : fetchFeed(j.feed, st))));

  const failed = [];
  const items = [];
  const seenKeys = new Set();

  results.forEach((r, n) => {
    const { cat, feed } = jobs[n];
    if (r.status === "rejected") {
      failed.push(`${feed.name}: ${r.reason?.message ?? r.reason}`);
      return;
    }
    const exclude = rx(cat.exclude ?? []);
    let kept = 0;
    for (const raw of r.value) {
      if (kept >= (feed.max ?? 25)) break;
      const link = safeUrl(raw.link);
      const title = clean(raw.title) && (feed.titlePrefix ?? "") + clean(raw.title);
      if (!link || !title) continue;

      const summary = clean(raw.summary)
        .replace(/\s*The post .{0,300}? appeared first on .{0,80}$/i, "") // WordPress footer
        .replace(/^.*\bComments URL:.*$/s, "") // hnrss: links and points only, no summary
        .replace(/\s*submitted by \/u\/.*$/s, "") // Reddit: drop the "submitted by /u/… [link] [comments]" footer
        .slice(0, 300);
      const hay = `${title} ${summary}`;
      if (exclude.some((re) => re.test(hay))) continue;

      const key = dedupeKey(title);
      if (seenKeys.has(link) || seenKeys.has(key)) continue;
      seenKeys.add(link).add(key);

      const id = createHash("sha1").update(link).digest("hex").slice(0, 16);
      const firstSeen = (st.seen[id] ??= now);
      const parsed = Date.parse(raw.date);
      const date = Number.isFinite(parsed) ? Math.min(parsed, now) : firstSeen;
      if (now - date > (cat.maxAgeDays ? cat.maxAgeDays * DAY : maxAge)) continue;

      const ageH = (now - date) / 36e5;
      const score = Math.round(100 * Math.exp(-ageH / 24) + boosts.reduce((s, b) => s + (b.re.test(hay) ? b.weight : 0), 0));

      items.push({
        id, cat: cat.id, source: feed.name, title, link, summary,
        image: safeUrl(raw.image ?? ""), date, firstSeen, score,
        big: ageH < 6 && big.some((re) => re.test(hay)),
      });
      kept++;
    }
  });

  items.sort((a, b) => b.score - a.score);

  st.images ??= {};
  const hadImage = new Set(items.filter((i) => i.image).map((i) => i.id));
  await addImages(items, st.images);
  for (const i of items) {
    if (hadImage.has(i.id)) { i.imageKind = "photo"; continue; }
    const c = st.images[i.id];
    if (!c) continue;
    i.image = safeUrl(c.image ?? "");
    i.imageKind = c.kind;
    if (c.credit) i.imageCredit = c.credit;
  }

  const whyCats = new Set(sources.categories.filter((c) => c.why).map((c) => c.id));
  await addWhy(items.filter((i) => whyCats.has(i.cat)), st.why);
  for (const i of items) if (st.why[i.id]) i.why = st.why[i.id];

  const catNames = Object.fromEntries(sources.categories.map((c) => [c.id, c.name]));
  await notifyBig(items, st.sent, { firstRun, catNames, now });

  const artists = (await readJSON("artists.json")).artists;
  await writeJSON("public/data/releases.json", await updateReleases(artists, st.mbids, st.releases, now));

  // Forget anything older than two weeks so state stays small.
  const live = new Set(items.map((i) => i.id));
  for (const map of [st.seen, st.sent]) for (const [id, t] of Object.entries(map)) if (now - t > 14 * DAY) delete map[id];
  for (const id of Object.keys(st.images)) if (!(id in st.seen)) delete st.images[id];
  for (const id of Object.keys(st.why)) if (!(id in st.seen) && !live.has(id)) delete st.why[id];

  await writeJSON("public/data/news.json", {
    updated: now,
    categories: sources.categories.map((c) => ({ id: c.id, name: c.name })),
    items,
    failed,
  });
  await writeJSON("data/state.json", st);

  // Snapshot for hosts without the live /api/markets service (GitHub Pages).
  try {
    await writeJSON("public/data/markets.json", await getMarkets());
    await writeJSON("public/data/history.json", await getHistory());
  } catch (e) {
    console.log(`Markets snapshot failed: ${e.message}`);
  }

  console.log(`${items.length} items from ${jobs.length - failed.length}/${jobs.length} feeds`);
  if (failed.length) console.log("Failed feeds:\n  " + failed.join("\n  "));
  return { items, failed };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  build().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
