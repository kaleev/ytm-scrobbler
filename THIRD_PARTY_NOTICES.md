# Third-party notices

The extensions have no third-party runtime dependencies. The notes below cover
projects whose work they build on.

## ytmusicapi

`extension/lib/ytm.js` follows the request format and response parsing of
[ytmusicapi](https://github.com/sigma67/ytmusicapi) (`get_history`,
`parse_playlist_item`, `get_account_info`), and its test fixtures are modelled on
the response shapes that project documents.

```
MIT License

Copyright (c) 2026 sigma67

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## yandex-music-api

`extension/lib/yandex.js` calls the same Yandex Music endpoints, with the same
login approach, that [yandex-music-api](https://github.com/MarshalX/yandex-music-api)
(LGPL-3.0) documents. No code from that project is included.

## MD5

`extension/lib/md5.js` is an independent implementation of the algorithm
specified in [RFC 1321](https://www.rfc-editor.org/rfc/rfc1321); no reference
code is included.

## Trademarks

YouTube and YouTube Music are trademarks of Google LLC; Yandex and Yandex Music of
Yandex LLC; Last.fm of Last.fm Ltd. They are used here only to name the services
the extensions work with. This project is not affiliated with or endorsed by any of
them.
