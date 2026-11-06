"""Minimal Last.fm API client (signing, mobile session, batch scrobbling)."""

from __future__ import annotations

import hashlib

import requests

API_URL = "https://ws.audioscrobbler.com/2.0/"


class LastfmError(RuntimeError):
    def __init__(self, message: str, code: int | None = None):
        super().__init__(message)
        self.code = code


def _sign(params: dict, secret: str) -> str:
    raw = "".join(f"{k}{params[k]}" for k in sorted(params) if k not in ("format", "callback"))
    return hashlib.md5((raw + secret).encode("utf-8")).hexdigest()


def call(method: str, params: dict, api_key: str, secret: str, session_key: str | None = None) -> dict:
    data = {"method": method, "api_key": api_key, **params}
    if session_key:
        data["sk"] = session_key
    data["api_sig"] = _sign(data, secret)
    data["format"] = "json"
    resp = requests.post(API_URL, data=data, timeout=30)
    try:
        body = resp.json()
    except ValueError:
        raise LastfmError(f"{method}: HTTP {resp.status_code}, non-JSON response") from None
    if "error" in body:
        raise LastfmError(f"{method}: error {body['error']}: {body.get('message')}", int(body["error"]))
    return body


def get_mobile_session(username: str, password: str, api_key: str, secret: str) -> str:
    body = call("auth.getMobileSession", {"username": username, "password": password}, api_key, secret)
    return body["session"]["key"]


def scrobble(tracks: list[dict], api_key: str, secret: str, session_key: str) -> tuple[int, int]:
    """Scrobble tracks (dicts with artist, track, timestamp, optional album,
    duration). Returns (accepted, ignored)."""
    accepted = ignored = 0
    for start in range(0, len(tracks), 50):  # API limit: 50 per request
        params = {}
        for i, tr in enumerate(tracks[start : start + 50]):
            params[f"artist[{i}]"] = tr["artist"]
            params[f"track[{i}]"] = tr["track"]
            params[f"timestamp[{i}]"] = str(tr["timestamp"])
            if tr.get("album"):
                params[f"album[{i}]"] = tr["album"]
            if tr.get("duration"):
                params[f"duration[{i}]"] = str(tr["duration"])
        body = call("track.scrobble", params, api_key, secret, session_key)
        attr = body.get("scrobbles", {}).get("@attr", {})
        accepted += int(attr.get("accepted", 0))
        ignored += int(attr.get("ignored", 0))
    return accepted, ignored
