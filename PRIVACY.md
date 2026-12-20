# Privacy

This applies to both extensions in this repository: **YTM Scrobbler** (`extension/`)
and **Last.fm Scrobble Editor** (`lastfm-editor/`).

**No data is sent to the authors or to any server other than the music services
themselves.** There is no analytics, tracking or telemetry.

## YTM Scrobbler

Stored in this browser only (`chrome.storage.local` and IndexedDB):

| Data | Why | Sent to |
|---|---|---|
| Last.fm API key and shared secret | to call the Last.fm API with your own API account | Last.fm |
| Last.fm session key and user name | to scrobble to your account | Last.fm |
| Yandex Music OAuth token, login and display name | to read your Yandex Music history | Yandex |
| Snapshots of your recent play history, plays waiting to be scrobbled, recent scrobbles, account names they belong to | to find new plays and avoid duplicates | not sent |
| Last.fm history backup | the backup you asked for; saved to your Downloads folder when complete | not sent |

YouTube Music is read with the browser's existing music.youtube.com login: the
extension reads the `SAPISID` cookies to sign requests to music.youtube.com and
does not store them.

## Last.fm Scrobble Editor

Reads your last.fm library pages and submits Last.fm's edit forms with your
last.fm login, in a background www.last.fm tab. It stores nothing except whether
you accepted the notice. The optional **Save log** file is created only when you
click it and stays on your computer; it can contain parts of your library and
Last.fm's responses (with CSRF tokens removed), so review it before sharing it.

## Deleting your data

- Popup: **Disconnect** removes the Last.fm session or the Yandex token;
  **Delete stored backup** removes the backup.
- Removing an extension from `chrome://extensions` deletes everything it stored.
- You can also revoke access at https://www.last.fm/settings/applications and
  https://id.yandex.ru/security.
