import { withShopLifecycle } from "./shopLifecycle.ts";
import { isGiftCardVariant } from "./supplyChain.ts";
import { ShopifyAdminError } from "../shopify/adminClient.ts";
import { authenticateShopRequest } from "./requestAuth.ts";
import { ShopifyTokenError } from "./tokenErrors.ts";
import {
  BillingConfigurationError,
  SubscriptionRequestError,
  cancelProSubscription,
  createSubscriptionApprovalUrl,
  getBillingStatusForShop,
  normalizeRequestedPlanCode,
  PAID_PLANS,
} from "./billing.ts";
import type { AppConfig } from "./config.ts";
import {
  ProductSyncError,
  listVariantSnapshotsForShop,
  syncProductsForShop,
  type VariantSnapshotPrismaClient,
} from "./productSync.ts";
import {
  listSalesVelocityForShop,
  OrdersSyncError,
  parseWindowDays,
  syncOrdersAndSalesVelocityForShop,
} from "./ordersSync.ts";
import type { SessionStore } from "./sessionStore.ts";
import { entitlementsFromBilling, type Entitlements } from "./entitlements.ts";
import type { BillingStatus } from "./billing.ts";
import {
  AiCopilotError,
  getAiUsageSummaryForShop,
  runAiInventoryCopilot,
  type AiCopilotDeps,
} from "./ai/inventoryCopilot.ts";
import { MemoryAiUsageStore, type AiUsageStore } from "./ai/usageStore.ts";
import { measure } from "./growthIntake.ts";
import { trackGrowthEvent } from "./growthTracking.ts";
import { trackRevenueEvent } from "./revenueTracking.ts";
import {
  createExtensionLinkCode,
  ExtensionLinkCodeError,
  verifyExtensionLinkCode,
} from "./extensionBridge.ts";
import {
  createSupplier,
  deleteSupplierMapping,
  generateRecommendationsForShop,
  listRecommendations,
  listReorderQueue,
  listSupplierMappings,
  listSuppliers,
  softDeleteSupplier,
  SupplyChainError,
  type SupplyChainClient,
  updateSupplier,
  updateSupplierMapping,
  upsertSupplierMapping,
} from "./supplyChain.ts";

export type ApiResponse = {
  status: number;
  body: unknown;
};

import {
  buildAppOpenedDedupeKey,
  buildLeadTimeConfiguredDedupeKey,
  buildOncePerInstallDedupeKey,
  buildSyncCompletedDedupeKey,
  PrismaActivationEventStore,
  recordActivationEventSafely,
  type ActivationEventStore,
} from "./activationEvents.ts";
import {
  getOrderSyncStatusForShop,
  listSyncRunsForShop,
  runAutoOrderSyncForShop,
  runCoordinatedProductSync,
  runManualOrderSyncForShop,
} from "./syncCoordinator.ts";
import {compareObserved} from "./observed.ts"
import {transactKit,KitError} from "./supplierKit.ts";
import {runSync,syncStatus,pilot} from "./coreSync.ts";
import type {PrismaClient} from "@prisma/client";
export type ApiDeps = {
  coreDb?:PrismaClient;
  activationEvents?: ActivationEventStore;
  sessionStore: SessionStore;
  prisma: VariantSnapshotPrismaClient;
  supplyChain: SupplyChainClient;
  aiUsageStore?: AiUsageStore;
  aiCompletionRunner?: AiCopilotDeps["completionRunner"];
  config?: AppConfig;
  authorizationHeader?: string | null;
  billingStatusResolver?: (shop: string, store: SessionStore) => Promise<BillingStatus>;
};

const fallbackMemoryAiUsageStore = new MemoryAiUsageStore();

function resolveActivationEventStore(deps: ApiDeps): ActivationEventStore | undefined {
  if (deps.activationEvents) return deps.activationEvents;
  if (deps.coreDb) return new PrismaActivationEventStore(deps.coreDb);
  return undefined;
}

export async function handleApiRequest(
  method: string,
  path: string,
  query: URLSearchParams,
  deps: ApiDeps,
  body: unknown = {},
): Promise<ApiResponse> {
  try {
    if (method === "GET" && path === "/api/extension/entitlement") {
      if (!deps.config) {
        throw new ApiError("missing_config", "Extension bridge requires app configuration", 500);
      }
      const code = query.get("code");

      if (!code) {
        throw new ApiError("missing_link_code", "Missing extension connection code", 400);
      }

      const payload = verifyExtensionLinkCode(code, deps.config.encryptionSecret);
      const billing = await resolveBillingStatus(payload.shop, deps);

      return {
        status: 200,
        body: {
          plan: billing.subscribed ? "PRO" : "FREE",
          subscribed: billing.subscribed,
          checkedAt: new Date().toISOString(),
          codeExpiresAt: new Date(payload.exp * 1000).toISOString(),
        },
      };
    }

    if(deps.coreDb&&["/api/core/supplier-kit","/api/core/observed"].includes(path)&&method==="POST"){
      const session=await requireInstalledShop(query,deps)
      if(!pilot(session.shop))throw new ApiError("pilot","Pilot unavailable",403)
      const ent=await getEntitlements(session.shop,deps)
      const allowed=await allowedVariantIdsForPlan(session.shop,ent,deps)
      if(path==="/api/core/observed")return {status:200,body:await compareObserved(deps.coreDb,deps.sessionStore,session.shop,body as Parameters<typeof compareObserved>[3],allowed)}
      return {status:200,body:await transactKit(deps.coreDb,session.shop,session.installedAt,body as Parameters<typeof transactKit>[3],{...ent,allowed})}
    }
    if(deps.coreDb&&path==="/api/core/status"&&method==="GET"){
      const session=await requireInstalledShop(query,deps)
      const {shop}=session
      if(pilot(shop))return {status:200,body:{enabled:true,...await syncStatus(deps.coreDb,shop)}}
      const velocity=await deps.coreDb.salesVelocity.findFirst({where:{shop,windowDays:30},orderBy:{calculatedTo:"asc"}})
      const product=await deps.coreDb.variantSnapshot.findFirst({where:{shop},orderBy:{syncedAt:"asc"}})
      const asOf=velocity&&product?new Date(Math.min(+product.syncedAt,+velocity.calculatedTo)):null
      const orderSync=await getOrderSyncStatusForShop(shop,session.scope,deps.coreDb)
      return {status:200,body:{enabled:false,state:"MANUAL",asOf,stale:!asOf||Date.now()-+asOf>36*3600000,...orderSync}}
    }
    if(path==="/api/core/status"&&method==="GET"){
      const session=await requireInstalledShop(query,deps)
      const orderSync=await getOrderSyncStatusForShop(session.shop,session.scope,deps.coreDb)
      const velocities=await listSalesVelocityForShop(session.shop,deps.supplyChain)
      const products=await listVariantSnapshotsForShop(session.shop,deps.prisma)
      const latestVel=velocities.filter(v=>v.windowDays===30).map(v=>Date.parse(String(v.calculatedTo))).sort((a,b)=>a-b)[0]
      const latestProd=products.map(p=>p.syncedAt?Date.parse(String(p.syncedAt)):NaN).filter(Number.isFinite).sort((a,b)=>a-b)[0]
      const asOf=latestVel&&latestProd?new Date(Math.min(latestVel,latestProd)).toISOString():null
      return {status:200,body:{enabled:false,state:"MANUAL",asOf,stale:!asOf||Date.now()-Date.parse(asOf)>36*3600000,...orderSync}}
    }
    if (method === "POST" && path === "/api/app-events/opened") {
      const session = await requireInstalledShop(query, deps);
      const activationStore = resolveActivationEventStore(deps);
      const input = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
      const source = typeof input.source === "string" ? input.source.slice(0, 64) : "embedded_app";
      const embedded = typeof input.embedded === "boolean" ? input.embedded : true;
      const clientPath = typeof input.path === "string" ? input.path.slice(0, 128) : "/";
      const recorded = await recordActivationEventSafely(activationStore, {
        session,
        eventName: "app_opened",
        dedupeKey: buildAppOpenedDedupeKey(session.installedAt),
        entityType: "shop",
        entityId: session.shop,
        metadata: { source, embedded, path: clientPath },
      });
      return {
        status: 202,
        body: {
          accepted: true,
          recorded: Boolean(recorded),
          deduplicated: recorded?.deduplicated ?? false,
          isTest: recorded?.isTest ?? null,
        },
      };
    }
    if (method === "GET" && path === "/api/app-events") {
      const session = await requireInstalledShop(query, deps);
      const activationStore = resolveActivationEventStore(deps);
      const excludeTest = query.get("excludeTest") === "1" || query.get("excludeTest") === "true";
      const events = activationStore
        ? await activationStore.listForShop(session.shop, { excludeTest })
        : [];
      return {
        status: 200,
        body: {
          shop: session.shop,
          events,
        },
      };
    }
    if (method === "GET" && path === "/api/shop") {
      const session = await requireInstalledShop(query, deps);

      return {
        status: 200,
        body: {
          shop: session.shop,
          scope: session.scope,
          isInstalled: session.isInstalled,
          installedAt: session.installedAt,
          uninstalledAt: session.uninstalledAt,
        },
      };
    }

    if (method === "GET" && path === "/api/billing/status") {
      const session = await requireInstalledShop(query, deps);
      const billing = await resolveBillingStatus(session.shop, deps);
      // Attribute only Shopify-verified subscriptions from an authenticated call.
      // Stable external IDs let Revenue OS deduplicate repeated status reads.
      if (billing.subscribed && billing.subscriptionId && deps.config) {
        if (billing.status==="ACTIVE" && billing.createdAt && billing.priceAmount && billing.priceAmount>0)
          await measure(deps.coreDb,session.shop,session.installedAt,"subscription_started",
            billing.subscriptionId,billing.test,new Date(billing.createdAt));
        void trackRevenueEvent(deps.config, {
          eventType: "SUBSCRIPTION", shop: session.shop,
          amount: billing.test ? 0 : (billing.priceAmount || deps.config.revenueOsPlanAmount),
          externalId: `subscription:shopify:${billing.subscriptionId}`,
          metadata: {
            trigger: "authenticated_billing_status",
            subscription_id: billing.subscriptionId,
            plan: billing.plan,
            test: billing.test === true,
          },
        });
      }

      return {
        status: 200,
        body: {
          shop: session.shop,
          billing,
          entitlements: entitlementsFromBilling(billing),
        },
      };
    }

    if (method === "POST" && path === "/api/paywall/view") {
      const session = await requireInstalledShop(query, deps);

      if (deps.config) {
        await trackGrowthEvent(deps.config, {
          eventType: "PAYWALL_VIEW",
          source: "shopify",
          shop: session.shop,
          metadata: {
            feature: typeof (body as Record<string, unknown>).feature === "string"
              ? (body as Record<string, unknown>).feature
              : "unknown",
            plan: "FREE",
          },
        });
      }

      return { status: 202, body: { accepted: true } };
    }

    if (method === "POST" && path === "/api/extension/link-code") {
      const session = await requireInstalledShop(query, deps);

      if (!deps.config) {
        throw new ApiError("missing_config", "Extension bridge requires app configuration", 500);
      }

      return {
        status: 200,
        body: {
          code: createExtensionLinkCode(session.shop, deps.config.encryptionSecret),
          expiresInSeconds: 60 * 60 * 24 * 30,
        },
      };
    }

    if (
      method === "POST" &&
      (path === "/api/billing/create" || path === "/api/billing/subscribe")
    ) {
      const session = await requireInstalledShop(query, deps);

      if (!deps.config) {
        throw new ApiError("missing_config", "Billing requires app configuration", 500);
      }
      if (query.has("plan")) throw new ApiError("invalid_plan", "Specify the plan in the request body only.", 400);
      const requestedPlan = normalizeRequestedPlanCode((body as Record<string, unknown>)?.plan);
      const planDef = PAID_PLANS[requestedPlan];
      await trackGrowthEvent(deps.config, {
        eventType: "UPGRADE_CLICK",
        source: "shopify",
        shop: session.shop,
        metadata: { plan: requestedPlan, destination: "shopify_billing" },
      });
      await trackGrowthEvent(deps.config, {
        eventType: "CHECKOUT_START",
        source: "shopify",
        shop: session.shop,
        metadata: { plan: requestedPlan, price: planDef.amount, feature: "billing_create" },
      });

      return {
        status: 200,
        body: {
          shop: session.shop,
          plan: requestedPlan,
          price: planDef.amount,
          confirmationUrl: await createSubscriptionApprovalUrl(
            session.shop,
            requestedPlan,
            deps.config,
            deps.sessionStore,
          ),
        },
      };
    }

    if (method === "POST" && path === "/api/billing/cancel") {
      const session = await requireInstalledShop(query, deps);
      return {
        status: 200,
        body: {
          shop: session.shop,
          billing: await cancelProSubscription(session.shop, deps.sessionStore, undefined, (id,test)=>
            measure(deps.coreDb,session.shop,session.installedAt,"subscription_cancelled",id,test)),
        },
      };
    }

    if (method === "GET" && path === "/api/products") {
      const session = await requireInstalledShop(query, deps);
      const products = await listVariantSnapshotsForShop(session.shop, deps.prisma);
      const billing = await resolveBillingStatus(session.shop, deps);
      const entitlements = entitlementsFromBilling(billing);
      const allowedList = await allowedVariantOrderForPlan(session.shop, entitlements, deps);

      if (allowedList === null) {
        return {
          status: 200,
          body: {
            shop: session.shop,
            totalProductCount: products.length,
            products,
            entitlements,
          },
        };
      }

      const rankIndex = new Map<string, number>();
      allowedList.forEach((id, idx) => rankIndex.set(id, idx));
      const allowedProducts = products
        .filter((product) => rankIndex.has(product.id || product.shopifyVariantId))
        .sort(
          (a, b) =>
            (rankIndex.get(a.id || a.shopifyVariantId) ?? 9999) -
            (rankIndex.get(b.id || b.shopifyVariantId) ?? 9999),
        );

      return {
        status: 200,
        body: {
          shop: session.shop,
          totalProductCount: products.length,
          products: allowedProducts,
          entitlements,
        },
      };
    }

    if (method === "GET" && path === "/api/sync/runs") {
      const session = await requireInstalledShop(query, deps);
      const runs = await listSyncRunsForShop(session.shop, deps.coreDb);
      return {
        status: 200,
        body: {
          shop: session.shop,
          runs,
        },
      };
    }

    if (method === "POST" && path === "/api/sync/products") {
      const session = await requireInstalledShop(query, deps);
      const trigger: "auto" | "manual" = query.get("mode") === "auto" ? "auto" : "manual";
      const activationStore = resolveActivationEventStore(deps);
      if (deps.coreDb && pilot(session.shop)) {
        const result = await runSync(deps.coreDb, deps.sessionStore, session.shop, "manual");
        await recordActivationEventSafely(activationStore, {
          session,
          eventName: "product_sync_completed",
          dedupeKey: buildSyncCompletedDedupeKey("product_sync_completed", session.installedAt, trigger),
          entityType: "product_sync",
          metadata: { trigger, syncedCount: result.syncedCount },
        });
        return { status: 200, body: result };
      }
      const result = await runCoordinatedProductSync(session.shop, {
        sessionStore: deps.sessionStore,
        prisma: deps.prisma,
        coreDb: deps.coreDb,
        trigger: trigger === "auto" ? "auto_products" : "manual_products",
      });
      await recordActivationEventSafely(activationStore, {
        session,
        eventName: "product_sync_completed",
        dedupeKey: buildSyncCompletedDedupeKey("product_sync_completed", session.installedAt, trigger),
        entityType: "product_sync",
        metadata: { trigger, syncedCount: result.syncedCount },
      });

      return {
        status: 200,
        body: result,
      };
    }

    if (method === "POST" && path === "/api/sync/orders") {
      const session = await requireInstalledShop(query, deps);
      const windowDays = parseWindowDays(query.get("windowDays"));
      const mode = query.get("mode") === "auto" ? "auto" : "manual";
      const activationStore = resolveActivationEventStore(deps);
      if (deps.coreDb && pilot(session.shop)) {
        if (windowDays !== 30) throw new ApiError("unsupported_window", "This pilot uses the 30-day window.", 400);
        if (mode === "auto") {
          const existingVelocity = await deps.coreDb.salesVelocity.findMany({ where: { shop: session.shop } });
          if (existingVelocity.some((row) => row.windowDays === 30)) {
            return {
              status: 200,
              body: {
                skipped: true,
                autoTriggered: true,
                reason: "already_synced",
                hasOrders: existingVelocity.some((row) => row.windowDays === 30 && row.unitsSold > 0),
                ordersScanned: 0,
                variantsUpdated: 0,
                windowDays,
              },
            };
          }
        }
        const result = await runSync(deps.coreDb, deps.sessionStore, session.shop, "manual");
        await recordActivationEventSafely(activationStore, {
          session,
          eventName: "order_sync_completed",
          dedupeKey: buildSyncCompletedDedupeKey("order_sync_completed", session.installedAt, mode),
          entityType: "order_sync",
          metadata: { trigger: mode, ordersScanned: result.ordersScanned, variantsUpdated: result.variantsUpdated, windowDays },
        });
        return { status: 200, body: result };
      }
      if (mode === "auto") {
        const result = await runAutoOrderSyncForShop(session.shop, {
          sessionStore: deps.sessionStore,
          supplyChain: deps.supplyChain,
          coreDb: deps.coreDb,
          windowDays,
        });
        if (!result.skipped) {
          if (result.variantsUpdated > 0) {
            await measure(deps.coreDb, session.shop, session.installedAt, "first_sync_success");
          }
          await recordActivationEventSafely(activationStore, {
            session,
            eventName: "order_sync_completed",
            dedupeKey: buildSyncCompletedDedupeKey("order_sync_completed", session.installedAt, "auto"),
            entityType: "order_sync",
            metadata: {
              trigger: "auto",
              ordersScanned: result.ordersScanned,
              variantsUpdated: result.variantsUpdated,
              matchedVariants: result.matchedVariants,
              hasOrders: result.hasOrders,
              windowDays,
            },
          });
        }
        return { status: 200, body: result };
      }
      const result = await runManualOrderSyncForShop(session.shop, {
        sessionStore: deps.sessionStore,
        supplyChain: deps.supplyChain,
        coreDb: deps.coreDb,
        windowDays,
      });
      if (result.variantsUpdated > 0) {
        await measure(deps.coreDb, session.shop, session.installedAt, "first_sync_success");
      }
      await recordActivationEventSafely(activationStore, {
        session,
        eventName: "order_sync_completed",
        dedupeKey: buildSyncCompletedDedupeKey("order_sync_completed", session.installedAt, "manual"),
        entityType: "order_sync",
        metadata: {
          trigger: "manual",
          ordersScanned: result.ordersScanned,
          variantsUpdated: result.variantsUpdated,
          matchedVariants: result.matchedVariants,
          hasOrders: result.ordersScanned > 0,
          windowDays,
        },
      });

      return {
        status: 200,
        body: {
          ...result,
          hasOrders: result.ordersScanned > 0,
        },
      };
    }

    if (method === "GET" && path === "/api/sales-velocity") {
      const session = await requireInstalledShop(query, deps);
      const entitlements = await getEntitlements(session.shop, deps);
      const rows = await listSalesVelocityForShop(session.shop, deps.supplyChain);

      return {
        status: 200,
        body: {
          shop: session.shop,
          salesVelocity: await filterRowsByPlanSkuLimit(session.shop, entitlements, deps, rows),
          locked: false,
        },
      };
    }

    if (path === "/api/suppliers") {
      const session = await requireInstalledShop(query, deps);

      if (method === "GET") {
        const entitlements = await getEntitlements(session.shop, deps);
        const suppliers = await listSuppliers(session.shop, deps.supplyChain);
        return {
          status: 200,
          body: {
            shop: session.shop,
            suppliers: entitlements.supplierLimit === null
              ? suppliers
              : suppliers.slice(0, entitlements.supplierLimit),
          },
        };
      }

      if (method === "POST") {
        return await withShopLifecycle(deps.supplyChain, session.shop, async () => {
          const entitlements = await getEntitlements(session.shop, deps);
          const currentSuppliers = await listSuppliers(session.shop, deps.supplyChain);
          if (entitlements.supplierLimit !== null && currentSuppliers.length >= entitlements.supplierLimit) {
            throw new ApiError(
              "pro_required",
              `Free includes up to ${entitlements.supplierLimit} suppliers; upgrade to AI Pro ($9.99/mo) for unlimited suppliers`,
              402,
            );
          }
          return { status: 201, body: await createSupplier(session.shop, body as Record<string, unknown>, deps.supplyChain) };
        });
      }
    }

    const supplierMatch = path.match(/^\/api\/suppliers\/([^/]+)$/);

    if (supplierMatch) {
      const session = await requireInstalledShop(query, deps);
      const id = decodeURIComponent(supplierMatch[1]);

      if (method === "PUT") {
        const updated = await updateSupplier(session.shop, id, body as Record<string, unknown>, deps.supplyChain);
        const input = body as Record<string, unknown>;
        if (typeof input.leadTimeDays === "number" && Number.isInteger(input.leadTimeDays) && input.leadTimeDays > 0) {
          await recordActivationEventSafely(resolveActivationEventStore(deps), {
            session,
            eventName: "lead_time_configured",
            dedupeKey: buildLeadTimeConfiguredDedupeKey(session.installedAt, id, input.leadTimeDays, []),
            entityType: "supplier",
            entityId: id,
            metadata: { source: "supplier_update", leadTimeDays: input.leadTimeDays },
          });
        }
        return { status: 200, body: updated };
      }

      if (method === "DELETE") {
        return { status: 200, body: await softDeleteSupplier(session.shop, id, deps.supplyChain) };
      }
    }

    if (path === "/api/supplier-mappings") {
      const session = await requireInstalledShop(query, deps);

      if (method === "GET") {
        const entitlements = await getEntitlements(session.shop, deps);
        const mappings = await listSupplierMappings(session.shop, deps.supplyChain);
        return {
          status: 200,
          body: {
            shop: session.shop,
            mappings: await filterRowsByPlanSkuLimit(session.shop, entitlements, deps, mappings),
          },
        };
      }

      if (method === "POST") {
        return await withShopLifecycle(deps.supplyChain, session.shop, async () => {
          const input = body as Record<string, unknown>;
          const entitlements = await getEntitlements(session.shop, deps);
          if (entitlements.skuLimit !== null) {
            const allowedIds = await allowedVariantIdsForPlan(session.shop, entitlements, deps);
            const mappings = await listSupplierMappings(session.shop, deps.supplyChain);
            const variantId = typeof input.variantSnapshotId === "string" ? input.variantSnapshotId : "";
            const isExistingMapping = mappings.some((mapping) => mapping.variantSnapshotId === variantId);

            if (
              (allowedIds !== null && !allowedIds.has(variantId)) ||
              (!isExistingMapping && mappings.length >= entitlements.skuLimit)
            ) {
              throw new ApiError(
                "pro_required",
                `Your ${entitlements.plan} plan includes up to ${entitlements.skuLimit} active SKUs; upgrade to add more`,
                402,
              );
            }
          }
          // Upserting the same mapping is an idempotent retry, not another SKU.
          const savedMapping = await upsertSupplierMapping(session.shop, input, deps.supplyChain);
          await recordActivationEventSafely(resolveActivationEventStore(deps), {
            session,
            eventName: "lead_time_configured",
            dedupeKey: buildLeadTimeConfiguredDedupeKey(
              session.installedAt,
              savedMapping.supplierId,
              savedMapping.factoryLeadTimeDays,
              [savedMapping.variantSnapshotId],
            ),
            entityType: "supplier_mapping",
            entityId: savedMapping.id ?? savedMapping.variantSnapshotId,
            metadata: {
              source: "supplier_mapping",
              leadTimeDays: savedMapping.factoryLeadTimeDays,
              mappedCount: 1,
            },
          });
          return { status: 201, body: savedMapping };
        });
      }
    }

    const mappingMatch = path.match(/^\/api\/supplier-mappings\/([^/]+)$/);

    if (mappingMatch) {
      const session = await requireInstalledShop(query, deps);
      const id = decodeURIComponent(mappingMatch[1]);

      if (method === "PUT") {
        return { status: 200, body: await updateSupplierMapping(session.shop, id, body as Record<string, unknown>, deps.supplyChain) };
      }

      if (method === "DELETE") {
        return { status: 200, body: await deleteSupplierMapping(session.shop, id, deps.supplyChain) };
      }
    }

    if (path === "/api/recommendations") {
      const session = await requireInstalledShop(query, deps);

      if (method === "GET") {
        const entitlements = await getEntitlements(session.shop, deps);
        const rows = deps.coreDb&&pilot(session.shop)&&(await syncStatus(deps.coreDb,session.shop)).stale?[]:await listRecommendations(session.shop, deps.supplyChain);
        return {
          status: 200,
          body: {
            shop: session.shop,
            recommendations: await filterRowsByPlanSkuLimit(session.shop, entitlements, deps, rows),
            locked: false,
          },
        };
      }
    }

    if (method === "GET" && path === "/api/reorder-queue") {
      const session = await requireInstalledShop(query, deps);
      const entitlements = await getEntitlements(session.shop, deps);
      const rows = deps.coreDb&&pilot(session.shop)&&(await syncStatus(deps.coreDb,session.shop)).stale?[]:await listReorderQueue(session.shop, deps.supplyChain);

      return {
        status: 200,
        body: {
          shop: session.shop,
          queue: await filterRowsByPlanSkuLimit(session.shop, entitlements, deps, rows),
          locked: false,
        },
      };
    }

    if (method === "POST" && path === "/api/quick-start/lead-time") {
      const session = await requireInstalledShop(query, deps);
      const input = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
      const rawLeadTime = input.factoryLeadTimeDays;
      const factoryLeadTimeDays = typeof rawLeadTime === "number" ? rawLeadTime : NaN;
      if (!Number.isInteger(factoryLeadTimeDays) || factoryLeadTimeDays < 1 || factoryLeadTimeDays > 365) {
        throw new ApiError(
          "invalid_lead_time",
          "Enter your real factory lead time as a whole number of days between 1 and 365.",
          400,
        );
      }
      const rawBuffer = input.reorderBufferDays;
      const reorderBufferDays = rawBuffer === undefined || rawBuffer === null || rawBuffer === ""
        ? 0
        : Number(rawBuffer);
      if (!Number.isInteger(reorderBufferDays) || reorderBufferDays < 0 || reorderBufferDays > 180) {
        throw new ApiError(
          "invalid_buffer_days",
          "Safety buffer must be a whole number of days between 0 and 180.",
          400,
        );
      }
      if (!Array.isArray(input.variantSnapshotIds)) {
        throw new ApiError("missing_variants", "Select at least one product to apply this lead time.", 400);
      }
      const variantSnapshotIds = Array.from(
        new Set(
          input.variantSnapshotIds
            .filter((value): value is string => typeof value === "string")
            .map((value) => value.trim())
            .filter(Boolean),
        ),
      );
      if (variantSnapshotIds.length === 0) {
        throw new ApiError("missing_variants", "Select at least one product to apply this lead time.", 400);
      }
      const requestedSupplierId = typeof input.supplierId === "string" ? input.supplierId.trim() : "";
      const requestedSupplierName = typeof input.supplierName === "string" ? input.supplierName.trim() : "";
      const overwriteExisting = input.overwriteExisting === true;
      if (!requestedSupplierId && !requestedSupplierName) {
        throw new ApiError("missing_supplier", "Select an existing supplier or enter a supplier name.", 400);
      }

      const activationStore = resolveActivationEventStore(deps);
      return await withShopLifecycle(deps.supplyChain, session.shop, async () => {
        const entitlements = await getEntitlements(session.shop, deps);
        const [shopVariants, existingMappings, existingSuppliers] = await Promise.all([
          listVariantSnapshotsForShop(session.shop, deps.prisma),
          listSupplierMappings(session.shop, deps.supplyChain),
          listSuppliers(session.shop, deps.supplyChain),
        ]);
        const variantById = new Map(
          shopVariants.map((variant) => [variant.id || variant.shopifyVariantId, variant]),
        );

        for (const variantId of variantSnapshotIds) {
          const variant = variantById.get(variantId);
          if (!variant) {
            throw new ApiError("variant_not_found", "One or more selected products were not found in this shop.", 404);
          }
          if (isGiftCardVariant(variant)) {
            throw new ApiError("invalid_variant", "Gift card variants cannot be mapped to a supplier.", 400);
          }
        }

        const mappingByVariantId = new Map(
          existingMappings.map((mapping) => [mapping.variantSnapshotId, mapping]),
        );
        const conflictingVariantIds = variantSnapshotIds.filter((id) => mappingByVariantId.has(id));
        if (conflictingVariantIds.length > 0 && !overwriteExisting) {
          return {
            status: 409,
            body: {
              error: "mapping_exists",
              message: "One or more selected products already have a supplier mapping. Confirm overwrite before replacing.",
              conflictingVariantIds,
            },
          };
        }

        if (entitlements.skuLimit !== null) {
          const allowedIds = await allowedVariantIdsForPlan(session.shop, entitlements, deps);
          const newCount = variantSnapshotIds.filter((id) => !mappingByVariantId.has(id)).length;
          if (
            (allowedIds !== null && variantSnapshotIds.some((id) => !allowedIds.has(id))) ||
            existingMappings.length + newCount > entitlements.skuLimit
          ) {
            throw new ApiError(
              "pro_required",
              `Your ${entitlements.plan} plan includes up to ${entitlements.skuLimit} active SKUs; upgrade to add more`,
              402,
            );
          }
        }

        let supplier = requestedSupplierId
          ? existingSuppliers.find((item) => item.id === requestedSupplierId) || null
          : null;
        if (requestedSupplierId && !supplier) {
          throw new ApiError("supplier_not_found", "Selected supplier was not found in this shop.", 404);
        }
        if (!supplier) {
          if (entitlements.supplierLimit !== null && existingSuppliers.length >= entitlements.supplierLimit) {
            throw new ApiError(
              "pro_required",
              `Free includes up to ${entitlements.supplierLimit} suppliers; upgrade to AI Pro ($9.99/mo) for unlimited suppliers`,
              402,
            );
          }
          supplier = await createSupplier(
            session.shop,
            {
              name: requestedSupplierName,
              leadTimeDays: factoryLeadTimeDays,
              country: typeof input.country === "string" && input.country.trim() ? input.country.trim() : "China",
            },
            deps.supplyChain,
          );
        }

        const mappingsCreated = [];
        for (const variantSnapshotId of variantSnapshotIds) {
          const savedMapping = await upsertSupplierMapping(
            session.shop,
            {
              variantSnapshotId,
              supplierId: supplier.id!,
              factoryLeadTimeDays,
              reorderBufferDays,
            },
            deps.supplyChain,
          );
          mappingsCreated.push(savedMapping);
        }

        await recordActivationEventSafely(activationStore, {
          session,
          eventName: "lead_time_configured",
          dedupeKey: buildLeadTimeConfiguredDedupeKey(
            session.installedAt,
            supplier.id!,
            factoryLeadTimeDays,
            variantSnapshotIds,
          ),
          entityType: "quick_start",
          entityId: supplier.id!,
          metadata: {
            source: "quick_start",
            leadTimeDays: factoryLeadTimeDays,
            reorderBufferDays,
            mappedCount: mappingsCreated.length,
            overwriteExisting,
          },
        });

        const core = deps.coreDb;
        const result = core && pilot(session.shop)
          ? await core.$transaction(async (tx) => {
              const status = await syncStatus(tx, session.shop);
              if (!status.asOf || status.stale) return { recommendations: [], generatedCount: 0, skippedCount: 0 };
              return generateRecommendationsForShop(session.shop, tx, status.asOf);
            })
          : await generateRecommendationsForShop(session.shop, deps.supplyChain);

        const visibleRecommendations = await filterRowsByPlanSkuLimit(
          session.shop,
          entitlements,
          deps,
          result.recommendations,
        );
        const velocities = await listSalesVelocityForShop(session.shop, deps.supplyChain);
        const hasSalesData = velocities.some((row) => row.windowDays === 30 && row.estimatedDailySales > 0);
        const selectedSet = new Set(variantSnapshotIds);
        const firstRecommendation =
          visibleRecommendations.find(
            (rec) => selectedSet.has(rec.variantSnapshotId) && isFirstValueRecommendation(rec) && rec.latestReorderDate !== null,
          ) ||
          visibleRecommendations.find(
            (rec) => isFirstValueRecommendation(rec) && rec.latestReorderDate !== null,
          ) ||
          null;

        if (firstRecommendation) {
          await recordFirstValueMilestones({
            session,
            entitlements,
            firstValueRecommendation: firstRecommendation,
            deps,
            activationStore,
            source: "quick_start",
          });
        }

        return {
          status: 200,
          body: {
            supplier,
            mappingsCreated,
            recommendations: visibleRecommendations,
            firstRecommendation,
            activated: Boolean(firstRecommendation),
            hasSalesData,
          },
        };
      });
    }

    if (method === "POST" && path === "/api/recommendations/generate") {
      const session = await requireInstalledShop(query, deps);
      const entitlements = await getEntitlements(session.shop, deps);
      const core=deps.coreDb
      const result = core&&pilot(session.shop)?await withShopLifecycle(core,session.shop,()=>core.$transaction(async tx=>{
       const status=await syncStatus(tx,session.shop)
       if(!status.asOf||status.stale)return {recommendations:[],generatedCount:0,skippedCount:0}
       return generateRecommendationsForShop(session.shop,tx,status.asOf)
      })):await generateRecommendationsForShop(session.shop, deps.supplyChain);
      const visibleRecommendations = await filterRowsByPlanSkuLimit(
        session.shop,
        entitlements,
        deps,
        result.recommendations,
      );
      const firstValueRecommendation = visibleRecommendations.find(isFirstValueRecommendation);

      if (firstValueRecommendation) {
        await recordFirstValueMilestones({
          session,
          entitlements,
          firstValueRecommendation,
          deps,
          activationStore: resolveActivationEventStore(deps),
          source: "recommendations_generate",
        });
      }

      return {
        status: 200,
        body: {
          generatedCount: entitlements.skuLimit === null ? result.generatedCount : visibleRecommendations.length,
          skippedCount: result.skippedCount,
          recommendations: visibleRecommendations,
          activated: Boolean(firstValueRecommendation),
        },
      };
    }

    if (method === "GET" && path === "/api/ai/usage") {
      const session = await requireInstalledShop(query, deps);
      if (!deps.config) {
        throw new ApiError("missing_config", "AI configuration is unavailable", 503);
      }
      const entitlements = await getEntitlements(session.shop, deps);
      const usage = await getAiUsageSummaryForShop(
        session.shop,
        entitlements,
        deps.config,
        deps.aiUsageStore || fallbackMemoryAiUsageStore,
      );
      return { status: 200, body: { shop: session.shop, usage } };
    }

    if (method === "POST" && (path === "/api/ai/diagnose" || path === "/api/ai/weekly-brief")) {
      const session = await requireInstalledShop(query, deps);
      if (!deps.config) {
        throw new ApiError("missing_config", "AI configuration is unavailable", 503);
      }
      const entitlements = await getEntitlements(session.shop, deps);
      if(deps.coreDb&&pilot(session.shop)&&(await syncStatus(deps.coreDb,session.shop)).stale)throw new ApiError("stale","Sync before running a diagnosis.",409)
      const feature = path === "/api/ai/weekly-brief" ? "weekly_brief" : "inventory_diagnosis";
      const requestId=crypto.randomUUID();
      const response = await runAiInventoryCopilot(session.shop, feature, entitlements, {
        config: deps.config,
        prisma: deps.prisma,
        supplyChain: deps.supplyChain,
        aiUsageStore: deps.aiUsageStore || fallbackMemoryAiUsageStore,
        completionRunner: deps.aiCompletionRunner,
        onRequest:()=>measure(deps.coreDb,session.shop,session.installedAt,"ai_analysis_requested",requestId),
      });

      await measure(deps.coreDb,session.shop,session.installedAt,"ai_analysis_success",requestId);
      return { status: 200, body: { shop: session.shop, ...response } };
    }

    return {
      status: 404,
      body: errorBody("not_found", "API route was not found"),
    };
  } catch (error) {
    if(error instanceof KitError)return {status:422,body:errorBody("invalid_csv",error.message)}
    if (error instanceof ApiError) {
      return {
        status: error.status,
        body: errorBody(error.code, error.message),
      };
    }

    if (error instanceof ShopifyTokenError) {
      return { status: error.status, body: errorBody(error.code, error.message) };
    }

    if (error instanceof ShopifyAdminError) {
      return {
        status: error.status || 502,
        body: errorBody(error.code, error.message),
      };
    }

    if (error instanceof BillingConfigurationError || error instanceof SubscriptionRequestError) {
      return {
        status: error.status,
        body: errorBody(error.code, error.message),
      };
    }

    if (error instanceof ExtensionLinkCodeError) {
      return {
        status: error.status,
        body: errorBody(error.code, error.message),
      };
    }

    if (error instanceof SupplyChainError) {
      return {
        status: error.status,
        body: errorBody(error.code, error.message),
      };
    }

    if (error instanceof ProductSyncError || error instanceof OrdersSyncError) {
      return {
        status: error.status,
        body: errorBody(error.code, error.message),
      };
    }

    if (error instanceof AiCopilotError) {
      return {
        status: error.status,
        body: errorBody(error.code, error.message),
      };
    }

    console.error("[API internal error]", error instanceof Error?error.name:"unknown");
    return {
      status: 500,
      body: errorBody("internal_error", "We couldn't complete this request. Please try again."),
    };
  }
}

async function resolveBillingStatus(shop: string, deps: ApiDeps) {
  if (deps.billingStatusResolver) {
    return deps.billingStatusResolver(shop, deps.sessionStore);
  }

  throw new ApiError("missing_billing_resolver", "Billing entitlement verification is unavailable", 503);
}

async function getEntitlements(shop: string, deps: ApiDeps) {
  return entitlementsFromBilling(await resolveBillingStatus(shop, deps));
}

async function allowedVariantOrderForPlan(
  shop: string,
  entitlements: Entitlements,
  deps: ApiDeps,
): Promise<string[] | null> {
  if (entitlements.skuLimit === null) {
    return null;
  }

  const [variants, mappings, velocities] = await Promise.all([
    listVariantSnapshotsForShop(shop, deps.prisma),
    listSupplierMappings(shop, deps.supplyChain),
    listSalesVelocityForShop(shop, deps.supplyChain),
  ]);

  const mappedIds = new Set(mappings.map((mapping) => mapping.variantSnapshotId));
  const withSales = new Set(
    velocities.filter((row) => row.estimatedDailySales > 0).map((row) => row.variantSnapshotId),
  );
  const eligible = variants.filter((variant) => !isGiftCardVariant(variant));

  // Prioritize already-mapped SKUs so setup choices remain pinned, then stocked SKUs with observed sales.
  const ranked = [...eligible].sort((a, b) => {
    const idA = a.id || a.shopifyVariantId;
    const idB = b.id || b.shopifyVariantId;
    const score = (id: string, qty: number) =>
      (mappedIds.has(id) ? 8 : 0) +
      (qty > 0 && withSales.has(id) ? 4 : 0) +
      (withSales.has(id) ? 2 : 0) +
      (qty > 0 ? 1 : 0);
    return score(idB, b.inventoryQuantity) - score(idA, a.inventoryQuantity);
  });

  return ranked.slice(0, entitlements.skuLimit).map((variant) => variant.id || variant.shopifyVariantId);
}

async function allowedVariantIdsForPlan(
  shop: string,
  entitlements: Entitlements,
  deps: ApiDeps,
): Promise<Set<string> | null> {
  const ordered = await allowedVariantOrderForPlan(shop, entitlements, deps);
  if (ordered === null) {
    return null;
  }
  const variants = await listVariantSnapshotsForShop(shop, deps.prisma);
  const allowed = new Set<string>(ordered);
  for (const variant of variants) {
    const key = variant.id || variant.shopifyVariantId;
    if (allowed.has(key)) {
      allowed.add(variant.shopifyVariantId);
    }
  }
  return allowed;
}

async function filterRowsByPlanSkuLimit<T extends { variantSnapshotId: string }>(
  shop: string,
  entitlements: Entitlements,
  deps: ApiDeps,
  rows: T[],
): Promise<T[]> {
  const allowed = await allowedVariantIdsForPlan(shop, entitlements, deps);
  if (allowed === null) {
    return rows;
  }
  return rows.filter((row) => allowed.has(row.variantSnapshotId)).slice(0, entitlements.skuLimit ?? rows.length);
}

async function recordFirstValueMilestones(params: {
  session: { shop: string; scope: string; installedAt: string };
  entitlements: Entitlements;
  firstValueRecommendation: {
    variantSnapshotId: string;
    riskLevel: string;
    latestReorderDate: Date | string | null;
  };
  deps: ApiDeps;
  activationStore: ActivationEventStore | undefined;
  source: string;
}) {
  const { session, entitlements, firstValueRecommendation, deps, activationStore, source } = params;
  const externalEventId = `first_value:shopify:${session.shop}:v1`;
  const activationMetadata = {
    definition: "real_sku_recommendation_with_supplier_and_sales_velocity",
    variant_snapshot_id: firstValueRecommendation.variantSnapshotId,
    risk_level: firstValueRecommendation.riskLevel,
    latest_reorder_date: firstValueRecommendation.latestReorderDate
      ? String(firstValueRecommendation.latestReorderDate)
      : null,
    plan: entitlements.plan,
    source,
  };

  if (firstValueRecommendation.latestReorderDate !== null) {
    await recordActivationEventSafely(activationStore, {
      session,
      eventName: "first_recommendation_generated",
      dedupeKey: buildOncePerInstallDedupeKey("first_recommendation_generated", session.installedAt),
      entityType: "recommendation",
      entityId: firstValueRecommendation.variantSnapshotId,
      metadata: activationMetadata,
    });

    const events = activationStore ? await activationStore.listForShop(session.shop) : [];
    const hasProductSync = events.some((e) => e.eventName === "product_sync_completed");
    const hasOrderSync = events.some((e) => e.eventName === "order_sync_completed");
    const hasLeadTime = events.some((e) => e.eventName === "lead_time_configured");
    if (source === "quick_start" || (hasProductSync && hasOrderSync && hasLeadTime)) {
      await recordActivationEventSafely(activationStore, {
        session,
        eventName: "activation_completed",
        dedupeKey: buildOncePerInstallDedupeKey("activation_completed", session.installedAt),
        entityType: "recommendation",
        entityId: firstValueRecommendation.variantSnapshotId,
        metadata: activationMetadata,
      });
    }
  }

  if (deps.config) {
    await Promise.all([
      trackGrowthEvent(deps.config, {
        eventType: "INSTALL",
        source: "shopify",
        shop: session.shop,
        metadata: {
          event_id: `install:shopify:${session.shop}:${session.installedAt}`,
          installed_at: session.installedAt,
          trigger: "installed_session_confirmation",
        },
      }),
      trackGrowthEvent(deps.config, {
        eventType: "ACTIVATE",
        source: "shopify",
        shop: session.shop,
        metadata: {
          installed_at: session.installedAt,
          event_id: externalEventId,
          ...activationMetadata,
        },
      }),
      trackRevenueEvent(deps.config, {
        eventType: "ACTIVATE",
        shop: session.shop,
        externalId: externalEventId,
        metadata: activationMetadata,
      }),
    ]);
  }
}

function isFirstValueRecommendation(recommendation: {
  supplierId?: string | null;
  estimatedDailySales?: number | null;
  riskLevel: string;
}) {
  return Boolean(
    recommendation.supplierId
    && recommendation.estimatedDailySales !== null
    && recommendation.estimatedDailySales !== undefined
    && !recommendation.riskLevel.startsWith("pending"),
  );
}

async function requireInstalledShop(query: URLSearchParams, deps: ApiDeps) {
  const shop = query.get("shop");

  if (!shop) {
    console.warn("[API auth] missing shop query parameter");
    throw new ApiError("missing_shop", "Missing shop query parameter", 400);
  }

  if (!deps.config) throw new ApiError("missing_config", "App authentication is unavailable", 503);
  const authenticated = await authenticateShopRequest(shop, deps.authorizationHeader, deps.config, deps.sessionStore);
  deps.sessionStore = authenticated.store;
  const session = authenticated.session;

  return session;
}

class ApiError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(
    code: string,
    message: string,
    status: number,
  ) {
    super(message);
    this.name = "ApiError";
    this.code = code;
    this.status = status;
  }
}

function errorBody(error: string, message: string) {
  return { error, message };
}
