// Yandex Music play history via api.music.yandex.net.
// Auth is an OAuth token issued to Yandex Music's own client (third parties can't register
// their own), obtained with the implicit flow: the user approves on oauth.yandex.ru and is
// redirected to https://music.yandex.ru/#access_token=…  (same approach as yandex-music-api).
import { AuthError } from "./errors.js";
import { MIN_DURATION } from "./core.js";

export const API = "https://api.music.yandex.net";
export const CLIENT_ID = "23cabbbdc6cd418abb4b39c32c41195d";
export const AUTHORIZE_URL = `https://oauth.yandex.ru/authorize?response_type=token&client_id=${CLIENT_ID}`;
const CLIENT_HEADER = "YandexMusicAndroid/24023621";
const FULL_MODELS = 200;

export class YandexError extends Error {}

// Where Yandex sends the browser back with the token (the Yandex Music client's redirect).
export const REDIRECT_HOSTS = new Set(["music.yandex.ru", "music.yandex.com", "music.yandex.by", "music.yandex.kz", "music.yandex.uz"]);

/** Authorize URL carrying our random `state`, which Yandex returns unchanged with the token. */
export function authorizeUrl(state) {
  return `${AUTHORIZE_URL}&${new URLSearchParams({ state })}`;
}

export function newState() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Extract {token, expiresIn} from the implicit-flow redirect URL, or null if it isn't one
 * (not https://music.yandex.*, or no token). With `state`, the redirect must carry exactly
 * that state, else it answers someone else's authorization: YandexError.
 */
export function tokenFromRedirect(url, { state } = {}) {
  if (!url) return null;
  let u;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || !REDIRECT_HOSTS.has(u.hostname)) return null;
  const p = new URLSearchParams(u.hash.replace(/^#/, ""));
  const token = p.get("access_token");
  if (!token) return null;
  if (state !== undefined && p.get("state") !== state) {
    throw new YandexError("Yandex authorization didn't match this request — connect Yandex Music again");
  }
  const expiresIn = Number(p.get("expires_in")) || null;
  return { token, expiresIn };
}

async function request(path, { token, fetchFn = fetch, method = "GET", form = null }) {
  const headers = { Authorization: `OAuth ${token}`, "X-Yandex-Music-Client": CLIENT_HEADER };
  let body;
  if (form) {
    headers["Content-Type"] = "application/x-www-form-urlencoded";
    body = new URLSearchParams(form).toString();
  }
  const resp = await fetchFn(`${API}${path}`, { method, headers, body });
  let json = null;
  try {
    json = await resp.json();
  } catch {}
  if (resp.status === 401 || resp.status === 403) {
    throw new AuthError("Yandex Music login expired — reconnect Yandex Music");
  }
  if (!resp.ok || !json || json.error) {
    const detail = json?.error?.message || json?.error?.name || "";
    throw new YandexError(`Yandex Music returned HTTP ${resp.status}${detail ? `: ${detail}` : ""}`);
  }
  return json.result;
}

/** {login, name} of the token's account (also validates the token). */
export async function accountInfo(opts) {
  const result = await request("/account/status", opts);
  const acc = result?.account || {};
  if (!acc.uid && !acc.login) throw new AuthError("Yandex Music token is not signed in");
  return { login: acc.login || String(acc.uid), name: acc.displayName || acc.login || String(acc.uid) };
}

/**
 * Flatten /music-history into entries, newest first:
 * {key, date: "YYYY-MM-DD", trackId, albumId, model: Track|null}
 */
export function parseHistory(result) {
  const tabs = result?.historyTabs;
  if (!Array.isArray(tabs)) throw new YandexError("Unexpected Yandex Music history response");
  const out = [];
  for (const tab of tabs) {
    for (const group of tab.items || []) {
      for (const item of group.tracks || []) {
        if (item?.type !== "track") continue;
        const id = item.data?.itemId || {};
        if (!id.trackId) continue;
        out.push({
          key: String(id.trackId),
          date: tab.date,
          trackId: String(id.trackId),
          albumId: id.albumId != null ? String(id.albumId) : null,
          model: item.data.fullModel || null,
        });
      }
    }
  }
  return out;
}

export async function fetchHistory(opts) {
  return parseHistory(await request(`/music-history?fullModelsCount=${FULL_MODELS}`, opts));
}

/** Fetch full track models for ids -> Map(id -> Track). */
export async function fetchTracks(ids, opts) {
  const map = new Map();
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    const result = await request("/tracks", { ...opts, method: "POST", form: { "track-ids": chunk.join(","), "with-positions": "false" } });
    for (const t of result || []) map.set(String(t.id), t);
  }
  return map;
}

const NON_MUSIC = new Set(["podcast", "podcast-episode", "audiobook", "fairy-tale", "lecture"]);

/** Convert a Yandex Track model into Last.fm fields, or null to skip it. */
export function toTrack(model) {
  if (!model) return null;
  const album = (model.albums || [])[0];
  if (NON_MUSIC.has(model.type) || NON_MUSIC.has(album?.type) || NON_MUSIC.has(album?.metaType)) return null;
  const artist = (model.artists || []).map((a) => a?.name).find(Boolean);
  let title = (model.title || "").trim();
  if (!artist || !title) return null;
  if (model.version) title = `${title} (${model.version.trim()})`;
  const duration = model.durationMs != null ? Math.round(model.durationMs / 1000) : null;
  if (duration != null && duration < MIN_DURATION) return null;
  const track = { artist, track: title };
  if (album?.title) track.album = album.title;
  if (duration) track.duration = duration;
  return track;
}
