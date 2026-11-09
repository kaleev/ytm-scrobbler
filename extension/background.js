// Service worker: scheduling, music-service + Last.fm plumbing, notifications, popup messages.
import * as lastfm from "./lib/lastfm.js";
import * as ytm from "./lib/ytm.js";
import * as yandex from "./lib/yandex.js";
import { isDue, migrateState, runAll, yandexAdapter, ytmAdapter } from "./lib/runner.js";

const ALARM = "scrobble-check";
const ALARM_MINUTES = 60;
const ORIGIN_RULE_ID = 1;
const nowSec = () => Math.floor(Date.now() / 1000);

// ---------- storage ----------

const get = async (key, fallback) => (await chrome.storage.local.get(key))[key] ?? fallback;
const set = (key, value) => chrome.storage.local.set({ [key]: value });
const remove = (keys) => chrome.storage.local.remove(keys);

async function getState() {
  return migrateState(await get("state", {}));
}

// Each user enters their own Last.fm API account in the popup; stored only in this browser.
async function apiCredentials() {
  const stored = await get("lastfmApi", null);
  return stored?.apiKey && stored?.secret ? stored : null;
}

// ---------- YouTube Music ----------

async function ytmCookies() {
  const names = ["SAPISID", "__Secure-1PAPISID", "__Secure-3PAPISID"];
  const out = {};
  for (const name of names) {
    const c = await chrome.cookies.get({ url: ytm.YTM_ORIGIN, name });
    if (c) out[name] = c.value;
  }
  return out;
}

// The browser sends our own Origin (chrome-extension://…) on the extension's requests;
// make InnerTube calls look like they come from music.youtube.com.
async function ensureOriginRule() {
  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: [ORIGIN_RULE_ID],
    addRules: [{
      id: ORIGIN_RULE_ID,
      priority: 1,
      action: {
        type: "modifyHeaders",
        requestHeaders: [
          { header: "origin", operation: "set", value: ytm.YTM_ORIGIN },
          { header: "referer", operation: "set", value: `${ytm.YTM_ORIGIN}/` },
        ],
      },
      condition: {
        urlFilter: "||music.youtube.com/youtubei/",
        tabIds: [chrome.tabs.TAB_ID_NONE],
        resourceTypes: ["xmlhttprequest", "other"],
      },
    }],
  });
}

// ---------- run ----------

function adapters() {
  return [
    ytmAdapter({
      // usable = not turned off in the popup and signed in to music.youtube.com
      connected: async () => !(await get("ytmDisabled", false)) && Object.keys(await ytmCookies()).length > 0,
      fetchHistory: async () => {
        await ensureOriginRule();
        return ytm.fetchHistory({ cookies: await ytmCookies() });
      },
    }),
    yandexAdapter({
      connected: async () => !!(await get("yandexAuth", null))?.token,
      fetchHistory: async () => yandex.fetchHistory({ token: (await get("yandexAuth", null)).token }),
      fetchTracks: async (ids) => yandex.fetchTracks(ids, { token: (await get("yandexAuth", null)).token }),
    }),
  ];
}

let running = null;

async function run({ force }) {
  if (running) return running;
  running = (async () => {
    const state = await getState();
    const now = nowSec();
    if (!force && !isDue(state, now)) return { skipped: true, message: "Not due yet" };

    const session = await get("lastfmSession", null);
    const api = await apiCredentials();
    if (!api || !session) {
      return { message: !api ? "Set your Last.fm API key first" : "Connect Last.fm first", error: true };
    }
    try {
      const result = await runAll(state, now, adapters(), (tracks) =>
        lastfm.scrobble(tracks, { ...api, sessionKey: session.key }));
      await set("state", result.state);
      for (const id of result.newlyExpired) notifyExpired(id);
      const problem = result.results.some((r) => r.status === "auth" || r.status === "error");
      await setBadge(problem ? "!" : "", "#c62828");
      return { message: result.message, error: problem };
    } catch (e) {
      const message = e?.message || String(e);
      if (e?.code === 9) await remove("lastfmSession"); // Last.fm session revoked
      await set("state", { ...state, lastAttemptAt: now, lastError: message, lastMessage: `Error: ${message}` });
      await setBadge("!", "#c62828");
      return { message: `Error: ${message}`, error: true };
    }
  })();
  try {
    return await running;
  } finally {
    running = null;
  }
}

async function setBadge(text, color) {
  await chrome.action.setBadgeText({ text });
  if (text) await chrome.action.setBadgeBackgroundColor({ color });
}

// ---------- notifications ----------

const EXPIRED = {
  ytm: { title: "YouTube Music: signed out", message: "Sign in at music.youtube.com again to keep scrobbling." },
  yandex: { title: "Yandex Music: login expired", message: "Open YTM Scrobbler and reconnect Yandex Music." },
};

function notifyExpired(id) {
  const n = EXPIRED[id];
  if (!n) return;
  chrome.notifications.create(`expired-${id}`, {
    type: "basic",
    iconUrl: "icons/icon-128.png",
    title: n.title,
    message: n.message,
    priority: 1,
  });
}

chrome.notifications.onClicked.addListener((notificationId) => {
  if (notificationId === "expired-ytm") chrome.tabs.create({ url: ytm.YTM_ORIGIN });
  if (notificationId === "expired-yandex") startYandexConnect().catch(() => {});
  chrome.notifications.clear(notificationId);
});

// ---------- Last.fm auth ----------
// Desktop-style flow: get a token, open last.fm's approval page in a normal tab
// (the user can log in there first), then exchange the token once approved.
// We try to complete when that tab navigates or closes, and whenever the popup asks
// for status, so it doesn't matter which page last.fm ends up on.

const PENDING_TTL = 3600; // Last.fm tokens are valid for 60 minutes

async function startLastfmConnect() {
  const api = await apiCredentials();
  if (!api) throw new Error("Set your Last.fm API key first");
  const token = await lastfm.getToken(api);
  const tab = await chrome.tabs.create({ url: lastfm.authUrl(api.apiKey, token) });
  await set("pendingAuth", { token, tabId: tab.id, createdAt: nowSec() });
  return { pending: true, message: "Approve access in the Last.fm tab" };
}

let completing = null;

/** Returns true if a pending approval was turned into a session. */
async function completeLastfmConnect() {
  if (completing) return completing;
  completing = (async () => {
    const pending = await get("pendingAuth", null);
    if (!pending) return false;
    if (nowSec() - pending.createdAt > PENDING_TTL) {
      await remove("pendingAuth");
      return false;
    }
    const api = await apiCredentials();
    if (!api) return false;
    let session;
    try {
      session = await lastfm.getSession(pending.token, api);
    } catch (e) {
      if (e.code === lastfm.TOKEN_NOT_AUTHORIZED) return false; // not approved yet
      await remove("pendingAuth");
      throw e;
    }
    await set("lastfmSession", session);
    await remove("pendingAuth");
    chrome.tabs.remove(pending.tabId).catch(() => {});
    run({ force: true }); // first run takes the history snapshots
    return true;
  })();
  try {
    return await completing;
  } finally {
    completing = null;
  }
}

// ---------- Yandex Music auth ----------
// Implicit OAuth in a normal tab: after "Allow", Yandex redirects to
// https://music.yandex.ru/#access_token=…; we read it from the tab URL (host permission
// for music.yandex.ru), store it and close the tab. Tokens last about a year.

const YANDEX_PENDING_TTL = 30 * 60;

async function startYandexConnect() {
  const tab = await chrome.tabs.create({ url: yandex.AUTHORIZE_URL });
  await set("pendingYandex", { tabId: tab.id, createdAt: nowSec() });
  return { pending: true, message: "Allow access in the Yandex tab" };
}

async function saveYandexToken(token, expiresIn) {
  const account = await yandex.accountInfo({ token }); // validates the token
  await set("yandexAuth", {
    token,
    login: account.login,
    name: account.name,
    savedAt: nowSec(),
    expiresAt: expiresIn ? nowSec() + expiresIn : null,
  });
  await remove("pendingYandex");
  return account;
}

async function onYandexTab(tabId, url) {
  const pending = await get("pendingYandex", null);
  if (pending?.tabId !== tabId) return;
  const parsed = yandex.tokenFromRedirect(url);
  if (!parsed) return;
  chrome.tabs.remove(tabId).catch(() => {});
  try {
    await saveYandexToken(parsed.token, parsed.expiresIn);
    run({ force: true }); // first Yandex run takes its history snapshot
  } catch (e) {
    await set("yandexConnectError", e?.message || String(e));
  }
}

// ---------- tab events (Last.fm + Yandex auth) ----------

chrome.tabs.onUpdated.addListener(async (tabId, info, tab) => {
  const url = info.url || tab?.url;
  if (url && url.includes("access_token=")) onYandexTab(tabId, url);
  if (info.status === "complete") {
    const pending = await get("pendingAuth", null);
    if (pending?.tabId === tabId) completeLastfmConnect().catch(() => {});
  }
});
chrome.tabs.onRemoved.addListener(async (tabId) => {
  const pending = await get("pendingAuth", null);
  if (pending?.tabId === tabId) completeLastfmConnect().catch(() => {});
  const py = await get("pendingYandex", null);
  if (py?.tabId === tabId) setTimeout(() => remove("pendingYandex"), 3000); // allow a racing token save
});

// ---------- status for popup ----------

async function status() {
  try {
    await completeLastfmConnect();
  } catch {}
  const [state, session, api, cookies, pending, yAuth, yPending, yError, ytmDisabled] = await Promise.all([
    getState(), get("lastfmSession", null), apiCredentials(), ytmCookies(), get("pendingAuth", null),
    get("yandexAuth", null), get("pendingYandex", null), get("yandexConnectError", null), get("ytmDisabled", false),
  ]);
  const svc = (id) => state.services?.[id] || {};
  const summary = (s, size) => ({
    status: s.status || null,
    message: s.message || null,
    trackingSince: s.trackingSince || null,
    snapshotSize: size,
  });
  const yCounts = svc("yandex").snapshot?.counts;
  return {
    lastfm: session ? { name: session.name } : null,
    lastfmPending: !session && !!pending,
    api: api ? { apiKey: api.apiKey } : null,
    ytm: {
      ...summary(svc("ytm"), svc("ytm").snapshot?.length || 0),
      signedIn: Object.keys(cookies).length > 0,
      disabled: ytmDisabled,
    },
    yandex: {
      ...summary(svc("yandex"), yCounts ? Object.values(yCounts).reduce((a, b) => a + b, 0) : 0),
      connected: !!yAuth?.token,
      name: yAuth?.name || null,
      expiresAt: yAuth?.expiresAt || null,
      pending: !yAuth?.token && !!yPending && nowSec() - yPending.createdAt < YANDEX_PENDING_TTL,
      connectError: yError,
    },
    lastRunAt: state.lastRunAt || null,
    lastMessage: state.lastMessage || null,
    lastError: state.lastError || null,
    recent: (state.recent || []).slice(-10).reverse()
      .map((r) => (typeof r === "string" ? { source: "ytm", text: r } : r)),
  };
}

// A deliberate disconnect shouldn't later be reported as an expired login.
// The snapshot is kept, so reconnecting continues from where it stopped.
async function forgetLogin(id) {
  const state = await getState();
  const s = state.services?.[id];
  if (!s) return;
  await set("state", { ...state, services: { ...state.services, [id]: { ...s, everConnected: false, status: null, message: null } } });
}

// ---------- wiring ----------

// Hourly check; whether a run is due is decided by wall-clock time (isDue), so time
// asleep counts and a missed alarm fires once on wake. Chrome doesn't guarantee alarms
// persist, so make sure ours exists whenever the service worker starts, not only on
// install/browser start.
async function ensureAlarm() {
  const alarm = await chrome.alarms.get(ALARM);
  // (re)create if missing or if its period differs (e.g. left over from a test build)
  if (alarm?.periodInMinutes !== ALARM_MINUTES) {
    await chrome.alarms.create(ALARM, { periodInMinutes: ALARM_MINUTES });
  }
}
ensureAlarm();

chrome.runtime.onInstalled.addListener(() => ensureAlarm());
chrome.runtime.onStartup.addListener(async () => {
  await ensureAlarm();
  run({ force: false });
});
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM) run({ force: false });
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  const handlers = {
    status: () => status(),
    runNow: () => run({ force: true }),
    connectLastfm: () => startLastfmConnect(),
    disconnectLastfm: async () => {
      await remove(["lastfmSession", "pendingAuth"]);
      return { ok: true };
    },
    saveApi: async () => {
      const apiKey = (msg.apiKey || "").trim();
      const secret = (msg.secret || "").trim();
      if (!apiKey || !secret) throw new Error("Both API key and shared secret are required");
      await lastfm.validateCredentials({ apiKey, secret });
      const previous = await get("lastfmApi", null);
      await set("lastfmApi", { apiKey, secret });
      // Last.fm sessions belong to the API key that created them
      if (previous?.apiKey !== apiKey) await remove("lastfmSession");
      return { ok: true };
    },
    connectYandex: async () => {
      await remove("yandexConnectError");
      return startYandexConnect();
    },
    saveYandexToken: async () => {
      const raw = (msg.token || "").trim();
      const parsed = yandex.tokenFromRedirect(raw) || (raw ? { token: raw, expiresIn: null } : null);
      if (!parsed) throw new Error("Paste the token (or the whole music.yandex.ru/#access_token=… URL)");
      await remove("yandexConnectError");
      const account = await saveYandexToken(parsed.token, parsed.expiresIn);
      run({ force: true });
      return { ok: true, message: `Connected Yandex Music as ${account.name}` };
    },
    disconnectYandex: async () => {
      await remove(["yandexAuth", "pendingYandex", "yandexConnectError"]);
      await forgetLogin("yandex");
      return { ok: true };
    },
    // YouTube Music uses the browser's Google login, which we don't touch:
    // "disconnect" only stops the extension from reading YouTube Music history.
    disconnectYtm: async () => {
      await set("ytmDisabled", true);
      await forgetLogin("ytm");
      return { ok: true };
    },
    connectYtm: async () => {
      await remove("ytmDisabled");
      if (!Object.keys(await ytmCookies()).length) {
        await chrome.tabs.create({ url: ytm.YTM_ORIGIN });
        return { message: "Sign in at music.youtube.com, then click Run now" };
      }
      return run({ force: true });
    },
    resetSnapshot: async () => {
      const state = await getState();
      const services = Object.fromEntries(
        Object.entries(state.services || {}).map(([id, s]) => [id, { ...s, snapshot: null, trackingSince: null }]),
      );
      await set("state", { ...state, services, lastMessage: "Snapshots cleared — the next run starts fresh" });
      return { ok: true };
    },
  };
  const handler = handlers[msg?.type];
  if (!handler) return false;
  handler().then(sendResponse, (e) => sendResponse({ error: true, message: e?.message || String(e) }));
  return true; // async response
});
