import {
  AppProvider,
  Badge,
  BlockStack,
  Box,
  Button,
  Card,
  DataTable,
  Divider,
  EmptyState,
  InlineGrid,
  InlineStack,
  Layout,
  List,
  Page,
  Select,
  Spinner,
  Tabs,
  Text,
  TextField,
  Banner,
} from "@shopify/polaris";
import { redirectToShopifyBillingApproval } from "./billingRedirect";
import { withSessionTokenRetry } from "./sessionRetry";
import { AiCopilotCard, type AiCopilotApiResponse } from "./AiCopilotCard";
import enTranslations from "@shopify/polaris/locales/en.json";
import type { ReactNode } from "react";
import {CoreTools,RateComparison} from "./CoreTools";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  calculateReorderRecommendation,
  type RiskLevel,
} from "../domain/reorder";
import {
  sampleAssumptionsByVariant,
  sampleHolidays,
  sampleVariants,
} from "../domain/sampleData";

const tabs = [
  { id: "overview", content: "Overview" },
  { id: "suppliers", content: "Suppliers" },
  { id: "orders", content: "Orders" },
  { id: "recommendations", content: "Recommendations" },
  { id: "holidays", content: "China Holiday Risk" },
  { id: "settings", content: "Settings" },
];

const dayMs = 24 * 60 * 60 * 1000;
const today = new Date();
const emptyStateImage =
  "https://cdn.shopify.com/s/files/1/0759/7459/3952/files/empty-state-supply-chain.png";
const screenshotPreviews = [
  {
    title: "Dashboard",
    caption: "See store-level inventory health in one decision view.",
    src: "/screenshots/shopify-dashboard-overview.png",
  },
  {
    title: "Inventory risk",
    caption: "Spot SKUs moving toward stockout before they hurt revenue.",
    src: "/screenshots/shopify-inventory-health.png",
  },
  {
    title: "Reorder queue",
    caption: "Know which products to reorder and when.",
    src: "/screenshots/shopify-reorder-queue.png",
  },
  {
    title: "Holiday impact",
    caption: "Plan around China factory slowdowns and holiday closures.",
    src: "/screenshots/shopify-china-holiday-impact.png",
  },
];

const chinaHolidays = [
  {
    name: "Chinese New Year",
    startsOn: "2027-02-06T00:00:00.000Z",
    endsOn: "2027-02-20T00:00:00.000Z",
    riskLeadTimeDays: 90,
  },
  {
    name: "National Day",
    startsOn: "2026-10-01T00:00:00.000Z",
    endsOn: "2026-10-07T00:00:00.000Z",
    riskLeadTimeDays: 75,
  },
  {
    name: "Labor Day",
    startsOn: "2027-05-01T00:00:00.000Z",
    endsOn: "2027-05-05T00:00:00.000Z",
    riskLeadTimeDays: 45,
  },
  {
    name: "Mid-Autumn Festival",
    startsOn: "2026-09-25T00:00:00.000Z",
    endsOn: "2026-09-27T00:00:00.000Z",
    riskLeadTimeDays: 45,
  },
  {
    name: "Dragon Boat Festival",
    startsOn: "2026-06-19T00:00:00.000Z",
    endsOn: "2026-06-21T00:00:00.000Z",
    riskLeadTimeDays: 30,
  },
];

type ProductsState =
  | { status: "preview"; snapshots: VariantSnapshot[]; error?: undefined }
  | { status: "loading"; snapshots: VariantSnapshot[]; error?: undefined }
  | { status: "error"; snapshots: VariantSnapshot[]; error: string }
  | { status: "empty"; snapshots: VariantSnapshot[]; error?: undefined }
  | { status: "success"; snapshots: VariantSnapshot[]; error?: undefined };

type VariantSnapshot = {
  id?: string;
  shopifyVariantId: string;
  sku: string | null;
  title: string;
  productTitle: string;
  price: string | null;
  inventoryKnown?:boolean;
  inventoryQuantity: number;
  syncedAt?: string;
  updatedAt?: string;
};

type Supplier = {
  schedule?:string|null;
  id: string;
  name: string;
  city: string | null;
  contactName: string | null;
  contactEmail: string | null;
  leadTimeDays: number;
  moq: number | null;
  notes: string | null;
  riskLevel: string;
  isActive: boolean;
};

type SupplierMapping = {
  id: string;
  variantSnapshotId: string;
  supplierId: string;
  supplierSku: string | null;
  factoryLeadTimeDays: number;
  reorderBufferDays: number;
  moq: number | null;
  notes: string | null;
};

type Recommendation = {
  scheduleDetails?:string|null;
  id: string;
  variantSnapshotId: string;
  supplierId: string | null;
  currentInventory: number;
  estimatedDailySales: number | null;
  inventoryCoverDays: number | null;
  stockoutDate: string | null;
  latestReorderDate: string | null;
  riskLevel: string;
  reason: string;
};

type SalesVelocity = {
  rateDetails?:string|null;
  id: string;
  shopifyVariantId: string;
  variantSnapshotId: string;
  unitsSold: number;
  windowDays: number;
  estimatedDailySales: number;
  calculatedFrom: string;
  calculatedTo: string;
  updatedAt?: string;
};

type OrdersSyncResult = {
  ordersScanned: number;
  lineItemsScanned?: number;
  variantsUpdated: number;
  matchedVariants?: number;
  unmatchedLineItems?: number;
  skippedCount?: number;
  lastOrderCreatedAt?: string | null;
  syncStartedAt?: string;
  syncFinishedAt?: string;
  windowDays: number;
  calculatedFrom?: string;
  calculatedTo?: string;
  skipped?: boolean;
  autoTriggered?: boolean;
  reason?: "no_products" | "already_synced" | "cooldown";
  hasOrders?: boolean;
  errorCode?: string | null;
  nextAttemptAt?: string | null;
};

type AutoOrderSyncState = {
  status: "idle" | "running" | "completed_with_orders" | "completed_no_orders" | "skipped" | "failed";
  message?: string;
  errorCode?: string | null;
  nextAttemptAt?: string | null;
};

type QuickStartResult = {
  supplier: Supplier;
  mappingsCreated: SupplierMapping[];
  recommendations: Recommendation[];
  firstRecommendation: Recommendation | null;
  activated: boolean;
  hasSalesData: boolean;
};

type BillingState =
  | { status: "unknown"; billing?: undefined; error?: undefined }
  | { status: "loading"; billing?: undefined; error?: undefined }
  | { status: "error"; billing?: undefined; error: string }
  | { status: "ready"; billing: BillingStatus; error?: undefined };

type BillingPlanCode = "FREE" | "AI_PRO" | "AI_BUSINESS" | "PRO";

type BillingStatus = {
  active: boolean;
  plan: BillingPlanCode;
  subscribed: boolean;
  planName: string | null;
  priceAmount?: number | null;
  status: string | null;
  subscriptionId: string | null;
  cancelAtPeriodEnd: boolean;
  currentPeriodEnd: string | null;
};

type BillingStatusPayload = {
  shop: string;
  billing: BillingStatus;
  entitlements: {
    plan: BillingPlanCode;
    isPaid?: boolean;
    skuLimit: number | null;
    supplierLimit: number | null;
    inventoryIntelligence: boolean;
    supplierIntelligence: boolean;
    weeklyAlerts: boolean;
    aiMonthlyLimit?: number;
    aiDiagnosis?: boolean;
    aiWeeklyBrief?: boolean;
    aiBatchPurchasePlan?: boolean;
  };
};

type BillingSubscribePayload = {
  shop: string;
  confirmationUrl: string;
};

type ReorderQueueItem = {
  sku: string | null;
  productTitle: string;
  variantTitle: string;
  inventory: number;
  estimatedDailySales: number;
  inventoryCoverDays: number;
  recommendedReorderDate: string;
  riskLevel: string;
};

type ProductInsight = {
  shopifyVariantId: string;
  productTitle: string;
  variantTitle: string;
  sku?: string;
  supplierName?: string;
  inventoryKnown?:boolean;
  inventoryQuantity: number;
  inventoryCoverageLabel: string;
  latestReorderLabel: string;
  riskLabel: string;
  riskTone: "critical" | "warning" | "attention" | "success" | "info";
};

type SupplierDraft = {
  name: string;
  city: string;
  contactEmail: string;
  leadTimeDays: string;
  notes: string;
  riskLevel: string;
};

type UpcomingStockoutItem = {
  sku: string;
  product: string;
  inventory: number;
  estimatedDailySales: number;
  inventoryCoverDays: number;
  riskLevel: string;
};

type BadgeTone = "attention" | "critical" | "info" | "success" | "warning";

type SkuRiskCard = {
  id: string;
  productName: string;
  stock: number|string;
  coverageDays: string;
  riskLevel: string;
  tone: BadgeTone;
};

declare global {
  interface Window {
    shopify?: {
      idToken?: () => Promise<string>;
    };
  }
}

// Get host and shop from URL for App Bridge
function getHostFromUrl(): string | null {
  if (typeof window === "undefined") {
    return null;
  }
  return new URLSearchParams(window.location.search).get("host");
}

function getShopFromUrl(): string | null {
  if (typeof window === "undefined") {
    return null;
  }
  return new URLSearchParams(window.location.search).get("shop");
}

function getDemoModeFromUrl(): boolean {
  if (typeof window === "undefined") {
    return false;
  }

  const searchParams = new URLSearchParams(window.location.search);
  const isExplicitDemo = searchParams.get("demoMode") === "1";
  const isLocalPreview =
    (window.location.hostname === "localhost" || window.location.hostname === "127.0.0.1") &&
    !searchParams.get("shop") &&
    !searchParams.get("host");

  return isExplicitDemo || isLocalPreview;
}

export default function App() {
  const [selectedTab, setSelectedTab] = useState(0);
  const [productsState, setProductsState] = useState<ProductsState>({
    status: "preview",
    snapshots: [],
  });
  const [suppliers, setSuppliers] = useState<Supplier[]>([]);
  const [mappings, setMappings] = useState<SupplierMapping[]>([]);
  type Status={
    enabled:boolean;
    state:string;
    asOf:string|null;
    lastSuccess?:string;
    stale:boolean;
    error?:string;
    hasReadOrdersScope?:boolean;
    lastOrderSyncStatus?:string;
    lastOrderSyncAt?:string|null;
    lastOrderCount?:number|null;
    lastOrderError?:string|null;
    nextAttemptAt?:string|null;
  }
  const [sync,setSync]=useState<Status|null>(null)
  const [savedRecommendations, setRecommendations] = useState<Recommendation[]>([]);
  const [salesVelocity, setSalesVelocity] = useState<SalesVelocity[]>([]);
  const [savedQueue, setReorderQueue] = useState<ReorderQueueItem[]>([]);
  const [ordersSyncResult, setOrdersSyncResult] = useState<OrdersSyncResult | null>(null);
  const [autoOrderSyncState, setAutoOrderSyncState] = useState<AutoOrderSyncState>({ status: "idle" });
  const [quickStartResult, setQuickStartResult] = useState<QuickStartResult | null>(null);
  const bootstrappedShopsRef = useRef<Set<string>>(new Set());
  const [billingState, setBillingState] = useState<BillingState>({ status: "unknown" });
  const [isCancellingBilling, setIsCancellingBilling] = useState(false);
  const [isSyncingProducts, setIsSyncingProducts] = useState(false);
  const [isSyncingOrders, setIsSyncingOrders] = useState(false);
  const [isStartingBilling, setIsStartingBilling] = useState(false);
  const [dataError, setDataError] = useState<string | null>(null);
  const [aiResult, setAiResult] = useState<AiCopilotApiResponse | null>(null);
  const [dismissedPlanBanner, setDismissedPlanBanner] = useState(false);
  const shop = getShopFromUrl();
  const host = getHostFromUrl();
  const demoMode = getDemoModeFromUrl();

  useEffect(() => {
    if (demoMode) {
      return;
    }

    console.info("[Shopify embedded context]", {
      host,
      shop,
      hasShopifyGlobal: typeof window !== "undefined" && Boolean(window.shopify),
      hasIdToken: typeof window !== "undefined" && Boolean(window.shopify?.idToken),
    });
  }, [demoMode, host, shop]);

  const stale=!demoMode&&(!sync||sync.stale||!sync.asOf||Date.now()-Date.parse(sync.asOf)>36*3600000)
  const recommendations=stale?[]:savedRecommendations
  const reorderQueue=stale?[]:savedQueue
  const loadSupplyChainData = async () => {
    if (!shop) {
      return null;
    }

    try {
      const [status, suppliersPayload, mappingsPayload, recommendationsPayload, velocityPayload, queuePayload] =
        await Promise.all([
          fetchJson<Status>(`/api/core/status?shop=${encodeURIComponent(shop)}`),
          fetchJson<{ suppliers: Supplier[] }>(`/api/suppliers?shop=${encodeURIComponent(shop)}`),
          fetchJson<{ mappings: SupplierMapping[] }>(`/api/supplier-mappings?shop=${encodeURIComponent(shop)}`),
          fetchJson<{ recommendations: Recommendation[] }>(`/api/recommendations?shop=${encodeURIComponent(shop)}`),
          fetchJson<{ salesVelocity: SalesVelocity[] }>(`/api/sales-velocity?shop=${encodeURIComponent(shop)}`),
          fetchJson<{ queue: ReorderQueueItem[] }>(`/api/reorder-queue?shop=${encodeURIComponent(shop)}`),
        ]);
      const normalizedVelocity = status.enabled
        ? velocityPayload.salesVelocity.filter((v) => v.windowDays === 30)
        : velocityPayload.salesVelocity;
      setSync(status);
      setSuppliers(suppliersPayload.suppliers);
      setMappings(mappingsPayload.mappings);
      setRecommendations(recommendationsPayload.recommendations);
      setSalesVelocity(normalizedVelocity);
      setReorderQueue(queuePayload.queue);
      setDataError(null);
      return {
        status,
        suppliers: suppliersPayload.suppliers,
        mappings: mappingsPayload.mappings,
        recommendations: recommendationsPayload.recommendations,
        salesVelocity: normalizedVelocity,
        queue: queuePayload.queue,
      };
    } catch (error) {
      setSync(null);
      setDataError(error instanceof Error ? error.message : "Unable to load supplier data");
      return null;
    }
  };

  const loadProducts = async () => {
    if (!shop) {
      return [];
    }

    const payload = await fetchJson<{ products: VariantSnapshot[] }>(
      `/api/products?shop=${encodeURIComponent(shop)}`,
    );

    setProductsState({
      status: payload.products.length ? "success" : "empty",
      snapshots: payload.products,
    });

    return payload.products;
  };

  useEffect(()=>{
    if(!shop||demoMode)return
    const timer=setInterval(async()=>{
      try{
        const next=await fetchJson<Status>(`/api/core/status?shop=${encodeURIComponent(shop)}`)
        if(next.asOf!==sync?.asOf){setSync(null);await Promise.all([loadProducts(),loadSupplyChainData()])}
        else setSync(next)
      }catch{setSync(null)}
    },60000)
    return ()=>clearInterval(timer)
  },[shop,demoMode,sync?.asOf])
  const syncProducts = async () => {
    if (!shop) {
      return;
    }

    setIsSyncingProducts(true);
    setProductsState((current) => ({
      status: "loading",
      snapshots: current.snapshots,
    }));

    try {
      await fetchJson(`/api/sync/products?shop=${encodeURIComponent(shop)}`, {
        method: "POST",
      });
      await loadProducts();
      await loadSupplyChainData();
      setDataError(null);
    } catch (error) {
      setProductsState({
        status: "error",
        snapshots: [],
        error: error instanceof Error ? error.message : "Unable to sync products from Shopify",
      });
    } finally {
      setIsSyncingProducts(false);
    }
  };

  const syncOrders = async () => {
    if (!shop) {
      return;
    }

    setIsSyncingOrders(true);
    try {
      const result = await fetchJson<OrdersSyncResult>(
        `/api/sync/orders?shop=${encodeURIComponent(shop)}&windowDays=30`,
        { method: "POST" },
      );
      setOrdersSyncResult(result);
      setAutoOrderSyncState({
        status: result.ordersScanned > 0 ? "completed_with_orders" : "completed_no_orders",
        message: result.ordersScanned > 0
          ? `Synced ${result.ordersScanned} orders from the last 30 days.`
          : "0 orders found in the last 30 days — no sales velocity is fabricated.",
      });
      await loadProducts();
      await fetchJson(`/api/recommendations/generate?shop=${encodeURIComponent(shop)}`, {
        method: "POST",
      });
      await loadSupplyChainData();
      setDataError(null);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unable to sync orders";
      setAutoOrderSyncState({ status: "failed", message });
      await loadSupplyChainData();
      setDataError(message);
    } finally {
      setIsSyncingOrders(false);
    }
  };

  useEffect(() => {
    if (!shop) {
      return;
    }

    let isActive = true;
    const isFirstBootstrap = !bootstrappedShopsRef.current.has(shop);
    if (isFirstBootstrap) {
      bootstrappedShopsRef.current.add(shop);
      // Record real app_opened event independently of product sync side effects.
      void fetchJson(`/api/app-events/opened?shop=${encodeURIComponent(shop)}`, {
        method: "POST",
        body: JSON.stringify({
          source: "embedded_app",
          embedded: Boolean(host),
          path: typeof window === "undefined" ? "/" : window.location.pathname,
        }),
      }).catch(() => {
        // Observability must never interrupt app initialization.
      });
    }

    setProductsState({ status: "loading", snapshots: [] });

    const bootstrap = async () => {
      try {
        let snapshots = (
          await fetchJson<{ products: VariantSnapshot[] }>(
            `/api/products?shop=${encodeURIComponent(shop)}`,
          )
        ).products;
        if (!isActive) {
          return;
        }

        if (snapshots.length === 0) {
          setIsSyncingProducts(true);
          try {
            await fetchJson(`/api/sync/products?shop=${encodeURIComponent(shop)}&mode=auto`, {
              method: "POST",
            });
            snapshots = (
              await fetchJson<{ products: VariantSnapshot[] }>(
                `/api/products?shop=${encodeURIComponent(shop)}`,
              )
            ).products;
          } finally {
            if (isActive) {
              setIsSyncingProducts(false);
            }
          }
        }

        if (!isActive) {
          return;
        }

        setProductsState({
          status: snapshots.length ? "success" : "empty",
          snapshots,
        });

        const loaded = await loadSupplyChainData();
        if (!isActive || !isFirstBootstrap) {
          return;
        }

        if (snapshots.length > 0 && loaded && loaded.salesVelocity.length === 0) {
          // Existing merchants may have stale product snapshots (>36h old) from prior installs.
          // Refresh product snapshots first so core/status asOf advances and generated reorder dates display.
          const oldestProductSyncMs = snapshots
            .map((item) => {
              const raw = item.syncedAt || item.updatedAt;
              return raw ? Date.parse(raw) : NaN;
            })
            .filter(Number.isFinite)
            .sort((a, b) => a - b)[0];
          const productsAreStale =
            oldestProductSyncMs === undefined || Date.now() - oldestProductSyncMs > 36 * 3600 * 1000;
          if (productsAreStale) {
            setIsSyncingProducts(true);
            try {
              await fetchJson(`/api/sync/products?shop=${encodeURIComponent(shop)}&mode=auto`, {
                method: "POST",
              });
              const refreshed = (
                await fetchJson<{ products: VariantSnapshot[] }>(
                  `/api/products?shop=${encodeURIComponent(shop)}`,
                )
              ).products;
              if (isActive) {
                snapshots = refreshed;
                setProductsState({
                  status: refreshed.length ? "success" : "empty",
                  snapshots: refreshed,
                });
              }
            } finally {
              if (isActive) {
                setIsSyncingProducts(false);
              }
            }
          }

          if (!isActive || snapshots.length === 0) {
            return;
          }

          if (loaded.status.hasReadOrdersScope === false) {
            setAutoOrderSyncState({
              status: "failed",
              errorCode: "missing_read_orders_scope",
              message: "Order read permission (read_orders) is missing. Reconnect Shopify to sync order history.",
            });
            return;
          }
          setIsSyncingOrders(true);
          setAutoOrderSyncState({ status: "running", message: "Syncing your last 30 days of orders automatically..." });
          try {
            const autoResult = await fetchJson<OrdersSyncResult>(
              `/api/sync/orders?shop=${encodeURIComponent(shop)}&windowDays=30&mode=auto`,
              { method: "POST" },
            );
            if (!isActive) {
              return;
            }
            if (autoResult.skipped) {
              if (autoResult.reason === "cooldown") {
                setAutoOrderSyncState({
                  status: "skipped",
                  errorCode: autoResult.errorCode ?? null,
                  nextAttemptAt: autoResult.nextAttemptAt ?? null,
                  message: `Automatic order sync is paused after a previous error${autoResult.errorCode ? ` (${autoResult.errorCode})` : ""}. You can retry manually when ready.`,
                });
              } else if (autoResult.reason === "no_products") {
                setAutoOrderSyncState({
                  status: "skipped",
                  message: "No products synced yet — order sync skipped.",
                });
              } else {
                setAutoOrderSyncState({
                  status: autoResult.hasOrders ? "completed_with_orders" : "completed_no_orders",
                  message: autoResult.hasOrders
                    ? "Order history was already synced."
                    : "Order sync already ran — 0 orders found in the last 30 days.",
                });
              }
            } else {
              setOrdersSyncResult(autoResult);
              setAutoOrderSyncState({
                status: autoResult.ordersScanned > 0 ? "completed_with_orders" : "completed_no_orders",
                message: autoResult.ordersScanned > 0
                  ? `Automatically synced ${autoResult.ordersScanned} orders from the last 30 days.`
                  : "Order sync complete: 0 orders found in the last 30 days — no sales velocity is fabricated.",
              });
              await fetchJson(`/api/recommendations/generate?shop=${encodeURIComponent(shop)}`, {
                method: "POST",
              });
              await loadSupplyChainData();
            }
          } catch (orderError) {
            if (isActive) {
              const message = orderError instanceof Error ? orderError.message : "Automatic order sync failed";
              setAutoOrderSyncState({ status: "failed", message });
              setDataError(message);
            }
          } finally {
            if (isActive) {
              setIsSyncingOrders(false);
            }
          }
        }
      } catch (error) {
        if (!isActive) {
          return;
        }
        setProductsState({
          status: "error",
          snapshots: [],
          error: error instanceof Error ? error.message : "Unable to load products",
        });
      }
    };

    void bootstrap();

    return () => {
      isActive = false;
    };
  }, [shop, host]);

  useEffect(() => {
    if (!shop) {
      return;
    }

    let isActive = true;
    setBillingState({ status: "loading" });

    fetchJson<BillingStatusPayload>(`/api/billing/status?shop=${encodeURIComponent(shop)}`)
      .then((payload) => {
        if (isActive) {
          setBillingState({ status: "ready", billing: payload.billing });
        }
      })
      .catch((error) => {
        if (isActive) {
          setBillingState({
            status: "error",
            error: error instanceof Error ? error.message : "Unable to load billing status",
          });
        }
      });

    return () => {
      isActive = false;
    };
  }, [shop]);

  const startBilling = async (plan: "AI_PRO" | "AI_BUSINESS" = "AI_PRO") => {
    if (!shop) {
      return;
    }

    setIsStartingBilling(true);
    try {
      trackCommercialEvent("upgrade_click", {
        feature: tabs[selectedTab]?.id || "unknown",
        plan,
      });
      const payload = await fetchJson<BillingSubscribePayload>(
        `/api/billing/create?shop=${encodeURIComponent(shop)}`,
        {
          method: "POST",
          body: JSON.stringify({ plan }),
        },
      );
      redirectToShopifyBillingApproval(payload.confirmationUrl);
    } catch (error) {
      setDataError(error instanceof Error ? error.message : "Unable to start Shopify Billing");
    } finally {
      setIsStartingBilling(false);
    }
  };

  const cancelBilling = async () => {
    if (!shop) return;
    setIsCancellingBilling(true);
    try {
      const payload = await fetchJson<BillingStatusPayload>(
        `/api/billing/cancel?shop=${encodeURIComponent(shop)}`,
        { method: "POST" },
      );
      setBillingState({ status: "ready", billing: payload.billing });
    } catch (error) {
      setDataError(error instanceof Error ? error.message : "Unable to cancel Shopify Billing");
    } finally {
      setIsCancellingBilling(false);
    }
  };

  const productInsights = useMemo(
    () => buildProductInsights(productsState, demoMode),
    [demoMode, productsState],
  );
  const currentPath = typeof window === "undefined" ? "/" : window.location.pathname;
  const isPro = billingState.status === "ready" && billingState.billing.subscribed;


  if (currentPath === "/landing") {
    return (
      <AppProvider i18n={enTranslations}>
        <LandingPage />
      </AppProvider>
    );
  }

  if (currentPath === "/onboarding") {
    return (
      <AppProvider i18n={enTranslations}>
        <OnboardingPage />
      </AppProvider>
    );
  }

  if (currentPath === "/privacy-policy") {
    return (
      <AppProvider i18n={enTranslations}>
        <PrivacyPolicyPage />
      </AppProvider>
    );
  }

  if (currentPath === "/terms-of-service") {
    return (
      <AppProvider i18n={enTranslations}>
        <TermsOfServicePage />
      </AppProvider>
    );
  }

  // Show a clear entry guide instead of an infinite spinner when opened outside Shopify Admin.
  if (!host && !shop && !demoMode) {
    return (
      <AppProvider i18n={enTranslations}>
        <Page
          title="China Supply Radar"
          subtitle="Track inventory days of cover, China supplier lead times, and 2027 Chinese New Year reorder dates."
        >
          <Layout>
            <Layout.Section>
              <Card>
                <BlockStack gap="400">
                  <Text as="h2" variant="headingMd">Open this app inside your Shopify Admin</Text>
                  <Text as="p" tone="subdued">
                    China Supply Radar needs an authenticated Shopify store session to sync products, 30-day orders, and supplier lead times securely.
                  </Text>
                  <List>
                    <List.Item>Go to Shopify Admin &rarr; Apps &rarr; China Supply Radar to launch your store workspace.</List.Item>
                    <List.Item>Once opened, products and 30-day orders sync automatically (zero sales fabricated if you have 0 orders).</List.Item>
                    <List.Item>Enter your real factory lead time in Quick Start to get your first reorder date.</List.Item>
                  </List>
                  <InlineStack gap="300">
                    <Button variant="primary" url="/?demoMode=1">Preview interactive demo</Button>
                    <Button url="/landing">Learn more &amp; pricing</Button>
                  </InlineStack>
                </BlockStack>
              </Card>
            </Layout.Section>
          </Layout>
        </Page>
      </AppProvider>
    );
  }

  if (productsState.status === "loading") {
    return (
      <AppProvider i18n={enTranslations}>
        <Page title="China Supply Radar">
          <BlockStack gap="500" align="center">
            <Spinner size="large" />
            <Text as="p" variant="headingMd" tone="subdued">Loading your supply chain data...</Text>
          </BlockStack>
        </Page>
      </AppProvider>
    );
  }

  const appContent = (
    <Page
      title="China Supply Radar"
      subtitle="Avoid stockouts from Chinese factory holidays. Optimize reorder timing based on real sales data and supplier lead times."
      primaryAction={<Button variant="primary" onClick={syncOrders} loading={isSyncingOrders}>Sync Order History</Button>}
      secondaryActions={[
        {
          content: "Sync Products & Inventory",
          onAction: syncProducts,
          loading: isSyncingProducts,
        },
      ]}
    >
      {!demoMode&&<Box paddingBlockEnd="400"><Banner tone={stale||sync?.state==="FAILED"?"warning":"info"} title={stale?"Data outdated or unverified · Recommendations paused":"Inventory and sales snapshot"}>
        <p>Status {sync?.state??"UNKNOWN"} · Data as of {sync?.asOf?new Date(sync.asOf).toUTCString():"unknown"} · Last successful sync {sync?.lastSuccess?new Date(sync.lastSuccess).toUTCString():"not recorded"}</p>
        <p>{sync?.error&&sync.error+" · "}{stale?"Sync products and orders before relying on reorder dates.":"Estimates use the last saved data."} {sync?.enabled?"Daily pilot · 30-day calendar sales. Point inventories cannot establish in-stock duration.":""}</p>
      </Banner></Box>}
      {billingState.status === "ready" && !isPro && !dismissedPlanBanner ? (
        <Banner
          title="Free plan: 50 SKUs, 5 suppliers, 2 AI checks/mo"
          tone="info"
          onDismiss={() => setDismissedPlanBanner(true)}
        >
          <p>Upgrade to AI Pro ($9.99/mo flat — zero GMV tax) for 300 SKUs, 30 AI checks/mo, and Weekly AI Reorder Briefs.</p>
        </Banner>
      ) : null}
      <Tabs
        tabs={tabs}
        selected={selectedTab}
        onSelect={setSelectedTab}
        fitted
      />
      {dataError ? (
        <Box paddingBlockStart="400">
          <Banner
            tone={isShopifyReconnectError(dataError) ? "warning" : "critical"}
            title={isShopifyReconnectError(dataError) ? "Reconnect Shopify" : "Shopify data sync failed"}
          >
            <p>{dataError}</p>
            {isShopifyReconnectError(dataError) && shop ? (
              <div style={{ marginTop: "0.75rem" }}>
                <Button onClick={() => reconnectShopify(shop)}>Reconnect Shopify</Button>
              </div>
            ) : null}
          </Banner>
        </Box>
      ) : null}
      <Box paddingBlockStart="500">
        {selectedTab === 0 ? (
          <Overview
            shop={shop}
            isPaid={isPro}
            productInsights={productInsights}
            productsState={productsState}
            suppliers={suppliers}
            mappings={mappings}
            recommendations={recommendations}
            salesVelocity={salesVelocity}
            reorderQueue={reorderQueue}
            ordersSyncResult={ordersSyncResult}
            autoOrderSyncState={autoOrderSyncState}
            quickStartResult={quickStartResult}
            onQuickStartComplete={async (result) => {
              setQuickStartResult(result);
              await loadSupplyChainData();
            }}
            isSyncingOrders={isSyncingOrders}
            isSyncingProducts={isSyncingProducts}
            demoMode={demoMode}
            dataError={dataError}
            onSyncOrders={syncOrders}
            onSyncProducts={syncProducts}
            onOpenSuppliers={() => setSelectedTab(1)}
            onOpenQueue={() => setSelectedTab(3)}
            billingState={billingState}
            isStartingBilling={isStartingBilling}
            onStartBilling={startBilling}
            onCancelBilling={cancelBilling}
            isCancellingBilling={isCancellingBilling}
            aiResult={aiResult}
            onAiResult={setAiResult}
          />
        ) : null}
        {selectedTab === 1 ? (
          <BlockStack gap="400">
            {sync?.enabled&&shop&&<CoreTools suppliers={suppliers} refresh={async () => { await loadSupplyChainData(); }} submit={data=>fetchJson(`/api/core/supplier-kit?shop=${encodeURIComponent(shop)}`,{method:"POST",body:JSON.stringify(data)})}/>}
            <Suppliers
              shop={shop}
              suppliers={suppliers}
              isPro={isPro}
              onChanged={loadSupplyChainData}
            />
            <Card>
              <BlockStack gap="300">
                <Text as="h2" variant="headingMd">Map your SKU to a supplier</Text>
                <Text as="p" tone="subdued">Add a supplier above, choose it below, then sync order history to calculate reorder risk.</Text>
                <ProductsMappingTable
                  productInsights={productInsights}
                  snapshots={productsState.snapshots}
                  suppliers={suppliers}
                  mappings={mappings}
                  salesVelocity={salesVelocity}
                  shop={shop}
                  onMapped={loadSupplyChainData}
                />
              </BlockStack>
            </Card>
          </BlockStack>
        ) : null}
        {sync?.enabled&&[2,3].includes(selectedTab)&&<Box paddingBlockEnd="400"><Card><BlockStack gap="200">
          <Text as="h2" variant="headingMd">How the estimate was made</Text>
          <p>Net units ÷ 30 calendar days. In-stock estimates require matched sales and observed durations. They do not measure latent demand. Dates use the saved snapshot, production time, logistics and safety buffer.</p>
          {!stale&&shop&&sync.asOf&&<RateComparison key={sync.asOf} products={productsState.snapshots} asOf={sync.asOf} submit={data=>fetchJson(`/api/core/observed?shop=${encodeURIComponent(shop)}`,{method:"POST",body:JSON.stringify(data)})}/>}
          <div className="csr-scroll"><table><thead><tr><th>SKU</th><th>Rate / day</th><th>In-stock time coverage</th><th>Confidence · Reason</th><th>Completion / arrival / order by</th></tr></thead><tbody>{salesVelocity.filter(v=>v.windowDays===30).map(v=>{
            const r=recommendations.find(x=>x.variantSnapshotId===v.variantSnapshotId)
            const d=v.rateDetails?JSON.parse(v.rateDetails):null
            const dates=r?.scheduleDetails?JSON.parse(r.scheduleDetails):null
            return <tr key={v.id}><td>{productsState.snapshots.find(p=>p.id===v.variantSnapshotId)?.sku||"—"}</td><td>{v.estimatedDailySales.toFixed(2)} · {d?.basis||"CALENDAR"}</td><td>{d?Math.round(100*d.completeness)+"%":"Unknown"}</td><td>{d?.confidence||"Unknown"} · {d?.reason?.replaceAll("_"," ")||"—"}</td><td>{dates?[dates.completion,dates.arrival,dates.latest].join(" / "):r?.latestReorderDate?.slice(0,10)||"Pending"}</td></tr>
          })}</tbody></table></div>
        </BlockStack></Card></Box>}
        {selectedTab === 2 ? (
          <Orders
            products={productsState.snapshots}
            ordersSyncResult={ordersSyncResult}
            autoOrderSyncState={autoOrderSyncState}
            salesVelocity={salesVelocity}
            isSyncingOrders={isSyncingOrders}
            onSyncOrders={syncOrders}
          />
        ) : null}
        {selectedTab === 3 && stale ? <Banner tone="warning">Refresh data to calculate reorder dates. Previous recommendations are hidden.</Banner> : selectedTab === 3 ? (
          <Recommendations
            shop={shop}
            isPaid={isPro}
            recommendations={recommendations}
            reorderQueue={reorderQueue}
            products={productsState.snapshots}
            suppliers={suppliers}
            productInsights={productInsights}
            isSyncingOrders={isSyncingOrders}
            onSyncOrders={syncOrders}
            onStartBilling={startBilling}
            aiResult={aiResult}
            onAiResult={setAiResult}
          />
        ) : null}
        {selectedTab === 4 ? <HolidayCalendar /> : null}
        {selectedTab === 5 ? (
          <Settings
            shop={shop}
            billingState={billingState}
            isStartingBilling={isStartingBilling}
            onStartBilling={startBilling}
            onCancelBilling={cancelBilling}
            isCancellingBilling={isCancellingBilling}
          />
        ) : null}
      </Box>
    </Page>
  );

  return (
    <AppProvider i18n={enTranslations}>
      {appContent}
    </AppProvider>
  );
}

function LandingPage() {
  return (
    <div className="landingPage">
      <section className="landingHero">
        <div className="landingShell landingHeroGrid">
          <BlockStack gap="500">
            <Badge tone="success">Shopify inventory risk prediction</Badge>
            <BlockStack gap="300">
              <h1>Prevent Stockouts Before They Happen</h1>
              <p>
                Predict inventory risks and reorder timing using real Shopify sales data and China supply chain signals.
              </p>
            </BlockStack>
            <InlineStack gap="300">
              <Button variant="primary" url="/onboarding">Start Free Trial</Button>
              <Button url="/onboarding">Install App</Button>
            </InlineStack>
          </BlockStack>
          <div className="heroPreview" aria-label="China Supply Radar product preview">
            <img src="/screenshots/shopify-dashboard-overview.png" alt="China Supply Radar dashboard preview" />
          </div>
        </div>
      </section>

      <section className="landingBand">
        <div className="landingShell">
          <div className="valueGrid">
            {[
              "Predict inventory shortages before they happen",
              "Avoid China holiday production delays",
              "Know exactly when to reorder each SKU",
            ].map((item) => (
              <div className="valueCard" key={item}>
                <span />
                <strong>{item}</strong>
              </div>
            ))}
          </div>
        </div>
      </section>

      <section className="landingSection">
        <div className="landingShell">
          <div className="sectionHeading">
            <h2>How it works</h2>
          </div>
          <div className="stepsGrid">
            {[
              "Connect your Shopify store",
              "We analyze sales + inventory data",
              "Get reorder recommendations automatically",
            ].map((step, index) => (
              <div className="stepCard" key={step}>
                <span>{index + 1}</span>
                <h3>{step}</h3>
              </div>
            ))}
          </div>
        </div>
      </section>

      <section className="landingSection previewSection">
        <div className="landingShell">
          <div className="sectionHeading">
            <h2>Product preview</h2>
          </div>
          <div className="screenshotGrid">
            {screenshotPreviews.map((preview) => (
              <article className="screenshotCard" key={preview.title}>
                <img src={preview.src} alt={`${preview.title} screenshot`} />
                <div>
                  <h3>{preview.title}</h3>
                  <p>{preview.caption}</p>
                </div>
              </article>
            ))}
          </div>
        </div>
      </section>

      <section className="landingSection">
        <div className="landingShell">
          <div className="sectionHeading">
            <h2>Pricing</h2>
          </div>
          <div className="pricingGrid">
            <PlanCard
              name="Free"
              price="$0/month"
              features={[
                "Up to 50 active SKUs & 5 suppliers",
                "Deterministic stock coverage & reorder dates",
                "China holiday delay risk calendar",
                "2 AI inventory risk checks / month",
              ]}
              action="Start Free"
            />
            <PlanCard
              name="AI Pro"
              price="$9.99/month"
              featured
              features={[
                "Up to 300 active SKUs & unlimited suppliers",
                "Flat pricing — no GMV growth tax",
                "30 AI inventory diagnoses / month",
                "Weekly AI reorder & CNY brief",
                "Chrome Extension Pro entitlement",
              ]}
              action="Start AI Pro $9.99/mo"
            />
            <PlanCard
              name="AI Business"
              price="$29.99/month"
              features={[
                "Unlimited SKUs & suppliers",
                "150 AI analyses / month",
                "Batch SKU purchase plan & MOQ guidance",
                "China factory shutdown buffer modeling",
                "Chrome Extension Pro entitlement",
              ]}
              action="Start AI Business $29.99/mo"
            />
          </div>
        </div>
      </section>

      <section className="finalCta">
        <div className="landingShell">
          <h2>Never miss a stockout again</h2>
          <Button variant="primary" url="/onboarding">Start Free or AI Pro ($9.99/mo)</Button>
        </div>
      </section>
    </div>
  );
}

function PlanCard({
  name,
  price,
  features,
  action,
  featured = false,
}: {
  name: string;
  price: string;
  features: string[];
  action: string;
  featured?: boolean;
}) {
  return (
    <article className={featured ? "planCard planCardFeatured" : "planCard"}>
      <BlockStack gap="400">
        <BlockStack gap="100">
          <h3>{name}</h3>
          <p>{price}</p>
        </BlockStack>
        <ul>
          {features.map((feature) => (
            <li key={feature}>{feature}</li>
          ))}
        </ul>
        <Button variant={featured ? "primary" : undefined} url="/onboarding">{action}</Button>
      </BlockStack>
    </article>
  );
}

function OnboardingPage() {
  return (
    <div className="onboardingPage">
      <div className="onboardingShell">
        <BlockStack gap="500">
          <BlockStack gap="200">
            <Badge tone="success">Setup preview</Badge>
            <h1>Inventory prediction is ready</h1>
          </BlockStack>
          <div className="onboardingSteps">
            {[
              "Connect your Shopify store",
              "Analyzing your inventory...",
              "Spot 2027 Chinese New Year stockout risk early",
              "Free for 50 SKUs · AI Pro $9.99/month (zero GMV tax)",
            ].map((step, index) => (
              <div className={index === 2 ? "onboardingStep onboardingResult" : "onboardingStep"} key={step}>
                <span>{`Step ${index + 1}`}</span>
                <strong>{step}</strong>
              </div>
            ))}
          </div>
          <InlineStack gap="300">
            <Button variant="primary" url="/?demoMode=1">Open dashboard</Button>
            <Button url="/landing">View 3-tier pricing</Button>
          </InlineStack>
        </BlockStack>
      </div>
    </div>
  );
}

function PrivacyPolicyPage() {
  return (
    <LegalPage title="Privacy Policy" updated="July 3, 2026">
      <h2>Overview</h2>
      <p>
        China Supply Radar helps Shopify merchants monitor inventory, forecast reorder timing, and plan around China supply chain delays.
        This policy explains what data we use and how we protect it.
      </p>
      <h2>Data We Process</h2>
      <ul>
        <li>Shop domain, installation status, app scopes, and encrypted access token.</li>
        <li>Product, variant, inventory, SKU, and price data from Shopify.</li>
        <li>Order line item quantities, variant IDs, order created dates, and cancellation status for sales velocity calculation.</li>
        <li>Supplier names, lead times, notes, and supplier mappings entered by the merchant.</li>
      </ul>
      <h2>Data We Do Not Store</h2>
      <ul>
        <li>Customer names, emails, phone numbers, shipping addresses, billing addresses, or payment information.</li>
        <li>Credit card details or Shopify billing payment credentials.</li>
      </ul>
      <h2>How Data Is Used</h2>
      <p>
        Data is used to calculate daily sales, stock coverage, reorder recommendations, supplier risk, and China holiday delay alerts.
        When you invoke an optional AI Inventory Diagnosis or Weekly AI Reorder Brief, only anonymized, aggregated SKU-level metrics
        (SKU label, stock count, daily velocity, coverage days, lead time, MOQ, and holiday window) are sent to our server-side AI
        gateway. Customer PII, shop domains, and supplier contact emails/phones are stripped prior to AI processing.
        The app does not write orders, modify checkout, or change Shopify store data.
      </p>
      <h2>Retention And Deletion</h2>
      <p>
        Shopify access and refresh tokens are encrypted at the application layer using authenticated encryption. When the app is
        uninstalled, shop session/token data and all app-specific product, supplier, sales velocity, and recommendation data are deleted.
        A Shopify shop-redact request performs the same deletion again as a compliance safeguard. Deletion is executed immediately by
        the application and no later than 7 days after receipt. Order-derived statistics are not retained after shop-level deletion.
      </p>
      <h2>Contact</h2>
      <p>For privacy requests, contact the app owner through the Shopify App Store listing support channel.</p>
    </LegalPage>
  );
}

function TermsOfServicePage() {
  return (
    <LegalPage title="Terms of Service" updated="July 3, 2026">
      <h2>Service</h2>
      <p>
        China Supply Radar provides informational inventory planning, reorder forecasting, and China holiday delay detection for Shopify merchants.
      </p>
      <h2>Merchant Responsibility</h2>
      <p>
        Recommendations are planning signals only. You remain responsible for purchasing, inventory, supplier, legal, tax, and financial decisions.
      </p>
      <h2>Billing</h2>
      <p>
        Paid subscriptions are processed through Shopify Billing. Available recurring plans include AI Pro ($9.99/month) and AI Business ($29.99/month), plus continued support for legacy Pro ($29/month) subscribers.
      </p>
      <h2>Acceptable Use</h2>
      <p>
        You agree to use the service in compliance with Shopify terms, applicable laws, and your supplier agreements.
      </p>
      <h2>Limitations</h2>
      <p>
        We do not guarantee that recommendations will prevent every stockout, overstock, shipping delay, supplier delay, or business loss.
      </p>
      <h2>Termination</h2>
      <p>
        You may stop using the service by uninstalling the app from your Shopify store. On uninstall, app access to your store is removed and stored app data is deleted.
      </p>
    </LegalPage>
  );
}

function LegalPage({
  title,
  updated,
  children,
}: {
  title: string;
  updated: string;
  children: ReactNode;
}) {
  return (
    <div className="legalPage">
      <main className="legalShell">
        <BlockStack gap="500">
          <BlockStack gap="200">
            <Badge tone="info">China Supply Radar</Badge>
            <h1>{title}</h1>
            <p className="legalUpdated">Last updated: {updated}</p>
          </BlockStack>
          <div className="legalContent">{children}</div>
        </BlockStack>
      </main>
    </div>
  );
}

function Overview({
  shop,
  isPaid,
  productInsights,
  productsState,
  suppliers,
  mappings,
  recommendations,
  salesVelocity,
  reorderQueue,
  ordersSyncResult,
  autoOrderSyncState,
  quickStartResult,
  onQuickStartComplete,
  isSyncingOrders,
  isSyncingProducts,
  demoMode,
  dataError,
  onSyncOrders,
  onSyncProducts,
  onOpenSuppliers,
  onOpenQueue,
  billingState,
  isStartingBilling,
  onStartBilling,
  onCancelBilling,
  isCancellingBilling,
  aiResult,
  onAiResult,
}: {
  shop: string | null;
  isPaid: boolean;
  productInsights: ProductInsight[];
  productsState: ProductsState;
  suppliers: Supplier[];
  mappings: SupplierMapping[];
  recommendations: Recommendation[];
  salesVelocity: SalesVelocity[];
  reorderQueue: ReorderQueueItem[];
  ordersSyncResult: OrdersSyncResult | null;
  autoOrderSyncState: AutoOrderSyncState;
  quickStartResult: QuickStartResult | null;
  onQuickStartComplete: (result: QuickStartResult) => Promise<void>;
  isSyncingOrders: boolean;
  isSyncingProducts: boolean;
  demoMode: boolean;
  dataError: string | null;
  onSyncOrders: () => void;
  onSyncProducts: () => void;
  onOpenSuppliers: () => void;
  onOpenQueue: () => void;
  billingState: BillingState;
  isStartingBilling: boolean;
  onStartBilling: (plan?: "AI_PRO" | "AI_BUSINESS") => void;
  onCancelBilling: () => void;
  isCancellingBilling: boolean;
  aiResult: AiCopilotApiResponse | null;
  onAiResult: (next: AiCopilotApiResponse) => void;
}) {
  const summary = getDashboardSummary(
    productsState,
    productInsights,
    recommendations,
    salesVelocity,
    ordersSyncResult,
    demoMode,
  );
  const holidayImpact = getNextHolidayImpact(new Date());
  const decision = getInventoryDecision(
    productsState,
    summary,
    recommendations,
    salesVelocity,
    reorderQueue,
    ordersSyncResult,
    demoMode,
  );
  const kpis = getDecisionKpis(
    productsState,
    summary,
    recommendations,
    salesVelocity,
    reorderQueue,
    ordersSyncResult,
    demoMode,
  );
  const skuCards = getSkuCards(productInsights, recommendations, productsState.snapshots);
  const hasSyncedOrders = Boolean(ordersSyncResult) || salesVelocity.length > 0 || recommendations.length > 0;
  const hasPositiveSales = salesVelocity.some((item) => item.unitsSold > 0);
  const hasMappedSupplier = suppliers.length > 0 && mappings.length > 0;
  const firstReorderRec =
    quickStartResult?.firstRecommendation ||
    recommendations.find(
      (rec) => Boolean(rec.supplierId) && rec.latestReorderDate !== null && !rec.riskLevel.startsWith("pending"),
    ) ||
    null;
  const setupComplete =
    productsState.snapshots.length > 0 && hasSyncedOrders && hasMappedSupplier && Boolean(firstReorderRec);

  return (
    <Layout>
      <Layout.Section>
        <ProductsStateBanner
          productsState={productsState}
          loading={isSyncingProducts}
          onSyncProducts={onSyncProducts}
        />
      </Layout.Section>
      {!demoMode && (!setupComplete || quickStartResult) ? (
        <Layout.Section>
          <QuickStartCard
            shop={shop}
            snapshots={productsState.snapshots}
            suppliers={suppliers}
            mappings={mappings}
            salesVelocity={salesVelocity}
            hasSyncedOrders={hasSyncedOrders}
            hasPositiveSales={hasPositiveSales}
            hasMappedSupplier={hasMappedSupplier}
            autoOrderSyncState={autoOrderSyncState}
            ordersSyncResult={ordersSyncResult}
            isSyncingOrders={isSyncingOrders}
            onSyncOrders={onSyncOrders}
            onOpenSuppliers={onOpenSuppliers}
            onOpenQueue={onOpenQueue}
            firstReorderRec={firstReorderRec}
            quickStartResult={quickStartResult}
            onQuickStartComplete={onQuickStartComplete}
          />
        </Layout.Section>
      ) : null}
      <Layout.Section>
        <Card>
          <BlockStack gap="300">
            <InlineStack align="space-between" blockAlign="start" gap="400" wrap>
              <BlockStack gap="200">
                <Text as="p" variant="headingSm" tone="subdued">Inventory Status</Text>
                <InlineStack gap="300" blockAlign="center">
                  <Text as="h1" variant="heading2xl">{decision.status}</Text>
                  <Badge tone={decision.tone}>{decision.status}</Badge>
                </InlineStack>
                <Text as="p" variant="headingLg">{decision.message}</Text>
              </BlockStack>
              <BillingButton
                billingState={billingState}
                loading={isStartingBilling}
                onStartBilling={onStartBilling}
              />
            </InlineStack>
          </BlockStack>
        </Card>
      </Layout.Section>
      <Layout.Section>
        <InlineGrid columns={{ xs: 1, md: 3 }} gap="400">
          {kpis.map((metric) => (
            <MetricCard key={metric.label} label={metric.label} value={metric.value} tone={metric.tone} />
          ))}
        </InlineGrid>
      </Layout.Section>
      <Layout.Section>
        <AiCopilotCard
          shop={shop}
          isPaid={isPaid}
          hasRecommendations={recommendations.length > 0}
          fetchJson={fetchJson}
          onStartBilling={onStartBilling}
          externalResult={aiResult}
          onResultChange={onAiResult}
        />
      </Layout.Section>
      <Layout.Section>
        <Card>
          <BlockStack gap="300">
            <Text as="h2" variant="headingMd">Recommended Action</Text>
            <Text as="p" variant="headingLg">{decision.action}</Text>
            <InlineStack gap="300">
              <Button variant={decision.status === "Healthy" ? undefined : "primary"} onClick={onOpenQueue}>
                {decision.status === "Healthy" ? "Review inventory" : "Open reorder queue"}
              </Button>
              <Button onClick={onSyncOrders} loading={isSyncingOrders}>Refresh recommendations</Button>
            </InlineStack>
          </BlockStack>
        </Card>
      </Layout.Section>
      <Layout.Section>
        <Card>
          <BlockStack gap="400">
            <InlineStack align="space-between">
              <Text as="h2" variant="headingMd">SKU Risk List</Text>
              <Text as="p" tone="subdued">Stock, coverage, and risk by product</Text>
            </InlineStack>
            <SkuRiskCards items={skuCards} />
          </BlockStack>
        </Card>
      </Layout.Section>
      <Layout.Section>
        <Card>
          <BlockStack gap="400">
            <InlineStack align="space-between">
              <Text as="h2" variant="headingMd">China Holiday Impact</Text>
              <Text as="p" tone="subdued">Next production delay window</Text>
            </InlineStack>
            <InlineGrid columns={{ xs: 1, md: 3 }} gap="300">
              <SyncResultMetric label="Next holiday" value={holidayImpact.name} />
              <SyncResultMetric label="Days remaining" value={holidayImpact.daysRemaining} />
              <SyncResultMetric label="Order before" value={holidayImpact.orderBeforeDate} />
            </InlineGrid>
          </BlockStack>
        </Card>
      </Layout.Section>
      <Layout.Section>
        <Card>
          <BlockStack gap="300">
            <Text as="h2" variant="headingMd">Prevent Stockouts Before They Happen</Text>
            <Text as="p" tone="subdued">
              Predict inventory risk, detect China holiday delays, and identify slow-moving SKUs.
            </Text>
            <BillingSummary billingState={billingState} onCancel={onCancelBilling} cancelling={isCancellingBilling} />
            <BillingButton
              billingState={billingState}
              loading={isStartingBilling}
              onStartBilling={onStartBilling}
            />
          </BlockStack>
        </Card>
      </Layout.Section>
    </Layout>
  );
}

function QuickStartCard({
  shop,
  snapshots,
  suppliers,
  mappings,
  salesVelocity,
  hasSyncedOrders,
  hasPositiveSales,
  hasMappedSupplier,
  autoOrderSyncState,
  ordersSyncResult,
  isSyncingOrders,
  onSyncOrders,
  onOpenSuppliers,
  onOpenQueue,
  firstReorderRec,
  quickStartResult,
  onQuickStartComplete,
}: {
  shop: string | null;
  snapshots: VariantSnapshot[];
  suppliers: Supplier[];
  mappings: SupplierMapping[];
  salesVelocity: SalesVelocity[];
  hasSyncedOrders: boolean;
  hasPositiveSales: boolean;
  hasMappedSupplier: boolean;
  autoOrderSyncState: AutoOrderSyncState;
  ordersSyncResult: OrdersSyncResult | null;
  isSyncingOrders: boolean;
  onSyncOrders: () => void;
  onOpenSuppliers: () => void;
  onOpenQueue: () => void;
  firstReorderRec: Recommendation | null;
  quickStartResult: QuickStartResult | null;
  onQuickStartComplete: (result: QuickStartResult) => Promise<void>;
}) {
  const [selectedSupplierId, setSelectedSupplierId] = useState("");
  const [supplierName, setSupplierName] = useState("");
  // Never pre-fill a fabricated factory lead time.
  const [leadTimeDays, setLeadTimeDays] = useState("");
  const [bufferDays, setBufferDays] = useState("0");
  // Never auto-assign the first vendor or pre-select the entire store.
  const [selectedVariantIds, setSelectedVariantIds] = useState<string[]>([]);
  const [confirmOverwrite, setConfirmOverwrite] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const physicalSnapshots = useMemo(
    () =>
      snapshots.filter((variant) => {
        const label = `${variant.productTitle} ${variant.title} ${variant.sku || ""}`.toLowerCase();
        return !label.includes("gift card");
      }),
    [snapshots],
  );
  const mappingByVariantId = useMemo(
    () => new Map(mappings.map((mapping) => [mapping.variantSnapshotId, mapping])),
    [mappings],
  );
  const velocityByVariantId = useMemo(
    () => new Map(salesVelocity.map((velocity) => [velocity.variantSnapshotId, velocity])),
    [salesVelocity],
  );
  const selectedContainsMapped = selectedVariantIds.some((id) => mappingByVariantId.has(id));
  const parsedLeadTime = Number(leadTimeDays);
  const parsedBuffer = bufferDays.trim() === "" ? 0 : Number(bufferDays);
  const hasSupplierInput = Boolean(selectedSupplierId) || supplierName.trim().length > 0;
  const hasValidLeadTime = Number.isInteger(parsedLeadTime) && parsedLeadTime >= 1 && parsedLeadTime <= 365;
  const hasValidBuffer = Number.isInteger(parsedBuffer) && parsedBuffer >= 0 && parsedBuffer <= 180;
  const canSubmit =
    Boolean(shop) &&
    hasSupplierInput &&
    hasValidLeadTime &&
    hasValidBuffer &&
    selectedVariantIds.length > 0 &&
    (!selectedContainsMapped || confirmOverwrite) &&
    !isSubmitting;

  const toggleVariant = (variantId: string) => {
    setSelectedVariantIds((current) =>
      current.includes(variantId) ? current.filter((id) => id !== variantId) : [...current, variantId],
    );
  };

  const submitQuickStart = async () => {
    if (!shop || !canSubmit) return;
    setIsSubmitting(true);
    setFormError(null);
    try {
      const payload = await fetchJson<QuickStartResult>(
        `/api/quick-start/lead-time?shop=${encodeURIComponent(shop)}`,
        {
          method: "POST",
          body: JSON.stringify({
            supplierId: selectedSupplierId || undefined,
            supplierName: selectedSupplierId ? undefined : supplierName.trim(),
            factoryLeadTimeDays: parsedLeadTime,
            reorderBufferDays: parsedBuffer,
            variantSnapshotIds: selectedVariantIds,
            overwriteExisting: confirmOverwrite,
          }),
        },
      );
      await onQuickStartComplete(payload);
    } catch (error) {
      setFormError(error instanceof Error ? error.message : "Unable to save factory lead time");
    } finally {
      setIsSubmitting(false);
    }
  };

  const firstProduct = firstReorderRec
    ? snapshots.find((variant) => (variant.id || variant.shopifyVariantId) === firstReorderRec.variantSnapshotId)
    : undefined;
  const doneCount =
    Number(snapshots.length > 0 && hasSyncedOrders) +
    Number(hasMappedSupplier) +
    Number(Boolean(firstReorderRec));

  return (
    <Card>
      <BlockStack gap="400">
        <InlineStack align="space-between" blockAlign="center" wrap>
          <BlockStack gap="050">
            <Text as="h2" variant="headingMd">Quick Start: Get your first real reorder date</Text>
            <Text as="p" variant="bodySm" tone="subdued">
              Enter your real factory lead time and confirm which products it applies to. No defaults or sales are fabricated.
            </Text>
          </BlockStack>
          <Badge tone={doneCount === 3 ? "success" : "info"}>{`${doneCount} / 3 done`}</Badge>
        </InlineStack>

        <InlineGrid columns={{ xs: 1, md: 3 }} gap="300">
          <Card>
            <BlockStack gap="200">
              <InlineStack align="space-between" blockAlign="center">
                <Text as="h3" variant="headingSm">1. Products &amp; 30d orders</Text>
                <Badge
                  tone={
                    autoOrderSyncState.status === "failed"
                      ? "critical"
                      : snapshots.length > 0 && hasSyncedOrders
                        ? hasPositiveSales
                          ? "success"
                          : "attention"
                        : "info"
                  }
                >
                  {autoOrderSyncState.status === "running"
                    ? "Syncing"
                    : autoOrderSyncState.status === "failed"
                      ? "Action needed"
                      : snapshots.length > 0 && hasSyncedOrders
                        ? hasPositiveSales
                          ? "Synced"
                          : "0 orders"
                        : "Pending"}
                </Badge>
              </InlineStack>
              <Text as="p" variant="bodySm" tone="subdued">
                {autoOrderSyncState.message ||
                  (snapshots.length === 0
                    ? "No products found in this store yet."
                    : !hasSyncedOrders
                      ? "Sync 30 days of order history to calculate real daily sales."
                      : hasPositiveSales
                        ? `Ready (${snapshots.length} variants synced).`
                        : "0 orders found in the last 30 days — no sales velocity is fabricated.")}
              </Text>
              <Button size="slim" onClick={onSyncOrders} loading={isSyncingOrders}>
                {hasSyncedOrders ? "Re-sync Orders" : "Sync Order History"}
              </Button>
            </BlockStack>
          </Card>

          <Card>
            <BlockStack gap="200">
              <InlineStack align="space-between" blockAlign="center">
                <Text as="h3" variant="headingSm">2. Real factory lead time</Text>
                <Badge tone={hasMappedSupplier ? "success" : "attention"}>
                  {hasMappedSupplier ? `${mappings.length} mapped` : "Required"}
                </Badge>
              </InlineStack>
              <Text as="p" variant="bodySm" tone="subdued">
                {hasMappedSupplier
                  ? `${suppliers.length} supplier(s) configured. Manage all mappings below.`
                  : "Enter your actual production/lead time days and select matching products."}
              </Text>
              <Button size="slim" onClick={onOpenSuppliers}>
                Manage all suppliers
              </Button>
            </BlockStack>
          </Card>

          <Card>
            <BlockStack gap="200">
              <InlineStack align="space-between" blockAlign="center">
                <Text as="h3" variant="headingSm">3. First reorder date</Text>
                <Badge tone={firstReorderRec ? "success" : "info"}>
                  {firstReorderRec ? "Ready" : "Waiting"}
                </Badge>
              </InlineStack>
              {firstReorderRec ? (
                <BlockStack gap="050">
                  <Text as="p" variant="bodySm" fontWeight="semibold">
                    {firstProduct ? `${firstProduct.productTitle} — ${firstProduct.title}` : "Configured SKU"}
                  </Text>
                  <Text as="p" variant="bodySm">
                    {`Order by ${formatDate(firstReorderRec.latestReorderDate!)} (${firstReorderRec.inventoryCoverDays ?? "—"}d cover)`}
                  </Text>
                </BlockStack>
              ) : (
                <Text as="p" variant="bodySm" tone="subdued">
                  {quickStartResult && !quickStartResult.hasSalesData
                    ? "Lead time saved — waiting for real order history (no sales fabricated)."
                    : "Save a real lead time and matching products below to calculate your first date."}
                </Text>
              )}
              <Button size="slim" onClick={onOpenQueue}>
                View reorder queue
              </Button>
            </BlockStack>
          </Card>
        </InlineGrid>

        {physicalSnapshots.length > 0 && !firstReorderRec ? (
          <Card>
            <BlockStack gap="300">
              <Text as="h3" variant="headingSm">Configure first supplier lead time</Text>
              {ordersSyncResult && ordersSyncResult.ordersScanned === 0 ? (
                <Banner tone="info">
                  <p>0 orders found in the last 30 days. You can still save your real factory lead time now; reorder dates will appear once real orders exist.</p>
                </Banner>
              ) : null}
              <InlineGrid columns={{ xs: 1, md: 3 }} gap="300">
                <Select
                  label="Supplier"
                  value={selectedSupplierId}
                  options={[
                    { label: "Create new supplier", value: "" },
                    ...suppliers.map((item) => ({ label: item.name, value: item.id })),
                  ]}
                  onChange={setSelectedSupplierId}
                />
                {!selectedSupplierId ? (
                  <TextField
                    label="New supplier name"
                    value={supplierName}
                    onChange={setSupplierName}
                    placeholder="e.g. Shenzhen Factory A"
                    autoComplete="off"
                  />
                ) : null}
                <TextField
                  label="Factory lead time (days)"
                  type="number"
                  min={1}
                  max={365}
                  value={leadTimeDays}
                  onChange={setLeadTimeDays}
                  placeholder="Enter real days"
                  helpText="Required. Enter your real factory lead time (no default assumed)."
                  autoComplete="off"
                />
                <TextField
                  label="Safety buffer (days)"
                  type="number"
                  min={0}
                  max={180}
                  value={bufferDays}
                  onChange={setBufferDays}
                  helpText="Optional extra buffer days."
                  autoComplete="off"
                />
              </InlineGrid>

              <BlockStack gap="200">
                <Text as="p" variant="bodySm" fontWeight="semibold">
                  Confirm products supplied by this factory ({selectedVariantIds.length} selected)
                </Text>
                <div style={{ maxHeight: "220px", overflowY: "auto", border: "1px solid #e1e3e5", borderRadius: "8px", padding: "8px 12px" }}>
                  <BlockStack gap="150">
                    {physicalSnapshots.map((variant) => {
                      const variantId = variant.id || variant.shopifyVariantId;
                      const checked = selectedVariantIds.includes(variantId);
                      const existingMapping = mappingByVariantId.get(variantId);
                      const velocity = velocityByVariantId.get(variantId);
                      return (
                        <label
                          key={variantId}
                          style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "12px", cursor: "pointer" }}
                        >
                          <span style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => toggleVariant(variantId)}
                            />
                            <span>
                              {variant.title && variant.title !== "Default Title"
                                ? `${variant.productTitle} — ${variant.title}`
                                : variant.productTitle}
                              {variant.sku ? ` (${variant.sku})` : ""}
                            </span>
                          </span>
                          <span style={{ fontSize: "12px", color: "#6d7175" }}>
                            {`Stock: ${variant.inventoryQuantity} · Sales: ${velocity ? `${velocity.estimatedDailySales.toFixed(2)}/d` : "Pending"}`}
                            {existingMapping ? " · Already mapped" : ""}
                          </span>
                        </label>
                      );
                    })}
                  </BlockStack>
                </div>
                {selectedContainsMapped ? (
                  <label style={{ display: "flex", alignItems: "center", gap: "8px", fontSize: "13px" }}>
                    <input
                      type="checkbox"
                      checked={confirmOverwrite}
                      onChange={(event) => setConfirmOverwrite(event.target.checked)}
                    />
                    <span>Confirm overwriting existing supplier mapping(s) for the selected product(s).</span>
                  </label>
                ) : null}
              </BlockStack>

              {formError ? <Banner tone="critical"><p>{formError}</p></Banner> : null}
              <InlineStack gap="300">
                <Button
                  variant="primary"
                  onClick={() => void submitQuickStart()}
                  loading={isSubmitting}
                  disabled={!canSubmit}
                >
                  Save &amp; Calculate First Reorder Date
                </Button>
                <Button onClick={onOpenSuppliers}>Open full supplier management</Button>
              </InlineStack>
            </BlockStack>
          </Card>
        ) : null}
      </BlockStack>
    </Card>
  );
}

function BillingButton({
  billingState,
  loading,
  onStartBilling,
}: {
  billingState: BillingState;
  loading: boolean;
  onStartBilling: (plan?: "AI_PRO" | "AI_BUSINESS") => void;
}) {
  if (billingState.status === "ready" && billingState.billing.subscribed) {
    const activeLabel = billingState.billing.planName || billingState.billing.plan;
    return (
      <InlineStack gap="200">
        <Button disabled>{`${activeLabel} active`}</Button>
        {billingState.billing.plan === "AI_PRO" ? (
          <Button onClick={() => onStartBilling("AI_BUSINESS")} loading={loading}>
            Upgrade to AI Business ($29.99/mo)
          </Button>
        ) : null}
      </InlineStack>
    );
  }

  return (
    <InlineStack gap="200">
      <Button
        variant="primary"
        onClick={() => onStartBilling("AI_PRO")}
        loading={loading || billingState.status === "loading"}
      >
        Start AI Pro ($9.99/mo)
      </Button>
      <Button
        onClick={() => onStartBilling("AI_BUSINESS")}
        loading={loading || billingState.status === "loading"}
      >
        AI Business ($29.99/mo)
      </Button>
    </InlineStack>
  );
}

function BillingSummary({ billingState, onCancel, cancelling }: { billingState: BillingState; onCancel: () => void; cancelling: boolean }) {
  if (billingState.status === "loading") {
    return <Text as="p" tone="subdued">Checking Shopify subscription status...</Text>;
  }

  if (billingState.status === "error") {
    return <Text as="p" tone="critical">Billing status unavailable: {billingState.error}</Text>;
  }

  if (billingState.status === "ready" && billingState.billing.subscribed) {
    return (
      <BlockStack gap="200">
        <Text as="p" tone="success">
          {`Shopify subscription active (${billingState.billing.planName || billingState.billing.plan}).`}
        </Text>
        <Button tone="critical" onClick={onCancel} loading={cancelling}>Cancel subscription</Button>
      </BlockStack>
    );
  }

  if (billingState.status === "ready" && billingState.billing.status) {
    return (
      <Text as="p" tone="critical">
        Shopify subscription status is {billingState.billing.status}. Start billing again to restore paid AI access.
      </Text>
    );
  }

  return <Text as="p" tone="subdued">Free includes 50 SKUs &amp; 2 AI checks/month. Upgrade via Shopify Billing for AI Pro ($9.99/mo) or AI Business ($29.99/mo) with no GMV tax.</Text>;
}

function Orders({
  products,
  ordersSyncResult,
  autoOrderSyncState,
  salesVelocity,
  isSyncingOrders,
  onSyncOrders,
}: {
  products: VariantSnapshot[];
  ordersSyncResult: OrdersSyncResult | null;
  autoOrderSyncState: AutoOrderSyncState;
  salesVelocity: SalesVelocity[];
  isSyncingOrders: boolean;
  onSyncOrders: () => void;
}) {
  const productByVariantId = new Map(products.map((product) => [product.shopifyVariantId, product]));
  const hasAnySales = salesVelocity.some((item) => item.unitsSold > 0);

  if (!ordersSyncResult && salesVelocity.length === 0) {
    return (
      <Card>
        <EmptyState
          heading={autoOrderSyncState.status === "failed" ? "Order sync failed" : "No order history synced yet"}
          action={{
            content: "Sync Order History",
            onAction: onSyncOrders,
            loading: isSyncingOrders,
          }}
          image={emptyStateImage}
        >
          <p>
            {autoOrderSyncState.message ||
              "Sync your Shopify order history to calculate sales velocity and accurate reorder timing recommendations for Chinese holidays."}
          </p>
        </EmptyState>
      </Card>
    );
  }

  return (
    <BlockStack gap="400">
      {!hasAnySales ? (
        <Banner tone="info" title="No orders with sales in the last 30 days">
          <p>0 orders found in the last 30 days — no sales velocity is fabricated. Reorder dates will be calculated once real order history exists.</p>
        </Banner>
      ) : null}
      <Card>
        <BlockStack gap="300">
          <InlineStack align="space-between" blockAlign="center">
            <Text as="h2" variant="headingMd">Order Sync Status</Text>
            <Button onClick={onSyncOrders} loading={isSyncingOrders}>Sync Order History</Button>
          </InlineStack>
          <InlineGrid columns={{ xs: 1, md: 4 }} gap="300">
            <SyncResultMetric label="Orders scanned" value={ordersSyncResult ? ordersSyncResult.ordersScanned.toString() : "Saved snapshot"} />
            <SyncResultMetric label="Variants with sales" value={salesVelocity.filter(item => item.unitsSold > 0).length.toString()} />
            <SyncResultMetric label="Daily sales ready" value={hasAnySales ? "Yes" : "No orders"} />
            <SyncResultMetric label="Analysis window" value={`${ordersSyncResult?.windowDays??salesVelocity[0]?.windowDays??30} days`} />
          </InlineGrid>
          {ordersSyncResult?.lastOrderCreatedAt && (
            <Text as="p" tone="subdued">
              Last order seen: {formatDateTime(ordersSyncResult.lastOrderCreatedAt)}.
            </Text>
          )}
        </BlockStack>
      </Card>
      <Card>
        <BlockStack gap="300">
          <Text as="h2" variant="headingMd">Sales Velocity by Product</Text>
          <DataTable
            columnContentTypes={["text", "numeric", "numeric"]}
            headings={["Product", "Units sold (30 days)", "Estimated daily sales"]}
            rows={salesVelocity.map((velocity) => {
              const product = productByVariantId.get(velocity.shopifyVariantId);
              return [
                product ? `${product.productTitle} / ${product.title}` : velocity.shopifyVariantId,
                velocity.unitsSold,
                velocity.estimatedDailySales.toFixed(2),
              ];
            })}
          />
        </BlockStack>
      </Card>
    </BlockStack>
  );
}

function Recommendations({
  shop,
  isPaid,
  recommendations,
  reorderQueue,
  products,
  suppliers,
  productInsights,
  isSyncingOrders,
  onSyncOrders,
  onStartBilling,
  aiResult,
  onAiResult,
}: {
  shop: string | null;
  isPaid: boolean;
  recommendations: Recommendation[];
  reorderQueue: ReorderQueueItem[];
  products: VariantSnapshot[];
  suppliers: Supplier[];
  productInsights: ProductInsight[];
  isSyncingOrders: boolean;
  onSyncOrders: () => void;
  onStartBilling: (plan?: "AI_PRO" | "AI_BUSINESS") => void;
  aiResult: AiCopilotApiResponse | null;
  onAiResult: (next: AiCopilotApiResponse) => void;
}) {
  if (recommendations.length === 0) {
    return (
      <Card>
        <EmptyState
          heading="No reorder recommendations yet"
          action={{
            content: "Sync Orders & Map Suppliers",
            onAction: onSyncOrders,
            loading: isSyncingOrders,
          }}
          image={emptyStateImage}
        >
          <p>Sync your order history and map products to Chinese suppliers to get personalized reorder timing recommendations based on upcoming factory holidays.</p>
        </EmptyState>
      </Card>
    );
  }

  return (
    <BlockStack gap="400">
      <AiCopilotCard
        shop={shop}
        isPaid={isPaid}
        hasRecommendations={recommendations.length > 0}
        fetchJson={fetchJson}
        onStartBilling={onStartBilling}
        externalResult={aiResult}
        onResultChange={onAiResult}
      />
      <Card>
        <BlockStack gap="400">
          <InlineStack align="space-between" blockAlign="center" wrap>
            <Text as="h2" variant="headingMd">Recommended Reorder Timing</Text>
            <Text as="p" variant="bodySm" tone="subdued">Sorted by highest stockout risk first</Text>
          </InlineStack>
          <RecommendationTable
            productInsights={productInsights}
            recommendations={recommendations}
            products={products}
            suppliers={suppliers}
          />
        </BlockStack>
      </Card>
      {reorderQueue.length > 0 ? (
        <Card>
          <BlockStack gap="400">
            <Text as="h2" variant="headingMd">Priority Reorder Queue</Text>
            <ReorderQueueTable items={reorderQueue} hasSalesVelocity={true} />
          </BlockStack>
        </Card>
      ) : null}
    </BlockStack>
  );
}

function Suppliers({
  shop,
  suppliers,
  isPro,
  onChanged,
}: {
  shop: string | null;
  suppliers: Supplier[];
  isPro: boolean;
  onChanged: () => void;
}) {
  const [draft, setDraft] = useState<SupplierDraft>({
    name: "",
    city: "",
    contactEmail: "",
    leadTimeDays: "30",
    notes: "",
    riskLevel: "medium",
  });

  const [createError, setCreateError] = useState<string | null>(null);
  const [isCreating, setIsCreating] = useState(false);
  const freeLimitReached = !isPro && suppliers.length >= 5;

  const create = async () => {
    if (!shop || !draft.name.trim()) {
      return;
    }

    setIsCreating(true);
    setCreateError(null);
    try {
      await fetchJson(`/api/suppliers?shop=${encodeURIComponent(shop)}`, {
        method: "POST",
        body: JSON.stringify({
          ...draft,
          leadTimeDays: Number.parseInt(draft.leadTimeDays, 10) || 30,
        }),
      });

      setDraft({
        name: "",
        city: "",
        contactEmail: "",
        leadTimeDays: "30",
        notes: "",
        riskLevel: "medium",
      });

      onChanged();
    } catch (error) {
      setCreateError(error instanceof Error ? error.message : "Unable to add supplier");
    } finally {
      setIsCreating(false);
    }
  };

  return (
    <BlockStack gap="400">
      <Card>
        <BlockStack gap="300">
          <Text as="h2" variant="headingMd">Add China Supplier</Text>
          {suppliers.length === 0 ? (
            <Text as="p" tone="subdued">
              Add supplier lead times to detect China holiday delays and reorder risk by SKU.
            </Text>
          ) : null}
          <InlineGrid columns={{ xs: 1, md: 2 }} gap="300">
            <TextField label="Name" value={draft.name} onChange={(value) => setDraft({ ...draft, name: value })} autoComplete="off" />
            <TextField label="City" value={draft.city} onChange={(value) => setDraft({ ...draft, city: value })} autoComplete="off" />
            <TextField label="Contact email" value={draft.contactEmail} onChange={(value) => setDraft({ ...draft, contactEmail: value })} autoComplete="off" />
            <TextField label="Lead time days" type="number" value={draft.leadTimeDays} onChange={(value) => setDraft({ ...draft, leadTimeDays: value })} autoComplete="off" />
          </InlineGrid>
          <TextField label="Notes" value={draft.notes} onChange={(value) => setDraft({ ...draft, notes: value })} autoComplete="off" multiline={3} />
          {createError ? <Banner tone="critical"><p>{createError}</p></Banner> : null}
          {freeLimitReached ? <Text as="p" tone="subdued">Free includes up to 5 suppliers. Upgrade to AI Pro ($9.99/mo) for unlimited suppliers.</Text> : null}
          <Button variant="primary" onClick={create} loading={isCreating} disabled={!shop || !draft.name.trim() || freeLimitReached || isCreating}>Add supplier</Button>
        </BlockStack>
      </Card>
      {suppliers.length === 0 ? (
        <Card>
          <Text as="p" tone="subdued">
            No suppliers configured yet. Add a supplier above, then map Shopify products to supplier lead times.
          </Text>
        </Card>
      ) : null}
      <InlineGrid columns={{ xs: 1, md: 2 }} gap="400">
      {suppliers.map((supplier) => (
        <SupplierCard
          key={supplier.id}
          shop={shop}
          supplier={supplier}
          onChanged={onChanged}
        />
      ))}
      </InlineGrid>
    </BlockStack>
  );
}

function SupplierCard({
  shop,
  supplier,
  onChanged,
}: {
  shop: string | null;
  supplier: Supplier;
  onChanged: () => void;
}) {
  const [leadTimeInput, setLeadTimeInput] = useState(String(supplier.leadTimeDays));
  const [isSaving, setIsSaving] = useState(false);

  useEffect(() => {
    setLeadTimeInput(String(supplier.leadTimeDays));
  }, [supplier.leadTimeDays]);

  const parsedDays = Number.parseInt(leadTimeInput, 10);
  const canSave = Number.isFinite(parsedDays) && parsedDays > 0 && parsedDays !== supplier.leadTimeDays;

  const saveLeadTime = async () => {
    if (!canSave) return;
    setIsSaving(true);
    try {
      await updateSupplier(shop, supplier, { leadTimeDays: parsedDays }, onChanged);
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <Card>
      <BlockStack gap="300">
        <InlineStack align="space-between" blockAlign="center">
          <Text as="h2" variant="headingMd">
            {supplier.name}
          </Text>
          <Badge tone={supplier.riskLevel === "unknown" ? "info" : "warning"}>
            {`${formatRiskLevel(supplier.riskLevel)} risk`}
          </Badge>
        </InlineStack>
        <List>
          <List.Item>Lead time: {supplier.leadTimeDays} days</List.Item>
          <List.Item>City: {supplier.city || "Unknown"}</List.Item>
          <List.Item>Contact: {supplier.contactEmail || supplier.contactName || "Not set"}</List.Item>
          <List.Item>Notes: {supplier.notes || "None"}</List.Item>
        </List>
        <InlineStack gap="200" blockAlign="end" wrap>
          <div style={{ width: "120px" }}>
            <TextField
              label="Lead time (days)"
              type="number"
              min={1}
              value={leadTimeInput}
              onChange={setLeadTimeInput}
              autoComplete="off"
            />
          </div>
          <Button onClick={() => void saveLeadTime()} loading={isSaving} disabled={!canSave || isSaving}>
            Save lead time
          </Button>
          <Button tone="critical" onClick={() => void deleteSupplier(shop, supplier.id, onChanged)}>
            Delete
          </Button>
        </InlineStack>
      </BlockStack>
    </Card>
  );
}

function HolidayCalendar() {
  const now = new Date();
  const upcomingHolidays = chinaHolidays
    .filter((holiday) => new Date(holiday.endsOn) >= now)
    .sort((left, right) => new Date(left.startsOn).getTime() - new Date(right.startsOn).getTime());
  const rowsToShow = upcomingHolidays.length > 0 ? upcomingHolidays : chinaHolidays;

  return (
    <Card>
      <BlockStack gap="400">
        <InlineStack align="space-between" blockAlign="center" wrap>
          <Text as="h2" variant="headingMd">
            Upcoming China Factory Holiday Risk Windows
          </Text>
          <Text as="p" variant="bodySm" tone="subdued">
            Plan purchase orders ahead of factory closures and port congestion
          </Text>
        </InlineStack>
        <DataTable
          columnContentTypes={["text", "text", "text", "text", "text"]}
          headings={["Holiday", "Factory Window", "Countdown", "Order Before", "Recommended Buffer"]}
          rows={rowsToShow.map((holiday) => {
            const startsOn = new Date(holiday.startsOn);
            const daysAway = Math.max(0, Math.ceil((startsOn.getTime() - now.getTime()) / dayMs));
            const orderBefore = addDays(startsOn, -holiday.riskLeadTimeDays);
            return [
              holiday.name,
              `${formatDate(holiday.startsOn)} – ${formatDate(holiday.endsOn)}`,
              <Badge key={`${holiday.name}-countdown`} tone={daysAway <= 60 ? "critical" : daysAway <= 120 ? "warning" : "info"}>
                {daysAway === 0 ? "In progress" : `${daysAway} days away`}
              </Badge>,
              formatDate(orderBefore.toISOString()),
              `${holiday.riskLeadTimeDays} days before`,
            ];
          })}
        />
      </BlockStack>
    </Card>
  );
}

function Settings({
  shop,
  billingState,
  isStartingBilling,
  onStartBilling,
  onCancelBilling,
  isCancellingBilling,
}: {
  shop: string | null;
  billingState: BillingState;
  isStartingBilling: boolean;
  onStartBilling: (plan?: "AI_PRO" | "AI_BUSINESS") => void;
  onCancelBilling: () => void;
  isCancellingBilling: boolean;
}) {
  const [extensionCode, setExtensionCode] = useState("");
  const [isGeneratingCode, setIsGeneratingCode] = useState(false);
  const [extensionCodeError, setExtensionCodeError] = useState("");

  const generateExtensionCode = async () => {
    if (!shop) {
      return;
    }

    setIsGeneratingCode(true);
    setExtensionCodeError("");
    try {
      const payload = await fetchJson<{ code: string }>(
        `/api/extension/link-code?shop=${encodeURIComponent(shop)}`,
        { method: "POST" },
      );
      setExtensionCode(payload.code);
      await navigator.clipboard?.writeText(payload.code);
    } catch (error) {
      setExtensionCodeError(error instanceof Error ? error.message : "Unable to generate connection code");
    } finally {
      setIsGeneratingCode(false);
    }
  };

  return (
    <Layout>
      <Layout.Section>
        <Card>
          <BlockStack gap="400">
            <Text as="h2" variant="headingMd">
              Shopify App Store Readiness
            </Text>
            <List>
              <List.Item>Reads Shopify product, inventory, and order data for forecasting only.</List.Item>
              <List.Item>Does not modify store data, write orders, or affect checkout.</List.Item>
              <List.Item>Uses Shopify API data to generate reorder and holiday delay recommendations.</List.Item>
              <List.Item>Does not export customer PII or supplier data to third-party dashboards.</List.Item>
            </List>
          </BlockStack>
        </Card>
      </Layout.Section>
      <Layout.Section variant="oneThird">
        <Card>
          <BlockStack gap="300">
            <Text as="h2" variant="headingMd">
              Subscription
            </Text>
            <Divider />
            <Text as="p" variant="headingLg">AI Pro: $9.99/mo · AI Business: $29.99/mo</Text>
            <Text as="p" tone="subdued">
              Free covers up to 50 SKUs &amp; 2 AI checks/month. Upgrade with flat monthly pricing (no GMV tax) for 300+ SKUs, Weekly AI Reorder Briefs, and batch purchase plans.
            </Text>
            <BillingSummary billingState={billingState} onCancel={onCancelBilling} cancelling={isCancellingBilling} />
            <BillingButton
              billingState={billingState}
              loading={isStartingBilling}
              onStartBilling={onStartBilling}
            />
          </BlockStack>
        </Card>
      </Layout.Section>
      <Layout.Section>
        <Card>
          <BlockStack gap="300">
            <Text as="h2" variant="headingMd">Connect Chrome Extension</Text>
            <Text as="p" tone="subdued">
              Generate a signed connection code, then paste it into the Chrome Extension settings. The code exposes subscription status only and expires after 30 days.
            </Text>
            {extensionCode ? (
              <TextField
                label="Connection code"
                value={extensionCode}
                autoComplete="off"
                readOnly
                multiline={3}
              />
            ) : null}
            {extensionCodeError ? <Banner tone="critical">{extensionCodeError}</Banner> : null}
            <InlineStack gap="200">
              <Button onClick={generateExtensionCode} loading={isGeneratingCode}>
                Generate and copy code
              </Button>
              {extensionCode ? (
                <Button onClick={() => void navigator.clipboard?.writeText(extensionCode)}>
                  Copy again
                </Button>
              ) : null}
            </InlineStack>
          </BlockStack>
        </Card>
      </Layout.Section>
    </Layout>
  );
}

function ProductsEmptyState({
  loading,
  onSyncProducts,
}: {
  loading: boolean;
  onSyncProducts: () => void;
}) {
  return (
    <Card>
      <EmptyState
        heading="No products synced yet"
        action={{
          content: "Sync Products & Inventory",
          onAction: onSyncProducts,
          loading,
        }}
        image={emptyStateImage}
      >
        <p>Sync your Shopify products and inventory to start mapping them to Chinese suppliers and calculating holiday stockout risk.</p>
      </EmptyState>
    </Card>
  );
}

function ProductsStateBanner({
  productsState,
  loading,
  onSyncProducts,
}: {
  productsState: ProductsState;
  loading: boolean;
  onSyncProducts: () => void;
}) {
  if (productsState.status === "error") {
    const reconnectRequired = isShopifyReconnectError(productsState.error);
    return (
      <Banner tone={reconnectRequired ? "warning" : "critical"}>
        <p>{reconnectRequired ? productsState.error : `Failed to load Shopify products: ${productsState.error}`}</p>
        <div style={{ marginTop: "0.75rem" }}>
          {reconnectRequired && getShopFromUrl() ? (
            <Button onClick={() => reconnectShopify(getShopFromUrl()!)}>Reconnect Shopify</Button>
          ) : (
            <Button onClick={onSyncProducts} loading={loading}>Retry Shopify product sync</Button>
          )}
        </div>
      </Banner>
    );
  }

  if (productsState.status === "empty") {
    return <ProductsEmptyState loading={loading} onSyncProducts={onSyncProducts} />;
  }

  return null;
}

function RecommendationTable({
  productInsights,
  recommendations,
  products,
  suppliers,
}: {
  productInsights: ProductInsight[];
  recommendations?: Recommendation[];
  products?: VariantSnapshot[];
  suppliers?: Supplier[];
}) {
  if (recommendations?.length && products?.length) {
    const productById = new Map(products.map((product) => [product.id, product]));
    const supplierById = new Map(suppliers?.map((supplier) => [supplier.id, supplier]) || []);
    const sortedRecommendations = [...recommendations].sort((left, right) => {
      const severityDiff = riskSeverityRank(left.riskLevel) - riskSeverityRank(right.riskLevel);
      if (severityDiff !== 0) return severityDiff;
      const leftDays = left.inventoryCoverDays ?? Number.MAX_SAFE_INTEGER;
      const rightDays = right.inventoryCoverDays ?? Number.MAX_SAFE_INTEGER;
      return leftDays - rightDays;
    });

    return (
      <DataTable
        columnContentTypes={["text", "text", "text", "text", "text"]}
        headings={[
          "Product",
          "Velocity & Cover",
          "Latest Reorder",
          "Risk",
          "Next Step",
        ]}
        rows={sortedRecommendations.map((item) => {
          const product = productById.get(item.variantSnapshotId);
          const supplier = item.supplierId ? supplierById.get(item.supplierId) : undefined;
          const productLabel = product
            ? product.title && product.title !== "Default Title"
              ? `${product.productTitle} — ${product.title}`
              : product.productTitle
            : "Product";
          const velocityLabel =
            item.estimatedDailySales === null
              ? "Estimate unavailable"
              : `${item.estimatedDailySales.toFixed(2)}/day`;
          const coverLabel = item.reason==="inventory_unknown"?"Inventory unknown":
            item.inventoryCoverDays === null
              ? `${item.currentInventory} in stock`
              : `${item.inventoryCoverDays}d cover (${item.currentInventory} left)`;

          return [
            <BlockStack key={`${item.id}-prod`} gap="050">
              <Text as="span" fontWeight="semibold">{productLabel}</Text>
              {product?.sku ? (
                <Text as="span" variant="bodySm" tone="subdued">{`SKU: ${product.sku}`}</Text>
              ) : null}
            </BlockStack>,
            <BlockStack key={`${item.id}-vel`} gap="050">
              <Text as="span">{velocityLabel}</Text>
              <Text as="span" variant="bodySm" tone="subdued">{coverLabel}</Text>
            </BlockStack>,
            item.latestReorderDate ? formatDate(item.latestReorderDate) : "—",
            <Badge key={item.id} tone={recommendationTone(item.riskLevel)}>
              {formatRiskLevel(item.riskLevel)}
            </Badge>,
            formatRecommendationReason(item.reason, supplier?.name),
          ];
        })}
      />
    );
  }

  return (
    <DataTable
      columnContentTypes={["text", "text", "numeric", "numeric", "text", "text"]}
      headings={[
        "Product",
        "Supplier",
        "Inventory",
        "Coverage",
        "Latest reorder",
        "Risk",
      ]}
      rows={productInsights.map((item) => [
        `${item.productTitle} / ${item.variantTitle}`,
        item.supplierName || "Needs supplier data",
        item.inventoryKnown===false?"Unknown":item.inventoryQuantity,
        item.inventoryCoverageLabel,
        item.latestReorderLabel,
        <Badge key={item.shopifyVariantId} tone={item.riskTone}>
          {item.riskLabel}
        </Badge>,
      ])}
    />
  );
}

function ProductsMappingTable({
  productInsights,
  snapshots,
  suppliers,
  mappings,
  salesVelocity,
  shop,
  onMapped,
}: {
  productInsights: ProductInsight[];
  snapshots: VariantSnapshot[];
  suppliers: Supplier[];
  mappings: SupplierMapping[];
  salesVelocity: SalesVelocity[];
  shop: string | null;
  onMapped: () => void;
}) {
  const [mappingError, setMappingError] = useState<string | null>(null);
  const [isMapping, setIsMapping] = useState(false);
  const saveMapping = async (snapshot: VariantSnapshot, supplierId: string) => {
    setMappingError(null);
    setIsMapping(true);
    try {
      await mapSupplier(shop, snapshot, supplierId, onMapped);
    } catch (error) {
      setMappingError(error instanceof Error ? error.message : "Unable to map supplier");
    } finally {
      setIsMapping(false);
    }
  };
  const mappingByVariant = new Map(mappings.map((mapping) => [mapping.variantSnapshotId, mapping]));
  const supplierById = new Map(suppliers.map((supplier) => [supplier.id, supplier]));
  const velocityByVariant = new Map(salesVelocity.map((velocity) => [velocity.variantSnapshotId, velocity]));

  if (!snapshots.length) {
    return <RecommendationTable productInsights={productInsights} />;
  }

  return (
    <BlockStack gap="300">
    {mappingError ? <Banner tone="critical"><p>{mappingError}</p></Banner> : null}
    <DataTable
      columnContentTypes={["text", "numeric", "text", "text", "text", "text", "text"]}
      headings={["Product", "Inventory", "Sales velocity", "Supplier", "Lead time", "Buffer", "Status"]}
      rows={snapshots.map((snapshot) => {
        const mapping = snapshot.id ? mappingByVariant.get(snapshot.id) : undefined;
        const supplier = mapping ? supplierById.get(mapping.supplierId) : undefined;
        const velocity = snapshot.id ? velocityByVariant.get(snapshot.id) : undefined;

        return [
          `${snapshot.productTitle} / ${snapshot.title}`,
          snapshot.inventoryKnown===false?"Unknown":snapshot.inventoryQuantity,
          velocity ? `${velocity.estimatedDailySales.toFixed(2)} units/day` : "Needs sales data",
          <Select
            key={snapshot.id || snapshot.shopifyVariantId}
            label="Supplier"
            labelHidden
            value={supplier?.id || ""}
            options={[
              { label: "Needs supplier", value: "" },
              ...suppliers.map((item) => ({ label: item.name, value: item.id })),
            ]}
            disabled={isMapping || !suppliers.length}
            onChange={(supplierId) => void saveMapping(snapshot, supplierId)}
          />,
          supplier?.schedule?`${JSON.parse(supplier.schedule).production} days · schedule`:mapping ? `${mapping.factoryLeadTimeDays} days` : "Not set",
          supplier?.schedule?`${JSON.parse(supplier.schedule).buffer} days · schedule`:mapping ? `${mapping.reorderBufferDays} days` : "7 days",
          supplier ? <Badge tone="success">Mapped</Badge> : <Badge tone="warning">Needs supplier mapping</Badge>,
        ];
      })}
    />
    </BlockStack>
  );
}

function buildProductInsights(productsState: ProductsState, demoMode: boolean): ProductInsight[] {
  if (productsState.snapshots.length) {
    return productsState.snapshots.map((snapshot) => ({
      shopifyVariantId: snapshot.shopifyVariantId,
      productTitle: snapshot.productTitle,
      variantTitle: snapshot.title,
      sku: snapshot.sku || undefined,
      inventoryKnown:snapshot.inventoryKnown,
      inventoryQuantity: snapshot.inventoryQuantity,
      inventoryCoverageLabel: "Unknown velocity",
      latestReorderLabel: "Needs sales data",
      riskLabel: "Reorder risk pending",
      riskTone: "info",
    }));
  }

  if (!demoMode) {
    return [];
  }

  return sampleVariants.map((variant) => {
    const recommendation = calculateReorderRecommendation(
      variant,
      sampleAssumptionsByVariant[variant.shopifyVariantId] || {
        supplierName: "Default supplier assumptions",
        productionLeadTimeDays: 30,
        shippingLeadTimeDays: 18,
        bufferDays: 7,
      },
      sampleHolidays,
      today,
    );

    return {
      shopifyVariantId: recommendation.shopifyVariantId,
      productTitle: recommendation.productTitle,
      variantTitle: recommendation.variantTitle,
      sku: recommendation.sku,
      supplierName: recommendation.supplierName,
      inventoryQuantity: recommendation.inventoryQuantity,
      inventoryCoverageLabel:
        recommendation.inventoryCoverageDays === null
          ? "Missing velocity"
          : `${recommendation.inventoryCoverageDays} days`,
      latestReorderLabel: recommendation.latestReorderDate
        ? formatDate(recommendation.latestReorderDate)
        : "Add supplier data",
      riskLabel: recommendation.riskLevel,
      riskTone: riskTone(recommendation.riskLevel),
    };
  });
}

function getDashboardSummary(
  productsState: ProductsState,
  productInsights: ProductInsight[],
  recommendations: Recommendation[],
  salesVelocity: SalesVelocity[],
  ordersSyncResult: OrdersSyncResult | null,
  demoMode: boolean,
) {
  if (!demoMode && !hasLiveOperationalData(productsState, recommendations, salesVelocity, ordersSyncResult)) {
    return {
      totalProducts: "0",
      lowStockProducts: "0",
      criticalRiskCount: "0",
      highRiskCount: "0",
      mediumRiskCount: "0",
      lowRiskCount: "0",
      productsRequiringReorder: "0",
      earliestStockoutDays: "Pending",
      needsSupplierMapping: "0",
      needsSalesVelocity: "0",
      outOfStockProducts: "0",
      reorderRiskPending: "0",
      latestSyncTime: "No sync yet",
      variantsWithVelocity: "0",
      ordersScanned: "Not synced",
      lastVelocitySyncTime: "No order sync yet",
    };
  }

  const snapshots = productsState.snapshots;
  const latestSync = snapshots
    .map((snapshot) => snapshot.syncedAt || snapshot.updatedAt)
    .filter((value): value is string => Boolean(value))
    .sort((left, right) => new Date(right).getTime() - new Date(left).getTime())[0];

  const calculatedRecommendations = recommendations.filter(
    (item) => item.estimatedDailySales !== null && item.inventoryCoverDays !== null,
  );
  const reorderRequired = calculatedRecommendations.filter((item) => {
    return (
      item.riskLevel === "critical" ||
      item.riskLevel === "high" ||
      (item.latestReorderDate ? new Date(item.latestReorderDate) <= new Date() : false)
    );
  });
  const earliestStockoutDays = calculatedRecommendations
    .map((item) => item.inventoryCoverDays)
    .filter((value): value is number => value !== null)
    .sort((left, right) => left - right)[0];

  const averageCoverDays = calculatedRecommendations.length > 0
    ? Math.round(calculatedRecommendations.reduce((sum, item) => sum + (item.inventoryCoverDays || 0), 0) / calculatedRecommendations.length)
    : 0;

  return {
    totalProducts: snapshots.length
      ? snapshots.length.toString()
      : productInsights.length.toString(),
    lowStockProducts: snapshots.filter((snapshot) => snapshot.inventoryKnown!==false&&snapshot.inventoryQuantity <= 0).length.toString(),
    criticalRiskCount: recommendations.filter((item) => item.riskLevel === "critical" || item.riskLevel === "out_of_stock").length.toString(),
    highRiskCount: recommendations.filter((item) => item.riskLevel === "high").length.toString(),
    mediumRiskCount: recommendations.filter((item) => item.riskLevel === "medium").length.toString(),
    lowRiskCount: recommendations.filter((item) => item.riskLevel === "low").length.toString(),
    productsRequiringReorder: reorderRequired.length.toString(),
    earliestStockoutDays: earliestStockoutDays === undefined ? "Pending" : earliestStockoutDays.toString(),
    needsSupplierMapping: recommendations.filter((item) => item.reason === "needs_supplier_mapping").length.toString(),
    needsSalesVelocity: recommendations.filter((item) => item.reason === "needs_sales_velocity").length.toString(),
    outOfStockProducts: recommendations.filter((item) => item.reason === "out_of_stock").length.toString(),
    reorderRiskPending: recommendations.filter((item) => item.riskLevel.startsWith("pending")).length.toString(),
    latestSyncTime: latestSync ? formatDateTime(latestSync) : "No sync yet",
    variantsWithVelocity: new Set(salesVelocity.map((item) => item.variantSnapshotId)).size.toString(),
    ordersScanned: ordersSyncResult ? ordersSyncResult.ordersScanned.toString() : salesVelocity.length?"Saved snapshot":"Not synced",
    lastVelocitySyncTime: getLastVelocitySyncTime(salesVelocity, ordersSyncResult),
  };
}

function getDemoReadiness({
  productsState,
  ordersSyncResult,
  salesVelocity,
  recommendations,
  reorderQueue,
  holidayImpact,
}: {
  productsState: ProductsState;
  ordersSyncResult: OrdersSyncResult | null;
  salesVelocity: SalesVelocity[];
  recommendations: Recommendation[];
  reorderQueue: ReorderQueueItem[];
  holidayImpact: ReturnType<typeof getNextHolidayImpact>;
}) {
  return [
    { label: "Products synced", ready: productsState.snapshots.length > 0 },
    { label: "Orders synced", ready: Boolean(ordersSyncResult) || salesVelocity.length > 0 },
    { label: "Sales velocity available", ready: salesVelocity.length > 0 },
    { label: "Recommendations generated", ready: recommendations.length > 0 },
    { label: "Reorder queue available", ready: reorderQueue.length > 0 },
    { label: "China holiday impact available", ready: holidayImpact.name !== "No upcoming holiday" },
  ];
}

function MetricCard({
  label,
  value,
  tone,
}: {
  label: string;
  value: string;
  tone: BadgeTone;
}) {
  return (
    <Card>
      <BlockStack gap="200">
        <Badge tone={tone}>{label}</Badge>
        <Text as="p" variant="heading2xl">
          {value}
        </Text>
      </BlockStack>
    </Card>
  );
}

function getInventoryDecision(
  productsState: ProductsState,
  summary: ReturnType<typeof getDashboardSummary>,
  recommendations: Recommendation[],
  salesVelocity: SalesVelocity[],
  reorderQueue: ReorderQueueItem[],
  ordersSyncResult: OrdersSyncResult | null,
  demoMode: boolean,
) {
  if (!demoMode) {
    if (!productsState.snapshots.length) {
      return {
        status: "Setup required",
        tone: "info" as const,
        message: "Sync products and inventory to begin forecasting stock risk",
        action: "Sync products and inventory first",
      };
    }

    if (!ordersSyncResult && salesVelocity.length === 0) {
      return {
        status: "Needs order sync",
        tone: "warning" as const,
        message: "Sync Shopify order history to calculate sales velocity and reorder timing",
        action: "Sync order history to generate recommendations",
      };
    }

    if (recommendations.length === 0) {
      return {
        status: "Pending",
        tone: "info" as const,
        message: "Generate recommendations after syncing products, orders, and supplier lead times",
        action: "Map suppliers and refresh recommendations",
      };
    }
  }

  const urgentRecommendation = recommendations.find((item) =>
    item.riskLevel === "critical" || item.riskLevel === "out_of_stock" || item.riskLevel === "high",
  );
  const mediumRecommendation = recommendations.find((item) => item.riskLevel === "medium");
  const actionItem = reorderQueue[0];
  const coverageDays = summary.earliestStockoutDays === "Pending" ? (demoMode ? "300" : null) : summary.earliestStockoutDays;

  if (urgentRecommendation || actionItem) {
    const sku = actionItem?.sku || "your highest-risk SKU";
    const days = actionItem?.inventoryCoverDays ?? urgentRecommendation?.inventoryCoverDays ?? coverageDays;

    return {
      status: "Critical",
      tone: "critical" as const,
      message: days === null ? "Inventory risk detected; reorder timing needs more data" : Number(days) <= 0 ? "A product is out of stock or needs immediate review" : `You have reorder risk within the next ${days} days`,
      action: days === null ? "Review stock, sales history and supplier lead times" : Number(days) <= 0 ? `Review replenishment for ${sku} now` : `Review replenishment for ${sku} before stock runs out in ${days} days`,
    };
  }

  if (mediumRecommendation) {
    const days = mediumRecommendation.inventoryCoverDays ?? coverageDays;

    return {
      status: "Warning",
      tone: "warning" as const,
      message: days === null ? "Reorder timing needs more sales and supplier data" : `You should review reorder timing within the next ${days} days`,
      action: "Review supplier lead times and the reorder queue",
    };
  }

  return {
    status: "Healthy",
    tone: "success" as const,
    message: demoMode
      ? `You are safe for the next ${coverageDays} days`
      : "No high-risk reorder action is currently calculated",
    action: "No action needed now",
  };
}

function getDecisionKpis(
  productsState: ProductsState,
  summary: ReturnType<typeof getDashboardSummary>,
  recommendations: Recommendation[],
  salesVelocity: SalesVelocity[],
  reorderQueue: ReorderQueueItem[],
  ordersSyncResult: OrdersSyncResult | null,
  demoMode: boolean,
) {
  if (!demoMode) {
    if (!productsState.snapshots.length) {
      return [
        { label: "Daily Sales", value: "Pending", tone: "info" as const },
        { label: "Stock Coverage (days)", value: "Pending", tone: "info" as const },
        { label: "Next Reorder Date", value: "Sync products first", tone: "info" as const },
      ];
    }

    if (!ordersSyncResult && salesVelocity.length === 0) {
      return [
        { label: "Daily Sales", value: "Pending", tone: "info" as const },
        { label: "Stock Coverage (days)", value: "Pending", tone: "info" as const },
        { label: "Next Reorder Date", value: "Sync order history", tone: "warning" as const },
      ];
    }

    if (recommendations.length === 0) {
      return [
        {
          label: "Daily Sales",
          value: salesVelocity.length
            ? `${(salesVelocity.reduce((sum, item) => sum + item.estimatedDailySales, 0) / salesVelocity.length).toFixed(1)} units/day`
            : "Pending",
          tone: "info" as const,
        },
        { label: "Stock Coverage (days)", value: "Pending", tone: "info" as const },
        { label: "Next Reorder Date", value: "Generate recommendations", tone: "info" as const },
      ];
    }
  }

  const averageDailySales = salesVelocity.length
    ? salesVelocity.reduce((sum, item) => sum + item.estimatedDailySales, 0) / salesVelocity.length
    : recommendations.reduce((sum, item) => sum + (item.estimatedDailySales || 0), 0) / Math.max(recommendations.length, 1);
  const nextReorderDate = reorderQueue[0]?.recommendedReorderDate
    ? formatDate(reorderQueue[0].recommendedReorderDate)
    : recommendations.some(item => item.riskLevel !== "low") ? "Review stock and supplier data" : "No reorder date calculated";

  return [
    {
      label: "Daily Sales",
      value: salesVelocity.length || demoMode || averageDailySales > 0 ? `${averageDailySales.toFixed(1)} units/day` : "Pending",
      tone: "info" as const,
    },
    {
      label: "Stock Coverage (days)",
      value: summary.earliestStockoutDays === "Pending"
        ? demoMode ? "300" : "Pending"
        : summary.earliestStockoutDays,
      tone: summary.earliestStockoutDays === "Pending"
        ? demoMode ? "success" as const : "info" as const
        : "attention" as const,
    },
    {
      label: "Next Reorder Date",
      value: nextReorderDate,
      tone: reorderQueue.length ? "warning" as const : "success" as const,
    },
  ];
}

function getSkuCards(
  productInsights: ProductInsight[],
  recommendations: Recommendation[],
  products: VariantSnapshot[],
): SkuRiskCard[] {
  const recommendationByVariant = new Map(recommendations.map((item) => [item.variantSnapshotId, item]));
  const productsById = new Map(products.map((product) => [product.id, product]));

  if (recommendations.length) {
    return [...recommendations]
      .sort((left, right) => {
        const severityDiff = riskSeverityRank(left.riskLevel) - riskSeverityRank(right.riskLevel);
        if (severityDiff !== 0) return severityDiff;
        const leftDays = left.inventoryCoverDays ?? Number.MAX_SAFE_INTEGER;
        const rightDays = right.inventoryCoverDays ?? Number.MAX_SAFE_INTEGER;
        return leftDays - rightDays;
      })
      .slice(0, 8)
      .map((item) => {
        const product = productsById.get(item.variantSnapshotId);
        const name = product
          ? product.title && product.title !== "Default Title"
            ? `${product.productTitle} — ${product.title}`
            : product.productTitle
          : "Product";

        return {
          id: item.id,
          productName: name,
          stock: item.reason==="inventory_unknown"?"Unknown":item.currentInventory,
          coverageDays: item.inventoryCoverDays === null ? "—" : `${item.inventoryCoverDays}d`,
          riskLevel: formatRiskLevel(item.riskLevel),
          tone: recommendationTone(item.riskLevel),
        };
      });
  }

  return productInsights.slice(0, 8).map((item) => {
    const recommendation = recommendationByVariant.get(item.shopifyVariantId);
    const name =
      item.variantTitle && item.variantTitle !== "Default Title"
        ? `${item.productTitle} — ${item.variantTitle}`
        : item.productTitle;

    return {
      id: item.shopifyVariantId,
      productName: name,
      stock: item.inventoryKnown===false?"Unknown":item.inventoryQuantity,
      coverageDays: recommendation?.inventoryCoverDays ? `${recommendation.inventoryCoverDays}d` : "—",
      riskLevel: recommendation ? formatRiskLevel(recommendation.riskLevel) : formatRiskLevel(item.riskLabel),
      tone: recommendation ? recommendationTone(recommendation.riskLevel) : item.riskTone,
    };
  });
}

function SkuRiskCards({ items }: { items: SkuRiskCard[] }) {
  if (items.length === 0) {
    return (
      <Text as="p" tone="subdued">
        Sync products to start monitoring SKU coverage and reorder risk.
      </Text>
    );
  }

  return (
    <InlineGrid columns={{ xs: 1, md: 2 }} gap="300">
      {items.map((item) => (
        <div className="skuRiskCard" key={item.id}>
          <InlineStack align="space-between" blockAlign="start" gap="300">
            <BlockStack gap="100">
              <Text as="h3" variant="headingSm">{item.productName}</Text>
              <Text as="p" tone="subdued">{`Stock: ${item.stock}`}</Text>
            </BlockStack>
            <Badge tone={item.tone}>{item.riskLevel}</Badge>
          </InlineStack>
          <Divider />
          <InlineGrid columns={2} gap="300">
            <SyncResultMetric label="Coverage days" value={item.coverageDays} />
            <SyncResultMetric label="Risk level" value={item.riskLevel} />
          </InlineGrid>
        </div>
      ))}
    </InlineGrid>
  );
}

function normalizeRiskLabel(riskLevel: string) {
  if (riskLevel === "critical" || riskLevel === "out_of_stock" || riskLevel === "high") {
    return "High";
  }

  if (riskLevel === "medium" || riskLevel === "attention") {
    return "Medium";
  }

  return "Low";
}

function getUpcomingStockouts(
  recommendations: Recommendation[],
  products: VariantSnapshot[],
) {
  const productsById = new Map(products.map((product) => [product.id, product]));

  return recommendations
    .filter((item) => item.inventoryCoverDays !== null && item.estimatedDailySales !== null)
    .sort((left, right) => {
      return (left.inventoryCoverDays || Infinity) - (right.inventoryCoverDays || Infinity);
    })
    .slice(0, 10)
    .map((item) => {
      const product = productsById.get(item.variantSnapshotId);

      return {
        sku: product?.sku || "No SKU",
        product: product ? `${product.productTitle} / ${product.title}` : "Product",
        inventory: item.currentInventory,
        estimatedDailySales: item.estimatedDailySales || 0,
        inventoryCoverDays: item.inventoryCoverDays || 0,
        riskLevel: item.riskLevel,
      };
    });
}

function getNextHolidayImpact(todayDate: Date) {
  const nextHoliday = chinaHolidays
    .filter((holiday) => new Date(holiday.endsOn) >= todayDate)
    .sort((left, right) => {
      return new Date(left.startsOn).getTime() - new Date(right.startsOn).getTime();
    })[0];

  if (!nextHoliday) {
    return {
      name: "No upcoming holiday",
      daysRemaining: "N/A",
      orderBeforeDate: "N/A",
    };
  }

  const startsOn = new Date(nextHoliday.startsOn);
  const orderBeforeDate = addDays(startsOn, -nextHoliday.riskLeadTimeDays);
  const daysRemaining = Math.max(0, Math.ceil((startsOn.getTime() - todayDate.getTime()) / dayMs));

  return {
    name: nextHoliday.name,
    daysRemaining: daysRemaining.toString(),
    orderBeforeDate: formatDate(orderBeforeDate.toISOString()),
  };
}

function SyncResultMetric({
  label,
  value,
}: {
  label: string;
  value: string;
}) {
  return (
    <BlockStack gap="100">
      <Text as="p" tone="subdued">
        {label}
      </Text>
      <Text as="p" variant="headingLg">
        {value}
      </Text>
    </BlockStack>
  );
}

function UpcomingStockoutTable({ items }: { items: UpcomingStockoutItem[] }) {
  if (items.length === 0) {
    return (
      <Text as="p" tone="subdued">
        No calculated stockout risks yet. Sync orders and generate recommendations to populate this table.
      </Text>
    );
  }

  return (
    <DataTable
      columnContentTypes={["text", "text", "numeric", "numeric", "numeric", "text"]}
      headings={["SKU", "Product", "Inventory", "Daily sales", "Cover days", "Risk"]}
      rows={items.map((item) => [
        item.sku,
        item.product,
        item.inventory,
        item.estimatedDailySales.toFixed(2),
        item.inventoryCoverDays,
        <Badge key={item.sku} tone={recommendationTone(item.riskLevel)}>
          {formatRiskLevel(item.riskLevel)}
        </Badge>,
      ])}
    />
  );
}

function ReorderQueueTable({
  items,
  hasSalesVelocity,
}: {
  items: ReorderQueueItem[];
  hasSalesVelocity: boolean;
}) {
  if (items.length === 0) {
    return (
      <Text as="p" tone="subdued">
        {hasSalesVelocity
          ? "No reorder queue items currently require action."
          : "No reorder queue yet. Sync order history to calculate sales velocity first."}
      </Text>
    );
  }

  return (
    <DataTable
      columnContentTypes={["text", "text", "numeric", "numeric", "numeric", "text", "text"]}
      headings={["SKU", "Product", "Inventory", "Daily sales", "Cover days", "Reorder by", "Risk"]}
      rows={items.map((item) => [
        item.sku || "No SKU",
        `${item.productTitle} / ${item.variantTitle}`,
        item.inventory,
        item.estimatedDailySales.toFixed(2),
        item.inventoryCoverDays,
        formatDate(item.recommendedReorderDate),
        <Badge key={`${item.productTitle}-${item.variantTitle}`} tone={recommendationTone(item.riskLevel)}>
          {formatRiskLevel(item.riskLevel)}
        </Badge>,
      ])}
    />
  );
}

function formatDate(date: string) {
  return new Intl.DateTimeFormat("en", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(date));
}

function addDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * dayMs);
}

function riskTone(riskLevel: RiskLevel) {
  if (riskLevel === "critical") {
    return "critical";
  }

  if (riskLevel === "high") {
    return "warning";
  }

  if (riskLevel === "medium") {
    return "attention";
  }

  return "success";
}

function recommendationTone(riskLevel: string) {
  if (riskLevel === "out_of_stock" || riskLevel === "critical") {
    return "critical";
  }

  if (riskLevel === "high") {
    return "warning";
  }

  if (riskLevel === "medium") {
    return "attention";
  }

  if (riskLevel.startsWith("pending")) {
    return "info";
  }

  return "success";
}

function riskSeverityRank(riskLevel: string): number {
  switch (riskLevel) {
    case "out_of_stock":
      return 0;
    case "critical":
      return 1;
    case "high":
      return 2;
    case "medium":
      return 3;
    case "low":
      return 4;
    default:
      return 5;
  }
}

function formatRiskLevel(riskLevel: string): string {
  switch (riskLevel) {
    case "out_of_stock":
      return "Out of stock";
    case "critical":
      return "Critical";
    case "high":
      return "High";
    case "medium":
      return "Medium";
    case "low":
      return "Low";
    case "pending_sales_velocity":
      return "Needs orders";
    case "pending_supplier_mapping":
      return "Needs supplier";
    case "pending":
      return "Pending";
    default: {
      const cleaned = riskLevel.replace(/_/g, " ").trim();
      return cleaned ? cleaned.charAt(0).toUpperCase() + cleaned.slice(1) : "Unknown";
    }
  }
}

function formatRecommendationReason(reason: string, supplierName?: string): string {
  const base = (() => {
    switch (reason) {
      case "out_of_stock":
        return "0 units on hand — restock immediately";
      case "needs_sales_velocity":
        return "Sync 30-day orders to compute daily velocity";
      case "needs_supplier_mapping":
        return "Map a China supplier to set lead time";
      case "holiday_window_risk":
        return "Reorder overlaps upcoming China factory holiday";
      case "low_stock_cover":
        return "Stock cover is shorter than factory lead time";
      default: {
        const cleaned = reason.replace(/_/g, " ").trim();
        return cleaned ? cleaned.charAt(0).toUpperCase() + cleaned.slice(1) : "Review stock levels";
      }
    }
  })();

  return supplierName ? `${base} (${supplierName})` : base;
}

function getLastVelocitySyncTime(
  salesVelocity: SalesVelocity[],
  ordersSyncResult: OrdersSyncResult | null,
) {
  const latestVelocity = salesVelocity
    .map((item) => item.calculatedTo || item.updatedAt)
    .filter((value): value is string => Boolean(value))
    .sort((left, right) => new Date(right).getTime() - new Date(left).getTime())[0];
  const latest = ordersSyncResult?.calculatedTo || latestVelocity;

  return latest ? formatDateTime(latest) : "No order sync yet";
}

function hasLiveOperationalData(
  productsState: ProductsState,
  recommendations: Recommendation[],
  salesVelocity: SalesVelocity[],
  ordersSyncResult: OrdersSyncResult | null,
) {
  return (
    productsState.snapshots.length > 0 ||
    recommendations.length > 0 ||
    salesVelocity.length > 0 ||
    ordersSyncResult !== null
  );
}

function formatDateTime(date: string) {
  return new Intl.DateTimeFormat("en", {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZone: "UTC",
  }).format(new Date(date));
}

async function fetchJson<TData = unknown>(url: string, init?: RequestInit): Promise<TData> {
  const baseHeaders: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (init?.headers) {
    new Headers(init.headers).forEach((value, key) => {
      baseHeaders[key] = value;
    });
  }

  let sentAuthHeader = false;
  const response = await withSessionTokenRetry(async () => {
    const sessionToken = await getShopifySessionToken(url);
    if (!sessionToken && getHostFromUrl() && !getDemoModeFromUrl()) {
      throw new Error("Unable to verify your Shopify session. Reload the app and try again.");
    }
    // Pass a plain object (never a Headers instance) so Shopify App Bridge's
    // wrapped window.fetch cannot drop enumerable headers, and mirror the JWT
    // in X-Shopify-Session-Token in case App Bridge overwrites Authorization.
    const requestHeaders: Record<string, string> = { ...baseHeaders };
    if (sessionToken) {
      requestHeaders["Authorization"] = `Bearer ${sessionToken}`;
      requestHeaders["X-Shopify-Session-Token"] = sessionToken;
      sentAuthHeader = true;
    } else {
      delete requestHeaders["Authorization"];
      delete requestHeaders["X-Shopify-Session-Token"];
      sentAuthHeader = false;
    }
    return fetch(url, { ...init, headers: requestHeaders });
  });

  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      console.warn("[Shopify API auth failure]", {
        url,
        status: response.status,
        hasAuthorizationHeader: sentAuthHeader,
        host: getHostFromUrl(),
        shop: getShopFromUrl(),
      });
    }

    const error = await readApiError(response);
    if (error.code === "unauthorized" || error.code === "shop_not_installed") {
      throw new Error("Your Shopify authorization has expired. Reconnect the app, then try again.");
    }

    throw new Error(error.message);
  }

  return response.json() as Promise<TData>;
}

function trackCommercialEvent(
  eventName: "paywall_view" | "upgrade_click",
  metadata: Record<string, unknown>,
) {
  const shop = getShopFromUrl();

  if (!shop || eventName !== "paywall_view") {
    return;
  }

  void fetchJson(`/api/paywall/view?shop=${encodeURIComponent(shop)}`, {
    method: "POST",
    body: JSON.stringify(metadata),
  }).catch(() => {
    // Commercial analytics must never interrupt the billing experience.
  });
}

function getUnexpiredUrlIdToken(): string | null {
  if (typeof window === "undefined") {
    return null;
  }
  const raw = new URLSearchParams(window.location.search).get("id_token");
  if (!raw) {
    return null;
  }
  try {
    const parts = raw.split(".");
    if (parts.length !== 3) return null;
    const payload = JSON.parse(atob(parts[1].replace(/-/g, "+").replace(/_/g, "/"))) as { exp?: number };
    const now = Math.floor(Date.now() / 1000);
    if (typeof payload.exp === "number" && payload.exp > now + 2) {
      return raw;
    }
  } catch {
    return null;
  }
  return null;
}

async function getShopifySessionToken(requestUrl: string): Promise<string | null> {
  if (typeof window === "undefined" || getDemoModeFromUrl()) {
    return null;
  }

  const host = getHostFromUrl();
  const shop = getShopFromUrl();

  for (let attempt = 1; attempt <= 5; attempt += 1) {
    const idToken = window.shopify?.idToken;

    if (!idToken) {
      const urlToken = getUnexpiredUrlIdToken();
      if (urlToken) {
        return urlToken;
      }
      if (!host && !shop) {
        return null;
      }
      console.info("[Shopify session token] idToken unavailable, waiting", {
        requestUrl,
        attempt,
        host,
        shop,
        hasShopifyGlobal: Boolean(window.shopify),
      });
      await wait(150 * attempt);
      continue;
    }

    try {
      const token = await idToken();
      if (token) {
        return token;
      }
    } catch (error) {
      console.warn("[Shopify session token] retrieval failed", {
        requestUrl,
        attempt,
        host,
        shop,
        message: error instanceof Error ? error.message : "Unknown error",
      });
      const urlToken = getUnexpiredUrlIdToken();
      if (urlToken) {
        return urlToken;
      }
      await wait(150 * attempt);
    }
  }

  return getUnexpiredUrlIdToken();
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

async function readApiError(response: Response): Promise<{ code: string | null; message: string }> {
  const text = await response.text();

  try {
    const payload = JSON.parse(text) as { error?: string; message?: string };
    return { code: payload.error || null, message: payload.message || text };
  } catch {
    return { code: null, message: text || `Request failed with status ${response.status}` };
  }
}

function isShopifyReconnectError(message: string): boolean {
  return message.includes("Shopify authorization has expired");
}

function reconnectShopify(shop: string): void {
  window.open(`/auth?shop=${encodeURIComponent(shop)}`, "_top");
}

async function updateSupplier(
  shop: string | null,
  supplier: Supplier,
  input: Partial<Supplier>,
  onChanged: () => void,
) {
  if (!shop) {
    return;
  }

  await fetchJson(`/api/suppliers/${encodeURIComponent(supplier.id)}?shop=${encodeURIComponent(shop)}`, {
    method: "PUT",
    body: JSON.stringify(input),
  });
  onChanged();
}

async function deleteSupplier(shop: string | null, supplierId: string, onChanged: () => void) {
  if (!shop) {
    return;
  }

  await fetchJson(`/api/suppliers/${encodeURIComponent(supplierId)}?shop=${encodeURIComponent(shop)}`, {
    method: "DELETE",
  });
  onChanged();
}

async function mapSupplier(
  shop: string | null,
  snapshot: VariantSnapshot,
  supplierId: string,
  onMapped: () => void,
) {
  if (!shop || !snapshot.id || !supplierId) {
    return;
  }

  await fetchJson(`/api/supplier-mappings?shop=${encodeURIComponent(shop)}`, {
    method: "POST",
    body: JSON.stringify({
      variantSnapshotId: snapshot.id,
      supplierId,
    }),
  });
  await fetchJson(`/api/recommendations/generate?shop=${encodeURIComponent(shop)}`, {
    method: "POST",
  });
  onMapped();
}
