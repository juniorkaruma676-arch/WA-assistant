# MJK Assistant

Node.js 24 WhatsApp assistant and private dashboard. Commands: `npm start`, `npm run check`, `npm test`. Health: `/healthz` (legacy `/health` retained). Dashboard URLs: `/login`, `/dashboard`, `/chats`, `/teach`, `/controls`, `/settings`, `/logs`, `/statistics`.

Required secrets: `DASHBOARD_PASSWORD`, `GEMINI_API_KEY`, `OWNER_NUMBER`. Optional: `GEMINI_MODEL`, `GEMINI_FALLBACK_MODEL`, `APP_TIMEZONE`, `DEFAULT_COUNTRY_CODE`, `DATA_DIR`, `CONFIG_ENCRYPTION_KEY`, `SESSION_SECRET`, `PORT`, `PUPPETEER_EXECUTABLE_PATH`.

Settings-saved Gemini keys use AES-256-GCM in `DATA_DIR/gemini-api-key.enc`. Keep `CONFIG_ENCRYPTION_KEY` stable if configured; otherwise the app derives an encryption key from `SESSION_SECRET` or `DASHBOARD_PASSWORD`.

Render Free has an ephemeral filesystem and sleeps after 15 minutes without inbound traffic; persistent disks are not available on Free. LocalAuth credentials and local app state are therefore not durable across restart, sleep or redeploy. Never commit `.env`, `.mjk-data`, WhatsApp auth/cache or browser profiles.

This app uses unofficial WhatsApp Web automation and cannot guarantee uninterrupted sessions or prevent account restrictions. Use Meta's official WhatsApp Business Platform for commercial messaging.
