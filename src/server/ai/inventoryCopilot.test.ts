import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildSanitizedInventoryContext } from "./sanitizer.ts";
import { MemoryAiUsageStore } from "./usageStore.ts";
import {
  AiCopilotError,
  getAiUsageSummaryForShop,
  parseAndValidateAnalysis,
  runAiInventoryCopilot,
} from "./inventoryCopilot.ts";
import { AimarchGatewayError, estimateCostUsd } from "./aimarchClient.ts";
import { entitlementsFromBilling } from "../entitlements.ts";
import { MemorySupplyChainStore } from "../memorySupplyChainStore.ts";
import { MemoryVariantSnapshotStore } from "../variantSnapshotStore.ts";
import type { AppConfig } from "../config.ts";
import type { BillingStatus } from "../billing.ts";

const testConfig: AppConfig = {
  apiKey: "test-key",
  apiSecret: "test-secret",
  appUrl: "https://app.example.com",
  scopes: ["read_products", "read_inventory", "read_orders"],
  encryptionSecret: "12345678901234567890123456789012",
  revenueOsPlanAmount: 9.99,
  revenueOsCurrency: "USD",
  aimarchApiBaseUrl: "https://api.deepseek.com/v1",
  aimarchApiKey: "sk-test-local-only",
  aimarchPrimaryModel: "deepseek-chat",
  aimarchTimeoutMs: 15000,
};

const freeBilling: BillingStatus = {
  active: false,
  plan: "FREE",
  subscribed: false,
  planName: null,
  priceAmount: 0,
  status: null,
  subscriptionId: null,
  cancelAtPeriodEnd: false,
  currentPeriodEnd: null,
};

const aiProBilling: BillingStatus = {
  active: true,
  plan: "AI_PRO",
  subscribed: true,
  planName: "China Supply Radar AI Pro",
  priceAmount: 9.99,
  status: "ACTIVE",
  subscriptionId: "gid://shopify/AppSubscription/ai-pro-1",
  cancelAtPeriodEnd: false,
  currentPeriodEnd: null,
};

const validAiJson = JSON.stringify({
  headline: "1 SKU at immediate 2027 CNY stockout risk",
  executiveSummary: "SKU-BOTTLE-01 has 12 days of stock cover against a 35-day China factory lead time.",
  chinaHolidayAlert: "2027 Chinese New Year begins Feb 6; place orders immediately to beat factory cutoffs.",
  priorityActions: [
    {
      skuRef: "SKU-BOTTLE-01",
      urgency: "critical",
      action: "Place PO for at least 300 units (MOQ)",
      rationale: "12 days cover is shorter than 35-day lead time.",
      suggestedOrderWindow: "Within 48 hours",
    },
  ],
  purchasePlanNotes: ["Confirm 30% deposit to lock factory production slot before CNY."],
  disclaimer: "Deterministic calculations govern stock counts; verify factory dates directly.",
});

async function seedStore() {
  const prisma = new MemoryVariantSnapshotStore();
  const supplyChain = new MemorySupplyChainStore();
  const variant = {
    id: "var_1",
    shop: "merchant.myshopify.com",
    shopifyProductId: "prod_1",
    shopifyVariantId: "gid://shopify/ProductVariant/1",
    sku: "SKU-BOTTLE-01",
    title: "Blue",
    productTitle: "Travel Pet Bottle john@example.com +1-555-123-4567",
    price: "29.99",
    inventoryQuantity: 60,
    shopifyUpdatedAt: new Date("2026-12-15T00:00:00.000Z"),
    syncedAt: new Date("2026-12-15T00:00:00.000Z"),
  };
  const savedVariant = await prisma.variantSnapshot.upsert({
    where: { shop_shopifyVariantId: { shop: variant.shop, shopifyVariantId: variant.shopifyVariantId } },
    create: variant,
    update: variant,
  });
  const variantId = savedVariant.id || variant.shopifyVariantId;
  supplyChain.addVariant(savedVariant);

  const supplier = await supplyChain.supplier.create({
    data: {
      shop: variant.shop,
      name: "Shenzhen Bottle Co",
      country: "China",
      province: "Guangdong",
      city: "Shenzhen",
      contactName: "Mr. Wang",
      contactEmail: "wang@factory.cn",
      contactPhone: "+86 13800138000",
      wechat: "wang_factory_wx",
      whatsapp: "+8613800138000",
      leadTimeDays: 28,
      moq: 300,
      notes: "Secret private phone 13800138000",
      riskLevel: "medium",
      isActive: true,
    },
  });

  await supplyChain.supplierMapping.upsert({
    where: { shop_variantSnapshotId: { shop: variant.shop, variantSnapshotId: variantId } },
    create: {
      shop: variant.shop,
      variantSnapshotId: variantId,
      supplierId: supplier.id!,
      supplierSku: "FAC-01",
      factoryLeadTimeDays: 28,
      reorderBufferDays: 7,
      moq: 300,
      notes: "Private note",
    },
    update: {},
  });

  await supplyChain.recommendation.upsert({
    where: { shop_variantSnapshotId: { shop: variant.shop, variantSnapshotId: variantId } },
    create: {
      shop: variant.shop,
      variantSnapshotId: variantId,
      supplierId: supplier.id!,
      currentInventory: 60,
      estimatedDailySales: 5,
      inventoryCoverDays: 12,
      stockoutDate: new Date("2026-12-28T00:00:00.000Z"),
      latestReorderDate: new Date("2026-11-23T00:00:00.000Z"),
      riskLevel: "critical",
      reason: "Inventory coverage is shorter than total lead time",
    },
    update: {},
  });

  return { prisma, supplyChain };
}

describe("AIMARCH AI Inventory Copilot", () => {
  it("strips merchant shop domain, supplier contacts, emails, phones, and notes before AI call", async () => {
    const { prisma, supplyChain } = await seedStore();
    const [variants, recommendations, mappings, suppliers] = await Promise.all([
      prisma.variantSnapshot.findMany({ where: { shop: "merchant.myshopify.com" } }),
      supplyChain.recommendation.findMany({ where: { shop: "merchant.myshopify.com" } }),
      supplyChain.supplierMapping.findMany({ where: { shop: "merchant.myshopify.com" } }),
      supplyChain.supplier.findMany({ where: { shop: "merchant.myshopify.com" } }),
    ]);

    const sanitized = buildSanitizedInventoryContext({
      variants,
      recommendations,
      mappings,
      suppliers,
      now: new Date("2026-12-16T00:00:00.000Z"),
    });
    const serialized = JSON.stringify(sanitized);

    assert.equal(serialized.includes("merchant.myshopify.com"), false);
    assert.equal(serialized.includes("wang@factory.cn"), false);
    assert.equal(serialized.includes("wang_factory_wx"), false);
    assert.equal(serialized.includes("13800138000"), false);
    assert.equal(serialized.includes("john@example.com"), false);
    assert.equal(serialized.includes("555-123-4567"), false);
    assert.equal(sanitized.items[0].skuRef, "SKU-BOTTLE-01");
    assert.equal(sanitized.items[0].inventoryCoverDays, 12);
    assert.equal(sanitized.upcomingChinaHolidays[0].name, "Chinese New Year 2027");
  });

  it("enforces Free monthly AI quota (2/mo) and gates Weekly Brief to AI Pro+", async () => {
    const { prisma, supplyChain } = await seedStore();
    const aiUsageStore = new MemoryAiUsageStore();
    const freeEntitlements = entitlementsFromBilling(freeBilling);

    // Weekly brief is gated on Free
    await assert.rejects(
      () =>
        runAiInventoryCopilot("merchant.myshopify.com", "weekly_brief", freeEntitlements, {
          config: testConfig,
          prisma,
          supplyChain,
          aiUsageStore,
        }),
      (err: unknown) => err instanceof AiCopilotError && err.status === 402 && err.code === "ai_plan_required",
    );

    const mockRunner = async () => ({
      content: validAiJson,
      model: "deepseek-chat",
      promptTokens: 420,
      completionTokens: 210,
      totalTokens: 630,
      estimatedCostUsd: estimateCostUsd(420, 210),
      latencyMs: 310,
      requestId: "req_1",
    });

    const first = await runAiInventoryCopilot("merchant.myshopify.com", "inventory_diagnosis", freeEntitlements, {
      config: testConfig,
      prisma,
      supplyChain,
      aiUsageStore,
      completionRunner: mockRunner,
    });
    assert.equal(first.usage.usedThisMonth, 1);
    assert.equal(first.usage.remainingThisMonth, 1);

    const second = await runAiInventoryCopilot("merchant.myshopify.com", "inventory_diagnosis", freeEntitlements, {
      config: testConfig,
      prisma,
      supplyChain,
      aiUsageStore,
      completionRunner: mockRunner,
    });
    assert.equal(second.usage.usedThisMonth, 2);
    assert.equal(second.usage.remainingThisMonth, 0);

    // Third run on Free must fail closed with 402 ai_quota_exceeded
    await assert.rejects(
      () =>
        runAiInventoryCopilot("merchant.myshopify.com", "inventory_diagnosis", freeEntitlements, {
          config: testConfig,
          prisma,
          supplyChain,
          aiUsageStore,
          completionRunner: mockRunner,
        }),
      (err: unknown) => err instanceof AiCopilotError && err.status === 402 && err.code === "ai_quota_exceeded",
    );

    // Upgrading to AI Pro unlocks Weekly Brief and 30/mo quota
    const proEntitlements = entitlementsFromBilling(aiProBilling);
    const weekly = await runAiInventoryCopilot("merchant.myshopify.com", "weekly_brief", proEntitlements, {
      config: testConfig,
      prisma,
      supplyChain,
      aiUsageStore,
      completionRunner: mockRunner,
    });
    assert.equal(weekly.feature, "weekly_brief");
    assert.equal(weekly.usage.monthlyLimit, 30);
    assert.equal(weekly.usage.usedThisMonth, 3);

    const summary = await getAiUsageSummaryForShop(
      "merchant.myshopify.com",
      proEntitlements,
      testConfig,
      aiUsageStore,
    );
    assert.equal(summary.usedThisMonth, 3);
    assert.equal(summary.remainingThisMonth, 27);
    assert.equal(summary.configured, true);
  });

  it("logs timeout and invalid JSON failures without consuming successful monthly quota", async () => {
    const { prisma, supplyChain } = await seedStore();
    const aiUsageStore = new MemoryAiUsageStore();
    const freeEntitlements = entitlementsFromBilling(freeBilling);

    await assert.rejects(
      () =>
        runAiInventoryCopilot("merchant.myshopify.com", "inventory_diagnosis", freeEntitlements, {
          config: testConfig,
          prisma,
          supplyChain,
          aiUsageStore,
          completionRunner: async () => {
            throw new AimarchGatewayError("ai_timeout", "Timed out", 504, true);
          },
        }),
      (err: unknown) => err instanceof AiCopilotError && err.status === 504 && err.code === "ai_timeout",
    );

    await assert.rejects(
      () =>
        runAiInventoryCopilot("merchant.myshopify.com", "inventory_diagnosis", freeEntitlements, {
          config: testConfig,
          prisma,
          supplyChain,
          aiUsageStore,
          completionRunner: async () => ({
            content: "not valid json",
            model: "deepseek-chat",
            promptTokens: 100,
            completionTokens: 20,
            totalTokens: 120,
            estimatedCostUsd: 0.000049,
            latencyMs: 220,
            requestId: "req_bad",
          }),
        }),
      (err: unknown) => err instanceof AiCopilotError && err.status === 502 && err.code === "invalid_ai_json",
    );

    assert.equal(aiUsageStore.listAll().length, 2);
    assert.equal(aiUsageStore.listAll()[0].status, "timeout");
    assert.equal(aiUsageStore.listAll()[1].status, "validation_failed");
    const summary = await getAiUsageSummaryForShop(
      "merchant.myshopify.com",
      freeEntitlements,
      testConfig,
      aiUsageStore,
    );
    assert.equal(summary.usedThisMonth, 0);
  });

  it("validates structured JSON wrapped in markdown fences", () => {
    const parsed = parseAndValidateAnalysis(`\`\`\`json\n${validAiJson}\n\`\`\``);
    assert.equal(parsed.priorityActions[0].urgency, "critical");
    assert.equal(parsed.priorityActions[0].skuRef, "SKU-BOTTLE-01");
  });
});
