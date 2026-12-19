# SweepDeck

Swipe-speed iPhone sweepstakes queue with deterministic human-in-the-loop autofill (zero runtime LLM calls, human always clicks Submit, entrant PII stored strictly on-device in iOS Keychain).

## Architecture

- **Cloud API + UI:** Cloudflare Pages + D1 (`functions/api/[[path]].js`, `worker/index.mjs`, `public/`, `migrations/0001_init.sql`) protected by `SWEEPDECK_API_TOKEN`. Zero PII in cloud D1.
- **Polite Scheduled Scraping:** GitHub Actions (`.github/workflows/scrape.yml`) runs `src/sync-cli.mjs --push` every 6 hours with cached delta state (`ETag`, `seen_listings`, `host_state` backoff).
- **iPhone Client (LiveContainer):** Swift `WKWebView` app (`ios/SweepDeck/`) compiled automatically to an unsigned `SweepDeck.ipa` via `.github/workflows/build-ipa.yml`. Stores profile + token in iOS Keychain and injects `public/autofill.js` into all sponsor frames.

## 1. Deploy Cloud Backend (Cloudflare Pages + D1)

```bash
npx wrangler login
npx wrangler d1 create sweepdeck
# Paste the printed database_id into wrangler.toml
npx wrangler d1 migrations apply sweepdeck --remote
npx wrangler pages project create sweepdeck --production-branch main
npx wrangler pages secret put SWEEPDECK_API_TOKEN --project-name sweepdeck
npx wrangler pages secret put SWEEPDECK_INGEST_TOKEN --project-name sweepdeck
npx wrangler pages deploy --branch main
```

## 2. Automated Scraping & `SweepDeck.ipa`

Configure two repository secrets under **Settings -> Secrets and variables -> Actions**:

- `SWEEPDECK_REMOTE_URL` = `https://sweepdeck.pages.dev`
- `SWEEPDECK_INGEST_TOKEN` = the ingest secret from step 1

Download `SweepDeck.ipa` from **Releases** (or the **Build SweepDeck iOS IPA** workflow artifact), import it into **LiveContainer**, and enter your Server URL + `SWEEPDECK_API_TOKEN` in **Settings**.

## Tests

```bash
npm test
```

