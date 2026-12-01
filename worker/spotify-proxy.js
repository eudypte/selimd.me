// Cloudflare Worker behind music.txt: ListenBrainz listening data as JSON with
// permissive CORS. ListenBrainz and MusicBrainz reads need no key; the user
// name is the LISTENBRAINZ_USER var in wrangler.toml.
//
//   GET /                      recent listens, newest first, the track
//                              playing now marked nowPlaying
//   GET /lastfm/weeks          every stored week, newest first:
//                              [{from, to, albums?: [{name, artist, plays}]}]
//                              (from/to in Unix seconds; albums = top 5)
//   GET /lastfm/week/<date>    one stored week's top 5, by the UTC date it
//                              starts on
//   GET /lastfm/mood           top 3 MusicBrainz genres of the last 20 plays'
//                              artists: {of, tags: [{name, count}]}, count =
//                              plays whose artist carries the genre
//
// The paths keep their old Last.fm names so the site needs no change. KV key
// "lastfm-weeks" holds the history the Last.fm version stored (Sunday noon to
// Sunday noon UTC weeks). ListenBrainz only serves the last finished week
// (Monday to Monday UTC), so the hourly cron (wrangler.toml) adds that week
// once it no longer overlaps a stored one, and refreshes it while
// ListenBrainz recomputes it.
//
// Deploy: cd worker && npx wrangler deploy. The name stays "spotify-proxy"
// because the site fetches spotify-proxy.eudypte.workers.dev.

const LISTENBRAINZ_API = "https://api.listenbrainz.org/1";
const MUSICBRAINZ_API = "https://musicbrainz.org/ws/2";
// MusicBrainz blocks clients without a descriptive User-Agent.
const USER_AGENT = "selimd.me-music/1.0 ( https://www.selimd.me )";
const WEEKS_KEY = "lastfm-weeks";
const RECENT_TTL_MS = 60_000;
const RECENT_COUNT = 50;
const TOP_ALBUMS = 5;
const MOOD_TTL_MS = 30 * 60_000;
const MOOD_PLAYS = 20;
const GENRES_TTL_S = 30 * 24 * 60 * 60;
const MUSICBRAINZ_GAP_MS = 1100;

// caches.default does nothing on *.workers.dev, so these live in the isolate.
// ponytail: per-isolate memory, so each new isolate pays one ListenBrainz
// call; move to the Cache API if the worker gets a custom domain.
let recentCache = null; // { at, tracks, mbids, body }
let moodCache = null; // { at, body }
const genresCache = new Map(); // artist MBID -> genres; KV keeps them longer

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders() });
    }
    if (request.method !== "GET") {
      return new Response("Method not allowed", { status: 405, headers: corsHeaders() });
    }

    const { pathname } = new URL(request.url);
    try {
      if (pathname === "/") return json((await recentTracks(env)).body, 60);
      if (pathname === "/lastfm/mood") return json(await mood(env), 1800);
      if (pathname === "/lastfm/weeks") {
        return json((await env.SPOTIFY_HISTORY.get(WEEKS_KEY)) ?? "[]", 300);
      }
      const week = pathname.match(/^\/lastfm\/week\/(\d{4}-\d{2}-\d{2})$/);
      if (week) {
        const body = await weekChart(env, week[1]);
        return body === null ? notFound() : json(body, 86_400);
      }
    } catch (err) {
      console.error(`${pathname}:`, err);
      return new Response("ListenBrainz unavailable", { status: 502, headers: corsHeaders() });
    }
    return notFound();
  },

  async scheduled(_event, env) {
    await syncWeeks(env);
  },
};

async function recentTracks(env, now = Date.now()) {
  if (recentCache && now - recentCache.at < RECENT_TTL_MS) return recentCache;
  const user = encodeURIComponent(env.LISTENBRAINZ_USER);
  const [playing, recent] = await Promise.all([
    listenbrainz(`/user/${user}/playing-now`),
    listenbrainz(`/user/${user}/listens?count=${RECENT_COUNT}`),
  ]);
  const listens = [
    ...(playing?.payload?.listens ?? []).map((l) => ({ ...l, nowPlaying: true })),
    ...(recent?.payload?.listens ?? []),
  ];
  const tracks = listens.map((l) => {
    const m = l.track_metadata ?? {};
    const info = m.additional_info ?? {};
    const recording = m.mbid_mapping?.recording_mbid ?? info.recording_mbid;
    return {
      name: m.track_name ?? "",
      artists: [m.artist_name ?? ""],
      album: m.release_name ?? "",
      playedAt: l.listened_at ? new Date(l.listened_at * 1000).toISOString() : null,
      url: info.origin_url ?? (recording ? `https://musicbrainz.org/recording/${recording}` : null),
      nowPlaying: l.nowPlaying === true,
    };
  });
  // The main artist's MBID per track, for the mood; not served.
  const mbids = listens.map((l) => {
    const m = l.track_metadata ?? {};
    return (m.mbid_mapping?.artist_mbids ?? m.additional_info?.artist_mbids ?? [])[0] ?? null;
  });
  recentCache = { at: now, tracks, mbids, body: JSON.stringify(tracks) };
  return recentCache;
}

// The mood is the artists' MusicBrainz genres, since most recordings have
// none: each genre scores one point per recent play whose artist carries it.
// Plays without an artist MBID (not yet mapped by ListenBrainz) score nothing.
async function mood(env, now = Date.now()) {
  if (moodCache && now - moodCache.at < MOOD_TTL_MS) return moodCache.body;
  const recent = await recentTracks(env, now);
  const mbids = recent.mbids.slice(0, MOOD_PLAYS);
  const genresOf = new Map();
  let fetched = 0;
  for (const mbid of new Set(mbids.filter(Boolean))) {
    let genres = await knownGenres(env, mbid);
    if (genres === null) {
      // MusicBrainz allows one request per second.
      if (fetched++) await new Promise((r) => setTimeout(r, MUSICBRAINZ_GAP_MS));
      genres = await fetchGenres(env, mbid);
    }
    genresOf.set(mbid, genres);
  }
  const score = new Map();
  for (const mbid of mbids) {
    for (const g of genresOf.get(mbid) ?? []) score.set(g, (score.get(g) ?? 0) + 1);
  }
  const tags = [...score]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([name, count]) => ({ name, count }));
  moodCache = { at: now, body: JSON.stringify({ of: mbids.length, tags }) };
  return moodCache.body;
}

// An artist's genres from memory or KV; null if not looked up yet.
async function knownGenres(env, mbid) {
  if (!genresCache.has(mbid)) {
    const stored = await env.SPOTIFY_HISTORY.get(`mb-genres:${mbid}`);
    if (stored === null) return null;
    genresCache.set(mbid, JSON.parse(stored));
  }
  return genresCache.get(mbid);
}

// An artist's top 5 MusicBrainz genres by votes, lowercased, kept in memory
// and KV. A failed lookup counts as no genres and is retried next time.
async function fetchGenres(env, mbid) {
  let data;
  try {
    const res = await fetch(`${MUSICBRAINZ_API}/artist/${encodeURIComponent(mbid)}?inc=genres&fmt=json`, {
      headers: { "User-Agent": USER_AGENT },
    });
    if (!res.ok) throw new Error(`MusicBrainz artist ${mbid}: HTTP ${res.status}`);
    data = await res.json();
  } catch (err) {
    console.error(err);
    return [];
  }
  const genres = [...new Set(
    [].concat(data.genres ?? [])
      .filter((g) => Number(g.count) > 0)
      .sort((a, b) => b.count - a.count)
      .slice(0, 5)
      .map((g) => String(g.name ?? "").toLowerCase().trim())
      .filter(Boolean),
  )];
  genresCache.set(mbid, genres);
  await env.SPOTIFY_HISTORY.put(`mb-genres:${mbid}`, JSON.stringify(genres), { expirationTtl: GENRES_TTL_S });
  return genres;
}

// Only weeks in the stored list with albums are served.
async function weekChart(env, date) {
  const weeks = JSON.parse((await env.SPOTIFY_HISTORY.get(WEEKS_KEY)) ?? "[]");
  const week = weeks.find((w) => weekId(w) === date);
  return week?.albums ? JSON.stringify(week) : null;
}

// Adds ListenBrainz's last finished week to the stored list, or refreshes it
// if it is already there. A week overlapping a different stored one (the
// first ListenBrainz week after the Last.fm history) is skipped, so no play
// counts twice.
// ponytail: only the latest week is available, so a week missed for its
// whole 7 days (ListenBrainz stats down) stays missing; computing weeks from
// /listens would allow backfill if that ever matters.
async function syncWeeks(env) {
  const user = encodeURIComponent(env.LISTENBRAINZ_USER);
  const stats = await listenbrainz(`/stats/user/${user}/release-groups?range=week&count=${TOP_ALBUMS}`);
  const p = stats?.payload;
  if (!p?.from_ts || !p?.to_ts) return; // not computed yet
  const albums = [].concat(p.release_groups ?? []).slice(0, TOP_ALBUMS).map((r) => ({
    name: r.release_group_name ?? "",
    artist: r.artist_name ?? "",
    plays: Number(r.listen_count),
  }));
  if (albums.length === 0) return;
  const week = { from: p.from_ts, to: p.to_ts, albums };

  const stored = JSON.parse((await env.SPOTIFY_HISTORY.get(WEEKS_KEY)) ?? "[]");
  if (stored.some((w) => w.from !== week.from && w.from < week.to && w.to > week.from)) return;
  const weeks = [...stored.filter((w) => w.from !== week.from), week].sort((a, b) => b.from - a.from);
  const value = JSON.stringify(weeks);
  if (value !== JSON.stringify(stored)) await env.SPOTIFY_HISTORY.put(WEEKS_KEY, value);
}

// GET a ListenBrainz API path; null for 204 (stats not computed yet).
async function listenbrainz(path) {
  const res = await fetch(LISTENBRAINZ_API + path, { headers: { "User-Agent": USER_AGENT } });
  if (!res.ok) throw new Error(`ListenBrainz ${path}: HTTP ${res.status}`);
  return res.status === 204 ? null : res.json();
}

function weekId(week) {
  return new Date(week.from * 1000).toISOString().slice(0, 10);
}

function json(body, maxAge) {
  return new Response(body, {
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": `public, max-age=${maxAge}`,
      ...corsHeaders(),
    },
  });
}

function notFound() {
  return new Response("Not found", { status: 404, headers: corsHeaders() });
}

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
  };
}
