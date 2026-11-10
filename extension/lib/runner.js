// One scrobble run over all music services, independent of Chrome APIs (everything
// is injected) so it can be unit-tested.
//
// Each service has its own snapshot and is scrobbled independently: a service's
// snapshot only advances after Last.fm accepted its scrobbles, so a failed run is
// simply retried next time without losing or duplicating plays.
import {
  assignDayTimestamps, assignWindowTimestamps, daySnapshot, findNewDayPlays, findNewPlays, labelWindow,
  toTrack as ytmToTrack,
} from "./core.js";
import { toTrack as yandexToTrack } from "./yandex.js";

export const DAY = 24 * 3600;
export const RETRY_AFTER_FAILURE = 3 * 3600;
const RECENT_KEEP = 30;

/** Should an automatic (non-forced) run happen now? Times are unix seconds. */
export function isDue(state, now) {
  if (!state.lastAttemptAt) return true;
  const wait = state.lastError ? RETRY_AFTER_FAILURE : DAY;
  return now - state.lastAttemptAt >= wait;
}

/** Move pre-multi-service state (single YouTube Music snapshot at top level) into services.ytm. */
export function migrateState(state) {
  if (!state || state.services || !("snapshot" in state || "lastCheck" in state || "trackingSince" in state)) {
    return state || {};
  }
  const { snapshot, lastCheck, trackingSince, ...rest } = state;
  const ytm = { snapshot: snapshot ?? null, lastCheck: lastCheck ?? null, trackingSince: trackingSince ?? null };
  if (snapshot != null) ytm.everConnected = true;
  return { ...rest, services: { ytm } };
}

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

// ---------- service adapters ----------
// check(svc, now) -> {tracks (newest first, with timestamps), next (new service state), note?}

export function ytmAdapter({ connected, fetchHistory }) {
  return {
    id: "ytm",
    label: "YouTube Music",
    signedOut: "signed out — sign in at music.youtube.com",
    connected,
    async check(svc, now) {
      const history = await fetchHistory();
      const ids = history.map((h) => h.videoId).filter(Boolean);
      if (!ids.length) return { tracks: [], next: svc, note: "history is empty" };
      if (svc.snapshot == null) {
        return {
          tracks: [],
          next: { ...svc, snapshot: ids, lastCheck: now, trackingSince: now },
          note: `first run — saved a snapshot of ${plural(ids.length, "play")}; new plays are scrobbled from now on`,
        };
      }
      const fresh = findNewPlays(svc.snapshot, history);
      const converted = fresh
        .map((item) => {
          const t = ytmToTrack(item);
          return t && { ...t, window: labelWindow(item.played, now) }; // "Today", "Yesterday"…
        })
        .filter(Boolean);
      const tracks = assignWindowTimestamps(converted, now, svc.lastCheck ?? null);
      return { tracks, skipped: fresh.length - tracks.length, next: { ...svc, snapshot: ids, lastCheck: now } };
    },
  };
}

export function yandexAdapter({ connected, fetchHistory, fetchTracks }) {
  return {
    id: "yandex",
    label: "Yandex Music",
    signedOut: "not connected — reconnect Yandex Music",
    connected,
    async check(svc, now) {
      const entries = await fetchHistory();
      if (!entries.length) return { tracks: [], next: svc, note: "history is empty" };
      const snapshot = daySnapshot(entries);
      if (svc.snapshot == null) {
        return {
          tracks: [],
          next: { ...svc, snapshot, lastCheck: now, trackingSince: now },
          note: `first run — saved a snapshot of ${plural(entries.length, "play")}; new plays are scrobbled from now on`,
        };
      }
      const fresh = findNewDayPlays(svc.snapshot, entries);
      const missing = [...new Set(fresh.filter((e) => !e.model).map((e) => e.trackId))];
      const models = missing.length ? await fetchTracks(missing) : new Map();
      const converted = fresh
        .map((e) => {
          const t = yandexToTrack(e.model || models.get(e.trackId));
          return t && { ...t, date: e.date };
        })
        .filter(Boolean);
      const tracks = assignDayTimestamps(converted, now, svc.lastCheck ?? null).map(({ date, ...t }) => t);
      return { tracks, skipped: fresh.length - tracks.length, next: { ...svc, snapshot, lastCheck: now } };
    },
  };
}

// ---------- run ----------

/**
 * @param state     persisted state ({services: {id: svcState}, recent, …})
 * @param adapters  service adapters (see above)
 * @param scrobble  tracks -> Promise<{accepted, ignored}>
 * @returns {state, results: [{id, label, status, message}], newlyExpired: [id], message}
 *
 * Per service: not connected and never worked -> skipped silently; not connected or
 * login rejected after it worked before -> status "auth" (newlyExpired the first time);
 * other failures -> status "error" (retried sooner). A rejected Last.fm session
 * (error 9) aborts the whole run.
 */
export async function runAll(state, now, adapters, scrobble) {
  state = migrateState(state);
  const services = { ...(state.services || {}) };
  let recent = [...(state.recent || [])];
  const results = [];
  const newlyExpired = [];
  let transientError = null;
  let anyOk = false;

  for (const a of adapters) {
    const svc = services[a.id] || {};
    const known = !!svc.everConnected;
    const fail = (status, message) => {
      services[a.id] = { ...svc, status, message };
      results.push({ id: a.id, label: a.label, status, message });
      if (status === "auth" && known && svc.status !== "auth") newlyExpired.push(a.id);
      if (status === "error") transientError = `${a.label}: ${message}`;
    };

    if (!(await a.connected())) {
      if (known) fail("auth", a.signedOut);
      else services[a.id] = { ...svc, status: null, message: null };
      continue;
    }
    try {
      const { tracks, next, note, skipped = 0 } = await a.check(svc, now);
      let accepted = 0;
      let ignored = 0;
      if (tracks.length) ({ accepted, ignored } = await scrobble(tracks));
      let message = note || `scrobbled ${plural(accepted, "track")}`;
      if (ignored) message += ` (${ignored} ignored by Last.fm)`;
      if (skipped) message += `, skipped ${skipped} non-music/too-short`;
      services[a.id] = { ...next, everConnected: true, status: "ok", message, lastOkAt: now };
      results.push({ id: a.id, label: a.label, status: "ok", message, scrobbled: accepted });
      recent.push(...tracks.slice().reverse().map((t) => ({ source: a.id, text: `${t.artist} — ${t.track}` })));
      anyOk = true;
    } catch (e) {
      if (e?.name === "LastfmError" && e.code === 9) throw e; // Last.fm session revoked
      fail(e?.name === "AuthError" ? "auth" : "error", e?.message || String(e));
    }
  }

  const message = results.length
    ? results.map((r) => `${r.label}: ${r.message}`).join("\n")
    : "Sign in to YouTube Music or connect Yandex Music to start scrobbling";
  return {
    state: {
      ...state,
      services,
      recent: recent.slice(-RECENT_KEEP),
      lastAttemptAt: now,
      lastRunAt: anyOk ? now : state.lastRunAt ?? null,
      lastError: transientError,
      lastMessage: message,
    },
    results,
    newlyExpired,
    message,
  };
}
