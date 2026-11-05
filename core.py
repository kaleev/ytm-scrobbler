"""Pure logic: figure out which YouTube Music history entries are new plays,
clean up their metadata and give them plausible timestamps.

No network access here, so everything in this file is unit-tested.
"""

from __future__ import annotations

import re

# How many entries of the new history we try to line up with the old one.
ALIGN_WINDOW = 10
# Entries of the old history allowed to vanish without explanation
# (YouTube Music occasionally drops items, e.g. deleted/unavailable songs).
MAX_UNEXPLAINED_GAPS = 2
# Upper bound of plays we scrobble in one run when history can't be aligned.
FALLBACK_LIMIT = 50
DEFAULT_DURATION = 210  # seconds, used when YTM doesn't report a duration
MIN_DURATION = 30  # Last.fm ignores tracks shorter than 30 seconds

SKIP_VIDEO_TYPES = {"MUSIC_VIDEO_TYPE_PODCAST_EPISODE"}


def _aligns_at(curr_ids: list[str], prev_ids: list[str], j: int) -> bool:
    """True if curr_ids[j:] looks like the continuation of prev_ids.

    Everything above position j is treated as new plays. YouTube Music moves a
    replayed song to the top (removing it from its old position), so an entry
    of the old list may be skipped if it reappears among the new plays.
    """
    window = curr_ids[j : j + ALIGN_WINDOW]
    if not window:
        return False
    moved_up = set(curr_ids[:j])
    gaps = 0
    p = 0
    for vid in window:
        while p < len(prev_ids) and prev_ids[p] != vid:
            if prev_ids[p] not in moved_up:
                gaps += 1
                if gaps > MAX_UNEXPLAINED_GAPS:
                    return False
            p += 1
        if p == len(prev_ids):
            return False
        p += 1
    return True


def find_new_plays(prev_ids: list[str] | None, curr: list[dict]) -> list[dict]:
    """Return the history entries (newest first) that were played since the
    snapshot ``prev_ids`` was taken. ``prev_ids is None`` means first run."""
    curr = [c for c in curr if c.get("videoId")]
    if prev_ids is None or not curr:
        return []
    curr_ids = [c["videoId"] for c in curr]
    for j in range(len(curr_ids)):
        if _aligns_at(curr_ids, prev_ids, j):
            return curr[:j]
    # Could not line the lists up (very long session, or YTM reshuffled its
    # history). Be conservative: recent entries we have never seen before.
    seen = set(prev_ids)
    recent = [
        c
        for c in curr
        if c["videoId"] not in seen and (c.get("played") or "").lower() in ("today", "")
    ]
    return recent[:FALLBACK_LIMIT]


_NOISE = re.compile(
    r"\s*[\(\[]\s*(official\s+)?(music\s+video|video|audio|lyric(s)?\s+video|lyrics?|visualizer|"
    r"official\s+(music\s+)?video|official\s+audio|official\s+lyric\s+video|hd|hq|4k)\s*[\)\]]",
    re.IGNORECASE,
)


def to_track(item: dict) -> dict | None:
    """Convert a ytmusicapi history entry into Last.fm scrobble fields.
    Returns None for things that shouldn't be scrobbled."""
    if item.get("videoType") in SKIP_VIDEO_TYPES:
        return None
    title = (item.get("title") or "").strip()
    artists = [a.get("name") for a in (item.get("artists") or []) if a.get("name")]
    if not title or not artists:
        return None
    duration = item.get("duration_seconds")
    if duration is not None and duration < MIN_DURATION:
        return None

    artist = artists[0]
    album = (item.get("album") or {}).get("name")
    vtype = item.get("videoType")
    if vtype != "MUSIC_VIDEO_TYPE_ATV":  # not a plain "song": clean up video titles
        title = _NOISE.sub("", title).strip()
        if vtype == "MUSIC_VIDEO_TYPE_UGC" and " - " in title:
            # user uploads are usually "Artist - Title" on someone's channel
            left, right = title.split(" - ", 1)
            artist, title = left.strip(), right.strip()
    track = {"artist": artist, "track": title, "videoId": item["videoId"]}
    if album:
        track["album"] = album
    if duration:
        track["duration"] = int(duration)
    return track


def assign_timestamps(tracks: list[dict], now: int, last_check: int | None) -> list[dict]:
    """Give each track (newest first) a start timestamp.

    History has no play times, so we stack the tracks back-to-back ending
    "now" and, if that reaches past the previous check, squeeze them evenly
    into the interval between the previous check and now.
    """
    if not tracks:
        return []
    starts = []
    t = now
    for tr in tracks:
        t -= tr.get("duration") or DEFAULT_DURATION
        starts.append(t)
    lower = last_check if last_check is not None else now - 14 * 24 * 3600 + 3600
    if starts[-1] < lower:
        span = max(now - lower, len(tracks))
        step = span / (len(tracks) + 1)
        starts = [int(now - step * (i + 1)) for i in range(len(tracks))]
    # make strictly decreasing so Last.fm doesn't treat them as duplicates
    out = []
    prev = None
    for tr, ts in zip(tracks, starts):
        ts = int(ts)
        if prev is not None and ts >= prev:
            ts = prev - 1
        prev = ts
        out.append({**tr, "timestamp": ts})
    return out
