// Builds the release calendar from MusicBrainz for the artists in artists.json.
// MusicBrainz allows ~1 request/second and throttles hard, so each run refreshes only the
// PER_RUN artists with the oldest data; every artist's last good result is kept in `cache`.
const MB = "https://musicbrainz.org/ws/2";
const UA = "news-app/1.0 (personal release calendar)";
const PER_RUN = 15;
const TIME_BUDGET_MS = 90_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isoDay = (t) => new Date(t).toISOString().slice(0, 10);

// 503 is MusicBrainz's "slow down" signal: back off and retry.
async function mb(path) {
  for (let attempt = 0; ; attempt++) {
    await sleep(1100 + attempt * 3000);
    const res = await fetch(`${MB}/${path}`, {
      headers: { "user-agent": UA, accept: "application/json" },
      signal: AbortSignal.timeout(20_000),
    });
    if (res.ok) return res.json();
    if (res.status !== 503 || attempt >= 3) throw new Error(`MusicBrainz HTTP ${res.status}`);
  }
}

const q = (s) => `"${s.replace(/["\\]/g, "\\$&")}"`;

// Genre-tagged search first (so "Dave" finds the UK rapper, not Dave Matthews Band), then a
// plain search. Only exact name matches count; pin an mbid in artists.json if it still misses.
const GENRES = '(tag:"hip hop" OR tag:hip-hop OR tag:rap OR tag:grime OR tag:drill OR tag:electronic OR tag:dance OR tag:house OR tag:pop OR tag:"r&b" OR tag:indie OR tag:alternative)';
const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, "");

async function resolve(name, mbids) {
  if (name in mbids) return mbids[name];
  for (const query of [`artist:${q(name)} AND ${GENRES}`, `artist:${q(name)}`]) {
    const data = await mb(`artist?query=${encodeURIComponent(query)}&fmt=json&limit=10`);
    const hit = (data.artists ?? []).find((a) => norm(a.name) === norm(name) && a.score >= 80);
    if (hit) return (mbids[name] = hit.id);
  }
  return (mbids[name] = null); // both searches answered, no match: don't ask again (errors throw before here)
}

async function fetchArtist(name, id, from, to) {
  const query = `arid:${id} AND firstreleasedate:[${from} TO ${to}]`;
  const data = await mb(`release-group?query=${encodeURIComponent(query)}&fmt=json&limit=25`);
  return (data["release-groups"] ?? [])
    .filter((rg) => (rg["first-release-date"] ?? "").length >= 7)
    .map((rg) => ({
      id: rg.id,
      title: rg.title,
      artist: name,
      type: [rg["primary-type"], ...(rg["secondary-types"] ?? [])].filter(Boolean).join(" · ") || "Release",
      date: rg["first-release-date"],
      url: `https://musicbrainz.org/release-group/${rg.id}`,
    }));
}

/** Refreshes the stalest artists in `cache` ({name: {t, items}}) and returns the calendar. */
export async function updateReleases(artists, mbids, cache, now) {
  const from = isoDay(now - 45 * 864e5);
  const to = isoDay(now + 365 * 864e5);
  const entries = artists.map((a) => (typeof a === "string" ? { name: a } : a));
  const stalest = [...entries].sort((a, b) => (cache[a.name]?.t ?? 0) - (cache[b.name]?.t ?? 0)).slice(0, PER_RUN);

  let failures = 0;
  const deadline = Date.now() + TIME_BUDGET_MS;
  for (const { name, mbid } of stalest) {
    if (Date.now() > deadline) break;
    try {
      const id = mbid ?? (await resolve(name, mbids));
      cache[name] = { t: now, items: id ? await fetchArtist(name, id, from, to) : [] };
      if (!id) console.log(`releases: no confident MusicBrainz match for ${name}`);
      failures = 0;
    } catch (e) {
      console.error(`releases: ${name}: ${e.message}`);
      if (++failures >= 3) break; // MusicBrainz is struggling; try again next run
    }
  }

  const names = new Set(entries.map((e) => e.name));
  for (const name of Object.keys(cache)) if (!names.has(name)) delete cache[name];

  const today = isoDay(now);
  const all = Object.values(cache).flatMap((c) => c.items);
  return {
    updated: now,
    upcoming: all.filter((r) => r.date >= today).sort((a, b) => a.date.localeCompare(b.date)),
    recent: all.filter((r) => r.date < today).sort((a, b) => b.date.localeCompare(a.date)),
  };
}
