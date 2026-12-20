# Last.fm Scrobble Editor

A separate Chrome extension for fixing past scrobbles in bulk, for example when a band
changed its name and your scrobbles are split across several spellings.

- Finds every scrobble under one or more artist names (read from your last.fm library pages).
- Shows the distinct track / artist / album / album artist combinations with counts; you
  set a new **artist**, **album** and/or **album artist** and untick rows to leave alone.
- Applies the change through Last.fm's own *Edit scrobble* form with **"edit all past
  scrobbles"**, so one request fixes every scrobble of a combination.
- Optionally ticks Last.fm's **"create automatic edit rule"** box for each combination, so
  future scrobbles arriving with the same old values are fixed by Last.fm automatically.

- **Duplicate artists**: scans your whole library (all artists, all time) and groups names that
  are probably the same artist: same name written differently ("1.5кг Отличного Пюре" /
  "1,5 кг отличного пюре"), Russian vs. transliterated ("Мумий Тролль" / "Mumiy Troll"),
  similar spelling ("Сплин" / "Splean", review these) and collaborations ("A feat. B") whose
  parts are artists of their own. **Fix these** searches only the other spellings of a group and offers to rename them to the
  most-scrobbled one (its own scrobbles are not read).

Requires **Last.fm Pro** (editing scrobbles is a Pro feature on the website too) and being
logged in to www.last.fm in the same Chrome profile. No API key needed.

> **Unofficial, use at your own risk.** Not affiliated with or endorsed by Last.fm. It
> automates the Last.fm website with your login, which Last.fm's terms may not allow, and
> edits can't be undone automatically. An edit that fails without a clear answer from
> Last.fm is never resent: check with **Find scrobbles** before trying again. See
> [PRIVACY.md](../PRIVACY.md); license: [0BSD](../LICENSE).

## Why the Artist field didn't change before

Last.fm treats **Artist** and **Album artist** as separate fields. Editing an album only
changes the album artist, and an automatic edit rule only fires on *new* scrobbles whose
original values match it, so existing scrobbles keep the old Artist. This tool sets both
(an album artist equal to the old artist follows the new artist) on all past scrobbles.

## Install

`chrome://extensions` → Developer mode → **Load unpacked** → select this `lastfm-editor/`
folder. Click the toolbar icon to open the editor. (`npm run package:editor` makes a zip.)

## How it works

The public Last.fm API can't edit scrobbles or rules. The editor page runs the same requests
the website makes, inside a background www.last.fm tab (opened while the page is in use and
closed with it), so they carry your login and pass Last.fm's CSRF and browser checks. For
each combination it opens the edit form (the scrobble's own form, POSTed with `ajax=1` as the site's script does), then submits it
back with the new values. Edits run one after another with a short pause.
