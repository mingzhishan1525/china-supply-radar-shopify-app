import type { PrismaClient, Prisma } from "@prisma/client";
import { measure } from "./growthIntake.ts";
import type { SessionStore } from "./sessionStore.ts";
import {
  createShopifyAdminClient,
  ShopifyAdminError,
  type ShopifyGraphqlClient,
} from "../shopify/adminClient.ts";
import { fetchOrdersForSalesVelocity } from "./ordersSync.ts";
import { syncProductsForShop } from "./productSync.ts";
import { MemoryVariantSnapshotStore } from "./variantSnapshotStore.ts";
import { generateRecommendationsForShop } from "./supplyChain.ts";
import { DAY, dateOf, demand } from "../domain/intelligence.ts";
import { nextCursor, type PageInfo } from "../shopify/pagination.ts";
import { withShopLifecycle } from "./shopLifecycle.ts";

export function retryClient(
  raw: ShopifyGraphqlClient,
  sleep = (ms: number) =>
    new Promise<void>((resolve) => setTimeout(resolve, ms)),
): ShopifyGraphqlClient {
  return {
    shop: raw.shop,
    async graphql<T>(q: string, v?: Record<string, unknown>): Promise<T> {
      for (let n = 0; ; n++) {
        try {
          return await raw.graphql<T>(q, v);
        } catch (e) {
          if (
            !(e instanceof ShopifyAdminError) ||
            n >= 3 ||
            !(
              e.code === "throttled" ||
              (e.code === "network_error" && (!e.status || e.status >= 500))
            )
          )
            throw e;
          const delay = Math.max(1000 * 2 ** n, e.retryAfterMs || 0);
          if (delay > 30000) throw e;
          await sleep(delay + Math.floor(Math.random() * 250));
        }
      }
    },
  };
}
type Client = Prisma.TransactionClient;
export async function syncStatus(db: Client, shop: string, now = new Date()) {
  const last = await db.syncRun.findFirst({
    where: { shop },
    orderBy: { startedAt: "desc" },
  });
  const ok = await db.syncRun.findFirst({
    where: { shop, status: "SUCCESS" },
    orderBy: { startedAt: "desc" },
  });
  const stale = !ok || +now - +ok.startedAt > 36 * 3600000;
  return {
    state:
      last?.status === "RUNNING" && +now - +last.startedAt > 30 * 60000
        ? "INTERRUPTED"
        : (last?.status ?? "NEVER"),
    stale,
    asOf: ok?.startedAt ?? null,
    lastSuccess: ok?.finishedAt ?? null,
    error: last?.errorCode,
    nextAttempt: last?.nextAttemptAt,
    trigger: last?.trigger,
  };
}
async function changedSince(
  g: ShopifyGraphqlClient,
  from: number,
  floor: number,
  now: number,
) {
  let after: string | null = null,
    earliest = Date.parse(dateOf(from)),
    seen = new Set<string>();
  do {
    const payload: {
      orders: { pageInfo: PageInfo; nodes: { createdAt: string }[] };
    } = await g.graphql(
      "query Changed($q:String!,$after:String){orders(first:100,after:$after,query:$q,sortKey:UPDATED_AT){nodes{createdAt} pageInfo{hasNextPage endCursor}}}",
      {
        q:
          "created_at:>=" +
          new Date(floor).toISOString() +
          " updated_at:>=" +
          new Date(from - 3600000).toISOString() +
          " updated_at:<=" +
          new Date(now).toISOString(),
        after,
      },
    );
    for (const o of payload.orders.nodes)
      earliest = Math.min(earliest, Date.parse(o.createdAt.slice(0, 10)));
    after = nextCursor(payload.orders.pageInfo, seen);
  } while (after);
  return Math.max(floor, earliest);
}
type Orders = Awaited<ReturnType<typeof fetchOrdersForSalesVelocity>>;
export function aggregate(
  orders: Orders,
  ids: Set<string>,
  from: number,
  until: number,
) {
  const days = new Map<
      string,
      { units: number; returns: number; updated: Date }
    >(),
    seen = new Set<string>();
  let lines = 0,
    unmatched = 0;
  for (const o of orders) {
    const t = Date.parse(o.createdAt);
    if (!Number.isFinite(t)) throw Error("Invalid date");
    if (t < from || t > until || o.cancelledAt || seen.has(o.id)) continue;
    seen.add(o.id);
    for (const l of o.lineItems.nodes) {
      lines++;
      const id = l.variant?.id;
      if (
        !id ||
        !ids.has(id) ||
        /gift card/i.test((l.title || "") + " " + (l.name || ""))
      ) {
        unmatched++;
        continue;
      }
      if (
        l.currentQuantity == null ||
        !Number.isInteger(l.currentQuantity) ||
        l.currentQuantity < 0 ||
        l.currentQuantity > l.quantity
      )
        throw Error("Invalid quantities");
      const key = id + "|" + dateOf(t);
      const value = days.get(key) ?? {
        units: 0,
        returns: 0,
        updated: new Date(0),
      };
      value.units += l.currentQuantity;
      value.returns += l.quantity - l.currentQuantity;
      value.updated = new Date(
        Math.max(+value.updated, Date.parse(o.updatedAt || o.createdAt)),
      );
      days.set(key, value);
    }
  }
  return { days, lines, unmatched };
}
export async function assertInstalled(
  tx: Client,
  shop: string,
  installedAt: string,
) {
  const active = await tx.shopSession.findUnique({
    where: { shop },
    select: { installedAt: true, isInstalled: true },
  });
  if (!active?.isInstalled || +active.installedAt !== Date.parse(installedAt))
    throw Error("Installation changed");
}
export function pilot(shop: string) {
  return (
    Boolean(shop) &&
    (process.env.CSR_PILOT_SHOPS || "")
      .split(",")
      .map((v) => v.trim())
      .includes(shop)
  );
}
const inflight = new Map<
  string,
  Promise<Awaited<ReturnType<typeof perform>>>
>();
export function runSync(
  db: PrismaClient,
  store: SessionStore,
  shop: string,
  trigger: "manual" | "daily",
  now = new Date(),
  override?: ShopifyGraphqlClient,
) {
  const running = inflight.get(shop);
  if (running) return running;
  const job = perform(db, store, shop, trigger, now, override).finally(() =>
    inflight.delete(shop),
  );
  inflight.set(shop, job);
  return job;
}
async function perform(
  db: PrismaClient,
  store: SessionStore,
  shop: string,
  trigger: string,
  now: Date,
  override?: ShopifyGraphqlClient,
) {
  const session = await db.shopSession.findUniqueOrThrow({
    where: { shop },
    select: { isInstalled: true, installedAt: true },
  });
  if (!session.isInstalled) throw Error("Uninstalled");
  const installed = session.installedAt.toISOString();
  const run = await db.$transaction(async (tx) => {
    await assertInstalled(tx, shop, installed);
    return tx.syncRun.create({
      data: { shop, startedAt: now, status: "RUNNING", trigger },
    });
  });
  try {
    const auth = await store.load(shop);
    if (
      !auth?.isInstalled ||
      !auth.scope
        .split(",")
        .map((x) => x.trim())
        .includes("read_orders")
    )
      throw new ShopifyAdminError(
        "unauthorized",
        "Order access unavailable",
        403,
      );
    const gql = retryClient(
      override ?? (await createShopifyAdminClient(shop, store)),
    );
    const cache = new MemoryVariantSnapshotStore(),
      creation = new Map<string, string>();
    const product = await syncProductsForShop(shop, {
      prisma: cache,
      sessionStore: store,
      graphqlClient: gql,
      now,
      creation,
    });
    const variants = await cache.variantSnapshot.findMany({ where: { shop } });
    if (variants.some((v) => !creation.has(v.shopifyVariantId)))
      throw Error("Missing product creation date");
    const ids = new Set(variants.map((v) => v.shopifyVariantId));
    const cutoff = +now - 30 * DAY,
      floor = Date.parse(dateOf(cutoff)),
      today = dateOf(+now);
    const last = await db.syncRun.findFirst({
      where: { shop, status: "SUCCESS" },
      orderBy: { startedAt: "desc" },
    });
    const full = await db.syncRun.findFirst({
      where: { shop, status: "SUCCESS", trigger: { endsWith: ":full" } },
      orderBy: { startedAt: "desc" },
    });
    const known = await db.variantSnapshot.findMany({
      where: { shop, inventoryKnown: true },
      select: { shopifyVariantId: true },
    });
    const previousAttempt = await db.syncRun.findFirst({
      where: { shop, status: "FAILED" },
      orderBy: { startedAt: "desc" },
    });
    const rebuild =
      (previousAttempt &&
        last &&
        +previousAttempt.startedAt > +last.startedAt) ||
      known.length !== ids.size ||
      known.some((v) => !ids.has(v.shopifyVariantId)) ||
      !last ||
      !full ||
      +now - +full.startedAt >= 7 * DAY ||
      last.productCount !== variants.length ||
      +now - +last.startedAt >= 30 * DAY;
    const from = rebuild
      ? floor
      : await changedSince(gql, +last.startedAt, floor, +now);
    const orders = await fetchOrdersForSalesVelocity(gql, new Date(from), now);
    const totals = aggregate(orders, ids, from, +now);
    // Only the left edge needs an exact partial-day read on incremental runs.
    const edge =
      from === floor
        ? orders
        : await fetchOrdersForSalesVelocity(
            gql,
            new Date(cutoff),
            new Date(floor + DAY - 1),
          );
    const partial = aggregate(edge, ids, cutoff, floor + DAY - 1);
    const result = await withShopLifecycle(db, shop, () =>
      db.$transaction(
        async (tx) => {
          await assertInstalled(tx, shop, installed);
          const prior = await tx.dailySkuSales.findMany({
            where: { shop, date: { gt: dateOf(floor), lt: dateOf(from) } },
          });
          const sums = new Map<string, number>(),
            counts = new Map<string, number>();
          for (const r of prior) {
            sums.set(
              r.shopifyVariantId,
              (sums.get(r.shopifyVariantId) || 0) + r.unitsSold,
            );
            counts.set(
              r.shopifyVariantId,
              (counts.get(r.shopifyVariantId) || 0) + 1,
            );
          }
          let matched = 0;
          const daily: Prisma.DailySkuSalesCreateManyInput[] = [];
          const points: Prisma.InventoryObservationCreateManyInput[] = [];
          for (const variant of variants) {
            const { id: ignored, updatedAt: ignoredTime, ...fields } = variant;
            const id = variant.shopifyVariantId;
            const saved = await tx.variantSnapshot.upsert({
              where: { shop_shopifyVariantId: { shop, shopifyVariantId: id } },
              create: fields,
              update: fields,
            });
            const quantity = saved.inventoryKnown
              ? saved.inventoryQuantity
              : null;
            points.push({
              shop,
              shopifyVariantId: id,
              observedAt: now,
              availableQuantity: quantity,
              observationStatus:
                quantity == null
                  ? "UNKNOWN"
                  : quantity > 0
                    ? "IN_STOCK"
                    : "OUT_OF_STOCK",
            });
            const created = creation.get(id),
              born = created ? Date.parse(created) : null;
            let units =
              (sums.get(id) || 0) +
              (partial.days.get(id + "|" + dateOf(floor))?.units || 0);
            for (let t = from; t <= +now; t += DAY) {
              const date = dateOf(t),
                value = totals.days.get(id + "|" + date);
              if (t > floor) units += value?.units || 0;
              // No invented zero days before a verified variant existed.
              if (!value && (born === null || born >= t + DAY)) continue;
              daily.push({
                shop,
                shopifyVariantId: id,
                date,
                unitsSold: value?.units ?? 0,
                returns: value?.returns ?? 0,
                dataCompleteness:
                  date === today || born === null || born > t
                    ? "PARTIAL"
                    : "COMPLETE",
                sourceUpdatedAt: value?.updated || now,
              });
            }
            if (units > 0) matched++;
            const complete =
              born !== null &&
              (born > cutoff ||
                (counts.get(id) || 0) >= Math.max(0, (from - floor) / DAY - 1));
            if (!complete)
              throw Error(
                "Missing daily coverage; full reconciliation required",
              );
            const estimate = demand(
              units,
              30,
              [],
              complete,
              born !== null && born > cutoff,
            );
            const data = {
              shop,
              shopifyVariantId: id,
              variantSnapshotId: saved.id,
              unitsSold: units,
              windowDays: 30,
              estimatedDailySales: estimate.used,
              calculatedFrom: new Date(cutoff),
              calculatedTo: now,
              rateDetails: JSON.stringify(estimate),
            };
            await tx.salesVelocity.upsert({
              where: {
                shop_shopifyVariantId_windowDays: {
                  shop,
                  shopifyVariantId: id,
                  windowDays: 30,
                },
              },
              create: data,
              update: data,
            });
          }
          await tx.dailySkuSales.deleteMany({
            where: { shop, date: { gte: dateOf(from) } },
          });
          for (let i = 0; i < daily.length; i += 100)
            await tx.dailySkuSales.createMany({
              data: daily.slice(i, i + 100),
            });
          await tx.inventoryObservation.deleteMany({
            where: { shop, observedAt: now },
          });
          if (points.length)
            await tx.inventoryObservation.createMany({ data: points });
          await tx.variantSnapshot.updateMany({
            where: { shop, syncedAt: { lt: now } },
            data: { inventoryKnown: false },
          });
          const recs = await generateRecommendationsForShop(shop, tx, now);
          const finishedAt = new Date();
          await tx.syncRun.update({
            where: { id: run.id },
            data: {
              trigger: trigger + (rebuild ? ":full" : ":delta"),
              status: "SUCCESS",
              finishedAt,
              fromDate: dateOf(from),
              orderCount: orders.length,
              productCount: product.syncedCount,
            },
          });
          await tx.inventoryObservation.deleteMany({
            where: { shop, observedAt: { lt: new Date(+now - 365 * DAY) } },
          });
          await tx.dailySkuSales.deleteMany({
            where: { shop, date: { lt: dateOf(+now - 365 * DAY) } },
          });
          await tx.syncRun.deleteMany({
            where: { shop, startedAt: { lt: new Date(+now - 90 * DAY) } },
          });
          return {
            ...product,
            ordersScanned: orders.length,
            lineItemsScanned: totals.lines,
            matchedVariants: matched,
            unmatchedLineItems: totals.unmatched,
            skippedCount: totals.unmatched,
            variantsUpdated: variants.length,
            generated: recs.generatedCount,
            windowDays: 30,
            calculatedFrom: new Date(cutoff),
            calculatedTo: now,
            syncStartedAt: now,
            syncFinishedAt: finishedAt,
            lastOrderCreatedAt: orders[0]?.createdAt ?? null,
          };
        },
        { maxWait: 5000, timeout: 60000 },
      ),
    );
    if(result.variantsUpdated>0) await measure(db,shop,installed,"first_sync_success");
    console.info("core_sync_success", {
      trigger,
      mode: rebuild ? "full" : "delta",
      variants: result.variantsUpdated,
      orders: result.ordersScanned,
    });
    return result;
  } catch (e) {
    const errorCode =
      e instanceof ShopifyAdminError
        ? e.code
        : e instanceof Error && e.name === "ShopifyTokenError"
          ? "reauthorization_required"
          : "sync_incomplete";
    const failures = await db.syncRun.count({
      where: {
        shop,
        status: "FAILED",
        startedAt: { gt: new Date(+now - DAY) },
      },
    });
    const wait = Math.max(
      Math.min(24 * 3600000, 15 * 60000 * 2 ** Math.min(failures, 7)),
      e instanceof ShopifyAdminError ? e.retryAfterMs || 0 : 0,
    );
    await db.syncRun.updateMany({
      where: { shop, id: run.id },
      data: {
        status: "FAILED",
        errorCode,
        finishedAt: new Date(),
        nextAttemptAt: new Date(Date.now() + wait),
      },
    });
    console.warn("core_sync_failed", { errorCode, trigger });
    throw new ShopifyAdminError(
      "network_error",
      "Sync incomplete. Check sync status before retrying.",
      503,
    );
  }
}
export async function tick(
  db: PrismaClient,
  store: SessionStore,
  eligible: (shop: string) => boolean,
  now = new Date(),
) {
  const shops = await db.shopSession.findMany({
    where: { isInstalled: true },
    select: { shop: true },
  });
  for (const { shop } of shops) {
    if (!eligible(shop)) continue;
    try {
      const last = await db.syncRun.findFirst({
        where: { shop },
        orderBy: { startedAt: "desc" },
      });
      if (
        last &&
        (+now < +(last.nextAttemptAt ?? 0) ||
          +now - +last.startedAt <
            (last.status === "SUCCESS"
              ? DAY
              : last.status === "RUNNING"
                ? 1800000
                : 0))
      )
        continue;
      await runSync(db, store, shop, "daily", now);
    } catch {
      console.warn("core_shop_deferred");
    }
  }
}
