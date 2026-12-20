import type { AppConfig } from "../config.ts";
import type { Entitlements } from "../entitlements.ts";
import {
  listRecommendations,
  listSupplierMappings,
  listSuppliers,
  type SupplyChainClient,
} from "../supplyChain.ts";
import { listVariantSnapshotsForShop, type VariantSnapshotPrismaClient } from "../productSync.ts";
import {
  AimarchGatewayError,
  callAimarchChatCompletion,
  isAimarchConfigured,
  type AimarchClientConfig,
  type AimarchCompletionResult,
} from "./aimarchClient.ts";
import { buildSanitizedInventoryContext, type SanitizedInventoryContext } from "./sanitizer.ts";
import {
  currentBillingMonthUtc,
  type AiFeatureName,
  type AiUsageStore,
} from "./usageStore.ts";

export type AiPriorityAction = {
  skuRef: string;
  urgency: "critical" | "high" | "medium" | "low";
  action: string;
  rationale: string;
  suggestedOrderWindow: string;
};

export type AiInventoryAnalysis = {
  headline: string;
  executiveSummary: string;
  chinaHolidayAlert: string;
  priorityActions: AiPriorityAction[];
  purchasePlanNotes: string[];
  disclaimer: string;
};

export type AiCopilotResponse = {
  feature: AiFeatureName;
  generatedAt: string;
  model: string;
  analysis: AiInventoryAnalysis;
  usage: {
    billingMonth: string;
    usedThisMonth: number;
    monthlyLimit: number;
    remainingThisMonth: number;
    promptTokens: number;
    completionTokens: number;
    estimatedCostUsd: number;
    latencyMs: number;
  };
};

export type AiUsageSummary = {
  configured: boolean;
  provider: "aimarch";
  model: string;
  plan: Entitlements["plan"];
  billingMonth: string;
  usedThisMonth: number;
  monthlyLimit: number;
  remainingThisMonth: number;
  estimatedCostUsdThisMonth: number;
  features: {
    inventoryDiagnosis: boolean;
    weeklyBrief: boolean;
    batchPurchasePlan: boolean;
  };
};

export class AiCopilotError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status: number) {
    super(message);
    this.name = "AiCopilotError";
    this.code = code;
    this.status = status;
  }
}

export type AiCopilotDeps = {
  onRequest?:()=>Promise<void>;
  config: AppConfig;
  prisma: VariantSnapshotPrismaClient;
  supplyChain: SupplyChainClient;
  aiUsageStore: AiUsageStore;
  completionRunner?: (
    clientConfig: AimarchClientConfig,
    request: Parameters<typeof callAimarchChatCompletion>[1],
  ) => Promise<AimarchCompletionResult>;
};

export function toAimarchClientConfig(config: AppConfig): AimarchClientConfig {
  return {
    baseUrl: config.aimarchApiBaseUrl,
    apiKey: config.aimarchApiKey,
    primaryModel: config.aimarchPrimaryModel || "deepseek-chat",
    fallbackModel: config.aimarchFallbackModel,
    timeoutMs: config.aimarchTimeoutMs ?? 15000,
  };
}

export async function getAiUsageSummaryForShop(
  shop: string,
  entitlements: Entitlements,
  config: AppConfig,
  aiUsageStore: AiUsageStore,
  now = new Date(),
): Promise<AiUsageSummary> {
  const billingMonth = currentBillingMonthUtc(now);
  const [usedThisMonth, estimatedCostUsdThisMonth] = await Promise.all([
    aiUsageStore.countMonthlySuccessfulCalls(shop, billingMonth),
    aiUsageStore.sumMonthlyEstimatedCostUsd(shop, billingMonth),
  ]);
  const clientConfig = toAimarchClientConfig(config);

  return {
    configured: isAimarchConfigured(clientConfig),
    provider: "aimarch",
    model: clientConfig.primaryModel,
    plan: entitlements.plan,
    billingMonth,
    usedThisMonth,
    monthlyLimit: entitlements.aiMonthlyLimit,
    remainingThisMonth: Math.max(0, entitlements.aiMonthlyLimit - usedThisMonth),
    estimatedCostUsdThisMonth,
    features: {
      inventoryDiagnosis: entitlements.aiDiagnosis,
      weeklyBrief: entitlements.aiWeeklyBrief,
      batchPurchasePlan: entitlements.aiBatchPurchasePlan,
    },
  };
}

export async function runAiInventoryCopilot(
  shop: string,
  feature: AiFeatureName,
  entitlements: Entitlements,
  deps: AiCopilotDeps,
  now = new Date(),
): Promise<AiCopilotResponse> {
  if (feature === "weekly_brief" && !entitlements.aiWeeklyBrief) {
    throw new AiCopilotError(
      "ai_plan_required",
      "Weekly AI Reorder Brief requires AI Pro ($9.99/mo) or AI Business ($29.99/mo).",
      402,
    );
  }

  const billingMonth = currentBillingMonthUtc(now);
  const usedBefore = await deps.aiUsageStore.countMonthlySuccessfulCalls(shop, billingMonth);

  if (usedBefore >= entitlements.aiMonthlyLimit) {
    throw new AiCopilotError(
      "ai_quota_exceeded",
      `Monthly AI analysis limit (${entitlements.aiMonthlyLimit}) reached on ${entitlements.plan}. Upgrade to unlock more AI runs.`,
      402,
    );
  }

  const clientConfig = toAimarchClientConfig(deps.config);
  if (!isAimarchConfigured(clientConfig)) {
    throw new AiCopilotError(
      "ai_not_configured",
      "AIMARCH AI gateway is not configured on this server yet. Deterministic reorder alerts remain active.",
      503,
    );
  }

  // Read deterministic supply chain snapshot first so SQLite is never locked during upstream LLM I/O.
  const [variants, recommendations, mappings, suppliers] = await Promise.all([
    listVariantSnapshotsForShop(shop, deps.prisma),
    listRecommendations(shop, deps.supplyChain),
    listSupplierMappings(shop, deps.supplyChain),
    listSuppliers(shop, deps.supplyChain),
  ]);

  if (!recommendations.length) {
    throw new AiCopilotError(
      "no_recommendations_available",
      "Sync products, map at least one supplier, and generate recommendations before running AI diagnosis.",
      400,
    );
  }

  const maxItems = entitlements.aiBatchPurchasePlan ? 60 : entitlements.plan === "AI_PRO" ? 25 : 10;
  const sanitized = buildSanitizedInventoryContext({
    variants,
    recommendations,
    mappings,
    suppliers,
    maxItems,
    now,
  });

  const messages = buildCopilotMessages(feature, sanitized, entitlements.aiBatchPurchasePlan);
  const runner = deps.completionRunner || callAimarchChatCompletion;

  await deps.onRequest?.();
  let completion: AimarchCompletionResult;
  try {
    completion = await runner(clientConfig, {
      messages,
      maxTokens: feature === "weekly_brief" ? 2200 : 1800,
      temperature: 0.2,
    });
  } catch (error) {
    const gatewayError =
      error instanceof AimarchGatewayError
        ? error
        : new AimarchGatewayError("ai_unknown_error", "AI request failed", 502);

    await deps.aiUsageStore.recordUsage({
      shop,
      feature,
      plan: entitlements.plan,
      billingMonth,
      provider: "aimarch",
      model: clientConfig.primaryModel,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      estimatedCostUsd: 0,
      status: gatewayError.isTimeout ? "timeout" : "error",
      latencyMs: 0,
      errorCode: gatewayError.code,
    });

    throw new AiCopilotError(gatewayError.code, gatewayError.message, gatewayError.status);
  }

  let parsed: AiInventoryAnalysis;
  try {
    parsed = parseAndValidateAnalysis(completion.content);
  } catch (parseErr) {
    console.warn("[ai-copilot] invalid_ai_json", {
      feature,
      model: completion.model,
      finishReason: completion.finishReason ?? null,
      contentLen: completion.content.length,
      completionTokens: completion.completionTokens,
      reason: parseErr instanceof Error ? parseErr.message : "parse_failed",
    });
    await deps.aiUsageStore.recordUsage({
      shop,
      feature,
      plan: entitlements.plan,
      billingMonth,
      provider: "aimarch",
      model: completion.model,
      promptTokens: completion.promptTokens,
      completionTokens: completion.completionTokens,
      totalTokens: completion.totalTokens,
      estimatedCostUsd: completion.estimatedCostUsd,
      status: "validation_failed",
      latencyMs: completion.latencyMs,
      errorCode: "invalid_ai_json",
    });

    throw new AiCopilotError(
      "invalid_ai_json",
      "AI returned an unstructured response and was safely discarded. Deterministic calculations remain unchanged.",
      502,
    );
  }

  await deps.aiUsageStore.recordUsage({
    shop,
    feature,
    plan: entitlements.plan,
    billingMonth,
    provider: "aimarch",
    model: completion.model,
    promptTokens: completion.promptTokens,
    completionTokens: completion.completionTokens,
    totalTokens: completion.totalTokens,
    estimatedCostUsd: completion.estimatedCostUsd,
    status: "success",
    latencyMs: completion.latencyMs,
    errorCode: null,
  });

  const usedAfter = usedBefore + 1;

  return {
    feature,
    generatedAt: now.toISOString(),
    model: completion.model,
    analysis: parsed,
    usage: {
      billingMonth,
      usedThisMonth: usedAfter,
      monthlyLimit: entitlements.aiMonthlyLimit,
      remainingThisMonth: Math.max(0, entitlements.aiMonthlyLimit - usedAfter),
      promptTokens: completion.promptTokens,
      completionTokens: completion.completionTokens,
      estimatedCostUsd: completion.estimatedCostUsd,
      latencyMs: completion.latencyMs,
    },
  };
}

function buildCopilotMessages(
  feature: AiFeatureName,
  context: SanitizedInventoryContext,
  includeBatchPurchasePlan: boolean,
) {
  const modeGuidance =
    feature === "weekly_brief"
      ? includeBatchPurchasePlan
        ? "Generate a concise Weekly AI Reorder & Batch Purchase Plan Brief for a Shopify merchant sourcing from China, explicitly covering MOQ/cash-flow prioritization and 2027 Chinese New Year factory shutdown buffers."
        : "Generate a concise Weekly AI Reorder Brief for a Shopify merchant sourcing from China, prioritizing stockout risks and 2027 Chinese New Year lead-time buffers."
      : "Generate a sharp AI Inventory & China Supply Risk Diagnosis explaining the highest-risk SKUs and immediate 7-day reorder actions.";

  const systemPrompt = [
    "You are China Supply Radar's Inventory & Supply Chain Copilot for Shopify merchants.",
    "STRICT RULES:",
    "1. Never invent, alter, or contradict the deterministic inventory, daily sales, coverage days, or reorder dates provided in JSON.",
    "2. Focus on actionable prioritization, China factory lead-time & Chinese New Year shutdown buffers, and MOQ/cash-flow trade-offs.",
    "3. Return ONLY a single compact valid JSON object matching this exact schema (all string fields must be plain strings, never nested objects):",
    '{"headline":"string","executiveSummary":"string","chinaHolidayAlert":"string","priorityActions":[{"skuRef":"string","urgency":"critical|high|medium|low","action":"string","rationale":"string","suggestedOrderWindow":"string"}],"purchasePlanNotes":["string"],"disclaimer":"string"}',
    "4. Include at most 5 highest-priority SKUs in priorityActions and at most 4 concise bullets in purchasePlanNotes. Keep every string brief (under 180 chars) so the JSON always terminates cleanly.",
  ].join("\n");

  const userPrompt = `${modeGuidance}\n\nDeterministic Store Inventory Snapshot (PII-free):\n${JSON.stringify(context)}`;

  return [
    { role: "system" as const, content: systemPrompt },
    { role: "user" as const, content: userPrompt },
  ];
}

export function parseAndValidateAnalysis(raw: string): AiInventoryAnalysis {
  const cleaned = raw
    .trim()
    .replace(/^```json\s*/i, "")
    .replace(/^```\s*/i, "")
    .replace(/\s*```$/, "");
  const jsonStart = cleaned.indexOf("{");
  const jsonEnd = cleaned.lastIndexOf("}");
  const jsonSlice = jsonStart !== -1 && jsonEnd > jsonStart ? cleaned.slice(jsonStart, jsonEnd + 1) : cleaned;
  const data = JSON.parse(jsonSlice) as Record<string, unknown>;

  const chinaHolidayAlert =
    typeof data.chinaHolidayAlert === "string"
      ? data.chinaHolidayAlert
      : data.chinaHolidayAlert && typeof data.chinaHolidayAlert === "object"
        ? Object.values(data.chinaHolidayAlert as Record<string, unknown>)
            .filter((val): val is string => typeof val === "string")
            .join(" ")
        : "";

  if (
    typeof data.headline !== "string" ||
    !data.headline.trim() ||
    typeof data.executiveSummary !== "string" ||
    !data.executiveSummary.trim() ||
    !Array.isArray(data.priorityActions)
  ) {
    throw new Error("Missing required fields in AI response");
  }

  const validUrgencies = new Set(["critical", "high", "medium", "low"]);
  const priorityActions: AiPriorityAction[] = data.priorityActions
    .slice(0, 12)
    .map((item) => {
      const record = item as Record<string, unknown>;
      const urgency = String(record.urgency || "medium").toLowerCase();
      if (typeof record.skuRef !== "string" || typeof record.action !== "string") {
        throw new Error("Invalid priority action entry");
      }
      return {
        skuRef: record.skuRef.trim().slice(0, 60),
        urgency: (validUrgencies.has(urgency) ? urgency : "medium") as AiPriorityAction["urgency"],
        action: record.action.trim().slice(0, 220),
        rationale: typeof record.rationale === "string" ? record.rationale.trim().slice(0, 260) : "",
        suggestedOrderWindow:
          typeof record.suggestedOrderWindow === "string"
            ? record.suggestedOrderWindow.trim().slice(0, 80)
            : "Review immediately",
      };
    });

  const purchasePlanNotes = Array.isArray(data.purchasePlanNotes)
    ? data.purchasePlanNotes
        .filter((note): note is string => typeof note === "string" && note.trim().length > 0)
        .slice(0, 8)
        .map((note) => note.trim().slice(0, 240))
    : [];

  return {
    headline: data.headline.trim().slice(0, 180),
    executiveSummary: data.executiveSummary.trim().slice(0, 800),
    chinaHolidayAlert: chinaHolidayAlert.trim().slice(0, 600),
    priorityActions,
    purchasePlanNotes,
    disclaimer:
      typeof data.disclaimer === "string" && data.disclaimer.trim()
        ? data.disclaimer.trim().slice(0, 320)
        : "AI guidance interprets your deterministic inventory metrics; confirm final PO quantities and factory cutoff dates with suppliers.",
  };
}
