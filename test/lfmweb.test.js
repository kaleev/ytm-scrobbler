import { test } from "node:test";
import assert from "node:assert/strict";
import * as w from "../lastfm-editor/lib/lfmweb.js";

const s = (track, artist, album = "", albumArtist = "", timestamp = "1") =>
  ({ track_name: track, artist_name: artist, album_name: album, album_artist_name: albumArtist, timestamp });

test("urls", () => {
  assert.equal(w.artistTracksUrl("me", "AC/DC & Co"), "https://www.last.fm/user/me/library/music/+noredirect/AC%2FDC+%26+Co/+tracks");
  assert.equal(w.artistTracksUrl("me", "A", 3), "https://www.last.fm/user/me/library/music/+noredirect/A/+tracks?page=3");
  assert.equal(w.noRedirect("/user/me/library/music/Band/_/Song?date_preset=X"), "https://www.last.fm/user/me/library/music/+noredirect/Band/_/Song");
  assert.equal(w.noRedirect("https://www.last.fm/user/me/library/music/+noredirect/Band/_/Song"), "https://www.last.fm/user/me/library/music/+noredirect/Band/_/Song");
  assert.equal(w.withPage("https://www.last.fm/x", 2), "https://www.last.fm/x?page=2");
});

test("groupScrobbles counts distinct combinations and keeps one timestamp", () => {
  const g = w.groupScrobbles([s("T", "A", "Al", "A", "10"), s("T", "A", "Al", "A", "20"), s("T", "A", "Other", "A", "30"), s("U", "B")]);
  assert.equal(g.length, 3);
  const first = g.find((c) => c.album_name === "Al");
  assert.equal(first.count, 2);
  assert.equal(first.timestamp, "10");
  assert.deepEqual(first.members.map((m) => m.timestamp), ["10", "20"]);
});

test("applyChange: album artist follows artist only when it was the same", () => {
  assert.deepEqual(w.applyChange(s("T", "Old", "Al", "Old"), { artist: "New" }),
    { track_name: "T", artist_name: "New", album_name: "Al", album_artist_name: "New" });
  assert.equal(w.applyChange(s("T", "Old", "Al", "Various Artists"), { artist: "New" }).album_artist_name, "Various Artists");
  assert.equal(w.applyChange(s("T", "Old", "Al", ""), { artist: "New" }).album_artist_name, "");
  assert.equal(w.applyChange(s("T", "Old", "Al", "Old"), { artist: "New", albumArtist: "X" }).album_artist_name, "X");
  assert.equal(w.applyChange(s("T", "Old", "Al"), { album: "  Al2 " }).album_name, "Al2");
});

test("planEdits skips combinations already right (the case of an Artist-only mismatch is kept)", () => {
  const combos = w.groupScrobbles([s("T", "New", "Al", "New"), s("T", "Old", "Al", "New"), s("U", "Old", "Al", "Old")]);
  const plan = w.planEdits(combos, { artist: "New" });
  assert.equal(plan.length, 2);
  assert.ok(plan.every((e) => e.values.artist_name === "New" && e.values.album_artist_name === "New"));
});

test("buildEditBody keeps Last.fm's fields and sets originals, values and checkboxes", () => {
  const form = { fields: [["csrfmiddlewaretoken", "tok"], ["track_name", "x"], ["artist_name_original", "x"], ["extra", "1"]], editAllValue: "1", ruleValue: "on" };
  const combo = s("T", "Old", "Al", "Old", "123");
  const body = w.buildEditBody(form, combo, w.applyChange(combo, { artist: "New" }), { createRule: true });
  assert.equal(body.get("csrfmiddlewaretoken"), "tok");
  assert.equal(body.get("extra"), "1");
  assert.equal(body.get("artist_name_original"), "Old");
  assert.equal(body.get("artist_name"), "New");
  assert.equal(body.get("album_artist_name_original"), "Old");
  assert.equal(body.get("album_artist_name"), "New");
  assert.equal(body.get("track_name"), "T");
  assert.equal(body.get("timestamp"), "123");
  assert.equal(body.get("edit_all"), "1");
  assert.equal(body.get("create_automatic_edit_rule"), "on");
  assert.equal(body.get("ajax"), "1");
  assert.equal(body.getAll("track_name").length, 1);
  assert.equal(w.buildEditBody(form, combo, combo).get("create_automatic_edit_rule"), null);
  // a single scrobble: Last.fm's form has no "edit all" option, so none is sent
  assert.equal(w.buildEditBody({ ...form, editAllValue: null }, combo, combo).get("edit_all"), null);
});

test("redact hides CSRF tokens in HTML and form fields", () => {
  const html = `<input type="hidden" name="csrfmiddlewaretoken" value="SECRET1"><input value="SECRET2" name="csrfmiddlewaretoken"><script>csrfToken: "SECRET3"</script><input name="track_name" value="keep">`;
  const out = w.redact(html);
  assert.ok(!/SECRET/.test(out), out);
  assert.ok(out.includes('value="keep"'));
  assert.deepEqual(w.redact([["csrfmiddlewaretoken", "x"], ["track_name", "T"]]), [["csrfmiddlewaretoken", "(hidden)"], ["track_name", "T"]]);
});

test("parseCount handles separators and words", () => {
  assert.equal(w.parseCount(" 1,234 scrobbles "), 1234);
  assert.equal(w.parseCount("1 234"), 1234);
  assert.equal(w.parseCount("15"), 15);
  assert.equal(w.parseCount(""), null);
  assert.equal(w.parseCount(undefined), null);
});
