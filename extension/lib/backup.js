// Full backup of a user's Last.fm scrobbles via user.getRecentTracks, in batches.
//
// - Batches of 200 (API maximum), newest first, each one "the scrobbles just older than the
//   oldest saved so far" (keyset paging, see runBackup), up to the moment the backup started.
// - Every batch is saved as soon as it arrives together with its control record (where it
//   started, where the next one starts, count, time range, checksum…) in one write; resume
//   continues from the last control record and verifyBackup checks the whole chain.
// - Rows keep Last.fm's own track format, minus image links.
// Chrome APIs are injected, so this can be unit-tested.

export const PAGE_SIZE = 200;
export const PAUSE_MS = 400; // between requests: ~2.5/s, well under Last.fm's limits
const RETRYABLE = new Set([8, 11, 16, 29]); // operation failed, offline, temporary, rate limit
const MAX_TRIES = 6;

/** Last.fm track object as returned by the API, without images and player flags. */
export function cleanTrack(t) {
  const { image, streamable, "@attr": attr, ...rest } = t;
  return rest;
}

export const isNowPlaying = (t) => t?.["@attr"]?.nowplaying === "true";

export class BackupFormatError extends Error {
  constructor(message) {
    super(message);
    this.name = "BackupFormatError";
  }
}

/**
 * Validate a user.getRecentTracks body; returns {list (raw entries), rows (scrobbles,
 * no now-playing), total, totalPages}. Anything unexpected throws BackupFormatError
 * (retried like a transient error) instead of being read as "no more scrobbles".
 */
export function parsePage(body) {
  const rt = body?.recenttracks;
  if (!rt || typeof rt !== "object") throw new BackupFormatError("unexpected Last.fm response (no recenttracks)");
  const list = rt.track == null ? [] : [].concat(rt.track);
  const attr = rt["@attr"] || {};
  const total = Number(attr.total);
  const totalPages = Number(attr.totalPages);
  if (!Number.isInteger(total) || total < 0 || !Number.isInteger(totalPages) || totalPages < 0) {
    throw new BackupFormatError("unexpected Last.fm response (no total)");
  }
  const rows = list.filter((t) => !isNowPlaying(t));
  for (const t of rows) {
    if (!t || typeof t !== "object" || !/^\d+$/.test(String(t.date?.uts ?? "")) || typeof t.name !== "string"
      || !t.artist || typeof t.artist !== "object") {
      throw new BackupFormatError("unexpected Last.fm response (malformed scrobble)");
    }
  }
  return { list, rows, total, totalPages };
}

/** Identity of a scrobble (for the boundary second between two batches). */
export const scrobbleKey = (t) =>
  JSON.stringify([t.date?.uts, t.artist?.["#text"] ?? t.artist?.name, t.name, t.album?.["#text"]]);

const uts = (t) => Number(t.date?.uts);

/** Fresh backup state. */
export function newBackup(user, now) {
  return {
    user,
    status: "running",
    startTo: now, // only scrobbles up to the start
    cursor: now, // next batch: scrobbles at or before this time…
    boundary: [], // …except these, already saved (same second as the cursor)
    subPage: 1, // >1 only if a whole batch shared one second
    batch: 1, // id of the next stored batch
    total: null,
    saved: 0,
    startedAt: now,
    updatedAt: now,
    finishedAt: null,
    error: null,
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * One step of keyset paging: from a batch of API rows (newest first), work out which rows
 * are new and where the next batch starts. Rows newer than the cursor were saved before
 * (or arrived after the start), rows in the cursor's second may have been saved already.
 */
export function nextStep(state, rows, { last }) {
  const seen = new Set(state.boundary);
  const inRange = rows.filter((t) => uts(t) <= state.cursor);
  const fresh = inRange.filter((t) => !(uts(t) === state.cursor && seen.has(scrobbleKey(t))));
  if (!inRange.length) {
    return { fresh, last, cursor: state.cursor, boundary: state.boundary, subPage: state.subPage + 1 };
  }
  const oldest = Math.min(...inRange.map(uts));
  const atOldest = inRange.filter((t) => uts(t) === oldest).map(scrobbleKey);
  if (oldest < state.cursor) return { fresh, last, cursor: oldest, boundary: atOldest, subPage: 1 };
  // the whole batch is in the cursor's second: stay there and read the next page of it
  return { fresh, last, cursor: oldest, boundary: [...new Set([...state.boundary, ...atOldest])], subPage: state.subPage + 1 };
}

/** SHA-256 (hex) of a batch's rows, as stored. */
export async function checksum(rows) {
  const data = new TextEncoder().encode(rows.map((r) => JSON.stringify(r)).join("\n"));
  const hash = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(hash)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

const position = (st) => ({ cursor: st.cursor, boundary: st.boundary, subPage: st.subPage });

/**
 * Run (or resume) a backup until done, paused or failed.
 *
 * Every request is stored as one batch {id, rows, meta} in a single write: the rows plus a
 * control record (meta) saying where this batch started reading (`from`), where the next
 * one starts (`next`), how many rows and which time range it holds, the running total,
 * a checksum and whether it was the last one. Resuming starts from the `next` position of
 * the last stored batch, so it always matches what is actually saved; verifyBackup checks
 * the whole chain.
 *
 * Each batch asks for the scrobbles just older than the oldest one saved so far (keyset
 * paging), so scrobbles added, edited or deleted elsewhere in the history meanwhile can't
 * shift batches into duplicates or gaps.
 *
 * @param state      backup progress (see newBackup)
 * @param fetchPage  (page, {user, to, limit}) -> API response body of user.getRecentTracks
 * @param saveBatch  ({id, rows, meta}) -> Promise   (one atomic write)
 * @param lastBatch  () -> Promise<{id, rows, meta} | null>
 * @param saveState  (state) -> Promise   (progress shown in the popup)
 * @param shouldStop () -> boolean | Promise<boolean>   (pause requested)
 */
export async function runBackup(state, { fetchPage, saveBatch, lastBatch, saveState, shouldStop = () => false, pauseMs = PAUSE_MS, wait = sleep, now = () => Math.floor(Date.now() / 1000) }) {
  state = { ...state, status: "running", error: null };

  // resume point = the control record of the last stored batch
  const last = await lastBatch();
  if (last) {
    state = { ...state, ...last.meta.next, batch: last.id + 1, saved: last.meta.savedTotal, total: state.total ?? last.meta.total };
    if (last.meta.last) {
      state = { ...state, status: "done", finishedAt: state.finishedAt ?? now(), updatedAt: now() };
      await saveState(state);
      return state;
    }
  }
  await saveState(state);

  for (;;) {
    if (await shouldStop()) {
      state = { ...state, status: "paused", updatedAt: now() };
      await saveState(state);
      return state;
    }
    let page;
    for (let attempt = 1; ; attempt++) {
      try {
        // to = cursor + 1 covers the cursor's second whether Last.fm's `to` is inclusive or not
        page = parsePage(await fetchPage(state.subPage, { user: state.user, to: state.cursor + 1, limit: PAGE_SIZE }));
        break;
      } catch (e) {
        const retryable = e?.code == null || RETRYABLE.has(e.code);
        if (!retryable || attempt >= MAX_TRIES) {
          state = { ...state, status: "error", error: e?.message || String(e), updatedAt: now() };
          await saveState(state);
          return state;
        }
        await wait(Math.min(60000, 2000 * 2 ** (attempt - 1)));
      }
    }
    // Nothing older than this batch only if Last.fm says this is its last page and the page
    // isn't full: a now-playing entry takes one of the page's slots, so counting the
    // scrobbles alone would end the backup early.
    const last = page.list.length < PAGE_SIZE && state.subPage >= page.totalPages;
    const step = nextStep(state, page.rows, { last });
    const rows = step.fresh.map(cleanTrack);
    const total = state.total ?? page.total; // count as of the first batch
    const times = rows.map(uts);
    const meta = {
      id: state.batch,
      user: state.user,
      startTo: state.startTo,
      from: position(state),
      next: { cursor: step.cursor, boundary: step.boundary, subPage: step.subPage },
      count: rows.length,
      newestUts: times.length ? Math.max(...times) : null,
      oldestUts: times.length ? Math.min(...times) : null,
      savedTotal: state.saved + rows.length,
      total,
      last: step.last,
      checksum: await checksum(rows),
      savedAt: now(),
    };
    await saveBatch({ id: meta.id, rows, meta });
    state = { ...state, ...meta.next, total, saved: meta.savedTotal, batch: meta.id + 1, updatedAt: now() };
    if (step.last) break;
    await saveState(state);
    await wait(pauseMs);
  }
  state = { ...state, status: "done", finishedAt: now(), updatedAt: now() };
  await saveState(state);
  return state;
}

const samePosition = (a, b) => a && b && a.cursor === b.cursor && a.subPage === b.subPage
  && JSON.stringify([...(a.boundary || [])].sort()) === JSON.stringify([...(b.boundary || [])].sort());

/**
 * Check a stored backup batch by batch against its control records.
 * @returns {ok, complete, batches, rows, problems: [string], warnings: [string]}
 */
export async function verifyBackup(batches) {
  const list = [...batches].sort((a, b) => a.id - b.id);
  const problems = [];
  const warnings = [];
  const keys = new Set();
  let duplicates = 0;
  let total = 0;
  let prev = null;
  for (const [i, b] of list.entries()) {
    const m = b.meta || {};
    const where = `batch ${b.id}`;
    if (b.id !== i + 1) problems.push(`${where}: expected batch ${i + 1} (missing batch?)`);
    if (m.id !== b.id) problems.push(`${where}: control record belongs to batch ${m.id}`);
    if (m.count !== b.rows.length) problems.push(`${where}: control record says ${m.count} rows, found ${b.rows.length}`);
    if (m.checksum !== (await checksum(b.rows))) problems.push(`${where}: checksum mismatch (rows changed or damaged)`);
    if (i === 0 && m.from?.cursor !== m.startTo) problems.push(`${where}: doesn't start at the backup's start time`);
    if (prev && !samePosition(prev.meta.next, m.from)) problems.push(`${where}: doesn't start where batch ${prev.id} ended (gap or overlap)`);
    const times = b.rows.map(uts);
    if (times.some((t, k) => k && t > times[k - 1])) problems.push(`${where}: rows out of order`);
    if (prev?.meta.oldestUts != null && m.newestUts != null && m.newestUts > prev.meta.oldestUts) {
      problems.push(`${where}: newer than batch ${prev.id} (overlap)`);
    }
    total += b.rows.length;
    if (m.savedTotal !== total) problems.push(`${where}: running total ${m.savedTotal}, counted ${total}`);
    if (prev?.meta.last) problems.push(`${where}: comes after the batch marked as last`);
    for (const r of b.rows) {
      const k = scrobbleKey(r);
      if (keys.has(k)) duplicates += 1;
      else keys.add(k);
    }
    prev = b;
  }
  if (duplicates) warnings.push(`${duplicates} scrobble(s) appear twice (same track, same second; possibly genuine double scrobbles)`);
  const complete = !!prev?.meta.last;
  // Against the source: Last.fm's own count of scrobbles up to the start of the backup.
  const expected = prev?.meta.total;
  if (complete && !Number.isInteger(expected)) problems.push("Last.fm's scrobble count is missing, completeness can't be checked");
  else if (complete && total < expected) {
    problems.push(`Last.fm reported ${expected} scrobbles, the backup has ${total} (missing scrobbles, `
      + "or some were deleted while the backup ran)");
  } else if (complete && total > expected) {
    warnings.push(`the backup has ${total} scrobbles, Last.fm reported ${expected} (scrobbles added to the past while it ran?)`);
  }
  return { ok: !problems.length, complete, batches: list.length, rows: total, problems, warnings };
}

/** JSON Lines: one Last.fm track object per line, batches in order (newest scrobble first). */
export function toJsonl(batches) {
  return [...batches]
    .sort((a, b) => a.id - b.id)
    .flatMap((b) => b.rows.map((r) => JSON.stringify(r)))
    .join("\n") + "\n";
}
