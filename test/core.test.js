import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_DURATION, FALLBACK_LIMIT, MAX_AGE, assignTimestamps, findNewPlays, toTrack,
} from "../extension/lib/core.js";

const h = (...ids) => ids.map((videoId) => ({ videoId, played: "Today" }));
const ids = (list) => list.map((x) => x.videoId);

// ---------- findNewPlays ----------

test("first run returns nothing", () => assert.deepEqual(findNewPlays(null, h("a", "b")), []));
test("empty history returns nothing", () => assert.deepEqual(findNewPlays(["a"], []), []));
test("no change", () => assert.deepEqual(findNewPlays(["a", "b", "c"], h("a", "b", "c")), []));
test("new plays on top", () => assert.deepEqual(ids(findNewPlays(["a", "b", "c"], h("x", "y", "a", "b", "c"))), ["x", "y"]));
test("replayed song moves to top", () => assert.deepEqual(ids(findNewPlays(["a", "b", "c", "d"], h("b", "a", "c", "d"))), ["b"]));
test("old tail drops off", () => assert.deepEqual(ids(findNewPlays(["a", "b", "c", "d"], h("x", "a", "b", "c"))), ["x"]));
test("tolerates a vanished entry", () => assert.deepEqual(ids(findNewPlays(["a", "gone", "b", "c"], h("x", "a", "b", "c"))), ["x"]));
test("entries without videoId ignored", () => {
  assert.deepEqual(ids(findNewPlays(["a", "b"], [{ title: "no id" }, ...h("x", "a", "b")])), ["x"]);
});
test("fallback when unalignable takes all unseen entries", () => {
  const curr = [...h("n1"), { videoId: "p1", played: "Last week" }, { videoId: "n2", played: "Last week" }];
  assert.deepEqual(ids(findNewPlays(["p1x", "p2", "p3"], curr)), ["n1", "p1", "n2"]);
});
test("fallback skips already-seen ids", () => {
  const curr = h("n1", "q", "n2");
  assert.deepEqual(ids(findNewPlays(["q", "zz1", "zz2", "zz3"], curr)), ["n1", "n2"]);
});
test("fallback is capped", () => {
  const curr = h(...Array.from({ length: FALLBACK_LIMIT + 20 }, (_, i) => `n${i}`));
  assert.equal(findNewPlays(["zzz"], curr).length, FALLBACK_LIMIT);
});

// ---------- toTrack ----------

const song = (kw = {}) => ({
  videoId: "v1", title: "Song", artists: [{ name: "Artist" }, { name: "Feat" }],
  album: { name: "Album" }, durationSeconds: 200, videoType: "MUSIC_VIDEO_TYPE_ATV", ...kw,
});

test("plain song", () => {
  assert.deepEqual(toTrack(song()), { artist: "Artist", track: "Song", videoId: "v1", album: "Album", duration: 200 });
});
test("podcast skipped", () => assert.equal(toTrack(song({ videoType: "MUSIC_VIDEO_TYPE_PODCAST_EPISODE" })), null));
test("missing title or artist skipped", () => {
  assert.equal(toTrack(song({ title: "" })), null);
  assert.equal(toTrack(song({ artists: [] })), null);
});
test("too short skipped", () => assert.equal(toTrack(song({ durationSeconds: 10 })), null));
test("video title noise removed", () => {
  assert.equal(toTrack(song({ title: "Song (Official Music Video)", videoType: "MUSIC_VIDEO_TYPE_OMV" })).track, "Song");
});
test("song title not cleaned", () => assert.equal(toTrack(song({ title: "Song (Video)" })).track, "Song (Video)"));
test("UGC 'Artist - Title' split", () => {
  const t = toTrack(song({ title: "Real Artist - Real Song [HD]", videoType: "MUSIC_VIDEO_TYPE_UGC", artists: [{ name: "Channel" }] }));
  assert.deepEqual([t.artist, t.track], ["Real Artist", "Real Song"]);
});
test("no album, no duration", () => {
  const t = toTrack(song({ album: null, durationSeconds: null }));
  assert.ok(!("album" in t) && !("duration" in t));
});

// ---------- assignTimestamps ----------

test("empty", () => assert.deepEqual(assignTimestamps([], 1000, null), []));
test("stacked back-to-back", () => {
  const out = assignTimestamps([{ duration: 100 }, { duration: 200 }, {}], 10_000, 0);
  assert.deepEqual(out.map((t) => t.timestamp), [9_900, 9_700, 9_700 - DEFAULT_DURATION]);
});
test("squeezed into interval since last check", () => {
  const ts = assignTimestamps(Array(4).fill({ duration: 300 }), 1_000, 500).map((t) => t.timestamp);
  assert.ok(ts.every((t) => t > 500 && t < 1_000));
});
test("strictly decreasing", () => {
  const ts = assignTimestamps(Array(50).fill({ duration: 1 }), 1_000, 990).map((t) => t.timestamp);
  assert.ok(ts.every((t, i) => i === 0 || ts[i - 1] > t));
});
test("plays older than Last.fm's 14-day limit are shifted forward, none dropped", () => {
  const now = 100 * 86400;
  const lastCheck = now - 30 * 86400; // browser not opened for a month
  const tracks = Array.from({ length: 300 }, (_, i) => ({ track: `t${i}`, duration: 200 }));
  const out = assignTimestamps(tracks, now, lastCheck);
  assert.equal(out.length, 300);
  assert.ok(out.every((t) => t.timestamp >= now - MAX_AGE && t.timestamp < now));
});
test("original fields kept", () => {
  const [t] = assignTimestamps([{ artist: "A", track: "T", duration: 60 }], 1_000, 0);
  assert.equal(t.artist, "A");
  assert.equal(t.track, "T");
});
