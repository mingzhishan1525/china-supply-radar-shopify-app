import { withShopLifecycle } from "./shopLifecycle.ts";
import { verifyShopifyWebhookHmac } from "../security/shopifyHmac.ts";
import type { AppConfig } from "./config.ts";
import { trackGrowthEvent } from "./growthTracking.ts";
import { trackRevenueEvent } from "./revenueTracking.ts";
import type { SessionStore } from "./sessionStore.ts";

export type ShopDataCleanupStore = {
  shopSession?: DeleteManyModel;
  variantSnapshot?: DeleteManyModel;
  supplier?: DeleteManyModel;
  supplierMapping?: DeleteManyModel;
  salesVelocity?: DeleteManyModel;
  recommendation?: DeleteManyModel;
  syncRun?: DeleteManyModel;
  inventoryObservation?: DeleteManyModel;
  dailySkuSales?: DeleteManyModel;
  aiUsageLog?: DeleteManyModel;
};

type DeleteManyModel = {
  deleteMany(args: { where: { shop: string } }): Promise<{ count: number }>;
};

const WEBHOOK_AUTHENTICATION_ERROR_PREFIX = "Webhook authentication failed";

export function isWebhookAuthenticationError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }

  return error.message.startsWith(WEBHOOK_AUTHENTICATION_ERROR_PREFIX);
}

function getAuthenticatedShopDomain(
  rawBody: string,
  headers: Headers,
  apiSecret: string,
): string {
  const shopDomain = headers.get("x-shopify-shop-domain");
  const hmac = headers.get("x-shopify-hmac-sha256");

  if (!shopDomain) {
    throw new Error(`${WEBHOOK_AUTHENTICATION_ERROR_PREFIX}: missing shop domain`);
  }

  if (!verifyShopifyWebhookHmac(rawBody, hmac, apiSecret)) {
    throw new Error(`${WEBHOOK_AUTHENTICATION_ERROR_PREFIX}: invalid HMAC`);
  }

  return shopDomain;
}

export async function handleAppUninstalledWebhook(
  rawBody: string,
  headers: Headers,
  config: AppConfig,
  sessionStore: SessionStore,
  cleanupStores: ShopDataCleanupStore[] = [],
  trackEvent = trackGrowthEvent,
  trackRevenue = trackRevenueEvent,
): Promise<void> {
  const shopDomain = getAuthenticatedShopDomain(rawBody, headers, config.apiSecret);

  const cleaned = await withShopLifecycle(sessionStore, shopDomain, async () => {
    const session = sessionStore.peek ? await sessionStore.peek(shopDomain) : null;
    const triggeredAt = headers.get("x-shopify-triggered-at");
    // A delayed delivery from the previous installation must not erase the new one.
    if (session && triggeredAt && Date.parse(triggeredAt) < Date.parse(session.installedAt)) return false;
    await deleteShopDataForShop(shopDomain, sessionStore, cleanupStores);
    return true;
  });
  if (!cleaned) return;
  console.log(`[SECURITY] App uninstalled for shop: ${shopDomain}`);
  // Analytics is best-effort; it must never delay cleanup or webhook acknowledgement.
  void Promise.allSettled([trackEvent(config, {
    eventType: "SUBSCRIPTION_CANCEL",
    source: "shopify",
    shop: shopDomain,
    metadata: {
      trigger: "app_uninstalled_webhook",
    },
  }), trackRevenue(config, {
    eventType: "CHURN",
    shop: shopDomain,
    externalId: `churn:shopify:${shopDomain}:app_uninstalled`,
    metadata: {
      trigger: "app_uninstalled_webhook",
    },
  })]);
}

/**
 * GDPR Webhook: CUSTOMERS_DATA_REQUEST
 * Customers request access to their personal data
 * Our app does not store any customer personal data, so this is a no-op
 */
export async function handleCustomersDataRequestWebhook(
  rawBody: string,
  headers: Headers,
  config: AppConfig,
): Promise<void> {
  const shopDomain = getAuthenticatedShopDomain(rawBody, headers, config.apiSecret);

  console.log(`[SECURITY] Received CUSTOMERS_DATA_REQUEST for shop: ${shopDomain}`);
  console.log(`[INFO] No customer personal data stored, no action required`);
}

/**
 * GDPR Webhook: CUSTOMERS_REDACT
 * Customers request deletion of their personal data
 * Our app does not store any customer personal data, so this is a no-op
 */
export async function handleCustomersRedactWebhook(
  rawBody: string,
  headers: Headers,
  config: AppConfig,
): Promise<void> {
  const shopDomain = getAuthenticatedShopDomain(rawBody, headers, config.apiSecret);

  console.log(`[SECURITY] Received CUSTOMERS_REDACT for shop: ${shopDomain}`);
  console.log(`[INFO] No customer personal data stored, no action required`);
}

/**
 * GDPR Webhook: SHOP_REDACT
 * Shop owner requests deletion of all their store data
 * We delete all session and shop-specific data for this shop
 * Order-derived statistics are deleted with the rest of the shop data
 */
export async function handleShopRedactWebhook(
  rawBody: string,
  headers: Headers,
  config: AppConfig,
  sessionStore: SessionStore,
  cleanupStores: ShopDataCleanupStore[] = [],
): Promise<void> {
  const shopDomain = getAuthenticatedShopDomain(rawBody, headers, config.apiSecret);

  console.log(`[SECURITY] Received SHOP_REDACT for shop: ${shopDomain}`);
  console.log(`[INFO] Deleting all shop-specific session data for: ${shopDomain}`);
  
  await withShopLifecycle(sessionStore,shopDomain,()=>deleteShopDataForShop(shopDomain, sessionStore, cleanupStores));
  
  console.log(`[INFO] Shop data deletion completed for: ${shopDomain}`);
}

export async function deleteShopDataForShop(
  shopDomain: string,
  sessionStore: SessionStore,
  cleanupStores: ShopDataCleanupStore[] = [],
): Promise<void> {
  await sessionStore.deleteShopSessions(shopDomain);

  const models = cleanupStores.flatMap((store) => [
    store.variantSnapshot,
    store.supplierMapping,
    store.salesVelocity,
    store.recommendation,
    store.supplier,
    store.shopSession,
    store.aiUsageLog,store.syncRun,store.inventoryObservation,store.dailySkuSales,
  ]);

  await Promise.all(
    models
      .filter((model): model is DeleteManyModel => Boolean(model?.deleteMany))
      .map((model) => model.deleteMany({ where: { shop: shopDomain } })),
  );
}
