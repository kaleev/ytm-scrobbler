import { ORIGIN, FIELDS, createClient, groupScrobbles, applyChange, planEdits } from "./lib/lfmweb.js";
import { findDuplicates } from "./lib/dupes.js";

const $ = (id) => document.getElementById(id);
const domParser = new DOMParser();
const parseHtml = (text) => domParser.parseFromString(text, "text/html");

// ---------- last.fm tab bridge ----------
// Requests run inside a (background) last.fm tab: same origin as the site, so they carry
// the login and CSRF cookies and pass Last.fm's CSRF checks like the site's own requests.

let helperTabId = null;

function waitForLoad(tabId) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => done(new Error("last.fm took too long to load")), 60000);
    function done(err) {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      err ? reject(err) : resolve();
    }
    function onUpdated(id, info) {
      if (id === tabId && info.status === "complete") done();
    }
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.get(tabId).then((t) => t.status === "complete" && done(), () => done(new Error("last.fm tab was closed")));
  });
}

async function helperTab() {
  if (helperTabId != null) {
    try {
      const t = await chrome.tabs.get(helperTabId);
      if (t.discarded) await chrome.tabs.reload(helperTabId);
      if (t.discarded || t.status !== "complete") await waitForLoad(helperTabId);
      return helperTabId;
    } catch {
      helperTabId = null; // closed by the user
    }
  }
  const tab = await chrome.tabs.create({ url: `${ORIGIN}/home`, active: false });
  helperTabId = tab.id;
  // don't let Chrome's Memory Saver throw the tab away in the middle of a long read
  await chrome.tabs.update(tab.id, { autoDiscardable: false }).catch(() => {});
  await waitForLoad(tab.id);
  return tab.id;
}

/** Reload the helper tab (a hidden tab can get frozen by Chrome and stop answering). */
async function resetHelperTab() {
  if (helperTabId == null) return;
  try {
    await chrome.tabs.reload(helperTabId);
    await waitForLoad(helperTabId);
  } catch {
    chrome.tabs.remove(helperTabId).catch(() => {});
    helperTabId = null;
  }
}

window.addEventListener("pagehide", () => {
  if (helperTabId != null) chrome.tabs.remove(helperTabId).catch(() => {});
});

const REQUEST_TIMEOUT = 30000;

function withTimeout(promise, ms, message) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); }),
  ]).finally(() => clearTimeout(timer));
}

async function inTab(func, args = [], timeoutMs = REQUEST_TIMEOUT + 15000) {
  const tabId = await helperTab();
  const run = chrome.scripting.executeScript({ target: { tabId }, func, args });
  const [res] = await withTimeout(run, timeoutMs, "the last.fm tab stopped responding");
  return res?.result;
}

// Runs inside the last.fm page.
function pageFetch(url, { method = "GET", body = null, headers = {} } = {}, timeoutMs = 30000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  return fetch(url, { method, body, headers, credentials: "include", signal: ctrl.signal })
    .then(async (r) => ({ status: r.status, url: r.url, text: await r.text() }))
    .catch((e) => ({ error: e?.name === "AbortError" ? "timed out" : String(e) }))
    .finally(() => clearTimeout(timer));
}

// Runs inside the last.fm page.
function pageUser() {
  const href = document.querySelector("a.auth-link")?.getAttribute("href") || "";
  const m = href.match(/\/user\/([^/?#]+)/);
  return m ? decodeURIComponent(m[1]) : null;
}

// ---------- stop / activity ----------

let stopRequested = false;
const activity = { requests: 0, retries: 0, current: "" };

function checkStop() {
  if (stopRequested) throw new Error("Stopped");
}

/**
 * One request through the last.fm tab. Reads (GET) that time out or fail are retried
 * after reloading the tab; edits (POST) are not, so an edit is never sent twice.
 */
async function http(url, opts = {}) {
  const isRead = (opts.method || "GET") === "GET";
  const attempts = isRead ? 3 : 1;
  for (let i = 1; ; i++) {
    checkStop();
    activity.requests += 1;
    activity.current = decodeURIComponent(new URL(url).pathname.split("/library/music/")[1] || new URL(url).pathname)
      .replace("+noredirect/", "").replace(/\+/g, " ") + (new URL(url).searchParams.get("page") ? ` p.${new URL(url).searchParams.get("page")}` : "");
    try {
      const r = await inTab(pageFetch, [url, opts, REQUEST_TIMEOUT]);
      if (!r) throw new Error("couldn't run the request in the last.fm tab");
      if (r.error) throw new Error(`last.fm request failed: ${r.error}`);
      return r;
    } catch (e) {
      if (i >= attempts || stopRequested) throw e;
      activity.retries += 1;
      await resetHelperTab();
    }
  }
}

const client = createClient({ http, parseHtml });

// ---------- login ----------

let user = null;

async function checkLogin() {
  const chip = $("login");
  chip.className = "chip";
  chip.textContent = "Checking last.fm login…";
  $("login-check").classList.add("hidden");
  try {
    user = await inTab(pageUser);
  } catch (e) {
    user = null;
    chip.textContent = `Can't reach last.fm: ${e.message}`;
  }
  if (user) {
    chip.className = "chip ok";
    chip.textContent = `✓ last.fm: ${user}`;
  } else {
    chip.className = "chip bad";
    if (!chip.textContent.startsWith("Can't")) chip.textContent = "✗ Not logged in to last.fm in this browser";
    $("login-check").classList.remove("hidden");
    if (helperTabId != null) chrome.tabs.update(helperTabId, { active: true, url: `${ORIGIN}/login` }).catch(() => {});
  }
  updatePlan();
  return user;
}

$("login-check").onclick = async () => {
  if (helperTabId != null) {
    await chrome.tabs.reload(helperTabId).catch(() => { helperTabId = null; });
  }
  checkLogin();
};

// ---------- duplicate artists ----------

const KINDS = [
  ["same", "Same name, written differently", "almost certainly the same artist", true],
  ["translit", "Russian vs. transliterated", "very likely the same artist", true],
  ["similar", "Similar spelling", "check before fixing: may be different artists", false],
];

$("scan").onclick = async () => {
  if (!user && !(await checkLogin())) return;
  const btn = $("scan");
  btn.disabled = true;
  stopRequested = false;
  const progress = $("scan-progress");
  try {
    const artists = await client.collectArtists(user, {
      onProgress: (p, pages, n) => { progress.textContent = `Reading your artists… page ${p} of ${pages} (${n} artists)`; },
    });
    const { groups, collabs } = findDuplicates(artists);
    progress.textContent = `${artists.length} artists: ${groups.length} possible duplicate group(s), ${collabs.length} collaboration(s).`;
    renderDupes(groups, collabs);
  } catch (e) {
    progress.textContent = `Error: ${e.message}`;
  } finally {
    btn.disabled = false;
  }
};

const nameSpan = (name, count, cls = "") => {
  const span = document.createElement("span");
  span.append(Object.assign(document.createElement("span"), { className: cls, textContent: name }),
    " ", Object.assign(document.createElement("span"), { className: "count", textContent: `(${count})` }));
  return span;
};

const joined = (nodes) => {
  const span = document.createElement("span");
  nodes.forEach((n, i) => span.append(...(i ? [" · ", n] : [n])));
  return span;
};

/** Put names into "Find scrobbles", suggest the new artist name and run it. */
function loadIntoEditor(names, target, li) {
  $("artists").value = names.join("\n");
  $("new-artist").value = target || "";
  li?.classList.add("done");
  $("find-card").scrollIntoView({ behavior: "smooth" });
  $("find").click();
}

function renderDupes(groups, collabs) {
  const box = $("dupes");
  const sections = KINDS.map(([kind, title, note, open]) => {
    const items = groups.filter((g) => g.kind === kind);
    if (!items.length) return null;
    const details = Object.assign(document.createElement("details"), { open });
    const summary = document.createElement("summary");
    summary.append(`${title} (${items.length}) `, Object.assign(document.createElement("span"), { className: "muted", textContent: `— ${note}` }));
    const ul = Object.assign(document.createElement("ul"), { className: "dupe-list" });
    ul.append(...items.map((g) => {
      const li = document.createElement("li");
      g.li = li;
      g.selected = open; // sure kinds start ticked, "similar" ones don't
      const box = Object.assign(document.createElement("input"), { type: "checkbox", checked: g.selected });
      box.onchange = () => { g.selected = box.checked; updateBatch(); };
      g.box = box;
      const names = document.createElement("span");
      const drawNames = () => {
        names.replaceChildren(joined(g.names.map((n) => {
          const sp = nameSpan(n.name, n.count, n.name === g.target ? "target" : "pick");
          sp.title = n.name === g.target ? "Everything is renamed to this spelling" : "Click to rename everything to this spelling instead";
          sp.onclick = () => { g.target = n.name; drawNames(); };
          return sp;
        })));
      };
      drawNames();
      const status = Object.assign(document.createElement("span"), { className: "status" });
      g.status = status;
      const btn = Object.assign(document.createElement("button"), { className: "small secondary", textContent: "Review" });
      btn.title = "Load the other spellings into “Find scrobbles” to look at them before renaming";
      // scrobbles already under the target name need no change: don't read them
      btn.onclick = () => loadIntoEditor(g.names.map((n) => n.name).filter((n) => n !== g.target), g.target, li);
      li.append(box, names, status, btn);
      return li;
    }));
    details.append(summary, ul);
    return details;
  }).filter(Boolean);

  if (collabs.length) {
    const details = document.createElement("details");
    const summary = document.createElement("summary");
    summary.append(`Collaborations (${collabs.length}) `, Object.assign(document.createElement("span"), {
      className: "muted", textContent: "— scrobbled as one artist; parts that are also artists of their own are listed",
    }));
    const ul = Object.assign(document.createElement("ul"), { className: "dupe-list" });
    ul.append(...collabs.map((c) => {
      const li = document.createElement("li");
      const parts = c.parts.map((p) => (p.artist ? nameSpan(p.artist.name, p.artist.count) : Object.assign(document.createElement("span"), { className: "missing", textContent: p.part })));
      const text = document.createElement("span");
      text.append(nameSpan(c.name, c.count, "target"), " → ", joined(parts));
      const main = c.parts.map((p) => p.artist).filter(Boolean).sort((a, b) => b.count - a.count)[0];
      const btn = Object.assign(document.createElement("button"), { className: "small secondary", textContent: "Open" });
      btn.title = `Load “${c.name}” into “Find scrobbles”, suggesting “${main.name}” as the artist`;
      btn.onclick = () => loadIntoEditor([c.name], main.name, li);
      li.append(text, btn);
      return li;
    }));
    details.append(summary, ul);
    sections.push(details);
  }
  dupeGroups = groups;
  box.replaceChildren(...sections);
  box.classList.toggle("hidden", !sections.length);
  $("batch").classList.toggle("hidden", !groups.length);
  updateBatch();
}

// ---------- fix selected duplicate groups in one go ----------

let dupeGroups = [];

function updateBatch() {
  const n = dupeGroups.filter((g) => g.selected && !g.done).length;
  $("fix-selected").textContent = n ? `Fix ${n} selected group(s)` : "Fix selected";
  $("fix-selected").disabled = !n || applying || !user;
}

$("dupes-all").onclick = (e) => {
  e.preventDefault();
  const visible = dupeGroups.filter((g) => !g.done && g.li.closest("details").open);
  const on = !visible.every((g) => g.selected);
  for (const g of visible) { g.selected = on; g.box.checked = on; }
  updateBatch();
};

$("fix-selected").onclick = async () => {
  const todo = dupeGroups.filter((g) => g.selected && !g.done);
  const createRule = $("dupe-rule").checked;
  const lines = todo.slice(0, 15).map((g) => `• ${g.names.filter((n) => n.name !== g.target).map((n) => n.name).join(", ")} → ${g.target}`);
  if (todo.length > 15) lines.push(`… and ${todo.length - 15} more`);
  if (!confirm(`Rename on Last.fm (all scrobbles of these spellings)${createRule ? ", creating automatic edit rules" : ""}:\n\n${lines.join("\n")}\n\nLast.fm has no undo, but you can always edit them back the same way.`)) return;

  applying = true;
  stopRequested = false;
  updateBatch();
  updatePlan();
  $("stop-apply").classList.remove("hidden");
  $("log-card").classList.remove("hidden");
  $("log").replaceChildren();
  $("debug").classList.add("hidden");
  runLog = { started: new Date().toISOString(), createRule, batch: true, entries: [] };
  let edits = 0;
  let failed = 0;
  let groupsDone = 0;

  for (const [gi, g] of todo.entries()) {
    if (stopRequested) break;
    const from = g.names.map((n) => n.name).filter((n) => n !== g.target);
    const head = `${from.join(", ")} → ${g.target}`;
    g.status.textContent = "reading…";
    try {
      const all = [];
      for (const name of from) {
        $("apply-progress").textContent = `Group ${gi + 1} of ${todo.length}: reading “${name}”…`;
        all.push(...(await client.collectScrobbles(user, name, {
          onProgress: (n) => { checkStop(); $("apply-progress").textContent = `Group ${gi + 1} of ${todo.length}: reading “${name}”… ${n} scrobbles`; },
        })).scrobbles);
      }
      const plan = planEdits(groupScrobbles(dedupe(all)), { artist: g.target });
      log(`${head}: ${plan.length} edit(s), ${plan.reduce((a, e) => a + e.combo.count, 0)} scrobble(s)`, "head");
      let groupFailed = 0;
      for (const [i, edit] of plan.entries()) {
        if (stopRequested) break;
        g.status.textContent = `editing ${i + 1}/${plan.length}`;
        $("apply-progress").textContent = `Group ${gi + 1} of ${todo.length}: editing ${i + 1} of ${plan.length}…`;
        try {
          await client.submitEdit(edit, { createRule });
          edits += 1;
          log(describe(edit), "ok");
          runLog.entries.push({ ok: true, group: head, edit: describe(edit) });
        } catch (e) {
          failed += 1;
          groupFailed += 1;
          log(`${describe(edit)} — FAILED: ${e.message}`, "err");
          runLog.entries.push({ ok: false, group: head, time: new Date().toISOString(), edit: describe(edit), combo: comboInfo(edit), message: e.message, debug: e.debug || { error: String(e?.stack || e) } });
        }
      }
      if (stopRequested) {
        g.status.textContent = "stopped";
        break;
      }
      g.done = !groupFailed;
      g.status.textContent = groupFailed ? `${groupFailed} failed` : "✓ done";
      g.li.classList.toggle("done", g.done);
      if (g.done) { g.selected = false; g.box.checked = false; g.box.disabled = true; }
      groupsDone += 1;
    } catch (e) {
      if (e.message === "Stopped") { g.status.textContent = "stopped"; break; }
      failed += 1;
      g.status.textContent = "error";
      log(`${head} — FAILED while reading: ${e.message}`, "err");
      runLog.entries.push({ ok: false, group: head, message: e.message, debug: e.debug || { error: String(e?.stack || e) } });
    }
  }

  $("apply-progress").textContent = `${stopRequested ? "Stopped" : "Done"}: ${groupsDone} of ${todo.length} group(s), ${edits} edit(s) applied${failed ? `, ${failed} failed (see the log)` : ""}.`;
  runLog.finished = new Date().toISOString();
  runLog.summary = $("apply-progress").textContent;
  applying = false;
  $("stop-apply").classList.add("hidden");
  $("debug").classList.remove("hidden");
  updateBatch();
  updatePlan();
};

/** Last.fm may list case variants under one artist page: drop duplicate scrobbles. */
function dedupe(scrobbles) {
  const seen = new Set();
  return scrobbles.filter((s) => {
    const k = JSON.stringify([s.timestamp, ...FIELDS.map((f) => s[f])]);
    return seen.has(k) ? false : (seen.add(k), true);
  });
}

// ---------- find ----------

let combos = [];
const selected = new Set();
let applying = false;

$("find").onclick = async () => {
  const names = [...new Set($("artists").value.split("\n").map((s) => s.trim()).filter(Boolean))];
  if (!names.length) return;
  if (!user && !(await checkLogin())) return;
  const btn = $("find");
  btn.disabled = true;
  stopRequested = false;
  $("stop").classList.remove("hidden");
  const progress = $("find-progress");
  Object.assign(activity, { requests: 0, retries: 0, current: "" });
  let label = "";
  let count = 0;
  const show = () => {
    progress.textContent = `${label}… ${count} scrobbles · ${activity.requests} pages` +
      (activity.retries ? ` · ${activity.retries} retried` : "") + (activity.current ? ` · now: ${activity.current}` : "");
  };
  const ticker = setInterval(show, 500);
  try {
    const all = [];
    const reports = [];
    for (const name of names) {
      label = `Reading “${name}”`;
      count = 0;
      const { scrobbles, report } = await client.collectScrobbles(user, name, {
        onProgress: (n) => { count = n; checkStop(); },
      });
      all.push(...scrobbles);
      reports.push({ name, ...report });
    }
    showReports(reports);
    const unique = dedupe(all);
    combos = groupScrobbles(unique);
    selected.clear();
    combos.forEach((c) => selected.add(c.key));
    progress.textContent = unique.length ? "" : "No scrobbles found under these names.";
    if (!$("new-artist").value && names.length > 1) $("new-artist").placeholder = `e.g. ${names[names.length - 1]}`;
    render();
  } catch (e) {
    progress.textContent = e.message === "Stopped" ? "Stopped." : `Error: ${e.message} (at ${activity.current})`;
  } finally {
    clearInterval(ticker);
    btn.disabled = false;
    $("stop").classList.add("hidden");
  }
};

$("stop-apply").onclick = () => {
  stopRequested = true;
  $("stop-apply").classList.add("hidden");
};
$("stop").onclick = () => {
  stopRequested = true;
  $("stop").classList.add("hidden");
};

// Per name: what Last.fm says vs what was collected, and tracks that didn't add up.
function showReports(reports) {
  const box = $("check");
  const items = reports.map((r) => {
    const li = document.createElement("li");
    const expected = r.headerTotal ?? r.listed;
    const ok = r.found === expected && !r.mismatches.length && !r.emptyPages.length;
    li.className = ok ? "ok" : "err";
    li.append(`“${r.name}”: found ${r.found}` +
      (r.headerTotal != null ? `, Last.fm's page says ${r.headerTotal}` : "") +
      `, per-track counts add up to ${r.listed}` + (ok ? " ✓" : ""));
    if (r.mismatches.length || r.emptyPages.length) {
      const ul = document.createElement("ul");
      for (const m of r.mismatches) {
        const a = Object.assign(document.createElement("a"), { href: m.url, target: "_blank", textContent: m.title || m.url });
        const sub = document.createElement("li");
        sub.append(a, `: listed ${m.listed}, found ${m.found}`);
        ul.append(sub);
      }
      for (const u of r.emptyPages) {
        const sub = document.createElement("li");
        sub.append("page without a scrobble list: ", Object.assign(document.createElement("a"), { href: u, target: "_blank", textContent: u }));
        ul.append(sub);
      }
      li.append(ul);
    }
    return li;
  });
  box.replaceChildren(...items);
  box.classList.toggle("hidden", !items.length);
}

// ---------- table ----------

const change = () => ({ artist: $("new-artist").value, album: $("new-album").value, albumArtist: $("new-album-artist").value });

function cell(oldValue, newValue) {
  const td = document.createElement("td");
  const show = (v, cls) => Object.assign(document.createElement("span"), { className: v ? cls : "empty", textContent: v || "none" });
  if ((oldValue || "") === (newValue || "")) td.append(show(oldValue, ""));
  else td.append(show(oldValue, "old"), " → ", show(newValue, "new"));
  return td;
}

function render() {
  $("results-card").classList.toggle("hidden", !combos.length);
  const total = combos.reduce((a, c) => a + c.count, 0);
  const artists = new Set(combos.map((c) => c.artist_name));
  $("summary").textContent = `${total} scrobbles in ${combos.length} distinct track/artist/album combinations, under ${artists.size} artist spelling(s): ${[...artists].join(" · ")}. Untick rows you want to leave alone.`;
  const ch = change();
  $("rows").replaceChildren(...combos.map((c) => {
    const v = applyChange(c, ch);
    const on = selected.has(c.key);
    const tr = document.createElement("tr");
    tr.className = on ? "" : "off";
    const box = Object.assign(document.createElement("input"), { type: "checkbox", checked: on });
    box.onchange = () => {
      box.checked ? selected.add(c.key) : selected.delete(c.key);
      tr.className = box.checked ? "" : "off";
      updatePlan();
    };
    const first = document.createElement("td");
    first.append(box);
    const count = Object.assign(document.createElement("td"), { className: "num", textContent: c.count });
    tr.append(first, cell(c.artist_name, v.artist_name), cell(c.album_name, v.album_name),
      cell(c.album_artist_name, v.album_artist_name), cell(c.track_name, v.track_name), count);
    return tr;
  }));
  $("select-all").checked = selected.size === combos.length;
  updatePlan();
}

function currentPlan() {
  return planEdits(combos.filter((c) => selected.has(c.key)), change());
}

function updatePlan() {
  updateBatch();
  if (!combos.length) return;
  const plan = currentPlan();
  const n = plan.reduce((a, e) => a + e.combo.count, 0);
  $("plan").textContent = plan.length
    ? `${plan.length} edit(s) covering ${n} scrobble(s)`
    : "Nothing to change: enter a new artist / album / album artist and keep some rows ticked";
  $("apply").disabled = !plan.length || !user || applying;
}

for (const id of ["new-artist", "new-album", "new-album-artist"]) $(id).addEventListener("input", render);
$("select-all").onchange = () => {
  selected.clear();
  if ($("select-all").checked) combos.forEach((c) => selected.add(c.key));
  render();
};

// ---------- apply ----------

function log(text, cls) {
  const li = Object.assign(document.createElement("li"), { textContent: text, className: cls || "" });
  $("log").append(li);
  li.scrollIntoView({ block: "nearest" });
}

const describe = ({ combo, values }) => {
  const parts = FIELDS.filter((f) => (combo[f] || "") !== (values[f] || ""))
    .map((f) => `${f.replace("_name", "").replace("_", " ")} “${combo[f] || ""}” → “${values[f]}”`);
  return `${combo.artist_name} — ${combo.track_name}${combo.album_name ? ` [${combo.album_name}]` : ""} (${combo.count}×): ${parts.join(", ")}`;
};

$("apply").onclick = async () => {
  const plan = currentPlan();
  const createRule = $("create-rule").checked;
  const n = plan.reduce((a, e) => a + e.combo.count, 0);
  if (!confirm(`Edit ${n} scrobble(s) in ${plan.length} combination(s) on Last.fm${createRule ? " and create automatic edit rules" : ""}?\n\nLast.fm has no undo, but you can always edit them back the same way.`)) return;
  applying = true;
  updatePlan();
  $("log-card").classList.remove("hidden");
  $("log").replaceChildren();
  runLog = { started: new Date().toISOString(), createRule, change: change(), entries: [] };
  $("debug").classList.add("hidden");
  let ok = 0;
  let failed = 0;
  stopRequested = false;
  $("stop-apply").classList.remove("hidden");
  for (const [i, edit] of plan.entries()) {
    if (stopRequested) {
      log("Stopped.", "err");
      break;
    }
    $("apply-progress").textContent = `Editing ${i + 1} of ${plan.length}…`;
    try {
      await client.submitEdit(edit, { createRule });
      ok += 1;
      log(describe(edit), "ok");
      runLog.entries.push({ ok: true, edit: describe(edit) });
    } catch (e) {
      failed += 1;
      log(`${describe(edit)} — FAILED: ${e.message}`, "err");
      runLog.entries.push({ ok: false, time: new Date().toISOString(), edit: describe(edit), combo: comboInfo(edit), message: e.message, debug: e.debug || { error: String(e?.stack || e) } });
      if (failed >= 3 && ok === 0) {
        log("Stopping: the first edits all failed.", "err");
        break;
      }
    }
  }
  $("apply-progress").textContent = `Done: ${ok} edit(s) applied${failed ? `, ${failed} failed` : ""}. Last.fm can take a minute to show the changes; click “Find scrobbles” again to check.`;
  applying = false;
  $("stop-apply").classList.add("hidden");
  runLog.finished = new Date().toISOString();
  runLog.summary = $("apply-progress").textContent;
  $("debug").classList.remove("hidden");
  updatePlan();
};

// Full log of the last Apply run: every edit, and for failures what was sent and what
// Last.fm answered (CSRF tokens hidden). Saved as JSON.
let runLog = null;
const comboInfo = ({ combo, values }) => ({
  original: Object.fromEntries(FIELDS.map((f) => [f, combo[f] || ""])),
  values, timestamp: combo.timestamp, count: combo.count, action: combo.action,
});
$("debug").onclick = () => {
  if (!runLog) return;
  const a = Object.assign(document.createElement("a"), {
    href: URL.createObjectURL(new Blob([JSON.stringify(runLog, null, 2)], { type: "application/json" })),
    download: `lastfm-editor-log-${Date.now()}.json`,
  });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
};

// ---------- consent ----------
// Accepted once on this page (extension origin); again if CONSENT_VERSION changes.

const CONSENT_VERSION = "1";
function start() {
  const ok = localStorage.getItem("consent") === CONSENT_VERSION;
  document.body.classList.toggle("needs-consent", !ok);
  if (ok) checkLogin();
}
$("consent-accept").onchange = () => { $("consent-continue").disabled = !$("consent-accept").checked; };
$("consent-continue").onclick = () => {
  localStorage.setItem("consent", CONSENT_VERSION);
  start();
};

start();
