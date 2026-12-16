import type { BillingStatus, PlanCode } from "./billing.ts";

export const FREE_SKU_LIMIT = 50;
export const FREE_SUPPLIER_LIMIT = 5;
export const FREE_AI_MONTHLY_LIMIT = 2;

export const AI_PRO_SKU_LIMIT = 300;
export const AI_PRO_AI_MONTHLY_LIMIT = 30;

export const AI_BUSINESS_AI_MONTHLY_LIMIT = 150;

export type Entitlements = {
  plan: PlanCode;
  isPaid: boolean;
  skuLimit: number | null;
  supplierLimit: number | null;
  inventoryIntelligence: boolean;
  supplierIntelligence: boolean;
  weeklyAlerts: boolean;
  aiMonthlyLimit: number;
  aiDiagnosis: boolean;
  aiWeeklyBrief: boolean;
  aiBatchPurchasePlan: boolean;
};

export function entitlementsFromBilling(billing: BillingStatus): Entitlements {
  if (!billing.subscribed || billing.plan === "FREE") {
    return {
      plan: "FREE",
      isPaid: false,
      skuLimit: FREE_SKU_LIMIT,
      supplierLimit: FREE_SUPPLIER_LIMIT,
      inventoryIntelligence: true,
      supplierIntelligence: true,
      weeklyAlerts: false,
      aiMonthlyLimit: FREE_AI_MONTHLY_LIMIT,
      aiDiagnosis: true,
      aiWeeklyBrief: false,
      aiBatchPurchasePlan: false,
    };
  }

  if (billing.plan === "AI_PRO") {
    return {
      plan: "AI_PRO",
      isPaid: true,
      skuLimit: AI_PRO_SKU_LIMIT,
      supplierLimit: null,
      inventoryIntelligence: true,
      supplierIntelligence: true,
      weeklyAlerts: true,
      aiMonthlyLimit: AI_PRO_AI_MONTHLY_LIMIT,
      aiDiagnosis: true,
      aiWeeklyBrief: true,
      aiBatchPurchasePlan: false,
    };
  }

  // AI_BUSINESS and legacy PRO ($29/mo) receive full unlimited SKU & batch AI access.
  return {
    plan: billing.plan,
    isPaid: true,
    skuLimit: null,
    supplierLimit: null,
    inventoryIntelligence: true,
    supplierIntelligence: true,
    weeklyAlerts: true,
    aiMonthlyLimit: AI_BUSINESS_AI_MONTHLY_LIMIT,
    aiDiagnosis: true,
    aiWeeklyBrief: true,
    aiBatchPurchasePlan: true,
  };
}
