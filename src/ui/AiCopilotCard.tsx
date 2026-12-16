import {
  Badge,
  Banner,
  BlockStack,
  Button,
  Card,
  DataTable,
  Divider,
  InlineStack,
  List,
  Text,
} from "@shopify/polaris";
import { useEffect, useState } from "react";

export type AiUsageSummary = {
  configured: boolean;
  provider: "aimarch";
  model: string;
  plan: string;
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

export type AiCopilotAnalysis = {
  headline: string;
  executiveSummary: string;
  chinaHolidayAlert: string;
  priorityActions: Array<{
    skuRef: string;
    urgency: "critical" | "high" | "medium" | "low";
    action: string;
    rationale: string;
    suggestedOrderWindow: string;
  }>;
  purchasePlanNotes: string[];
  disclaimer: string;
};

type AiCopilotApiResponse = {
  feature: "inventory_diagnosis" | "weekly_brief";
  generatedAt: string;
  model: string;
  analysis: AiCopilotAnalysis;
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

export type { AiCopilotApiResponse };

function storageKey(shop: string): string {
  return `csr:ai:lastResult:${shop}`;
}

function loadCachedAiResult(shop: string | null): AiCopilotApiResponse | null {
  if (!shop || typeof window === "undefined") return null;
  try {
    const raw = window.sessionStorage.getItem(storageKey(shop));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as AiCopilotApiResponse;
    return parsed && parsed.analysis && parsed.analysis.headline ? parsed : null;
  } catch {
    return null;
  }
}

function saveCachedAiResult(shop: string | null, value: AiCopilotApiResponse): void {
  if (!shop || typeof window === "undefined") return;
  try {
    window.sessionStorage.setItem(storageKey(shop), JSON.stringify(value));
  } catch {
    // Ignore storage quota or iframe restrictions.
  }
}

function urgencyBadgeTone(urgency: string): "critical" | "warning" | "attention" | "info" {
  const normalized = urgency.toLowerCase();
  if (normalized === "critical") return "critical";
  if (normalized === "high") return "warning";
  if (normalized === "medium") return "attention";
  return "info";
}

function formatSummaryForClipboard(result: AiCopilotApiResponse): string {
  const lines: string[] = [
    `China Supply Radar — ${result.feature === "weekly_brief" ? "Weekly AI Reorder Brief" : "AI Inventory & CNY Diagnosis"}`,
    result.analysis.headline,
    "",
    result.analysis.executiveSummary,
  ];
  if (result.analysis.chinaHolidayAlert) {
    lines.push("", `China Holiday Alert: ${result.analysis.chinaHolidayAlert}`);
  }
  if (result.analysis.priorityActions.length > 0) {
    lines.push("", "Priority SKU Actions:");
    for (const item of result.analysis.priorityActions) {
      lines.push(
        `- [${item.urgency.toUpperCase()}] ${item.skuRef} (${item.suggestedOrderWindow}): ${item.action} — ${item.rationale}`,
      );
    }
  }
  if (result.analysis.purchasePlanNotes.length > 0) {
    lines.push("", "Purchase Plan & MOQ Notes:");
    for (const note of result.analysis.purchasePlanNotes) {
      lines.push(`- ${note}`);
    }
  }
  return lines.join("\n");
}

export function AiCopilotCard({
  shop,
  isPaid,
  hasRecommendations,
  fetchJson,
  onStartBilling,
  externalResult,
  onResultChange,
}: {
  shop: string | null;
  isPaid: boolean;
  hasRecommendations: boolean;
  fetchJson: <T>(url: string, init?: RequestInit) => Promise<T>;
  onStartBilling: (plan?: "AI_PRO" | "AI_BUSINESS") => void;
  externalResult?: AiCopilotApiResponse | null;
  onResultChange?: (next: AiCopilotApiResponse) => void;
}) {
  const [usage, setUsage] = useState<AiUsageSummary | null>(null);
  const [localResult, setLocalResult] = useState<AiCopilotApiResponse | null>(() =>
    loadCachedAiResult(shop),
  );
  const [runningFeature, setRunningFeature] = useState<"diagnose" | "weekly" | null>(null);
  const [copiedSummary, setCopiedSummary] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const result = externalResult ?? localResult;

  useEffect(() => {
    if (!externalResult) {
      setLocalResult(loadCachedAiResult(shop));
    }
  }, [shop, externalResult]);

  useEffect(() => {
    if (!shop) return;
    let active = true;
    fetchJson<{ shop: string; usage: AiUsageSummary }>(
      `/api/ai/usage?shop=${encodeURIComponent(shop)}`,
    )
      .then((payload) => {
        if (active) setUsage(payload.usage);
      })
      .catch(() => {
        // Non-blocking: deterministic recommendations stay usable even if AI status fails.
      });
    return () => {
      active = false;
    };
  }, [shop, fetchJson, result?.generatedAt]);

  const runCopilot = async (mode: "diagnose" | "weekly") => {
    if (!shop) return;
    setRunningFeature(mode);
    setError(null);
    setCopiedSummary(false);
    try {
      const endpoint = mode === "weekly" ? "/api/ai/weekly-brief" : "/api/ai/diagnose";
      const payload = await fetchJson<AiCopilotApiResponse>(
        `${endpoint}?shop=${encodeURIComponent(shop)}`,
        { method: "POST" },
      );
      setLocalResult(payload);
      saveCachedAiResult(shop, payload);
      onResultChange?.(payload);
      setUsage((prev) =>
        prev
          ? {
              ...prev,
              usedThisMonth: payload.usage.usedThisMonth,
              monthlyLimit: payload.usage.monthlyLimit,
              remainingThisMonth: payload.usage.remainingThisMonth,
            }
          : prev,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "AI analysis could not be completed");
    } finally {
      setRunningFeature(null);
    }
  };

  const copySummary = async () => {
    if (!result) return;
    try {
      await navigator.clipboard?.writeText(formatSummaryForClipboard(result));
      setCopiedSummary(true);
      window.setTimeout(() => setCopiedSummary(false), 2000);
    } catch {
      // Ignore clipboard permission errors in restricted contexts.
    }
  };

  const quotaExhausted = usage !== null && usage.remainingThisMonth <= 0;
  const canRunWeeklyBrief = usage !== null ? usage.features.weeklyBrief : isPaid;
  const showUpgradeCta = !canRunWeeklyBrief || quotaExhausted;
  const targetUpgradePlan: "AI_PRO" | "AI_BUSINESS" = isPaid ? "AI_BUSINESS" : "AI_PRO";

  return (
    <Card>
      <BlockStack gap="400">
        <InlineStack align="space-between" blockAlign="center" gap="300" wrap>
          <BlockStack gap="100">
            <InlineStack gap="200" blockAlign="center" wrap>
              <Text as="h2" variant="headingMd">
                AI Supply Chain Copilot (China Lead-Time &amp; CNY Risk)
              </Text>
              <Badge tone="info">Powered by AIMARCH</Badge>
            </InlineStack>
            <Text as="p" tone="subdued">
              Deterministic calculations lock your exact stock days and reorder dates. AI prioritizes high-risk SKUs, 2027 Chinese New Year shutdown buffers, and next-7-day purchase actions without sending any customer PII.
            </Text>
          </BlockStack>
          {usage ? (
            <Badge tone={quotaExhausted ? "warning" : "success"}>
              {`AI Quota: ${usage.remainingThisMonth} / ${usage.monthlyLimit} left`}
            </Badge>
          ) : null}
        </InlineStack>

        <BlockStack gap="200">
          <InlineStack gap="300" blockAlign="center" wrap>
            <Button
              variant={quotaExhausted ? undefined : "primary"}
              loading={runningFeature === "diagnose"}
              disabled={!shop || !hasRecommendations || runningFeature !== null || quotaExhausted}
              onClick={() => runCopilot("diagnose")}
            >
              Run AI Inventory &amp; CNY Diagnosis
            </Button>
            <Button
              loading={runningFeature === "weekly"}
              disabled={
                !shop ||
                !hasRecommendations ||
                runningFeature !== null ||
                quotaExhausted ||
                !canRunWeeklyBrief
              }
              onClick={() => runCopilot("weekly")}
            >
              Generate Weekly AI Reorder Brief
            </Button>
            {showUpgradeCta ? (
              <Button
                variant={quotaExhausted ? "primary" : undefined}
                onClick={() => onStartBilling(targetUpgradePlan)}
              >
                {targetUpgradePlan === "AI_BUSINESS"
                  ? "Upgrade to AI Business ($29.99/mo)"
                  : "Unlock AI Pro ($9.99/mo)"}
              </Button>
            ) : null}
          </InlineStack>
          {!hasRecommendations ? (
            <Text as="p" variant="bodySm" tone="subdued">
              Sync order history first to unlock AI diagnosis on your real SKU velocity.
            </Text>
          ) : quotaExhausted ? (
            <Text as="p" variant="bodySm" tone="subdued">
              {targetUpgradePlan === "AI_BUSINESS"
                ? "Monthly AI quota reached. Upgrade to AI Business ($29.99/mo) for 150 AI analyses/month and unlimited SKUs."
                : "Free monthly AI checks used. Upgrade to AI Pro ($9.99/mo flat, zero GMV tax) for 30 AI checks/month and Weekly AI Reorder Briefs."}
            </Text>
          ) : !canRunWeeklyBrief ? (
            <Text as="p" variant="bodySm" tone="subdued">
              Weekly AI Reorder Briefs unlock on AI Pro ($9.99/mo flat pricing — zero GMV tax).
            </Text>
          ) : null}
        </BlockStack>

        {usage && !usage.configured ? (
          <Banner tone="info" title="AI gateway pending activation">
            <p>
              Server-side AIMARCH credentials are not configured in this environment yet. All deterministic inventory monitoring and reorder calculations remain fully active.
            </p>
          </Banner>
        ) : null}

        {error ? (
          <Banner tone="warning" title="AI analysis unavailable">
            <p>{error}</p>
          </Banner>
        ) : null}

        {result ? (
          <BlockStack gap="300">
            <Divider />
            <InlineStack align="space-between" blockAlign="center" gap="200" wrap>
              <Text as="h3" variant="headingMd">
                {result.analysis.headline}
              </Text>
              <InlineStack gap="200" blockAlign="center">
                <Text as="span" variant="bodySm" tone="subdued">
                  {`${result.model} · ${result.usage.latencyMs}ms`}
                </Text>
                <Button size="slim" onClick={() => void copySummary()}>
                  {copiedSummary ? "Copied summary" : "Copy summary"}
                </Button>
              </InlineStack>
            </InlineStack>
            <Text as="p">{result.analysis.executiveSummary}</Text>

            {result.analysis.chinaHolidayAlert ? (
              <Banner tone="warning" title="China Factory & Holiday Risk Alert">
                <p>{result.analysis.chinaHolidayAlert}</p>
              </Banner>
            ) : null}

            {result.analysis.priorityActions.length > 0 ? (
              <DataTable
                columnContentTypes={["text", "text", "text", "text"]}
                headings={["SKU", "Urgency", "Order Window", "Recommended Action"]}
                rows={result.analysis.priorityActions.map((item) => [
                  item.skuRef,
                  <Badge key={`${item.skuRef}-urgency`} tone={urgencyBadgeTone(item.urgency)}>
                    {item.urgency.toUpperCase()}
                  </Badge>,
                  item.suggestedOrderWindow,
                  <BlockStack key={`${item.skuRef}-action`} gap="100">
                    <Text as="span" fontWeight="semibold">
                      {item.action}
                    </Text>
                    <Text as="span" variant="bodySm" tone="subdued">
                      {item.rationale}
                    </Text>
                  </BlockStack>,
                ])}
              />
            ) : null}

            {result.analysis.purchasePlanNotes.length > 0 ? (
              <BlockStack gap="200">
                <Text as="h4" variant="headingSm">
                  Purchase Plan &amp; MOQ Notes
                </Text>
                <List>
                  {result.analysis.purchasePlanNotes.map((note) => (
                    <List.Item key={note}>{note}</List.Item>
                  ))}
                </List>
              </BlockStack>
            ) : null}

            <Text as="p" variant="bodySm" tone="subdued">
              {result.analysis.disclaimer}
            </Text>
          </BlockStack>
        ) : null}
      </BlockStack>
    </Card>
  );
}
