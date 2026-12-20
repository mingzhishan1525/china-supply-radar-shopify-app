import type { AppConfig } from "./config.ts";

import type { PrismaClient } from "@prisma/client";
import { measure } from "./growthIntake.ts";

const stores = new WeakMap<AppConfig, PrismaClient>();
export function bindGrowthStore(config: AppConfig, db: PrismaClient) { stores.set(config,db); }

type GrowthEventType =
  | "VIEW"
  | "CLICK"
  | "SIGNUP"
  | "INSTALL"
  | "ACTIVATE"
  | "SUBSCRIPTION_START"
  | "SUBSCRIPTION_CANCEL"
  | "PAYWALL_VIEW"
  | "UPGRADE_CLICK"
  | "CHECKOUT_START";

type TrackGrowthEventPayload = {
  eventType: GrowthEventType;
  source: "shopify";
  shop: string;
  metadata?: Record<string, unknown>;
};

export async function trackGrowthEvent(
  config: AppConfig,
  payload: TrackGrowthEventPayload,
): Promise<void> {
  const db=stores.get(config);
  if (db) {
    // Use a single local sink for conversion events. Legacy marketing counters
    // have neither a test partition nor a unique event key.
    const installedAt=payload.metadata?.installed_at;
    if (payload.eventType==="INSTALL" && payload.metadata?.trigger!=="installed_session_confirmation"
        && typeof installedAt==="string")
      await measure(db,payload.shop,installedAt,"app_install");
    if (payload.eventType==="ACTIVATE" && typeof installedAt==="string")
      await measure(db,payload.shop,installedAt,"first_inventory_analysis");
    if (["INSTALL","ACTIVATE","SUBSCRIPTION_CANCEL","SUBSCRIPTION_START"].includes(payload.eventType)) return;
  }
  if (!config.growthEngineApiUrl) {
    return;
  }

  await fetch(`${config.growthEngineApiUrl}/api/events`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    signal: AbortSignal.timeout(3000),
    body: JSON.stringify({
      event_type: payload.eventType,
      source: payload.source,
      visitor_id: payload.shop,
      session_id: payload.shop,
      metadata: {
        shop: payload.shop,
        ...payload.metadata,
      },
    }),
  }).then((response) => {
    if (!response.ok) throw new Error(`Growth Engine returned ${response.status}`);
  }).catch((error) => {
    console.warn("[growth-tracking] failed to send Shopify event", {
      eventType: payload.eventType,
      error: error instanceof Error ? error.name : "unknown",
    });
  });
}
