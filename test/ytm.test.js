import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { authorizationHeader, clientVersion, fetchHistory, parseDuration, parseHistory, YtmError } from "../extension/lib/ytm.js";
import { item, response, shelf } from "./fixtures/history.js";

const sha1 = (s) => createHash("sha1").update(s).digest("hex");

const sample = response([
  shelf("Today", [
    item({ videoId: "s1", title: "Song One", artists: ["Artist A", "Artist B"], album: "Album X", duration: "3:45" }),
    item({ videoId: "v1", title: "Clip (Official Video)", type: "MUSIC_VIDEO_TYPE_OMV", plainArtist: "Video Artist", duration: "4:01" }),
  ]),
  shelf("Yesterday", [
    item({ videoId: "u1", title: "Someone - Thing", type: "MUSIC_VIDEO_TYPE_UGC", channel: "Uploader", duration: "1:02:03" }),
    item({ videoId: "d1", title: "Song deleted" }),
  ]),
]);

test("parseHistory extracts entries with section as 'played'", () => {
  const out = parseHistory(sample);
  assert.deepEqual(out.map((e) => [e.videoId, e.played]), [["s1", "Today"], ["v1", "Today"], ["u1", "Yesterday"]]);
  assert.deepEqual(out[0], {
    videoId: "s1", title: "Song One", artists: [{ name: "Artist A" }, { name: "Artist B" }],
    durationSeconds: 225, videoType: "MUSIC_VIDEO_TYPE_ATV", album: { name: "Album X" }, played: "Today",
  });
});

test("non-clickable artist and user-channel artist", () => {
  const [, video, ugc] = parseHistory(sample);
  assert.deepEqual(video.artists, [{ name: "Video Artist" }]);
  assert.equal(video.videoType, "MUSIC_VIDEO_TYPE_OMV");
  assert.deepEqual(ugc.artists, [{ name: "Uploader" }]); // "1.2M views" is not an artist
  assert.equal(ugc.durationSeconds, 3723);
});

test("notifier shelf (e.g. history paused) raises", () => {
  const r = response([{ musicNotifierShelfRenderer: { title: { runs: [{ text: "Your history is paused" }] } } }]);
  assert.throws(() => parseHistory(r), /history is paused/);
});

test("unexpected response raises", () => {
  assert.throws(() => parseHistory({ responseContext: {} }), YtmError);
});

test("parseDuration", () => {
  assert.equal(parseDuration("3:05"), 185);
  assert.equal(parseDuration("1:00:00"), 3600);
  assert.equal(parseDuration("abc"), null);
  assert.equal(parseDuration(undefined), null);
});

test("authorization header matches web client format", async () => {
  const h = await authorizationHeader({ SAPISID: "abc", "__Secure-3PAPISID": "xyz" }, 1700000000);
  const origin = "https://music.youtube.com";
  assert.equal(h, `SAPISIDHASH 1700000000_${sha1(`1700000000 abc ${origin}`)} SAPISID3PHASH 1700000000_${sha1(`1700000000 xyz ${origin}`)}`);
});

test("authorization header without cookies -> not signed in", async () => {
  await assert.rejects(authorizationHeader({}, 1), /Not signed in/);
});

test("clientVersion", () => assert.equal(clientVersion(new Date("2026-11-06T10:00:00Z")), "1.20261106.01.00"));

test("fetchHistory sends signed InnerTube request and parses result", async () => {
  let req;
  const fetchFn = async (url, init) => { req = { url, init }; return { ok: true, status: 200, json: async () => sample }; };
  const out = await fetchHistory({ cookies: { SAPISID: "abc" }, fetchFn, now: new Date("2026-11-06T00:00:00Z") });
  assert.equal(out.length, 3);
  assert.match(req.url, /^https:\/\/music\.youtube\.com\/youtubei\/v1\/browse/);
  assert.equal(req.init.credentials, "include");
  assert.match(req.init.headers.Authorization, /^SAPISIDHASH \d+_[0-9a-f]{40}$/);
  const body = JSON.parse(req.init.body);
  assert.equal(body.browseId, "FEmusic_history");
  assert.equal(body.context.client.clientName, "WEB_REMIX");
});

test("fetchHistory HTTP error is descriptive", async () => {
  const fetchFn = async () => ({ ok: false, status: 401, json: async () => ({ error: { message: "Unauthorized" } }) });
  await assert.rejects(fetchHistory({ cookies: { SAPISID: "a" }, fetchFn }), /HTTP 401: Unauthorized.*signed in/);
});
