// YouTube Music history via the web client's internal API ("InnerTube"), using the
// browser's own music.youtube.com login cookies. Same approach as ytmusicapi's
// browser auth. Parsing mirrors ytmusicapi's get_history / parse_playlist_item.

export const YTM_ORIGIN = "https://music.youtube.com";

import { AuthError } from "./errors.js";

export class YtmError extends Error {}

// ---------- request ----------

/**
 * declarativeNetRequest rule: the browser sends our own Origin (chrome-extension://…) on
 * the extension's requests; make its InnerTube calls look like they come from
 * music.youtube.com. Only requests this extension makes itself (initiator = our id, not
 * from a tab) are changed; the user's own browsing and other extensions are left alone.
 */
export function originRule(id, extensionId, tabIdNone = -1) {
  return {
    id,
    priority: 1,
    action: {
      type: "modifyHeaders",
      requestHeaders: [
        { header: "origin", operation: "set", value: YTM_ORIGIN },
        { header: "referer", operation: "set", value: `${YTM_ORIGIN}/` },
      ],
    },
    condition: {
      urlFilter: "||music.youtube.com/youtubei/",
      initiatorDomains: [extensionId],
      tabIds: [tabIdNone],
      resourceTypes: ["xmlhttprequest", "other"],
    },
  };
}

async function sha1Hex(text) {
  const buf = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Build the Authorization header the web client sends:
 * "SAPISIDHASH <ts>_<sha1(ts SAPISID origin)> [SAPISID1PHASH …] [SAPISID3PHASH …]".
 * `cookies` maps cookie name -> value.
 */
export async function authorizationHeader(cookies, nowSec, origin = YTM_ORIGIN) {
  const parts = [];
  const variants = [
    ["SAPISIDHASH", cookies["SAPISID"] || cookies["__Secure-3PAPISID"]],
    ["SAPISID1PHASH", cookies["__Secure-1PAPISID"]],
    ["SAPISID3PHASH", cookies["__Secure-3PAPISID"]],
  ];
  for (const [name, value] of variants) {
    if (!value) continue;
    parts.push(`${name} ${nowSec}_${await sha1Hex(`${nowSec} ${value} ${origin}`)}`);
  }
  if (!parts.length) throw new AuthError("Not signed in to music.youtube.com in this browser");
  return parts.join(" ");
}

export function clientVersion(date = new Date()) {
  const d = date.toISOString().slice(0, 10).replaceAll("-", "");
  return `1.${d}.01.00`;
}

/** Signed InnerTube POST as the web client; returns the parsed JSON body. */
async function innertube(endpoint, payload, { cookies, fetchFn = fetch, now = new Date() }) {
  const version = clientVersion(now);
  const resp = await fetchFn(`${YTM_ORIGIN}/youtubei/v1/${endpoint}?prettyPrint=false`, {
    method: "POST",
    credentials: "include",
    headers: {
      "Content-Type": "application/json",
      Authorization: await authorizationHeader(cookies, Math.floor(now.getTime() / 1000)),
      "X-Origin": YTM_ORIGIN,
      "X-Goog-AuthUser": "0",
      "X-Youtube-Client-Name": "67",
      "X-Youtube-Client-Version": version,
    },
    body: JSON.stringify({
      // English section labels in the local time zone, so "Today"/"Yesterday" match local days
      context: {
        client: {
          clientName: "WEB_REMIX", clientVersion: version, hl: "en",
          timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          utcOffsetMinutes: -now.getTimezoneOffset(),
        },
        user: {},
      },
      ...payload,
    }),
  });
  if (resp.status === 401 || resp.status === 403) {
    throw new AuthError(`YouTube Music login expired (HTTP ${resp.status}) — sign in at music.youtube.com`);
  }
  if (!resp.ok) {
    let detail = "";
    try {
      detail = (await resp.json())?.error?.message || "";
    } catch {}
    throw new YtmError(`YouTube Music returned HTTP ${resp.status}${detail ? `: ${detail}` : ""}`);
  }
  return resp.json();
}

/**
 * Fetch and parse the play history (newest first).
 * `cookies`: {SAPISID, __Secure-1PAPISID, __Secure-3PAPISID} values (any subset).
 */
export async function fetchHistory(opts) {
  return parseHistory(await innertube("browse", { browseId: "FEmusic_history" }, opts));
}

/**
 * Identity of the signed-in account (channel handle, else account name), as shown in
 * the web client's account menu (same source as ytmusicapi's get_account_info).
 */
export async function fetchAccount(opts) {
  return parseAccount(await innertube("account/account_menu", {}, opts));
}

export function parseAccount(body) {
  const header = nav(body, ["actions", 0, "openPopupAction", "popup", "multiPageMenuRenderer", "header",
    "activeAccountHeaderRenderer"]);
  const handle = nav(header, ["channelHandle", "runs", 0, "text"]);
  const name = nav(header, ["accountName", "runs", 0, "text"]);
  if (!handle && !name) throw new YtmError("Could not identify the YouTube Music account");
  return handle || name;
}

// ---------- parsing ----------

function nav(obj, path) {
  let cur = obj;
  for (const key of path) {
    if (cur == null) return undefined;
    cur = cur[key];
  }
  return cur;
}

const VIDEO_TYPE = ["watchEndpointMusicSupportedConfigs", "watchEndpointMusicConfig", "musicVideoType"];
const PAGE_TYPE = ["browseEndpointContextSupportedConfigs", "browseEndpointContextMusicConfig", "pageType"];
const DURATION_RE = /^(\d+:)*\d+:\d+$/;

function flexRuns(item, index) {
  return nav(item, ["flexColumns", index, "musicResponsiveListItemFlexColumnRenderer", "text", "runs"]);
}

export function parseDuration(text) {
  if (!text || !DURATION_RE.test(text)) return null;
  return text.split(":").reduce((acc, part) => acc * 60 + Number(part), 0);
}

/** Parse one musicResponsiveListItemRenderer into a history entry (or null). */
export function parseItem(data) {
  const play = nav(data, ["overlay", "musicItemThumbnailOverlayRenderer", "content", "musicPlayButtonRenderer", "playNavigationEndpoint", "watchEndpoint"]);
  let videoId = play && play.videoId;
  let videoType = play && nav(play, VIDEO_TYPE);

  let titleIndex, artistIndex, albumIndex, durationIndex, unrecognizedIndex;
  const userChannelIndexes = [];
  const columns = (data.flexColumns || []).length;
  for (let i = 0; i < columns; i++) {
    const runs = flexRuns(data, i);
    if (!runs || !runs.length) continue;
    const endpoint = runs[0].navigationEndpoint;
    if (!endpoint) {
      if (DURATION_RE.test(runs[0].text || "")) durationIndex = i;
      else if (unrecognizedIndex === undefined) unrecognizedIndex = i;
      continue;
    }
    if (endpoint.watchEndpoint) {
      titleIndex = i;
      videoId = videoId || endpoint.watchEndpoint.videoId;
      videoType = videoType || nav(endpoint.watchEndpoint, VIDEO_TYPE);
    } else if (endpoint.browseEndpoint) {
      const pageType = nav(endpoint.browseEndpoint, PAGE_TYPE);
      if (pageType === "MUSIC_PAGE_TYPE_ARTIST" || pageType === "MUSIC_PAGE_TYPE_UNKNOWN") artistIndex = i;
      else if (pageType === "MUSIC_PAGE_TYPE_ALBUM" || pageType === "MUSIC_PAGE_TYPE_AUDIOBOOK") albumIndex = i;
      else if (pageType === "MUSIC_PAGE_TYPE_USER_CHANNEL") userChannelIndexes.push(i);
      else if (pageType === "MUSIC_PAGE_TYPE_NON_MUSIC_AUDIO_TRACK_PAGE") titleIndex = i;
    }
  }
  // non-clickable artist, or a video where the uploading channel acts as artist
  if (artistIndex === undefined && unrecognizedIndex !== undefined && unrecognizedIndex !== titleIndex) {
    artistIndex = unrecognizedIndex;
  }
  if (artistIndex === undefined && userChannelIndexes.length) artistIndex = userChannelIndexes.at(-1);
  if (titleIndex === undefined) titleIndex = 0;

  const title = nav(flexRuns(data, titleIndex), [0, "text"]);
  if (!videoId || !title || title === "Song deleted") return null;

  // artist runs alternate with separators (" & ", ", ", " • ")
  const artists = [];
  if (artistIndex !== undefined) {
    const runs = flexRuns(data, artistIndex) || [];
    for (let j = 0; j < runs.length; j += 2) {
      const text = runs[j].text;
      if (text && !DURATION_RE.test(text) && !/\bviews?$|\bplays?$/i.test(text)) artists.push({ name: text });
    }
  }
  const albumName = albumIndex !== undefined ? nav(flexRuns(data, albumIndex), [0, "text"]) : undefined;

  let durationText = durationIndex !== undefined ? nav(flexRuns(data, durationIndex), [0, "text"]) : undefined;
  const fixed = nav(data, ["fixedColumns", 0, "musicResponsiveListItemFixedColumnRenderer", "text"]);
  if (fixed) durationText = fixed.simpleText || nav(fixed, ["runs", 0, "text"]) || durationText;

  if (!videoType) {
    videoType = nav(data, ["menu", "menuRenderer", "items", 0, "menuNavigationItemRenderer", "navigationEndpoint", "watchEndpoint", ...VIDEO_TYPE]);
  }

  const entry = { videoId, title, artists, durationSeconds: parseDuration(durationText), videoType: videoType || null };
  if (albumName) entry.album = { name: albumName };
  return entry;
}

/** Parse a FEmusic_history browse response into entries (newest first). */
export function parseHistory(response) {
  const sections = nav(response, [
    "contents", "singleColumnBrowseResultsRenderer", "tabs", 0, "tabRenderer", "content", "sectionListRenderer", "contents",
  ]);
  if (!Array.isArray(sections)) {
    // a signed-out session gets a page without the history section
    throw new AuthError("YouTube Music returned no history — you may be signed out of music.youtube.com");
  }
  const out = [];
  for (const section of sections) {
    const shelf = section.musicShelfRenderer;
    if (!shelf) {
      const notice = nav(section, ["musicNotifierShelfRenderer", "title", "runs", 0, "text"]);
      if (notice) throw new YtmError(`YouTube Music: ${notice}`);
      continue;
    }
    const played = nav(shelf, ["title", "runs", 0, "text"]) || "";
    for (const c of shelf.contents || []) {
      const item = c.musicResponsiveListItemRenderer;
      if (!item) continue;
      const entry = parseItem(item);
      if (entry) out.push({ ...entry, played });
    }
  }
  return out;
}
