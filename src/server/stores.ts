import type { AppConfig } from "./config.ts";
import { PrismaSessionStore, MemorySessionStore } from "./sessionStore.ts";
import { refreshShopifyOfflineAccessToken } from "./oauth.ts";
import { MemoryVariantSnapshotStore } from "./variantSnapshotStore.ts";
import { MemorySupplyChainStore } from "./memorySupplyChainStore.ts";
import { MemoryAiUsageStore, PrismaAiUsageStore } from "./ai/usageStore.ts";

export async function createStores(config: AppConfig) {
  if (process.env.SESSION_STORE === "memory") {
    const variantStore = new MemoryVariantSnapshotStore();
    const supplyChainStore = new MemorySupplyChainStore();
    const aiUsageStore = new MemoryAiUsageStore();

    return {
      sessionStore: new MemorySessionStore(
        config.encryptionSecret,
        (shop, refreshToken) => refreshShopifyOfflineAccessToken(shop, refreshToken, config),
      ),
      variantStore,
      supplyChainStore,
      aiUsageStore,
    };
  }

  const { PrismaClient } = await import("@prisma/client");
  const prisma = new PrismaClient();

  return {
    sessionStore: new PrismaSessionStore(
      prisma,
      config.encryptionSecret,
      (shop, refreshToken) => refreshShopifyOfflineAccessToken(shop, refreshToken, config),
    ),
    variantStore: prisma,
    supplyChainStore: prisma,
    aiUsageStore: new PrismaAiUsageStore(prisma),
  };
}
