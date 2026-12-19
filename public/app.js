// Feed: renders data/news.json + data/releases.json, keeps bookmarks (synced via the
// Cloudflare Worker when configured). All feed text goes in via textContent, never innerHTML.

import { Taste } from "./taste.js";
import { renderMarkets, stopMarkets, mountTicker, unmountTicker, redrawTicker, initMarketDetail } from "./markets.js";
import { openDialog, closeDialog, wireDialog } from "./dialog.js";

const $ = (sel) => document.querySelector(sel);
const taste = new Taste();
const listEl = $("#list");
const tabsEl = $("#tabs");

const RELEASE_NEWS = /\b(album|mixtape|tape|EP|single|tracklist|release date|out (now|friday)|drops?|announces?|first[- ]week|sales|chart)\b/i;

let news = { categories: [], items: [], updated: 0 };
let releases = { upcoming: [], recent: [] };
let tab = "foryou";

// "New since last visit": remember when the previous visit happened.
const lastVisit = Number(localStorage.getItem("lastVisit") || 0);
addEventListener("pagehide", () => localStorage.setItem("lastVisit", String(Date.now())));
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") localStorage.setItem("lastVisit", String(Date.now()));
});

// ---------- helpers ----------

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === "class") node.className = v;
    else if (k === "style") node.style.cssText = v;
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat()) if (c != null && c !== false) node.append(c);
  return node;
}

function svg(path) {
  const s = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  s.setAttribute("viewBox", "0 0 24 24");
  s.setAttribute("aria-hidden", "true");
  const p = document.createElementNS("http://www.w3.org/2000/svg", "path");
  p.setAttribute("d", path);
  s.append(p);
  return s;
}

function ago(t) {
  const m = Math.round((Date.now() - t) / 60000);
  if (m < 1) return "now";
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h`;
  return `${Math.round(h / 24)}d`;
}

const isHttp = (u) => /^https?:\/\//i.test(u ?? "");
const catName = (id) => news.categories.find((c) => c.id === id)?.name ?? id;

// ---------- bookmarks (local first, optional sync) ----------
// Stored as {id: {item, t}} or a tombstone {t, del: true}; merge keeps the newest per id.

const BM_KEY = "bookmarks";
const CFG_KEY = "syncConfig";
let bookmarks = JSON.parse(localStorage.getItem(BM_KEY) || "{}");
const syncCfg = () => JSON.parse(localStorage.getItem(CFG_KEY) || "{}");
const isSaved = (id) => bookmarks[id] && !bookmarks[id].del;

function storeBookmarks() {
  const cutoff = Date.now() - 30 * 864e5;
  for (const [id, b] of Object.entries(bookmarks)) if (b.del && b.t < cutoff) delete bookmarks[id];
  localStorage.setItem(BM_KEY, JSON.stringify(bookmarks));
}

function toggleSave(item) {
  bookmarks[item.id] = isSaved(item.id) ? { t: Date.now(), del: true } : { t: Date.now(), item };
  storeBookmarks();
  scheduleSync();
  return isSaved(item.id);
}

function merge(a, b) {
  const out = { ...a };
  for (const [id, v] of Object.entries(b)) if (!out[id] || (v?.t ?? 0) > out[id].t) out[id] = v;
  return out;
}

let syncTimer;
function scheduleSync() {
  clearTimeout(syncTimer);
  syncTimer = setTimeout(sync, 800);
}

async function sync() {
  const { url, token } = syncCfg();
  if (!url || !token) return "Sync is off";
  const endpoint = new URL("/bookmarks", url).href;
  const headers = { Authorization: `Bearer ${token}` };
  try {
    const got = await fetch(endpoint, { headers, cache: "no-store" });
    if (got.status === 401) return "Token rejected";
    if (!got.ok) return `Sync failed (HTTP ${got.status})`;
    const remote = await got.json();
    bookmarks = merge(bookmarks, remote && typeof remote === "object" ? remote : {});
    storeBookmarks();
    const put = await fetch(endpoint, {
      method: "PUT",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify(bookmarks),
    });
    if (!put.ok) return `Sync failed (HTTP ${put.status})`;
    if (tab === "saved") render();
    return `Synced ${new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
  } catch {
    return "Offline — will sync later";
  }
}

// ---------- in-app browser (Feed.app) and read state ----------
// Inside Feed.app the page gets window.webkit.messageHandlers.feed: stories then open in the
// app's right-hand panel. In a normal browser this is undefined and links open a new tab.

const native = window.webkit?.messageHandlers?.feed;

// iPhone home-screen app: new-tab links would jump out to Safari. Opening them in place
// instead shows the page in iOS's in-app browser, whose Done button returns here.
// FT is subscription-only: its headlines open a Google News search for free coverage instead.
const newsSearchUrl = (q) => `https://news.google.com/search?${new URLSearchParams({ q, hl: "en-GB", gl: "GB", ceid: "GB:en" })}`;
const paywalled = (item) => item.source === "FT" || /(^|\.)ft\.com$/.test(hostOf(item.link));
function hostOf(url) { try { return new URL(url).hostname; } catch { return ""; } }
const readLink = (item) => (paywalled(item) ? newsSearchUrl(`${item.title} -site:ft.com`) : item.link);
const freeTag = (item) => paywalled(item) && el("span", { class: "free", title: "FT is paywalled: this opens the same story from free outlets" }, "· free coverage");

const homeScreenApp = navigator.standalone === true || matchMedia("(display-mode: standalone)").matches;
function openExternal(url) {
  if (homeScreenApp) location.assign(url);
  else window.open(url, "_blank", "noopener");
}
if (homeScreenApp) {
  document.addEventListener("click", (e) => {
    const a = e.target.closest?.('a[target="_blank"]');
    if (!a || e.defaultPrevented || !/^https?:/.test(a.href)) return;
    e.preventDefault();
    location.assign(a.href);
  });
}
const READ_KEY = "read";
const read = JSON.parse(localStorage.getItem(READ_KEY) || "{}");
for (const [id, t] of Object.entries(read)) if (Date.now() - t > 14 * 864e5) delete read[id];
let activeId = null;

function syncCardState(id) {
  for (const c of document.querySelectorAll(`[data-id="${CSS.escape(id)}"]`)) {
    c.classList.toggle("read", id in read);
    c.classList.toggle("active", id === activeId);
    const btn = c.querySelector(".save");
    if (btn) {
      btn.setAttribute("aria-pressed", String(isSaved(id)));
      btn.setAttribute("aria-label", isSaved(id) ? "Remove bookmark" : "Save for later");
    }
    const like = c.querySelector(".like");
    if (like) {
      like.setAttribute("aria-pressed", String(taste.isLiked(id)));
      like.setAttribute("aria-label", taste.isLiked(id) ? "Unlike" : "Like");
    }
  }
}

// Reading time is the main learning signal: from opening a story until the panel closes,
// another story opens, or (in a normal browser) you come back to this tab.
let reading = null;
function finishReading() {
  if (!reading) return;
  const ms = Math.min(Date.now() - reading.t, 15 * 60 * 1000);
  taste.readDwell(reading.item, ms);
  reading = null;
}
document.addEventListener("visibilitychange", () => {
  if (!native && document.visibilityState === "visible") finishReading();
});
addEventListener("pagehide", finishReading);

function openStory(e, { id = null, url, title }) {
  finishReading();
  const item = id ? findItem(id) : null;
  if (item) reading = { item, t: Date.now() };
  if (id) {
    read[id] = Date.now();
    localStorage.setItem(READ_KEY, JSON.stringify(read));
  }
  if (!native) {
    if (id) syncCardState(id);
    return; // normal browser: let the link open in a new tab
  }
  e.preventDefault();
  const prev = activeId;
  activeId = id;
  if (prev) syncCardState(prev);
  if (id) syncCardState(id);
  native.postMessage({ type: "open", id, url, title, saved: id ? isSaved(id) : null });
}

const findItem = (id) => news.items.find((i) => i.id === id) ?? bookmarks[id]?.item;

// Called by Feed.app.
window.feed = {
  toggleSave(id) {
    const item = findItem(id);
    if (!item) return false;
    const saved = toggleSave(item);
    syncCardState(id);
    if (tab === "saved") render();
    return saved;
  },
  closed() {
    finishReading();
    const prev = activeId;
    activeId = null;
    if (prev) syncCardState(prev);
  },
};

// ---------- rendering ----------

function pop(btn) {
  btn.classList.remove("just-saved");
  void btn.offsetWidth; // restart the animation if tapped again
  btn.classList.add("just-saved");
  btn.addEventListener("animationend", () => btn.classList.remove("just-saved"), { once: true });
}

function toggleLike(item, btn) {
  const on = taste.toggleLike(item);
  syncCardState(item.id);
  if (on) pop(btn);
}

const HEART = "M12 20s-7-4.4-9.2-9A5 5 0 0 1 12 6a5 5 0 0 1 9.2 5C19 15.6 12 20 12 20z";

// Heart + bookmark icons, top right of every card (list and For You).
function saveButton(item) {
  const saved = isSaved(item.id);
  const saveBtn = el("button", {
    class: "save",
    "aria-pressed": String(saved),
    "aria-label": saved ? "Remove bookmark" : "Save for later",
    onclick: (e) => {
      e.preventDefault();
      const now = toggleSave(item);
      syncCardState(item.id);
      if (now) pop(saveBtn);
      native?.postMessage({ type: "saved", id: item.id, saved: now });
      if (tab === "saved" && !now) render();
    },
  }, svg("M6 3h12v18l-6-4.5L6 21z"));
  return saveBtn;
}

function likeButton(item) {
  const likeBtn = el("button", {
    class: "like",
    "aria-pressed": String(taste.isLiked(item.id)),
    "aria-label": taste.isLiked(item.id) ? "Unlike" : "Like",
    title: "Like: show me more like this",
    onclick: (e) => { e.preventDefault(); toggleLike(item, likeBtn); },
  }, svg(HEART));
  return likeBtn;
}

function card(item) {
  const isNew = Boolean(lastVisit) && item.firstSeen > lastVisit;
  const img = isHttp(item.image) ? item.image : null;

  const cls = ["card", img && "has-img", item.id in read && "read", item.id === activeId && "active"].filter(Boolean).join(" ");
  return el("article", { class: cls, "data-id": item.id, style: `--cat: var(--c-${item.cat})` },
    el("div", { class: "meta" },
      isNew && el("span", { class: "new-dot", title: "New since your last visit" }),
      el("span", { class: "pill" }, catName(item.cat)),
      el("span", {}, `· ${item.source} · ${ago(item.date)}`),
      item.big && el("span", { class: "big" }, "· Big story"),
      freeTag(item),
    ),
    el("h2", {}, el("a", {
      href: readLink(item), target: "_blank", rel: "noopener noreferrer",
      onclick: (e) => openStory(e, { id: item.id, url: readLink(item), title: item.title }),
    }, item.title)),
    item.summary && el("p", { class: "summary" }, item.summary),
    img && el("img", { class: item.imageKind === "logo" ? "thumb logo" : "thumb", src: img, alt: "", loading: "lazy", referrerpolicy: "no-referrer", onerror: (e) => e.target.remove() }),
    item.why && el("p", { class: "why" }, el("b", {}, "Why it matters to you: "), item.why),
    saveButton(item),
    likeButton(item),
  );
}

function releaseRow(r) {
  const d = new Date(r.date + (r.date.length === 7 ? "-01" : "") + "T12:00:00");
  const day = r.date.length === 7 ? "—" : d.getDate();
  const mon = d.toLocaleDateString([], { month: "short" });
  const url = isHttp(r.url) ? r.url : null;
  return el("a", {
    class: "release", href: url ?? "#", target: "_blank", rel: "noopener noreferrer",
    onclick: (e) => (url ? openStory(e, { url, title: `${r.artist} – ${r.title}` }) : e.preventDefault()),
  },
    el("div", { class: "date" }, String(day), el("small", {}, mon)),
    el("div", {}, el("div", { class: "t" }, r.title), el("div", { class: "a" }, `${r.artist} · ${r.type}`)),
  );
}

function itemsFor(id) {
  if (id === "saved") {
    return Object.values(bookmarks)
      .filter((b) => !b.del && typeof b.item?.title === "string" && isHttp(b.item.link))
      .sort((a, b) => b.t - a.t)
      .map((b) => b.item);
  }
  return news.items.filter((i) => i.cat === id);
}

function renderReleases() {
  const nodes = [];
  if (releases.upcoming.length) {
    nodes.push(el("h3", { class: "section-title" }, "Coming up"), releases.upcoming.slice(0, 40).map(releaseRow));
  }
  const relNews = news.items.filter((i) => i.cat === "music" && RELEASE_NEWS.test(i.title)).slice(0, 25);
  if (relNews.length) nodes.push(el("h3", { class: "section-title" }, "Release & chart news"), relNews.map(card));
  if (releases.recent.length) {
    nodes.push(el("h3", { class: "section-title" }, "Just dropped (your artists)"), releases.recent.slice(0, 30).map(releaseRow));
  }
  return nodes.length ? nodes : [el("p", { class: "empty" }, "No releases yet. Check back after the next update.")];
}

// One line icon per section (24px grid, stroked like the header buttons).
const TAB_ICONS = {
  foryou: "M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8zM19 16l.8 2.2L22 19l-2.2.8L19 22l-.8-2.2L16 19l2.2-.8z",
  startups: "M3 17l6-6 4 4 8-8M15 7h6v6",
  ai: "M7 7h10v10H7zM10 3v4M14 3v4M10 17v4M14 17v4M3 10h4M3 14h4M17 10h4M17 14h4",
  methods: "M8 8l-5 4 5 4M16 8l5 4-5 4M13.5 5l-3 14",
  music: "M9 18V5l11-2v13M9 18a3 3 0 1 1-6 0 3 3 0 0 1 6 0zM20 16a3 3 0 1 1-6 0 3 3 0 0 1 6 0z",
  releases: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 10a2 2 0 1 0 0 4 2 2 0 0 0 0-4z",
  politics: "M3 21h18M5 21V11M9.5 21V11M14.5 21V11M19 21V11M2 11l10-7 10 7z",
  economy: "M4 20V12M10 20V6M16 20v-9M22 20H2",
  uk: "M12 21s-7-6.2-7-11a7 7 0 0 1 14 0c0 4.8-7 11-7 11zM12 7.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5z",
  world: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM3 12h18M12 3c2.5 2.5 3.8 5.5 3.8 9s-1.3 6.5-3.8 9M12 3C9.5 5.5 8.2 8.5 8.2 12s1.3 6.5 3.8 9",
  science: "M9 3h6M10 3v6l-5 9a2 2 0 0 0 1.7 3h10.6a2 2 0 0 0 1.7-3l-5-9V3M7.5 14h9",
  sport: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 7.5l4 2.9-1.5 4.7h-5L8 10.4zM12 3v4.5M16 10.4l4.6-1.6M14.5 15.1l2.8 3.9M9.5 15.1l-2.8 3.9M8 10.4L3.4 8.8",
  markets: "M3 12h4l3-8 4 16 3-8h4",
  saved: "M6 3h12v18l-6-4.5L6 21z",
};

let tabsKey = "";
function renderTabs() {
  const tabs = [
    { id: "foryou", name: "For You" },
    ...news.categories,
    { id: "releases", name: "Releases" },
    { id: "saved", name: "Saved" },
  ];
  // Releases sits right after Music.
  const music = tabs.findIndex((t) => t.id === "music");
  if (music >= 0) tabs.splice(music + 1, 0, tabs.splice(tabs.findIndex((t) => t.id === "releases"), 1)[0]);
  const eco = tabs.findIndex((t) => t.id === "economy");
  tabs.splice(eco >= 0 ? eco + 1 : tabs.length, 0, { id: "markets", name: "Markets" });
  if (!tabs.some((t) => t.id === tab)) tab = "foryou";

  const fresh = (id) => Boolean(lastVisit) && !["foryou", "saved", "releases", "markets"].includes(id)
    ? news.items.filter((i) => i.cat === id && i.firstSeen > lastVisit).length : 0;
  const key = tabs.map((t) => `${t.id}:${t.name}:${fresh(t.id)}`).join("|");
  if (key !== tabsKey) {
    tabsKey = key;
    tabsEl.replaceChildren(el("div", { class: "tabs-track" },
      el("span", { class: "tabs-pill snap", "aria-hidden": "true" }),
      tabs.map((t) => el("button", {
        class: "tab", role: "tab", id: `tab-${t.id}`,
        style: `--cat: var(--c-${t.id === "markets" ? "economy" : t.id === "saved" ? "music" : t.id === "foryou" ? "methods" : t.id})`,
        "aria-controls": "list",
        onclick: () => {
          if (tab === t.id) return scrollTo({ top: 0, behavior: "smooth" });
          tab = t.id;
          history.replaceState(null, "", `#${t.id}`);
          selectTab();
          render({ animate: true });
          scrollTo({ top: 0 });
        },
      }, TAB_ICONS[t.id] ? svg(TAB_ICONS[t.id]) : null, t.name, fresh(t.id) ? el("span", { class: "count" }, String(fresh(t.id))) : null)),
    ));
  }
  selectTab({ snap: true }); // only a click on a tab animates the pill
}

// Moves the pill under the active tab (transitions-dev "tabs sliding"). The first placement
// and resizes snap without animating, so the pill never slides in from the left edge.
function selectTab({ snap = false } = {}) {
  for (const b of tabsEl.querySelectorAll(".tab")) b.setAttribute("aria-selected", String(b.id === `tab-${tab}`));
  const pill = tabsEl.querySelector(".tabs-pill");
  const active = document.getElementById(`tab-${tab}`);
  if (!pill || !active) return;
  if (snap) pill.classList.add("snap");
  pill.style.width = `${active.offsetWidth}px`;
  pill.style.transform = `translateX(${active.offsetLeft}px)`;
  if (snap) { void pill.offsetWidth; pill.classList.remove("snap"); }
  active.scrollIntoView({ inline: "nearest", block: "nearest", behavior: snap ? "auto" : "smooth" });
}
addEventListener("resize", () => selectTab({ snap: true }));

// ---------- endless personalised feeds (For You swipe feed) ----------

let feed = null; // { gen, sentinelObserver }
const more = (n) => {
  const out = [];
  for (let k = 0; k < n; k++) {
    const next = feed.gen.next();
    if (next.done) break;
    out.push(next.value);
  }
  return out;
};

function startFeed() {
  feed?.observer?.disconnect();
  feed?.dwell?.disconnect();
  feed = { gen: taste.sequence(news.items) };
}

function followChip(item, opt) {
  const label = () => (taste.isFollowing(opt.type, opt.value) ? `✓ ${opt.value}` : `+ ${opt.value}`);
  const chip = el("button", {
    class: "chip", "aria-pressed": String(taste.isFollowing(opt.type, opt.value)),
    title: opt.type === "source" ? "Follow this source" : "Follow this topic",
    onclick: (e) => {
      e.stopPropagation();
      const on = taste.toggleFollow(opt.type, opt.value);
      chip.setAttribute("aria-pressed", String(on));
      chip.textContent = label();
    },
  }, label());
  return chip;
}

function swipeCard({ item, explore }) {
  const img = isHttp(item.image) ? item.image : null;
  const open = (e) => openStory(e, { id: item.id, url: readLink(item), title: item.title });
  const node = el("article", { class: "scard", "data-id": item.id, style: `--cat: var(--c-${item.cat})`, tabindex: "-1" },
    el("div", { class: item.imageKind === "logo" ? "shero logo" : "shero" },
      img ? el("img", { class: item.imageKind === "logo" ? "logo" : "", src: img, alt: "", referrerpolicy: "no-referrer", onerror: (e) => { e.target.parentNode?.querySelector(".credit")?.remove(); e.target.replaceWith(el("span", {}, catName(item.cat))); } }) : el("span", {}, catName(item.cat)),
      img && item.imageKind === "stock" && item.imageCredit && el("span", { class: "credit" }, item.imageCredit),
    ),
    el("div", { class: "sbody" },
      el("div", { class: "meta" },
        el("span", { class: "pill" }, catName(item.cat)),
        el("span", {}, `· ${item.source} · ${ago(item.date)}`),
        explore && el("span", { class: "explore", title: "Outside your usual interests" }, "· ✦ something new"),
        freeTag(item),
        el("span", { class: "icons" }, likeButton(item), saveButton(item)),
      ),
      el("h2", {}, el("a", { href: readLink(item), target: "_blank", rel: "noopener noreferrer", onclick: open }, item.title)),
      item.summary && el("p", { class: "summary" }, item.summary),
      item.why && el("p", { class: "why" }, el("b", {}, "Why it matters to you: "), item.why),
      el("div", { class: "actions" }, taste.followOptions(item).map((o) => followChip(item, o))),
      el("div", { class: "hint" }, "Tap to read · ↓ next"),
    ),
  );
  node.addEventListener("click", (e) => {
    if (e.target.closest("button, a")) return;
    node.querySelector("h2 a").click();
  });
  return node;
}

function renderSwipe() {
  startFeed();
  const box = el("div", { class: "swipe", tabindex: "0", "aria-label": "Stories, one at a time" });
  const shownAt = new Map(); // card -> time it came on screen
  const items = new Map(); // card -> item
  const append = (n) => {
    for (const entry of more(n)) {
      const c = swipeCard(entry);
      items.set(c, entry.item);
      box.append(c);
      feed.dwell.observe(c);
    }
    feed.observer.disconnect();
    const trigger = box.children[Math.max(0, box.children.length - 3)];
    if (trigger) feed.observer.observe(trigger);
  };
  feed.dwell = new IntersectionObserver((es) => {
    for (const e of es) {
      if (e.isIntersecting) shownAt.set(e.target, Date.now());
      else if (shownAt.has(e.target)) {
        taste.cardDwell(items.get(e.target), Date.now() - shownAt.get(e.target));
        shownAt.delete(e.target);
      }
    }
  }, { threshold: 0.6 });
  feed.observer = new IntersectionObserver((es) => es.some((e) => e.isIntersecting) && append(8));
  listEl.replaceChildren(box);
  append(10);
  placeTicker();
  box.focus({ preventScroll: true });
}

// Markets ticker on every tab but Markets: a self-scrolling left column when there's room,
// otherwise a strip along the bottom. The body is padded (style.css) so nothing hides under it.
const TICKER_W = 340;
function showTicker(on) {
  let aside = document.querySelector("aside.ticker");
  if (on && !aside) {
    aside = el("aside", { class: "ticker", "aria-label": "Markets" });
    document.body.append(aside);
    mountTicker(aside);
  } else if (!on && aside) {
    unmountTicker();
    aside.remove();
  }
  placeTicker();
}

function placeTicker() {
  const aside = document.querySelector("aside.ticker");
  const strip = innerWidth < 900;
  document.body.classList.toggle("with-ticker", Boolean(aside) && !strip);
  document.body.classList.toggle("with-strip", Boolean(aside) && strip);
  if (aside && aside.classList.contains("strip") !== strip) {
    aside.classList.toggle("strip", strip);
    redrawTicker();
  }
  // For You's swipe area is fixed below the tabs, beside the column / above the strip.
  const box = listEl.querySelector(".swipe");
  if (box) {
    box.style.top = `${tabsEl.getBoundingClientRect().bottom}px`;
    box.style.left = aside && !strip ? `${TICKER_W}px` : "0";
    box.style.bottom = aside && strip ? "calc(var(--strip-h) + env(safe-area-inset-bottom))" : "0";
  }
}
addEventListener("resize", placeTicker);
new ResizeObserver(placeTicker).observe(document.body);

function currentSwipeCard() {
  const box = listEl.querySelector(".swipe");
  if (!box) return null;
  const mid = box.getBoundingClientRect().top + box.clientHeight / 2;
  return [...box.children].find((c) => { const r = c.getBoundingClientRect(); return r.top <= mid && r.bottom >= mid; });
}

addEventListener("keydown", (e) => {
  if (tab !== "foryou" || e.metaKey || e.ctrlKey || e.altKey || e.target.closest?.("input, textarea, dialog")) return;
  const box = listEl.querySelector(".swipe");
  const cur = currentSwipeCard();
  if (!box || !cur) return;
  const step = (dir) => (dir > 0 ? cur.nextElementSibling : cur.previousElementSibling)?.scrollIntoView({ behavior: "smooth" });
  if (["ArrowDown", "j", "J", " "].includes(e.key)) { e.preventDefault(); step(1); }
  else if (["ArrowUp", "k", "K"].includes(e.key)) { e.preventDefault(); step(-1); }
  else if (e.key === "Enter") { e.preventDefault(); cur.querySelector("h2 a").click(); }
  else if (e.key === "s" || e.key === "S") { e.preventDefault(); cur.querySelector(".save").click(); }
  else if (e.key === "l" || e.key === "L") { e.preventDefault(); cur.querySelector(".like").click(); }
});

function render({ animate = false } = {}) {
  listEl.classList.remove("animate");
  if (animate) requestAnimationFrame(() => {
    [...listEl.children, ...listEl.querySelectorAll(".markets > *")].forEach((c, i) => c.style.setProperty("--i", i));
    listEl.classList.add("animate");
  });
  listEl.setAttribute("aria-labelledby", `tab-${tab}`);
  document.body.classList.toggle("swiping", tab === "foryou");
  if (tab !== "markets") stopMarkets();
  showTicker(tab !== "markets");
  if (tab === "foryou") return renderSwipe();
  feed?.observer?.disconnect();
  feed?.dwell?.disconnect();
  if (tab === "releases") return listEl.replaceChildren(...renderReleases().flat());
  if (tab === "markets") return renderMarkets(listEl);
  const items = itemsFor(tab);
  listEl.replaceChildren(...(items.length
    ? items.map(card)
    : [el("p", { class: "empty" }, tab === "saved" ? "Tap the bookmark on any story to save it here." : "Nothing here right now.")]));
}

// ---------- loading ----------

async function getJSON(path) {
  const res = await fetch(`${path}?t=${Date.now()}`, { cache: "no-store" });
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
  return res.json();
}

async function load() {
  const btn = $("#refresh");
  btn.classList.add("spin");
  try {
    const [n, r] = await Promise.allSettled([getJSON("data/news.json"), getJSON("data/releases.json")]);
    if (n.status === "fulfilled") news = n.value;
    if (r.status === "fulfilled") releases = r.value;
    if (n.status === "rejected" && !news.items.length) throw n.reason;
    $("#updated").textContent = news.updated ? `updated ${ago(news.updated)} ago` : "";
    renderTabs();
    render({ animate: listEl.getAttribute("aria-busy") === "true" }); // first load: skeleton -> stories
    listEl.removeAttribute("aria-busy");
  } catch (e) {
    listEl.replaceChildren(el("p", { class: "empty" }, `Couldn't load the news (${e.message}).`));
  } finally {
    btn.classList.remove("spin");
  }
}

$("#refresh").addEventListener("click", () => { load(); scheduleSync(); });

// Search: Google News results open in Feed.app's browser panel, or a new tab / Safari view elsewhere.
$("#search").addEventListener("submit", (e) => {
  e.preventDefault();
  const input = $("#searchInput");
  const q = input.value.trim();
  if (!q) return;
  const url = newsSearchUrl(q);
  if (native) native.postMessage({ type: "open", id: null, url, title: q, saved: null });
  else openExternal(url);
  input.blur();
});

// Pull to refresh (iOS home-screen apps have no browser reload).
let pullStart = null;
const ptr = $("#ptr");
addEventListener("touchstart", (e) => { pullStart = scrollY <= 0 ? e.touches[0].clientY : null; }, { passive: true });
addEventListener("touchmove", (e) => { if (pullStart != null) ptr.classList.toggle("show", e.touches[0].clientY - pullStart > 80); }, { passive: true });
addEventListener("touchend", () => {
  if (ptr.classList.contains("show")) { ptr.classList.remove("show"); load(); scheduleSync(); }
  pullStart = null;
});

function renderFollows() {
  const list = $("#followList");
  list.replaceChildren(...(taste.follows.length
    ? taste.follows.map((f) => el("button", {
        class: "chip", "aria-pressed": "true", title: "Unfollow",
        onclick: () => { taste.toggleFollow(f.type, f.value); renderFollows(); },
      }, `${f.value} ✕`))
    : [el("span", { class: "muted" }, "Nothing yet. Tap + on a story in Swipe to follow a source or name.")]));
}

// Settings dialog
const dlg = $("#settings");
$("#settingsBtn").addEventListener("click", () => {
  const cfg = syncCfg();
  $("#syncUrl").value = cfg.url ?? "";
  $("#syncToken").value = cfg.token ?? "";
  $("#syncStatus").textContent = "";
  renderFollows();
  openDialog(dlg);
});
// Close quicker and quieter than the open (transitions-dev "modal"): Close button, Esc, backdrop.
const REDUCED = matchMedia("(prefers-reduced-motion: reduce)");
wireDialog(dlg);
dlg.querySelector("form").addEventListener("submit", (e) => { e.preventDefault(); closeDialog(dlg); });
$("#saveSettings").addEventListener("click", async (e) => {
  e.preventDefault();
  const url = $("#syncUrl").value.trim();
  const token = $("#syncToken").value.trim();
  if (url && !/^(https:\/\/|http:\/\/(localhost|127\.0\.0\.1)[:/])/i.test(url)) {
    $("#syncStatus").textContent = "The Worker URL must start with https://";
    return;
  }
  localStorage.setItem(CFG_KEY, JSON.stringify({ url, token }));
  $("#syncStatus").textContent = "Syncing…";
  $("#syncStatus").textContent = await sync();
});

// Market pop-up: stories that mention the market or company, newest first, shown as normal cards.
const escapeRe = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
initMarketDetail({
  related(terms) {
    const re = new RegExp(`(^|[^\\w])(${terms.map(escapeRe).join("|")})(?![\\w])`, "i");
    return news.items.filter((i) => re.test(`${i.title} ${i.summary ?? ""}`)).sort((a, b) => b.date - a.date).slice(0, 6);
  },
  renderStory: card,
});

// Theme: Auto (follow the device) -> Light -> Dark, remembered on this device.
// index.html sets data-theme before first paint; this keeps it in step afterwards.
const THEMES = ["auto", "light", "dark"];
const darkQuery = matchMedia("(prefers-color-scheme: dark)");
function applyTheme({ fade = false } = {}) {
  const pref = THEMES.includes(localStorage.getItem("theme")) ? localStorage.getItem("theme") : "auto";
  const dark = pref === "dark" || (pref === "auto" && darkQuery.matches);
  const root = document.documentElement;
  if (fade && !REDUCED.matches) {
    root.classList.add("theme-fade");
    clearTimeout(applyTheme.t);
    applyTheme.t = setTimeout(() => root.classList.remove("theme-fade"), 300);
  }
  root.dataset.theme = dark ? "dark" : "light";
  for (const m of document.querySelectorAll('meta[name="theme-color"]')) m.content = dark ? "#0d0d12" : "#f6f5f1";
  const label = `Theme: ${pref[0].toUpperCase()}${pref.slice(1)}`;
  const btn = $("#themeBtn");
  btn.querySelector(".icon-swap").dataset.state = pref;
  btn.setAttribute("aria-label", label);
  btn.title = label;
}
$("#themeBtn").addEventListener("click", () => {
  const cur = localStorage.getItem("theme") || "auto";
  localStorage.setItem("theme", THEMES[(THEMES.indexOf(cur) + 1) % THEMES.length]);
  applyTheme({ fade: true });
});
darkQuery.addEventListener("change", () => applyTheme({ fade: true }));
applyTheme();

if ("serviceWorker" in navigator) {
  // When an update takes over (new sw.js), reload once so the new code shows right away.
  if (navigator.serviceWorker.controller) navigator.serviceWorker.addEventListener("controllerchange", () => location.reload(), { once: true });
  navigator.serviceWorker.register("sw.js").catch(() => {});
}
load();
sync();
setInterval(() => document.visibilityState === "visible" && load(), 10 * 60 * 1000);
