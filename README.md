# YTM Scrobbler

A Chrome extension that scrobbles your **YouTube Music** and **Yandex Music** play history
to **Last.fm**, including plays from your phone, TV or any other device signed in to the
same account. Use either service or both.

Each service's history is compared with its own local snapshot, and only new plays are
scrobbled (no server involved).

> **Unofficial, use at your own risk.** This project is not affiliated with or endorsed by
> YouTube/Google, Yandex or Last.fm. It reads YouTube Music history through the website's
> internal (undocumented) interface with your browser login, and logs in to Yandex Music
> with the Yandex Music app's client ID. Both services' terms restrict this kind of
> automated access, and they may block it or restrict accounts that use it. Last.fm is used
> through its official API with your own API key. You are responsible for following each
> service's terms. Both extensions show this notice and ask you to accept it before
> anything runs. See [PRIVACY.md](PRIVACY.md) for what is stored and where it goes.

- Runs automatically on browser start and **at most once a day** for every connected
  service; **Run now** forces a run.
- Neither service reports *when* a song was played, so scrobble times are estimated but
  land on the **right day**: Yandex Music history is grouped by date, and YouTube Music
  history by section ("Today", "Yesterday", weekday names, "This week"…). Each day's plays
  are spread evenly over that day (after the previous run where possible), in the order
  you played them.
- Last.fm rejects scrobbles older than 14 days, so after a long break older plays are
  shifted into the last 14 days, so they are still scrobbled, with approximate times.
- The first run of each service only takes a snapshot (so already-scrobbled history isn't
  duplicated). Signing in to a different account starts over the same way.
- New plays are saved, with their timestamps, before they are sent, and leave that queue
  batch by batch as Last.fm confirms them. A run that fails halfway is resumed next time;
  plays from a batch whose answer was lost are first looked up in your Last.fm history,
  so they aren't sent twice. Plays waiting for one Last.fm account are never sent to
  another one.
- If a service that was working loses its login (signed out of YouTube Music, Yandex token
  expired), you get a **Chrome notification** once. Services you never connected are
  skipped silently.

> A separate extension for bulk-editing past scrobbles and finding duplicate artists lives in
> [`lastfm-editor/`](lastfm-editor/).

> The earlier Cloud Run web app is kept in [`legacy/`](legacy/). It stopped working
> because YouTube Music no longer accepts OAuth tokens from third-party apps.

## Setup (each user, once)

### 1. Install the extension

1. Open `chrome://extensions`, enable **Developer mode** (top right).
2. **Load unpacked** → select the `extension/` folder.
3. Pin the extension and open its popup.

The extension ID is fixed (`kdplkjkfnmnglpfepkhnacalkogpaibm`, via the `key` in
`manifest.json`), so stored settings survive reloads and moving the folder.

### 2. Last.fm API account

Every user creates their own (free) API account and enters it in the popup:

1. Go to https://www.last.fm/api/account/create (signed in to Last.fm).
   Any application name and description; leave the callback URL empty.
2. Copy the **API key** and **Shared secret** into the popup → **Save**.
   The extension checks them with Last.fm before saving. They are stored only in
   this browser (`chrome.storage.local`) and are never part of the extension files.

### 3. Connect your music service(s)

**YouTube Music:** be signed in to https://music.youtube.com in this Chrome profile (with
the account whose history you want to scrobble). The popup shows "✓ Signed in". Nothing
else to do: the extension uses that browser login.

**Yandex Music:** click **Connect Yandex Music**. Yandex's approval page opens in a tab;
if you're signed in to Yandex in Chrome it's one click on **Allow** (otherwise log in
first). The extension takes the token from the redirect to music.yandex.ru and closes the
tab. The token is valid for about a year; when it expires you get a notification and
reconnect the same way. If the tab doesn't close by itself, use **Paste a token instead**
and paste the whole `music.yandex.ru/#access_token=…` URL from the address bar.

> Yandex doesn't let third parties register Music apps, so (like every unofficial Yandex
> Music tool) the extension uses the Yandex Music client ID for this login.

### 4. Connect Last.fm

1. Click **Connect Last.fm**. Last.fm's approval page opens in a new tab (log in there
   first if needed) → **Yes, allow access**. The extension picks this up, closes the tab,
   stores your personal session key and immediately runs once to take the history snapshots.
   Plays already in your history at that moment are *not* scrobbled; everything after is.
2. From then on new plays are scrobbled daily, or whenever you click **Run now**.

To change the API account later use the **Last.fm API key** link at the bottom of the
popup (changing the key disconnects Last.fm; just connect again).

## Backup of your Last.fm history

The **Backup** card in the popup downloads your whole scrobble history (enabled once the API
key is saved; uses the connected Last.fm account, or asks for a username):

- Read with `user.getRecentTracks` in batches of 200 (about 1 s each, so ~10 minutes for
  100,000 scrobbles), up to the moment the backup started.
- Each batch is stored in the extension (IndexedDB) as soon as it arrives, in one write
  together with its **control record**: batch number, where it started reading and where the
  next batch starts, row count, newest/oldest timestamp, running total, a SHA-256 checksum
  of the rows and whether it was the last batch. Resuming continues from the last stored
  control record; **Check backup** verifies every batch against its record and the chain
  between them (no missing, overlapping or damaged batches, no duplicates), and the total
  against the number of scrobbles Last.fm reported when the backup started. Unexpected
  Last.fm responses are retried, never taken as the end of the history. Progress is
  shown in the popup. Pause / Resume at any time; closing the popup or Chrome stopping the
  background worker doesn't lose anything, it continues from the next batch. Each batch is
  "the 200 scrobbles just older than the oldest one saved", so scrobbles added, edited or
  deleted meanwhile (e.g. by the daily scrobble run) cause no duplicates or gaps. Last.fm
  errors are retried; a permanent one stops the backup with a **Resume** button.
- When the backup is complete it is checked and **saved automatically** to
  `Downloads/lastfm-backup/lastfm-<user>-<date>.jsonl` (Chrome's download folder; a
  notification tells you, clicking it shows the file). JSON Lines: one scrobble per line,
  in Last.fm's own track format (`artist`, `name`, `album`, `date.uts`, `mbid`, `url`; image
  links left out), newest first. **Save file** writes it again, or saves a `-partial` file
  of what's stored so far while paused. The copy inside the extension (IndexedDB) is only
  for resuming and checking: it is deleted with the extension, the file is your backup.

## Sharing with someone else

```bash
npm run package        # creates ytm-scrobbler.zip from extension/
```

The zip contains no credentials (plus the license, notices and privacy policy). Send it;
they unzip it somewhere permanent and do the setup above with their own Last.fm API
account. To update: replace the folder contents and click the reload icon on
`chrome://extensions` (settings and snapshot are kept).

The extensions are not published on the Chrome Web Store: see the note at the top.

## Development

```bash
npm test               # Node's built-in test runner, no dependencies
```

| File | Purpose |
|---|---|
| `extension/lib/core.js` | which history entries are new (list alignment for YouTube, per-day counts for Yandex), metadata cleanup, timestamps |
| `extension/lib/ytm.js` | YouTube Music history request (SAPISIDHASH auth) + parsing |
| `extension/lib/yandex.js` | Yandex Music token handling, history + track requests, parsing |
| `extension/lib/lastfm.js`, `md5.js` | Last.fm signing, web-auth session, batch scrobbling |
| `extension/lib/runner.js` | one run over all services: fetch → diff → outbox + new snapshot → scrobble, account changes, login-expiry tracking |
| `extension/background.js` | scheduling, cookies, Last.fm/Yandex login, notifications, popup messages |
| `extension/popup.*` | UI |

### Troubleshooting

- Errors are shown in the popup and as a red **!** on the icon.
- Service worker logs: `chrome://extensions` → YTM Scrobbler → **Service worker** link.
- "Not signed in to music.youtube.com": sign in there in the same Chrome profile.
- "Your history is paused": enable YouTube history in your Google account settings.
- Yandex "login expired": click **Reconnect** in the popup (or the notification).
- If you use several Google accounts in one profile, the extension reads the first one
  (`authuser=0`), the default account.

## License

[0BSD](LICENSE): use, copy, modify and distribute freely, with or without attribution.
Third-party notices: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
