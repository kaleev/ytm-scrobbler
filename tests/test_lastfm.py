import hashlib
from unittest import mock

import pytest

import lastfm


def test_sign_sorts_and_excludes_format_and_callback():
    params = {"b": "2", "a": "1", "format": "json", "callback": "x"}
    expected = hashlib.md5(b"a1b2secret").hexdigest()
    assert lastfm._sign(params, "secret") == expected


def _resp(body, status=200):
    r = mock.Mock(status_code=status)
    r.json.return_value = body
    return r


def test_call_adds_session_signature_and_format():
    with mock.patch.object(lastfm.requests, "post", return_value=_resp({"ok": 1})) as post:
        assert lastfm.call("m", {"x": "1"}, "key", "sec", session_key="sk") == {"ok": 1}
    data = post.call_args.kwargs["data"]
    assert data["sk"] == "sk" and data["format"] == "json"
    unsigned = {k: v for k, v in data.items() if k not in ("api_sig", "format")}
    assert data["api_sig"] == lastfm._sign(unsigned, "sec")


def test_call_raises_on_api_error():
    with mock.patch.object(lastfm.requests, "post", return_value=_resp({"error": 9, "message": "Invalid session"})):
        with pytest.raises(lastfm.LastfmError) as e:
            lastfm.call("m", {}, "k", "s")
    assert e.value.code == 9


def test_call_raises_on_non_json():
    r = mock.Mock(status_code=502)
    r.json.side_effect = ValueError
    with mock.patch.object(lastfm.requests, "post", return_value=r):
        with pytest.raises(lastfm.LastfmError):
            lastfm.call("m", {}, "k", "s")


def test_scrobble_batches_by_50_and_sums():
    tracks = [{"artist": "A", "track": f"T{i}", "timestamp": i} for i in range(120)]
    body = {"scrobbles": {"@attr": {"accepted": "40", "ignored": "1"}}}
    with mock.patch.object(lastfm, "call", return_value=body) as call:
        assert lastfm.scrobble(tracks, "k", "s", "sk") == (120, 3)
    sizes = [sum(1 for k in c.args[1] if k.startswith("artist[")) for c in call.call_args_list]
    assert sizes == [50, 50, 20]


def test_scrobble_optional_fields():
    tracks = [{"artist": "A", "track": "T", "timestamp": 5, "album": "Al", "duration": 180}]
    with mock.patch.object(lastfm, "call", return_value={}) as call:
        lastfm.scrobble(tracks, "k", "s", "sk")
    params = call.call_args.args[1]
    assert params == {"artist[0]": "A", "track[0]": "T", "timestamp[0]": "5",
                      "album[0]": "Al", "duration[0]": "180"}
