import {
  DAY,
  demand,
  planDates,
  type Schedule,
} from "../domain/intelligence.ts";
import { fetchOrdersForSalesVelocity } from "./ordersSync.ts";
import { aggregate, retryClient, syncStatus } from "./coreSync.ts";
import { createShopifyAdminClient } from "../shopify/adminClient.ts";
import type { PrismaClient } from "@prisma/client";
import type { SessionStore } from "./sessionStore.ts";
import { KitError } from "./supplierKit.ts";
type State = { start: string; status: "in" | "out" | "unknown" };
type Orders = Awaited<ReturnType<typeof fetchOrdersForSalesVelocity>>;
export function observedRate(
  orders: Orders,
  id: string,
  end: number,
  states: State[],
  complete: boolean,
  newItem: boolean,
) {
  const start = end - 30 * DAY;
  if (
    !Array.isArray(states) ||
    !states.length ||
    states.length > 100 ||
    states.some((s) => !s || !["in", "out", "unknown"].includes(s.status))
  )
    throw new KitError("Supply observed intervals.");
  const times = states.map((s, i) => (i === 0 ? start : Date.parse(s.start)));
  if (
    times.some(
      (t, i) => !Number.isFinite(t) || t >= end || (i > 0 && t <= times[i - 1]),
    )
  )
    throw new KitError(
      "Enter changes in chronological order inside the observation window.",
    );
  const ids = new Set([id]);
  const sum = (from: number, until: number) =>
    [...aggregate(orders, ids, from, until).days.values()].reduce(
      (n, v) => n + v.units,
      0,
    );
  const periods = states.map(({ status }, i) => {
    const t = times[i],
      to = times[i + 1] ?? end;
    return {
      start: t - start,
      end: to - start,
      quantity: status === "unknown" ? null : status === "in" ? 1 : 0,
      units: sum(t, i === times.length - 1 ? to : to - 1),
    };
  });
  return demand(sum(start, end), 30, periods, complete, newItem);
}
export async function compareObserved(
  db: PrismaClient,
  store: SessionStore,
  shop: string,
  body: { id: string; asOf: string; confirmed: boolean; states: State[] },
  allowed: Set<string> | null,
) {
  const status = await syncStatus(db, shop);
  if (
    status.stale ||
    !status.asOf ||
    status.asOf.toISOString() !== body.asOf ||
    body.confirmed !== true ||
    typeof body.id !== "string" ||
    (allowed && !allowed.has(body.id))
  )
    throw new KitError("Refresh and confirm the observation window.");
  const variant = await db.variantSnapshot.findFirst({
    where: { shop, id: body.id },
  });
  if (!variant) throw new KitError("Variant unavailable");
  const saved = await db.salesVelocity.findFirst({
    where: { shop, variantSnapshotId: body.id, windowDays: 30 },
  });
  if (!saved?.rateDetails || +saved.calculatedTo !== +status.asOf)
    throw new KitError("Sync this variant first.");
  const prior = JSON.parse(saved.rateDetails);
  if (
    !(await store.load(shop))?.scope
      .split(",")
      .map((x) => x.trim())
      .includes("read_orders")
  )
    throw new KitError("Order access required.");
  const client = retryClient(await createShopifyAdminClient(shop, store));
  const orders = await fetchOrdersForSalesVelocity(
    client,
    saved.calculatedFrom,
    saved.calculatedTo,
  );
  const rate = observedRate(
    orders,
    variant.shopifyVariantId,
    +saved.calculatedTo,
    body.states,
    prior.reason !== "INCOMPLETE_SALES",
    prior.reason === "NEW_SKU",
  );
  if (Math.round(rate.calendar * 30) !== saved.unitsSold)
    throw new KitError("Sales have changed. Sync again before comparing.");
  const m = await db.supplierMapping.findFirst({
    where: { shop, variantSnapshotId: body.id },
  });
  const supplier =
    m &&
    (await db.supplier.findFirst({
      where: { shop, id: m.supplierId, isActive: true },
    }));
  function scenario(speed: number | null) {
    if (!speed || !variant?.inventoryKnown || variant.inventoryQuantity <= 0)
      return null;
    const cover = Math.floor(variant.inventoryQuantity / speed);
    let latest: string | null = null;
    if (m && supplier) {
      const schedule: Schedule = supplier.schedule
        ? JSON.parse(supplier.schedule)
        : {
            production: m.factoryLeadTimeDays,
            shipping: 0,
            customs: 0,
            receiving: 0,
            ramp: 0,
            buffer: m.reorderBufferDays,
            basis: "calendar",
            closures: [],
          };
      latest = planDates(Date.parse(body.asOf), schedule, cover).latest;
    }
    return { cover, latest };
  }
  return {
    rate,
    calendar: scenario(rate.calendar),
    observed: scenario(rate.inStock),
  };
}
