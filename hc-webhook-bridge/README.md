# QuestOS 2027 — Free 15-Minute Fitbit / Google Health API v4 Sync (Apps Script)

Zero phone apps, zero APK sideloading, **\$0 forever**, and **every 15 minutes** automatic sync from Fitbit (via Google Health API v4) straight into your private QuestOS `data.json` on GitHub.

## Flow
`Fitbit watch` → `Fitbit app` → `Google Health Cloud (health.googleapis.com/v4)` → **`Code.gs` (15-min Apps Script trigger)** → `private GitHub data.json` → `QuestOS PWA`

## One-Time Setup (~4 Minutes)
1. **Google Cloud Console** (personal Gmail):
   - Create/select a project at [console.cloud.google.com](https://console.cloud.google.com).
   - **APIs & Services → Library** → search **Google Health API** → **Enable**.
   - **Google Auth Platform (OAuth consent screen)**:
     - Audience: **External** → add your personal Gmail under **Test users**.
     - Data Access → **Add or remove scopes** → add these 3 read-only scopes:
       - `https://www.googleapis.com/auth/googlehealth.sleep.readonly`
       - `https://www.googleapis.com/auth/googlehealth.activity_and_fitness.readonly`
       - `https://www.googleapis.com/auth/googlehealth.health_metrics_and_measurements.readonly`
     - *(To keep your refresh token alive indefinitely without 7-day expiry: fill Branding app name + support email + homepage URL, then click **Publish App** to move to `In production` — no verification/CASA needed for 1 personal user under the 100-user cap!)*
   - **Clients → Create Client → Web application**:
     - **Authorized redirect URI**: paste your Apps Script Web App `/exec` URL (`https://script.google.com/macros/s/.../exec`)
     - Copy the **Client ID** and **Client Secret**.
2. **Update your Apps Script (`script.google.com`)**:
   - Replace `Code.gs` with the latest [Code.gs](./Code.gs) → click **Save**.
   - **Deploy → Manage deployments → Edit (pencil) → Version: New version → Deploy**.
   - **Project Settings → Script Properties** → add these 3 new properties (keep your existing `WEBHOOK_SECRET`, `GH_OWNER`, `GH_REPO`, `GH_TOKEN`, `TIMEZONE`):
     - `GHEALTH_CLIENT_ID` = your OAuth Client ID
     - `GHEALTH_CLIENT_SECRET` = your OAuth Client Secret
     - `WEBAPP_URL` = your exact `https://script.google.com/macros/s/.../exec` URL
3. **Authorize Once (1 Click)**:
   - Open `YOUR_WEBAPP_URL?secret=YOUR_SECRET&action=auth` → tap **Authorize Google Health API** → approve with your personal Gmail (click *Advanced → Go to QuestOS* if shown the unverified personal app screen).
   - It automatically saves your refresh token and runs your first 7-day backfill sync immediately!
4. **Turn On 15-Minute Auto-Sync**:
   - In Apps Script left sidebar → **Triggers (clock icon) → + Add Trigger**:
     - Function: `syncGoogleHealthNow`
     - Event source: `Time-driven`
     - Type: `Minutes timer` → `Every 15 minutes` → **Save**.
