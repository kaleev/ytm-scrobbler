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
