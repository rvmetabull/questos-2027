# QuestOS Health Sync (Android Companion)

A lightweight, private Android companion app that reads **Android Health Connect** metrics directly on your phone and syncs them periodically to your private QuestOS `data.json` on GitHub — with **zero third-party servers or cloud accounts**.

## What It Syncs
- **Sleep Sessions (`SleepSessionRecord`)** → `sleepBedtime`, `sleepWakeTime`, `sleepHours`, and auto-checks your First Domino (`bedOnTime`) against your `profile.bedtimeCutoff`
- **Weight (`WeightRecord`)** → daily `weightKg`
- **Exercise (`ExerciseSessionRecord`)** → `workoutMins`, `workoutTypes`, and auto-sets `workout` when `>= 15 min` (never overwrites manual entries)
- **Steps (`StepsRecord`)** → deduplicated daily `steps` via Health Connect's aggregate API
- **Resting Heart Rate (`RestingHeartRateRecord`)** → daily `restingHr`

## Setup on Android
1. Install the signed APK from **GitHub Releases** (`questos-health-sync-v1.0.0.apk`).
2. Open **QuestOS Sync** → tap **Grant Health Connect Permissions** (allow the metrics you want + **Allow background read**).
3. Tap **Set Battery to Unrestricted** so Android WorkManager runs reliably in the background.
4. Enter your GitHub owner, private data repo name, `data.json`, and fine-grained PAT (stored encrypted in **Android Keystore** AES-256-GCM).
5. Pick your sync interval (`1h`, `3h`, `6h`, `12h`) and tap **Sync Health Connect Now**.
