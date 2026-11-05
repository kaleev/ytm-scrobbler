# Setup (~30 min, one time)

## 1. Google Cloud project

Create the project in the web console (or `gcloud projects create ytm-scrobbler-<suffix> --name="YTM Scrobbler"`), then:

```bash
gcloud auth login
gcloud projects list                      # the ID may have a suffix, e.g. ytm-scrobbler-123456
gcloud config set project <PROJECT_ID>
```

Link a billing account (required for Cloud Run / Cloud Build / Scheduler, even within the free tier) — via the console Billing page or:
```bash
gcloud billing accounts list
gcloud billing projects link <PROJECT_ID> --billing-account=<BILLING_ACCOUNT_ID>
```

Enable the APIs:
```bash
gcloud services enable run.googleapis.com firestore.googleapis.com cloudscheduler.googleapis.com \
  cloudbuild.googleapis.com artifactregistry.googleapis.com youtube.googleapis.com
```

Create a Firestore database (native mode):
```bash
gcloud firestore databases create --location=europe-west1
```

## 2. OAuth consent screen (Google Auth Platform)

Go to: https://console.cloud.google.com/auth/overview → **Get started** (first time only)

- **Branding** (https://console.cloud.google.com/auth/branding): app name *YTM Scrobbler*, support email.
  Logo is optional — `assets/logo-120.png` (120×120 PNG). Note: adding a logo makes the app need
  brand verification before the logo is shown; while in Testing mode you can skip it.
- **Audience** (https://console.cloud.google.com/auth/audience):
  - User type: **External**
  - Publishing status: leave as **Testing** (up to 100 test users, no Google review needed)
  - **Test users → + Add users**: add both Google accounts (yours + Cathy's). Only these accounts can sign in.
- **Data Access** (https://console.cloud.google.com/auth/scopes) → Add or remove scopes:
  tick `openid`, `.../auth/userinfo.email`, `.../auth/userinfo.profile` and
  `https://www.googleapis.com/auth/youtube` (YouTube Data API v3 — only listed once
  `youtube.googleapis.com` is enabled; otherwise paste it under "Manually add scopes")

## 3. OAuth client credentials

Go to: https://console.cloud.google.com/auth/clients → **Create client**

- Application type: **Web application**
- Authorized redirect URIs: `https://<your-app-url>/auth/google/callback`  
  (you'll get the URL after the first deploy; add it and redeploy)

Download the JSON — you need `client_id` and `client_secret`.

## 4. Deploy to Cloud Run

```bash
# From the repo root — build & deploy (replace values)
SESSION_SECRET=$(python3 -c 'import secrets; print(secrets.token_hex(32))')
TASK_SECRET=$(python3 -c 'import secrets; print(secrets.token_hex(32))')
echo "TASK_SECRET=$TASK_SECRET"   # save it — needed for the scheduler job in step 5

# "^@^" switches the env-var delimiter to "@" so ALLOWED_LASTFM_USERS can contain commas
gcloud run deploy ytm-scrobbler \
  --source . \
  --region europe-west1 \
  --allow-unauthenticated \
  --set-env-vars "^@^SESSION_SECRET=$SESSION_SECRET@TASK_SECRET=$TASK_SECRET@GOOGLE_CLIENT_ID=<your-client-id>@GOOGLE_CLIENT_SECRET=<your-client-secret>@APP_URL=https://<your-cloud-run-url>@ALLOWED_LASTFM_USERS=TODO_lastfm_user_1,TODO_lastfm_user_2@LASTFM_API_KEY=<your-lastfm-key>@LASTFM_SECRET=<your-lastfm-secret>"
```

After the first deploy you get the URL — add it to the OAuth redirect URIs, then update just `APP_URL` (keeps the other vars and secrets):

```bash
gcloud run services update ytm-scrobbler --region europe-west1 --update-env-vars APP_URL=<your-cloud-run-url>
```

## 5. Schedule hourly scrobbling

```bash
# Get your app URL first
APP_URL=$(gcloud run services describe ytm-scrobbler --region europe-west1 --format 'value(status.url)')

# Get the TASK_SECRET you set above, then:
gcloud scheduler jobs create http scrobble-hourly \
  --location europe-west1 \
  --schedule "17 4 * * *" \
  --uri "$APP_URL/tasks/scrobble" \
  --message-body '{}' \
  --headers "Authorization=Bearer <your-task-secret>,Content-Type=application/json" \
  --http-method POST
```

## 6. Use it

Open the app URL, sign in with Google, connect Last.fm. Send the URL to Cathy — she does the same. Scrobbling starts on the next hourly run, or you can trigger it manually:

```bash
curl -X POST "$APP_URL/tasks/scrobble" -H "Authorization: Bearer <task-secret>"
```

## Costs

Stays within Google Cloud free tier for 2 users:
- Cloud Run: free up to 2M requests/month
- Firestore: free up to 1GB / 50K reads / 20K writes per day
- Cloud Scheduler: free up to 3 jobs
