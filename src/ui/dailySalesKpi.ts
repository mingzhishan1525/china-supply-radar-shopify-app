export type DailySalesVelocityRow = {
  variantSnapshotId?: string | null;
  shopifyVariantId?: string | null;
  windowDays?: number | null;
  estimatedDailySales: number;
};

export type DailySalesRecommendationRow = {
  estimatedDailySales: number | null;
};

export function selectCanonicalSalesVelocity<T extends DailySalesVelocityRow>(rows: T[]): T[] {
  if (!rows.length) {
    return [];
  }

  let scoped = rows;
  if (rows.some((row) => row.windowDays === 30)) {
    scoped = rows.filter((row) => row.windowDays === 30);
  } else {
    const finiteWindows = rows
      .map((row) => row.windowDays)
      .filter((value): value is number => typeof value === "number" && Number.isFinite(value) && value > 0);
    if (finiteWindows.length > 0) {
      const targetWindow = Math.max(...finiteWindows);
      scoped = rows.filter((row) => row.windowDays === targetWindow);
    }
  }

  const seen = new Set<string>();
  const deduped: T[] = [];
  for (const row of scoped) {
    const key = row.variantSnapshotId || row.shopifyVariantId;
    if (!key) {
      deduped.push(row);
      continue;
    }
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    deduped.push(row);
  }
  return deduped;
}

export function calculateStoreDailySales(
  salesVelocity: DailySalesVelocityRow[],
  recommendations: DailySalesRecommendationRow[],
): number | null {
  const canonical = selectCanonicalSalesVelocity(salesVelocity);
  if (canonical.length > 0) {
    return canonical.reduce((sum, row) => {
      const value = Number.isFinite(row.estimatedDailySales) ? Math.max(0, row.estimatedDailySales) : 0;
      return sum + value;
    }, 0);
  }

  const finiteRecs = recommendations.filter(
    (row): row is { estimatedDailySales: number } =>
      typeof row.estimatedDailySales === "number" && Number.isFinite(row.estimatedDailySales),
  );
  if (finiteRecs.length > 0) {
    return finiteRecs.reduce((sum, row) => sum + Math.max(0, row.estimatedDailySales), 0);
  }

  return null;
}

export function formatDailySalesKpiValue(
  salesVelocity: DailySalesVelocityRow[],
  recommendations: DailySalesRecommendationRow[],
  demoMode: boolean,
): string {
  const total = calculateStoreDailySales(salesVelocity, recommendations);
  if (total === null) {
    return demoMode ? "0.00 units/day" : "Pending";
  }
  return `${total.toFixed(2)} units/day`;
}
