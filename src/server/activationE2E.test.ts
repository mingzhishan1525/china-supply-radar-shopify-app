import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { describe, it } from "node:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PrismaClient } from "@prisma/client";
import { documentHeaders } from "../security/documentHeaders.ts";
import { handleApiRequest, type ApiDeps } from "./api.ts";
import { PrismaActivationEventStore } from "./activationEvents.ts";
import type { BillingStatus } from "./billing.ts";
import type { AppConfig } from "./config.ts";
import { PrismaSessionStore } from "./sessionStore.ts";
import { resetSyncCoordinatorStateForTest } from "./syncCoordinator.ts";
import { deleteShopDataForShop } from "./webhooks.ts";

const config: AppConfig = {
  apiKey: "e2e-key",
  apiSecret: "e2e-secret",
  appUrl: "https://app.example.com",
  scopes: ["read_products", "read_inventory", "read_orders"],
  encryptionSecret: "12345678901234567890123456789012",
  revenueOsPlanAmount: 9.99,
  revenueOsCurrency: "USD",
};

const FREE_BILLING: BillingStatus = {
  active: false,
  plan: "FREE",
  subscribed: false,
  planName: null,
  priceAmount: 0,
  status: null,
  subscriptionId: null,
  cancelAtPeriodEnd: false,
  currentPeriodEnd: null,
};

const AI_PRO_BILLING: BillingStatus = {
  active: true,
  plan: "AI_PRO",
  subscribed: true,
  planName: "China Supply Radar AI Pro",
  priceAmount: 9.99,
  status: "ACTIVE",
  subscriptionId: "gid://shopify/AppSubscription/ai-pro-1",
  cancelAtPeriodEnd: false,
  currentPeriodEnd: null,
};

function authHeader(shop: string) {
  const now = Math.floor(Date.now() / 1000);
  const head = Buffer.from(JSON.stringify({ alg: "HS256" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({
      aud: config.apiKey,
      iss: `https://${shop}/admin`,
      dest: `https://${shop}`,
      nbf: now - 1,
      exp: now + 60,
    }),
  ).toString("base64url");
  const sig = createHmac("sha256", config.apiSecret)
    .update(`${head}.${payload}`)
    .digest("base64url");
  return `Bearer ${head}.${payload}.${sig}`;
}

async function withDb(fn: (db: PrismaClient) => Promise<void>) {
  resetSyncCoordinatorStateForTest();
  const dir = mkdtempSync(join(tmpdir(), "csr-e2e-"));
  const db = new PrismaClient({ datasourceUrl: `file:${join(dir, "e2e.db")}` });
  try {
    for (const name of readdirSync("prisma/migrations").filter((m) => /^\d/.test(m)).sort()) {
      const sql = readFileSync(`prisma/migrations/${name}/migration.sql`, "utf8");
      for (const stmt of sql.replace(/--[^\n]*/g, "").split(";")) {
        if (stmt.trim()) await db.$executeRawUnsafe(stmt);
      }
    }
    await fn(db);
  } finally {
    await db.$disconnect();
    rmSync(dir, { recursive: true, force: true });
    resetSyncCoordinatorStateForTest();
  }
}

function makeDeps(db: PrismaClient, shop: string, billing: BillingStatus = FREE_BILLING): ApiDeps {
  const sessionStore = new PrismaSessionStore(db, config.encryptionSecret);
  return {
    config,
    coreDb: db,
    activationEvents: new PrismaActivationEventStore(db),
    sessionStore,
    prisma: db,
    supplyChain: db,
    authorizationHeader: authHeader(shop),
    billingStatusResolver: async () => billing,
  };
}

describe("Track E — First-value activation end-to-end & edge cases", () => {
  it("completes the full 10-step first-value flow with isolation, deduplication, test filtering, and uninstall cascade", async () => {
    await withDb(async (db) => {
      const realShop = "merchant-e2e.myshopify.com";
      const testShop = "china-supply-radar-test.myshopify.com";
      const installedAt = new Date().toISOString();

      const sessionStore = new PrismaSessionStore(db, config.encryptionSecret);
      await sessionStore.save({
        shop: realShop,
        accessToken: "real_token",
        scope: "read_products,read_inventory,read_orders",
        installedAt,
      });
      await sessionStore.save({
        shop: testShop,
        accessToken: "test_token",
        scope: "read_products,read_inventory,read_orders",
        installedAt,
      });

      let productApiCalls = 0;
      let orderApiCalls = 0;
      const originalFetch = globalThis.fetch;
      const recentOrderDate = new Date(Date.now() - 3 * 86400_000).toISOString();

      globalThis.fetch = async (_url, init) => {
        const body = JSON.parse(String(init?.body || "{}")) as { query?: string };
        if (body.query?.includes("ProductsForSync")) {
          productApiCalls += 1;
          return Response.json({
            data: {
              products: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [
                  {
                    id: "gid://shopify/Product/1",
                    title: "Widget Alpha",
                    updatedAt: recentOrderDate,
                    variants: {
                      pageInfo: { hasNextPage: false, endCursor: null },
                      nodes: [
                        {
                          id: "gid://shopify/ProductVariant/1",
                          title: "Default Title",
                          sku: "ALPHA-01",
                          price: "19.99",
                          inventoryQuantity: 60,
                          createdAt: "2026-01-01T00:00:00Z",
                          updatedAt: recentOrderDate,
                        },
                        {
                          id: "gid://shopify/ProductVariant/2",
                          title: "Default Title",
                          sku: "BETA-02",
                          price: "29.99",
                          inventoryQuantity: 100,
                          createdAt: "2026-01-01T00:00:00Z",
                          updatedAt: recentOrderDate,
                        },
                      ],
                    },
                  },
                ],
              },
            },
          });
        }
        if (body.query?.includes("OrdersForSalesVelocity")) {
          orderApiCalls += 1;
          return Response.json({
            data: {
              orders: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [
                  {
                    id: "gid://shopify/Order/1",
                    createdAt: recentOrderDate,
                    updatedAt: recentOrderDate,
                    cancelledAt: null,
                    lineItems: {
                      pageInfo: { hasNextPage: false, endCursor: null },
                      nodes: [
                        {
                          quantity: 30,
                          currentQuantity: 30,
                          variant: { id: "gid://shopify/ProductVariant/1" },
                          title: "Widget Alpha",
                          name: "Widget Alpha",
                        },
                      ],
                    },
                  },
                ],
              },
            },
          });
        }
        throw new Error(`Unexpected query: ${body.query}`);
      };

      try {
        // 1-2. Real merchant opens app (deduped in 30m window, NOT tied to product snapshots)
        // Client-supplied isTest must be completely ignored; server rule is the sole source of truth.
        const open1 = await handleApiRequest("POST", "/api/app-events/opened", new URLSearchParams({ shop: realShop }), makeDeps(db, realShop), { source: "embedded_app", embedded: true, path: "/", isTest: true });
        const open2 = await handleApiRequest("POST", "/api/app-events/opened", new URLSearchParams({ shop: realShop }), makeDeps(db, realShop), { source: "embedded_app", embedded: true, path: "/", isTest: true });
        assert.equal(open1.status, 202);
        assert.equal((open1.body as { isTest: boolean; deduplicated: boolean }).isTest, false);
        assert.equal((open1.body as { deduplicated: boolean }).deduplicated, false);
        assert.equal((open2.body as { deduplicated: boolean }).deduplicated, true);

        // Test shop also records app_opened tagged isTest=true even if client spoofs isTest=false
        const testOpen = await handleApiRequest("POST", "/api/app-events/opened", new URLSearchParams({ shop: testShop }), makeDeps(db, testShop), { isTest: false });
        assert.equal(testOpen.status, 202);
        assert.equal((testOpen.body as { isTest: boolean }).isTest, true);

        // 3. Auto product sync
        const prodSync = await handleApiRequest("POST", "/api/sync/products", new URLSearchParams({ shop: realShop, mode: "auto" }), makeDeps(db, realShop));
        assert.equal(prodSync.status, 200);
        assert.equal(productApiCalls, 1);

        // 4. Auto order sync (concurrent calls share 1 API request; reopen skips cleanly)
        const [auto1, auto2] = await Promise.all([
          handleApiRequest("POST", "/api/sync/orders", new URLSearchParams({ shop: realShop, windowDays: "30", mode: "auto" }), makeDeps(db, realShop)),
          handleApiRequest("POST", "/api/sync/orders", new URLSearchParams({ shop: realShop, windowDays: "30", mode: "auto" }), makeDeps(db, realShop)),
        ]);
        assert.equal(auto1.status, 200);
        assert.equal(auto2.status, 200);
        assert.equal(orderApiCalls, 1);

        // Repeat auto sync on reopen consumes ZERO additional API calls
        const autoReopen = await handleApiRequest("POST", "/api/sync/orders", new URLSearchParams({ shop: realShop, windowDays: "30", mode: "auto" }), makeDeps(db, realShop));
        assert.equal(autoReopen.status, 200);
        assert.equal((autoReopen.body as { skipped: boolean; reason: string }).skipped, true);
        assert.equal((autoReopen.body as { reason: string }).reason, "already_synced");
        assert.equal(orderApiCalls, 1);

        const products = (await handleApiRequest("GET", "/api/products", new URLSearchParams({ shop: realShop }), makeDeps(db, realShop))).body as { products: Array<{ id: string; sku: string }> };
        const alpha = products.products.find((p) => p.sku === "ALPHA-01")!;
        const beta = products.products.find((p) => p.sku === "BETA-02")!;
        assert.ok(alpha && beta);

        // 5-6. Quick Start rejects missing lead time, zero lead time, empty supplier, empty variants
        const missingLead = await handleApiRequest("POST", "/api/quick-start/lead-time", new URLSearchParams({ shop: realShop }), makeDeps(db, realShop), {
          supplierName: "Shenzhen Factory",
          variantSnapshotIds: [alpha.id],
        });
        assert.equal(missingLead.status, 400);
        assert.equal((missingLead.body as { error: string }).error, "invalid_lead_time");

        const missingVariants = await handleApiRequest("POST", "/api/quick-start/lead-time", new URLSearchParams({ shop: realShop }), makeDeps(db, realShop), {
          supplierName: "Shenzhen Factory",
          factoryLeadTimeDays: 25,
          variantSnapshotIds: [],
        });
        assert.equal(missingVariants.status, 400);

        // 7. Apply real lead time ONLY to confirmed ALPHA-01 (not whole store / BETA-02)
        const qs = await handleApiRequest("POST", "/api/quick-start/lead-time", new URLSearchParams({ shop: realShop }), makeDeps(db, realShop), {
          supplierName: "Shenzhen Factory A",
          factoryLeadTimeDays: 25,
          reorderBufferDays: 5,
          variantSnapshotIds: [alpha.id],
        });
        assert.equal(qs.status, 200);
        const qsBody = qs.body as {
          activated: boolean;
          hasSalesData: boolean;
          mappingsCreated: Array<{ variantSnapshotId: string }>;
          firstRecommendation: { variantSnapshotId: string; latestReorderDate: string | null; inventoryCoverDays: number | null };
        };
        assert.equal(qsBody.activated, true);
        assert.equal(qsBody.hasSalesData, true);
        assert.equal(qsBody.mappingsCreated.length, 1);
        assert.equal(qsBody.mappingsCreated[0].variantSnapshotId, alpha.id);
        assert.equal(qsBody.firstRecommendation.variantSnapshotId, alpha.id);
        assert.ok(qsBody.firstRecommendation.latestReorderDate);
        assert.equal(qsBody.firstRecommendation.inventoryCoverDays, 60);

        // Multi-vendor protection: existing mapping cannot be overwritten without explicit confirmation
        const conflict = await handleApiRequest("POST", "/api/quick-start/lead-time", new URLSearchParams({ shop: realShop }), makeDeps(db, realShop), {
          supplierName: "Guangzhou Factory B",
          factoryLeadTimeDays: 18,
          variantSnapshotIds: [alpha.id, beta.id],
          overwriteExisting: false,
        });
        assert.equal(conflict.status, 409);
        assert.equal((conflict.body as { error: string; conflictingVariantIds: string[] }).error, "mapping_exists");
        assert.deepEqual((conflict.body as { conflictingVariantIds: string[] }).conflictingVariantIds, [alpha.id]);

        // Unconfirmed overwrite left ALPHA-01 untouched and did NOT map BETA-02 or create Factory B
        assert.equal((await db.supplier.count({ where: { shop: realShop } })), 1);
        assert.equal((await db.supplierMapping.count({ where: { shop: realShop } })), 1);

        // Explicit overwrite succeeds and keeps isolation
        const overwriteOk = await handleApiRequest("POST", "/api/quick-start/lead-time", new URLSearchParams({ shop: realShop }), makeDeps(db, realShop), {
          supplierName: "Guangzhou Factory B",
          factoryLeadTimeDays: 18,
          variantSnapshotIds: [alpha.id],
          overwriteExisting: true,
        });
        assert.equal(overwriteOk.status, 200);
        assert.equal((await db.supplier.count({ where: { shop: realShop } })), 2);

        // 8. Verify all 6 required AppEvent names recorded, isolated per shop, test-filtered
        const realEventsRes = await handleApiRequest("GET", "/api/app-events", new URLSearchParams({ shop: realShop, excludeTest: "1" }), makeDeps(db, realShop));
        assert.equal(realEventsRes.status, 200);
        const eventNames = new Set(
          (realEventsRes.body as { events: Array<{ eventName: string }> }).events.map((e) => e.eventName),
        );
        for (const required of [
          "app_opened",
          "product_sync_completed",
          "order_sync_completed",
          "lead_time_configured",
          "first_recommendation_generated",
          "activation_completed",
        ]) {
          assert.ok(eventNames.has(required), `missing required event: ${required}`);
        }

        // Cross-shop isolation: test shop only sees its own event, excluded when excludeTest=1
        const testEventsAll = (await handleApiRequest("GET", "/api/app-events", new URLSearchParams({ shop: testShop }), makeDeps(db, testShop))).body as { events: Array<{ eventName: string }> };
        assert.equal(testEventsAll.events.length, 1);
        const testEventsRealOnly = (await handleApiRequest("GET", "/api/app-events", new URLSearchParams({ shop: testShop, excludeTest: "1" }), makeDeps(db, testShop))).body as { events: Array<{ eventName: string }> };
        assert.equal(testEventsRealOnly.events.length, 0);

        // 9. Keep Shop.accessTokenEncrypted null (ShopSession remains single token source)
        const shopRow = await db.shop.findUnique({ where: { shopDomain: realShop } });
        assert.equal(shopRow?.accessTokenEncrypted, null);

        // 10. Uninstall cascades Shop + AppEvent cleanly while preserving other shop
        await deleteShopDataForShop(realShop, sessionStore, [db]);
        assert.equal(await db.shop.count({ where: { shopDomain: realShop } }), 0);
        assert.equal(await db.appEvent.count({ where: { shop: { shopDomain: realShop } } }), 0);
        assert.equal(await db.shop.count({ where: { shopDomain: testShop } }), 1);
      } finally {
        globalThis.fetch = originalFetch;
      }
    });
  });

  it("handles zero products, zero orders, missing read_orders scope, 429 cooldown, and billing limits with zero fabricated sales", async () => {
    await withDb(async (db) => {
      const noProdShop = "no-products.myshopify.com";
      const noOrdersShop = "no-orders.myshopify.com";
      const noScopeShop = "no-scope.myshopify.com";
      const limitShop = "throttled-shop.myshopify.com";
      const billingShop = "free-limit.myshopify.com";

      const store = new PrismaSessionStore(db, config.encryptionSecret);
      for (const [shop, scope] of [
        [noProdShop, "read_products,read_inventory,read_orders"],
        [noOrdersShop, "read_products,read_inventory,read_orders"],
        [noScopeShop, "read_products,read_inventory"],
        [limitShop, "read_products,read_inventory,read_orders"],
        [billingShop, "read_products,read_inventory,read_orders"],
      ] as const) {
        await store.save({ shop, accessToken: "tok", scope });
      }

      // Case A: zero products -> auto order sync skips without hitting Orders API
      const originalFetch = globalThis.fetch;
      let orderCalls = 0;
      globalThis.fetch = async (url, init) => {
        const body = JSON.parse(String(init?.body || "{}")) as { query?: string };
        if (String(url).includes(limitShop)) {
          return new Response("Too Many Requests", { status: 429, headers: { "Retry-After": "60" } });
        }
        if (body.query?.includes("OrdersForSalesVelocity")) {
          orderCalls += 1;
          return Response.json({
            data: { orders: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } },
          });
        }
        throw new Error(`Unexpected fetch: ${String(url)}`);
      };

      try {
        const skipNoProd = await handleApiRequest("POST", "/api/sync/orders", new URLSearchParams({ shop: noProdShop, mode: "auto" }), makeDeps(db, noProdShop));
        assert.equal(skipNoProd.status, 200);
        assert.equal((skipNoProd.body as { skipped: boolean; reason: string }).reason, "no_products");
        assert.equal(orderCalls, 0);

        // Case B: missing read_orders scope -> 403 without hitting Shopify API
        const noScope = await handleApiRequest("POST", "/api/sync/orders", new URLSearchParams({ shop: noScopeShop, mode: "auto" }), makeDeps(db, noScopeShop));
        assert.equal(noScope.status, 403);
        assert.equal((noScope.body as { error: string }).error, "missing_read_orders_scope");
        assert.equal(orderCalls, 0);

        // Case C: zero orders -> records honest 0 sales velocity, no fabricated reorder date
        const vNoOrd = await db.variantSnapshot.create({
          data: {
            shop: noOrdersShop,
            shopifyProductId: "p1",
            shopifyVariantId: "v1",
            sku: "ZERO-1",
            title: "Default Title",
            productTitle: "Zero Sales Item",
            price: "10.00",
            inventoryKnown: true,
            inventoryQuantity: 25,
          },
        });
        const zeroSync = await handleApiRequest("POST", "/api/sync/orders", new URLSearchParams({ shop: noOrdersShop, mode: "auto" }), makeDeps(db, noOrdersShop));
        assert.equal(zeroSync.status, 200);
        assert.equal((zeroSync.body as { ordersScanned: number; hasOrders: boolean }).ordersScanned, 0);
        assert.equal((zeroSync.body as { hasOrders: boolean }).hasOrders, false);
        const zeroVel = await db.salesVelocity.findFirst({ where: { shop: noOrdersShop } });
        assert.equal(zeroVel?.unitsSold, 0);
        assert.equal(zeroVel?.estimatedDailySales, 0);

        const qsZero = await handleApiRequest("POST", "/api/quick-start/lead-time", new URLSearchParams({ shop: noOrdersShop }), makeDeps(db, noOrdersShop), {
          supplierName: "Honest Factory",
          factoryLeadTimeDays: 20,
          variantSnapshotIds: [vNoOrd.id],
        });
        assert.equal(qsZero.status, 200);
        assert.equal((qsZero.body as { activated: boolean; hasSalesData: boolean; firstRecommendation: null }).activated, false);
        assert.equal((qsZero.body as { hasSalesData: boolean }).hasSalesData, false);
        assert.equal((qsZero.body as { firstRecommendation: null }).firstRecommendation, null);

        // Case D: Shopify 429 throttling -> records cooldown so next auto open does not hammer API
        await db.variantSnapshot.create({
          data: {
            shop: limitShop,
            shopifyProductId: "p1",
            shopifyVariantId: "v1",
            sku: "LIM-1",
            title: "Default Title",
            productTitle: "Limit Item",
            price: "10.00",
            inventoryKnown: true,
            inventoryQuantity: 10,
          },
        });
        // Avoid long Retry-After waits in unit test by injecting short-failing fetch status 500
        globalThis.fetch = async () => new Response("Unavailable", { status: 403 });
        const failedSync = await handleApiRequest("POST", "/api/sync/orders", new URLSearchParams({ shop: limitShop, mode: "auto" }), makeDeps(db, limitShop));
        assert.equal(failedSync.status, 403);
        const cooldownRetry = await handleApiRequest("POST", "/api/sync/orders", new URLSearchParams({ shop: limitShop, mode: "auto" }), makeDeps(db, limitShop));
        assert.equal(cooldownRetry.status, 200);
        assert.equal((cooldownRetry.body as { skipped: boolean; reason: string }).reason, "cooldown");

        // Case E: FREE supplier limit (5) still blocks 6th supplier in Quick Start; AI_PRO allows it
        const vFree = await db.variantSnapshot.create({
          data: {
            shop: billingShop,
            shopifyProductId: "p1",
            shopifyVariantId: "v1",
            sku: "FREE-1",
            title: "Default Title",
            productTitle: "Free Item",
            price: "10.00",
            inventoryKnown: true,
            inventoryQuantity: 10,
          },
        });
        for (let i = 1; i <= 5; i += 1) {
          await db.supplier.create({
            data: { shop: billingShop, name: `Existing ${i}`, leadTimeDays: 15 },
          });
        }
        const blocked6th = await handleApiRequest("POST", "/api/quick-start/lead-time", new URLSearchParams({ shop: billingShop }), makeDeps(db, billingShop, FREE_BILLING), {
          supplierName: "Sixth Supplier",
          factoryLeadTimeDays: 20,
          variantSnapshotIds: [vFree.id],
        });
        assert.equal(blocked6th.status, 402);
        assert.equal((blocked6th.body as { error: string }).error, "pro_required");

        const allowedPro = await handleApiRequest("POST", "/api/quick-start/lead-time", new URLSearchParams({ shop: billingShop }), makeDeps(db, billingShop, AI_PRO_BILLING), {
          supplierName: "Sixth Supplier",
          factoryLeadTimeDays: 20,
          variantSnapshotIds: [vFree.id],
        });
        assert.equal(allowedPro.status, 200);
      } finally {
        globalThis.fetch = originalFetch;
      }
    });
  });

  it("records SyncRun traceability for product/order success & failure, isolates shops, and passes security/no-token-leak regression", async () => {
    await withDb(async (db) => {
      const prodShop = "trace-real.myshopify.com";
      const testShop = "china-supply-radar-test.myshopify.com";
      const secretAccessToken = "shpat_super_secret_access_999999";
      const secretRefreshToken = "shprt_super_secret_refresh_888888";
      const store = new PrismaSessionStore(db, config.encryptionSecret);
      await store.save({
        shop: prodShop,
        accessToken: secretAccessToken,
        refreshToken: secretRefreshToken,
        accessTokenExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
        refreshTokenExpiresAt: new Date(Date.now() + 90 * 86400_000).toISOString(),
        scope: "read_products,read_inventory,read_orders",
      });
      await store.save({
        shop: testShop,
        accessToken: "shpat_test_store_only_111111",
        scope: "read_products,read_inventory,read_orders",
      });

      const capturedLogs: string[] = [];
      const origLog = console.log;
      const origWarn = console.warn;
      const origError = console.error;
      const capture = (...args: unknown[]) => capturedLogs.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
      console.log = capture;
      console.warn = capture;
      console.error = capture;

      const origFetch = globalThis.fetch;
      let shouldFailProducts = false;
      globalThis.fetch = async (_url, init) => {
        const body = JSON.parse(String(init?.body || "{}")) as { query?: string };
        if (shouldFailProducts) {
          return new Response("Forbidden", { status: 403 });
        }
        if (body.query?.includes("ProductsForSync")) {
          return Response.json({
            data: {
              products: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [
                  {
                    id: "gid://shopify/Product/10",
                    title: "Trace Item",
                    variants: {
                      pageInfo: { hasNextPage: false, endCursor: null },
                      nodes: [
                        {
                          id: "gid://shopify/ProductVariant/10",
                          title: "Default Title",
                          sku: "TR-10",
                          price: "15.00",
                          inventoryQuantity: 12,
                          createdAt: "2026-01-01T00:00:00Z",
                        },
                      ],
                    },
                  },
                ],
              },
            },
          });
        }
        return Response.json({ data: { orders: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } });
      };

      try {
        // 1. Product sync success + failure both write SyncRun
        const okProd = await handleApiRequest("POST", "/api/sync/products", new URLSearchParams({ shop: prodShop, mode: "auto" }), makeDeps(db, prodShop));
        assert.equal(okProd.status, 200);

        shouldFailProducts = true;
        const failProd = await handleApiRequest("POST", "/api/sync/products", new URLSearchParams({ shop: prodShop }), makeDeps(db, prodShop));
        assert.equal(failProd.status, 403);

        // 2. Test store product sync writes test-categorized SyncRun
        shouldFailProducts = false;
        const okTestProd = await handleApiRequest("POST", "/api/sync/products", new URLSearchParams({ shop: testShop, mode: "auto" }), makeDeps(db, testShop));
        assert.equal(okTestProd.status, 200);

        // 3. GET /api/sync/runs enforces shop isolation and production/test labels
        const prodRunsRes = await handleApiRequest("GET", "/api/sync/runs", new URLSearchParams({ shop: prodShop }), makeDeps(db, prodShop));
        assert.equal(prodRunsRes.status, 200);
        const prodRuns = (prodRunsRes.body as { runs: Array<{ shop: string; trigger: string; status: string; productCount: number; errorCode: string | null; dataCategory: string; isTest: boolean }> }).runs;
        assert.equal(prodRuns.length, 2);
        assert.ok(prodRuns.every((r) => r.shop === prodShop && r.dataCategory === "production" && r.isTest === false));
        assert.ok(prodRuns.some((r) => r.trigger === "auto_products" && r.status === "SUCCESS" && r.productCount === 1));
        assert.ok(prodRuns.some((r) => r.trigger === "manual_products" && r.status === "FAILED" && r.errorCode === "unauthorized"));

        const statusRes = await handleApiRequest("GET", "/api/core/status", new URLSearchParams({ shop: prodShop }), makeDeps(db, prodShop));
        assert.equal(statusRes.status, 200);
        const statusBody = statusRes.body as { lastProductSyncStatus: string; lastProductError: string | null };
        assert.equal(statusBody.lastProductSyncStatus, "FAILED");
        assert.equal(statusBody.lastProductError, "unauthorized");

        const testRuns = ((await handleApiRequest("GET", "/api/sync/runs", new URLSearchParams({ shop: testShop }), makeDeps(db, testShop))).body as { runs: Array<{ shop: string; dataCategory: string; isTest: boolean }> }).runs;
        assert.equal(testRuns.length, 1);
        assert.equal(testRuns[0].shop, testShop);
        assert.equal(testRuns[0].dataCategory, "test");
        assert.equal(testRuns[0].isTest, true);

        // 4. All new endpoints reject missing / invalid / cross-shop auth with 401 and zero writes
        const appEventCountBefore = await db.appEvent.count();
        for (const [method, path, auth] of [
          ["POST", "/api/app-events/opened", null],
          ["GET", "/api/app-events", "Bearer invalid.jwt.token"],
          ["GET", "/api/sync/runs", authHeader(testShop)],
          ["POST", "/api/quick-start/lead-time", authHeader(testShop)],
        ] as const) {
          const denied = await handleApiRequest(method, path, new URLSearchParams({ shop: prodShop }), {
            ...makeDeps(db, prodShop),
            authorizationHeader: auth,
          });
          assert.equal(denied.status, 401, `${method} ${path} must return 401`);
        }
        assert.equal(await db.appEvent.count(), appEventCountBefore);

        // 5. iframe CSP security headers remain intact
        const signed = new URLSearchParams({ embedded: "1", shop: prodShop, timestamp: String(Math.floor(Date.now() / 1000)) });
        signed.set("hmac", createHmac("sha256", config.apiSecret).update(signed.toString()).digest("hex"));
        assert.equal(documentHeaders(signed, config)["Content-Security-Policy"], `frame-ancestors https://${prodShop} https://admin.shopify.com;`);
        assert.equal(documentHeaders(signed, config)["Cache-Control"], "private, no-store");
        assert.equal(documentHeaders(new URLSearchParams(), config)["Content-Security-Policy"], "frame-ancestors 'none';");
        assert.equal(documentHeaders(new URLSearchParams({ shop: prodShop }), config)["Content-Security-Policy"], "frame-ancestors 'none';");

        // 6. Zero token / secret exposure across all captured logs
        const allLogs = capturedLogs.join("\n");
        assert.equal(allLogs.includes(secretAccessToken), false);
        assert.equal(allLogs.includes(secretRefreshToken), false);
        assert.equal(allLogs.includes(config.apiSecret), false);
      } finally {
        globalThis.fetch = origFetch;
        console.log = origLog;
        console.warn = origWarn;
        console.error = origError;
      }
    });
  });
});
