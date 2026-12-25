import {
  createShopifyAdminClient,
  type ShopifyGraphqlClient,
} from "../shopify/adminClient.ts";
import { retryClient } from "./coreSync.ts";
import { nextCursor, type PageInfo } from "../shopify/pagination.ts";
import { ORDERS_FOR_SALES_VELOCITY_QUERY, ORDER_LINE_ITEMS_PAGE_QUERY } from "../shopify/queries.ts";
import type { SessionStore } from "./sessionStore.ts";
import type { SupplyChainClient } from "./supplyChain.ts";

const allowedWindowDays = new Set([7, 14, 30, 60, 90]);

export type SyncOrdersResult = {
  ordersScanned: number;
  lineItemsScanned: number;
  variantsUpdated: number;
  matchedVariants: number;
  unmatchedLineItems: number;
  skippedCount: number;
  lastOrderCreatedAt: string | null;
  syncStartedAt: string;
  syncFinishedAt: string;
  windowDays: number;
  calculatedFrom: string;
  calculatedTo: string;
};

type OrdersResponse = {
  orders: {
    pageInfo?: {
      hasNextPage: boolean;
      endCursor: string | null;
    };
    nodes: Array<{
      id: string;
      createdAt: string;
      updatedAt?: string;
      cancelledAt: string | null;
      lineItems: {
        pageInfo?: PageInfo;
        nodes: Array<{
          quantity: number;
          currentQuantity?: number;
          variant: { id: string } | null;
          title?: string | null;
          name?: string | null;
        }>;
      };
    }>;
  };
};

export function parseWindowDays(value: string | null): number {
  if (!value) {
    return 30;
  }

  const windowDays = Number(value);

  if (!allowedWindowDays.has(windowDays)) {
    throw new OrdersSyncError(
      "invalid_window_days",
      "windowDays must be one of 7, 14, 30, 60, or 90",
      400,
    );
  }

  return windowDays;
}

export async function syncOrdersAndSalesVelocityForShop(
  shop: string,
  deps: {
    sessionStore: SessionStore;
    prisma: SupplyChainClient;
    graphqlClient?: ShopifyGraphqlClient;
    windowDays?: number;
    now?: Date;
  },
): Promise<SyncOrdersResult> {
  const syncStartedAt = deps.now || new Date();
  const windowDays = deps.windowDays ?? 30;

  if (!allowedWindowDays.has(windowDays)) {
    throw new OrdersSyncError(
      "invalid_window_days",
      "windowDays must be one of 7, 14, 30, 60, or 90",
      400,
    );
  }

  const session = await deps.sessionStore.load(shop);

  if (!session?.scope.split(",").map((scope) => scope.trim()).includes("read_orders")) {
    throw new OrdersSyncError(
      "missing_read_orders_scope",
      "read_orders scope is required. Reinstall the app after adding read_orders.",
      403,
    );
  }

  if (windowDays > 60 && !session.scope.split(",").map(s => s.trim()).includes("read_all_orders")) {
    throw new OrdersSyncError("missing_read_all_orders_scope", "Windows longer than 60 days require read_all_orders access. Choose a shorter window.", 403);
  }

  const now = syncStartedAt;
  const calculatedTo = now;
  const calculatedFrom = new Date(now.getTime() - windowDays * 24 * 60 * 60 * 1000);
  const graphqlClient =
    deps.graphqlClient || retryClient(await createShopifyAdminClient(shop, deps.sessionStore));
  const orders = await fetchOrdersForSalesVelocity(graphqlClient, calculatedFrom, calculatedTo);
  const variants = await deps.prisma.variantSnapshot.findMany({ where: { shop } });
  const variantsByShopifyId = new Map(variants.map((variant) => [variant.shopifyVariantId, variant]));
  const unitsByVariant = new Map<string, number>();
  let ordersScanned = 0;
  let lineItemsScanned = 0;
  let skippedCount = 0;
  let unmatchedLineItems = 0;
  let lastOrderCreatedAt: string | null = null;

  for (const order of orders) {
    if (order.cancelledAt || Date.parse(order.createdAt) < calculatedFrom.getTime() || Date.parse(order.createdAt) > calculatedTo.getTime()) {
      skippedCount += 1;
      continue;
    }

    ordersScanned += 1;
    lastOrderCreatedAt = maxIsoDate(lastOrderCreatedAt, order.createdAt);

    for (const lineItem of order.lineItems.nodes) {
      lineItemsScanned += 1;
      const variantId = lineItem.variant?.id;
      const snapshot = variantId ? variantsByShopifyId.get(variantId) : null;

      if (!variantId || !snapshot || isGiftCardLineItem(lineItem.title, lineItem.name, snapshot.productTitle)) {
        skippedCount += 1;
        unmatchedLineItems += 1;
        continue;
      }

      unitsByVariant.set(variantId, (unitsByVariant.get(variantId) || 0) + lineItem.quantity);
    }
  }

  let variantsUpdated = 0;
  for (const [shopifyVariantId, snapshot] of variantsByShopifyId) {
    const unitsSold = unitsByVariant.get(shopifyVariantId) || 0;

    if (!snapshot?.id) {
      skippedCount += 1;
      continue;
    }

    await deps.prisma.salesVelocity.upsert({
      where: {
        shop_shopifyVariantId_windowDays: {
          shop,
          shopifyVariantId,
          windowDays,
        },
      },
      create: {
        shop,
        shopifyVariantId,
        variantSnapshotId: snapshot.id,
        unitsSold,
        windowDays,
        estimatedDailySales: unitsSold / windowDays,
        calculatedFrom,
        calculatedTo,
      },
      update: {
        variantSnapshotId: snapshot.id,
        unitsSold,
        estimatedDailySales: unitsSold / windowDays,
        calculatedFrom,
        calculatedTo,
      },
    });
    variantsUpdated += 1;
  }

  return {
    ordersScanned,
    lineItemsScanned,
    variantsUpdated,
    matchedVariants: unitsByVariant.size,
    unmatchedLineItems,
    skippedCount,
    lastOrderCreatedAt,
    syncStartedAt: syncStartedAt.toISOString(),
    syncFinishedAt: (deps.now || new Date()).toISOString(),
    windowDays,
    calculatedFrom: calculatedFrom.toISOString(),
    calculatedTo: calculatedTo.toISOString(),
  };
}

export async function fetchOrdersForSalesVelocity(
  graphqlClient: ShopifyGraphqlClient,
  calculatedFrom: Date,
  calculatedTo: Date,
): Promise<OrdersResponse["orders"]["nodes"]> {
  const orders: OrdersResponse["orders"]["nodes"] = [];
  let after: string | null = null;
  const cursors = new Set<string>();

  while (true) {
    const payload: OrdersResponse = await graphqlClient.graphql<OrdersResponse>(
      ORDERS_FOR_SALES_VELOCITY_QUERY,
      {
        first: 10,
        after,
        lineItemsFirst: 20,
        query: `created_at:>=${calculatedFrom.toISOString()} created_at:<=${calculatedTo.toISOString()}`,
      },
    );

    for (const order of payload.orders.nodes) {
      if (order.cancelledAt) continue;
      const lineCursors = new Set<string>();
      let lineAfter = nextCursor(order.lineItems.pageInfo, lineCursors);
      while (lineAfter) {
        const more = await graphqlClient.graphql<{ order: { lineItems: typeof order.lineItems } | null }>(ORDER_LINE_ITEMS_PAGE_QUERY, { id: order.id, after: lineAfter });
        if (!more.order) throw new Error("Order changed during sync. Please retry.");
        order.lineItems.nodes.push(...more.order.lineItems.nodes);
        lineAfter = nextCursor(more.order.lineItems.pageInfo, lineCursors);
      }
    }
    orders.push(...payload.orders.nodes);
    after = nextCursor(payload.orders.pageInfo, cursors);
    if (!after) return orders;
  }
}

export async function listSalesVelocityForShop(
  shop: string,
  prisma: SupplyChainClient,
) {
  return prisma.salesVelocity.findMany({ where: { shop } });
}

function isGiftCardLineItem(...values: Array<string | null | undefined>): boolean {
  return values.filter(Boolean).join(" ").toLowerCase().includes("gift card");
}

function maxIsoDate(left: string | null, right: string): string {
  if (!left) {
    return right;
  }

  return new Date(right).getTime() > new Date(left).getTime() ? right : left;
}

export class OrdersSyncError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status: number) {
    super(message);
    this.name = "OrdersSyncError";
    this.code = code;
    this.status = status;
  }
}
