import type { PrismaClient } from "@prisma/client";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createHash } from "node:crypto";

const site = "https://chinasupplyradar.com";
const webTypes = new Set([
  "landing_view", "app_store_cta_click", "app_store_redirect", "calculator_used", "csv_export",
]);
const deadlineToolPath = "/tools/reorder-deadline-calculator/";
const toolPaths = new Set([
  "/tools/holiday-calculator/",
  "/tools/reorder-calculator/",
  deadlineToolPath,
  "/tools/stockout-risk-calculator/",
]);
const sources = new Map([
  ["shopify-community","forum"],["shopify_community","forum"],["agency_outreach","email"],
  ["pitchwall","directory"],["shopify-app-store","marketplace"],
  ["newsletter","email"],["blog","internal"]
]);
const origins = new Set(["https://community.shopify.com","https://pitchwall.com","https://pitchwall.co",
  "https://apps.shopify.com","https://www.google.com","https://www.bing.com"]);
const campaign = /^(?:growth_engine_v1|(?:cny2027|stocky-migration|csr|reorder-calculator|stocky|supplier-migration-kit)-20\d\d(?:0[1-9]|1[0-2]))$/;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const fields = ["event_id","event_type","utm_source","utm_medium","utm_campaign","landing_path","referrer_origin","is_test"];
// Deliberately exact. Never store arbitrary paths or search parameters.
const paths = new Set([
  "/",
  "/blog/",
  "/blog/amazon-chinese-new-year-guide/",
  "/blog/calculate-reorder-window/",
  "/blog/china-factory-shutdown-guide/",
  "/blog/china-holiday-calendar-2027/",
  "/blog/china-national-day-2026/",
  "/blog/chinese-new-year-2027/",
  "/blog/cny-2027-freight-cutoff/",
  "/blog/choose-daily-sales-reorder/",
  "/blog/choose-reorder-quantity/",
  "/blog/inbound-inventory-reorder-timeline/",
  "/blog/prioritize-sku-reorders/",
  "/blog/recalculate-reorder-after-delay/",
  "/blog/shopify-available-stock-reorder/",
  "/blog/shopify-chinese-new-year-guide/",
  "/blog/shopify-days-of-cover/",
  "/blog/stockout-cost-calculation/",
  "/blog/supplier-closure-notice-response/",
  "/blog/supplier-lead-time-checklist/",
  "/blog/tiktok-shop-chinese-new-year-guide/",
  "/chinese-new-year-2027-factory-shutdown-calendar/",
  "/chinese-new-year-2027-shopify-inventory-checklist/",
  "/chinese-new-year-2027-shopify-reorder-dates/",
  "/contact/",
  "/de/",
  "/de/bestellfrist-fruehlingsfest-2027/",
  "/de/chinesisches-neujahr-2027-lieferkette/",
  "/de/fabrikferien-china-2027/",
  "/de/lieferzeiten-checkliste/",
  "/de/nachbestellrechner/",
  "/de/stocky-alternative/",
  "/de/transportzeit-china/",
  "/fabrikator-alternative/",
  "/inventory-planner-alternative/",
  "/newsletter/",
  "/prediko-vs-cin7/",
  "/prediko-vs-inventory-planner/",
  "/pricing/",
  "/privacy/",
  "/reorder-review/",
  "/shopify-inventory-app-pricing/",
  "/shopify-supplier-lead-time-tracking/",
  "/shopify/",
  "/start/",
  "/stocky-alternative/",
  "/supplier-migration-kit/",
  "/support/",
  "/terms/",
  "/tools/",
  ...toolPaths,
]);

export function parseWebEvent(input: unknown) {
  if (!input || typeof input !== "object" || Object.keys(input).length !== fields.length ||
      !fields.every(k => Object.hasOwn(input,k))) return null;
  const {event_id:id,event_type:eventType,utm_source:utmSource,utm_medium:utmMedium,
    utm_campaign:utmCampaign,landing_path:landingPath,referrer_origin:referrerOrigin,
    is_test:isTest} = input as Record<string,unknown>;
  if (typeof id !== "string" || !uuid.test(id) || typeof isTest !== "boolean" ||
      typeof eventType !== "string" || !webTypes.has(eventType) ||
      typeof landingPath !== "string" || !paths.has(landingPath)) return null;
  if (eventType === "calculator_used" && !toolPaths.has(landingPath)) return null;
  if (eventType === "csv_export" && landingPath !== deadlineToolPath) return null;
  if (referrerOrigin !== null && (typeof referrerOrigin !== "string" || !origins.has(referrerOrigin))) return null;
  if (utmSource !== null && typeof utmSource !== "string") return null;
  if (utmMedium !== null && typeof utmMedium !== "string") return null;
  if (utmCampaign !== null && (typeof utmCampaign !== "string" || !campaign.test(utmCampaign))) return null;
  if (utmSource === null ? (utmMedium !== null || utmCampaign !== null) : sources.get(utmSource) !== utmMedium) return null;
  return {id,eventType,utmSource,utmMedium,utmCampaign,landingPath,referrerOrigin,isTest};
}

const retentionMs = 30 * 86400000;
export const expireEvents = (db:PrismaClient) =>
  db.growthEvent.deleteMany({where:{eventTimestamp:{lt:new Date(Date.now()-retentionMs)}}});

// One bounded budget on the single Railway replica. No IP, cookies or fingerprint.
export function webIntake(db: PrismaClient, budget=300) {
  let start = Date.now(), count = 0;
  return async (req: IncomingMessage, res: ServerResponse) => {
    res.setHeader("Cache-Control","no-store");
    res.setHeader("Vary","Origin");
    const end = (code:number) => {res.writeHead(code); res.end()};
    if (req.headers.origin !== site || req.url !== "/api/events") return end(403);
    res.setHeader("Access-Control-Allow-Origin",site);
    if (req.method === "OPTIONS") {
      res.setHeader("Access-Control-Allow-Methods","POST");
      res.setHeader("Access-Control-Allow-Headers","Content-Type");
      return end(204);
    }
    if (req.method !== "POST") return end(405);
    if (Date.now()-start>=60000) { start=Date.now(); count=0; }
    if (++count>budget) { res.setHeader("Retry-After","60"); return end(429); }
    if (req.headers.dnt==="1" || req.headers["sec-gpc"]==="1") return end(204);
    if (req.headers["content-type"]?.split(";")[0] !== "application/json") return end(415);
    if (Number(req.headers["content-length"])>1024) return end(413);
    let data;
    try {
      const parts:Buffer[]=[];
      let size=0;
      for await (const chunk of req) {
        size+=chunk.length;
        if (size>1024) return end(413);
        parts.push(chunk);
      }
      data=parseWebEvent(JSON.parse(Buffer.concat(parts).toString("utf8")));
    } catch { return end(400); }
    if (!data) return end(422);
    try {
      await db.growthEvent.create({data:{...data,eventTimestamp:new Date()}});
      return end(201);
    } catch (e) {
      return end((e as {code?:string}).code==="P2002"?204:503);
    }
  };
}

type AppEvent = "app_install"|"first_sync_success"|"first_inventory_analysis"|
  "ai_analysis_requested"|"ai_analysis_success"|"subscription_started"|"subscription_cancelled";
export async function measure(db: PrismaClient|undefined, shop:string, installedAt:string, eventType:AppEvent,
  key="", test?:boolean, eventTimestamp=new Date()) {
  if(!db) return;
  try {
    const installation=await db.shopSession.findUnique({where:{shop},
      select:{id:true,installedAt:true,isInstalled:true}});
    if(!installation?.isInstalled || +installation.installedAt!==Date.parse(installedAt)) return;
    const installationId=installation.id;
    const digest=(name:AppEvent, ref:string)=>createHash("sha256")
      .update(JSON.stringify([installationId,installedAt,name,ref])).digest("hex");
    const id=digest(eventType,key);
    if(+eventTimestamp<Date.now()-retentionMs || +eventTimestamp>Date.now()+60000 ||
       +eventTimestamp < +installation.installedAt) return;
    // Only count firsts for a witnessed install in this rolling cohort. Never backfill from an open.
    if(eventType.startsWith("first_") && !(await db.growthEvent.findUnique({
      where:{id:digest("app_install","")},select:{id:true}}))) return;
    const excluded=[process.env.CSR_PILOT_SHOPS,process.env.CSR_INTERNAL_SHOPS]
      .some(list=>list?.split(",").map(s=>s.trim()).includes(shop));
    // Unclassified sessions remain NULL, never verified external merchants.
    const isTest=excluded || test===true ? true : test??null;
    await db.growthEvent.upsert({where:{id},update:{},create:{id,eventType,eventTimestamp,installationId,isTest}});
  } catch { console.warn("[growth] measurement unavailable"); }
}
