// Service worker: scheduling, YouTube Music + Last.fm plumbing, popup messages.
import * as lastfm from "./lib/lastfm.js";
import { fetchHistory, YTM_ORIGIN } from "./lib/ytm.js";
import { isDue, runOnce } from "./lib/runner.js";

const ALARM = "scrobble-check";
const ORIGIN_RULE_ID = 1;
const nowSec = () => Math.floor(Date.now() / 1000);

// ---------- storage ----------

const get = async (key, fallback) => (await chrome.storage.local.get(key))[key] ?? fallback;
const set = (key, value) => chrome.storage.local.set({ [key]: value });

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
    const c = await chrome.cookies.get({ url: YTM_ORIGIN, name });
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
          { header: "origin", operation: "set", value: YTM_ORIGIN },
          { header: "referer", operation: "set", value: `${YTM_ORIGIN}/` },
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

let running = null;

async function run({ force }) {
  if (running) return running;
  running = (async () => {
    const state = await get("state", {});
    const now = nowSec();
    if (!force && !isDue(state, now)) return { skipped: true, message: "Not due yet" };

    const session = await get("lastfmSession", null);
    const api = await apiCredentials();
    if (!api || !session) {
      const message = !api ? "Set your Last.fm API key first" : "Connect Last.fm first";
      return { message, error: true };
    }
    try {
      await ensureOriginRule();
      const result = await runOnce(state, now, {
        fetchHistory: async () => fetchHistory({ cookies: await ytmCookies() }),
        scrobble: (tracks) => lastfm.scrobble(tracks, { ...api, sessionKey: session.key }),
      });
      await set("state", { ...result.state, lastMessage: result.message });
      await setBadge(result.scrobbled ? String(result.scrobbled) : "", "#1f8a4c");
      return { message: result.message };
    } catch (e) {
      const message = e?.message || String(e);
      if (e?.code === 9) await chrome.storage.local.remove("lastfmSession"); // invalid session key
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

// ---------- Last.fm auth ----------

async function connectLastfm() {
  const api = await apiCredentials();
  if (!api) throw new Error("Set your Last.fm API key first");
  const redirect = chrome.identity.getRedirectURL("lastfm");
  const result = await chrome.identity.launchWebAuthFlow({ url: lastfm.authUrl(api.apiKey, redirect), interactive: true });
  const token = new URL(result).searchParams.get("token");
  if (!token) throw new Error("Last.fm did not return a token");
  const session = await lastfm.getSession(token, api);
  await set("lastfmSession", session);
  return session;
}

// ---------- status for popup ----------

async function status() {
  const [state, session, api, cookies] = await Promise.all([
    get("state", {}), get("lastfmSession", null), apiCredentials(), ytmCookies(),
  ]);
  return {
    ytmSignedIn: Object.keys(cookies).length > 0,
    lastfm: session ? { name: session.name } : null,
    api: api ? { apiKey: api.apiKey } : null,
    lastRunAt: state.lastRunAt || null,
    lastAttemptAt: state.lastAttemptAt || null,
    lastMessage: state.lastMessage || null,
    lastError: state.lastError || null,
    hasSnapshot: state.snapshot != null,
    recent: (state.recent || []).slice(-10).reverse(),
  };
}

// ---------- wiring ----------

chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create(ALARM, { periodInMinutes: 60 });
});
chrome.runtime.onStartup.addListener(() => {
  chrome.alarms.create(ALARM, { periodInMinutes: 60 });
  run({ force: false });
});
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM) run({ force: false });
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  const handlers = {
    status: () => status(),
    runNow: () => run({ force: true }),
    connectLastfm: async () => {
      await connectLastfm();
      return run({ force: true }); // first run takes the history snapshot
    },
    disconnectLastfm: async () => {
      await chrome.storage.local.remove("lastfmSession");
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
      if (previous?.apiKey !== apiKey) await chrome.storage.local.remove("lastfmSession");
      return { ok: true };
    },
    resetSnapshot: async () => {
      const state = await get("state", {});
      await set("state", { ...state, snapshot: null, lastMessage: "Snapshot cleared — next run starts fresh" });
      return { ok: true };
    },
  };
  const handler = handlers[msg?.type];
  if (!handler) return false;
  handler().then(sendResponse, (e) => sendResponse({ error: true, message: e?.message || String(e) }));
  return true; // async response
});
