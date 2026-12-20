def test_login_page_when_signed_out(client):
    r = client.get("/")
    assert r.status_code == 200 and "Sign in with Google" in r.text


def test_google_auth_redirect(client):
    r = client.get("/auth/google", follow_redirects=False)
    assert r.status_code in (302, 307)
    loc = r.headers["location"]
    assert loc.startswith("https://accounts.google.com/")
    assert "redirect_uri=https%3A%2F%2Fapp.example%2Fauth%2Fgoogle%2Fcallback" in loc
    assert "youtube" in loc


def test_task_endpoint_requires_secret(client):
    assert client.post("/tasks/scrobble").status_code == 403
    assert client.post("/tasks/scrobble", headers={"Authorization": "Bearer wrong"}).status_code == 403


def test_task_endpoint_with_secret(client, main_module, monkeypatch):
    import scrobble

    async def fake_all(*a, **k):
        return ["ok"]

    monkeypatch.setattr(scrobble, "scrobble_all", fake_all)
    r = client.post("/tasks/scrobble", headers={"Authorization": "Bearer test-task-secret"})
    assert r.status_code == 200 and r.json() == {"results": ["ok"]}


def test_manual_scrobble_requires_login(client):
    assert client.post("/scrobble/me").status_code == 401


def test_dashboard_has_run_now_button(main_module):
    html = main_module._page_dashboard("a@b", "A", True, True, "alice", None, [])
    assert 'id="run-btn"' in html and "/scrobble/me" in html


def test_allowed_users_parsed_case_insensitively(main_module):
    assert main_module.ALLOWED_LASTFM_USERS == {"alice", "bob"}


def _fake_google(monkeypatch, main_module, scope):
    import httpx

    class Resp:
        def __init__(self, body): self._b = body
        def json(self): return self._b

    class FakeClient:
        async def __aenter__(self): return self
        async def __aexit__(self, *a): pass
        async def post(self, *a, **k):
            return Resp({"access_token": "at", "refresh_token": "rt", "expires_in": 3600, "scope": scope})
        async def get(self, *a, **k):
            return Resp({"email": "a@b.c", "name": "A"})

    monkeypatch.setattr(httpx, "AsyncClient", FakeClient)
    main_module.db.reset_mock()


def _callback(client):
    r = client.get("/auth/google", follow_redirects=False)
    from urllib.parse import parse_qs, urlparse
    state = parse_qs(urlparse(r.headers["location"]).query)["state"][0]
    return client.get(f"/auth/google/callback?code=c&state={state}", follow_redirects=False)


def test_callback_without_youtube_scope_does_not_store_token(client, main_module, monkeypatch):
    _fake_google(monkeypatch, main_module, "openid email profile")
    r = _callback(client)
    assert r.status_code == 200 and "YouTube access not granted" in r.text
    saved = main_module.db.collection("users").document("a@b.c").set.call_args.args[0]
    assert saved["ytm_credentials"] is main_module.firestore.DELETE_FIELD


def test_callback_with_youtube_scope_stores_token(client, main_module, monkeypatch):
    _fake_google(monkeypatch, main_module, f"openid email {main_module.YOUTUBE_SCOPE}")
    r = _callback(client)
    assert r.status_code in (302, 307) and r.headers["location"] == "/"
    saved = main_module.db.collection("users").document("a@b.c").set.call_args.args[0]
    assert saved["ytm_credentials"]["refresh_token"] == "rt"
    assert main_module.YOUTUBE_SCOPE in saved["ytm_credentials"]["scope"]


def test_manual_run_error_returns_json(client, main_module, monkeypatch):
    import scrobble

    _fake_google(monkeypatch, main_module, f"openid {main_module.YOUTUBE_SCOPE}")
    _callback(client)  # signs in

    async def boom(*a, **k):
        raise RuntimeError("kaboom")

    monkeypatch.setattr(scrobble, "scrobble_user", boom)
    r = client.post("/scrobble/me")
    assert r.status_code == 500 and r.json() == {"message": "Error: kaboom"}


def test_dashboard_escapes_account_and_track_text(main_module):
    evil = "<script>alert(1)</script>"
    html = main_module._page_dashboard(f"a{evil}@b", "A", True, True, evil, None, [f"Artist — {evil}"])
    assert evil not in html
    assert "&lt;script&gt;alert(1)&lt;/script&gt;" in html


def test_google_error_is_escaped(client):
    r = client.get("/auth/google/callback", params={"error": "<img src=x onerror=alert(1)>"})
    assert "<img" not in r.text and "&lt;img" in r.text
