// One scrobble run, independent of Chrome APIs (dependencies are injected) so it
// can be unit-tested. The snapshot is only advanced after Last.fm accepted the
// scrobbles, so a failed run is simply retried next time without losing plays.
import { assignTimestamps, findNewPlays, toTrack } from "./core.js";

export const DAY = 24 * 3600;
export const RETRY_AFTER_FAILURE = 3 * 3600;
const RECENT_KEEP = 30;

/** Should an automatic (non-forced) run happen now? `state` times are unix seconds. */
export function isDue(state, now) {
  if (!state.lastAttemptAt) return true;
  const wait = state.lastError ? RETRY_AFTER_FAILURE : DAY;
  return now - state.lastAttemptAt >= wait;
}

/**
 * @param state   persisted state: {snapshot?, lastCheck?, recent?}
 * @param deps    {fetchHistory(): Promise<entries>, scrobble(tracks): Promise<{accepted, ignored}>}
 * @returns {state, message, scrobbled}
 */
export async function runOnce(state, now, deps) {
  const history = await deps.fetchHistory();
  const ids = history.map((h) => h.videoId).filter(Boolean);
  const base = { ...state, lastAttemptAt: now, lastError: null };

  if (!ids.length) {
    return { state: { ...base, lastRunAt: now }, message: "History is empty — nothing to do", scrobbled: 0 };
  }
  if (state.snapshot == null) {
    return {
      state: { ...base, snapshot: ids, lastCheck: now, lastRunAt: now, trackingSince: now },
      message: `First run — saved a snapshot of ${ids.length} history entries; new plays will be scrobbled from now on`,
      scrobbled: 0,
    };
  }

  const fresh = findNewPlays(state.snapshot, history);
  const tracks = assignTimestamps(
    fresh.map(toTrack).filter(Boolean),
    now,
    state.lastCheck ?? null,
  );

  let accepted = 0;
  let ignored = 0;
  if (tracks.length) ({ accepted, ignored } = await deps.scrobble(tracks));

  const recent = [...(state.recent || []), ...tracks.slice().reverse().map((t) => `${t.artist} — ${t.track}`)].slice(-RECENT_KEEP);
  let message = `Scrobbled ${accepted} track${accepted === 1 ? "" : "s"}`;
  if (ignored) message += ` (${ignored} ignored by Last.fm)`;
  if (fresh.length > tracks.length) message += `, skipped ${fresh.length - tracks.length} non-music/too-short`;

  return {
    state: { ...base, snapshot: ids, lastCheck: now, lastRunAt: now, recent },
    message,
    scrobbled: accepted,
  };
}
