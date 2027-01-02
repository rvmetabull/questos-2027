# Superfocus (QuestOS 2027)

An offline-first, zero-backend Personal Life, Health & Creative OS Progressive Web App (PWA) featuring a 90-day **Quarter Compass** (`W1–W13`), unified **Daily Habits**, automatic 15-minute **Fitbit / Google Health API v4** sync, seamless **multi-device Coach chat continuity**, and a strict **Tough-Love AI Coach** (`gemini-helium` default + optional Groq fallback)—with **zero personal data in this public repository**.

## Architecture
- **Frontend (this public repo → GitHub Pages):** Pure static ES modules (`index.html`, `init.js`, `styles.css`, `app.js`, `store.js`, `sync.js`, `ai.js`, `icons.js`, `sw.js`) under strict `Content-Security-Policy` (`script-src 'self'`). Zero build step, zero external dependencies, `<100ms` atomic cache-first launch.
- **Private Data Store (`questos-2027-data/data.json`):** Synced via the GitHub Contents API with IndexedDB primary persistence (`storage.persist()`), per-entity conflict-free merging (`dailyLogs` field partitioning, per-ID goals/steps/habits, synced `coachThread`), pre-PUT data-loss guard, and automatic `visibilitychange` foreground pull.
- **15-Minute Fitbit Bridge ([`hc-webhook-bridge/Code.gs`](hc-webhook-bridge/Code.gs)):** Free Google Apps Script polling Google Health API v4 (`steps`, `sleepHours` + `sleepBedtime`, `weightKg`, `restingHr`, deduplicated `exercise`) every 15 minutes into `data.json` without clobbering offline PWA edits.
- **AI Coach (BYOK, device-only keys):** Defaults to **Google Gemini** (`gemini-helium` free tier) with live model discovery (`x-goog-api-key`), non-destructive memory compaction (`<= 8` durable bullets), and optional 1-field **Groq** automatic `429`/timeout fallback (`llama-3.3-70b-versatile`).

## Multi-Device Setup (Mac 1 ↔ Mac 2 ↔ Phone)
1. **On your primary device:** Open **⚙ Settings → Sync** (enter your GitHub owner, private `questos-2027-data` repo, and repo-scoped Fine-Grained PAT) and **AI Coach** (paste your Google AI Studio Gemini key).
2. **Pair Mac #2 or Phone in 1 paste:**
   - On Device 1, open **⚙ → Sync → Copy Setup Code** (copies an `SF1:...` bundle via clipboard—never placed in URLs or browser history).
   - On Device 2, open `https://rvmetabull.github.io/questos-2027/` (on iPhone/Android: **Add to Home Screen**), tap **⚙ → Sync → Paste Setup Code**.
   - Goals, habits, Fitbit sleep/weight/steps, theme, and your active **Coach conversation** sync automatically whenever you switch devices.

## Verification Suite
Zero-dependency unit & integration tests using Node's built-in `node:test`:
```sh
node --test tests/*.test.mjs
```
