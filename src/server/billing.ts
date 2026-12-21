import { createShopifyAdminClient, type ShopifyGraphqlClient } from "../shopify/adminClient.ts";
import type { AppConfig } from "./config.ts";
import type { SessionStore } from "./sessionStore.ts";

export type PlanCode = "FREE" | "AI_PRO" | "AI_BUSINESS" | "PRO";
export type PaidPlanCode = Exclude<PlanCode, "FREE">;

export type PlanDefinition = {
  code: PaidPlanCode;
  name: string;
  amount: number;
  currency: "USD";
  interval: "EVERY_30_DAYS";
};

export const AI_PRO_PLAN_NAME = "China Supply Radar AI Pro";
export const AI_PRO_PLAN_AMOUNT = 9.99;

export const AI_BUSINESS_PLAN_NAME = "China Supply Radar AI Business";
export const AI_BUSINESS_PLAN_AMOUNT = 29.99;

// Legacy Pro ($29/mo) retained for backward compatibility with existing or historical subscriptions.
export const PRO_PLAN_NAME = "China Supply Radar Pro";
export const PRO_PLAN_AMOUNT = 29;
export const PRO_PLAN_CURRENCY = "USD";

export const PAID_PLANS: Record<PaidPlanCode, PlanDefinition> = {
  AI_PRO: {
    code: "AI_PRO",
    name: AI_PRO_PLAN_NAME,
    amount: AI_PRO_PLAN_AMOUNT,
    currency: PRO_PLAN_CURRENCY,
    interval: "EVERY_30_DAYS",
  },
  AI_BUSINESS: {
    code: "AI_BUSINESS",
    name: AI_BUSINESS_PLAN_NAME,
    amount: AI_BUSINESS_PLAN_AMOUNT,
    currency: PRO_PLAN_CURRENCY,
    interval: "EVERY_30_DAYS",
  },
  PRO: {
    code: "PRO",
    name: PRO_PLAN_NAME,
    amount: PRO_PLAN_AMOUNT,
    currency: PRO_PLAN_CURRENCY,
    interval: "EVERY_30_DAYS",
  },
};

export const MANAGED_PRICING_ERROR = "Managed Pricing Apps cannot use the Billing API";
export const APP_MANAGED_BILLING_FIX =
  "[FIX REQUIRED] Switch billing model to App-Managed Billing in Shopify Partner Dashboard";

export function isShopifyBillingTestMode(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return env.SHOPIFY_BILLING_TEST === "1";
}

export class SubscriptionRequestError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(legacy: boolean) {
    super(legacy
      ? "Legacy Pro is closed to new purchases. Contact support to verify historical rights. Existing subscriptions are unchanged."
      : "Unsupported subscription plan.");
    this.status = legacy ? 403 : 400;
    this.code = legacy ? "legacy_purchase_restricted" : "invalid_plan";
  }
}

// Only new approvals pass through this gate. Shopify renews existing contracts.
// An old installation, cancellation or expired offer cannot authorize repurchase.
function requirePurchasablePlan(plan: unknown): asserts plan is "AI_PRO" | "AI_BUSINESS" {
  if (plan !== "AI_PRO" && plan !== "AI_BUSINESS") {
    throw new SubscriptionRequestError(plan === "PRO");
  }
}

export function normalizeRequestedPlanCode(value: unknown) {
  const normalized = value === undefined ? "AI_PRO"
    : typeof value === "string" ? value.trim().toUpperCase() : null;
  requirePurchasablePlan(normalized);
  return normalized;
}

export type BillingStatus = {
  createdAt?: string;
  test?: boolean;
  active: boolean;
  plan: PlanCode;
  subscribed: boolean;
  planName: string | null;
  priceAmount?: number | null;
  status: string | null;
  subscriptionId: string | null;
  cancelAtPeriodEnd: boolean;
  currentPeriodEnd: string | null;
};

type ActiveSubscriptionsPayload = {
  currentAppInstallation: {
    activeSubscriptions: Array<{
      id: string;
      name: string;
      status: string;
      currentPeriodEnd: string | null;
      test?: boolean;
      createdAt?: string;
      lineItems: Array<{
        plan: {
          pricingDetails:
            | {
                __typename: "AppRecurringPricing";
                interval: string;
                price: {
                  amount: string;
                  currencyCode: string;
                };
              }
            | {
                __typename: string;
              };
        };
      }>;
    }>;
  };
};

type CreateSubscriptionPayload = {
  appSubscriptionCreate: {
    confirmationUrl: string | null;
    appSubscription: {
      id: string;
      status: string;
    } | null;
    userErrors: Array<{
      field: string[] | null;
      message: string;
    }>;
  };
};

type CancelSubscriptionPayload = {
  appSubscriptionCancel: {
    appSubscription: {
      id: string;
      status: string;
    } | null;
    userErrors: Array<{
      field: string[] | null;
      message: string;
    }>;
  };
};

type AppRecurringPricingDetails = {
  __typename: "AppRecurringPricing";
  interval: string;
  price: {
    amount: string;
    currencyCode: string;
  };
};

export class BillingConfigurationError extends Error {
  readonly code = "billing_model_conflict";
  readonly status = 409;

  constructor(message: string) {
    super(message);
    this.name = "BillingConfigurationError";
  }
}

const ACTIVE_SUBSCRIPTIONS_QUERY = `#graphql
  query CurrentAppSubscription {
    currentAppInstallation {
      activeSubscriptions {
        id
        name
        status
        currentPeriodEnd
        createdAt
        test
        lineItems {
          plan {
            pricingDetails {
              __typename
              ... on AppRecurringPricing {
                interval
                price {
                  amount
                  currencyCode
                }
              }
            }
          }
        }
      }
    }
  }
`;

const CREATE_SUBSCRIPTION_MUTATION = `#graphql
  mutation CreateProSubscription(
    $name: String!
    $lineItems: [AppSubscriptionLineItemInput!]!
    $returnUrl: URL!
    $test: Boolean
  ) {
    appSubscriptionCreate(
      name: $name
      lineItems: $lineItems
      returnUrl: $returnUrl
      replacementBehavior: APPLY_IMMEDIATELY
      test: $test
    ) {
      confirmationUrl
      appSubscription {
        id
        status
      }
      userErrors {
        field
        message
      }
    }
  }
`;

const CANCEL_SUBSCRIPTION_MUTATION = `#graphql
  mutation CancelProSubscription($id: ID!) {
    appSubscriptionCancel(id: $id, prorate: false) {
      appSubscription {
        id
        status
      }
      userErrors {
        field
        message
      }
    }
  }
`;

export async function getBillingStatusForShop(
  shop: string,
  sessionStore: SessionStore,
  client?: ShopifyGraphqlClient,
): Promise<BillingStatus> {
  const admin = client || await createShopifyAdminClient(shop, sessionStore);
  const payload = await admin.graphql<ActiveSubscriptionsPayload>(ACTIVE_SUBSCRIPTIONS_QUERY);

  const matched = payload.currentAppInstallation.activeSubscriptions
    .map((subscription) => ({
      subscription,
      planDef: matchKnownPlan(subscription),
    }))
    .find((entry): entry is {
      subscription: ActiveSubscriptionsPayload["currentAppInstallation"]["activeSubscriptions"][number];
      planDef: PlanDefinition;
    } => Boolean(entry.planDef));

  if (!matched) {
    return {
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
  }

  const { subscription, planDef } = matched;
  const isActive = subscription.status === "ACTIVE";

  return {
    ...(subscription.createdAt ? {createdAt:subscription.createdAt} : {}),
    ...(typeof subscription.test === "boolean" ? { test: subscription.test } : {}),
    active: isActive,
    plan: isActive ? planDef.code : "FREE",
    subscribed: isActive,
    planName: subscription.name,
    priceAmount: isActive ? planDef.amount : 0,
    status: subscription.status,
    subscriptionId: subscription.id,
    cancelAtPeriodEnd: !isActive,
    currentPeriodEnd: subscription.currentPeriodEnd,
  };
}

export async function createSubscriptionApprovalUrl(
  shop: string,
  planCode: PaidPlanCode,
  config: AppConfig,
  sessionStore: SessionStore,
  client?: ShopifyGraphqlClient,
): Promise<string> {
  requirePurchasablePlan(planCode);
  const planDef = PAID_PLANS[planCode];
  const admin = client || await createShopifyAdminClient(shop, sessionStore);
  const returnUrl = `${config.appUrl}/billing/return?shop=${encodeURIComponent(shop)}`;
  // Shopify, not a client flag or store-name allowlist, identifies development stores.
  const shopInfo = await admin.graphql<{ shop: { plan: { partnerDevelopment: boolean } } }>(
    `query BillingShopPlan { shop { plan { partnerDevelopment } } }`,
  );
  if (typeof shopInfo.shop?.plan?.partnerDevelopment !== "boolean") {
    throw new Error("Unable to verify the shop billing environment. Please retry.");
  }
  const payload = await admin.graphql<CreateSubscriptionPayload>(CREATE_SUBSCRIPTION_MUTATION, {
    name: planDef.name,
    returnUrl,
    test: isShopifyBillingTestMode() || shopInfo.shop.plan.partnerDevelopment,
    lineItems: [
      {
        plan: {
          appRecurringPricingDetails: {
            price: {
              amount: planDef.amount,
              currencyCode: planDef.currency,
            },
            interval: planDef.interval,
          },
        },
      },
    ],
  });
  const errors = payload.appSubscriptionCreate.userErrors;

  if (errors.length) {
    const message = errors.map((error) => error.message).join("; ");

    if (message.includes(MANAGED_PRICING_ERROR)) {
      throw new BillingConfigurationError(
        `${APP_MANAGED_BILLING_FIX}. Shopify returned: ${message}`,
      );
    }

    throw new Error(message);
  }

  if (!payload.appSubscriptionCreate.confirmationUrl) {
    throw new Error("Shopify Billing did not return a confirmation URL");
  }

  return payload.appSubscriptionCreate.confirmationUrl;
}

export async function createProSubscriptionApprovalUrl(
  shop: string,
  config: AppConfig,
  sessionStore: SessionStore,
  client?: ShopifyGraphqlClient,
  planCode: PaidPlanCode = "PRO",
): Promise<string> {
  return createSubscriptionApprovalUrl(shop, planCode, config, sessionStore, client);
}

export async function cancelProSubscription(
  shop: string,
  sessionStore: SessionStore,
  client?: ShopifyGraphqlClient,
  onConfirmed?: (id:string, test?:boolean)=>Promise<void>,
): Promise<BillingStatus> {
  const admin = client || await createShopifyAdminClient(shop, sessionStore);
  const current = await getBillingStatusForShop(shop, sessionStore, admin);

  if (!current.subscriptionId || !current.subscribed) {
    return current;
  }

  const payload = await admin.graphql<CancelSubscriptionPayload>(CANCEL_SUBSCRIPTION_MUTATION, {
    id: current.subscriptionId,
  });
  const errors = payload.appSubscriptionCancel.userErrors;

  if (errors.length) {
    throw new Error(errors.map((error) => error.message).join("; "));
  }

  const cancelled=payload.appSubscriptionCancel.appSubscription;
  if (cancelled?.status==="CANCELLED" && cancelled.id===current.subscriptionId)
    await onConfirmed?.(cancelled.id,current.test);
  return getBillingStatusForShop(shop, sessionStore, admin);
}

function matchKnownPlan(
  subscription: ActiveSubscriptionsPayload["currentAppInstallation"]["activeSubscriptions"][number],
): PlanDefinition | null {
  const candidates = Object.values(PAID_PLANS);

  for (const candidate of candidates) {
    if (subscription.name !== candidate.name) {
      continue;
    }

    const matchesPricing = subscription.lineItems.some((item) => {
      const pricing = item.plan.pricingDetails;

      if (pricing.__typename !== "AppRecurringPricing") {
        return false;
      }

      const recurringPricing = pricing as AppRecurringPricingDetails;

      return (
        recurringPricing.interval === candidate.interval &&
        recurringPricing.price.currencyCode === candidate.currency &&
        Math.abs(Number(recurringPricing.price.amount) - candidate.amount) < 0.001
      );
    });

    if (matchesPricing) {
      return candidate;
    }
  }

  return null;
}
