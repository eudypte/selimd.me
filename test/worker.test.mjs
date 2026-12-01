// Worker routes and the weekly cron, against a fake KV and mocked
// ListenBrainz and MusicBrainz APIs.
// No test framework: run with `node test/worker.test.mjs`.

import assert from "node:assert/strict";

const DAY = 86400;
// The stored Last.fm history: two Sunday-noon weeks, newest first, the
// older one never filled by the old cron.
const lastfmEnd = Date.UTC(2026, 10, 29, 12) / 1000; // Sun 2026-11-29 noon
const lastfmWeeks = [
  { from: lastfmEnd - 7 * DAY, to: lastfmEnd, albums: [{ name: "Old", artist: "O", plays: 9 }] },
  { from: lastfmEnd - 14 * DAY, to: lastfmEnd - 7 * DAY },
];
const monday = Date.UTC(2026, 10, 23) / 1000; // Mon 2026-11-23, overlaps the last Last.fm week
const now = (monday + 14 * DAY) * 1000;

const listen = (name, artist, mbid, extra = {}) => ({
  track_metadata: {
    track_name: name,
    artist_name: artist,
    release_name: `${name} LP`,
    additional_info: extra.info ?? {},
    mbid_mapping: mbid ? { artist_mbids: [mbid, "featured-artist"], recording_mbid: `rec-${name}` } : undefined,
  },
  ...(extra.at ? { listened_at: extra.at } : {}),
});

const calls = [];
const statusOf = {}; // path -> forced HTTP status
let statsWeek = monday; // from_ts of the week the stats endpoint reports
let statsPlays = 20;
globalThis.fetch = async (url, init) => {
  const u = new URL(url);
  assert.ok(init?.headers?.["User-Agent"]?.includes("selimd.me"), "descriptive User-Agent");
  const path = u.pathname;
  calls.push(path);
  if (statusOf[path]) return new Response("", { status: statusOf[path] });
  let body;
  if (u.origin === "https://musicbrainz.org") {
    const genres = {
      // Messy on purpose: case, a downvoted genre, a sixth genre past the top 5.
      "mbid-a": [["Rock", 10], ["Mellow ", 3], ["jazz", 2], ["late night", 2], ["polka", -1], ["pop", 1], ["ska", 1]],
      "mbid-b": [["rock", 5], ["Jazz", 1]],
    }[path.split("/").pop()];
    if (!genres) return new Response("", { status: 503 });
    body = { genres: genres.map(([name, count]) => ({ name, count, id: "x" })) };
  } else if (path === "/1/user/someone/playing-now") {
    body = { payload: { count: 1, playing_now: true, listens: [listen("Now", "A", "mbid-a")] } };
  } else if (path === "/1/user/someone/listens") {
    assert.equal(u.searchParams.get("count"), "50");
    body = { payload: { listens: [
      listen("Then", "B feat. C", "mbid-b", { at: 1700000000, info: { origin_url: "https://open.spotify.com/track/1" } }),
      listen("Unmapped", "D", null, { at: 1699999000 }),
      listen("Again", "A", "mbid-a", { at: 1699998000 }),
    ] } };
  } else if (path === "/1/stats/user/someone/release-groups") {
    assert.equal(u.searchParams.get("range"), "week");
    if (statsWeek === null) return new Response(null, { status: 204 });
    body = { payload: {
      from_ts: statsWeek,
      to_ts: statsWeek + 7 * DAY,
      range: "week",
      release_groups: Array.from({ length: 7 }, (_, i) => ({
        release_group_name: `Album ${i + 1} of ${statsWeek}`,
        artist_name: `Artist ${i + 1}`,
        listen_count: statsPlays - i,
      })),
    } };
  } else {
    return new Response("", { status: 404 });
  }
  return new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
};

const store = new Map();
const ttls = new Map();
let puts = 0;
const env = {
  LISTENBRAINZ_USER: "someone",
  SPOTIFY_HISTORY: {
    get: async (k) => store.get(k) ?? null,
    put: async (k, v, opts) => { puts++; store.set(k, v); ttls.set(k, opts?.expirationTtl); },
  },
};

const errors = [];
console.error = (...args) => errors.push(args.join(" "));

const realNow = Date.now;
Date.now = () => now;
const { default: worker } = await import("../worker/spotify-proxy.js");
const get = (path) => worker.fetch(new Request(`https://w.example${path}`), env);

// Recent: playing-now first, then listens, in the page's shape, cached 60s.
let res = await get("/");
assert.equal(res.status, 200);
assert.equal(res.headers.get("Access-Control-Allow-Origin"), "*");
assert.deepEqual(await res.json(), [
  { name: "Now", artists: ["A"], album: "Now LP", playedAt: null, url: "https://musicbrainz.org/recording/rec-Now", nowPlaying: true },
  { name: "Then", artists: ["B feat. C"], album: "Then LP", playedAt: "2023-11-14T22:13:20.000Z", url: "https://open.spotify.com/track/1", nowPlaying: false },
  { name: "Unmapped", artists: ["D"], album: "Unmapped LP", playedAt: "2023-11-14T21:56:40.000Z", url: null, nowPlaying: false },
  { name: "Again", artists: ["A"], album: "Again LP", playedAt: "2023-11-14T21:40:00.000Z", url: "https://musicbrainz.org/recording/rec-Again", nowPlaying: false },
]);
await get("/");
assert.equal(calls.filter((c) => c.endsWith("/listens")).length, 1, "second call within 60s is cached");
Date.now = () => now + 61_000;
await get("/");
assert.equal(calls.filter((c) => c.endsWith("/listens")).length, 2, "refetched after 60s");
Date.now = () => now;

// Mood: main artists' genres, one point per play, unmapped plays score
// nothing; MusicBrainz calls are spaced a second apart and cached in KV.
calls.length = 0;
let t = performance.now();
res = await get("/lastfm/mood");
assert.ok(performance.now() - t >= 1000, "second MusicBrainz call waits a second");
assert.equal(res.status, 200);
assert.deepEqual(await res.json(), {
  of: 4,
  tags: [{ name: "rock", count: 3 }, { name: "jazz", count: 3 }, { name: "mellow", count: 2 }],
});
assert.deepEqual(calls.filter((c) => c.startsWith("/ws/2/")), ["/ws/2/artist/mbid-a", "/ws/2/artist/mbid-b"]);
assert.deepEqual(JSON.parse(store.get("mb-genres:mbid-a")), ["rock", "mellow", "jazz", "late night", "pop"]);
assert.equal(ttls.get("mb-genres:mbid-a"), 30 * DAY);
calls.length = 0;
await get("/lastfm/mood");
Date.now = () => now + 29 * 60_000;
await get("/lastfm/mood");
assert.equal(calls.length, 0, "mood cached for 30 minutes");
Date.now = () => now + 31 * 60_000;
await get("/lastfm/mood");
assert.ok(calls.every((c) => c.startsWith("/1/user/")), "genres come from memory, not MusicBrainz");

// A failed MusicBrainz lookup logs, counts as no genres and is not stored.
const { default: fresh } = await import("../worker/spotify-proxy.js?fresh");
statusOf["/ws/2/artist/mbid-b"] = 503;
store.delete("mb-genres:mbid-b");
res = await fresh.fetch(new Request("https://w.example/lastfm/mood"), env);
assert.deepEqual((await res.json()).tags, [{ name: "rock", count: 2 }, { name: "mellow", count: 2 }, { name: "jazz", count: 2 }]);
assert.equal(store.has("mb-genres:mbid-b"), false);
assert.ok(errors.some((e) => e.includes("HTTP 503")));
delete statusOf["/ws/2/artist/mbid-b"];
Date.now = () => now;

// The weeks list starts as the stored Last.fm history.
assert.equal(await (await get("/lastfm/weeks")).text(), "[]");
store.set("lastfm-weeks", JSON.stringify(lastfmWeeks));
const weekPath = (sec) => `/lastfm/week/${new Date(sec * 1000).toISOString().slice(0, 10)}`;
assert.equal((await (await get(weekPath(lastfmWeeks[0].from))).json()).albums[0].name, "Old");
assert.equal((await get(weekPath(lastfmWeeks[1].from))).status, 404, "a week without albums is not served");

// Cron: no stats yet, then a week overlapping the Last.fm history, store nothing.
puts = 0;
statsWeek = null;
await worker.scheduled({}, env);
statsWeek = monday;
await worker.scheduled({}, env);
assert.equal(puts, 0);

// The next week is added, newest first, top 5; a recomputed week replaces
// it; an unchanged one writes nothing.
statsWeek = monday + 7 * DAY;
await worker.scheduled({}, env);
let weeks = JSON.parse(store.get("lastfm-weeks"));
assert.deepEqual(weeks.map((w) => w.from), [statsWeek, ...lastfmWeeks.map((w) => w.from)]);
assert.equal(weeks[0].to, statsWeek + 7 * DAY);
assert.equal(weeks[0].albums.length, 5);
assert.deepEqual(weeks[0].albums[0], { name: `Album 1 of ${statsWeek}`, artist: "Artist 1", plays: 20 });
statsPlays = 30;
await worker.scheduled({}, env);
weeks = JSON.parse(store.get("lastfm-weeks"));
assert.equal(weeks.length, 3);
assert.equal(weeks[0].albums[0].plays, 30);
assert.equal(puts, 2);
await worker.scheduled({}, env);
assert.equal(puts, 2);

// /lastfm/weeks serves the stored value as is; weeks by their start date.
assert.equal(await (await get("/lastfm/weeks")).text(), store.get("lastfm-weeks"));
res = await get("/lastfm/week/2026-11-30");
assert.equal(res.status, 200);
assert.deepEqual(await res.json(), weeks[0]);
for (const path of ["/lastfm/week/2026-12-01", "/lastfm/week/x", "/nope"]) {
  assert.equal((await get(path)).status, 404, path);
}

// Method checks and ListenBrainz errors, which are logged.
assert.equal((await worker.fetch(new Request("https://w.example/", { method: "POST" }), env)).status, 405);
assert.equal((await worker.fetch(new Request("https://w.example/", { method: "OPTIONS" }), env)).status, 200);
Date.now = () => now + 40 * 60_000; // past every cache above
env.LISTENBRAINZ_USER = "missing";
errors.length = 0;
assert.equal((await get("/")).status, 502);
assert.ok(errors.some((e) => e.includes("HTTP 404")), "the real error is logged");

Date.now = realNow;
console.log("ok - worker routes and weekly cron");
