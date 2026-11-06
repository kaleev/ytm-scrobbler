import { test } from "node:test";
import assert from "node:assert/strict";
import { DAY, RETRY_AFTER_FAILURE, isDue, runOnce } from "../extension/lib/runner.js";

const song = (videoId, title = videoId) => ({
  videoId, title, artists: [{ name: "A" }], durationSeconds: 200, videoType: "MUSIC_VIDEO_TYPE_ATV", played: "Today",
});
const NOW = 1_000_000_000;

function deps(history, scrobbleImpl) {
  const calls = [];
  return {
    calls,
    fetchHistory: async () => history,
    scrobble: async (tracks) => { calls.push(tracks); return scrobbleImpl ? scrobbleImpl(tracks) : { accepted: tracks.length, ignored: 0 }; },
  };
}

test("isDue: first time, daily, and faster retry after failure", () => {
  assert.equal(isDue({}, NOW), true);
  assert.equal(isDue({ lastAttemptAt: NOW - DAY + 60 }, NOW), false);
  assert.equal(isDue({ lastAttemptAt: NOW - DAY }, NOW), true);
  assert.equal(isDue({ lastAttemptAt: NOW - RETRY_AFTER_FAILURE, lastError: "x" }, NOW), true);
  assert.equal(isDue({ lastAttemptAt: NOW - 60, lastError: "x" }, NOW), false);
});

test("first run only snapshots", async () => {
  const d = deps([song("a"), song("b")]);
  const r = await runOnce({}, NOW, d);
  assert.deepEqual(r.state.snapshot, ["a", "b"]);
  assert.equal(r.state.trackingSince, NOW);
  assert.equal(r.scrobbled, 0);
  assert.equal(d.calls.length, 0);
  assert.match(r.message, /First run/);
});

test("scrobbles new plays and advances snapshot", async () => {
  const d = deps([song("x", "New"), song("a"), song("b")]);
  const r = await runOnce({ snapshot: ["a", "b"], lastCheck: NOW - 3600, recent: ["A — old"] }, NOW, d);
  assert.deepEqual(d.calls[0].map((t) => t.track), ["New"]);
  assert.deepEqual(r.state.snapshot, ["x", "a", "b"]);
  assert.deepEqual(r.state.recent, ["A — old", "A — New"]);
  assert.equal(r.state.lastCheck, NOW);
  assert.equal(r.message, "Scrobbled 1 track");
});

test("nothing new -> no Last.fm call", async () => {
  const d = deps([song("a")]);
  const r = await runOnce({ snapshot: ["a"], lastCheck: NOW - 60 }, NOW, d);
  assert.equal(d.calls.length, 0);
  assert.equal(r.message, "Scrobbled 0 tracks");
});

test("Last.fm failure propagates and leaves state untouched for retry", async () => {
  const d = deps([song("x"), song("a")], () => { throw new Error("Last.fm down"); });
  const state = { snapshot: ["a"], lastCheck: NOW - 60 };
  await assert.rejects(runOnce(state, NOW, d), /Last.fm down/);
  assert.deepEqual(state.snapshot, ["a"]);
});

test("empty history keeps the old snapshot", async () => {
  const r = await runOnce({ snapshot: ["a"] }, NOW, deps([]));
  assert.deepEqual(r.state.snapshot, ["a"]);
});

test("long gap: everything scrobbled within Last.fm's 14-day window", async () => {
  const history = Array.from({ length: 150 }, (_, i) => song(`n${i}`));
  const d = deps([...history, song("a")]);
  await runOnce({ snapshot: ["a"], lastCheck: NOW - 40 * DAY }, NOW, d);
  const ts = d.calls[0].map((t) => t.timestamp);
  assert.equal(ts.length, 150);
  assert.ok(Math.min(...ts) >= NOW - 14 * DAY);
});

test("ignored and skipped counts in message", async () => {
  const short = { ...song("s"), durationSeconds: 5 };
  const d = deps([song("x"), song("y"), short, song("a")], (t) => ({ accepted: t.length - 1, ignored: 1 }));
  const r = await runOnce({ snapshot: ["a"], lastCheck: NOW - 3600 }, NOW, d);
  assert.equal(r.message, "Scrobbled 1 track (1 ignored by Last.fm), skipped 1 non-music/too-short");
});
