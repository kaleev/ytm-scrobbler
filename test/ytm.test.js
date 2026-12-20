import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { authorizationHeader, clientVersion, fetchAccount, originRule, fetchHistory, parseAccount, parseDuration, parseHistory } from "../extension/lib/ytm.js";
import { AuthError } from "../extension/lib/errors.js";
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

test("response without history (signed out) is a login error", () => {
  assert.throws(() => parseHistory({ responseContext: {} }), AuthError);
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

test("authorization header without cookies -> login error", async () => {
  await assert.rejects(authorizationHeader({}, 1), (e) => e instanceof AuthError && /Not signed in/.test(e.message));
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

test("fetchHistory 401/403 is a login error", async () => {
  const fetchFn = async () => ({ ok: false, status: 401, json: async () => ({}) });
  await assert.rejects(fetchHistory({ cookies: { SAPISID: "a" }, fetchFn }), (e) => e instanceof AuthError && /expired/.test(e.message));
});

test("fetchHistory other HTTP errors are not login errors", async () => {
  const fetchFn = async () => ({ ok: false, status: 500, json: async () => ({ error: { message: "Backend" } }) });
  await assert.rejects(fetchHistory({ cookies: { SAPISID: "a" }, fetchFn }), (e) => !(e instanceof AuthError) && /HTTP 500: Backend/.test(e.message));
});

const accountMenu = (header) => ({
  actions: [{ openPopupAction: { popup: { multiPageMenuRenderer: { header: { activeAccountHeaderRenderer: header } } } } }],
});

test("parseAccount prefers the channel handle, then the account name", () => {
  assert.equal(parseAccount(accountMenu({ accountName: { runs: [{ text: "Me" }] }, channelHandle: { runs: [{ text: "@me" }] } })), "@me");
  assert.equal(parseAccount(accountMenu({ accountName: { runs: [{ text: "Me" }] } })), "Me");
  assert.throws(() => parseAccount({}), /Could not identify/);
});

test("fetchAccount asks the account menu endpoint", async () => {
  let url;
  const fetchFn = async (u) => { url = u; return { ok: true, status: 200, json: async () => accountMenu({ accountName: { runs: [{ text: "Me" }] } }) }; };
  assert.equal(await fetchAccount({ cookies: { SAPISID: "a" }, fetchFn }), "Me");
  assert.match(url, /^https:\/\/music\.youtube\.com\/youtubei\/v1\/account\/account_menu/);
});

test("originRule only rewrites this extension's own InnerTube requests", () => {
  const r = originRule(1, "abcdefghijklmnop", -1);
  assert.deepEqual(r.condition.initiatorDomains, ["abcdefghijklmnop"]);
  assert.deepEqual(r.condition.tabIds, [-1]);
  assert.equal(r.condition.urlFilter, "||music.youtube.com/youtubei/");
  assert.deepEqual(r.action.requestHeaders.map((h) => [h.header, h.value]),
    [["origin", "https://music.youtube.com"], ["referer", "https://music.youtube.com/"]]);
});
