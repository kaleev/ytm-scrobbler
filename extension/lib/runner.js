// One scrobble run over all music services, independent of Chrome APIs (everything
// is injected) so it can be unit-tested.
//
// Each service has its own snapshot and is scrobbled independently. New plays go
// into the service's outbox (with their final timestamps) together with the new
// snapshot, before anything is sent; each batch leaves the outbox once Last.fm
// acknowledged it. A failed or interrupted submission is resumed from the outbox on
// the next run, and the one batch that may have reached Last.fm without an answer
// is first checked against the user's Last.fm history, so plays are neither lost nor
// scrobbled twice.
import {
  assignDayTimestamps, assignWindowTimestamps, daySnapshot, findNewDayPlays, findNewPlays, labelWindow,
  toTrack as ytmToTrack,
} from "./core.js";
import { toTrack as yandexToTrack } from "./yandex.js";
import { SCROBBLE_BATCH } from "./lastfm.js";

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
// account() -> identity of the signed-in account; a snapshot belongs to one account.

export function ytmAdapter({ connected, account, fetchHistory }) {
  return {
    id: "ytm",
    label: "YouTube Music",
    signedOut: "signed out — sign in at music.youtube.com",
    connected,
    account,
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

export function yandexAdapter({ connected, account, fetchHistory, fetchTracks }) {
  return {
    id: "yandex",
    label: "Yandex Music",
    signedOut: "not connected — reconnect Yandex Music",
    connected,
    account,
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
 * @param scrobble  (tracks, onBatch) -> Promise<{accepted, ignored}>; awaits onBatch(count)
 *                  after each acknowledged batch
 * @param save      state -> Promise; persists progress mid-run (outbox checkpoints)
 * @param scrobbledAt  tracks -> Promise<Set of timestamps Last.fm already has among them>
 * @param lastfmUser   Last.fm account the scrobbles go to
 * @returns {state, results: [{id, label, status, message}], newlyExpired: [id], message}
 *
 * Per service: not connected and never worked -> skipped silently; not connected or
 * login rejected after it worked before -> status "auth" (newlyExpired the first time);
 * other failures -> status "error" (retried sooner). A rejected Last.fm session
 * (error 9) aborts the whole run; progress saved so far stays saved.
 *
 * Accounts: a service's snapshot is tied to the music account it was taken from; when
 * another account is signed in, that service starts over with a fresh snapshot instead
 * of treating the other account's history as new plays. Outboxes are tied to the
 * Last.fm user; when another Last.fm user is connected, plays still waiting for the
 * previous one are dropped rather than scrobbled to the wrong account.
 */
export async function runAll(state, now, adapters, scrobble,
  { save = async () => {}, scrobbledAt = null, lastfmUser = null } = {}) {
  state = migrateState(state);
  const services = { ...(state.services || {}) };
  const lastfmKey = lastfmUser?.toLowerCase() ?? null;
  const lastfmChanged = !!(lastfmKey && state.lastfmUser && state.lastfmUser !== lastfmKey);
  if (lastfmKey) state = { ...state, lastfmUser: lastfmKey };
  let recent = [...(state.recent || [])];
  const results = [];
  const newlyExpired = [];
  let transientError = null;
  let anyOk = false;
  const checkpoint = () => save({ ...state, services: { ...services } });

  for (const a of adapters) {
    let svc = services[a.id] || {};
    if (lastfmChanged && svc.outbox?.length) svc = { ...svc, outbox: [] };
    services[a.id] = svc;
    const known = !!svc.everConnected;
    const fail = (status, message) => {
      services[a.id] = { ...services[a.id], status, message };
      results.push({ id: a.id, label: a.label, status, message });
      if (status === "auth" && known && svc.status !== "auth") newlyExpired.push(a.id);
      if (status === "error") transientError = `${a.label}: ${message}`;
    };

    if (!(await a.connected())) {
      if (known) fail("auth", a.signedOut);
      else services[a.id] = { ...svc, status: null, message: null };
      continue;
    }
    let accepted = 0;
    let ignored = 0;
    const remember = (tracks) => // tracks are newest first; recent is oldest first
      recent.push(...tracks.slice().reverse().map((t) => ({ source: a.id, text: `${t.artist} — ${t.track}` })));
    // Send the outbox; drop each batch from it (and save) as soon as Last.fm acknowledged it.
    const flush = async () => {
      const outbox = services[a.id].outbox || [];
      if (!outbox.length) return;
      let done = 0;
      try {
        const r = await scrobble(outbox, async (count) => {
          done += count;
          services[a.id] = { ...services[a.id], outbox: outbox.slice(done) };
          await checkpoint();
        });
        done = outbox.length;
        accepted += r.accepted;
        ignored += r.ignored;
      } finally {
        remember(outbox.slice(0, done));
      }
    };
    try {
      let switched = false;
      if (a.account) {
        const id = await a.account();
        if (!id) throw new Error("could not identify the signed-in account");
        switched = !!(svc.account && svc.account !== id);
        services[a.id] = switched
          ? { ...svc, account: id, snapshot: null, lastCheck: null, trackingSince: null }
          : { ...svc, account: id };
      }
      const leftover = services[a.id].outbox || [];
      if (leftover.length) {
        // The first batch may have reached Last.fm before the previous run failed.
        const head = leftover.slice(0, SCROBBLE_BATCH);
        if (!scrobbledAt) throw new Error("cannot verify an interrupted submission");
        const have = await scrobbledAt(head);
        const resend = head.filter((t) => !have.has(t.timestamp));
        services[a.id] = { ...services[a.id], outbox: [...resend, ...leftover.slice(SCROBBLE_BATCH)] };
        accepted += head.length - resend.length;
        remember(head.filter((t) => have.has(t.timestamp)));
        await checkpoint();
        await flush();
      }
      const { tracks, next, note, skipped = 0 } = await a.check(services[a.id], now);
      services[a.id] = { ...services[a.id], ...next, outbox: tracks };
      if (tracks.length) await checkpoint();
      await flush();
      let message = (!accepted && note) || `scrobbled ${plural(accepted, "track")}`;
      if (switched) message = `switched to another account — ${message}`;
      if (ignored) message += ` (${ignored} ignored by Last.fm)`;
      if (skipped) message += `, skipped ${skipped} non-music/too-short`;
      services[a.id] = { ...services[a.id], outbox: [], everConnected: true, status: "ok", message, lastOkAt: now };
      results.push({ id: a.id, label: a.label, status: "ok", message, scrobbled: accepted });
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
