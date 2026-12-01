# e2e/.auth/ — Playwright auth state storage

2026-12-01 (W9-A fix2)

## How auth works in this suite

The Playwright specs use the **dev-auth bypass** (`DEV_AUTH_BYPASS=true` +
`NODE_ENV=development`) rather than pre-generated `storageState` JSON files.
The server creates an in-memory fallback user for every request that lacks a
valid `kc_session` cookie, so the browser starts every test already
"authenticated" without a UI login flow.

This approach is chosen because:
1. The POS AgentLogin gate (`/`) blocks the UI login for non-agent users.
2. The Keycloak SSO flow requires a real IdP which is unavailable in CI.
3. The dev-auth bypass is a development-only mechanism (gated by
   `NODE_ENV=development`) and never reaches production.

## Auth files

- `admin.json` — NOT generated. The dev-auth bypass satisfies all admin
  routes without a storageState file.
- `member.json` — NOT generated. Same bypass covers member routes.

## If you need real auth state files

Replace the dev-auth bypass with a `globalSetup` script that:
1. Starts the dev server.
2. Navigates to `/api/dev-login` (sets the `kc_session` cookie).
3. For member state: overwrites the cookie with a `role=user` JWT.
4. Saves `context.storageState({ path: "e2e/.auth/admin.json" })` and
   `e2e/.auth/member.json`.
5. Then reference them in `playwright.config.ts` projects via
   `storageState: "e2e/.auth/admin.json"`.

See `e2e/global-setup.ts` (retired in fix2) for the original implementation.
