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

// ---------- timestamps ----------
// Neither service reports when a song was played: Yandex gives the day, YouTube Music a
// section label ("Today", "Yesterday", "This week"…). Each play therefore gets a time
// window; plays are spread evenly inside it (after the previous check where possible),
// keeping history order, never newer than now and never older than Last.fm accepts.

const DAY_SEC = 24 * 3600;
const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

/** Local midnight of "YYYY-MM-DD" as unix seconds. */
export function dayStart(date) {
  const [y, m, d] = date.split("-").map(Number);
  return Math.floor(new Date(y, m - 1, d).getTime() / 1000);
}

/** Local midnight `daysBack` days before the day containing `now` (DST-safe). */
function localMidnight(now, daysBack = 0) {
  const d = new Date(now * 1000);
  return Math.floor(new Date(d.getFullYear(), d.getMonth(), d.getDate() - daysBack).getTime() / 1000);
}

/** [start, end] of a calendar day "YYYY-MM-DD" (end capped at now). */
export function dayWindow(date, now) {
  const [y, m, d] = date.split("-").map(Number);
  const start = dayStart(date);
  const next = Math.floor(new Date(y, m - 1, d + 1).getTime() / 1000);
  return [start, Math.min(now, next - 1)];
}

/** Time window for a YouTube Music history section label, or null if it can't be placed. */
export function labelWindow(label, now) {
  const l = (label || "").trim().toLowerCase();
  const today = localMidnight(now);
  if (l === "today") return [today, now];
  if (l === "yesterday") return [localMidnight(now, 1), today - 1];
  const wd = WEEKDAYS.indexOf(l);
  if (wd >= 0) {
    let back = (new Date(now * 1000).getDay() - wd + 7) % 7;
    if (back < 2) back += 7; // "Monday" is never today or yesterday
    return [localMidnight(now, back), localMidnight(now, back - 1) - 1];
  }
  if (l === "this week") return [localMidnight(now, 6), localMidnight(now, 1) - 1];
  if (l === "last week") return [localMidnight(now, 13), localMidnight(now, 6) - 1];
  return null;
}

/**
 * Timestamps for plays (newest first). Each play may carry `window: [lo, hi]`
 * (null/absent = unknown -> anywhere since the previous check). Returns copies with
 * `timestamp`, without `window`.
 */
export function assignWindowTimestamps(plays, now, lastCheck) {
  if (!plays.length) return [];
  const floor = now - MAX_AGE;
  const ts = new Array(plays.length);
  let i = 0;
  while (i < plays.length) {
    // consecutive plays sharing a window are spread together
    const w = plays[i].window || null;
    let j = i;
    while (j < plays.length && sameWindow(plays[j].window || null, w)) j++;
    const n = j - i;
    let [lo, hi] = w || [lastCheck ?? floor, now];
    hi = Math.min(hi, now);
    if (lastCheck != null && lastCheck > lo && lastCheck < hi) lo = lastCheck; // played after the last run
    lo = Math.max(lo, floor);
    if (hi - lo < n + 1) lo = hi - (n + 1);
    const step = (hi - lo) / (n + 1);
    for (let k = 0; k < n; k++) ts[i + k] = Math.round(hi - step * (k + 1));
    i = j;
  }
  // keep history order strictly (newest first), within [floor, now]
  let min = floor;
  for (let k = plays.length - 1; k >= 0; k--) {
    ts[k] = Math.max(ts[k], min);
    min = ts[k] + 1;
  }
  let max = now;
  for (let k = 0; k < plays.length; k++) {
    ts[k] = Math.min(ts[k], max);
    max = ts[k] - 1;
  }
  return plays.map(({ window, ...p }, k) => ({ ...p, timestamp: ts[k] }));
}

const sameWindow = (a, b) => (a === null || b === null ? a === b : a[0] === b[0] && a[1] === b[1]);

/** Timestamps for day-grouped plays (newest first, each with `date`). */
export function assignDayTimestamps(plays, now, lastCheck) {
  return assignWindowTimestamps(plays.map((p) => ({ ...p, window: dayWindow(p.date, now) })), now, lastCheck);
}
