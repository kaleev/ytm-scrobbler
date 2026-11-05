# Setup (~30 min, one time)

## 1. Google Cloud project

```bash
gcloud projects create ytm-scrobbler-<your-suffix> --name="YTM Scrobbler"
gcloud config set project ytm-scrobbler-<your-suffix>
gcloud services enable run.googleapis.com firestore.googleapis.com cloudscheduler.googleapis.com
```

Create a Firestore database (native mode):
```bash
gcloud firestore databases create --location=europe-west1
```

## 2. OAuth consent screen

Go to: https://console.cloud.google.com/apis/credentials/consent

- User type: **External**
- App name: YTM Scrobbler
- Scopes: add `https://www.googleapis.com/auth/youtube`
- Test users: add both email addresses (yours + Cathy's)
- Publishing status: leave as **Testing** (supports up to 100 test users, no Google review needed)

## 3. OAuth client credentials

Go to: https://console.cloud.google.com/apis/credentials → Create Credentials → OAuth client ID

- Application type: **Web application**
- Authorized redirect URIs: `https://<your-app-url>/auth/google/callback`  
  (you'll get the URL after the first deploy; add it and redeploy)

Download the JSON — you need `client_id` and `client_secret`.

## 4. Deploy to Cloud Run

```bash
cd webapp

# Build & deploy (replace values)
gcloud run deploy ytm-scrobbler \
  --source . \
  --region europe-west1 \
  --allow-unauthenticated \
  --set-env-vars "
SESSION_SECRET=$(python3 -c 'import secrets; print(secrets.token_hex(32))'),
GOOGLE_CLIENT_ID=<your-client-id>,
GOOGLE_CLIENT_SECRET=<your-client-secret>,
APP_URL=https://<your-cloud-run-url>,
ALLOWED_LASTFM_USERS=TODO_lastfm_user_1,TODO_lastfm_user_2,
LASTFM_API_KEY=<your-lastfm-key>,
LASTFM_SECRET=<your-lastfm-secret>,
TASK_SECRET=$(python3 -c 'import secrets; print(secrets.token_hex(32))')
"
```

After the first deploy you get the URL — add it to the OAuth redirect URIs and redeploy with `APP_URL` set correctly.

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
