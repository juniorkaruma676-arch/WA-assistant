# MJK Assistant

Private WhatsApp assistant and owner dashboard, running on Node.js 24 and deployed on Railway.

- Production URL: https://mjk-ai.up.railway.app
- Dashboard: `/dashboard`
- Health check: `/health` or `/healthz`
- Source: `juniorkaruma676-arch/WA-assistant`, branch `main`

## Railway deployment

The production service uses the RAILPACK builder and starts with `node server.js`. Install only production packages in the Railway container:

```sh
npm install --omit=dev --no-audit --no-fund
```

Attach the persistent Railway volume at `/data` and set `DATA_DIR=/data`. The current production volume is named `mjk-assistant-data`. Do not remove or recreate it during ordinary deployments: it contains the linked WhatsApp credentials, encrypted Gemini key and application state.

## Secrets and configuration

Recommended Railway variables:

- `DATA_DIR=/data`
- `CONFIG_ENCRYPTION_KEY`: a long, random, stable secret. Do not rotate it without first re-encrypting the stored Gemini key.
- `DASHBOARD_PASSWORD`: the private dashboard password. If omitted, the first-run password is generated once and printed to service logs.
- `OWNER_NUMBER`: optional international-format WhatsApp number for owner-only commands and notices.
- `GEMINI_MODEL`: optional; default `gemini-3.8-flash`.
- `GEMINI_FALLBACK_MODEL`: optional; default `gemini-3.5-flash-lite`.
- `APP_TIMEZONE`: optional; default `Africa/Harare`.

The Gemini key can be configured in Dashboard → Settings → Gemini AI Connection. It is encrypted with AES-256-GCM and saved to `/data/gemini-api-key.enc`. Keep `CONFIG_ENCRYPTION_KEY` unchanged across restarts and redeploys. A host-level `GEMINI_API_KEY` is also supported, but the dashboard never returns the key to the browser or writes it to source control.

## WhatsApp session storage

WhatsApp credentials live below `/data/whatsapp-auth`. They are highly sensitive cryptographic material. Never commit them, share them, or expose them in logs.

The current adapter uses Baileys' multi-file auth helper on the persistent Railway volume. This preserves files across normal Railway redeploys, but Baileys recommends a custom database-backed auth store for production workloads. That improvement remains a known hardening item; the existing inactive Supabase project is not used by this application.

Baileys is an unofficial WhatsApp Web protocol library and is not affiliated with or endorsed by WhatsApp/Meta. It can break when WhatsApp changes its protocol and cannot guarantee uninterrupted operation. For a commercial product, assess Meta's official WhatsApp Business Platform.

## Development and tests

```sh
npm install
npm run check
npm test
npm run test:browser
```

Puppeteer is a development-only dependency used by the browser regression test. It is not installed in the Railway production image. CI installs Chromium to run that browser test. Provider calls to WhatsApp and Gemini are not proved by mocked CI tests; live QR pairing and a real Gemini request must be checked on the running service.

Direct package versions are pinned in `package.json`. A committed `package-lock.json` is still outstanding, so transitive dependency versions are not yet fully locked.
