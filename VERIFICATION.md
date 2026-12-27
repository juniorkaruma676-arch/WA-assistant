# Verification scope

## Automated checks

GitHub Actions runs on Node.js 24 and performs syntax checks plus the Node test suite. The browser smoke test launches a test dashboard and stubs external WhatsApp and Gemini requests; it verifies dashboard routes, session login, queue acknowledgement, settings persistence and basic UI behaviour.

These automated tests do not establish a live WhatsApp phone pairing, the validity/quota of a production Gemini key, WhatsApp message delivery, or third-party uptime.

## Production platform checks

The production target is the Railway service connected to `juniorkaruma676-arch/WA-assistant` on `main`. Its persistent application data must remain mounted at `/data`. The health endpoint confirms that the HTTP server is running, not that WhatsApp is linked or Gemini is accepting requests.

## Known hardening item

The WhatsApp adapter currently uses Baileys' multi-file JSON auth helper. The files are on Railway's persistent volume, but Baileys recommends implementing a database-backed `AuthenticationState` / `SignalKeyStore` for production. The connected Supabase project is an unrelated inactive project and is intentionally not used.
