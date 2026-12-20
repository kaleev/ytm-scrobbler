import { test } from "node:test";
import assert from "node:assert/strict";
import * as yandex from "../extension/lib/yandex.js";
import { AuthError } from "../extension/lib/errors.js";
import { MAX_AGE, assignDayTimestamps, dayStart, daySnapshot, findNewDayPlays } from "../extension/lib/core.js";

// ---------- fixtures (shape of /music-history, per yandex-music-api models) ----------

export const ytrack = (id, kw = {}) => ({
  id: String(id), title: `Song ${id}`, artists: [{ name: "Artist" }, { name: "Feat" }],
  albums: [{ id: 1, title: "Album", type: null }], durationMs: 200_000, ...kw,
});
const histItem = (trackId, model = ytrack(trackId)) => ({
  type: "track", data: { itemId: { trackId: String(trackId), albumId: "1" }, fullModel: model },
});
export const historyResult = (tabs) => ({
  historyTabs: tabs.map(([date, groups]) => ({
    date,
    items: groups.map((tracks) => ({ context: { type: "album", data: { itemId: { id: "1" } } }, tracks })),
  })),
});
const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });

// ---------- tokens ----------

test("tokenFromRedirect", () => {
  assert.deepEqual(
    yandex.tokenFromRedirect("https://music.yandex.ru/#access_token=y0_ABC&token_type=bearer&expires_in=31535645"),
    { token: "y0_ABC", expiresIn: 31535645 },
  );
  assert.equal(yandex.tokenFromRedirect("https://music.yandex.ru/home"), null);
  assert.equal(yandex.tokenFromRedirect("not a url"), null);
  assert.equal(yandex.tokenFromRedirect(undefined), null);
});

test("tokenFromRedirect only trusts music.yandex.* over https, and checks the state", () => {
  assert.equal(yandex.tokenFromRedirect("https://evil.example/#access_token=y0_ABC"), null);
  assert.equal(yandex.tokenFromRedirect("https://music.yandex.ru.evil.example/#access_token=y0_ABC"), null);
  assert.equal(yandex.tokenFromRedirect("http://music.yandex.ru/#access_token=y0_ABC"), null);
  assert.deepEqual(yandex.tokenFromRedirect("https://music.yandex.ru/#access_token=y0_A&state=s1", { state: "s1" }),
    { token: "y0_A", expiresIn: null });
  for (const url of ["https://music.yandex.ru/#access_token=y0_A&state=other", "https://music.yandex.ru/#access_token=y0_A"]) {
    assert.throws(() => yandex.tokenFromRedirect(url, { state: "s1" }), /didn't match/);
  }
});

test("authorizeUrl carries a fresh random state", () => {
  const a = yandex.newState();
  assert.match(a, /^[0-9a-f]{32}$/);
  assert.notEqual(a, yandex.newState());
  const u = new URL(yandex.authorizeUrl(a));
  assert.equal(u.searchParams.get("state"), a);
  assert.equal(u.searchParams.get("client_id"), yandex.CLIENT_ID);
  assert.equal(u.searchParams.get("response_type"), "token");
});

test("authorize URL uses implicit flow with the Yandex Music client", () => {
  const u = new URL(yandex.AUTHORIZE_URL);
  assert.equal(u.host, "oauth.yandex.ru");
  assert.equal(u.searchParams.get("response_type"), "token");
  assert.equal(u.searchParams.get("client_id"), yandex.CLIENT_ID);
});

// ---------- API ----------

test("fetchHistory sends OAuth header and flattens tabs newest first", async () => {
  let req;
  const result = historyResult([
    ["2026-11-09", [[histItem(3), histItem(2)]]],
    ["2026-11-08", [[histItem(1)], [{ type: "album", data: {} }]]],
  ]);
  const fetchFn = async (url, init) => { req = { url, init }; return json({ result }); };
  const out = await yandex.fetchHistory({ token: "TOK", fetchFn });
  assert.match(req.url, /^https:\/\/api\.music\.yandex\.net\/music-history\?fullModelsCount=\d+$/);
  assert.equal(req.init.headers.Authorization, "OAuth TOK");
  assert.deepEqual(out.map((e) => [e.date, e.trackId]), [["2026-11-09", "3"], ["2026-11-09", "2"], ["2026-11-08", "1"]]);
  assert.equal(out[0].model.title, "Song 3");
});

test("401 is a login error, other failures are not", async () => {
  await assert.rejects(yandex.fetchHistory({ token: "t", fetchFn: async () => json({ error: { name: "session-expired" } }, 401) }), AuthError);
  await assert.rejects(
    yandex.fetchHistory({ token: "t", fetchFn: async () => json({ error: { name: "x" } }, 500) }),
    (e) => !(e instanceof AuthError) && /HTTP 500/.test(e.message),
  );
});

test("accountInfo", async () => {
  const fetchFn = async () => json({ result: { account: { uid: 1, login: "kos", displayName: "Kos" } } });
  assert.deepEqual(await yandex.accountInfo({ token: "t", fetchFn }), { login: "kos", name: "Kos" });
  const anon = async () => json({ result: { account: {} } });
  await assert.rejects(yandex.accountInfo({ token: "t", fetchFn: anon }), AuthError);
});

test("fetchTracks posts ids and maps by id", async () => {
  let body;
  const fetchFn = async (url, init) => { body = new URLSearchParams(init.body); return json({ result: [ytrack(5), ytrack(6)] }); };
  const map = await yandex.fetchTracks(["5", "6"], { token: "t", fetchFn });
  assert.equal(body.get("track-ids"), "5,6");
  assert.equal(map.get("6").title, "Song 6");
});

// ---------- toTrack ----------

test("toTrack: song with version, album, duration", () => {
  assert.deepEqual(yandex.toTrack(ytrack(1, { version: "Remastered" })), {
    artist: "Artist", track: "Song 1 (Remastered)", album: "Album", duration: 200,
  });
});
test("toTrack skips podcasts, audiobooks, short and incomplete tracks", () => {
  assert.equal(yandex.toTrack(ytrack(1, { type: "podcast-episode" })), null);
  assert.equal(yandex.toTrack(ytrack(1, { albums: [{ title: "B", metaType: "audiobook" }] })), null);
  assert.equal(yandex.toTrack(ytrack(1, { durationMs: 10_000 })), null);
  assert.equal(yandex.toTrack(ytrack(1, { artists: [] })), null);
  assert.equal(yandex.toTrack(null), null);
});

// ---------- day snapshot diff ----------

const e = (date, key) => ({ date, key });
const keys = (list) => list.map((x) => `${x.date}|${x.key}`);

test("first run -> nothing new", () => assert.deepEqual(findNewDayPlays(null, [e("2026-11-09", "a")]), []));

test("new tracks and repeated plays on the same day", () => {
  const prev = daySnapshot([e("2026-11-09", "a"), e("2026-11-08", "b")]);
  const curr = [e("2026-11-09", "c"), e("2026-11-09", "a"), e("2026-11-09", "a"), e("2026-11-08", "b")];
  assert.deepEqual(keys(findNewDayPlays(prev, curr)), ["2026-11-09|c", "2026-11-09|a"]);
});

test("same track on a new day is new; days dropping off are ignored", () => {
  const prev = daySnapshot([e("2026-11-08", "a"), e("2026-11-01", "z")]);
  const curr = [e("2026-11-09", "a"), e("2026-11-08", "a")];
  assert.deepEqual(keys(findNewDayPlays(prev, curr)), ["2026-11-09|a"]);
});

test("days older than the previous window are not treated as new", () => {
  const prev = daySnapshot([e("2026-11-09", "a"), e("2026-11-08", "b")]);
  const curr = [e("2026-11-09", "a"), e("2026-11-08", "b"), e("2026-11-01", "old")];
  assert.deepEqual(findNewDayPlays(prev, curr), []);
});

// ---------- day timestamps ----------

test("plays land on their own day, after the last check", () => {
  const d9 = dayStart("2026-11-09");
  const d8 = dayStart("2026-11-08");
  const now = d9 + 15 * 3600;
  const lastCheck = d8 + 20 * 3600;
  const plays = [
    { date: "2026-11-09", track: "t3", duration: 200 },
    { date: "2026-11-09", track: "t2", duration: 200 },
    { date: "2026-11-08", track: "t1", duration: 200 },
  ];
  const out = assignDayTimestamps(plays, now, lastCheck);
  assert.deepEqual(out.map((t) => t.track), ["t3", "t2", "t1"]);
  assert.ok(out[0].timestamp <= now && out[1].timestamp >= d9);
  assert.ok(out[2].timestamp >= lastCheck && out[2].timestamp < d9);
});

test("day timestamps: strictly decreasing, never older than 14 days", () => {
  const now = dayStart("2026-11-09") + 12 * 3600;
  const plays = Array.from({ length: 60 }, (_, i) => ({ date: i < 30 ? "2026-11-09" : "2026-10-01", track: `t${i}`, duration: 200 }));
  const ts = assignDayTimestamps(plays, now, null).map((t) => t.timestamp);
  assert.equal(ts.length, 60);
  assert.ok(ts.every((t, i) => i === 0 || ts[i - 1] > t));
  assert.ok(Math.min(...ts) >= now - MAX_AGE);
});
