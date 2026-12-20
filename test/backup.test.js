import { test } from "node:test";
import assert from "node:assert/strict";
import * as b from "../extension/lib/backup.js";
import * as lastfm from "../extension/lib/lastfm.js";

const track = (i, ts) => ({
  artist: { mbid: "", "#text": `A${i}` }, name: `T${i}`, album: { mbid: "", "#text": "" }, mbid: "",
  url: `u${i}`, streamable: "0", image: [{ size: "small", "#text": "img" }], date: { uts: String(ts), "#text": "x" },
});

/**
 * Fake user.getRecentTracks over a mutable history (newest first by uts), honouring
 * `to` (inclusive or exclusive) and page/limit like Last.fm.
 */
function fakeApi(history, { inclusiveTo = false, nowPlaying = false, nowPlayingInPage = false, failures = {}, onCall } = {}) {
  const calls = [];
  const fetchPage = async (page, opts) => {
    calls.push({ page, ...opts });
    const n = calls.length;
    if (failures[n]) throw failures[n];
    onCall?.(n, history);
    const all = history
      .filter((t) => (inclusiveTo ? Number(t.date.uts) <= opts.to : Number(t.date.uts) < opts.to))
      .sort((x, y) => Number(y.date.uts) - Number(x.date.uts));
    const rows = all.slice((page - 1) * opts.limit, page * opts.limit);
    const np = { ...track("np", 0), "@attr": { nowplaying: "true" }, date: undefined };
    if (nowPlaying && page === 1) rows.unshift(np);
    if (nowPlayingInPage && page === 1) { // takes one of the page's slots
      rows.splice(opts.limit - 1);
      rows.unshift(np);
    }
    return { recenttracks: { track: rows, "@attr": { page: String(page), total: String(all.length), totalPages: String(Math.ceil(all.length / opts.limit)) } } };
  };
  return { fetchPage, calls };
}

function harness() {
  const db = new Map(); // id -> {id, rows, meta}, like the IndexedDB store
  const states = [];
  return {
    db, states,
    saveBatch: async (batch) => { db.set(batch.id, structuredClone(batch)); },
    lastBatch: async () => (db.size ? structuredClone(db.get(Math.max(...db.keys()))) : null),
    saveState: async (st) => { states.push(st); },
  };
}

const batches = (h) => [...h.db.values()];
const allRows = (h) => batches(h).sort((a, b) => a.id - b.id).flatMap((x) => x.rows);
const names = (h) => allRows(h).map((r) => r.name);
const noWait = async () => {};
const history = (n, start = 100000) => Array.from({ length: n }, (_, i) => track(i, start - i * 10));

for (const inclusiveTo of [false, true]) {
  test(`backs up everything once, in order (to ${inclusiveTo ? "inclusive" : "exclusive"})`, async () => {
    const api = fakeApi(history(450), { inclusiveTo, nowPlaying: true });
    const h = harness();
    const final = await b.runBackup(b.newBackup("me", 200000), { ...api, ...h, wait: noWait });
    assert.equal(final.status, "done");
    assert.equal(final.saved, 450);
    assert.equal(final.total, 450);
    assert.deepEqual(names(h), Array.from({ length: 450 }, (_, i) => `T${i}`));
    assert.ok(api.calls.every((c) => c.user === "me" && c.limit === b.PAGE_SIZE));
    const first = allRows(h)[0];
    assert.equal(first.image, undefined);
    assert.equal(first.streamable, undefined);
    assert.equal(first["@attr"], undefined);
    const lines = b.toJsonl(batches(h)).trim().split("\n");
    assert.equal(lines.length, 450);
    assert.equal(JSON.parse(lines[449]).name, "T449");
  });
}

test("scrobbles backdated into the history meanwhile cause no duplicates", async () => {
  // after the first batch, the scrobbler adds a play from "yesterday" (newer than what is
  // left to read, older than the backup start): with page numbers this shifted everything
  const api = fakeApi(history(450), {
    onCall: (n, hist) => { if (n === 2) hist.push(track("late", 99995)); },
  });
  const h = harness();
  const final = await b.runBackup(b.newBackup("me", 200000), { ...api, ...h, wait: noWait });
  const got = names(h);
  assert.equal(new Set(got).size, got.length, "no duplicates");
  assert.equal(final.saved, 450);
  assert.ok(!got.includes("Tlate")); // already behind the cursor; belongs to the next backup
});

test("a scrobble deleted meanwhile causes no gap", async () => {
  const api = fakeApi(history(450), {
    onCall: (n, hist) => { if (n === 2) hist.splice(hist.findIndex((t) => t.name === "T5"), 1); },
  });
  const h = harness();
  await b.runBackup(b.newBackup("me", 200000), { ...api, ...h, wait: noWait });
  assert.deepEqual(names(h), Array.from({ length: 450 }, (_, i) => `T${i}`));
});

test("same-second scrobbles across a batch edge (and a whole batch in one second)", async () => {
  for (const inclusiveTo of [false, true]) {
    const hist = [
      ...Array.from({ length: 195 }, (_, i) => track(`a${i}`, 50000 - i)),
      ...Array.from({ length: 230 }, (_, i) => track(`same${i}`, 1000)), // one second, > one batch
      ...Array.from({ length: 10 }, (_, i) => track(`z${i}`, 500 - i)),
    ];
    const api = fakeApi(hist, { inclusiveTo });
    const h = harness();
    const final = await b.runBackup(b.newBackup("me", 60000), { ...api, ...h, wait: noWait });
    const got = names(h);
    assert.equal(final.status, "done");
    assert.equal(new Set(got).size, got.length, `no duplicates (inclusive=${inclusiveTo})`);
    assert.equal(got.length, 435, `nothing missing (inclusive=${inclusiveTo})`);
  }
});

test("pause, then resume: continues with the next batch, no duplicates", async () => {
  const api = fakeApi(history(600));
  const h = harness();
  let stop = false;
  const saveBatch = async (batch) => { await h.saveBatch(batch); if (batch.id === 1) stop = true; };
  const paused = await b.runBackup(b.newBackup("me", 200000), { ...api, ...h, saveBatch, shouldStop: () => stop, wait: noWait });
  assert.equal(paused.status, "paused");
  assert.equal(paused.saved, 200);
  assert.equal(paused.batch, 2);
  stop = false;
  const done = await b.runBackup(paused, { ...api, ...h, wait: noWait });
  assert.equal(done.status, "done");
  assert.deepEqual(names(h), Array.from({ length: 600 }, (_, i) => `T${i}`));
});

test("worker stopped right after a batch was written: resumes from its control record", async () => {
  const api = fakeApi(history(450));
  const h = harness();
  let crashed = false;
  const saveState = async (st) => {
    if (!crashed && st.batch === 3) { crashed = true; throw new Error("worker stopped"); }
    h.states.push(st);
  };
  await assert.rejects(b.runBackup(b.newBackup("me", 200000), { ...api, ...h, saveState, wait: noWait }));
  // the popup progress is one batch behind, but batch 2 and its control record are stored
  const stale = h.states.at(-1);
  assert.equal(stale.batch, 2);
  const done = await b.runBackup(stale, { ...api, ...h, wait: noWait });
  assert.equal(done.saved, 450);
  assert.deepEqual(names(h), Array.from({ length: 450 }, (_, i) => `T${i}`));
  assert.equal(api.calls.length, 3, "batch 2 was not fetched again");
});

test("progress lost entirely: rebuilt from the stored batches", async () => {
  const api = fakeApi(history(600));
  const h = harness();
  let stop = false;
  const saveBatch = async (batch) => { await h.saveBatch(batch); if (batch.id === 2) stop = true; };
  await b.runBackup(b.newBackup("me", 200000), { ...api, ...h, saveBatch, shouldStop: () => stop, wait: noWait });
  const blank = b.newBackup("me", 200000); // as if the progress record were gone
  const done = await b.runBackup(blank, { ...api, ...h, wait: noWait });
  assert.equal(done.saved, 600);
  assert.deepEqual(names(h), Array.from({ length: 600 }, (_, i) => `T${i}`));
});

test("control records describe each batch", async () => {
  const h = harness();
  await b.runBackup(b.newBackup("me", 200000), { ...fakeApi(history(450)), ...h, wait: noWait });
  const [b1, b2, b3] = batches(h).sort((x, y) => x.id - y.id);
  assert.equal(b1.meta.id, 1);
  assert.equal(b1.meta.count, 200);
  assert.equal(b1.meta.from.cursor, 200000);
  assert.equal(b1.meta.newestUts, 100000);
  assert.equal(b1.meta.oldestUts, 100000 - 199 * 10);
  assert.deepEqual(b2.meta.from, b1.meta.next);
  assert.equal(b3.meta.savedTotal, 450);
  assert.equal(b3.meta.last, true);
  assert.equal(b1.meta.last, false);
  assert.equal(b1.meta.checksum, await b.checksum(b1.rows));
});

test("verifyBackup: clean backup passes, damage is reported", async () => {
  const h = harness();
  await b.runBackup(b.newBackup("me", 200000), { ...fakeApi(history(650)), ...h, wait: noWait });
  const clean = await b.verifyBackup(batches(h));
  assert.equal(clean.ok, true, clean.problems.join("; "));
  assert.equal(clean.complete, true);
  assert.equal(clean.rows, 650);

  const changed = structuredClone(batches(h));
  changed.find((x) => x.id === 2).rows[5].name = "edited";
  assert.match((await b.verifyBackup(changed)).problems.join(), /batch 2: checksum mismatch/);

  const missing = batches(h).filter((x) => x.id !== 2);
  const r = await b.verifyBackup(missing);
  assert.equal(r.ok, false);
  assert.match(r.problems.join(), /missing batch|gap/);

  const partial = await b.verifyBackup(batches(h).filter((x) => x.id < 3));
  assert.equal(partial.ok, true);
  assert.equal(partial.complete, false);
});

test("transient errors are retried, permanent ones stop with a resumable error", async () => {
  const rateLimit = Object.assign(new Error("rate limit"), { code: 29 });
  const api = fakeApi(history(300), { failures: { 2: rateLimit, 3: new Error("network") } });
  const h = harness();
  const waits = [];
  const done = await b.runBackup(b.newBackup("me", 200000), { ...api, ...h, wait: async (ms) => { waits.push(ms); } });
  assert.equal(done.status, "done");
  assert.equal(done.saved, 300);
  assert.ok(waits.includes(2000) && waits.includes(4000));

  const badUser = Object.assign(new Error("User not found"), { code: 6 });
  const failed = await b.runBackup(b.newBackup("nobody", 1), { ...fakeApi([], { failures: { 1: badUser } }), ...harness(), wait: noWait });
  assert.equal(failed.status, "error");
  assert.match(failed.error, /not found/);
});

test("empty history finishes", async () => {
  const done = await b.runBackup(b.newBackup("me", 1), { ...fakeApi([]), ...harness(), wait: noWait });
  assert.equal(done.status, "done");
  assert.equal(done.saved, 0);
});

test("recentTracksPage sends an unsigned GET", async () => {
  let url;
  const fetchFn = async (u) => { url = new URL(u); return { status: 200, json: async () => ({ recenttracks: {} }) }; };
  await lastfm.recentTracksPage(3, { user: "me", to: 99, limit: 200 }, { apiKey: "k", fetchFn });
  const p = url.searchParams;
  assert.equal(p.get("method"), "user.getRecentTracks");
  assert.equal(p.get("page"), "3");
  assert.equal(p.get("to"), "99");
  assert.equal(p.get("api_key"), "k");
  assert.equal(p.get("api_sig"), null);
  const fail = async () => ({ status: 200, json: async () => ({ error: 29, message: "Rate limit" }) });
  await assert.rejects(lastfm.recentTracksPage(1, { user: "me" }, { apiKey: "k", fetchFn: fail }), (e) => e.code === 29);
});

test("a now-playing entry taking a slot of a full page doesn't end the backup early", async () => {
  const api = fakeApi(history(200), { nowPlayingInPage: true });
  const h = harness();
  const final = await b.runBackup(b.newBackup("me", 200000), { ...api, ...h, wait: noWait });
  assert.equal(final.status, "done");
  assert.equal(final.saved, 200);
  const check = await b.verifyBackup(batches(h));
  assert.equal(check.ok, true);
  assert.equal(check.rows, 200);
});

test("malformed responses are retried, never read as the end of the history", async () => {
  for (const bad of [{}, { recenttracks: { track: [track(1, 5)] } }, { recenttracks: { track: [{ name: "x" }], "@attr": { total: "1", totalPages: "1" } } }]) {
    const api = fakeApi(history(10));
    const h = harness();
    let n = 0;
    const fetchPage = async (page, opts) => (++n <= 7 ? bad : api.fetchPage(page, opts));
    const st = await b.runBackup(b.newBackup("me", 200000), { fetchPage, ...h, wait: noWait });
    assert.equal(st.status, "error");
    assert.match(st.error, /unexpected Last.fm response/);
    assert.equal(h.db.size, 0);
    const resumed = await b.runBackup(st, { fetchPage, ...h, wait: noWait });
    assert.equal(resumed.status, "done");
    assert.equal(resumed.saved, 10);
  }
});

test("verifyBackup compares the backup with Last.fm's own count", async () => {
  const api = fakeApi(history(300));
  const h = harness();
  await b.runBackup(b.newBackup("me", 200000), { ...api, ...h, wait: noWait });
  const all = batches(h);
  assert.equal((await b.verifyBackup(all)).ok, true);
  const short = all.map((x) => ({ ...x, meta: { ...x.meta, total: 301 } }));
  const r = await b.verifyBackup(short);
  assert.equal(r.ok, false);
  assert.match(r.problems.join("\n"), /Last.fm reported 301 scrobbles, the backup has 300/);
  const more = all.map((x) => ({ ...x, meta: { ...x.meta, total: 299 } }));
  const r2 = await b.verifyBackup(more);
  assert.equal(r2.ok, true);
  assert.match(r2.warnings.join("\n"), /Last.fm reported 299/);
});
