# Superfocus — Free 15-Minute Fitbit / Google Health API v4 Sync (Apps Script)

Zero phone apps, zero APK sideloading, **\$0 forever**, and **every 15 minutes** automatic sync from Fitbit (via Google Health API v4) straight into your private `data.json` on GitHub.

## Flow
`Fitbit watch` → `Fitbit app` → `Google Health Cloud (health.googleapis.com/v4)` → **[`Code.gs`](./Code.gs) (15-min Apps Script trigger)** → `private GitHub data.json` → `Superfocus PWA`

## Upgrading an Existing Live Deployment (30 Seconds)
If your OAuth credentials, Script Properties, and 15-minute `syncGoogleHealthNow` trigger are already active:
1. Open your **QuestOS Health Bridge** project at [script.google.com](https://script.google.com).
2. Replace `Code.gs` with the latest [`Code.gs`](./Code.gs) and click **Save** (your time-driven `Head` trigger picks up the hardened timestamp decoupling, 7-day lookback, exercise overlap deduplication, and step-only commit throttle immediately).
3. *(Optional, for `/exec` Web App endpoints)* Click **Deploy → Manage deployments → Edit (pencil) → Version: New version → Deploy**.

## First-Time Setup (~4 Minutes)
1. **Google Cloud Console** (personal Gmail):
   - Create/select a project at [console.cloud.google.com](https://console.cloud.google.com) and **Enable** the **Google Health API**.
   - **Google Auth Platform**:
     - Branding: App name `QuestOS`, support/developer email, homepage URL.
     - Audience: **External**, add your personal Gmail under **Test users**, and click **Publish App** (`In production` prevents 7-day refresh-token expiry; no verification needed for 1 personal user under the 100-user cap).
     - Data Access → add these 3 read-only scopes:
       - `https://www.googleapis.com/auth/googlehealth.sleep.readonly`
       - `https://www.googleapis.com/auth/googlehealth.activity_and_fitness.readonly`
       - `https://www.googleapis.com/auth/googlehealth.health_metrics_and_measurements.readonly`
     - Clients → **Create Client → Web application** → add your Apps Script `/exec` URL under **Authorized redirect URIs** → copy **Client ID** and **Client Secret**.
2. **Apps Script (`script.google.com`)**:
   - Paste [`Code.gs`](./Code.gs), deploy as **Web app** (*Execute as: Me*, *Who has access: Anyone* — protected by `WEBHOOK_SECRET` + single-use OAuth `state` nonces).
   - In **Project Settings → Script Properties**, set:
     - `WEBHOOK_SECRET`, `GH_OWNER`, `GH_REPO`, `GH_TOKEN` (Fine-Grained PAT scoped strictly to `questos-2027-data` with `Contents: Read & Write`), `TIMEZONE` (`Asia/Kolkata`), `GHEALTH_CLIENT_ID`, `GHEALTH_CLIENT_SECRET`, and `WEBAPP_URL`.
3. **Authorize Once**:
   - Open `YOUR_WEBAPP_URL?secret=YOUR_SECRET&action=auth` → click **Authorize Google Health API** (opens top-level via `target="_top"` with `prompt=consent`).
4. **Enable 15-Minute Trigger**:
   - **Triggers → + Add Trigger**: `syncGoogleHealthNow` · `Time-driven` · `Minutes timer` · `Every 15 minutes`.
