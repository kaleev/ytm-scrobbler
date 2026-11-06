from core import (
    DEFAULT_DURATION,
    FALLBACK_LIMIT,
    assign_timestamps,
    find_new_plays,
    to_track,
)


def h(*ids, played="Today"):
    return [{"videoId": i, "played": played} for i in ids]


# ---------- find_new_plays ----------

def test_first_run_returns_nothing():
    assert find_new_plays(None, h("a", "b")) == []


def test_empty_history_returns_nothing():
    assert find_new_plays(["a"], []) == []


def test_no_change():
    assert find_new_plays(["a", "b", "c"], h("a", "b", "c")) == []


def test_new_plays_on_top():
    new = find_new_plays(["a", "b", "c"], h("x", "y", "a", "b", "c"))
    assert [n["videoId"] for n in new] == ["x", "y"]


def test_replayed_song_moves_to_top():
    # "b" was played again: YTM removes it from its old position and puts it on top
    new = find_new_plays(["a", "b", "c", "d"], h("b", "a", "c", "d"))
    assert [n["videoId"] for n in new] == ["b"]


def test_old_tail_drops_off():
    # history is capped, so the oldest entries disappear
    new = find_new_plays(["a", "b", "c", "d"], h("x", "a", "b", "c"))
    assert [n["videoId"] for n in new] == ["x"]


def test_tolerates_a_vanished_entry():
    new = find_new_plays(["a", "gone", "b", "c"], h("x", "a", "b", "c"))
    assert [n["videoId"] for n in new] == ["x"]


def test_entries_without_video_id_are_ignored():
    curr = [{"title": "no id"}] + h("x", "a", "b")
    new = find_new_plays(["a", "b"], curr)
    assert [n["videoId"] for n in new] == ["x"]


def test_fallback_when_unalignable_only_unseen_recent():
    prev = ["p1", "p2", "p3"]
    # nothing lines up with prev -> fallback: unseen entries played "Today" only
    curr = h("n1") + [{"videoId": "q", "played": "Last week"}] + h("n2")
    new = find_new_plays(prev, curr)
    assert [n["videoId"] for n in new] == ["n1", "n2"]


def test_fallback_is_capped():
    curr = h(*[f"n{i}" for i in range(FALLBACK_LIMIT + 20)])
    assert len(find_new_plays(["zzz"], curr)) == FALLBACK_LIMIT


# ---------- to_track ----------

def song(**kw):
    base = {
        "videoId": "v1",
        "title": "Song",
        "artists": [{"name": "Artist"}, {"name": "Feat"}],
        "album": {"name": "Album"},
        "duration_seconds": 200,
        "videoType": "MUSIC_VIDEO_TYPE_ATV",
    }
    base.update(kw)
    return base


def test_plain_song():
    assert to_track(song()) == {
        "artist": "Artist", "track": "Song", "videoId": "v1", "album": "Album", "duration": 200,
    }


def test_podcast_skipped():
    assert to_track(song(videoType="MUSIC_VIDEO_TYPE_PODCAST_EPISODE")) is None


def test_missing_title_or_artist_skipped():
    assert to_track(song(title="")) is None
    assert to_track(song(artists=[])) is None


def test_too_short_skipped():
    assert to_track(song(duration_seconds=10)) is None


def test_video_title_noise_removed():
    t = to_track(song(title="Song (Official Music Video)", videoType="MUSIC_VIDEO_TYPE_OMV"))
    assert t["track"] == "Song"


def test_song_title_not_cleaned():
    # a real song can legitimately be called "... (Video)"
    t = to_track(song(title="Song (Video)"))
    assert t["track"] == "Song (Video)"


def test_ugc_artist_dash_title_split():
    t = to_track(song(title="Real Artist - Real Song [HD]", videoType="MUSIC_VIDEO_TYPE_UGC",
                      artists=[{"name": "Some Channel"}]))
    assert (t["artist"], t["track"]) == ("Real Artist", "Real Song")


def test_no_album_no_duration():
    t = to_track(song(album=None, duration_seconds=None))
    assert "album" not in t and "duration" not in t


# ---------- assign_timestamps ----------

def test_empty():
    assert assign_timestamps([], 1000, None) == []


def test_stacked_back_to_back():
    tracks = [{"duration": 100}, {"duration": 200}, {}]
    out = assign_timestamps(tracks, 10_000, last_check=0)
    assert [t["timestamp"] for t in out] == [9_900, 9_700, 9_700 - DEFAULT_DURATION]


def test_squeezed_into_interval_since_last_check():
    tracks = [{"duration": 300}] * 4
    out = assign_timestamps(tracks, now=1_000, last_check=500)
    ts = [t["timestamp"] for t in out]
    assert all(500 < t < 1_000 for t in ts)


def test_strictly_decreasing():
    tracks = [{"duration": 1}] * 50
    ts = [t["timestamp"] for t in assign_timestamps(tracks, now=1_000, last_check=990)]
    assert all(a > b for a, b in zip(ts, ts[1:]))


def test_original_fields_kept():
    out = assign_timestamps([{"artist": "A", "track": "T", "duration": 60}], 1_000, 0)
    assert out[0]["artist"] == "A" and out[0]["track"] == "T"
