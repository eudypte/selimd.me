// scripts/rym-reviews.mjs: RYM export CSV to the reviews the site shows.
// No test framework: run with `node test/rym-reviews.test.mjs`.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseCsv, cleanReview, toReviews, newestFirst } from "../scripts/rym-reviews.mjs";

// The real header has stray spaces; fields are all quoted; reviews span lines.
const csv =
  "﻿RYM Album, First Name,Last Name,First Name localized, Last Name localized,Title,Release_Date,Rating,Ownership,Purchase Date,Media Type,Review\n" +
  '"1","","A","","","No review","2020","8","o","","CD",""\n' +
  '"2","","Сплин [Splean]","","","T, with comma","2001","9","n","","","He said ""hi"".\n\nSecond &amp; last."\n' +
  '"3","Jo","B","","","U","","0","n","","","[b]Bold[/b] and [Album99,a link]<br>next’s"\n';

assert.equal(parseCsv('"a,""b""",c\r\n"x\ny",z').length, 2);
const r = toReviews(csv);
assert.deepEqual(r.map((x) => x.id), ["2", "3"], "unreviewed rows are dropped");
assert.equal(r[0].artist, "Splean");
assert.equal(r[0].title, "T, with comma");
assert.equal(r[0].review, 'He said "hi".\n\nSecond & last.');
assert.equal(r[1].artist, "Jo B");
assert.equal(r[1].rating, null, "0 = unrated");
assert.equal(r[1].review, "Bold and a link\n\nnext's");
assert.throws(() => toReviews("a,b\n1,2"), /missing columns/);

// New ids get today's date; newest date first, later entry first on a tie.
const s = newestFirst(r, [["3", "2026-01-05"]], "2026-11-30");
assert.deepEqual(s.order, [["3", "2026-01-05"], ["2", "2026-11-30"]]);
assert.deepEqual(s.reviews.map((x) => [x.id, x.date]), [["2", "2026-11-30"], ["3", "2026-01-05"]]);
assert.deepEqual(newestFirst(r, [["2", "2026-02-01"], ["3", "2026-02-01"]], "x").reviews.map((x) => x.id), ["3", "2"]);
assert.equal(cleanReview("a b — c…"), "a b - c...");

// test/rym-fixture.csv, a realistic export (the browser check uses it too).
const f = toReviews(readFileSync(new URL("rym-fixture.csv", import.meta.url), "utf8"));
assert.equal(f.length, 7, "the unreviewed Aphex Twin row is dropped");
assert.equal(f.find((x) => x.id === "30021").artist, "Kino");
assert.equal(f.find((x) => x.id === "77001").rating, null);
assert.equal(f.find((x) => x.id === "45678").review, "Not for me. Kid A did the restraint thing better.");
assert.match(f.find((x) => x.id === "81644").review, /^Guitar .*own\.\n\nRivers of Sand is the one to start with & then/);
console.log("ok - rym export to reviews");
