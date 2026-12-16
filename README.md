# China Supply Radar — Shopify Inventory Risk & 2027 CNY Reorder Planner

**Free forever for up to 50 active Shopify SKUs · Flat monthly pricing with zero GMV tax · Built for Shopify merchants sourcing from China.**

- **Shopify App Store**: https://apps.shopify.com/china-supply-radar
- **Official Website & Free Calculators**: https://chinasupplyradar.com/
- **Pricing (Flat USD, Zero GMV Tax)**: https://chinasupplyradar.com/pricing/
- **Post-Stocky Guide**: https://chinasupplyradar.com/stocky-alternative/
- **2027 Chinese New Year (Feb 6) Cutoff Checklist**: https://chinasupplyradar.com/chinese-new-year-2027-shopify-inventory-checklist/
- **Companion Chrome Extension**: https://chromewebstore.google.com/detail/china-supply-radar/ilkmanjaigbnbnicnoobffekdcdfmlkg

## Why China Supply Radar?

After Shopify sunsetted Stocky on August 31, 2026, lean ecommerce brands (10–500 SKUs) sourcing from China were caught between exporting CSVs into ChatGPT every Sunday and paying $49–$249+/month GMV-tiered enterprise forecasting apps.

China Supply Radar pairs **deterministic inventory math** (live Shopify products, Available inventory, 30-day sales velocity, supplier lead times, and built-in **2027 Chinese New Year Feb 6–20** shutdown windows) with an optional **PII-free AI Supply Chain Copilot** that ranks urgent SKUs and drafts copy-ready weekly reorder briefs.

| Plan | Price (Shopify Billing) | Included |
| :--- | :--- | :--- |
| **Free** | **$0 / month** (free forever) | Up to 50 active SKUs, 5 Chinese suppliers, deterministic reorder & 2027 CNY alerts, 2 AI risk checks/month |
| **AI Pro** | **$9.99 / month** (flat, zero GMV tax) | Up to 300 active SKUs, unlimited suppliers, 30 AI risk checks/month, Weekly AI Reorder Brief, Chrome Extension Pro |
| **AI Business** | **$29.99 / month** (flat, zero GMV tax) | Unlimited SKUs & suppliers, 150 AI analyses/month, batch SKU purchase plan & MOQ guidance, Chrome Extension Pro |

### Privacy & Architecture Guarantees
- **Read-only Shopify store scopes**: Never modifies orders, checkout, or storefront themes.
- **Zero customer PII in AI calls**: Customer data, shop domains, and supplier contact emails/phones are stripped server-side before any AI inference; deterministic code locks all stock numbers.
- **Encrypted OAuth & GDPR compliance**: AES-256-GCM token encryption and full store data deletion on uninstall or `shop/redact`.

---

## Technical Architecture & Bridge Notes

## Chrome Extension entitlement bridge

The Shopify App settings can issue a signed, 30-day connection code for the
Chrome Extension. The public `GET /api/extension/entitlement?code=...` endpoint
returns only the current `FREE` or `PRO` state and expiry metadata. It does not
return the shop domain, Shopify access token, subscription ID, or store data.

Deploy the app on a host permitted by the extension, preferably
`https://app.chinasupplyradar.com`, and configure the extension with the same
origin using `PLASMO_PUBLIC_SHOPIFY_APP_API_URL`.

## Revenue OS integration

The Shopify backend pushes signed `INSTALL`, `SUBSCRIPTION`, and `CHURN` events to Revenue OS without blocking OAuth, billing, or uninstall flows when tracking is unavailable.

Configure the deployment environment using the keys documented in `.env.example`:

- `REVENUE_OS_API_URL`: publicly reachable Revenue OS base URL
- `REVENUE_OS_INGEST_SECRET`: same HMAC secret as Revenue OS `REVENUE_EVENT_INGEST_SECRET`
- `REVENUE_OS_WORKFLOW_ID`: workflow receiving the events
- `REVENUE_OS_CAMPAIGN_ID`: active campaign, currently `us_supplier_risk_001`
- `REVENUE_OS_ASSET_ID`: optional content-level attribution
- `REVENUE_OS_PLAN_AMOUNT` and `REVENUE_OS_CURRENCY`: subscription value

Keep the same external subscription identifier across retries; Revenue OS deduplicates events using `external_event_id`.

China Supply Radar Shopify App is the primary commercial product in the
China Supply Radar P0 product line. It helps Shopify merchants manage supplier
mapping, order scanning, inventory coverage days, replenishment recommendations,
China holiday risk, and procurement planning.

This directory is intentionally separate from the Chrome extension code.

## Product Line

- Product line: `China Supply Radar`
- Surface: `Shopify App`
- Priority: `P0 primary product`
- Related surfaces: `China Supply Radar Chrome Extension` and `China Supply Radar Growth Engine`
- Boundary: this is the main commercialization product, not an experiment or a separate SaaS.

## Current Status

This is the current V1 implementation track:

- Vite + React + TypeScript app shell
- Shopify Polaris UI
- Dashboard, Products, Suppliers, Holiday Calendar, Settings views
- Reorder calculation engine with tests
- Prisma data model for shops, suppliers, variant snapshots, mappings, sales velocity, holidays, recommendations, and app events
- Shopify GraphQL Admin API query stubs
- Shopify app TOML placeholder
- Lightweight OAuth/session/webhook backend starter using Node built-ins
- HMAC verification for OAuth callbacks and webhooks
- AES-256-GCM access token encryption helper
- Prisma-backed session store with encrypted token persistence
- Shopify Admin GraphQL client with stable error mapping
- Product and inventory sync service writing `VariantSnapshot`
- API routes for shop status, cached products, and product sync
- Orders sync service writing real `SalesVelocity`
- Recommendation generation from real sales velocity when available

Local SQLite migration is in place. Shopify CLI binding and real Partner/dev
store credentials are still required before a real OAuth install can complete.

## Local Setup

```bash
nvm use
npm install
npm run server
npm run dev
```

Open `http://localhost:5174`. The Vite dev server proxies `/api`, `/auth`, and
`/webhooks` to `http://localhost:3001`.

This project pins Node 22 through `.nvmrc` and uses npm with
`package-lock.json`. On this local machine, full dependency installation still
stalled during the final linking/write phase; `npm install --package-lock-only`
does complete under Node `v22.22.3` / npm `10.9.8`.

## Recommended Dev Setup: Docker

Local npm installs may stall on this machine during the final linking/write
phase. Use Docker for dependency installation, Prisma generation, tests,
typechecking, and production builds.

```bash
npm run docker:build
npm run docker:prisma
npm run docker:migrate
npm run docker:test
npm run docker:typecheck
npm run docker:build-app
```

Open an interactive container shell:

```bash
npm run docker:shell
```

Run the backend and Vite dev server from separate container shells:

```bash
npm run server
npm run dev -- --host 0.0.0.0 --port 5174
```

The compose setup mounts the project at `/app` and keeps container
`node_modules` in a named Docker volume so the incomplete host install cannot
overwrite container dependencies.

For real Shopify OAuth testing, expose only the backend port through your
tunnel:

```bash
cloudflared tunnel --url http://localhost:3001
# or
ngrok http 3001
```

Keep the frontend on `http://localhost:5174`; Vite proxies `/api`, `/auth`, and
`/webhooks` to the backend on `http://localhost:3001`.

## Tests

```bash
npm test
```

The test suite currently covers:

- Reorder date and risk calculations
- Shopify OAuth query HMAC verification
- Shopify webhook HMAC verification
- Access token encryption/decryption
- OAuth callback state validation and session write
- `app/uninstalled` webhook handling
- PrismaSessionStore save/load/delete/markUninstalled
- Shopify GraphQL client not-installed, unauthorized, and throttled errors
- Product sync service with mocked Shopify GraphQL data
- API route authorization and sync responses

## Backend Starter

The backend entrypoint is intentionally dependency-light:

```bash
npm run server
```

Routes:

- `GET /auth?shop=<shop>.myshopify.com`
- `GET /auth/callback`
- `POST /webhooks/app/uninstalled`
- `GET /api/shop?shop=<shop>.myshopify.com`
- `GET /api/products?shop=<shop>.myshopify.com`
- `POST /api/sync/products?shop=<shop>.myshopify.com`
- `POST /api/sync/orders?shop=<shop>.myshopify.com&windowDays=30`
- `GET /api/sales-velocity?shop=<shop>.myshopify.com`

The default server store is Prisma-backed. Use `SESSION_STORE=memory` only for
local smoke tests without Prisma dependencies.

## Build

```bash
npm run build
```

## Environment

Copy `.env.example` and fill values after creating a Shopify Partner app.

```bash
SHOPIFY_API_KEY=
SHOPIFY_API_SECRET=
SHOPIFY_SCOPES=read_products,read_inventory,read_orders
SHOPIFY_APP_URL=REQUIRES_PUBLIC_HTTPS_APP_URL
SESSION_ENCRYPTION_KEY=replace-with-at-least-32-random-characters
DATABASE_URL="file:./dev.db"
SESSION_STORE=prisma
```

For local development this repo uses:

```bash
DATABASE_URL="file:./dev.db"
```

Generate a local session encryption key with:

```bash
openssl rand -base64 32
```

`SESSION_ENCRYPTION_KEY` must be at least 32 characters long. Access tokens are
encrypted before they are written to `ShopSession.accessTokenEncrypted`.

## Prisma

Generate the client after dependencies are fully installed:

```bash
npx prisma generate
```

Apply the local SQLite migration:

```bash
npx prisma migrate dev
```

The migration already created in this repo is:

```text
prisma/migrations/20260613021727_init/migration.sql
```

Seed a mock installed shop session:

```bash
SEED_SHOP=your-store.myshopify.com SEED_ACCESS_TOKEN=shpat_xxx npm run db:seed
```

## Shopify Partner App Settings

For a local tunnel such as `https://your-tunnel.example.com`, configure:

- App URL: `https://your-tunnel.example.com`
- Allowed redirection URL: `https://your-tunnel.example.com/auth/callback`
- App proxy/webhook target for uninstall: `https://your-tunnel.example.com/webhooks/app/uninstalled`
- Scopes: `read_products,read_inventory,read_orders`

Then set:

```bash
SHOPIFY_API_KEY=<Partner app client id>
SHOPIFY_API_SECRET=<Partner app client secret>
SHOPIFY_APP_URL=https://your-tunnel.example.com
SHOPIFY_SCOPES=read_products,read_inventory,read_orders
SESSION_ENCRYPTION_KEY=<output from openssl rand -base64 32>
DATABASE_URL="file:./dev.db"
SESSION_STORE=prisma
```

Start OAuth with:

```bash
https://your-tunnel.example.com/auth?shop=<test-shop>.myshopify.com
```

After authorizing, verify the installed shop session:

For the real order to sales velocity verification flow, see
[`docs/local-order-sales-velocity-verification.md`](docs/local-order-sales-velocity-verification.md).

```bash
curl "https://your-tunnel.example.com/api/shop?shop=<test-shop>.myshopify.com"
```

Sync products from the installed test shop:

```bash
curl -X POST "https://your-tunnel.example.com/api/sync/products?shop=<test-shop>.myshopify.com"
curl "https://your-tunnel.example.com/api/products?shop=<test-shop>.myshopify.com"
```

Expected sync response shape:

```json
{
  "syncedCount": 0,
  "skippedCount": 0,
  "errorCount": 0,
  "lastSyncedAt": "2026-06-13T00:00:00.000Z"
}
```

## Shopify App Boundary

V1 should remain:

- Embedded in Shopify Admin
- GraphQL Admin API first
- Minimal scopes for V1 risk calculation: `read_products`, `read_inventory`, and `read_orders`
- Read-only inventory/reorder intelligence until a write workflow is justified
- Independent from the Chrome extension

The Chrome extension can be promoted as an optional companion, but the Shopify
app must work without requiring a browser extension.

## Screenshot Mode

Use screenshot mode for Shopify App Listing screenshots:

```text
http://localhost:5174/?shop=<test-shop>.myshopify.com&demoMode=1
```

Screenshot mode only adjusts the Dashboard presentation. It does not create
fake products, orders, sales velocity, recommendations, or reorder queue items.

## V1 Pre-Submission Status

Current submission strategy: Free plan plus China Supply Radar Pro.

Current pricing: Free and Pro at $29 USD every 30 days.

Pro charges are created and approved through Shopify Billing. Free merchants
retain one-SKU visibility and basic risk information.

Code status:

- `npm run build` passes locally.
- `npm test` passes locally.
- OAuth, HMAC verification, encrypted sessions, product sync, order sync, sales velocity, supplier mapping, recommendations, and reorder queue code exists.
- App Bridge CDN and frontend session-token attachment are implemented.

Still required before Shopify review:

- REQUIRES PRODUCTION CONFIG: real HTTPS production URL.
- REQUIRES PRODUCTION CONFIG: Partner Dashboard app URL, redirect URL, client ID, and webhook URLs.
- REQUIRES PRODUCTION CONFIG: public Privacy Policy and Terms URLs.
- TODO: Protected Customer Data request for `read_orders`.
- TODO: real Shopify test store install and embedded-app QA.
- TODO: app icon, screenshots, banner, and review walkthrough/demo.
- TODO: production database and migrations.

## GDPR And Data Protection

China Supply Radar includes GDPR webhook handlers, but production webhook delivery still needs to be verified before submission:

1. **GDPR Webhooks Implemented**:
   - `CUSTOMERS_DATA_REQUEST`: No-op (we do not store customer personal data)
   - `CUSTOMERS_REDACT`: No-op (we do not store customer personal data)
   - `SHOP_REDACT`: Deletes all shop-specific session and access token data

2. **Data Policy**:
   - We do not store any personal customer information (names, emails, addresses, etc.)
   - All shop data is deleted upon request via SHOP_REDACT webhook
   - Anonymized aggregate statistics are retained for product improvement

3. **Documentation**:
   - Full GDPR webhook implementation details: [docs/gdpr-webhooks.md](docs/gdpr-webhooks.md)
   - Protected customer data explanation: [docs/protected-customer-data.md](docs/protected-customer-data.md)
   - Privacy Policy URL: REQUIRES PRODUCTION CONFIG
   - Terms of Service URL: REQUIRES PRODUCTION CONFIG
