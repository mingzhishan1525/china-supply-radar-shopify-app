import type { PrismaClient } from "@prisma/client";
import type { ShopSession } from "./sessionStore.ts";

export type ActivationEventName =
  | "app_opened"
  | "product_sync_completed"
  | "order_sync_completed"
  | "lead_time_configured"
  | "first_recommendation_generated"
  | "activation_completed";

export type AppEventRecord = {
  id: string;
  shopId: string;
  shopDomain?: string;
  eventName: string;
  entityType: string | null;
  entityId: string | null;
  dedupeKey: string | null;
  isTest: boolean;
  metadataJson: string | null;
  createdAt: Date | string;
};

export type RecordActivationEventInput = {
  session: Pick<ShopSession, "shop" | "scope" | "installedAt">;
  eventName: ActivationEventName;
  dedupeKey: string;
  entityType?: string | null;
  entityId?: string | null;
  metadata?: Record<string, unknown>;
  isTest?: boolean;
  now?: Date;
};

export type RecordActivationEventResult = {
  event: AppEventRecord;
  deduplicated: boolean;
  isTest: boolean;
};

export interface ActivationEventStore {
  ensureShop(session: Pick<ShopSession, "shop" | "scope" | "installedAt">): Promise<{ id: string; shopDomain: string }>;
  record(input: RecordActivationEventInput): Promise<RecordActivationEventResult>;
  listForShop(shop: string, options?: { excludeTest?: boolean }): Promise<AppEventRecord[]>;
}

const KNOWN_TEST_SHOPS = new Set([
  "china-supply-radar-test.myshopify.com",
]);

function envShopSet(raw: string | undefined): Set<string> {
  if (!raw) return new Set();
  return new Set(
    raw
      .split(",")
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean),
  );
}

export function isTestShop(shop: string, explicitTest?: boolean): boolean {
  if (explicitTest === true) return true;
  const normalized = shop.trim().toLowerCase();
  if (!normalized) return true;
  if (KNOWN_TEST_SHOPS.has(normalized)) return true;
  if (/^app-review-[a-z0-9-]+\.myshopify\.com$/i.test(normalized)) return true;
  if (/\.invalid$/i.test(normalized)) return true;

  for (const list of [
    process.env.CSR_PILOT_SHOPS,
    process.env.CSR_INTERNAL_SHOPS,
    process.env.CSR_TEST_SHOPS,
  ]) {
    if (envShopSet(list).has(normalized)) return true;
  }
  return false;
}

export function buildAppOpenedDedupeKey(installedAt: string, now = new Date()): string {
  const bucket30m = Math.floor(now.getTime() / (30 * 60 * 1000));
  return `app_opened:${installedAt}:${bucket30m}`;
}

export function buildSyncCompletedDedupeKey(
  eventName: "product_sync_completed" | "order_sync_completed",
  installedAt: string,
  trigger: "auto" | "manual",
  now = new Date(),
): string {
  if (trigger === "auto") {
    return `${eventName}:${installedAt}:auto`;
  }
  const bucket5m = Math.floor(now.getTime() / (5 * 60 * 1000));
  return `${eventName}:${installedAt}:manual:${bucket5m}`;
}

export function buildLeadTimeConfiguredDedupeKey(
  installedAt: string,
  supplierId: string,
  leadTimeDays: number,
  variantIds: string[],
): string {
  const signature = [...new Set(variantIds)].sort().join(",");
  return `lead_time_configured:${installedAt}:${supplierId}:${leadTimeDays}:${signature}`;
}

export function buildOncePerInstallDedupeKey(
  eventName: "first_recommendation_generated" | "activation_completed",
  installedAt: string,
): string {
  return `${eventName}:${installedAt}`;
}

function sanitizeMetadata(metadata: Record<string, unknown> | undefined): string | null {
  if (!metadata) return null;
  const serialized = JSON.stringify(metadata);
  return serialized.length > 4000 ? serialized.slice(0, 4000) : serialized;
}

export async function ensureShopRecord(
  db: PrismaClient,
  session: Pick<ShopSession, "shop" | "scope" | "installedAt">,
): Promise<{ id: string; shopDomain: string }> {
  const installedAt = new Date(session.installedAt);
  const validInstalledAt = Number.isNaN(installedAt.getTime()) ? new Date() : installedAt;
  const row = await db.shop.upsert({
    where: { shopDomain: session.shop },
    create: {
      shopDomain: session.shop,
      // Keep ShopSession as the single encrypted credential source of truth.
      accessTokenEncrypted: null,
      scopes: session.scope,
      installedAt: validInstalledAt,
      uninstalledAt: null,
    },
    update: {
      scopes: session.scope,
      installedAt: validInstalledAt,
      uninstalledAt: null,
    },
    select: { id: true, shopDomain: true },
  });
  return row;
}

export class PrismaActivationEventStore implements ActivationEventStore {
  private readonly db: PrismaClient;

  constructor(db: PrismaClient) {
    this.db = db;
  }

  async ensureShop(session: Pick<ShopSession, "shop" | "scope" | "installedAt">) {
    return ensureShopRecord(this.db, session);
  }

  async record(input: RecordActivationEventInput): Promise<RecordActivationEventResult> {
    const shop = await this.ensureShop(input.session);
    const testFlag = isTestShop(input.session.shop, input.isTest);
    const metadataJson = sanitizeMetadata(input.metadata);
    const createdAt = input.now || new Date();

    const existing = await this.db.appEvent.findUnique({
      where: {
        shopId_dedupeKey: {
          shopId: shop.id,
          dedupeKey: input.dedupeKey,
        },
      },
    });

    if (existing) {
      return {
        event: { ...existing, shopDomain: shop.shopDomain },
        deduplicated: true,
        isTest: existing.isTest,
      };
    }

    try {
      const created = await this.db.appEvent.create({
        data: {
          shopId: shop.id,
          eventName: input.eventName,
          entityType: input.entityType ?? null,
          entityId: input.entityId ?? null,
          dedupeKey: input.dedupeKey,
          isTest: testFlag,
          metadataJson,
          createdAt,
        },
      });
      return {
        event: { ...created, shopDomain: shop.shopDomain },
        deduplicated: false,
        isTest: testFlag,
      };
    } catch (error) {
      if ((error as { code?: string }).code === "P2002") {
        const winner = await this.db.appEvent.findUnique({
          where: {
            shopId_dedupeKey: {
              shopId: shop.id,
              dedupeKey: input.dedupeKey,
            },
          },
        });
        if (winner) {
          return {
            event: { ...winner, shopDomain: shop.shopDomain },
            deduplicated: true,
            isTest: winner.isTest,
          };
        }
      }
      throw error;
    }
  }

  async listForShop(
    shopDomain: string,
    options: { excludeTest?: boolean } = {},
  ): Promise<AppEventRecord[]> {
    const shop = await this.db.shop.findUnique({
      where: { shopDomain },
      select: { id: true, shopDomain: true },
    });
    if (!shop) return [];
    const rows = await this.db.appEvent.findMany({
      where: {
        shopId: shop.id,
        ...(options.excludeTest ? { isTest: false } : {}),
      },
      orderBy: [{ createdAt: "asc" }],
    });
    return rows.map((row) => ({ ...row, shopDomain: shop.shopDomain }));
  }
}

export class MemoryActivationEventStore implements ActivationEventStore {
  private readonly shops = new Map<string, { id: string; shopDomain: string; scopes: string; installedAt: string }>();
  private readonly events = new Map<string, AppEventRecord>();
  private seq = 0;

  async ensureShop(session: Pick<ShopSession, "shop" | "scope" | "installedAt">) {
    const existing = this.shops.get(session.shop);
    if (existing) {
      existing.scopes = session.scope;
      existing.installedAt = session.installedAt;
      return { id: existing.id, shopDomain: existing.shopDomain };
    }
    const created = {
      id: `shop_${++this.seq}`,
      shopDomain: session.shop,
      scopes: session.scope,
      installedAt: session.installedAt,
    };
    this.shops.set(session.shop, created);
    return { id: created.id, shopDomain: created.shopDomain };
  }

  async record(input: RecordActivationEventInput): Promise<RecordActivationEventResult> {
    const shop = await this.ensureShop(input.session);
    const key = `${shop.id}::${input.dedupeKey}`;
    const existing = this.events.get(key);
    if (existing) {
      return { event: existing, deduplicated: true, isTest: existing.isTest };
    }
    const testFlag = isTestShop(input.session.shop, input.isTest);
    const event: AppEventRecord = {
      id: `evt_${++this.seq}`,
      shopId: shop.id,
      shopDomain: shop.shopDomain,
      eventName: input.eventName,
      entityType: input.entityType ?? null,
      entityId: input.entityId ?? null,
      dedupeKey: input.dedupeKey,
      isTest: testFlag,
      metadataJson: sanitizeMetadata(input.metadata),
      createdAt: (input.now || new Date()).toISOString(),
    };
    this.events.set(key, event);
    return { event, deduplicated: false, isTest: testFlag };
  }

  async listForShop(
    shopDomain: string,
    options: { excludeTest?: boolean } = {},
  ): Promise<AppEventRecord[]> {
    const shop = this.shops.get(shopDomain);
    if (!shop) return [];
    return Array.from(this.events.values()).filter(
      (event) =>
        event.shopId === shop.id &&
        (!options.excludeTest || !event.isTest),
    );
  }

  deleteShop(shopDomain: string): void {
    const shop = this.shops.get(shopDomain);
    if (!shop) return;
    this.shops.delete(shopDomain);
    for (const [key, event] of this.events.entries()) {
      if (event.shopId === shop.id) {
        this.events.delete(key);
      }
    }
  }
}

export async function recordActivationEventSafely(
  store: ActivationEventStore | undefined,
  input: RecordActivationEventInput,
): Promise<RecordActivationEventResult | null> {
  if (!store) return null;
  try {
    return await store.record(input);
  } catch (error) {
    console.warn("[activation-events] failed to record event", {
      eventName: input.eventName,
      error: error instanceof Error ? error.name : "unknown",
    });
    return null;
  }
}
