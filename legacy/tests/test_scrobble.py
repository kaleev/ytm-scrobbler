import asyncio
import time
from unittest import mock


import scrobble


def run(coro):
    return asyncio.run(coro)


def test_ytmusic_client_uses_custom_oauth():
    creds = {"access_token": "at", "refresh_token": "rt", "expires_at": time.time() + 3600}
    ytm = scrobble._ytmusic(creds, "cid", "csec")
    assert ytm.auth_type.name == "OAUTH_CUSTOM_CLIENT"


def _db():
    return mock.MagicMock()


FRESH = {"access_token": "at", "refresh_token": "rt", "expires_at": time.time() + 3600}


def _user(**kw):
    return {"ytm_credentials": FRESH, "lastfm_session": "sk", **kw}


def _call(user, state, history):
    db = _db()
    fake_ytm = mock.Mock()
    fake_ytm.get_history.return_value = history
    with mock.patch.object(scrobble, "_ytmusic", return_value=fake_ytm), \
         mock.patch.object(scrobble.lastfm, "scrobble", return_value=(1, 0)) as lfm:
        msg = run(scrobble.scrobble_user("u@x", user, state, db, "k", "s", "cid", "csec"))
    return msg, db, lfm


def song(vid, title="T"):
    return {"videoId": vid, "title": title, "artists": [{"name": "A"}],
            "duration_seconds": 200, "videoType": "MUSIC_VIDEO_TYPE_ATV", "played": "Today"}


def test_not_connected_messages():
    assert "YouTube Music not connected" in run(scrobble.scrobble_user("u", {}, {}, _db(), "k", "s", "c", "c"))
    no_rt = {"ytm_credentials": {"access_token": "a"}, "lastfm_session": "sk"}
    assert "no refresh token" in run(scrobble.scrobble_user("u", no_rt, {}, _db(), "k", "s", "c", "c"))
    no_lfm = {"ytm_credentials": FRESH}
    assert "Last.fm not connected" in run(scrobble.scrobble_user("u", no_lfm, {}, _db(), "k", "s", "c", "c"))


def test_first_run_snapshots_without_scrobbling():
    msg, db, lfm = _call(_user(), {}, [song("a"), song("b")])
    assert "first run" in msg
    lfm.assert_not_called()
    saved = db.collection("state").document("u@x").set.call_args.args[0]
    assert saved["history"] == ["a", "b"]


def test_scrobbles_new_plays():
    state = {"history": ["a", "b"], "last_check": int(time.time()) - 3600, "recent": []}
    msg, db, lfm = _call(_user(), state, [song("x", "New"), song("a"), song("b")])
    assert msg == "u@x: scrobbled 1 track(s)"
    (tracks, *_), _ = lfm.call_args
    assert [t["track"] for t in tracks] == ["New"]
    saved = db.collection("state").document("u@x").set.call_args.args[0]
    assert saved["history"] == ["x", "a", "b"] and saved["recent"] == ["A - New"]


def test_nothing_new():
    state = {"history": ["a"], "last_check": int(time.time()) - 60}
    msg, _, lfm = _call(_user(), state, [song("a")])
    assert msg == "u@x: scrobbled 0 track(s)"
    lfm.assert_not_called()


def test_refresh_skipped_when_token_fresh():
    assert run(scrobble._refresh_token(FRESH, "c", "s")) is FRESH


def test_refresh_when_expiring():
    stale = {"access_token": "old", "refresh_token": "rt", "expires_at": 0}
    resp = mock.Mock()
    resp.json.return_value = {"access_token": "new", "expires_in": 3600}
    client = mock.AsyncMock()
    client.post.return_value = resp
    client.__aenter__.return_value = client
    with mock.patch.object(scrobble.httpx, "AsyncClient", return_value=client):
        out = run(scrobble._refresh_token(stale, "c", "s"))
    assert out["access_token"] == "new" and out["refresh_token"] == "rt"
    assert out["expires_at"] > time.time() + 3000


def test_scrobble_all_isolates_errors():
    good, bad = mock.Mock(id="good"), mock.Mock(id="bad")
    good.to_dict.return_value, bad.to_dict.return_value = {}, {}
    db = _db()
    db.collection.return_value.stream.return_value = [good, bad]

    async def fake(email, *a, **k):
        if email == "bad":
            raise RuntimeError("boom")
        return f"{email}: ok"

    with mock.patch.object(scrobble, "scrobble_user", side_effect=fake):
        res = run(scrobble.scrobble_all(db, "k", "s", "c", "c"))
    assert res == ["good: ok", "bad: error — boom"]


def test_missing_youtube_scope_is_reported():
    user = _user(ytm_credentials={**FRESH, "scope": "openid email profile"})
    msg, _, lfm = _call(user, {"history": []}, [])
    assert "YouTube access not granted" in msg
    lfm.assert_not_called()


def test_ytm_403_gives_actionable_message():
    from ytmusicapi.exceptions import YTMusicServerError

    fake_ytm = mock.Mock()
    fake_ytm.get_history.side_effect = YTMusicServerError("Server returned HTTP 403: Forbidden.")
    with mock.patch.object(scrobble, "_ytmusic", return_value=fake_ytm):
        msg = run(scrobble.scrobble_user("u@x", _user(), {}, _db(), "k", "s", "c", "c"))
    assert "HTTP 403" in msg and "YouTube checkbox" in msg
