"""YouTube Music → Last.fm scrobbler web app."""
import hashlib
import hmac
from html import escape
import logging
import os
import secrets
import time

import httpx
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import HTMLResponse, JSONResponse, RedirectResponse
from google.cloud import firestore
from starlette.middleware.sessions import SessionMiddleware

app = FastAPI()
app.add_middleware(
    SessionMiddleware,
    secret_key=os.environ["SESSION_SECRET"],
    https_only=os.environ.get("HTTPS_ONLY", "true").lower() == "true",
    same_site="lax",
)

db = firestore.Client()

ALLOWED_LASTFM_USERS = {u.strip().lower() for u in os.environ.get("ALLOWED_LASTFM_USERS", "").split(",") if u.strip()}
GOOGLE_CLIENT_ID = os.environ["GOOGLE_CLIENT_ID"]
GOOGLE_CLIENT_SECRET = os.environ["GOOGLE_CLIENT_SECRET"]
APP_URL = os.environ["APP_URL"].rstrip("/")
LASTFM_KEY = os.environ["LASTFM_API_KEY"]
LASTFM_SECRET = os.environ["LASTFM_SECRET"]
TASK_SECRET = os.environ["TASK_SECRET"]

YOUTUBE_SCOPE = "https://www.googleapis.com/auth/youtube"
GOOGLE_REDIRECT = lambda: f"{APP_URL}/auth/google/callback"


def _google_auth_url(state: str) -> str:
    from urllib.parse import urlencode
    return "https://accounts.google.com/o/oauth2/v2/auth?" + urlencode({
        "client_id": GOOGLE_CLIENT_ID,
        "redirect_uri": GOOGLE_REDIRECT(),
        "response_type": "code",
        "scope": f"openid email profile {YOUTUBE_SCOPE}",
        "access_type": "offline",
        "prompt": "consent",
        "state": state,
    })


# ---------- routes ----------

@app.get("/", response_class=HTMLResponse)
async def index(request: Request):
    email = request.session.get("email")
    if not email:
        return _page_login()

    doc = db.collection("users").document(email).get()
    u = doc.to_dict() or {}
    state_doc = db.collection("state").document(email).get()
    state = state_doc.to_dict() or {}

    return _page_dashboard(
        email=email,
        name=u.get("name", email),
        ytm_ok="ytm_credentials" in u,
        lfm_ok="lastfm_session" in u,
        lfm_name=u.get("lastfm_name"),
        last_track=u.get("last_track"),
        recent=state.get("recent", [])[-10:],
    )


@app.get("/auth/google")
async def auth_google(request: Request):
    state = secrets.token_urlsafe(16)
    request.session["oauth_state"] = state
    return RedirectResponse(_google_auth_url(state))


@app.get("/auth/google/callback")
async def auth_google_callback(
    request: Request, code: str = None, state: str = None, error: str = None
):
    if error or not code:
        return HTMLResponse(f"<p>Google error: {escape(error or 'no code')}. <a href='/'>Back</a></p>")
    if state != request.session.pop("oauth_state", None):
        raise HTTPException(400, "OAuth state mismatch")

    async with httpx.AsyncClient() as client:
        tok = (await client.post("https://oauth2.googleapis.com/token", data={
            "code": code,
            "client_id": GOOGLE_CLIENT_ID,
            "client_secret": GOOGLE_CLIENT_SECRET,
            "redirect_uri": GOOGLE_REDIRECT(),
            "grant_type": "authorization_code",
        })).json()
        info = (await client.get(
            "https://www.googleapis.com/oauth2/v3/userinfo",
            headers={"Authorization": f"Bearer {tok['access_token']}"},
        )).json()

    email = info.get("email", "")
    if not email:
        return HTMLResponse("<p>Could not get email from Google. Try again.</p>")

    request.session["email"] = email
    granted = tok.get("scope", "").split()
    if YOUTUBE_SCOPE not in granted:
        db.collection("users").document(email).set({
            "email": email,
            "name": info.get("name", email),
            "ytm_credentials": firestore.DELETE_FIELD,
        }, merge=True)
        return HTMLResponse(_page_message(
            "YouTube access not granted",
            "Google signed you in, but without permission to read your YouTube Music history. "
            "Sign in again and make sure the <b>YouTube</b> checkbox "
            "(&ldquo;Manage your YouTube account&rdquo;) is ticked.",
            '<a class="btn" href="/auth/google">Sign in again</a>',
        ))
    db.collection("users").document(email).set({
        "email": email,
        "name": info.get("name", email),
        "ytm_credentials": {
            "access_token": tok["access_token"],
            "refresh_token": tok.get("refresh_token"),
            "expires_at": time.time() + tok.get("expires_in", 3600),
            "scope": " ".join(granted),
        },
    }, merge=True)
    return RedirectResponse("/")


@app.get("/auth/lastfm")
async def auth_lastfm(request: Request):
    if not request.session.get("email"):
        return RedirectResponse("/")
    cb = f"{APP_URL}/auth/lastfm/callback"
    return RedirectResponse(f"https://www.last.fm/api/auth/?api_key={LASTFM_KEY}&cb={cb}")


@app.get("/auth/lastfm/callback")
async def auth_lastfm_callback(request: Request, token: str = None):
    email = request.session.get("email")
    if not email or not token:
        return RedirectResponse("/")

    sig = hashlib.md5(
        f"api_key{LASTFM_KEY}methodauth.getSessiontoken{token}{LASTFM_SECRET}".encode()
    ).hexdigest()
    async with httpx.AsyncClient() as client:
        data = (await client.get("https://ws.audioscrobbler.com/2.0/", params={
            "method": "auth.getSession",
            "api_key": LASTFM_KEY,
            "token": token,
            "api_sig": sig,
            "format": "json",
        })).json()

    if "error" in data:
        return HTMLResponse(f"<p>Last.fm error: {escape(str(data.get('message')))}. <a href='/'>Back</a></p>")

    lastfm_name = data["session"]["name"]
    if ALLOWED_LASTFM_USERS and lastfm_name.lower() not in ALLOWED_LASTFM_USERS:
        return HTMLResponse(
            f"<p>Last.fm account <b>{escape(lastfm_name)}</b> is not on the invite list. "
            "Ask the owner to add you.</p>"
        )

    db.collection("users").document(email).set({
        "lastfm_session": data["session"]["key"],
        "lastfm_name": lastfm_name,
    }, merge=True)
    return RedirectResponse("/")


@app.post("/scrobble/me")
async def scrobble_me(request: Request):
    email = request.session.get("email")
    if not email:
        raise HTTPException(401)
    from scrobble import scrobble_user
    doc = db.collection("users").document(email).get()
    state_doc = db.collection("state").document(email).get()
    try:
        msg = await scrobble_user(
            email, doc.to_dict() or {}, state_doc.to_dict() or {},
            db, LASTFM_KEY, LASTFM_SECRET, GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET,
        )
    except Exception as e:
        logging.exception("manual scrobble failed for %s", email)
        return JSONResponse({"message": f"Error: {e}"}, status_code=500)
    return {"message": msg}


@app.post("/tasks/scrobble")
async def task_scrobble(request: Request):
    if not hmac.compare_digest(
        request.headers.get("Authorization", ""), f"Bearer {TASK_SECRET}"
    ):
        raise HTTPException(403)
    from scrobble import scrobble_all
    results = await scrobble_all(db, LASTFM_KEY, LASTFM_SECRET, GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET)
    return {"results": results}


@app.get("/logout")
async def logout(request: Request):
    request.session.clear()
    return RedirectResponse("/")


# ---------- HTML ----------

def _page_login() -> HTMLResponse:
    return HTMLResponse("""<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Scrobbler</title>
<style>
  body{margin:0;font:16px/1.6 system-ui,sans-serif;background:#f5f5f5;color:#111;display:flex;align-items:center;justify-content:center;min-height:100vh}
  .box{background:#fff;border-radius:16px;padding:40px 32px;max-width:380px;width:100%;box-shadow:0 2px 16px #0001;text-align:center}
  h1{margin:0 0 8px;font-size:24px}p{color:#555;margin:0 0 28px}
  a.btn{display:inline-block;padding:12px 28px;background:#d51007;color:#fff;border-radius:8px;text-decoration:none;font-weight:600}
</style></head>
<body><div class="box">
  <h1>🎵 YTM Scrobbler</h1>
  <p>Sign in with Google to connect YouTube Music and Last.fm.</p>
  <a class="btn" href="/auth/google">Sign in with Google</a>
</div></body></html>""")


def _page_message(title: str, body_html: str, action_html: str = "") -> str:
    return f"""<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Scrobbler</title>
<style>
  body{{margin:0;font:16px/1.6 system-ui,sans-serif;background:#f5f5f5;color:#111;display:flex;align-items:center;justify-content:center;min-height:100vh}}
  .box{{background:#fff;border-radius:16px;padding:40px 32px;max-width:420px;width:100%;box-shadow:0 2px 16px #0001;text-align:center}}
  h1{{margin:0 0 8px;font-size:22px}}p{{color:#555;margin:0 0 24px}}
  a.btn{{display:inline-block;padding:12px 28px;background:#d51007;color:#fff;border-radius:8px;text-decoration:none;font-weight:600}}
</style></head>
<body><div class="box"><h1>{title}</h1><p>{body_html}</p>{action_html}</div></body></html>"""


def _page_dashboard(email, name, ytm_ok, lfm_ok, lfm_name, last_track, recent):
    def chip(ok, label): return f'<span style="background:{"#e7f5ec" if ok else "#fdecea"};color:{"#1f8a4c" if ok else "#c62828"};padding:3px 10px;border-radius:99px;font-size:13px;font-weight:600">{label}</span>'
    ytm_chip = chip(ytm_ok, "✓ YouTube Music connected" if ytm_ok else "✗ Not connected")
    lfm_chip = chip(lfm_ok, f"✓ Last.fm: {escape(str(lfm_name))}" if lfm_ok else "✗ Not connected")
    ytm_btn = "" if ytm_ok else '<a class="btn" href="/auth/google">Reconnect YouTube Music</a>'
    lfm_btn = "" if lfm_ok else '<a class="btn secondary" href="/auth/lastfm">Connect Last.fm</a>'
    recent_html = ""
    if recent:
        tracks = "".join(f"<li>{escape(str(t))}</li>" for t in reversed(recent))
        recent_html = f'<div class="card"><h3>Recent scrobbles</h3><ol style="margin:0;padding-left:20px;color:#444">{tracks}</ol></div>'
    return f"""<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Scrobbler</title>
<style>
  body{{margin:0;font:15px/1.6 system-ui,sans-serif;background:#f5f5f5;color:#111}}
  main{{max-width:520px;margin:40px auto;padding:0 16px 60px}}
  h1{{font-size:22px;margin:0 0 4px}}
  .sub{{color:#666;margin:0 0 24px;font-size:14px}}
  .card{{background:#fff;border-radius:12px;padding:18px 20px;margin-bottom:14px;box-shadow:0 1px 4px #0001}}
  h3{{margin:0 0 10px;font-size:16px}}
  .btn{{display:inline-block;margin-top:12px;padding:9px 18px;background:#d51007;color:#fff;border:0;border-radius:8px;text-decoration:none;font:inherit;font-size:14px;font-weight:600;cursor:pointer}}
  .btn.secondary{{background:#333}}
  .btn:disabled{{opacity:.6;cursor:default}}
  .row{{display:flex;align-items:center;gap:10px;flex-wrap:wrap}}
  #run-result{{margin-top:10px;font-size:14px;color:#444;min-height:20px}}
</style></head>
<body><main>
  <h1>🎵 YTM Scrobbler</h1>
  <p class="sub">Signed in as {escape(email)} · <a href="/logout">Sign out</a></p>
  <div class="card"><h3>YouTube Music</h3><div class="row">{ytm_chip}</div>{ytm_btn}</div>
  <div class="card"><h3>Last.fm</h3><div class="row">{lfm_chip}</div>{lfm_btn}</div>
  <div class="card">
    <h3>Manual run</h3>
    <p style="color:#555;font-size:14px;margin:0 0 12px">Check history and scrobble any new plays right now.</p>
    <button class="btn" id="run-btn" onclick="runNow()">Run now</button>
    <div id="run-result"></div>
  </div>
  {recent_html}
  <script>
  async function runNow() {{
    const btn = document.getElementById('run-btn');
    const out = document.getElementById('run-result');
    btn.disabled = true; btn.textContent = 'Running…';
    out.textContent = '';
    try {{
      const r = await fetch('/scrobble/me', {{method:'POST'}});
      const text = await r.text();
      let d = {{}};
      try {{ d = JSON.parse(text); }} catch (_) {{ d = {{message: `Error: HTTP ${{r.status}}`}}; }}
      out.textContent = d.message || d.detail || (r.ok ? 'Done.' : `Error: HTTP ${{r.status}}`);
    }} catch(e) {{ out.textContent = 'Error: ' + e.message; }}
    btn.disabled = false; btn.textContent = 'Run now';
  }}
  </script>
</main></body></html>"""
