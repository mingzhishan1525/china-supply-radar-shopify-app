import type {
  RecommendationRecord,
  SupplierMappingRecord,
  SupplierRecord,
} from "../supplyChain.ts";
import type { VariantSnapshot } from "../productSync.ts";

export type SanitizedSkuItem = {
  skuRef: string;
  productLabel: string;
  currentInventory: number;
  estimatedDailySales: number | null;
  inventoryCoverDays: number | null;
  stockoutDate: string | null;
  latestReorderDate: string | null;
  riskLevel: string;
  riskReason: string;
  factoryLeadTimeDays: number | null;
  reorderBufferDays: number | null;
  moq: number | null;
  supplierRegion: string | null;
};

export type SanitizedHolidayContext = {
  name: string;
  startsOn: string;
  endsOn: string;
  recommendedBufferDays: number;
};

export type SanitizedInventoryContext = {
  generatedAt: string;
  totalTrackedSkus: number;
  includedSkus: number;
  summary: {
    criticalCount: number;
    highCount: number;
    mediumCount: number;
    lowCount: number;
    missingSetupCount: number;
  };
  upcomingChinaHolidays: SanitizedHolidayContext[];
  items: SanitizedSkuItem[];
};

const CHINA_HOLIDAY_CALENDAR: SanitizedHolidayContext[] = [
  {
    name: "Chinese New Year 2027",
    startsOn: "2027-02-06",
    endsOn: "2027-02-20",
    recommendedBufferDays: 45,
  },
  {
    name: "Labor Day 2027",
    startsOn: "2027-05-01",
    endsOn: "2027-05-05",
    recommendedBufferDays: 21,
  },
  {
    name: "National Day Golden Week 2027",
    startsOn: "2027-10-01",
    endsOn: "2027-10-07",
    recommendedBufferDays: 30,
  },
];

const RISK_PRIORITY: Record<string, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  pending_setup: 3,
  pending_sales: 4,
  low: 5,
};

const PII_PATTERN = /([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}|\+?\d[\d\s\-()]{7,}\d)/g;

/**
 * Strips all merchant PII, customer data, shop domains, and supplier contact details.
 * Only deterministic aggregated SKU metrics and China supply-chain lead times leave the server.
 */
export function buildSanitizedInventoryContext(input: {
  variants: VariantSnapshot[];
  recommendations: RecommendationRecord[];
  mappings: SupplierMappingRecord[];
  suppliers: SupplierRecord[];
  maxItems?: number;
  now?: Date;
}): SanitizedInventoryContext {
  const now = input.now ?? new Date();
  const maxItems = Math.max(1, Math.min(input.maxItems ?? 25, 100));

  const variantById = new Map<string, VariantSnapshot>();
  for (const variant of input.variants) {
    const key = variant.id || variant.shopifyVariantId;
    variantById.set(key, variant);
    variantById.set(variant.shopifyVariantId, variant);
  }

  const mappingByVariant = new Map<string, SupplierMappingRecord>();
  for (const mapping of input.mappings) {
    mappingByVariant.set(mapping.variantSnapshotId, mapping);
  }

  const supplierById = new Map<string, SupplierRecord>();
  for (const supplier of input.suppliers) {
    if (supplier.id) {
      supplierById.set(supplier.id, supplier);
    }
  }

  const summary = {
    criticalCount: 0,
    highCount: 0,
    mediumCount: 0,
    lowCount: 0,
    missingSetupCount: 0,
  };

  for (const rec of input.recommendations) {
    if (rec.riskLevel === "critical") summary.criticalCount += 1;
    else if (rec.riskLevel === "high") summary.highCount += 1;
    else if (rec.riskLevel === "medium") summary.mediumCount += 1;
    else if (rec.riskLevel === "low") summary.lowCount += 1;
    else summary.missingSetupCount += 1;
  }

  const sorted = [...input.recommendations].sort((a, b) => {
    const rankDiff = (RISK_PRIORITY[a.riskLevel] ?? 9) - (RISK_PRIORITY[b.riskLevel] ?? 9);
    if (rankDiff !== 0) return rankDiff;
    const coverA = a.inventoryCoverDays ?? 9999;
    const coverB = b.inventoryCoverDays ?? 9999;
    return coverA - coverB;
  });

  const items: SanitizedSkuItem[] = sorted.slice(0, maxItems).map((rec, index) => {
    const variant = variantById.get(rec.variantSnapshotId);
    const mapping = mappingByVariant.get(rec.variantSnapshotId);
    const supplier = mapping ? supplierById.get(mapping.supplierId) : undefined;

    const rawSku = variant?.sku?.trim();
    const skuRef = rawSku ? scrubText(rawSku, 40) : `SKU-${index + 1}`;
    const rawTitle = variant
      ? `${variant.productTitle}${variant.title && variant.title !== "Default Title" ? ` - ${variant.title}` : ""}`
      : skuRef;

    const regionParts = [supplier?.province, supplier?.country].filter(Boolean);
    const supplierRegion = regionParts.length ? scrubText(regionParts.join(", "), 48) : null;

    return {
      skuRef,
      productLabel: scrubText(rawTitle, 72),
      currentInventory: rec.currentInventory,
      estimatedDailySales: rec.estimatedDailySales,
      inventoryCoverDays: rec.inventoryCoverDays,
      stockoutDate: toIsoDate(rec.stockoutDate),
      latestReorderDate: toIsoDate(rec.latestReorderDate),
      riskLevel: rec.riskLevel,
      riskReason: scrubText(rec.reason, 160),
      factoryLeadTimeDays: mapping?.factoryLeadTimeDays ?? supplier?.leadTimeDays ?? null,
      reorderBufferDays: mapping?.reorderBufferDays ?? null,
      moq: mapping?.moq ?? supplier?.moq ?? null,
      supplierRegion,
    };
  });

  const upcomingChinaHolidays = CHINA_HOLIDAY_CALENDAR.filter(
    (holiday) => Date.parse(holiday.endsOn) >= now.getTime(),
  );

  return {
    generatedAt: now.toISOString().slice(0, 10),
    totalTrackedSkus: input.recommendations.length,
    includedSkus: items.length,
    summary,
    upcomingChinaHolidays,
    items,
  };
}

function scrubText(value: string, maxLength: number): string {
  return value
    .replace(PII_PATTERN, "[REDACTED]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}

function toIsoDate(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString().slice(0, 10);
}
