# Setup (~30 min, one time)

Run all shell snippets in the **same terminal session**, from the repo root. Later steps reuse
the variables defined earlier (`PROJECT_ID`, `APP_URL`, `TASK_SECRET`, …).

## 1. Google Cloud project

Create the project in the web console (or `gcloud projects create ytm-scrobbler-<suffix> --name="YTM Scrobbler"`), then:

```bash
gcloud auth login
gcloud projects list                      # the ID may have a suffix, e.g. ytm-scrobbler-123456

PROJECT_ID=<your-project-id>
REGION=europe-west1
gcloud config set project $PROJECT_ID
```

Link a billing account (required for Cloud Run / Cloud Build / Scheduler, even within the free tier) — via the console Billing page or:
```bash
gcloud billing accounts list
gcloud billing projects link $PROJECT_ID --billing-account=<BILLING_ACCOUNT_ID>
```

Enable the APIs:
```bash
gcloud services enable run.googleapis.com firestore.googleapis.com cloudscheduler.googleapis.com \
  cloudbuild.googleapis.com artifactregistry.googleapis.com youtube.googleapis.com
```

Create a Firestore database (native mode):
```bash
gcloud firestore databases create --location=$REGION
```

Work out the app URL **in advance** — Cloud Run URLs are deterministic
(`https://<service>-<project-number>.<region>.run.app`), so no second deploy is needed.

> ⚠️ The URL uses the **project number** (all digits, e.g. `123456789012`), **not** the
> project ID or its suffix (e.g. `ytm-scrobbler-123456`). Getting this wrong gives
> "Page not found" after Google sign-in. Let gcloud compute it:
```bash
PROJECT_NUMBER=$(gcloud projects describe $PROJECT_ID --format='value(projectNumber)')
APP_URL=https://ytm-scrobbler-$PROJECT_NUMBER.$REGION.run.app
echo $APP_URL
```

## 2. OAuth consent screen (Google Auth Platform)

Go to: https://console.cloud.google.com/auth/overview → **Get started** (first time only)

- **Branding** (https://console.cloud.google.com/auth/branding): app name *YTM Scrobbler*, support email.
  Logo is optional — `assets/logo-120.png` (120×120 PNG). Note: adding a logo makes the app need
  brand verification before the logo is shown; while in Testing mode you can skip it.
- **Audience** (https://console.cloud.google.com/auth/audience):
  - User type: **External**
  - Publishing status: **Testing** (up to 100 test users, no Google review needed)
  - **Test users → + Add users**: add both Google accounts (yours + Cathy's). Only these accounts can sign in.
  - Caveat: in Testing mode Google refresh tokens expire after **7 days**, so scheduled scrobbling
    stops until you sign in again. To avoid that, click **Publish app** (In production). Without
    verification, users just see a one-time "Google hasn't verified this app" warning at sign-in.
- **Data Access** (https://console.cloud.google.com/auth/scopes) → Add or remove scopes:
  tick `openid`, `.../auth/userinfo.email`, `.../auth/userinfo.profile` and
  `https://www.googleapis.com/auth/youtube` (YouTube Data API v3 — only listed once
  `youtube.googleapis.com` is enabled; otherwise paste it under "Manually add scopes")

## 3. OAuth client → `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`

Go to: https://console.cloud.google.com/auth/clients → **Create client**

- Application type: **Web application**
- Name: anything, e.g. *ytm-scrobbler web*
- Authorized redirect URIs: `$APP_URL/auth/google/callback`
  (i.e. `https://ytm-scrobbler-<project-number>.europe-west1.run.app/auth/google/callback`)
- **Create** → the dialog shows the **Client ID** (`….apps.googleusercontent.com`) and **Client secret**.
  Copy both (or download the JSON) — the secret may not be shown in full again.

```bash
GOOGLE_CLIENT_ID=<client-id>
GOOGLE_CLIENT_SECRET=<client-secret>
```

## 4. Last.fm API account → `LASTFM_API_KEY` / `LASTFM_SECRET`

Go to: https://www.last.fm/api/account/create (signed in to Last.fm)

- Application name: *YTM Scrobbler*; description: anything
- Callback URL: `$APP_URL/auth/lastfm/callback` (optional — the app sends it with each request)

You get an **API key** and a **Shared secret**. These are app-wide; each user's own Last.fm
session is created when they click **Connect Last.fm** in the app and is stored in Firestore.

```bash
LASTFM_API_KEY=<api-key>
LASTFM_SECRET=<shared-secret>
```

## 5. Deploy to Cloud Run

`SESSION_SECRET` signs the login cookie (rotating it just logs everyone out).
`TASK_SECRET` is the bearer token Cloud Scheduler uses to call `/tasks/scrobble`.
Both are just random strings:

```bash
SESSION_SECRET=$(python3 -c 'import secrets; print(secrets.token_hex(32))')
TASK_SECRET=$(python3 -c 'import secrets; print(secrets.token_hex(32))')
echo "TASK_SECRET=$TASK_SECRET"   # keep it somewhere safe — needed for step 6 and manual runs

# "^@^" switches the env-var delimiter to "@" so ALLOWED_LASTFM_USERS can contain commas
gcloud run deploy ytm-scrobbler \
  --source . \
  --region $REGION \
  --allow-unauthenticated \
  --set-env-vars "^@^SESSION_SECRET=$SESSION_SECRET@TASK_SECRET=$TASK_SECRET@GOOGLE_CLIENT_ID=$GOOGLE_CLIENT_ID@GOOGLE_CLIENT_SECRET=$GOOGLE_CLIENT_SECRET@APP_URL=$APP_URL@ALLOWED_LASTFM_USERS=TODO_lastfm_user_1,TODO_lastfm_user_2@LASTFM_API_KEY=$LASTFM_API_KEY@LASTFM_SECRET=$LASTFM_SECRET"
```

Check that `$APP_URL` really reaches the app (should print `200`):
```bash
curl -s -o /dev/null -w '%{http_code}\n' $APP_URL/
```
(`gcloud run services describe … --format 'value(status.url)'` may show an older-style
`…-ew.a.run.app` URL instead — both work, but `APP_URL` and the OAuth redirect URI must match.)

If `APP_URL` was wrong, fix it without redeploying (and fix the redirect URI in step 3 to match):
```bash
gcloud run services update ytm-scrobbler --region $REGION --update-env-vars APP_URL=<correct-url>
```

For later code-only redeploys, run `gcloud run deploy ytm-scrobbler --source . --region $REGION`
without `--set-env-vars` — existing env vars are kept.

## 6. Schedule scrobbling

```bash
# "17 4 * * *" = daily at 04:17; use "17 * * * *" for hourly
gcloud scheduler jobs create http scrobble \
  --location $REGION \
  --schedule "17 4 * * *" \
  --uri "$APP_URL/tasks/scrobble" \
  --message-body '{}' \
  --headers "Authorization=Bearer $TASK_SECRET,Content-Type=application/json" \
  --http-method POST
```

## 7. Use it

Open `$APP_URL`, sign in with Google, connect Last.fm. Send the URL to Cathy — she does the same.

On Google's consent screen, make sure the **YouTube** checkbox ("Manage your YouTube account")
is ticked — Google lets users untick individual permissions, and without it the app can't read
history (it will tell you and ask you to sign in again).
Scrobbling starts on the next scheduled run, or trigger it manually:

```bash
curl -X POST "$APP_URL/tasks/scrobble" -H "Authorization: Bearer $TASK_SECRET"
```

## Costs

Stays within Google Cloud free tier for 2 users:
- Cloud Run: free up to 2M requests/month
- Firestore: free up to 1GB / 50K reads / 20K writes per day
- Cloud Scheduler: free up to 3 jobs

## Troubleshooting

Recent errors:
```bash
gcloud logging read 'resource.type="cloud_run_revision" AND resource.labels.service_name="ytm-scrobbler" AND severity>=ERROR' \
  --freshness=1h --limit 5 --format='value(timestamp,textPayload)'
```

| Symptom | Cause / fix |
|---|---|
| "Page not found" after Google sign-in | `APP_URL` / redirect URI use the project ID instead of the project number (step 1) |
| `redirect_uri_mismatch` from Google | Redirect URI in the OAuth client (step 3) differs from `$APP_URL/auth/google/callback` |
| "YouTube access not granted" / HTTP 403 from YouTube Music | YouTube checkbox was unticked at consent — sign out and sign in again |
| Scheduled runs stop after ~7 days | App is in Testing mode (step 2) — refresh tokens expire; publish the app or sign in again |

## Running tests

```bash
python3 -m venv .venv && .venv/bin/pip install -r requirements-dev.txt
.venv/bin/python -m pytest -q
```

Tests run fully offline (Firestore, YouTube Music and Last.fm are mocked).
