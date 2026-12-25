import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  calculateStoreDailySales,
  formatDailySalesKpiValue,
  selectCanonicalSalesVelocity,
} from "./dailySalesKpi.ts";

function buildTestStoreVelocity(activeSales: Array<{ id: string; rate: number; windowDays?: number }>, totalSkus = 26) {
  const rows = activeSales.map((item) => ({
    variantSnapshotId: item.id,
    shopifyVariantId: `gid://shopify/ProductVariant/${item.id}`,
    windowDays: item.windowDays ?? 30,
    estimatedDailySales: item.rate,
  }));
  for (let i = rows.length; i < totalSkus; i += 1) {
    rows.push({
      variantSnapshotId: `zero-${i}`,
      shopifyVariantId: `gid://shopify/ProductVariant/zero-${i}`,
      windowDays: 30,
      estimatedDailySales: 0,
    });
  }
  return rows;
}

describe("dailySalesKpi (CSR_L38_CONVERSION_HOTFIX_001)", () => {
  it("matches exact Order #1005 scenario (1 SKU at 1.00/d + 25 zero-sale SKUs) both before and after recommendations", () => {
    const velocity = buildTestStoreVelocity([{ id: "minimal-snowboard", rate: 1 }], 26);

    assert.equal(calculateStoreDailySales(velocity, []), 1);
    assert.equal(formatDailySalesKpiValue(velocity, [], false), "1.00 units/day");

    const recommendations = [{ estimatedDailySales: 1 }, { estimatedDailySales: null }];
    assert.equal(calculateStoreDailySales(velocity, recommendations), 1);
    assert.equal(formatDailySalesKpiValue(velocity, recommendations, false), "1.00 units/day");
  });

  it("sums multiple selling SKUs consistently with the SKU velocity table", () => {
    const velocity = buildTestStoreVelocity(
      [
        { id: "sku-a", rate: 1.0 },
        { id: "sku-b", rate: 2.5 },
      ],
      26,
    );

    assert.equal(calculateStoreDailySales(velocity, []), 3.5);
    assert.equal(formatDailySalesKpiValue(velocity, [], false), "3.50 units/day");
  });

  it("does not round low-volume single-unit 30-day sales down to 0.0", () => {
    const velocity = buildTestStoreVelocity([{ id: "sku-low", rate: 1 / 30 }], 26);

    assert.equal(formatDailySalesKpiValue(velocity, [], false), "0.03 units/day");
  });

  it("shows 0.00 units/day for synced stores with zero orders (no fabricated sales)", () => {
    const velocity = buildTestStoreVelocity([], 26);

    assert.equal(calculateStoreDailySales(velocity, []), 0);
    assert.equal(formatDailySalesKpiValue(velocity, [], false), "0.00 units/day");
  });

  it("shows Pending before order sync completes in live mode", () => {
    assert.equal(calculateStoreDailySales([], []), null);
    assert.equal(formatDailySalesKpiValue([], [], false), "Pending");
    assert.equal(formatDailySalesKpiValue([], [], true), "0.00 units/day");
  });

  it("selects only the canonical 30-day window and deduplicates variant rows", () => {
    const rows = [
      { variantSnapshotId: "sku-a", windowDays: 30, estimatedDailySales: 1 },
      { variantSnapshotId: "sku-a", windowDays: 7, estimatedDailySales: 3 },
      { variantSnapshotId: "sku-a", windowDays: 30, estimatedDailySales: 1 },
      { variantSnapshotId: "sku-b", windowDays: 30, estimatedDailySales: 0.5 },
    ];

    const canonical = selectCanonicalSalesVelocity(rows);
    assert.equal(canonical.length, 2);
    assert.equal(calculateStoreDailySales(rows, []), 1.5);
    assert.equal(formatDailySalesKpiValue(rows, [], false), "1.50 units/day");
  });

  it("falls back safely to recommendation rows when salesVelocity is empty", () => {
    const recommendations = [
      { estimatedDailySales: 1.25 },
      { estimatedDailySales: null },
      { estimatedDailySales: 0.75 },
    ];

    assert.equal(calculateStoreDailySales([], recommendations), 2);
    assert.equal(formatDailySalesKpiValue([], recommendations, false), "2.00 units/day");
    assert.equal(formatDailySalesKpiValue([], [{ estimatedDailySales: null }], false), "Pending");
  });
});
