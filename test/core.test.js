import { test } from "node:test";
import assert from "node:assert/strict";
import {
  FALLBACK_LIMIT, MAX_AGE, assignWindowTimestamps, dayStart, findNewPlays, labelWindow, toTrack,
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

// ---------- labelWindow (YouTube Music section labels) ----------

// Tuesday 2026-11-10, 15:00 local time
const NOW = dayStart("2026-11-10") + 15 * 3600;

test("Today / Yesterday map to local days", () => {
  assert.deepEqual(labelWindow("Today", NOW), [dayStart("2026-11-10"), NOW]);
  assert.deepEqual(labelWindow("Yesterday", NOW), [dayStart("2026-11-09"), dayStart("2026-11-10") - 1]);
});
test("weekday names map to that day within the last week", () => {
  assert.deepEqual(labelWindow("Saturday", NOW), [dayStart("2026-11-07"), dayStart("2026-11-08") - 1]);
  // Tuesday itself would be today, so "Tuesday" means a week ago
  assert.deepEqual(labelWindow("Tuesday", NOW), [dayStart("2026-11-03"), dayStart("2026-11-04") - 1]);
});
test("This week / Last week are ranges; unknown labels are null", () => {
  assert.deepEqual(labelWindow("This week", NOW), [dayStart("2026-11-04"), dayStart("2026-11-09") - 1]);
  assert.deepEqual(labelWindow("Last week", NOW), [dayStart("2026-10-28"), dayStart("2026-11-04") - 1]);
  assert.equal(labelWindow("October", NOW), null);
  assert.equal(labelWindow(undefined, NOW), null);
});

// ---------- assignWindowTimestamps ----------

const ts = (list) => list.map((t) => t.timestamp);

test("empty", () => assert.deepEqual(assignWindowTimestamps([], NOW, null), []));

test("plays are spread over their window, not piled up at 'now'", () => {
  const today = labelWindow("Today", NOW);
  const out = ts(assignWindowTimestamps([{ window: today }, { window: today }, { window: today }], NOW, null));
  const span = NOW - today[0];
  assert.deepEqual(out, [NOW - span / 4, NOW - span / 2, NOW - (3 * span) / 4].map(Math.round));
});

test("within a window, plays go after the previous check", () => {
  const lastCheck = NOW - 3 * 3600;
  const out = ts(assignWindowTimestamps([{ window: labelWindow("Today", NOW) }, { window: labelWindow("Today", NOW) }], NOW, lastCheck));
  assert.ok(out.every((t) => t > lastCheck && t < NOW));
});

test("each play stays on its own day", () => {
  const plays = [
    { track: "today", window: labelWindow("Today", NOW) },
    { track: "yesterday", window: labelWindow("Yesterday", NOW) },
    { track: "saturday", window: labelWindow("Saturday", NOW) },
  ];
  const out = assignWindowTimestamps(plays, NOW, dayStart("2026-11-01"));
  const day = (t) => new Date(t.timestamp * 1000).getDate();
  assert.deepEqual(out.map(day), [10, 9, 7]);
  assert.ok(out.every((t) => !("window" in t)));
});

test("unknown window -> anywhere since the previous check", () => {
  const lastCheck = NOW - 10 * 3600;
  const out = ts(assignWindowTimestamps([{}, {}], NOW, lastCheck));
  assert.ok(out.every((t) => t > lastCheck && t < NOW));
});

test("strictly decreasing in history order, never in the future", () => {
  const w = [NOW - 100, NOW - 90];
  const out = ts(assignWindowTimestamps(Array.from({ length: 50 }, () => ({ window: w })), NOW, null));
  assert.ok(out.every((t, i) => i === 0 || out[i - 1] > t));
  assert.ok(out[0] <= NOW);
});

test("plays older than Last.fm's 14-day limit are shifted forward, none dropped", () => {
  const lastCheck = NOW - 30 * 86400; // browser not opened for a month
  const out = ts(assignWindowTimestamps(Array.from({ length: 300 }, () => ({})), NOW, lastCheck));
  assert.equal(out.length, 300);
  assert.ok(out.every((t) => t >= NOW - MAX_AGE && t < NOW));
});

test("original fields kept", () => {
  const [t] = assignWindowTimestamps([{ artist: "A", track: "T", window: labelWindow("Today", NOW) }], NOW, null);
  assert.equal(t.artist, "A");
  assert.equal(t.track, "T");
});
