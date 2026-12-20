import { embeddedAppUrl } from "./billingReturn.ts";
import { ShopifyTokenError } from "./tokenErrors.ts";
import { randomBytes } from "node:crypto";
import { verifyShopifyQueryHmac } from "../security/shopifyHmac.ts";
import type { AppConfig } from "./config.ts";
import { trackGrowthEvent } from "./growthTracking.ts";
import { trackRevenueEvent } from "./revenueTracking.ts";
import type { SessionStore } from "./sessionStore.ts";
import { registerAppUninstalledWebhook } from "./webhookRegistration.ts";

export type ShopifyTokenSet = {
  accessToken: string;
  refreshToken?: string;
  accessTokenExpiresAt?: string;
  refreshTokenExpiresAt?: string;
  scope?: string;
};

export type OAuthStateStore = {
  put(state: string, shopDomain: string): Promise<void>;
  consume(state: string, shopDomain: string): Promise<boolean>;
};

export class MemoryOAuthStateStore implements OAuthStateStore {
  private readonly states = new Map<string, string>();

  async put(state: string, shopDomain: string): Promise<void> {
    this.states.set(state, shopDomain);
  }

  async consume(state: string, shopDomain: string): Promise<boolean> {
    const savedShopDomain = this.states.get(state);
    this.states.delete(state);

    return savedShopDomain === shopDomain;
  }
}

export async function buildOAuthStartUrl(
  shopDomain: string,
  config: AppConfig,
  stateStore: OAuthStateStore,
): Promise<string> {
  assertShopDomain(shopDomain);

  const state = randomBytes(16).toString("hex");
  await stateStore.put(state, shopDomain);

  const url = new URL(`https://${shopDomain}/admin/oauth/authorize`);
  url.searchParams.set("client_id", config.apiKey);
  url.searchParams.set("scope", config.scopes.join(","));
  url.searchParams.set("redirect_uri", `${config.appUrl}/api/auth/callback`);
  url.searchParams.set("state", state);

  return url.toString();
}

export async function handleOAuthCallback(
  callbackUrl: string,
  config: AppConfig,
  stateStore: OAuthStateStore,
  sessionStore: SessionStore,
  exchangeAccessToken: (
    shopDomain: string,
    code: string,
    config: AppConfig,
  ) => Promise<ShopifyTokenSet | string> = exchangeShopifyAccessToken,
  trackInstallEvent = trackGrowthEvent,
  trackRevenueInstallEvent = trackRevenueEvent,
  registerUninstallWebhook = registerAppUninstalledWebhook,
): Promise<{ shopDomain: string; redirectTo: string }> {
  const url = new URL(callbackUrl);
  const shopDomain = url.searchParams.get("shop");
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");

  if (!shopDomain || !code || !state) {
    throw new Error("OAuth callback is missing required parameters");
  }

  assertShopDomain(shopDomain);

  if (!verifyShopifyQueryHmac(url.searchParams, config.apiSecret)) {
    throw new Error("OAuth callback HMAC verification failed");
  }

  const stateIsValid = await stateStore.consume(state, shopDomain);

  if (!stateIsValid) {
    throw new Error("OAuth state verification failed");
  }

  const exchanged = await exchangeAccessToken(shopDomain, code, config);
  const tokenSet = typeof exchanged === "string"
    ? { accessToken: exchanged }
    : exchanged;

  const prior = await sessionStore.peek?.(shopDomain);
  const saved = await sessionStore.save({
    shop: shopDomain,
    ...tokenSet,
    scope: tokenSet.scope || config.scopes.join(","),
  });

  await registerUninstallWebhook(shopDomain, config.appUrl, sessionStore);

  if (!prior?.isInstalled) await trackInstallEvent(config, {
    eventType: "INSTALL",
    source: "shopify",
    shop: shopDomain,
    metadata: {
      installed_at: saved.installedAt, trigger: "oauth_callback",
    },
  });
  if (!prior?.isInstalled) await trackRevenueInstallEvent(config, {
    eventType: "INSTALL",
    shop: shopDomain,
    externalId: `install:shopify:${shopDomain}`,
    metadata: {
      trigger: "oauth_callback",
    },
  });

  return {
    shopDomain,
    redirectTo: embeddedAppUrl(shopDomain, config),
  };
}

export async function exchangeShopifyAccessToken(
  shopDomain: string,
  code: string,
  config: AppConfig,
): Promise<ShopifyTokenSet> {
  const response = await tokenFetch(`https://${shopDomain}/admin/oauth/access_token`, {
    method: "POST",
    signal: AbortSignal.timeout(10000),
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: new URLSearchParams({
      client_id: config.apiKey,
      client_secret: config.apiSecret,
      code,
      expiring: "1",
    }),
  });

  if (!response.ok) {
    throw new ShopifyTokenError(response.status === 400 || response.status === 401 ? "invalid_session_token" : "token_exchange_unavailable", response.status === 400 || response.status === 401 ? 401 : 503);
  }

  return parseShopifyTokenResponse(await response.json());
}

export async function exchangeShopifySessionTokenForOfflineAccessToken(
  shopDomain: string,
  sessionToken: string,
  config: AppConfig,
): Promise<ShopifyTokenSet> {
  assertShopDomain(shopDomain);

  const response = await tokenFetch(`https://${shopDomain}/admin/oauth/access_token`, {
    method: "POST",
    signal: AbortSignal.timeout(10000),
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: new URLSearchParams({
      client_id: config.apiKey,
      client_secret: config.apiSecret,
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      subject_token: sessionToken,
      subject_token_type: "urn:ietf:params:oauth:token-type:id_token",
      requested_token_type: "urn:shopify:params:oauth:token-type:offline-access-token",
      expiring: "1",
    }),
  });

  if (!response.ok) {
    throw new ShopifyTokenError(response.status === 400 || response.status === 401 ? "invalid_session_token" : "token_exchange_unavailable", response.status === 400 || response.status === 401 ? 401 : 503);
  }

  return parseShopifyTokenResponse(await response.json());
}

export async function refreshShopifyOfflineAccessToken(
  shopDomain: string,
  refreshToken: string,
  config: AppConfig,
): Promise<ShopifyTokenSet> {
  assertShopDomain(shopDomain);

  const body = new URLSearchParams({
    client_id: config.apiKey,
    client_secret: config.apiSecret,
    grant_type: "refresh_token",
    refresh_token: refreshToken,
  });
  const response = await tokenFetch(`https://${shopDomain}/admin/oauth/access_token`, {
    method: "POST",
    signal: AbortSignal.timeout(10000),
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body,
  });

  if (!response.ok) {
    throw new ShopifyTokenError("token_refresh_required", response.status === 400 || response.status === 401 ? 401 : 503);
  }

  return parseShopifyTokenResponse(await response.json());
}

function parseShopifyTokenResponse(payload: unknown): ShopifyTokenSet {
  const token = payload as {
    access_token?: string;
    scope?: string;
    refresh_token?: string;
    expires_in?: number;
    refresh_token_expires_in?: number;
  };

  if (!token.access_token) {
    throw new ShopifyTokenError("invalid_token_response", 503);
  }

  const now = Date.now();
  return {
    accessToken: token.access_token,
    scope: token.scope,
    refreshToken: token.refresh_token,
    accessTokenExpiresAt: toExpiry(now, token.expires_in),
    refreshTokenExpiresAt: toExpiry(now, token.refresh_token_expires_in),
  };
}

function toExpiry(now: number, seconds: number | undefined): string | undefined {
  return typeof seconds === "number" && Number.isFinite(seconds)
    ? new Date(now + seconds * 1000).toISOString()
    : undefined;
}

function assertShopDomain(shopDomain: string): void {
  if (!/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(shopDomain)) {
    throw new Error("Invalid Shopify shop domain");
  }
}

async function tokenFetch(url: string, init: RequestInit): Promise<Response> {
  try { return await fetch(url, init); }
  catch { throw new ShopifyTokenError("token_exchange_unavailable", 503); }
}
