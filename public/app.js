// Feed: renders data/news.json + data/releases.json, keeps bookmarks (synced via the
// Cloudflare Worker when configured). All feed text goes in via textContent, never innerHTML.

import { Taste } from "./taste.js";
import { renderMarkets, stopMarkets, mountTicker, unmountTicker, redrawTicker } from "./markets.js";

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

function card(item) {
  const saved = isSaved(item.id);
  const isNew = Boolean(lastVisit) && item.firstSeen > lastVisit;
  const img = isHttp(item.image) ? item.image : null;
  const saveBtn = el("button", {
    class: "save",
    "aria-pressed": String(saved),
    "aria-label": saved ? "Remove bookmark" : "Save for later",
    onclick: (e) => {
      e.preventDefault();
      const now = toggleSave(item);
      syncCardState(item.id);
      native?.postMessage({ type: "saved", id: item.id, saved: now });
      if (tab === "saved" && !now) render();
    },
  }, svg("M6 3h12v18l-6-4.5L6 21z"));

  const cls = ["card", img && "has-img", item.id in read && "read", item.id === activeId && "active"].filter(Boolean).join(" ");
  return el("article", { class: cls, "data-id": item.id, style: `--cat: var(--c-${item.cat})` },
    el("div", { class: "meta" },
      isNew && el("span", { class: "new-dot", title: "New since your last visit" }),
      el("span", { class: "pill" }, catName(item.cat)),
      el("span", {}, `· ${item.source} · ${ago(item.date)}`),
      item.big && el("span", { class: "big" }, "· Big story"),
    ),
    el("h2", {}, el("a", {
      href: item.link, target: "_blank", rel: "noopener noreferrer",
      onclick: (e) => openStory(e, { id: item.id, url: item.link, title: item.title }),
    }, item.title)),
    item.summary && el("p", { class: "summary" }, item.summary),
    img && el("img", { class: item.imageKind === "logo" ? "thumb logo" : "thumb", src: img, alt: "", loading: "lazy", referrerpolicy: "no-referrer", onerror: (e) => e.target.remove() }),
    item.why && el("p", { class: "why" }, el("b", {}, "Why it matters to you: "), item.why),
    saveBtn,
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

  tabsEl.replaceChildren(...tabs.map((t) => {
    const fresh = Boolean(lastVisit) && !["foryou", "saved", "releases", "markets"].includes(t.id)
      ? news.items.filter((i) => i.cat === t.id && i.firstSeen > lastVisit).length : 0;
    return el("button", {
      class: "tab", role: "tab", id: `tab-${t.id}`,
      "aria-selected": String(t.id === tab),
      "aria-controls": "list",
      onclick: () => { tab = t.id; history.replaceState(null, "", `#${t.id}`); renderTabs(); render(); scrollTo({ top: 0 }); },
    }, t.name, fresh ? el("span", { class: "count" }, String(fresh)) : null);
  }));
  document.getElementById(`tab-${tab}`)?.scrollIntoView({ inline: "nearest", block: "nearest" });
}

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
  const saveBtn = el("button", {
    class: "chip save-chip", "aria-pressed": String(isSaved(item.id)),
    onclick: (e) => {
      e.stopPropagation();
      const now = toggleSave(item);
      saveBtn.setAttribute("aria-pressed", String(now));
      saveBtn.textContent = now ? "★ Saved" : "☆ Save";
      native?.postMessage({ type: "saved", id: item.id, saved: now });
    },
  }, isSaved(item.id) ? "★ Saved" : "☆ Save");
  const open = (e) => openStory(e, { id: item.id, url: item.link, title: item.title });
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
      ),
      el("h2", {}, el("a", { href: item.link, target: "_blank", rel: "noopener noreferrer", onclick: open }, item.title)),
      item.summary && el("p", { class: "summary" }, item.summary),
      item.why && el("p", { class: "why" }, el("b", {}, "Why it matters to you: "), item.why),
      el("div", { class: "actions" }, saveBtn, taste.followOptions(item).map((o) => followChip(item, o))),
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
  let aside = document.querySelector("aside.ticker");
  if (!aside) {
    aside = el("aside", { class: "ticker", "aria-label": "Markets" });
    document.body.append(aside);
  }
  mountTicker(aside);
  placeSwipe();
  box.focus({ preventScroll: true });
}

function leaveSwipe() {
  unmountTicker();
  document.querySelector("aside.ticker")?.remove();
}

// The swipe area fills the window below the tabs; markets sit in a left column (wide) or a top strip (narrow).
const TICKER_W = 260, STRIP_H = 34;
function placeSwipe() {
  const box = listEl.querySelector(".swipe");
  const aside = document.querySelector("aside.ticker");
  if (!box) return;
  const top = tabsEl.getBoundingClientRect().bottom;
  const strip = innerWidth < 900;
  if (aside) {
    const was = aside.classList.contains("strip");
    aside.classList.toggle("strip", strip);
    Object.assign(aside.style, strip
      ? { top: `${top}px`, left: "0", right: "0", bottom: "auto", width: "auto", height: `${STRIP_H}px` }
      : { top: `${top}px`, left: "0", right: "auto", bottom: "0", width: `${TICKER_W}px`, height: "auto" });
    if (was !== strip) redrawTicker();
  }
  box.style.top = `${top + (aside && strip ? STRIP_H : 0)}px`;
  box.style.left = aside && !strip ? `${TICKER_W}px` : "0";
}
addEventListener("resize", placeSwipe);
new ResizeObserver(placeSwipe).observe(document.body);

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
  else if (e.key === "s" || e.key === "S") { e.preventDefault(); cur.querySelector(".save-chip").click(); }
});

function render() {
  listEl.setAttribute("aria-labelledby", `tab-${tab}`);
  document.body.classList.toggle("swiping", tab === "foryou");
  if (tab !== "markets") stopMarkets();
  if (tab !== "foryou") leaveSwipe();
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
    render();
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
  const url = `https://news.google.com/search?${new URLSearchParams({ q, hl: "en-GB", gl: "GB", ceid: "GB:en" })}`;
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
  dlg.showModal();
});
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

if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
load();
sync();
setInterval(() => document.visibilityState === "visible" && load(), 10 * 60 * 1000);
