import type { AppConfig } from "../server/config.ts";
import { verifyShopifyQueryHmac } from "./shopifyHmac.ts";
import { verifyShopifySessionToken } from "./shopifySessionToken.ts";

export function documentHeaders(query: URLSearchParams, config: AppConfig) {
  const shop = query.get("shop");
  const token = query.get("id_token");
  const admin = "https://admin.shopify.com";
  let ancestors = "'none'";

  // Never reflect an unsigned shop, host or Referer into CSP. A reloaded
  // embedded shell may need App Bridge to obtain a fresh ID token.
  if (shop && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$/.test(shop)
      && ["shop", "hmac", "id_token", "embedded"].every(key => query.getAll(key).length <= 1)) {
    if (verifyShopifyQueryHmac(query, config.apiSecret) ||
        (token && verifyShopifySessionToken(token, shop, config))) {
      ancestors = `https://${shop} ${admin}`;
    } else if (query.get("embedded") === "1") {
      ancestors = admin;
    }
  }
  return {
    "Content-Security-Policy": `frame-ancestors ${ancestors};`,
    "Cache-Control": "private, no-store",
  };
}
