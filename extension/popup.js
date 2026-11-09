const $ = (id) => document.getElementById(id);
const send = (type, extra = {}) => chrome.runtime.sendMessage({ type, ...extra });

function chip(el, state, text) {
  el.textContent = text;
  el.className = `chip ${state}`;
}

function ago(sec) {
  if (!sec) return "never";
  const d = Math.floor(Date.now() / 1000) - sec;
  if (d < 90) return "just now";
  if (d < 5400) return `${Math.round(d / 60)} min ago`;
  if (d < 129600) return `${Math.round(d / 3600)} h ago`;
  return `${Math.round(d / 86400)} days ago`;
}

const date = (sec) => new Date(sec * 1000).toLocaleDateString();

function showMessage(text, isError) {
  $("message").textContent = text || "";
  $("message").className = isError ? "error" : "";
}

/** "Tracking since … · snapshot of N plays" + last result for a service. */
function serviceInfo(s) {
  const lines = [];
  if (s.snapshotSize) {
    const since = s.trackingSince ? `Tracking since ${date(s.trackingSince)} · ` : "";
    lines.push(`${since}snapshot of ${s.snapshotSize} plays`);
  }
  if (s.message) lines.push(`Last run: ${s.message}`);
  return lines.join("\n");
}

const SOURCE_TAG = { ytm: "YT", yandex: "YA" };

let showApiForm = false;
let pollTimer = null;

async function refresh() {
  const s = await send("status");

  // YouTube Music
  const y = s.ytm;
  if (y.disabled) chip($("ytm-status"), "", "Disconnected");
  else if (y.signedIn) chip($("ytm-status"), y.status === "auth" ? "bad" : "ok", y.status === "auth" ? "⚠ Login problem" : "✓ Signed in");
  else chip($("ytm-status"), "bad", y.status === "auth" ? "⚠ Signed out" : "✗ Not signed in");
  $("ytm-connect").classList.toggle("hidden", !y.disabled);
  $("ytm-disconnect").classList.toggle("hidden", y.disabled);
  $("ytm-signin").classList.toggle("hidden", y.disabled || (y.signedIn && y.status !== "auth"));
  $("ytm-info").textContent = serviceInfo(y);

  // Yandex Music
  const ya = s.yandex;
  if (ya.connected && ya.status === "auth") chip($("ya-status"), "bad", "⚠ Login expired");
  else if (ya.connected) chip($("ya-status"), "ok", `✓ ${ya.name || "Connected"}`);
  else if (ya.pending) chip($("ya-status"), "", "… Waiting for Yandex");
  else chip($("ya-status"), "bad", "✗ Not connected");
  const needsConnect = !ya.connected || ya.status === "auth";
  $("ya-connect").classList.toggle("hidden", !needsConnect);
  $("ya-connect").textContent = ya.connected ? "Reconnect" : ya.pending ? "Open Yandex again" : "Connect Yandex Music";
  $("ya-disconnect").classList.toggle("hidden", !ya.connected);
  $("ya-pending").classList.toggle("hidden", !ya.pending);
  $("ya-paste-toggle").classList.toggle("hidden", !needsConnect);
  $("ya-error").textContent = ya.connectError ? `Couldn't connect: ${ya.connectError}` : "";
  let yaInfo = serviceInfo(ya);
  if (ya.connected && ya.expiresAt) yaInfo = `Login valid until ${date(ya.expiresAt)}${yaInfo ? `\n${yaInfo}` : ""}`;
  $("ya-info").textContent = yaInfo;

  // Last.fm
  const needApi = !s.api || showApiForm;
  $("api-form").classList.toggle("hidden", !needApi);
  $("lfm-row").classList.toggle("hidden", needApi);
  if (s.api && showApiForm && !$("api-key").value) $("api-key").value = s.api.apiKey;
  $("api-cancel").classList.toggle("hidden", !s.api);
  chip($("lfm-status"), s.lastfm ? "ok" : "bad", s.lastfm ? `✓ ${s.lastfm.name}` : s.lastfmPending ? "… Waiting for approval" : "✗ Not connected");
  $("lfm-connect").classList.toggle("hidden", !!s.lastfm);
  $("lfm-connect").textContent = s.lastfmPending ? "Open Last.fm again" : "Connect Last.fm";
  $("lfm-pending").classList.toggle("hidden", !s.lastfmPending);
  $("lfm-disconnect").classList.toggle("hidden", !s.lastfm);

  // Scrobbling
  $("last-run").textContent = `Last successful run: ${ago(s.lastRunAt)}`;
  if (!$("message").dataset.sticky) showMessage(s.lastMessage, !!s.lastError);
  $("run-now").disabled = !s.lastfm;

  $("recent-card").classList.toggle("hidden", !s.recent.length);
  $("recent").replaceChildren(...s.recent.map((r) => {
    const li = document.createElement("li");
    const tag = Object.assign(document.createElement("span"), { className: `tag ${r.source}`, textContent: SOURCE_TAG[r.source] || "" });
    li.append(tag, ` ${r.text}`);
    return li;
  }));

  clearTimeout(pollTimer);
  if (s.lastfmPending || ya.pending) pollTimer = setTimeout(refresh, 2000);
}

async function action(button, type, busyText, extra = {}) {
  const label = button.textContent;
  button.disabled = true;
  button.textContent = busyText;
  try {
    const r = await send(type, extra);
    if (r?.message) {
      showMessage(r.message, !!r.error);
      $("message").dataset.sticky = "1";
    }
    return r;
  } finally {
    button.textContent = label;
    button.disabled = false;
    await refresh();
  }
}

$("run-now").onclick = () => action($("run-now"), "runNow", "Running…");
$("lfm-connect").onclick = () => action($("lfm-connect"), "connectLastfm", "Opening Last.fm…");
$("lfm-disconnect").onclick = () => action($("lfm-disconnect"), "disconnectLastfm", "…");
$("ytm-connect").onclick = () => action($("ytm-connect"), "connectYtm", "Connecting…");
$("ytm-disconnect").onclick = () => {
  if (confirm("Stop scrobbling YouTube Music? You stay signed in to YouTube in Chrome. Its history snapshot is kept, so connecting again later scrobbles what you played meanwhile.")) {
    action($("ytm-disconnect"), "disconnectYtm", "…");
  }
};
$("ya-connect").onclick = () => action($("ya-connect"), "connectYandex", "Opening Yandex…");
$("ya-disconnect").onclick = () => {
  if (confirm("Disconnect Yandex Music? Its history snapshot is kept, so reconnecting later scrobbles what you played meanwhile.")) {
    action($("ya-disconnect"), "disconnectYandex", "…");
  }
};
$("ya-paste-toggle").onclick = (e) => {
  e.preventDefault();
  $("ya-paste").classList.toggle("hidden");
};
$("ya-token-save").onclick = async () => {
  const r = await action($("ya-token-save"), "saveYandexToken", "Checking…", { token: $("ya-token").value });
  if (!r?.error) {
    $("ya-token").value = "";
    $("ya-paste").classList.add("hidden");
  }
};
$("api-save").onclick = async () => {
  const btn = $("api-save");
  btn.disabled = true;
  btn.textContent = "Checking…";
  $("api-error").textContent = "";
  try {
    const r = await send("saveApi", { apiKey: $("api-key").value, secret: $("api-secret").value });
    if (r?.error) {
      $("api-error").textContent = r.message;
      return;
    }
    showApiForm = false;
    $("api-key").value = "";
    $("api-secret").value = "";
  } finally {
    btn.disabled = false;
    btn.textContent = "Save";
    refresh();
  }
};
$("api-cancel").onclick = () => {
  showApiForm = false;
  $("api-error").textContent = "";
  $("api-key").value = "";
  $("api-secret").value = "";
  refresh();
};
$("edit-api").onclick = (e) => {
  e.preventDefault();
  showApiForm = !showApiForm;
  refresh();
};
$("reset").onclick = async (e) => {
  e.preventDefault();
  if (!confirm("Forget all history snapshots? The next run will only take new snapshots and scrobble nothing.")) return;
  await send("resetSnapshot");
  refresh();
};

refresh();
