// The "For You" engine: learns what you like from how long you spend on stories and what
// you follow, then builds an endless, personalised order of stories, like TikTok's feed.
// Everything is stored on this device only (localStorage key "taste").
//
//   learning:  reading time -> reward -> nudges weights for the story's category, source and
//              keywords. Weights fade with a 10-day half-life, so the feed follows your mood.
//   ranking:   freshness + learned affinity + follows + editorial importance (item.score)
//   explore:   ~1 in 5 picks comes from things the model knows little about
//   variety:   never 3 of the same category in a row, never the same source twice in a row

const KEY = "taste";
const HALF_LIFE_MS = 10 * 864e5;
const EXPLORE = 0.2;
const MAX_W = 5;
const STOP = new Set(("this that with from have will what when they their there about after over into more than been says said " +
  "your just like make made back still could would should first last year years week month today news live video watch " +
  "here three four five being where which while these those other some most also only very much many make takes take " +
  "gets gives says amid ahead under against between because before during people time does doesn album single music").split(" "));

const decayed = (e, now) => (e ? e.w * 0.5 ** ((now - e.t) / HALF_LIFE_MS) : 0);
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

/** Topic words of a story: up to 6 lowercase keywords plus multi-word names ("central cee"). */
export function features(item) {
  const words = item.title.split(/\s+/).map((w) => w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ""));
  const names = [];
  // Names: runs of 2-3 Capitalised words, only when the headline isn't Title Case throughout.
  const caps = words.filter((w) => /^\p{Lu}/u.test(w)).length;
  if (caps / Math.max(words.length, 1) < 0.6) {
    for (let i = 1; i < words.length; i++) {
      let j = i;
      while (j < words.length && j - i < 3 && /^\p{Lu}[\p{L}.'’-]*$/u.test(words[j])) j++;
      if (j - i >= 2) names.push(words.slice(i, j).join(" ").toLowerCase());
      if (j > i) i = j;
    }
  }
  const keywords = [...new Set(words.map((w) => w.toLowerCase()).filter((w) => w.length >= 4 && !STOP.has(w) && !/^\d+$/.test(w)))].slice(0, 6);
  return { cat: `c:${item.cat}`, source: `s:${item.source}`, keywords: keywords.map((k) => `k:${k}`), names };
}

export class Taste {
  constructor(storage = globalThis.localStorage, now = () => Date.now()) {
    this.storage = storage;
    this.now = now;
    const saved = JSON.parse(storage?.getItem(KEY) || "{}");
    this.weights = saved.weights ?? {}; // feature -> {w, t}
    this.follows = saved.follows ?? []; // [{type: "source"|"topic", value}]
    this.seen = saved.seen ?? {}; // id -> time it was shown long enough to count
    this.liked = saved.liked ?? {}; // id -> time you tapped the heart
    const cutoff = this.now() - 14 * 864e5;
    for (const [id, t] of Object.entries(this.seen)) if (t < cutoff) delete this.seen[id];
    for (const [id, t] of Object.entries(this.liked)) if (t < this.now() - 30 * 864e5) delete this.liked[id];
  }

  save() {
    // Drop weights that have faded to nothing so storage stays small.
    const now = this.now();
    for (const [f, e] of Object.entries(this.weights)) if (Math.abs(decayed(e, now)) < 0.01) delete this.weights[f];
    this.storage?.setItem(KEY, JSON.stringify({ weights: this.weights, follows: this.follows, seen: this.seen, liked: this.liked }));
  }

  // ---------- learning ----------

  nudge(item, reward) {
    const now = this.now();
    const f = features(item);
    const parts = [[f.cat, 0.5], [f.source, 0.7], ...[...f.keywords, ...f.names.map((n) => `n:${n}`)].map((k) => [k, 1 / Math.sqrt(f.keywords.length + f.names.length || 1)])];
    for (const [feat, share] of parts) {
      this.weights[feat] = { w: clamp(decayed(this.weights[feat], now) + reward * share, -MAX_W, MAX_W), t: now };
    }
    this.save();
  }

  /** Time a swipe card was on screen. A quick flick past is a mild "less of this". */
  cardDwell(item, ms) {
    if (ms >= 1500) this.seen[item.id] = this.now();
    this.nudge(item, clamp((ms - 2500) / 6000, -0.3, 1));
  }

  /** Time spent with the article open. Bouncing in under ~10s counts against it. */
  readDwell(item, ms) {
    this.seen[item.id] = this.now();
    this.nudge(item, clamp(Math.log2(Math.max(ms, 1000) / 10_000), -0.5, 2));
  }

  isLiked(id) { return id in this.liked; }

  /** The heart: as strong as a long read. Un-liking takes the boost back. Returns the new state. */
  toggleLike(item) {
    const on = !this.isLiked(item.id);
    if (on) this.liked[item.id] = this.seen[item.id] = this.now();
    else delete this.liked[item.id];
    this.nudge(item, on ? 2 : -2); // nudge() saves
    return on;
  }

  markSeen(id) {
    this.seen[id] = this.now();
    this.save();
  }

  // ---------- follows ----------

  isFollowing(type, value) {
    return this.follows.some((f) => f.type === type && f.value.toLowerCase() === value.toLowerCase());
  }

  toggleFollow(type, value) {
    if (this.isFollowing(type, value)) this.follows = this.follows.filter((f) => !(f.type === type && f.value.toLowerCase() === value.toLowerCase()));
    else this.follows.push({ type, value });
    this.save();
    return this.isFollowing(type, value);
  }

  followHits(item) {
    const hay = `${item.title} ${item.summary ?? ""}`.toLowerCase();
    return this.follows.filter((f) => (f.type === "source"
      ? f.value === item.source
      : new RegExp(`\\b${f.value.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(hay))).length;
  }

  /** Suggested things to follow for a story: its source and any names in the headline. */
  followOptions(item) {
    return [{ type: "source", value: item.source }, ...features(item).names.slice(0, 2).map((n) => ({
      type: "topic",
      value: item.title.match(new RegExp(n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i"))?.[0] ?? n,
    }))];
  }

  // ---------- ranking ----------

  /** How much you're likely to care, from learned weights alone (-1..1). */
  affinity(item) {
    const now = this.now();
    const f = features(item);
    const kw = [...f.keywords, ...f.names.map((n) => `n:${n}`)].map((k) => decayed(this.weights[k], now));
    const kwSum = kw.reduce((a, b) => a + b, 0) / Math.sqrt(kw.length || 1);
    return Math.tanh(0.4 * decayed(this.weights[f.cat], now) + 0.6 * decayed(this.weights[f.source], now) + 0.5 * kwSum);
  }

  score(item) {
    const ageH = (this.now() - item.date) / 36e5;
    return Math.exp(-ageH / 24) + 0.9 * this.affinity(item) + 1.2 * Math.min(this.followHits(item), 2) + 0.3 * Math.min(item.score / 150, 1);
  }

  /**
   * An endless sequence: unseen stories in personalised order with ~20% exploration and
   * variety rules; when they run out, the best already-seen ones, then round again.
   */
  *sequence(items, rng = Math.random) {
    const shown = new Set();
    for (let pass = 0; pass < 50; pass++) {
      const pool = items.filter((i) => !shown.has(i.id) && (pass > 0 || !(i.id in this.seen)));
      const fallback = pass === 0 ? [] : items.filter((i) => !shown.has(i.id));
      const candidates = pool.length ? pool : fallback;
      if (!candidates.length) {
        if (!items.length) return;
        shown.clear(); // seen everything this session: start a fresh round
        continue;
      }
      const ranked = candidates.map((i) => ({ i, s: this.score(i), a: Math.abs(this.affinity(i)) })).sort((x, y) => y.s - x.s);
      // Explore pool: stories the model has little opinion on, best editorial picks first.
      const explore = [...ranked].filter((r) => r.a < 0.15).sort((x, y) => y.i.score - x.i.score);
      const recent = [];
      while (ranked.length) {
        const fromExplore = explore.length && rng() < EXPLORE;
        const queue = fromExplore ? explore : ranked;
        // Exploration favours categories you haven't seen in the last 10 picks.
        const recentCats = new Set(recent.slice(-10).map((i) => i.cat));
        let k = fromExplore ? queue.findIndex((r) => this.fits(r.i, recent) && !recentCats.has(r.i.cat)) : -1;
        if (k < 0) k = queue.findIndex((r) => this.fits(r.i, recent));
        if (k < 0) k = 0;
        const pick = queue[k].i;
        for (const q of [ranked, explore]) {
          const at = q.findIndex((r) => r.i.id === pick.id);
          if (at >= 0) q.splice(at, 1);
        }
        shown.add(pick.id);
        recent.push(pick);
        yield { item: pick, explore: Boolean(fromExplore) };
      }
    }
  }

  fits(item, recent) {
    const last = recent.at(-1), prev = recent.at(-2);
    if (last && last.source === item.source) return false;
    if (last && prev && last.cat === item.cat && prev.cat === item.cat) return false;
    return true;
  }
}
