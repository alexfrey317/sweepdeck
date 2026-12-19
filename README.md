# SweepDeck

Swipe-speed desktop + iPhone sweepstakes queue with deterministic human-in-the-loop autofill (zero runtime LLM calls, human always clicks Submit, entrant PII stored strictly on-device).

## Architecture

- **Cloud API + Sync:** Cloudflare Workers + D1 (`worker/index.mjs`, `migrations/0001_init.sql`) protected by `SWEEPDECK_API_TOKEN`. Zero PII in cloud D1.
- **Polite Scheduled Scraping:** GitHub Actions (`.github/workflows/scrape.yml`) runs `src/sync-cli.mjs --push` every 6 hours with cached delta state (`ETag`, `seen_listings`, `host_state` backoff).
- **Desktop Client:** PWA + Manifest V3 Chrome extension (`extension/`), reading profile PII only from Chrome on-device storage.
- **iPhone Client (LiveContainer):** Thin Swift `WKWebView` app (`ios/SweepDeck/`) compiled automatically to an unsigned `SweepDeck.ipa` via `.github/workflows/build-ipa.yml`. Stores profile + token in iOS Keychain and injects `autofill.js` into all sponsor frames.

## 1. Run Locally

```bash
cd /home/afrey/deck/sweepstakes-app
npm start
```

Open `http://127.0.0.1:3195`. Load `extension/` via `chrome://extensions` -> **Developer mode** -> **Load unpacked**.

## 2. Deploy Free Cloud Backend (Cloudflare Workers + D1)

```bash
npx wrangler login
npx wrangler d1 create sweepdeck
# Paste the printed database_id into wrangler.toml
npx wrangler d1 migrations apply sweepdeck --remote
npx wrangler secret put SWEEPDECK_API_TOKEN
npx wrangler secret put SWEEPDECK_INGEST_TOKEN
npx wrangler deploy
```

To use the desktop Chrome extension against your deployed Worker, add your exact Worker origin (for example `"https://sweepdeck.<subdomain>.workers.dev/*"`) to `content_scripts[0].matches` in `extension/manifest.json` and reload the unpacked extension.

## 3. Enable Automated Scraping & Download `SweepDeck.ipa`

Push this folder to a private GitHub repository (`github.com/alexfrey317/sweepdeck`) and add two repository secrets under **Settings -> Secrets and variables -> Actions**:

- `SWEEPDECK_REMOTE_URL` = your Worker URL (`https://sweepdeck.<subdomain>.workers.dev`)
- `SWEEPDECK_INGEST_TOKEN` = the ingest secret you set in step 2

Then open the **Actions** tab:

1. Run **Build SweepDeck iOS IPA (LiveContainer)** -> download the **`SweepDeck-ipa`** artifact -> import `SweepDeck.ipa` into **LiveContainer** on your iPhone.
2. Run **Polite Delta Scrape** once (check `push_all`) to seed your D1 queue, after which it runs automatically every 6 hours.

## Tests

```bash
npm test
```

