const $ = (id) => document.getElementById(id);
const send = (type, extra = {}) => chrome.runtime.sendMessage({ type, ...extra });

function chip(el, ok, text) {
  el.textContent = text;
  el.className = `chip ${ok ? "ok" : "bad"}`;
}

function ago(sec) {
  if (!sec) return "never";
  const d = Math.floor(Date.now() / 1000) - sec;
  if (d < 90) return "just now";
  if (d < 5400) return `${Math.round(d / 60)} min ago`;
  if (d < 129600) return `${Math.round(d / 3600)} h ago`;
  return `${Math.round(d / 86400)} days ago`;
}

function showMessage(text, isError) {
  $("message").textContent = text || "";
  $("message").className = isError ? "error" : "";
}

let showApiForm = false;
let pollTimer = null;

async function refresh() {
  const s = await send("status");

  chip($("ytm-status"), s.ytmSignedIn, s.ytmSignedIn ? "✓ Signed in" : "✗ Not signed in");
  $("ytm-signin").classList.toggle("hidden", s.ytmSignedIn);

  const needApi = !s.api || showApiForm;
  $("api-form").classList.toggle("hidden", !needApi);
  $("lfm-row").classList.toggle("hidden", needApi);
  if (s.api && showApiForm && !$("api-key").value) $("api-key").value = s.api.apiKey;
  $("api-cancel").classList.toggle("hidden", !s.api);
  chip($("lfm-status"), !!s.lastfm, s.lastfm ? `✓ ${s.lastfm.name}` : s.lastfmPending ? "… Waiting for approval" : "✗ Not connected");
  $("lfm-connect").classList.toggle("hidden", !!s.lastfm);
  $("lfm-connect").textContent = s.lastfmPending ? "Open Last.fm again" : "Connect Last.fm";
  $("lfm-pending").classList.toggle("hidden", !s.lastfmPending);
  clearTimeout(pollTimer);
  if (s.lastfmPending) pollTimer = setTimeout(refresh, 2000);
  $("lfm-disconnect").classList.toggle("hidden", !s.lastfm);

  const since = s.trackingSince ? `Tracking since ${new Date(s.trackingSince * 1000).toLocaleString()} · ` : "";
  $("tracking").textContent = s.hasSnapshot ? `${since}snapshot of ${s.snapshotSize} plays` : "";
  $("last-run").textContent = `Last successful run: ${ago(s.lastRunAt)}`;
  if (!$("message").dataset.sticky) showMessage(s.lastMessage, !!s.lastError);
  $("run-now").disabled = !s.lastfm;

  $("recent-card").classList.toggle("hidden", !s.recent.length);
  $("recent").replaceChildren(...s.recent.map((t) => Object.assign(document.createElement("li"), { textContent: t })));
}

async function action(button, type, busyText) {
  const label = button.textContent;
  button.disabled = true;
  button.textContent = busyText;
  try {
    const r = await send(type);
    if (r?.message) {
      showMessage(r.message, !!r.error);
      $("message").dataset.sticky = "1";
    }
  } finally {
    button.textContent = label;
    button.disabled = false;
    await refresh();
  }
}

$("run-now").onclick = () => action($("run-now"), "runNow", "Running…");
$("lfm-connect").onclick = () => action($("lfm-connect"), "connectLastfm", "Opening Last.fm…");
$("lfm-disconnect").onclick = () => action($("lfm-disconnect"), "disconnectLastfm", "…");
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
  if (!confirm("Forget the history snapshot? The next run will only take a new snapshot and scrobble nothing.")) return;
  await send("resetSnapshot");
  refresh();
};

refresh();
