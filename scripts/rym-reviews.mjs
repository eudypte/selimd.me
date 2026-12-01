// Turns a RateYourMusic "Export with reviews" file into js/reviews.js, the
// reviews tab of music.txt. Only reviewed albums are kept, and only the fields
// the site shows; the raw export (every rating, ownership, purchase dates)
// stays wherever it was downloaded and is never copied into the repo.
//
//   node scripts/rym-reviews.mjs ~/Downloads/<export file> [--keep N] [--no-covers]
//
// Every review is kept unless --keep N limits it to the newest N.
//
// The export has no review date, so dates come from scripts/rym-order.json:
// [rym id, "YYYY-MM-DD"] for every reviewed album, the date this script first
// saw it. A re-run adds ids it has not seen with today's date. Newest date
// first, and on the same date the later entry first. The first run dates
// every review that day.
//
// The export has no cover art either. For each kept review without
// assets/covers/<id>.jpg, the script asks MusicBrainz for the album and saves
// the Cover Art Archive's 250px front cover there. A wrong or missing cover
// is fixed by dropping your own jpg at that path; it is never fetched again.
// --no-covers skips the network.

import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { pathToFileURL } from "node:url";

const ROOT = new URL("../", import.meta.url);
const ORDER = new URL("scripts/rym-order.json", ROOT);
const OUT = new URL("js/reviews.js", ROOT);
const COVERS = "assets/covers";
const UA = "rym-reviews-script/0.1";
const COLUMNS = ["RYM Album", "First Name", "Last Name", "First Name localized", "Last Name localized", "Title", "Release_Date", "Rating", "Review"];

// RFC 4180: quoted fields may hold commas, doubled quotes and newlines.
export function parseCsv(text) {
  const rows = [[]];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') field += text[i++];
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") rows.at(-1).push(field), (field = "");
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      rows.at(-1).push(field), (field = ""), rows.push([]);
    } else field += c;
  }
  rows.at(-1).push(field);
  return rows.filter((r) => r.some((f) => f !== ""));
}

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

// What the IBM VGA font has no glyph for becomes its ASCII look-alike.
const TYPOGRAPHY = { "‘": "'", "’": "'", "“": '"', "”": '"', "–": "-", "—": "-", "…": "...", " ": " " };

// Review text to plain paragraphs: HTML and RYM's [b]/[Album123,label] style
// tags removed (a tag with a label keeps the label), entities decoded, quotes
// and dashes the font lacks made ASCII. Paragraphs are joined by "\n\n".
export function cleanReview(raw) {
  return String(raw ?? "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n\n")
    .replace(/<[^>]*>/g, "")
    .replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, e) =>
      e[0] === "#"
        ? String.fromCodePoint(e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : Number(e.slice(1)))
        : ENTITIES[e.toLowerCase()] ?? m,
    )
    .replace(/\[(?:[a-z]+\d+|\/?[a-z]{1,6}),([^\]]+)\]/gi, "$1")
    .replace(/\[\/?[a-z]{1,6}\]/gi, "")
    .replace(/[‘’“”–—… ]/g, (c) => TYPOGRAPHY[c])
    .split(/\n\s*\n|\n/)
    .map((p) => p.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join("\n\n");
}

// RYM keeps a non-Latin name as "Name [Latin]" or in the localized columns;
// the site's font is Latin only, so the Latin form wins.
export function artistName(row) {
  let last = row["Last Name"];
  let local = [row["First Name localized"], row["Last Name localized"]].filter(Boolean).join(" ");
  const m = !row["First Name"] && !local && /^(.*) \[(.*)\] ?$/.exec(last);
  if (m) [last, local] = [m[1], m[2]];
  return local || [row["First Name"], last].filter(Boolean).join(" ");
}

export function toReviews(text) {
  const [header, ...rows] = parseCsv(text.replace(/^﻿/, ""));
  const names = header.map((h) => h.trim());
  const missing = COLUMNS.filter((c) => !names.includes(c));
  if (missing.length) throw new Error(`not a RYM export with reviews; missing columns: ${missing.join(", ")}`);
  return rows
    .map((r) => Object.fromEntries(names.map((n, i) => [n, (r[i] ?? "").trim()])))
    .map((row) => ({
      id: row["RYM Album"],
      artist: artistName(row),
      title: row.Title,
      year: Number(row.Release_Date) || null,
      rating: Number(row.Rating) || null, // 1-10, RYM's half stars; 0 = unrated
      review: cleanReview(row.Review),
    }))
    .filter((r) => r.id && r.review);
}

// Dates each review from the order file (new ids get `today`), newest first.
export function newestFirst(reviews, order, today) {
  const known = new Set(order.map(([id]) => id));
  const next = [...order, ...reviews.filter((r) => !known.has(r.id)).map((r) => [r.id, today])];
  const rank = new Map(next.map(([id, date], i) => [id, { date, i }]));
  const dated = reviews.map((r) => ({ ...r, date: rank.get(r.id).date }));
  dated.sort((a, b) => b.date.localeCompare(a.date) || rank.get(b.id).i - rank.get(a.id).i);
  return { order: next, reviews: dated };
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

// MusicBrainz asks for at most one request a second and a User-Agent, and
// answers 503 while it is busy: wait as long as it says and try again.
async function musicBrainz(url, tries = 6) {
  for (let i = 1; ; i++) {
    await sleep(1100);
    const res = await fetch(url, { headers: { "User-Agent": UA } });
    if (res.status !== 503 || i === tries) return res;
    await sleep(1000 * (Number(res.headers.get("retry-after")) || 2 ** i));
  }
}

async function fetchCover(r, path) {
  const q = `artist:"${r.artist.replace(/"/g, "")}" AND releasegroup:"${r.title.replace(/"/g, "")}"`;
  const res = await musicBrainz(`https://musicbrainz.org/ws/2/release-group/?fmt=json&limit=1&query=${encodeURIComponent(q)}`);
  if (res.status === 503) throw new Error("MusicBrainz stayed busy");
  const group = res.ok ? (await res.json())["release-groups"]?.[0] : null;
  if (!group || group.score < 90) return false;
  const img = await fetch(`https://coverartarchive.org/release-group/${group.id}/front-250`, { headers: { "User-Agent": UA } });
  if (!img.ok) return false;
  writeFileSync(path, Buffer.from(await img.arrayBuffer()));
  return true;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const args = process.argv.slice(2);
  const file = args.find((a) => !a.startsWith("--") && !/^\d+$/.test(a));
  if (!file) {
    console.error("usage: node scripts/rym-reviews.mjs <RYM export file> [--keep N] [--no-covers]");
    process.exit(1);
  }
  const k = args.indexOf("--keep");
  const keep = k >= 0 ? Number(args[k + 1]) : Infinity;
  if (!(keep > 0)) {
    console.error("--keep needs a number above 0");
    process.exit(1);
  }
  const order = existsSync(ORDER) ? JSON.parse(readFileSync(ORDER, "utf8")) : [];
  const today = new Date().toISOString().slice(0, 10);
  const sorted = newestFirst(toReviews(readFileSync(file, "utf8")), order, today);
  const kept = sorted.reviews.slice(0, keep);
  mkdirSync(new URL(`${COVERS}/`, ROOT), { recursive: true });
  for (const r of kept) {
    const path = new URL(`${COVERS}/${r.id}.jpg`, ROOT);
    if (!existsSync(path) && !args.includes("--no-covers")) {
      const ok = await fetchCover(r, path).catch((e) => console.log(`cover lookup failed: ${r.artist} - ${r.title} (${e.message}; re-run to try again)`));
      if (ok === false) console.log(`no cover found: ${r.artist} - ${r.title} (add ${COVERS}/${r.id}.jpg by hand)`);
    }
    r.cover = existsSync(path) ? `${COVERS}/${r.id}.jpg` : null;
  }
  writeFileSync(ORDER, "[\n" + sorted.order.map((e) => " " + JSON.stringify(e)).join(",\n") + "\n]\n");
  writeFileSync(
    OUT,
    "// Generated by scripts/rym-reviews.mjs from a RateYourMusic export; do not edit.\n" +
      `const REVIEWS = ${JSON.stringify(kept, null, 2)};\n`,
  );
  console.log(`${sorted.reviews.length} reviews, ${kept.length} in js/reviews.js`);
}
