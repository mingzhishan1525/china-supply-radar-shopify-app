import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PrismaClient } from "@prisma/client";
import {
  DAY,
  demand,
  planDates,
  type Schedule,
} from "../domain/intelligence.ts";
import { calculateReorderRecommendation } from "../domain/reorder.ts";
import {
  runSync,
  retryClient,
  syncStatus,
  aggregate,
  tick,
} from "./coreSync.ts";
import { MemorySessionStore } from "./sessionStore.ts";
import { deleteShopDataForShop } from "./webhooks.ts";
import {
  ShopifyAdminError,
  type ShopifyGraphqlClient,
} from "../shopify/adminClient.ts";
import { generateRecommendationsForShop } from "./supplyChain.ts";

const now = new Date("2026-12-20T12:00Z");
const x: Schedule = {
  basis: "calendar",
  production: 35,
  shipping: 30,
  customs: 0,
  receiving: 0,
  ramp: 0,
  buffer: 0,
  closures: [["2027-02-05", "2027-02-13"]],
};
for (const [date, plain, adjusted, skip] of [
  ["2026-12-20", "01-24", "01-24", 0],
  ["2027-01-05", "02-09", "02-18", 9],
  ["2027-01-20", "02-24", "03-05", 9],
  ["2027-02-08", "03-15", "03-20", 5],
] as const)
  test("Day 0 " + date, () => {
    const r = planDates(Date.parse(date), x, 85);
    assert.deepEqual(
      [r.theoretical, r.completion, r.closedDays],
      ["2027-" + plain, "2027-" + adjusted, skip],
    );
    assert.equal(Date.parse(r.arrival) - Date.parse(r.completion), 30 * DAY);
  });
test("overlap, working week and separate logistics", () => {
  const r = planDates(
    Date.parse("2027-02-04"),
    {
      ...x,
      production: 1,
      shipping: 2,
      customs: 3,
      receiving: 4,
      ramp: 1,
      basis: "weekdays",
      closures: [...x.closures, ["2027-02-08", "2027-02-13"]],
    },
    20,
  );
  assert.equal(r.completion, "2027-02-15");
  assert.equal(r.arrival, "2027-02-24");
});
test("backward plan agrees with forward engine", () => {
  for (let n = 0; n < 85; n++) {
    const s = {
      ...x,
      production: 5,
      shipping: 2,
      buffer: 2,
      ramp: 4,
      basis: "weekdays" as const,
      closures: [
        ...x.closures,
        ["2027-02-23", "2027-02-25"] as [string, string],
      ],
    };
    const due = Date.parse("2027-01-10") + n * DAY;
    const t = Date.parse(planDates(due, s, 0).latest);
    assert.ok(Date.parse(planDates(t, s, 0).arrival) + s.buffer * DAY <= due);
    assert.ok(
      Date.parse(planDates(t + DAY, s, 0).arrival) + s.buffer * DAY > due,
    );
  }
});
const full = { start: 0, end: 30 * DAY, quantity: 1, units: 150 };
test("known intervals: 30 vs 15 days, use actual risk thresholds", () => {
  const d = demand(150, 30, [
    { ...full, end: 15 * DAY },
    { ...full, start: 15 * DAY, quantity: 0, units: 0 },
  ]);
  assert.deepEqual([d.calendar, d.inStock], [5, 10]);
  const outcomes = [d.calendar, d.used].map((unitsPerDay) => {
    const r = calculateReorderRecommendation(
      {
        productTitle: "a",
        variantTitle: "b",
        shopifyVariantId: "v",
        inventoryQuantity: 150,
        unitsPerDay,
      },
      { productionLeadTimeDays: 14, shippingLeadTimeDays: 0, bufferDays: 7 },
      [],
      now,
    );
    return [
      r.inventoryCoverageDays,
      (Date.parse(r.latestReorderDate!) - +now) / DAY,
      r.riskLevel,
    ];
  });
  assert.deepEqual(outcomes, [
    [30, 9, "medium"],
    [15, -6, "critical"],
  ]);
});
test("out all month and unknown are distinct", () => {
  assert.equal(
    demand(0, 30, [{ ...full, quantity: 0, units: 0 }]).reason,
    "NO_IN_STOCK_TIME",
  );
  assert.equal(demand(0, 30, []).stock, "UNKNOWN");
});
test("all stocked, partial-day and zero", () => {
  assert.equal(demand(150, 30, [full]).inStock, 5);
  assert.equal(demand(0, 30, [{ ...full, units: 0 }]).used, 0);
  const a = demand(150, 30, [
    { ...full, end: DAY * 29.5 },
    { ...full, start: DAY * 29.5, units: 0, quantity: 0 },
  ]);
  assert.equal(a.inStock, 150 / 29.5);
  assert.equal(a.stock, "PARTIAL");
});
test("new, incomplete, gaps and overlapping periods", () => {
  assert.equal(demand(150, 30, [full], true, true).reason, "NEW_SKU");
  assert.equal(demand(150, 30, [full], false).inStock, null);
  assert.equal(
    demand(150, 30, [{ ...full, start: 1 }]).reason,
    "GAPS_IN_OBSERVATIONS",
  );
  assert.throws(() => demand(150, 30, [full, full]));
});
test("backoff and server limits", async () => {
  let n = 0;
  const waits: number[] = [];
  const g = retryClient(
    {
      shop: "s",
      graphql: async <T>() => {
        if (n++ < 3)
          throw Object.assign(new ShopifyAdminError("throttled", "slow"), {
            retryAfterMs: 1500,
          });
        return 5 as T;
      },
    },
    async (ms) => {
      waits.push(ms);
    },
  );
  assert.equal(await g.graphql("q"), 5);
  assert.ok(waits[0] >= 1500 && waits[1] >= 2000 && waits[2] >= 4000);
});
const shop = "a.invalid",
  peer = "b.invalid",
  id = "v1",
  at = +now - DAY;
function order(q = 5) {
  return {
    id: "o1",
    createdAt: new Date(at).toISOString(),
    cancelledAt: null,
    lineItems: {
      nodes: [{ variant: { id }, currentQuantity: q, quantity: 5 }],
    },
  };
}
test("cancelled, removed and duplicate orders", () => {
  const data = aggregate(
    [
      order(3),
      order(3),
      { ...order(), id: "2", cancelledAt: now.toISOString() },
    ],
    new Set([id]),
    0,
    +now,
  );
  assert.deepEqual(
    [...data.days.values()].map((x) => [x.units, x.returns]),
    [[3, 2]],
  );
  assert.throws(() => aggregate([order(6)], new Set([id]), 0, +now));
});
function mock(q: number, stock: number | null = 10): ShopifyGraphqlClient {
  return {
    shop,
    graphql: async <T>(query: string, vars?: Record<string, unknown>) => {
      if (query.includes("ProductsForSync"))
        return {
          products: {
            nodes: [
              {
                id: "a",
                title: "A",
                variants: {
                  nodes: [
                    {
                      id,
                      title: "V",
                      sku: "SKU",
                      inventoryQuantity: stock,
                      createdAt: "2026-01-01T00:00Z",
                    },
                  ],
                },
              },
            ],
          },
        } as T;
      if (query.includes("query Changed"))
        return {
          orders: {
            nodes: [{ createdAt: order().createdAt }],
            pageInfo: { hasNextPage: false },
          },
        } as T;
      if (query.includes("OrdersForSalesVelocity"))
        return { orders: { nodes: [order(q)] } } as T;
      throw Error("unexpected request");
    },
  };
}
async function fixture(
  fn: (db: PrismaClient, s: MemorySessionStore) => Promise<void>,
) {
  const dir = mkdtempSync(join(tmpdir(), "csr-"));
  const db = new PrismaClient({
    datasourceUrl: "file:" + join(dir, "sandbox.db"),
  });
  const store = new MemorySessionStore();
  try {
    for (const m of readdirSync("prisma/migrations")
      .filter((s) => /^\d/.test(s))
      .sort()) {
      const sql = readFileSync(
        "prisma/migrations/" + m + "/migration.sql",
        "utf8",
      );
      for (const part of sql.replace(/--[^\n]*/g, "").split(";"))
        if (part.trim()) await db.$executeRawUnsafe(part);
    }
    for (const name of [shop, peer]) {
      await db.shopSession.create({
        data: {
          shop: name,
          accessTokenEncrypted: "fixture",
          scope: "read_orders",
          installedAt: now,
        },
      });
      await store.save({
        shop: name,
        accessToken: "fixture",
        scope: "read_orders",
        installedAt: now.toISOString(),
      });
    }
    await fn(db, store);
  } finally {
    await db.$disconnect();
    rmSync(dir, { recursive: true, force: true });
  }
}
test("SQLite migration, single-flight, delta refund, stale and retained history", () =>
  fixture(async (db, s) => {
    const a = runSync(db, s, shop, "manual", now, mock(5));
    assert.equal(a, runSync(db, s, shop, "daily", now, mock(5)));
    await a;
    assert.equal(await db.syncRun.count(), 1);
    const t = new Date(+now + DAY);
    await runSync(db, s, shop, "manual", t, mock(3));
    assert.equal(
      (await db.syncRun.findFirstOrThrow({ orderBy: { startedAt: "desc" } }))
        .trigger,
      "manual:delta",
    );
    const row = await db.dailySkuSales.findFirstOrThrow({
      where: { date: "2026-12-19" },
    });
    assert.deepEqual([row.unitsSold, row.returns], [3, 2]);
    assert.equal((await db.salesVelocity.findFirstOrThrow()).unitsSold, 3);
    assert.equal(
      (await syncStatus(db, shop, new Date(+t + 2 * DAY))).stale,
      true,
    );
    assert.equal((await syncStatus(db, peer, t)).state, "NEVER");
    await runSync(db, s, shop, "manual", new Date(+now + 65 * DAY), mock(0));
    assert.equal(
      await db.dailySkuSales.count({ where: { date: "2026-12-19" } }),
      1,
    );
    assert.equal(
      await db.dailySkuSales.count({ where: { date: "2027-01-01" } }),
      0,
    );
  }));
test("multi-location Shopify aggregate and missing inventory", () =>
  fixture(async (db, s) => {
    await runSync(db, s, shop, "manual", now, mock(5, 4 + 6));
    assert.equal(
      (await db.inventoryObservation.findFirstOrThrow()).availableQuantity,
      10,
    );
    await runSync(db, s, shop, "manual", new Date(+now + DAY), mock(5, null));
    assert.equal(
      (
        await db.inventoryObservation.findFirstOrThrow({
          where: { observationStatus: "UNKNOWN" },
        })
      ).availableQuantity,
      null,
    );
    assert.equal(
      (await db.recommendation.findFirstOrThrow()).reason,
      "inventory_unknown",
    );
  }));
test("failure does not advance success, next run recovers, uninstallation erases only one shop", () =>
  fixture(async (db, s) => {
    await runSync(db, s, shop, "manual", now, mock(5));
    await assert.rejects(
      runSync(db, s, shop, "manual", new Date(+now + 5000), mock(99)),
    );
    const state = await syncStatus(db, shop, now);
    assert.equal(state.state, "FAILED");
    assert.equal(+state.asOf!, +now);
    assert.equal(await db.inventoryObservation.count(), 1);
    await runSync(db, s, shop, "daily", new Date(+now + DAY), mock(3));
    assert.equal((await syncStatus(db, shop, now)).state, "SUCCESS");
    await db.syncRun.create({
      data: {
        shop: peer,
        startedAt: now,
        trigger: "manual",
        status: "SUCCESS",
      },
    });
    await deleteShopDataForShop(shop, s, [db]);
    assert.equal(await db.syncRun.count(), 1);
    assert.equal(await db.dailySkuSales.count(), 0);
    assert.equal(await db.inventoryObservation.count(), 0);
    await tick(db, s, (name) => name === shop, now);
    assert.equal(await db.syncRun.count(), 1);
  }));
test("scheduled SKU recommendations use supplier calendar", () =>
  fixture(async (db, s) => {
    const t = new Date("2027-01-20");
    await runSync(db, s, shop, "manual", t, mock(5));
    const v = await db.variantSnapshot.findFirstOrThrow();
    const a = await db.supplier.create({
      data: { shop, name: "A", schedule: JSON.stringify(x) },
    });
    await db.supplierMapping.create({
      data: {
        shop,
        variantSnapshotId: v.id,
        supplierId: a.id,
        factoryLeadTimeDays: 1,
      },
    });
    await db.salesVelocity.updateMany({
      where: { shop },
      data: { estimatedDailySales: 1 },
    });
    const rec = (await generateRecommendationsForShop(shop, db, t))
      .recommendations[0];
    assert.equal(JSON.parse(rec.scheduleDetails!).completion, "2027-03-05");
  }));
import { transactKit } from "./supplierKit.ts";
import { asCSV, parseCSV, fromCell } from "../domain/supplierCsv.ts";
const caps = { supplierLimit: 5, skuLimit: 50, allowed: null };
const abc = [
  "Factory",
  "a@example.invalid",
  "SKU",
  35,
  12,
  "125.50",
  "USD",
  'Large, "blue"\n2nd line',
];
test("CSV quoting, UTF-8, multiline and spreadsheet protection", () => {
  const fields = [
    "=1+1",
    " +SUM(A1)",
    "-1",
    "@link",
    "\tcmd",
    "'literal",
    "工厂,一",
    "a\nb",
  ];
  const exported = asCSV([fields]),
    cells = parseCSV(exported)[1];
  for (const val of cells.slice(0, 5)) assert.equal(val[0], "'");
  assert.deepEqual(cells.map(fromCell), fields);
  assert.throws(() => parseCSV('a\n"unterminated'));
});
test("CSV preview, explicit mapping, supplier reuse, isolation, stale confirmation and export", () =>
  fixture(async (db, s) => {
    await runSync(db, s, shop, "manual", now, mock(5));
    const kit = (action: string, text: string, extra = {}) =>
      transactKit(
        db,
        shop,
        now.toISOString(),
        { action, text, ...extra },
        caps,
      );
    const text = asCSV([abc, [...abc.slice(0, 2), "", ...abc.slice(3)]]);
    const p = await kit("preview", text);
    assert.ok("digest" in p && p.results!.every((r) => !r.errors.length));
    assert.equal(await db.supplier.count(), 0);
    await kit("commit", text, { digest: p.digest });
    assert.equal(await db.supplier.count(), 1);
    assert.equal(await db.supplierMapping.count(), 1);
    await assert.rejects(kit("commit", text, { digest: p.digest }));
    const exp = await kit("export", "");
    assert.ok("csv" in exp && parseCSV(exp.csv!)[1][7] === abc[7]);
    const change = text.replaceAll("35", "45");
    const preview = await kit("preview", change);
    assert.ok("digest" in preview && preview.results![0].conflicts.length > 0);
    await assert.rejects(kit("commit", change, { digest: preview.digest }));
    await kit("commit", change, { digest: preview.digest, accept: true });
    assert.equal((await db.supplier.findFirstOrThrow()).leadTimeDays, 45);
    const exported = await transactKit(
      db,
      peer,
      now.toISOString(),
      { action: "export" },
      caps,
    );
    assert.ok("count" in exported && exported.count === 0);
    const ready = await kit("preview", "name,days\nExample,23", {
      mapping: ["supplier_name", "lead_time_days"],
    });
    assert.ok("results" in ready && ready.results![0].errors.length === 0);
    await assert.rejects(kit("preview", "supplier_name,unsupported\nA,23"));
  }));
test("CSV duplicate SKU, invalid money, cross-shop matching and quota", () =>
  fixture(async (db, s) => {
    await runSync(db, s, shop, "manual", now, mock(5));
    for (const [name, text, limit] of [
      [shop, asCSV([abc, abc]), caps],
      [peer, asCSV([abc]), caps],
      [shop, asCSV([abc]), { ...caps, supplierLimit: 0 }],
      [shop, asCSV([[...abc.slice(0, 5), "1", "zzz", ""]]), caps],
    ] as const) {
      const result = await transactKit(
        db,
        name,
        now.toISOString(),
        { action: "preview", text },
        limit,
      );
      assert.ok(
        "results" in result && result.results!.some((r) => r.errors.length),
      );
    }
  }));
test("CSV late write failure rolls back the batch", () =>
  fixture(async (db, s) => {
    await runSync(db, s, shop, "manual", now, mock(5));
    const text = asCSV([abc]),
      preview = await transactKit(
        db,
        shop,
        now.toISOString(),
        { action: "preview", text },
        caps,
      );
    assert.ok("digest" in preview);
    await db.$executeRawUnsafe(
      "CREATE TRIGGER fixture_error BEFORE INSERT ON SupplierMapping BEGIN SELECT RAISE(ABORT,'forced'); END",
    );
    await assert.rejects(
      transactKit(
        db,
        shop,
        now.toISOString(),
        { action: "commit", text, digest: preview.digest },
        caps,
      ),
    );
    assert.equal(await db.supplier.count(), 0);
  }));
test("uninstall during fetch cannot repopulate records", () =>
  fixture(async (db, s) => {
    const client = mock(5),
      original = client.graphql;
    client.graphql = async <T>(q: string, v?: Record<string, unknown>) => {
      await db.shopSession.deleteMany({ where: { shop } });
      return original<T>(q, v);
    };
    await assert.rejects(runSync(db, s, shop, "daily", now, client));
    assert.equal(await db.dailySkuSales.count(), 0);
  }));
import { observedRate } from "./observed.ts";
test("time-matched order lines exclude stockout sales; no inferred gaps", () => {
  const end = +now,
    start = end - 30 * DAY;
  const rows = [
    { ...order(5), createdAt: new Date(start + DAY).toISOString() },
    { ...order(3), id: "o2" },
  ];
  const d = observedRate(
    rows,
    id,
    end,
    [
      { start: "", status: "in" },
      { start: new Date(end - 15 * DAY).toISOString(), status: "out" },
    ],
    true,
    false,
  );
  assert.equal(d.inStock, 5 / 15);
  assert.equal(d.calendar, 8 / 30);
  assert.equal(
    observedRate(rows, id, end, [{ start: "", status: "unknown" }], true, false)
      .inStock,
    null,
  );
});
import { createShopifyAdminClient } from "../shopify/adminClient.ts";
test("GraphQL throttle and HTTP 429 honor restore rate and retry headers", async () => {
  const sessions = new MemorySessionStore();
  await sessions.save({ shop, scope: "read_orders", accessToken: "fixture" });
  let n = 0;
  const api = await createShopifyAdminClient(shop, sessions, {
    fetchImpl: async () => {
      n++;
      if (n === 1)
        return new Response(null, {
          status: 429,
          headers: { "Retry-After": "2" },
        });
      if (n === 2)
        return Response.json({
          errors: [{ message: "Throttle", extensions: { code: "THROTTLED" } }],
          extensions: {
            cost: {
              requestedQueryCost: 160,
              throttleStatus: { currentlyAvailable: 10, restoreRate: 50 },
            },
          },
        });
      return Response.json({ data: { ok: true } });
    },
  });
  const delays: number[] = [];
  assert.deepEqual(
    await retryClient(api, async (d) => {
      delays.push(d);
    }).graphql("query"),
    { ok: true },
  );
  assert.ok(delays[0] >= 2000 && delays[1] >= 3000);
});
test("scheduled failure isolates shops and backoff avoids repeated attempts", () =>
  fixture(async (db, s) => {
    const original = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = async (url, init) => {
      calls++;
      if (String(url).includes(shop + "/"))
        return new Response(null, { status: 401 });
      const { query, variables } = JSON.parse(String(init?.body));
      return Response.json({ data: await mock(5).graphql(query, variables) });
    };
    try {
      const t = new Date();
      await tick(db, s, () => true, t);
      assert.equal((await syncStatus(db, shop, t)).state, "FAILED");
      assert.equal((await syncStatus(db, peer, t)).state, "SUCCESS");
      const first = calls;
      await tick(db, s, () => true, new Date(+t + 1000));
      assert.equal(calls, first);
    } finally {
      globalThis.fetch = original;
    }
  }));
