// Pure logic: figure out which YouTube Music history entries are new plays,
// clean up their metadata and give them plausible timestamps.
// No browser APIs here, so everything in this file is unit-tested (test/core.test.js).

// How many entries of the new history we try to line up with the old one.
export const ALIGN_WINDOW = 10;
// Entries of the old history allowed to vanish without explanation
// (YouTube Music occasionally drops items, e.g. deleted/unavailable songs).
export const MAX_UNEXPLAINED_GAPS = 2;
// Upper bound of plays we scrobble in one run when history can't be aligned.
export const FALLBACK_LIMIT = 200;
export const DEFAULT_DURATION = 210; // seconds, used when YTM doesn't report a duration
export const MIN_DURATION = 30; // Last.fm ignores tracks shorter than 30 seconds
// Last.fm rejects scrobbles older than 14 days; keep an hour of margin.
export const MAX_AGE = 14 * 24 * 3600 - 3600;

const SKIP_VIDEO_TYPES = new Set(["MUSIC_VIDEO_TYPE_PODCAST_EPISODE"]);

function alignsAt(currIds, prevIds, j) {
  // True if currIds[j:] looks like the continuation of prevIds. Everything above j
  // is treated as new plays. YouTube Music moves a replayed song to the top
  // (removing it from its old position), so an old entry may be skipped if it
  // reappears among the new plays.
  const window = currIds.slice(j, j + ALIGN_WINDOW);
  if (!window.length) return false;
  const movedUp = new Set(currIds.slice(0, j));
  let gaps = 0;
  let p = 0;
  for (const vid of window) {
    while (p < prevIds.length && prevIds[p] !== vid) {
      if (!movedUp.has(prevIds[p])) {
        gaps += 1;
        if (gaps > MAX_UNEXPLAINED_GAPS) return false;
      }
      p += 1;
    }
    if (p === prevIds.length) return false;
    p += 1;
  }
  return true;
}

/**
 * Return the history entries (newest first) played since the snapshot `prevIds`
 * was taken. `prevIds == null` means first run -> nothing is new.
 */
export function findNewPlays(prevIds, curr) {
  curr = curr.filter((c) => c.videoId);
  if (prevIds == null || !curr.length) return [];
  const currIds = curr.map((c) => c.videoId);
  for (let j = 0; j < currIds.length; j++) {
    if (alignsAt(currIds, prevIds, j)) return curr.slice(0, j);
  }
  // Could not line the lists up (long time since last run, or YTM reshuffled its
  // history): take entries we have never seen before.
  const seen = new Set(prevIds);
  return curr.filter((c) => !seen.has(c.videoId)).slice(0, FALLBACK_LIMIT);
}

const NOISE = new RegExp(
  String.raw`\s*[\(\[]\s*(official\s+)?(music\s+video|video|audio|lyric(s)?\s+video|lyrics?|visualizer|` +
    String.raw`official\s+(music\s+)?video|official\s+audio|official\s+lyric\s+video|hd|hq|4k)\s*[\)\]]`,
  "gi",
);

/** Convert a history entry into Last.fm scrobble fields, or null to skip it. */
export function toTrack(item) {
  if (SKIP_VIDEO_TYPES.has(item.videoType)) return null;
  let title = (item.title || "").trim();
  const artists = (item.artists || []).map((a) => a && a.name).filter(Boolean);
  if (!title || !artists.length) return null;
  const duration = item.durationSeconds;
  if (duration != null && duration < MIN_DURATION) return null;

  let artist = artists[0];
  const album = item.album && item.album.name;
  const vtype = item.videoType;
  if (vtype !== "MUSIC_VIDEO_TYPE_ATV") {
    // not a plain "song": clean up video titles
    title = title.replace(NOISE, "").trim();
    if (vtype === "MUSIC_VIDEO_TYPE_UGC" && title.includes(" - ")) {
      // user uploads are usually "Artist - Title" on someone's channel
      const idx = title.indexOf(" - ");
      artist = title.slice(0, idx).trim();
      title = title.slice(idx + 3).trim();
    }
  }
  const track = { artist, track: title, videoId: item.videoId };
  if (album) track.album = album;
  if (duration) track.duration = Math.trunc(duration);
  return track;
}

/**
 * Give each track (newest first) a start timestamp (unix seconds).
 *
 * History has no play times, so tracks are stacked back-to-back ending "now".
 * If that reaches past the previous check, they are squeezed evenly into the
 * interval since the previous check. That interval never starts earlier than
 * MAX_AGE ago: plays older than Last.fm accepts are shifted forward so that
 * every song still gets scrobbled.
 */
export function assignTimestamps(tracks, now, lastCheck) {
  if (!tracks.length) return [];
  const floor = now - MAX_AGE;
  const lower = lastCheck == null ? floor : Math.max(lastCheck, floor);
  let starts = [];
  let t = now;
  for (const tr of tracks) {
    t -= tr.duration || DEFAULT_DURATION;
    starts.push(t);
  }
  if (starts[starts.length - 1] < lower) {
    const span = Math.max(now - lower, tracks.length);
    const step = span / (tracks.length + 1);
    starts = tracks.map((_, i) => Math.trunc(now - step * (i + 1)));
  }
  // strictly decreasing so Last.fm doesn't treat them as duplicates
  const out = [];
  let prev = null;
  tracks.forEach((tr, i) => {
    let ts = Math.trunc(starts[i]);
    if (prev !== null && ts >= prev) ts = prev - 1;
    prev = ts;
    out.push({ ...tr, timestamp: ts });
  });
  return out;
}

// ---------- day-grouped history (Yandex Music) ----------
// Entries carry the calendar day they were played on, so the snapshot is a multiset of
// "date|key" counts: a play is new if its day now holds more of that track than before.

const dayKey = (e) => `${e.date}|${e.key}`;

/** Snapshot of day-grouped entries: {counts: {"date|key": n}, oldestDate}. */
export function daySnapshot(entries) {
  const counts = {};
  let oldestDate = null;
  for (const e of entries) {
    counts[dayKey(e)] = (counts[dayKey(e)] || 0) + 1;
    if (!oldestDate || e.date < oldestDate) oldestDate = e.date;
  }
  return { counts, oldestDate };
}

/**
 * New plays (newest first) since snapshot `prev` (null = first run -> nothing).
 * Days older than the snapshot's oldest day are ignored: they were outside the
 * previous history window, not played since.
 */
export function findNewDayPlays(prev, entries) {
  if (prev == null) return [];
  const curr = daySnapshot(entries).counts;
  const budget = {};
  for (const [k, n] of Object.entries(curr)) budget[k] = Math.max(0, n - (prev.counts[k] || 0));
  const out = [];
  for (const e of entries) {
    if (prev.oldestDate && e.date < prev.oldestDate) continue;
    const k = dayKey(e);
    if (budget[k] > 0) {
      out.push(e);
      budget[k] -= 1;
    }
  }
  return out;
}

/** Local midnight of "YYYY-MM-DD" as unix seconds. */
export function dayStart(date) {
  const [y, m, d] = date.split("-").map(Number);
  return Math.floor(new Date(y, m - 1, d).getTime() / 1000);
}

/**
 * Timestamps for day-grouped plays (newest first, each with `date` + track fields).
 * Each day's plays are placed within that day, after the previous check where possible;
 * then everything is kept strictly decreasing and no older than MAX_AGE (older plays
 * are shifted forward so all of them still get scrobbled).
 */
export function assignDayTimestamps(plays, now, lastCheck) {
  if (!plays.length) return [];
  const byDate = new Map();
  for (const p of plays) {
    if (!byDate.has(p.date)) byDate.set(p.date, []);
    byDate.get(p.date).push(p);
  }
  const out = [];
  for (const [date, group] of byDate) {
    const start = dayStart(date);
    const upper = Math.min(now, start + 24 * 3600 - 1);
    let lower = lastCheck == null ? start : Math.max(start, lastCheck);
    if (lower >= upper - group.length) lower = start; // late-synced plays for an already-checked day
    out.push(...assignTimestamps(group, upper, lower));
  }
  // newest first overall; enforce floor and strict ordering from the oldest end
  out.sort((a, b) => b.timestamp - a.timestamp);
  let min = now - MAX_AGE;
  for (let i = out.length - 1; i >= 0; i--) {
    if (out[i].timestamp < min) out[i] = { ...out[i], timestamp: min };
    min = out[i].timestamp + 1;
  }
  return out;
}
