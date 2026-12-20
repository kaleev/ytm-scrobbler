// Minimal Last.fm API client: signing, web-auth session, batch scrobbling.
import { md5 } from "./md5.js";

export const API_URL = "https://ws.audioscrobbler.com/2.0/";
export const AUTH_URL = "https://www.last.fm/api/auth/";

export class LastfmError extends Error {
  constructor(message, code = null) {
    super(message);
    this.name = "LastfmError";
    this.code = code;
  }
}

export function sign(params, secret) {
  const raw = Object.keys(params)
    .filter((k) => k !== "format" && k !== "callback")
    .sort()
    .map((k) => `${k}${params[k]}`)
    .join("");
  return md5(raw + secret);
}

export async function call(method, params, { apiKey, secret, sessionKey = null, fetchFn = fetch }) {
  const data = { method, api_key: apiKey, ...params };
  if (sessionKey) data.sk = sessionKey;
  data.api_sig = sign(data, secret);
  data.format = "json";
  const resp = await fetchFn(API_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(data).toString(),
  });
  let body;
  try {
    body = await resp.json();
  } catch {
    throw new LastfmError(`${method}: HTTP ${resp.status}, non-JSON response`);
  }
  if (body && body.error) {
    throw new LastfmError(`${method}: error ${body.error}: ${body.message}`, Number(body.error));
  }
  if (resp.status < 200 || resp.status >= 300 || !body || typeof body !== "object") {
    throw new LastfmError(`${method}: HTTP ${resp.status}, invalid response`);
  }
  return body;
}

/** Desktop-style auth: get a request token, then let the user approve it on last.fm. */
export async function getToken(opts) {
  return (await call("auth.getToken", {}, opts)).token;
}

export function authUrl(apiKey, token) {
  return `${AUTH_URL}?${new URLSearchParams({ api_key: apiKey, token })}`;
}

// auth.getSession errors while the user hasn't approved yet / token no longer usable
export const TOKEN_NOT_AUTHORIZED = 14;
export const TOKEN_EXPIRED = 15;

/**
 * Check an API key + shared secret pair. auth.getToken is signed, so Last.fm
 * rejects a wrong key (error 10) as well as a wrong secret (error 13).
 */
export async function validateCredentials(opts) {
  try {
    await call("auth.getToken", {}, opts);
  } catch (e) {
    if (e.code === 10) throw new LastfmError("Invalid Last.fm API key", 10);
    if (e.code === 13) throw new LastfmError("Invalid Last.fm shared secret", 13);
    throw e;
  }
}

/** Exchange an approved token for a permanent session. */
export async function getSession(token, opts) {
  const body = await call("auth.getSession", { token }, opts);
  return { key: body.session.key, name: body.session.name };
}

export const SCROBBLE_BATCH = 50; // API limit per track.scrobble request

/**
 * Scrobble tracks ({artist, track, timestamp, album?, duration?}). Returns {accepted, ignored}.
 * onBatch(count) is awaited after each batch Last.fm acknowledged, so callers can record
 * progress and never resubmit an acknowledged batch.
 */
export async function scrobble(tracks, opts, onBatch = null) {
  let accepted = 0;
  let ignored = 0;
  for (let start = 0; start < tracks.length; start += SCROBBLE_BATCH) {
    const params = {};
    tracks.slice(start, start + SCROBBLE_BATCH).forEach((tr, i) => {
      params[`artist[${i}]`] = tr.artist;
      params[`track[${i}]`] = tr.track;
      params[`timestamp[${i}]`] = String(tr.timestamp);
      if (tr.album) params[`album[${i}]`] = tr.album;
      if (tr.duration) params[`duration[${i}]`] = String(tr.duration);
    });
    const body = await call("track.scrobble", params, opts);
    const attr = body.scrobbles?.["@attr"];
    const a = Number(attr?.accepted);
    const i = Number(attr?.ignored);
    const count = Math.min(SCROBBLE_BATCH, tracks.length - start);
    if (!Number.isInteger(a) || !Number.isInteger(i) || a < 0 || i < 0 || a + i !== count) {
      throw new LastfmError("track.scrobble: invalid acknowledgement");
    }
    accepted += a;
    ignored += i;
    if (onBatch) await onBatch(count);
  }
  return { accepted, ignored };
}

/** Unsigned read-only API call (GET). */
export async function get(method, params, { apiKey, fetchFn = fetch }) {
  const url = `${API_URL}?${new URLSearchParams({ method, api_key: apiKey, ...params, format: "json" })}`;
  const resp = await fetchFn(url);
  let body;
  try {
    body = await resp.json();
  } catch {
    throw new LastfmError(`${method}: HTTP ${resp.status}, non-JSON response`);
  }
  if (body && body.error) {
    throw new LastfmError(`${method}: error ${body.error}: ${body.message}`, Number(body.error));
  }
  if (resp.status < 200 || resp.status >= 300 || !body || typeof body !== "object") {
    throw new LastfmError(`${method}: HTTP ${resp.status}, invalid response`);
  }
  return body;
}

/** One page of a user's scrobbles, newest first (user.getRecentTracks). */
export function recentTracksPage(page, { user, from, to, limit = 200 }, opts) {
  const params = { user, page: String(page), limit: String(limit) };
  if (from) params.from = String(from);
  if (to) params.to = String(to);
  return get("user.getRecentTracks", params, opts);
}

const MAX_CHECK_PAGES = 10;

/**
 * Timestamps (unix seconds) of the user's scrobbles between from and to, inclusive.
 * Used to find out which tracks of an interrupted submission Last.fm already has.
 */
export async function scrobbledTimestamps(user, from, to, opts) {
  const seen = new Set();
  for (let page = 1; page <= MAX_CHECK_PAGES; page++) {
    const body = await recentTracksPage(page, { user, from: from - 1, to: to + 1 }, opts);
    const rt = body.recenttracks;
    if (!rt || typeof rt !== "object") throw new LastfmError("user.getRecentTracks: invalid response");
    const list = Array.isArray(rt.track) ? rt.track : rt.track ? [rt.track] : [];
    for (const t of list) {
      const uts = Number(t?.date?.uts);
      if (Number.isInteger(uts) && uts >= from && uts <= to) seen.add(uts);
    }
    if (page >= Number(rt["@attr"]?.totalPages || 1)) return seen;
  }
  throw new LastfmError("user.getRecentTracks: too many scrobbles to check");
}
