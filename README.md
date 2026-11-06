# YTM Scrobbler

A Chrome extension that scrobbles your **YouTube Music play history** to **Last.fm**,
including plays from your phone, TV or any other device signed in to the same account.

It reads history through the browser's own music.youtube.com login (no Google OAuth,
no server), compares it with a local snapshot and scrobbles only the new plays.

- Runs automatically on browser start and **at most once a day**; **Run now** forces a run.
- History has no play times, so plays are spread over the time since the previous run.
  Last.fm rejects scrobbles older than 14 days, so after a long break older plays are
  shifted into the last 14 days: **every song still gets scrobbled**, with approximate times.
- The very first run only takes a snapshot (so already-scrobbled history isn't duplicated).

> The earlier Cloud Run web app is kept in [`legacy/`](legacy/). It stopped working
> because YouTube Music no longer accepts OAuth tokens from third-party apps.

## Setup

### 1. Last.fm API account (once, shared by everyone you give the extension to)

Create one at https://www.last.fm/api/account/create (any name/description; the
callback URL can be left empty). You get an **API key** and a **Shared secret**.

These identify the *app*, not a user. Each person still connects their own Last.fm
account in the popup; that creates their personal session key, stored only in their browser.

Either:
- copy `extension/lastfm.example.json` to `extension/lastfm.json` and fill it in
  (git-ignored, and bundled when you zip the folder for someone), **or**
- paste the key and secret into the popup on first use.

### 2. Install the extension

1. Open `chrome://extensions`, enable **Developer mode** (top right).
2. **Load unpacked** → select the `extension/` folder.
3. Pin the extension and open its popup.

The extension ID is fixed (`kdplkjkfnmnglpfepkhnacalkogpaibm`, via the `key` in
`manifest.json`), so stored data survives reloads and moving the folder.

### 3. Connect

1. Be signed in to https://music.youtube.com in this Chrome profile (with the account
   whose history you want to scrobble). The popup shows "✓ Signed in".
2. Click **Connect Last.fm** and approve. This immediately runs once to take the
   history snapshot.
3. From then on new plays are scrobbled daily, or whenever you click **Run now**.

## Sharing with someone else

```bash
npm run package        # creates ytm-scrobbler.zip from extension/ (includes lastfm.json if present)
```

Send the zip; they unzip it somewhere permanent and follow step 2–3 above.
To update: replace the folder contents and click the reload icon on `chrome://extensions`
(their connection and snapshot are kept).

A Chrome Web Store listing (unlisted, $5 one-time developer fee) would give automatic
updates, but then **don't bundle `lastfm.json`**, since anyone with the link could
download the package; users would paste the API key/secret into the popup instead.

## Development

```bash
npm test               # Node's built-in test runner, no dependencies
```

| File | Purpose |
|---|---|
| `extension/lib/core.js` | which history entries are new, metadata cleanup, timestamps |
| `extension/lib/ytm.js` | YouTube Music history request (SAPISIDHASH auth) + parsing |
| `extension/lib/lastfm.js`, `md5.js` | Last.fm signing, web-auth session, batch scrobbling |
| `extension/lib/runner.js` | one run: fetch → diff → scrobble → new snapshot |
| `extension/background.js` | scheduling, cookies, Last.fm login, popup messages |
| `extension/popup.*` | UI |

### Troubleshooting

- Errors are shown in the popup and as a red **!** on the icon.
- Service worker logs: `chrome://extensions` → YTM Scrobbler → **Service worker** link.
- "Not signed in to music.youtube.com": sign in there in the same Chrome profile.
- "Your history is paused": enable YouTube history in your Google account settings.
- If you use several Google accounts in one profile, the extension reads the first one
  (`authuser=0`), the default account.
