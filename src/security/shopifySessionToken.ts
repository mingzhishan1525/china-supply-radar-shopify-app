import { createHmac, timingSafeEqual } from "node:crypto";
import type { AppConfig } from "../server/config.ts";

type SessionTokenClaims = {
  aud?: string;
  dest?: string;
  exp?: number;
  nbf?: number;
  iss?: string;
};

const CLOCK_SKEW_TOLERANCE_SECONDS = 10;

export function verifyShopifySessionToken(
  token: string,
  expectedShop: string,
  config: AppConfig,
  now = Math.floor(Date.now() / 1000),
): boolean {
  const parts = token.split(".");

  if (parts.length !== 3) {
    console.warn("[session-token] rejected", { reason: "malformed_jwt", shop: expectedShop });
    return false;
  }

  const [encodedHeader, encodedPayload, encodedSignature] = parts;

  try {
    const header = JSON.parse(base64UrlDecode(encodedHeader).toString("utf8")) as { alg?: string };

    if (header.alg !== "HS256") {
      console.warn("[session-token] rejected", { reason: "unsupported_alg", shop: expectedShop });
      return false;
    }

    if (!signatureMatches(`${encodedHeader}.${encodedPayload}`, encodedSignature, config.apiSecret)) {
      console.warn("[session-token] rejected", { reason: "signature_mismatch", shop: expectedShop });
      return false;
    }

    const claims = JSON.parse(base64UrlDecode(encodedPayload).toString("utf8")) as SessionTokenClaims;

    if (claims.aud !== config.apiKey) {
      console.warn("[session-token] rejected", { reason: "aud_mismatch", shop: expectedShop });
      return false;
    }

    if (
      typeof claims.nbf !== "number" ||
      !Number.isFinite(claims.nbf) ||
      claims.nbf > now + CLOCK_SKEW_TOLERANCE_SECONDS
    ) {
      console.warn("[session-token] rejected", {
        reason: "nbf_in_future",
        shop: expectedShop,
        deltaSec: typeof claims.nbf === "number" ? claims.nbf - now : null,
      });
      return false;
    }

    if (
      typeof claims.exp !== "number" ||
      !Number.isFinite(claims.exp) ||
      claims.exp + CLOCK_SKEW_TOLERANCE_SECONDS <= now
    ) {
      console.warn("[session-token] rejected", {
        reason: "expired",
        shop: expectedShop,
        deltaSec: typeof claims.exp === "number" ? claims.exp - now : null,
      });
      return false;
    }

    const dest = claims.dest ? new URL(claims.dest) : null;
    const issuer = claims.iss ? new URL(claims.iss) : null;
    const ok = dest?.origin === `https://${expectedShop}`
      && issuer?.origin === dest.origin && issuer?.pathname === "/admin";
    if (!ok) {
      console.warn("[session-token] rejected", { reason: "shop_origin_mismatch", shop: expectedShop });
    }
    return ok;
  } catch {
    console.warn("[session-token] rejected", { reason: "parse_error", shop: expectedShop });
    return false;
  }
}

function signatureMatches(message: string, signature: string, apiSecret: string): boolean {
  const expectedSignature = createHmac("sha256", apiSecret).update(message).digest();
  const actualSignature = base64UrlDecode(signature);

  return (
    actualSignature.length === expectedSignature.length &&
    timingSafeEqual(actualSignature, expectedSignature)
  );
}

function base64UrlDecode(value: string): Buffer {
  return Buffer.from(value.replace(/-/g, "+").replace(/_/g, "/"), "base64");
}
