import { test } from "node:test";
import assert from "node:assert/strict";
import { DAY, RETRY_AFTER_FAILURE, isDue, migrateState, runAll, yandexAdapter, ytmAdapter } from "../extension/lib/runner.js";
import { AuthError } from "../extension/lib/errors.js";
import { LastfmError } from "../extension/lib/lastfm.js";
import { dayStart } from "../extension/lib/core.js";

const NOW = dayStart("2026-11-09") + 15 * 3600;
const TODAY = "2026-11-09";

const ysong = (videoId, title = videoId) => ({
  videoId, title, artists: [{ name: "A" }], durationSeconds: 200, videoType: "MUSIC_VIDEO_TYPE_ATV", played: "Today",
});
const yaEntry = (id, date = TODAY, model = { id, title: `Y${id}`, artists: [{ name: "B" }], albums: [{ title: "Al" }], durationMs: 180_000 }) => ({
  key: id, trackId: id, date, model,
});

function ytm({ history = [], connected = true, error, account } = {}) {
  return ytmAdapter({
    connected: async () => connected,
    account: account === undefined ? undefined : async () => account,
    fetchHistory: async () => { if (error) throw error; return history; },
  });
}
function ya({ entries = [], connected = true, error, models = new Map() } = {}) {
  const calls = { fetchTracks: [] };
  const a = yandexAdapter({
    connected: async () => connected,
    fetchHistory: async () => { if (error) throw error; return entries; },
    fetchTracks: async (ids) => { calls.fetchTracks.push(ids); return models; },
  });
  a.calls = calls;
  return a;
}
function lfm(impl) {
  const calls = [];
  const fn = async (tracks, onBatch) => {
    calls.push(tracks);
    return impl ? impl(tracks, onBatch) : { accepted: tracks.length, ignored: 0 };
  };
  fn.calls = calls;
  return fn;
}

// ---------- scheduling ----------

test("isDue: first time, daily, faster retry after a transient failure", () => {
  assert.equal(isDue({}, NOW), true);
  assert.equal(isDue({ lastAttemptAt: NOW - DAY + 60 }, NOW), false);
  assert.equal(isDue({ lastAttemptAt: NOW - DAY }, NOW), true);
  assert.equal(isDue({ lastAttemptAt: NOW - RETRY_AFTER_FAILURE, lastError: "x" }, NOW), true);
  assert.equal(isDue({ lastAttemptAt: NOW - 60, lastError: "x" }, NOW), false);
});

// ---------- migration ----------

test("old single-service state moves into services.ytm", () => {
  const old = { snapshot: ["a"], lastCheck: 5, trackingSince: 4, recent: ["A — x"], lastRunAt: 5 };
  assert.deepEqual(migrateState(old), {
    recent: ["A — x"], lastRunAt: 5,
    services: { ytm: { snapshot: ["a"], lastCheck: 5, trackingSince: 4, everConnected: true } },
  });
  const fresh = { services: { ytm: {} } };
  assert.equal(migrateState(fresh), fresh);
  assert.deepEqual(migrateState(undefined), {});
});

test("migrated YouTube snapshot is used (no second first-run)", async () => {
  const scrobble = lfm();
  const r = await runAll({ snapshot: ["a"], lastCheck: NOW - 3600 }, NOW, [ytm({ history: [ysong("x"), ysong("a")] })], scrobble);
  assert.deepEqual(scrobble.calls[0].map((t) => t.track), ["x"]);
  assert.deepEqual(r.state.services.ytm.snapshot, ["x", "a"]);
});

// ---------- per service ----------

test("first run of each service only snapshots", async () => {
  const scrobble = lfm();
  const r = await runAll({}, NOW, [ytm({ history: [ysong("a")] }), ya({ entries: [yaEntry("1")] })], scrobble);
  assert.equal(scrobble.calls.length, 0);
  assert.deepEqual(r.state.services.ytm.snapshot, ["a"]);
  assert.deepEqual(r.state.services.yandex.snapshot.counts, { [`${TODAY}|1`]: 1 });
  assert.ok(r.results.every((x) => x.status === "ok" && /first run/.test(x.message)));
  assert.equal(r.state.services.yandex.everConnected, true);
});

test("both services scrobble new plays independently", async () => {
  const state = {
    services: {
      ytm: { snapshot: ["a"], lastCheck: NOW - 3600, everConnected: true },
      yandex: { snapshot: { counts: { [`${TODAY}|1`]: 1 }, oldestDate: TODAY }, lastCheck: NOW - 3600, everConnected: true },
    },
  };
  const scrobble = lfm();
  const r = await runAll(state, NOW, [
    ytm({ history: [ysong("x", "YT new"), ysong("a")] }),
    ya({ entries: [yaEntry("2"), yaEntry("1")] }),
  ], scrobble);
  assert.deepEqual(scrobble.calls.map((c) => c.map((t) => t.track)), [["YT new"], ["Y2"]]);
  assert.deepEqual(r.state.recent, [{ source: "ytm", text: "A — YT new" }, { source: "yandex", text: "B — Y2" }]);
  assert.match(r.message, /YouTube Music: scrobbled 1 track\nYandex Music: scrobbled 1 track/);
  assert.equal(r.state.lastRunAt, NOW);
});

test("Yandex plays without full model are fetched by id", async () => {
  const state = { services: { yandex: { snapshot: { counts: {}, oldestDate: TODAY }, lastCheck: NOW - 60, everConnected: true } } };
  const adapter = ya({
    entries: [yaEntry("7", TODAY, null)],
    models: new Map([["7", { id: "7", title: "Fetched", artists: [{ name: "C" }], durationMs: 100_000 }]]),
  });
  const scrobble = lfm();
  await runAll(state, NOW, [adapter], scrobble);
  assert.deepEqual(adapter.calls.fetchTracks, [["7"]]);
  assert.equal(scrobble.calls[0][0].track, "Fetched");
});

// ---------- availability & login expiry ----------

test("a never-connected service is skipped silently; the other still runs", async () => {
  const scrobble = lfm();
  const r = await runAll({ services: { ytm: { snapshot: ["a"], lastCheck: NOW - 60, everConnected: true } } }, NOW, [
    ytm({ history: [ysong("x"), ysong("a")] }),
    ya({ connected: false }),
  ], scrobble);
  assert.equal(scrobble.calls.length, 1);
  assert.deepEqual(r.results.map((x) => x.id), ["ytm"]);
  assert.deepEqual(r.newlyExpired, []);
});

test("nothing connected at all -> helpful message, no errors", async () => {
  const r = await runAll({}, NOW, [ytm({ connected: false }), ya({ connected: false })], lfm());
  assert.deepEqual(r.results, []);
  assert.match(r.message, /Sign in to YouTube Music or connect Yandex Music/);
  assert.equal(r.state.lastError, null);
});

test("signed out of a service that worked before -> auth status, notified once", async () => {
  const state = { services: { ytm: { snapshot: ["a"], everConnected: true, status: "ok" } } };
  const r1 = await runAll(state, NOW, [ytm({ connected: false })], lfm());
  assert.equal(r1.state.services.ytm.status, "auth");
  assert.deepEqual(r1.newlyExpired, ["ytm"]);
  assert.deepEqual(r1.state.services.ytm.snapshot, ["a"]); // snapshot kept for when they sign in again
  const r2 = await runAll(r1.state, NOW + DAY, [ytm({ connected: false })], lfm());
  assert.deepEqual(r2.newlyExpired, []); // not notified again
});

test("token rejected (AuthError) after working before -> notified", async () => {
  const state = { services: { yandex: { snapshot: { counts: {}, oldestDate: TODAY }, everConnected: true, status: "ok" } } };
  const r = await runAll(state, NOW, [ya({ error: new AuthError("Yandex Music login expired") })], lfm());
  assert.equal(r.state.services.yandex.status, "auth");
  assert.deepEqual(r.newlyExpired, ["yandex"]);
  assert.equal(r.state.lastError, null); // login problems don't trigger the fast retry
});

test("login failing on a service that never worked is reported but not notified", async () => {
  const r = await runAll({}, NOW, [ya({ error: new AuthError("bad token") })], lfm());
  assert.equal(r.state.services.yandex.status, "auth");
  assert.deepEqual(r.newlyExpired, []);
});

test("recovering after re-login resets the notification", async () => {
  const state = { services: { ytm: { snapshot: ["a"], lastCheck: NOW - 60, everConnected: true, status: "auth" } } };
  const r = await runAll(state, NOW, [ytm({ history: [ysong("a")] })], lfm());
  assert.equal(r.state.services.ytm.status, "ok");
  const r2 = await runAll(r.state, NOW + DAY, [ytm({ connected: false })], lfm());
  assert.deepEqual(r2.newlyExpired, ["ytm"]);
});

// ---------- failures ----------

test("transient failure in one service doesn't block the other and triggers a retry", async () => {
  const state = { services: { ytm: { snapshot: ["a"], lastCheck: NOW - 60, everConnected: true } } };
  const scrobble = lfm();
  const r = await runAll(state, NOW, [
    ytm({ history: [ysong("x"), ysong("a")] }),
    ya({ error: new Error("network down") }),
  ], scrobble);
  assert.equal(scrobble.calls.length, 1);
  assert.equal(r.state.services.yandex.status, "error");
  assert.match(r.state.lastError, /Yandex Music: network down/);
});

test("Last.fm failure keeps the plays in the outbox and resends them next run", async () => {
  const state = { services: { ytm: { snapshot: ["a"], lastCheck: NOW - 60, everConnected: true } } };
  const history = [ysong("x"), ysong("a")];
  const saves = [];
  const r = await runAll(state, NOW, [ytm({ history })], lfm(() => { throw new Error("Last.fm down"); }),
    { save: async (s) => saves.push(s) });
  const svc = r.state.services.ytm;
  assert.equal(svc.status, "error");
  assert.deepEqual(svc.snapshot, ["x", "a"]);
  assert.deepEqual(svc.outbox.map((t) => t.track), ["x"]);
  // the outbox was saved before anything was sent
  assert.deepEqual(saves[0].services.ytm.outbox.map((t) => t.track), ["x"]);

  const scrobble = lfm();
  const checked = [];
  const r2 = await runAll(r.state, NOW + 3600, [ytm({ history })], scrobble,
    { scrobbledAt: async (ts) => { checked.push(ts); return new Set(); } });
  assert.deepEqual(scrobble.calls.map((c) => c.map((t) => t.track)), [["x"]]);
  assert.deepEqual(checked[0].map((t) => t.timestamp), svc.outbox.map((t) => t.timestamp)); // same timestamps
  assert.deepEqual(r2.state.services.ytm.outbox, []);
  assert.equal(r2.state.services.ytm.status, "ok");
  assert.match(r2.results[0].message, /scrobbled 1 track$/);
});

test("partial batch failure: acknowledged batches are never resent", async () => {
  const state = { services: { ytm: { snapshot: ["old"], lastCheck: NOW - 60, everConnected: true } } };
  const history = [...Array.from({ length: 120 }, (_, i) => ysong(`v${i}`)), ysong("old")];
  const saves = [];
  const r = await runAll(state, NOW, [ytm({ history })], lfm(async (tracks, onBatch) => {
    await onBatch(50); // first batch acknowledged
    throw new Error("HTTP 503");
  }), { save: async (s) => saves.push(s) });
  const outbox = r.state.services.ytm.outbox;
  assert.equal(outbox.length, 70);
  assert.equal(outbox[0].track, "v50");
  assert.equal(saves.at(-1).services.ytm.outbox.length, 70); // progress saved before the failure
  assert.equal(r.state.recent.length, 30);

  // The batch in flight (v50..v99) partly reached Last.fm; only the rest is resent.
  const have = new Set(outbox.slice(0, 10).map((t) => t.timestamp));
  const scrobble = lfm();
  const checked = [];
  const r2 = await runAll(r.state, NOW + 3600, [ytm({ history })], scrobble,
    { scrobbledAt: async (ts) => { checked.push(ts); return have; } });
  assert.equal(checked[0].length, 50); // only the first batch needs checking
  assert.deepEqual(scrobble.calls[0].map((t) => t.track), outbox.slice(10).map((t) => t.track));
  assert.equal(r2.results[0].scrobbled, 70);
  assert.deepEqual(r2.state.services.ytm.outbox, []);
});

test("a leftover outbox is not resent when it cannot be verified", async () => {
  const outbox = [{ artist: "A", track: "x", timestamp: NOW - 100 }];
  const state = { services: { ytm: { snapshot: ["x"], lastCheck: NOW - 60, everConnected: true, outbox } } };
  const scrobble = lfm();
  const r = await runAll(state, NOW, [ytm({ history: [ysong("x")] })], scrobble,
    { scrobbledAt: async () => { throw new Error("Last.fm down"); } });
  assert.equal(scrobble.calls.length, 0);
  assert.deepEqual(r.state.services.ytm.outbox, outbox);
  assert.equal(r.state.services.ytm.status, "error");
});

test("revoked Last.fm session aborts the run after saving the outbox", async () => {
  const state = { services: { ytm: { snapshot: ["a"], lastCheck: NOW - 60, everConnected: true } } };
  const saves = [];
  await assert.rejects(
    runAll(state, NOW, [ytm({ history: [ysong("x"), ysong("a")] })], lfm(() => { throw new LastfmError("Invalid session", 9); }),
      { save: async (s) => saves.push(s) }),
    (e) => e.code === 9,
  );
  assert.deepEqual(saves.at(-1).services.ytm.outbox.map((t) => t.track), ["x"]);
  assert.deepEqual(saves.at(-1).services.ytm.snapshot, ["x", "a"]);
});

// ---------- YouTube specifics ----------

test("YouTube: plays get the day from their history section, not the run time", async () => {
  const state = { services: { ytm: { snapshot: ["a"], lastCheck: NOW - 3 * DAY, everConnected: true } } };
  const scrobble = lfm();
  await runAll(state, NOW, [ytm({ history: [ysong("t"), { ...ysong("y"), played: "Yesterday" }, ysong("a")] })], scrobble);
  const [today, yesterday] = scrobble.calls[0].map((t) => t.timestamp);
  assert.ok(today >= dayStart(TODAY) && today < NOW - 60);
  assert.ok(yesterday >= dayStart("2026-11-08") && yesterday < dayStart(TODAY));
});

test("YouTube: long gap -> everything scrobbled within Last.fm's 14-day window", async () => {
  const history = Array.from({ length: 150 }, (_, i) => ysong(`n${i}`));
  const scrobble = lfm();
  await runAll({ services: { ytm: { snapshot: ["a"], lastCheck: NOW - 40 * DAY, everConnected: true } } }, NOW,
    [ytm({ history: [...history, ysong("a")] })], scrobble);
  const ts = scrobble.calls[0].map((t) => t.timestamp);
  assert.equal(ts.length, 150);
  assert.ok(Math.min(...ts) >= NOW - 14 * DAY);
});

test("ignored and skipped counts in message", async () => {
  const short = { ...ysong("s"), durationSeconds: 5 };
  const r = await runAll({ services: { ytm: { snapshot: ["a"], lastCheck: NOW - 3600, everConnected: true } } }, NOW,
    [ytm({ history: [ysong("x"), ysong("y"), short, ysong("a")] })], lfm((t) => ({ accepted: t.length - 1, ignored: 1 })));
  assert.equal(r.results[0].message, "scrobbled 1 track (1 ignored by Last.fm), skipped 1 non-music/too-short");
});

test("empty history keeps the old snapshot", async () => {
  const r = await runAll({ services: { ytm: { snapshot: ["a"], everConnected: true } } }, NOW, [ytm({ history: [] })], lfm());
  assert.deepEqual(r.state.services.ytm.snapshot, ["a"]);
});

// ---------- accounts ----------

test("another music account signed in -> fresh snapshot, not its whole history", async () => {
  const state = { services: { ytm: { snapshot: ["a"], lastCheck: NOW - 60, everConnected: true, account: "@me" } } };
  const scrobble = lfm();
  const r = await runAll(state, NOW, [ytm({ history: [ysong("y1"), ysong("y2")], account: "@other" })], scrobble);
  assert.equal(scrobble.calls.length, 0);
  const svc = r.state.services.ytm;
  assert.deepEqual(svc.snapshot, ["y1", "y2"]);
  assert.equal(svc.account, "@other");
  assert.equal(svc.trackingSince, NOW);
  assert.match(r.results[0].message, /^switched to another account — first run/);
});

test("same music account keeps its snapshot; an old state adopts the account", async () => {
  for (const account of ["@me", undefined]) {
    const state = { services: { ytm: { snapshot: ["a"], lastCheck: NOW - 60, everConnected: true, account } } };
    const scrobble = lfm();
    const r = await runAll(state, NOW, [ytm({ history: [ysong("x"), ysong("a")], account: "@me" })], scrobble);
    assert.deepEqual(scrobble.calls[0].map((t) => t.track), ["x"]);
    assert.equal(r.state.services.ytm.account, "@me");
  }
});

test("unidentified music account -> error, snapshot untouched", async () => {
  const state = { services: { ytm: { snapshot: ["a"], lastCheck: NOW - 60, everConnected: true, account: "@me" } } };
  const scrobble = lfm();
  const r = await runAll(state, NOW, [ytm({ history: [ysong("x"), ysong("a")], account: null })], scrobble);
  assert.equal(scrobble.calls.length, 0);
  assert.equal(r.state.services.ytm.status, "error");
  assert.deepEqual(r.state.services.ytm.snapshot, ["a"]);
});

test("plays waiting for one Last.fm user are not sent to another", async () => {
  const outbox = [{ artist: "A", track: "x", timestamp: NOW - 100 }];
  const state = { lastfmUser: "alice", services: { ytm: { snapshot: ["x"], lastCheck: NOW - 60, everConnected: true, outbox } } };
  const scrobble = lfm();
  const r = await runAll(state, NOW, [ytm({ history: [ysong("x")] })], scrobble,
    { lastfmUser: "Bob", scrobbledAt: async () => new Set() });
  assert.equal(scrobble.calls.length, 0);
  assert.deepEqual(r.state.services.ytm.outbox, []);
  assert.equal(r.state.lastfmUser, "bob");

  // same user (any case) -> outbox is resent
  const r2 = await runAll(state, NOW, [ytm({ history: [ysong("x")] })], scrobble,
    { lastfmUser: "Alice", scrobbledAt: async () => new Set() });
  assert.deepEqual(scrobble.calls[0], outbox);
  assert.deepEqual(r2.state.services.ytm.outbox, []);
});
