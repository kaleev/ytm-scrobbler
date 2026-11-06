"""Scrobbling logic: fetch YTM history, diff, scrobble to Last.fm."""
import time

import httpx
from ytmusicapi import YTMusic
from ytmusicapi import OAuthCredentials
from ytmusicapi.exceptions import YTMusicServerError

YOUTUBE_SCOPE = "https://www.googleapis.com/auth/youtube"

from core import assign_timestamps, find_new_plays, to_track
import lastfm


async def _refresh_token(creds: dict, client_id: str, client_secret: str) -> dict:
    if creds.get("expires_at", 0) > time.time() + 60:
        return creds
    async with httpx.AsyncClient() as client:
        r = (await client.post("https://oauth2.googleapis.com/token", data={
            "refresh_token": creds["refresh_token"],
            "client_id": client_id,
            "client_secret": client_secret,
            "grant_type": "refresh_token",
        })).json()
    return {
        **creds,
        "access_token": r["access_token"],
        "expires_at": time.time() + r.get("expires_in", 3600),
    }


def _ytmusic(creds: dict, client_id: str, client_secret: str) -> YTMusic:
    # ytmusicapi detects OAuth from these token keys; creds are already fresh (see _refresh_token)
    expires_at = int(creds["expires_at"])
    token = {
        "scope": "https://www.googleapis.com/auth/youtube",
        "token_type": "Bearer",
        "access_token": creds["access_token"],
        "refresh_token": creds.get("refresh_token", ""),
        "expires_at": expires_at,
        "expires_in": max(1, expires_at - int(time.time())),
    }
    oauth = OAuthCredentials(client_id=client_id, client_secret=client_secret)
    return YTMusic(auth=token, oauth_credentials=oauth)


async def scrobble_user(
    email: str, user_data: dict, state: dict, db,
    api_key: str, api_secret: str, client_id: str, client_secret: str,
) -> str:
    creds = user_data.get("ytm_credentials")
    session = user_data.get("lastfm_session")

    if not creds:
        return f"{email}: YouTube Music not connected"
    if not creds.get("refresh_token"):
        return f"{email}: no refresh token — user must re-authorise"
    if not session:
        return f"{email}: Last.fm not connected"
    scope = creds.get("scope")
    if scope is not None and YOUTUBE_SCOPE not in scope.split():
        return f"{email}: YouTube access not granted — sign in again and tick the YouTube checkbox"

    creds = await _refresh_token(creds, client_id, client_secret)
    db.collection("users").document(email).update({"ytm_credentials": creds})

    ytm = _ytmusic(creds, client_id, client_secret)
    try:
        history = ytm.get_history()
    except YTMusicServerError as e:
        if "403" in str(e):
            return (f"{email}: YouTube Music refused access (HTTP 403) — sign out, sign in again "
                    "and make sure the YouTube checkbox is ticked")
        raise

    now = int(time.time())
    first_run = "history" not in state
    new_items = find_new_plays(state.get("history"), history)
    tracks = [t for t in (to_track(i) for i in new_items) if t]
    tracks = assign_timestamps(tracks, now, state.get("last_check"))

    if not first_run and tracks:
        lastfm.scrobble(tracks, api_key, api_secret, session)
        recent = (state.get("recent", []) + [f"{t['artist']} - {t['track']}" for t in reversed(tracks)])[-30:]
        db.collection("users").document(email).update({
            "last_track": f"{tracks[0]['artist']} - {tracks[0]['track']}",
            "last_scrobble_at": now,
        })
    else:
        recent = state.get("recent", [])

    if history:
        db.collection("state").document(email).set({
            "history": [h["videoId"] for h in history if h.get("videoId")],
            "last_check": now,
            "recent": recent,
        })

    if first_run:
        return f"{email}: first run — history snapshot saved, nothing scrobbled"
    return f"{email}: scrobbled {len(tracks)} track(s)"


async def scrobble_all(
    db, api_key: str, api_secret: str, client_id: str, client_secret: str
) -> list[str]:
    results = []
    for user_doc in db.collection("users").stream():
        state_doc = db.collection("state").document(user_doc.id).get()
        try:
            msg = await scrobble_user(
                user_doc.id, user_doc.to_dict(), state_doc.to_dict() or {},
                db, api_key, api_secret, client_id, client_secret,
            )
        except Exception as e:
            msg = f"{user_doc.id}: error — {e}"
        results.append(msg)
    return results
