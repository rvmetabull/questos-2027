# QuestOS 2027

An offline-first, mobile-first Progressive Web App (PWA) for running a 90-day Quarterly Quest system, 100-Hour Weekly Blueprint, daily First Domino tracking, Sunday Keystone Reviews, and a Tough-Love AI Coach—with **zero backend server** and **zero personal data in this repository**.

## Architecture
- **Frontend (this public repo → GitHub Pages):** Pure static ES modules (`index.html`, `styles.css`, `app.js`, `store.js`, `sync.js`, `ai.js`, `icons.js`, `sw.js`). Zero build step, zero webfonts, `<100ms` cache-first launch.
- **Database (your separate private repo, e.g. `questos-2027-data`):** Plain `data.json` synced via the GitHub Contents API with optimistic IndexedDB storage (`storage.persist()`) and automatic `409 Conflict` merging.
- **AI Coach (BYOK, device-only):** Standard OpenAI-compatible Chat Completions supporting **OpenRouter** (default), **Google Gemini Direct**, **Groq**, or any custom endpoint—plus a 1-tap **Copy Context + Prompt** zero-key/offline fallback.

## 60-Second Phone Setup
1. Open the GitHub Pages URL on your phone and **Add to Home Screen**.
2. Tap the **Local / Sync** button in the top-right → **GitHub** tab:
   - Create a GitHub **Fine-Grained Personal Access Token** scoped **only** to your private data repo (`Contents: Read and write`).
   - Enter your GitHub username, private repo name (`questos-2027-data`), and token → tap **Connect & Pull**.
3. Optional — switch to the **AI Coach** tab in Settings:
   - Pick **OpenRouter** (or Gemini / Groq), paste your API key (stays strictly in your phone's `localStorage`), and tap **Save AI Settings**.
4. Pick your favorite color palette (`Teal`, `Cobalt`, `Terracotta`, `Sage`, or `Ink`) and `Daylight / 10 PM Night / Auto` in the **Theme** tab.
