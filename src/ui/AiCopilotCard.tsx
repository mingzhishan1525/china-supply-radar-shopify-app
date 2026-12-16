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

export function AiCopilotCard({
  shop,
  isPaid,
  hasRecommendations,
  fetchJson,
  onStartBilling,
}: {
  shop: string | null;
  isPaid: boolean;
  hasRecommendations: boolean;
  fetchJson: <T>(url: string, init?: RequestInit) => Promise<T>;
  onStartBilling: (plan?: "AI_PRO" | "AI_BUSINESS") => void;
}) {
  const [usage, setUsage] = useState<AiUsageSummary | null>(null);
  const [result, setResult] = useState<AiCopilotApiResponse | null>(null);
  const [runningFeature, setRunningFeature] = useState<"diagnose" | "weekly" | null>(null);
  const [error, setError] = useState<string | null>(null);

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
  }, [shop, fetchJson]);

  const runCopilot = async (mode: "diagnose" | "weekly") => {
    if (!shop) return;
    setRunningFeature(mode);
    setError(null);
    try {
      const endpoint = mode === "weekly" ? "/api/ai/weekly-brief" : "/api/ai/diagnose";
      const payload = await fetchJson<AiCopilotApiResponse>(
        `${endpoint}?shop=${encodeURIComponent(shop)}`,
        { method: "POST" },
      );
      setResult(payload);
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

  const quotaExhausted = usage !== null && usage.remainingThisMonth <= 0;
  const canRunWeeklyBrief = usage !== null ? usage.features.weeklyBrief : isPaid;

  return (
    <Card>
      <BlockStack gap="400">
        <InlineStack align="space-between" blockAlign="center" gap="300">
          <BlockStack gap="100">
            <InlineStack gap="200" blockAlign="center">
              <Text as="h2" variant="headingMd">
                AI Supply Chain Copilot (China Lead-Time &amp; CNY Risk)
              </Text>
              <Badge tone="info">Powered by AIMARCH</Badge>
            </InlineStack>
            <Text as="p" tone="subdued">
              Deterministic calculations lock your exact stock days and reorder dates. AI prioritizes high-risk SKUs, China holiday shutdown buffers, and next-7-day purchase actions without sending any customer PII.
            </Text>
          </BlockStack>
          {usage ? (
            <Badge tone={quotaExhausted ? "warning" : "success"}>
              {`AI Quota: ${usage.remainingThisMonth} / ${usage.monthlyLimit} left`}
            </Badge>
          ) : null}
        </InlineStack>

        <InlineStack gap="300" blockAlign="center">
          <Button
            variant="primary"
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
          {!canRunWeeklyBrief || quotaExhausted ? (
            <Button onClick={() => onStartBilling("AI_PRO")}>
              Unlock AI Pro ($9.99/mo)
            </Button>
          ) : null}
        </InlineStack>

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
            <InlineStack align="space-between" blockAlign="center">
              <Text as="h3" variant="headingMd">
                {result.analysis.headline}
              </Text>
              <Text as="span" variant="bodySm" tone="subdued">
                {`${result.model} · ${result.usage.latencyMs}ms`}
              </Text>
            </InlineStack>
            <Text as="p">{result.analysis.executiveSummary}</Text>

            {result.analysis.chinaHolidayAlert ? (
              <Banner tone="warning" title="China Factory & Holiday Risk Alert">
                <p>{result.analysis.chinaHolidayAlert}</p>
              </Banner>
            ) : null}

            {result.analysis.priorityActions.length > 0 ? (
              <DataTable
                columnContentTypes={["text", "text", "text", "text", "text"]}
                headings={["SKU", "Urgency", "Action", "Order Window", "Why"]}
                rows={result.analysis.priorityActions.map((item) => [
                  item.skuRef,
                  item.urgency.toUpperCase(),
                  item.action,
                  item.suggestedOrderWindow,
                  item.rationale,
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
