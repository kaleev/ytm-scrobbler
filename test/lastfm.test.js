import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { md5 } from "../extension/lib/md5.js";
import * as lastfm from "../extension/lib/lastfm.js";

const nodeMd5 = (s) => createHash("md5").update(s, "utf8").digest("hex");

test("md5 matches node crypto", () => {
  for (const s of ["", "a", "abc", "The quick brown fox jumps over the lazy dog", "x".repeat(55), "x".repeat(56),
    "x".repeat(64), "x".repeat(1000), "Björk — Jóga 日本語 🎵"]) {
    assert.equal(md5(s), nodeMd5(s), JSON.stringify(s.slice(0, 20)));
  }
});

test("sign sorts keys and excludes format/callback", () => {
  assert.equal(lastfm.sign({ b: "2", a: "1", format: "json", callback: "x" }, "secret"), nodeMd5("a1b2secret"));
});

const jsonResp = (body, status = 200) => ({ status, json: async () => body });

test("call adds session, signature and format", async () => {
  let sent;
  const fetchFn = async (url, init) => { sent = Object.fromEntries(new URLSearchParams(init.body)); return jsonResp({ ok: 1 }); };
  const body = await lastfm.call("m", { x: "1" }, { apiKey: "key", secret: "sec", sessionKey: "sk", fetchFn });
  assert.deepEqual(body, { ok: 1 });
  assert.equal(sent.sk, "sk");
  assert.equal(sent.format, "json");
  const { api_sig, format, ...unsigned } = sent;
  assert.equal(api_sig, lastfm.sign(unsigned, "sec"));
});

test("call raises on API error with code", async () => {
  const fetchFn = async () => jsonResp({ error: 9, message: "Invalid session key" });
  await assert.rejects(lastfm.call("m", {}, { apiKey: "k", secret: "s", fetchFn }), (e) => e.code === 9);
});

test("call raises on non-JSON", async () => {
  const fetchFn = async () => ({ status: 502, json: async () => { throw new SyntaxError("x"); } });
  await assert.rejects(lastfm.call("m", {}, { apiKey: "k", secret: "s", fetchFn }), /HTTP 502/);
});

test("scrobble batches by 50 and sums results", async () => {
  const sizes = [];
  const fetchFn = async (url, init) => {
    const p = new URLSearchParams(init.body);
    sizes.push([...p.keys()].filter((k) => k.startsWith("artist[")).length);
    assert.equal(p.get("method"), "track.scrobble");
    return jsonResp({ scrobbles: { "@attr": { accepted: String(sizes.at(-1) - 1), ignored: "1" } } });
  };
  const tracks = Array.from({ length: 120 }, (_, i) => ({ artist: "A", track: `T${i}`, timestamp: i }));
  assert.deepEqual(await lastfm.scrobble(tracks, { apiKey: "k", secret: "s", sessionKey: "sk", fetchFn }), { accepted: 117, ignored: 3 });
  assert.deepEqual(sizes, [50, 50, 20]);
});

test("scrobble optional fields", async () => {
  let p;
  const fetchFn = async (url, init) => { p = new URLSearchParams(init.body); return jsonResp({ scrobbles: { "@attr": { accepted: "1", ignored: "0" } } }); };
  await lastfm.scrobble([{ artist: "A", track: "T", timestamp: 5, album: "Al", duration: 180 }], { apiKey: "k", secret: "s", sessionKey: "sk", fetchFn });
  assert.equal(p.get("album[0]"), "Al");
  assert.equal(p.get("duration[0]"), "180");
  assert.equal(p.get("timestamp[0]"), "5");
});

test("authUrl carries the request token", () => {
  const u = new URL(lastfm.authUrl("KEY", "TOK"));
  assert.equal(u.origin + u.pathname, "https://www.last.fm/api/auth/");
  assert.equal(u.searchParams.get("api_key"), "KEY");
  assert.equal(u.searchParams.get("token"), "TOK");
});

test("getToken", async () => {
  let method;
  const fetchFn = async (url, init) => { method = new URLSearchParams(init.body).get("method"); return jsonResp({ token: "T1" }); };
  assert.equal(await lastfm.getToken({ apiKey: "k", secret: "s", fetchFn }), "T1");
  assert.equal(method, "auth.getToken");
});

test("getSession before approval raises TOKEN_NOT_AUTHORIZED", async () => {
  const fetchFn = async () => jsonResp({ error: 14, message: "Unauthorized Token" });
  await assert.rejects(lastfm.getSession("t", { apiKey: "k", secret: "s", fetchFn }), (e) => e.code === lastfm.TOKEN_NOT_AUTHORIZED);
});

test("getSession", async () => {
  const fetchFn = async () => jsonResp({ session: { key: "SK", name: "alice" } });
  assert.deepEqual(await lastfm.getSession("tok", { apiKey: "k", secret: "s", fetchFn }), { key: "SK", name: "alice" });
});

test("validateCredentials maps key/secret errors", async () => {
  const opts = (error) => ({ apiKey: "k", secret: "s", fetchFn: async () => jsonResp(error ? { error, message: "x" } : { token: "t" }) });
  await lastfm.validateCredentials(opts(null));
  await assert.rejects(lastfm.validateCredentials(opts(10)), /Invalid Last.fm API key/);
  await assert.rejects(lastfm.validateCredentials(opts(13)), /Invalid Last.fm shared secret/);
  await assert.rejects(lastfm.validateCredentials(opts(11)), /error 11/);
});

test("scrobble rejects failed or incomplete acknowledgements", async () => {
  const tracks = [{ artist: "A", track: "T", timestamp: 5 }];
  for (const response of [jsonResp({}, 503), jsonResp({}), jsonResp({ scrobbles: { "@attr": { accepted: "0", ignored: "0" } } })]) {
    await assert.rejects(lastfm.scrobble(tracks, { apiKey: "k", secret: "s", fetchFn: async () => response }), /invalid/);
  }
});

test("scrobble reports each acknowledged batch and stops at the failed one", async () => {
  let n = 0;
  const fetchFn = async (url, init) => {
    const size = [...new URLSearchParams(init.body).keys()].filter((k) => k.startsWith("artist[")).length;
    if (++n === 2) return jsonResp({}, 503);
    return jsonResp({ scrobbles: { "@attr": { accepted: String(size), ignored: "0" } } });
  };
  const tracks = Array.from({ length: 120 }, (_, i) => ({ artist: "A", track: `T${i}`, timestamp: i }));
  const done = [];
  await assert.rejects(lastfm.scrobble(tracks, { apiKey: "k", secret: "s", fetchFn }, async (c) => done.push(c)), /HTTP 503/);
  assert.deepEqual(done, [50]);
});

test("scrobbledTimestamps pages through the range and skips now playing", async () => {
  const urls = [];
  const pages = {
    1: { recenttracks: { track: [{ "@attr": { nowplaying: "true" } }, { date: { uts: "105" } }, { date: { uts: "99" } }], "@attr": { totalPages: "2" } } },
    2: { recenttracks: { track: { date: { uts: "100" } }, "@attr": { totalPages: "2" } } },
  };
  const fetchFn = async (url) => {
    const u = new URL(url);
    urls.push(u);
    return jsonResp(pages[u.searchParams.get("page")]);
  };
  const seen = await lastfm.scrobbledTimestamps("me", 100, 110, { apiKey: "k", fetchFn });
  assert.deepEqual([...seen].sort(), [100, 105]);
  assert.equal(urls[0].searchParams.get("from"), "99");
  assert.equal(urls[0].searchParams.get("to"), "111");
  assert.equal(urls[0].searchParams.get("user"), "me");
  await assert.rejects(lastfm.scrobbledTimestamps("me", 1, 2, { apiKey: "k", fetchFn: async () => jsonResp({}) }), /invalid/);
});
