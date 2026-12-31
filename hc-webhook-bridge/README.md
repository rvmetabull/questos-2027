# QuestOS 2027 — HC Webhook Bridge (Google Apps Script)

Corp-phone-friendly, set-and-forget bridge from **Android Health Connect** (Fitbit, Samsung Health, Garmin, smart scales, etc.) to your private QuestOS `data.json` on GitHub — zero APK sideloading and zero weekly token expiry.

## Flow
`Fitbit app` → `Android Health Connect` → **`HC Webhook`** *(official Google Play app)* → **`Code.gs`** *(free Google Apps Script on your personal Gmail)* → `private GitHub data.json` → `QuestOS PWA`

## 3-Minute Setup
1. Open [script.google.com](https://script.google.com) on your personal Google account → **New project** → paste [Code.gs](./Code.gs).
2. Go to **Project Settings (gear icon) → Script Properties → Add script property**:
   - `WEBHOOK_SECRET` = any random password string (e.g., `qs_9f2a8c4e...`)
   - `GH_OWNER` = your GitHub username
   - `GH_REPO` = your private data repo name
   - `GH_TOKEN` = your fine-grained GitHub PAT (`Contents: Read and write` on that data repo only)
   - `TIMEZONE` = `Asia/Kolkata` *(or your IANA timezone)*
3. Click **Deploy → New deployment → Web app**:
   - Execute as: **Me**
   - Who has access: **Anyone** *(protected by your `?secret=` query parameter)*
   - Copy the Web App URL (`https://script.google.com/macros/s/.../exec`).
4. Install **HC Webhook** from the Google Play Store on your Android phone:
   - Make sure **Fitbit → Health Connect** sync is enabled in Android Health Connect settings.
   - In HC Webhook → **What to sync**: turn on **Sleep**, **Weight**, **Steps**, **Resting Heart Rate**, and **Exercise Sessions** + approve **Background access**.
   - In **Webhooks → Add webhook**, paste:
     `https://script.google.com/macros/s/YOUR_DEPLOY_ID/exec?secret=YOUR_WEBHOOK_SECRET`
   - In **When to sync**, pick **Interval** (e.g., every 60 or 180 minutes) or a fixed morning schedule, then tap **Sync now**!
