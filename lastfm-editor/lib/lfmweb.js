// Batch-editing past scrobbles through the last.fm website.
//
// The public API can neither edit scrobbles nor manage automatic edit rules, so this does
// what the website does (requires Last.fm Pro, like editing by hand):
//   1. read the user's library pages for an artist and collect every scrobble's
//      hidden "edit scrobble" form (track, artist, album, album artist, timestamp);
//   2. per distinct track/artist/album/album-artist combination, POST that small form to
//      its own action (/library/edit-track…, with ajax=1 like the site) to receive the
//      full Edit Scrobble form, then POST it back with the
//      new values, "edit all" checked (all past scrobbles with exactly those values are
//      edited) and optionally "create automatic edit rule" checked.
//
// Network access is injected (`http`, `parseHtml`) so the logic is testable; the tools
// page runs the requests inside a last.fm tab so they carry the user's login and CSRF
// cookie like any request made by the site itself.

export const ORIGIN = "https://www.last.fm";
export const FIELDS = ["track_name", "artist_name", "album_name", "album_artist_name"];

/** Last.fm URL path segment: spaces become "+", everything else percent-encoded. */
export function encodeSegment(s) {
  return encodeURIComponent(s).replace(/%20/g, "+");
}

export function artistTracksUrl(user, artist, page = 1) {
  const base = `${ORIGIN}/user/${encodeSegment(user)}/library/music/+noredirect/${encodeSegment(artist)}/+tracks`;
  return page > 1 ? `${base}?page=${page}` : base;
}

/** Track library links on artist pages may redirect to a corrected name; avoid that. */
export function noRedirect(url) {
  const u = new URL(url, ORIGIN);
  if (!u.pathname.includes("/library/music/+noredirect/")) {
    u.pathname = u.pathname.replace("/library/music/", "/library/music/+noredirect/");
  }
  u.search = "";
  return u.toString();
}

export function withPage(url, page) {
  const u = new URL(url);
  if (page > 1) u.searchParams.set("page", String(page));
  else u.searchParams.delete("page");
  return u.toString();
}

const comboKey = (s) => JSON.stringify(FIELDS.map((f) => s[f] || ""));

/**
 * Group scrobbles into distinct combinations. Each keeps the timestamp and form of one of
 * its scrobbles (Last.fm needs one to open the edit form) and the number of scrobbles.
 */
export function groupScrobbles(scrobbles) {
  const groups = new Map();
  for (const s of scrobbles) {
    const key = comboKey(s);
    const g = groups.get(key);
    const member = { timestamp: s.timestamp, fields: s.fields };
    if (g) {
      g.count += 1;
      g.members.push(member);
    } else {
      groups.set(key, { ...s, key, count: 1, members: [member] });
    }
  }
  return [...groups.values()].sort((a, b) =>
    a.artist_name.localeCompare(b.artist_name) || (a.album_name || "").localeCompare(b.album_name || "")
    || b.count - a.count || a.track_name.localeCompare(b.track_name));
}

/**
 * New values for a combination. change = {artist?, album?, albumArtist?}; empty = keep.
 * When only the artist changes, an album artist equal to the old artist follows it.
 */
export function applyChange(combo, change) {
  const artist = change.artist?.trim() || combo.artist_name;
  const album = change.album?.trim() || combo.album_name || "";
  let albumArtist = change.albumArtist?.trim();
  if (!albumArtist) {
    const old = combo.album_artist_name || "";
    albumArtist = old && old === combo.artist_name ? artist : old;
  }
  return { track_name: combo.track_name, artist_name: artist, album_name: album, album_artist_name: albumArtist };
}

export function isUnchanged(combo, values) {
  return FIELDS.every((f) => (combo[f] || "") === (values[f] || ""));
}

/** Edits to submit for the selected combinations; unchanged ones are left out. */
export function planEdits(combos, change) {
  return combos
    .map((combo) => ({ combo, values: applyChange(combo, change) }))
    .filter(({ combo, values }) => !isUnchanged(combo, values));
}

/**
 * Body for the final edit POST: start from every field of Last.fm's own edit form (so
 * tokens and fields we don't know about are kept), then set originals, new values and
 * the two checkboxes.
 */
export function buildEditBody(form, combo, values, { createRule = false } = {}) {
  const body = new URLSearchParams();
  const skip = new Set([...FIELDS, ...FIELDS.map((f) => `${f}_original`), "edit_all", "create_automatic_edit_rule"]);
  for (const [name, value] of form.fields) if (!skip.has(name)) body.append(name, value);
  for (const f of FIELDS) {
    body.set(`${f}_original`, combo[f] || "");
    body.set(f, values[f] || "");
  }
  body.set("timestamp", combo.timestamp);
  // Last.fm only offers "edit all" when there is more than one such scrobble
  if (form.editAllValue != null) body.set("edit_all", form.editAllValue);
  if (createRule) body.set("create_automatic_edit_rule", form.ruleValue ?? "on");
  body.set("ajax", "1"); // see ajaxHeaders in createClient
  return body;
}

// ---------- HTML parsing (needs a DOM Document) ----------

export function pageCount(doc) {
  const nums = [...doc.querySelectorAll(".pagination-list a, .pagination-list span")]
    .map((el) => parseInt(el.textContent.trim().replace(/[,.\s]/g, ""), 10))
    .filter((n) => Number.isFinite(n));
  return nums.length ? Math.max(...nums) : 1;
}

function formFields(form) {
  return [...form.querySelectorAll("input[name]")]
    .filter((i) => i.type !== "checkbox" && i.type !== "submit" && i.type !== "button")
    .map((i) => [i.name, i.value]);
}

/** "1,234 scrobbles" / "1 234" -> 1234; null if there's no number. */
export function parseCount(text) {
  const m = (text || "").replace(/[\s,.\u00a0\u202f]/g, "").match(/\d+/);
  return m ? parseInt(m[0], 10) : null;
}

/** The "Scrobbles" figure in a library page header, if shown. */
export function headerTotal(doc) {
  for (const item of doc.querySelectorAll(".metadata-item, .header-metadata-item")) {
    const title = item.querySelector(".metadata-title, .header-metadata-title")?.textContent || "";
    if (/scrobbl/i.test(title)) return parseCount(item.querySelector(".metadata-display, .header-metadata-display")?.textContent);
  }
  return null;
}

/** Rows of a library chart: {link} for aggregated rows, {scrobble} for single scrobbles. */
export function parseRows(doc) {
  const table = doc.querySelector("table.chartlist:not(.chartlist__placeholder)");
  if (!table) return null;
  return [...table.querySelectorAll("tbody tr")].map((row) => {
    const link = row.querySelector(".chartlist-count-bar-link");
    if (link) {
      return {
        link: new URL(link.getAttribute("href"), ORIGIN).toString(),
        title: row.querySelector(".chartlist-name")?.textContent.replace(/\s+/g, " ").trim() || "",
        count: parseCount(row.querySelector(".chartlist-count-bar-value")?.textContent),
      };
    }
    const form = row.querySelector("form[data-edit-scrobble]");
    if (!form) return {};
    const fields = formFields(form);
    const get = (n) => fields.find(([k]) => k === n)?.[1] ?? "";
    return {
      scrobble: {
        track_name: get("track_name"),
        artist_name: get("artist_name"),
        album_name: get("album_name"),
        album_artist_name: get("album_artist_name"),
        timestamp: get("timestamp"),
        action: new URL(form.getAttribute("action"), ORIGIN).toString(),
        fields,
      },
    };
  }).filter((r) => r.link || r.scrobble);
}

/** The full Edit Scrobble form returned by POSTing a scrobble's small form. */
export function parseEditForm(doc) {
  const original = doc.querySelector("input[name='track_name_original']");
  const form = original?.closest("form");
  if (!form) return null;
  return {
    action: new URL(form.getAttribute("action"), ORIGIN).toString(),
    fields: formFields(form),
    editAllValue: form.querySelector("input[name='edit_all']")?.value ?? null,
    ruleValue: form.querySelector("input[name='create_automatic_edit_rule']")?.value ?? null,
  };
}

export function errorMessages(doc) {
  return [...doc.querySelectorAll(".alert-danger, .form-group-error, .has-error .help-block")]
    .map((el) => el.textContent.replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

// ---------- diagnostics ----------

const SECRET_FIELDS = /csrf/i;

/** Hide CSRF tokens in an HTML page or a list of form fields before showing/saving them. */
export function redact(htmlOrFields) {
  if (Array.isArray(htmlOrFields)) {
    return htmlOrFields.map(([k, v]) => [k, SECRET_FIELDS.test(k) ? "(hidden)" : v]);
  }
  return String(htmlOrFields || "")
    .replace(/(name=["']?csrfmiddlewaretoken["']?[^>]*?value=["'])[^"']*/gi, "$1(hidden)")
    .replace(/(value=["'])[^"']*(["'][^>]*name=["']?csrfmiddlewaretoken)/gi, "$1(hidden)$2")
    .replace(/(csrf[_-]?token["']?\s*[:=]\s*["'])[^"']*/gi, "$1(hidden)");
}

/** Short summary of an unexpected response: what page did Last.fm actually send? */
export function summarizeResponse(r, doc) {
  const title = doc.querySelector("title")?.textContent.replace(/\s+/g, " ").trim() || "";
  const forms = [...doc.querySelectorAll("form")].slice(0, 5).map((f) => ({
    action: f.getAttribute("action") || "",
    inputs: [...f.querySelectorAll("input[name], select[name], textarea[name]")].map((i) => i.name),
  }));
  const alerts = errorMessages(doc).concat([...doc.querySelectorAll(".alert")].map((a) => a.textContent.replace(/\s+/g, " ").trim()))
    .filter((v, i, a) => v && a.indexOf(v) === i).slice(0, 5);
  const text = (doc.body?.textContent || "").replace(/\s+/g, " ").trim().slice(0, 300);
  return { status: r.status, url: r.url, length: (r.text || "").length, title, forms, alerts, text };
}

function debugError(message, step, request, response, doc) {
  const summary = summarizeResponse(response, doc);
  const hint = [`HTTP ${summary.status}`, summary.url && `from ${summary.url}`, summary.title && `page “${summary.title}”`,
    summary.alerts.length && `says: ${summary.alerts.join(" / ")}`,
    !summary.forms.length ? "no forms in it" : `forms: ${summary.forms.map((f) => `${f.action || "(no action)"} [${f.inputs.join(", ")}]`).join("; ")}`]
    .filter(Boolean).join(", ");
  const e = new Error(`${message} — got ${hint}`);
  e.debug = {
    step,
    request: { url: request.url, fields: redact(request.fields) },
    response: summary,
    html: redact(response.text),
  };
  return e;
}

// ---------- client ----------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * @param http       (url, {method, body, headers}) -> Promise<{status, url, text}>
 * @param parseHtml  text -> Document
 */
export function createClient({ http, parseHtml, delayMs = 400, retryDelayMs = 1500 }) {
  /**
   * Busy (429) and server errors (5xx) are retried only for requests that change nothing
   * (GET, or `retry: true`): an edit may have been applied before the error came back.
   */
  async function request(url, opts = {}, { retry = (opts.method || "GET") === "GET" } = {}) {
    const attempts = retry ? 4 : 1;
    for (let i = 1; ; i++) {
      const r = await http(url, opts);
      if (/<title>\s*Client Challenge\s*<\/title>/i.test(r.text || "")) {
        throw new Error("last.fm is showing a browser check: open www.last.fm in a tab, let it load, then try again");
      }
      if (r.status < 400) return r;
      if (i >= attempts || (r.status < 500 && r.status !== 429)) {
        const e = debugError(`last.fm: HTTP ${r.status} for ${new URL(url).pathname}`, `${opts.method || "GET"} request`,
          { url, fields: opts.body ? [...new URLSearchParams(opts.body)] : [] }, r, parseHtml(r.text || ""));
        e.status = r.status;
        throw e;
      }
      await sleep(retryDelayMs * i);
    }
  }

  async function getDoc(url) {
    // Last.fm library pages are sometimes served without the chart; retry those.
    for (let i = 1; ; i++) {
      const r = await request(url);
      const doc = parseHtml(r.text);
      if (parseRows(doc) || i >= 3) return doc;
      if (/problem loading your/i.test(doc.body?.textContent || "")) await sleep(1500 * i);
      else return doc;
    }
  }

  /**
   * All scrobbles of a chart, following aggregated rows (tracks) down to single scrobbles.
   * Each track's collected scrobbles are checked against the count Last.fm shows for it;
   * a track that comes up short (a page that loaded without its list) is read again once,
   * and is reported in `report.mismatches` if it still doesn't match.
   */
  async function walk(url, out, report, onProgress) {
    const first = await getDoc(url);
    report.pages += 1;
    if (report.headerTotal === undefined) report.headerTotal = headerTotal(first);
    const pages = pageCount(first);
    for (let p = 1; p <= pages; p++) {
      const doc = p === 1 ? first : await getDoc(withPage(url, p));
      if (p > 1) report.pages += 1;
      const rows = parseRows(doc);
      if (!rows) report.emptyPages.push(withPage(url, p));
      for (const row of rows || []) {
        if (row.scrobble) {
          out.push(row.scrobble);
          continue;
        }
        if (row.count != null) report.listed += row.count;
        let found = await walkTrack(row.link, report, onProgress, out.length);
        if (row.count != null && found.length < row.count) found = await walkTrack(row.link, report, onProgress, out.length);
        if (row.count != null && found.length !== row.count) {
          report.mismatches.push({ title: row.title, url: noRedirect(row.link), listed: row.count, found: found.length });
        }
        out.push(...found);
      }
      onProgress?.(out.length);
    }
  }

  async function walkTrack(link, report, onProgress, before) {
    const found = [];
    await walk(noRedirect(link), found, { ...report, headerTotal: null, mismatches: report.mismatches, emptyPages: report.emptyPages, pages: 0, listed: 0 },
      (n) => onProgress?.(before + n));
    return found;
  }

  /**
   * Every scrobble the user has under this exact artist name, plus a report:
   * {headerTotal (the artist page's own figure), listed (sum of per-track counts),
   *  mismatches: [{title, url, listed, found}], emptyPages: [url]}.
   */
  async function collectScrobbles(user, artist, { onProgress } = {}) {
    const out = [];
    const report = { headerTotal: undefined, listed: 0, pages: 0, mismatches: [], emptyPages: [] };
    await walk(artistTracksUrl(user, artist), out, report, onProgress);
    return { scrobbles: out, report: { ...report, found: out.length } };
  }

  /** Every artist in the user's library (all time) with scrobble counts: [{name, count}]. */
  async function collectArtists(user, { onProgress } = {}) {
    const url = `${ORIGIN}/user/${encodeSegment(user)}/library/artists?date_preset=ALL`;
    const out = [];
    const first = await getDoc(url);
    const pages = pageCount(first);
    for (let p = 1; p <= pages; p++) {
      const doc = p === 1 ? first : await getDoc(withPage(url, p));
      for (const row of parseRows(doc) || []) if (row.title) out.push({ name: row.title, count: row.count || 0 });
      onProgress?.(p, pages, out.length);
    }
    return out;
  }

  // What the site's own jQuery requests send. Without ajax=1 Last.fm treats the POST as a
  // normal page visit and just redirects to the library instead of returning the form.
  const ajaxHeaders = { "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8", "X-Requested-With": "XMLHttpRequest" };

  /** Edit all past scrobbles of one combination. */
  /** Open the edit form for one scrobble (fields of its hidden form) and submit new values. */
  async function editOne(combo, member, values, { createRule, onForm } = {}) {
    let step = "open edit form";
    let sent = { url: combo.action, fields: member.fields };
    try {
      // 1. ask for the Edit Scrobble form (what the site's "Edit scrobble" menu item does)
      const openBody = new URLSearchParams(member.fields);
      openBody.set("ajax", "1");
      // only returns the form, changes nothing: safe to retry
      const open = await request(combo.action, { method: "POST", body: openBody.toString(), headers: ajaxHeaders }, { retry: true });
      const openDoc = parseHtml(open.text);
      const form = parseEditForm(openDoc);
      if (!form) throw debugError("couldn't open Last.fm's edit form", step, sent, open, openDoc);
      if (onForm && onForm(form) === false) return form; // caller decided to handle it differently

      // 2. send it back with the new values
      step = "submit edit";
      const body = buildEditBody(form, { ...combo, timestamp: member.timestamp }, values, { createRule });
      sent = { url: form.action, fields: [...body] };
      const r = await request(form.action, { method: "POST", body: body.toString(), headers: ajaxHeaders });
      const doc = parseHtml(r.text);
      const errors = errorMessages(doc);
      if (errors.length) {
        const e = debugError(errors.join("; "), step, sent, r, doc);
        e.rejected = true; // Last.fm answered and refused it
        throw e;
      }
      await sleep(delayMs);
      return form;
    } catch (e) {
      // No clear answer to the submit (no response, busy, server error): Last.fm may have
      // applied the edit anyway. Never resend it blindly; the user checks first.
      if (step === "submit edit" && !e.rejected && (e.status == null || e.status >= 500 || e.status === 429)) {
        e.uncertain = true;
        e.message = `${e.message} — Last.fm may have applied this edit anyway: click “Find scrobbles” to check before trying again`;
      }
      // every failure carries what was being done, even if no response was received
      if (!e.debug) e.debug = { step, request: { ...sent, fields: redact(sent.fields || []) }, error: String(e?.stack || e) };
      throw e;
    }
  }

  /**
   * Edit all past scrobbles of one combination: normally one submit with "edit all".
   * Last.fm leaves that option out for a single scrobble (then one submit is all there is);
   * if it's missing although we saw several scrobbles, each one is edited by itself.
   */
  async function submitEdit({ combo, values }, { createRule = false } = {}) {
    const members = combo.members?.length ? combo.members : [{ timestamp: combo.timestamp, fields: combo.fields }];
    let oneByOne = false;
    await editOne(combo, members[0], values, {
      createRule,
      onForm: (form) => {
        oneByOne = form.editAllValue == null && members.length > 1;
      },
    });
    if (oneByOne) {
      for (const m of members.slice(1)) await editOne(combo, m, values, { createRule: false });
    }
  }

  return { collectScrobbles, collectArtists, submitEdit };
}
