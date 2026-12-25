import type { PrismaClient } from "@prisma/client";
import { ShopifyAdminError } from "../shopify/adminClient.ts";
import { isTestShop } from "./activationEvents.ts";
import {
  OrdersSyncError,
  syncOrdersAndSalesVelocityForShop,
  type SyncOrdersResult,
} from "./ordersSync.ts";
import {
  ProductSyncError,
  syncProductsForShop,
  type SyncProductsResult,
  type VariantSnapshotPrismaClient,
} from "./productSync.ts";
import type { SessionStore } from "./sessionStore.ts";
import type { SupplyChainClient } from "./supplyChain.ts";
import { ShopifyTokenError } from "./tokenErrors.ts";

export type AutoOrderSyncSkipReason = "no_products" | "already_synced" | "cooldown";

export type AutoOrderSyncResult =
  | {
      skipped: true;
      autoTriggered: true;
      reason: AutoOrderSyncSkipReason;
      hasOrders: boolean;
      errorCode?: string | null;
      nextAttemptAt?: string | null;
      ordersScanned: number;
      variantsUpdated: number;
      windowDays: number;
    }
  | (SyncOrdersResult & {
      skipped: false;
      autoTriggered: true;
      hasOrders: boolean;
    });

export type OrderSyncStatusSummary = {
  hasReadOrdersScope: boolean;
  lastOrderSyncStatus: string;
  lastOrderSyncAt: string | null;
  lastOrderCount: number | null;
  lastOrderError: string | null;
  nextAttemptAt: string | null;
  lastProductSyncStatus: string;
  lastProductSyncAt: string | null;
  lastProductCount: number | null;
  lastProductError: string | null;
};

export type SyncRunTraceItem = {
  id: string;
  shop: string;
  trigger: string;
  status: string;
  startedAt: string;
  finishedAt: string | null;
  productCount: number;
  orderCount: number;
  errorCode: string | null;
  nextAttemptAt: string | null;
  isTest: boolean;
  dataCategory: "test" | "production";
};

type CooldownEntry = {
  errorCode: string;
  nextAttemptAtMs: number;
  failedAtMs: number;
  failures: number;
};

const inflightProductSyncs = new Map<string, Promise<SyncProductsResult>>();
const inflightOrderSyncs = new Map<string, Promise<AutoOrderSyncResult | SyncOrdersResult>>();
const memoryAutoOrderSuccess = new Map<string, { at: string; orderCount: number }>();
const memoryOrderCooldowns = new Map<string, CooldownEntry>();
const memoryProductSyncStatus = new Map<
  string,
  { status: string; at: string; productCount: number | null; errorCode: string | null }
>();

export function resetSyncCoordinatorStateForTest() {
  inflightProductSyncs.clear();
  inflightOrderSyncs.clear();
  memoryAutoOrderSuccess.clear();
  memoryOrderCooldowns.clear();
  memoryProductSyncStatus.clear();
}

export async function runCoordinatedProductSync(
  shop: string,
  deps: {
    sessionStore: SessionStore;
    prisma: VariantSnapshotPrismaClient;
    coreDb?: PrismaClient;
    trigger?: "auto_products" | "manual_products";
    now?: Date;
  },
): Promise<SyncProductsResult> {
  const existing = inflightProductSyncs.get(shop);
  if (existing) return existing;

  const task = executeCoordinatedProductSync(shop, deps).finally(() => {
    inflightProductSyncs.delete(shop);
  });
  inflightProductSyncs.set(shop, task);
  return task;
}

async function executeCoordinatedProductSync(
  shop: string,
  deps: {
    sessionStore: SessionStore;
    prisma: VariantSnapshotPrismaClient;
    coreDb?: PrismaClient;
    trigger?: "auto_products" | "manual_products";
    now?: Date;
  },
): Promise<SyncProductsResult> {
  const trigger = deps.trigger ?? "manual_products";
  const now = deps.now || new Date();
  const runRecord = deps.coreDb
    ? await deps.coreDb.syncRun.create({
        data: {
          shop,
          trigger,
          startedAt: now,
          status: "RUNNING",
        },
      })
    : null;

  try {
    const result = await syncProductsForShop(shop, {
      sessionStore: deps.sessionStore,
      prisma: deps.prisma,
      now,
    });
    const finishedAt = new Date();
    if (deps.coreDb && runRecord) {
      await deps.coreDb.syncRun.update({
        where: { id: runRecord.id },
        data: {
          status: "SUCCESS",
          finishedAt,
          productCount: result.syncedCount,
        },
      });
    } else {
      memoryProductSyncStatus.set(shop, {
        status: "SUCCESS",
        at: finishedAt.toISOString(),
        productCount: result.syncedCount,
        errorCode: null,
      });
    }
    return result;
  } catch (error) {
    const errorCode = extractSyncErrorCode(error);
    const finishedAt = new Date();
    if (deps.coreDb && runRecord) {
      await deps.coreDb.syncRun.update({
        where: { id: runRecord.id },
        data: {
          status: "FAILED",
          finishedAt,
          errorCode,
          ...(error instanceof ProductSyncError ? { productCount: error.syncedCount } : {}),
        },
      });
    } else {
      memoryProductSyncStatus.set(shop, {
        status: "FAILED",
        at: finishedAt.toISOString(),
        productCount: error instanceof ProductSyncError ? error.syncedCount : null,
        errorCode,
      });
    }
    throw error;
  }
}

export async function runAutoOrderSyncForShop(
  shop: string,
  deps: {
    sessionStore: SessionStore;
    supplyChain: SupplyChainClient;
    coreDb?: PrismaClient;
    windowDays?: number;
    now?: Date;
  },
): Promise<AutoOrderSyncResult> {
  const existing = inflightOrderSyncs.get(shop);
  if (existing) {
    const shared = await existing;
    if ("skipped" in shared) {
      return shared;
    }
    return {
      ...shared,
      skipped: false,
      autoTriggered: true,
      hasOrders: shared.ordersScanned > 0,
    };
  }

  const task = executeAutoOrderSync(shop, deps).finally(() => {
    inflightOrderSyncs.delete(shop);
  });
  inflightOrderSyncs.set(shop, task);
  return task;
}

export async function runManualOrderSyncForShop(
  shop: string,
  deps: {
    sessionStore: SessionStore;
    supplyChain: SupplyChainClient;
    coreDb?: PrismaClient;
    windowDays: number;
    now?: Date;
  },
): Promise<SyncOrdersResult> {
  const existing = inflightOrderSyncs.get(shop);
  if (existing) {
    const shared = await existing;
    if (!("skipped" in shared) || !shared.skipped) {
      return shared as SyncOrdersResult;
    }
  }

  const task = executeManualOrderSync(shop, deps).finally(() => {
    inflightOrderSyncs.delete(shop);
  });
  inflightOrderSyncs.set(shop, task);
  return task;
}

async function executeAutoOrderSync(
  shop: string,
  deps: {
    sessionStore: SessionStore;
    supplyChain: SupplyChainClient;
    coreDb?: PrismaClient;
    windowDays?: number;
    now?: Date;
  },
): Promise<AutoOrderSyncResult> {
  const windowDays = deps.windowDays ?? 30;
  const now = deps.now || new Date();
  const session = await deps.sessionStore.load(shop);

  if (!session?.isInstalled) {
    throw new ShopifyAdminError("shop_not_installed", `Shop ${shop} is not installed`, 403);
  }

  const scopes = session.scope.split(",").map((s) => s.trim());
  if (!scopes.includes("read_orders")) {
    throw new OrdersSyncError(
      "missing_read_orders_scope",
      "read_orders scope is required. Reinstall or reconnect the app after granting read_orders.",
      403,
    );
  }

  // Never consume Shopify Orders API when no product variants have been synced yet.
  const variants = await deps.supplyChain.variantSnapshot.findMany({ where: { shop } });
  if (variants.length === 0) {
    return {
      skipped: true,
      autoTriggered: true,
      reason: "no_products",
      hasOrders: false,
      ordersScanned: 0,
      variantsUpdated: 0,
      windowDays,
    };
  }

  // Idempotency: if valid 30-day velocity rows or a successful auto order sync already exist, skip.
  const velocities = await deps.supplyChain.salesVelocity.findMany({ where: { shop } });
  const hasVelocity = velocities.some((row) => row.windowDays === windowDays);
  if (hasVelocity) {
    return {
      skipped: true,
      autoTriggered: true,
      reason: "already_synced",
      hasOrders: velocities.some((row) => row.windowDays === windowDays && row.unitsSold > 0),
      ordersScanned: 0,
      variantsUpdated: 0,
      windowDays,
    };
  }

  if (deps.coreDb) {
    const priorSuccess = await deps.coreDb.syncRun.findFirst({
      where: { shop, trigger: "auto_orders", status: "SUCCESS" },
      orderBy: { startedAt: "desc" },
    });
    if (priorSuccess) {
      return {
        skipped: true,
        autoTriggered: true,
        reason: "already_synced",
        hasOrders: priorSuccess.orderCount > 0,
        ordersScanned: priorSuccess.orderCount,
        variantsUpdated: 0,
        windowDays,
      };
    }

    const latestFailed = await deps.coreDb.syncRun.findFirst({
      where: { shop, trigger: "auto_orders", status: "FAILED" },
      orderBy: { startedAt: "desc" },
    });
    if (latestFailed?.nextAttemptAt && latestFailed.nextAttemptAt.getTime() > now.getTime()) {
      return {
        skipped: true,
        autoTriggered: true,
        reason: "cooldown",
        hasOrders: false,
        errorCode: latestFailed.errorCode,
        nextAttemptAt: latestFailed.nextAttemptAt.toISOString(),
        ordersScanned: 0,
        variantsUpdated: 0,
        windowDays,
      };
    }
  } else {
    const memSuccess = memoryAutoOrderSuccess.get(shop);
    if (memSuccess) {
      return {
        skipped: true,
        autoTriggered: true,
        reason: "already_synced",
        hasOrders: memSuccess.orderCount > 0,
        ordersScanned: memSuccess.orderCount,
        variantsUpdated: 0,
        windowDays,
      };
    }

    const memCooldown = memoryOrderCooldowns.get(shop);
    if (memCooldown && memCooldown.nextAttemptAtMs > now.getTime()) {
      return {
        skipped: true,
        autoTriggered: true,
        reason: "cooldown",
        hasOrders: false,
        errorCode: memCooldown.errorCode,
        nextAttemptAt: new Date(memCooldown.nextAttemptAtMs).toISOString(),
        ordersScanned: 0,
        variantsUpdated: 0,
        windowDays,
      };
    }
  }

  const runRecord = deps.coreDb
    ? await deps.coreDb.syncRun.create({
        data: {
          shop,
          trigger: "auto_orders",
          startedAt: now,
          status: "RUNNING",
          productCount: variants.length,
        },
      })
    : null;

  try {
    const result = await syncOrdersAndSalesVelocityForShop(shop, {
      sessionStore: deps.sessionStore,
      prisma: deps.supplyChain,
      windowDays,
      now,
    });

    const finishedAt = new Date();
    if (deps.coreDb && runRecord) {
      await deps.coreDb.syncRun.update({
        where: { id: runRecord.id },
        data: {
          status: "SUCCESS",
          finishedAt,
          orderCount: result.ordersScanned,
          productCount: variants.length,
          fromDate: result.calculatedFrom.slice(0, 10),
        },
      });
    } else {
      memoryAutoOrderSuccess.set(shop, {
        at: finishedAt.toISOString(),
        orderCount: result.ordersScanned,
      });
      memoryOrderCooldowns.delete(shop);
    }

    return {
      ...result,
      skipped: false,
      autoTriggered: true,
      hasOrders: result.ordersScanned > 0,
    };
  } catch (error) {
    const errorCode = extractSyncErrorCode(error);
    const retryAfterMs = error instanceof ShopifyAdminError ? error.retryAfterMs || 0 : 0;
    const failures = await countRecentFailures(shop, "auto_orders", deps.coreDb, now);
    const backoffMs = Math.max(
      Math.min(60 * 60 * 1000, 5 * 60 * 1000 * 2 ** Math.min(failures, 4)),
      retryAfterMs,
    );
    const nextAttemptAt = new Date(now.getTime() + backoffMs);

    if (deps.coreDb && runRecord) {
      await deps.coreDb.syncRun.update({
        where: { id: runRecord.id },
        data: {
          status: "FAILED",
          finishedAt: new Date(),
          errorCode,
          nextAttemptAt,
        },
      });
    } else {
      memoryOrderCooldowns.set(shop, {
        errorCode,
        nextAttemptAtMs: nextAttemptAt.getTime(),
        failedAtMs: now.getTime(),
        failures: failures + 1,
      });
    }

    throw error;
  }
}

async function executeManualOrderSync(
  shop: string,
  deps: {
    sessionStore: SessionStore;
    supplyChain: SupplyChainClient;
    coreDb?: PrismaClient;
    windowDays: number;
    now?: Date;
  },
): Promise<SyncOrdersResult> {
  const now = deps.now || new Date();
  const variants = await deps.supplyChain.variantSnapshot.findMany({ where: { shop } });
  const runRecord = deps.coreDb
    ? await deps.coreDb.syncRun.create({
        data: {
          shop,
          trigger: "manual_orders",
          startedAt: now,
          status: "RUNNING",
          productCount: variants.length,
        },
      })
    : null;

  try {
    const result = await syncOrdersAndSalesVelocityForShop(shop, {
      sessionStore: deps.sessionStore,
      prisma: deps.supplyChain,
      windowDays: deps.windowDays,
      now,
    });
    if (deps.coreDb && runRecord) {
      await deps.coreDb.syncRun.update({
        where: { id: runRecord.id },
        data: {
          status: "SUCCESS",
          finishedAt: new Date(),
          orderCount: result.ordersScanned,
          productCount: variants.length,
          fromDate: result.calculatedFrom.slice(0, 10),
        },
      });
    } else {
      memoryAutoOrderSuccess.set(shop, {
        at: new Date().toISOString(),
        orderCount: result.ordersScanned,
      });
      memoryOrderCooldowns.delete(shop);
    }
    return result;
  } catch (error) {
    if (deps.coreDb && runRecord) {
      const errorCode = extractSyncErrorCode(error);
      await deps.coreDb.syncRun.update({
        where: { id: runRecord.id },
        data: {
          status: "FAILED",
          finishedAt: new Date(),
          errorCode,
        },
      });
    }
    throw error;
  }
}

export async function getProductSyncStatusForShop(
  shop: string,
  coreDb?: PrismaClient,
): Promise<{
  lastProductSyncStatus: string;
  lastProductSyncAt: string | null;
  lastProductCount: number | null;
  lastProductError: string | null;
}> {
  if (coreDb) {
    const last = await coreDb.syncRun.findFirst({
      where: { shop, trigger: { in: ["auto_products", "manual_products"] } },
      orderBy: { startedAt: "desc" },
    });
    return {
      lastProductSyncStatus: last?.status ?? "NEVER",
      lastProductSyncAt: last?.finishedAt?.toISOString() ?? null,
      lastProductCount: last?.status === "SUCCESS" ? last.productCount : null,
      lastProductError: last?.status === "FAILED" ? last.errorCode ?? "sync_failed" : null,
    };
  }
  const mem = memoryProductSyncStatus.get(shop);
  return {
    lastProductSyncStatus: mem?.status ?? "NEVER",
    lastProductSyncAt: mem?.at ?? null,
    lastProductCount: mem?.status === "SUCCESS" ? mem.productCount : null,
    lastProductError: mem?.status === "FAILED" ? mem.errorCode : null,
  };
}

export async function listSyncRunsForShop(
  shop: string,
  coreDb?: PrismaClient,
): Promise<SyncRunTraceItem[]> {
  if (!coreDb) return [];
  const rows = await coreDb.syncRun.findMany({
    where: { shop },
    orderBy: { startedAt: "desc" },
    take: 50,
  });
  const testFlag = isTestShop(shop);
  return rows.map((row) => ({
    id: row.id,
    shop: row.shop,
    trigger: row.trigger,
    status: row.status,
    startedAt: row.startedAt.toISOString(),
    finishedAt: row.finishedAt ? row.finishedAt.toISOString() : null,
    productCount: row.productCount,
    orderCount: row.orderCount,
    errorCode: row.errorCode ?? null,
    nextAttemptAt: row.nextAttemptAt ? row.nextAttemptAt.toISOString() : null,
    isTest: testFlag,
    dataCategory: testFlag ? "test" : "production",
  }));
}

export async function getOrderSyncStatusForShop(
  shop: string,
  scope: string,
  coreDb?: PrismaClient,
): Promise<OrderSyncStatusSummary> {
  const hasReadOrdersScope = scope.split(",").map((s) => s.trim()).includes("read_orders");
  const productStatus = await getProductSyncStatusForShop(shop, coreDb);
  if (coreDb) {
    const last = await coreDb.syncRun.findFirst({
      where: { shop, trigger: { in: ["auto_orders", "manual_orders"] } },
      orderBy: { startedAt: "desc" },
    });
    return {
      hasReadOrdersScope,
      lastOrderSyncStatus: last?.status ?? "NEVER",
      lastOrderSyncAt: last?.finishedAt?.toISOString() ?? null,
      lastOrderCount: last?.status === "SUCCESS" ? last.orderCount : null,
      lastOrderError: last?.status === "FAILED" ? last.errorCode ?? "sync_failed" : null,
      nextAttemptAt: last?.nextAttemptAt?.toISOString() ?? null,
      ...productStatus,
    };
  }

  const memSuccess = memoryAutoOrderSuccess.get(shop);
  const memCooldown = memoryOrderCooldowns.get(shop);
  if (memCooldown && (!memSuccess || memCooldown.failedAtMs > Date.parse(memSuccess.at))) {
    return {
      hasReadOrdersScope,
      lastOrderSyncStatus: "FAILED",
      lastOrderSyncAt: new Date(memCooldown.failedAtMs).toISOString(),
      lastOrderCount: null,
      lastOrderError: memCooldown.errorCode,
      nextAttemptAt: new Date(memCooldown.nextAttemptAtMs).toISOString(),
      ...productStatus,
    };
  }
  if (memSuccess) {
    return {
      hasReadOrdersScope,
      lastOrderSyncStatus: "SUCCESS",
      lastOrderSyncAt: memSuccess.at,
      lastOrderCount: memSuccess.orderCount,
      lastOrderError: null,
      nextAttemptAt: null,
      ...productStatus,
    };
  }
  return {
    hasReadOrdersScope,
    lastOrderSyncStatus: "NEVER",
    lastOrderSyncAt: null,
    lastOrderCount: null,
    lastOrderError: null,
    nextAttemptAt: null,
    ...productStatus,
  };
}

async function countRecentFailures(
  shop: string,
  trigger: string,
  coreDb: PrismaClient | undefined,
  now: Date,
): Promise<number> {
  if (coreDb) {
    return coreDb.syncRun.count({
      where: {
        shop,
        trigger,
        status: "FAILED",
        startedAt: { gt: new Date(now.getTime() - 24 * 60 * 60 * 1000) },
      },
    });
  }
  return memoryOrderCooldowns.get(shop)?.failures ?? 0;
}

function extractSyncErrorCode(error: unknown): string {
  if (error instanceof ProductSyncError) return error.code;
  if (error instanceof OrdersSyncError) return error.code;
  if (error instanceof ShopifyAdminError) return error.code;
  if (error instanceof ShopifyTokenError) return error.code;
  return "sync_incomplete";
}
