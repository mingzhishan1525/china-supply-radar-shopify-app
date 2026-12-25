import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { describe, it } from "node:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PrismaClient } from "@prisma/client";
import type { AppConfig } from "./config.ts";
import { tick } from "./coreSync.ts";
import { authenticateShopRequest } from "./requestAuth.ts";
import { MemorySessionStore, PrismaSessionStore } from "./sessionStore.ts";
import { ShopifyTokenError } from "./tokenErrors.ts";

const baseConfig: AppConfig = {
  apiKey: "token-audit-key",
  apiSecret: "token-audit-secret",
  appUrl: "https://app.example.com",
  scopes: ["read_products", "read_inventory", "read_orders"],
  encryptionSecret: "12345678901234567890123456789012",
  revenueOsPlanAmount: 9.99,
  revenueOsCurrency: "USD",
};

function makeSessionJwt(shop: string) {
  const now = Math.floor(Date.now() / 1000);
  const head = Buffer.from(JSON.stringify({ alg: "HS256" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({
      aud: baseConfig.apiKey,
      iss: `https://${shop}/admin`,
      dest: `https://${shop}`,
      nbf: now - 1,
      exp: now + 60,
    }),
  ).toString("base64url");
  const sig = createHmac("sha256", baseConfig.apiSecret)
    .update(`${head}.${payload}`)
    .digest("base64url");
  return `Bearer ${head}.${payload}.${sig}`;
}

async function withTempPrisma(fn: (db: PrismaClient) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "csr-token-life-"));
  const db = new PrismaClient({ datasourceUrl: `file:${join(dir, "life.db")}` });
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
  }
}

describe("Track D — Token lifecycle read-only mechanism verification", () => {
  it("distinguishes expiring offline tokens (with refreshToken) from legacy non-expiring offline tokens", async () => {
    const store = new MemorySessionStore(baseConfig.encryptionSecret);
    const expiringInstalledAt = "2026-10-16T18:09:16.863Z";
    const accessExp = "2026-10-16T19:09:15.863Z";
    const refreshExp = "2027-01-14T18:09:15.863Z";

    await store.save({
      shop: "expiring-merchant.myshopify.com",
      accessToken: "expiring_access_old",
      refreshToken: "valid_refresh_token",
      accessTokenExpiresAt: accessExp,
      refreshTokenExpiresAt: refreshExp,
      scope: "read_inventory,read_orders,read_products",
      installedAt: expiringInstalledAt,
    });
    await store.save({
      shop: "legacy-merchant.myshopify.com",
      accessToken: "legacy_non_expiring_access",
      scope: "read_products,read_inventory,read_orders",
      installedAt: "2026-07-17T15:54:49.721Z",
    });

    const expiring = await store.peek("expiring-merchant.myshopify.com");
    const legacy = await store.peek("legacy-merchant.myshopify.com");

    assert.ok(expiring?.refreshToken);
    assert.equal(expiring?.accessTokenExpiresAt, accessExp);
    assert.equal(expiring?.refreshTokenExpiresAt, refreshExp);
    assert.ok(Date.parse(expiring!.accessTokenExpiresAt!) < Date.parse("2026-12-25T00:00:00Z"));
    assert.ok(Date.parse(expiring!.refreshTokenExpiresAt!) > Date.parse("2026-12-25T00:00:00Z"));

    assert.equal(legacy?.refreshToken, undefined);
    assert.equal(legacy?.accessTokenExpiresAt, null);
    assert.equal(legacy?.refreshTokenExpiresAt, null);
  });

  it("uses lazy refresh: peek() never refreshes, load() refreshes once and preserves installedAt", async () => {
    await withTempPrisma(async (db) => {
      let refreshCalls = 0;
      const store = new PrismaSessionStore(
        db,
        baseConfig.encryptionSecret,
        async (_shop, refreshToken) => {
          refreshCalls += 1;
          assert.equal(refreshToken, "refresh_v1");
          return {
            accessToken: "access_v2",
            refreshToken: "refresh_v2",
            accessTokenExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
            refreshTokenExpiresAt: new Date(Date.now() + 90 * 86400_000).toISOString(),
            scope: "read_inventory,read_orders,read_products",
          };
        },
      );

      const installedAt = "2026-10-16T18:09:16.863Z";
      await store.save({
        shop: "eniola-fixture.myshopify.com",
        accessToken: "access_v1",
        refreshToken: "refresh_v1",
        accessTokenExpiresAt: "2026-10-16T19:09:15.863Z",
        refreshTokenExpiresAt: "2027-01-14T18:09:15.863Z",
        scope: "read_inventory,read_orders,read_products",
        installedAt,
      });

      const peeked = await store.peek("eniola-fixture.myshopify.com");
      assert.equal(peeked?.accessToken, "access_v1");
      assert.equal(refreshCalls, 0);

      const loaded = await Promise.all([
        store.load("eniola-fixture.myshopify.com"),
        store.load("eniola-fixture.myshopify.com"),
      ]);
      assert.equal(refreshCalls, 1);
      assert.equal(loaded[0]?.accessToken, "access_v2");
      assert.equal(loaded[1]?.accessToken, "access_v2");
      assert.equal(loaded[0]?.installedAt, installedAt);
    });
  });

  it("background tick() only touches CSR_PILOT_SHOPS — unrefreshed non-pilot updatedAt is NOT proof of failure", async () => {
    await withTempPrisma(async (db) => {
      const loadedShops: string[] = [];
      const store = new PrismaSessionStore(
        db,
        baseConfig.encryptionSecret,
        async (shop) => {
          loadedShops.push(shop);
          throw new ShopifyTokenError("token_refresh_required", 401);
        },
      );
      await store.save({
        shop: "non-pilot.myshopify.com",
        accessToken: "stale_access",
        refreshToken: "still_valid_refresh",
        accessTokenExpiresAt: "2026-10-16T19:09:15.863Z",
        refreshTokenExpiresAt: "2027-01-14T18:09:15.863Z",
        scope: "read_inventory,read_orders,read_products",
        installedAt: "2026-10-16T18:09:16.863Z",
      });

      await tick(db, store, (shop) => shop === "china-supply-radar-test.myshopify.com");
      assert.deepEqual(loadedShops, []);

      // Session row remains intact and installed.
      const stillStored = await store.peek("non-pilot.myshopify.com");
      assert.equal(stillStored?.isInstalled, true);
      assert.equal(stillStored?.accessToken, "stale_access");
    });
  });

  it("fails closed with 401 token_refresh_required when refresh fails without deleting the session", async () => {
    const store = new MemorySessionStore(baseConfig.encryptionSecret, async () => {
      throw new ShopifyTokenError("token_refresh_required", 401);
    });
    await store.save({
      shop: "expired-refresh.myshopify.com",
      accessToken: "expired_access",
      refreshToken: "expired_refresh",
      accessTokenExpiresAt: "2026-10-16T19:09:15.863Z",
      refreshTokenExpiresAt: "2026-10-20T19:09:15.863Z",
      scope: "read_products,read_orders",
      installedAt: "2026-10-16T18:09:16.863Z",
    });

    await assert.rejects(
      store.load("expired-refresh.myshopify.com"),
      (error: unknown) =>
        error instanceof ShopifyTokenError &&
        error.code === "token_refresh_required" &&
        error.status === 401,
    );
    const preserved = await store.peek("expired-refresh.myshopify.com");
    assert.equal(preserved?.isInstalled, true);
  });

  it("recovers seamlessly via token exchange when merchant reopens the embedded app with a fresh JWT", async () => {
    const originalFetch = globalThis.fetch;
    let exchangeCalls = 0;
    globalThis.fetch = async () => {
      exchangeCalls += 1;
      return Response.json({
        access_token: "recovered_access_token",
        refresh_token: "recovered_refresh_token",
        expires_in: 3600,
        refresh_token_expires_in: 7776000,
        scope: "read_inventory,read_orders,read_products",
      });
    };

    try {
      const store = new MemorySessionStore(baseConfig.encryptionSecret, async () => {
        throw new ShopifyTokenError("token_refresh_required", 401);
      });
      const installedAt = "2026-10-16T18:09:16.863Z";
      const shop = "reopen-recovery.myshopify.com";
      await store.save({
        shop,
        accessToken: "expired_access",
        refreshToken: "expired_refresh",
        accessTokenExpiresAt: "2026-10-16T19:09:15.863Z",
        refreshTokenExpiresAt: "2026-10-20T19:09:15.863Z",
        scope: "read_products,read_orders",
        installedAt,
      });

      const { session } = await authenticateShopRequest(
        shop,
        makeSessionJwt(shop),
        baseConfig,
        store,
      );
      assert.equal(exchangeCalls, 1);
      assert.equal(session.accessToken, "recovered_access_token");
      assert.equal(session.refreshToken, "recovered_refresh_token");
      assert.equal(session.installedAt, installedAt);
      assert.equal(session.isInstalled, true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
