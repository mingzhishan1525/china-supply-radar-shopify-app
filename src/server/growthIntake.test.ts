import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PrismaClient } from "@prisma/client";
import { expireEvents, measure, parseWebEvent, webIntake } from "./growthIntake.ts";
import { bindGrowthStore, trackGrowthEvent } from "./growthTracking.ts";
import type { AppConfig } from "./config.ts";

const evt = {event_id:crypto.randomUUID(),event_type:"landing_view",utm_source:"pitchwall",
  utm_medium:"directory",utm_campaign:"stocky-migration-202612",landing_path:"/",referrer_origin:null,is_test:true};
test("Exact allowlists block spoofed conversions, arbitrary strings, queries and personal fields",()=>{
  assert.ok(parseWebEvent(evt));
  for (const values of [{event_type:"app_install"},{is_test:"true"},{utm_source:"unknown"},
    {utm_medium:"forum"},{utm_campaign:"name-123"},{landing_path:"/private/"},{landing_path:"/?code=private"},
    {email:"unwanted"},{event_id:"id"},{referrer_origin:"https://pitchwall.co/path"},{visitor_id:1}])
    assert.equal(parseWebEvent({...evt,...values}),null);
  assert.ok(parseWebEvent({...evt,utm_source:null,utm_medium:null,utm_campaign:null}));
});
test("German RSS landing pages accept only approved paths, including agency referrals", () => {
  for (const landing_path of [
    "/de/",
    "/de/bestellfrist-fruehlingsfest-2027/",
    "/de/chinesisches-neujahr-2027-lieferkette/",
    "/de/fabrikferien-china-2027/",
    "/de/lieferzeiten-checkliste/",
    "/de/nachbestellrechner/",
    "/de/stocky-alternative/",
    "/de/transportzeit-china/"
  ]) {
    for (const event_type of ["landing_view", "app_store_cta_click", "app_store_redirect"]) {
      assert.ok(parseWebEvent({ ...evt, landing_path, event_type,
        utm_source: "agency_outreach", utm_medium: "email", utm_campaign: "growth_engine_v1" }));
    }
  }
  for (const landing_path of ["/de/private/", "/de/lieferzeiten-checkliste/?id=1", "/de/feed.xml"]) {
    assert.equal(parseWebEvent({ ...evt, landing_path }), null);
  }
});

async function sandbox(work:(db:PrismaClient)=>Promise<void>){
  const dir=mkdtempSync(join(tmpdir(),"growth-"));
  const db=new PrismaClient({datasourceUrl:"file:"+join(dir,"new.db")});
  try {
    for (const name of readdirSync("prisma/migrations").filter(m=>/^\d/.test(m)).sort()){
      const sql=readFileSync("prisma/migrations/"+name+"/migration.sql","utf8");
      for (const part of sql.replace(/--[^\n]*/g,"").split(";")) if(part.trim()) await db.$executeRawUnsafe(part);
    }
    await work(db);
  } finally {await db.$disconnect();rmSync(dir,{recursive:true,force:true});}
}
test("HTTP CORS + DNT + size + deduplication + isolated tests + rate limit + expiry",()=>sandbox(async db=>{
  const server=createServer(webIntake(db,6));
  await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
  try {
    const port=(server.address() as {port:number}).port;
    const post=async(data:unknown=evt,headers:Record<string,string>={})=>(await fetch("http://127.0.0.1:"+port+"/api/events",{
      method:"POST",headers:{origin:"https://chinasupplyradar.com","Content-Type":"application/json",...headers},
      body:JSON.stringify(data)})).status;
    assert.equal(await post(evt,{origin:"https://invalid.test"}),403);
    assert.equal(await post(evt,{"sec-gpc":"1"}),204);
    assert.equal(await post("a".repeat(1100)),413);
    assert.equal(await post({...evt,search:"bad"}),422);
    assert.deepEqual((await Promise.all([post(),post()])).sort(),[201,204]);
    assert.equal(await post(evt,{dnt:"1"}),204);
    assert.equal(await post(),429);
    assert.equal(await db.growthEvent.count(),1);
    assert.equal(await db.growthEvent.count({where:{isTest:false}}),0);
    await db.growthEvent.updateMany({data:{eventTimestamp:new Date(0)}});
    assert.equal((await expireEvents(db)).count,1);
  } finally {server.close();}
}));
test("calculator funnel events persist on allowed tool paths only", () => sandbox(async (db) => {
  const server = createServer(webIntake(db));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const port = (server.address() as { port: number }).port;
    const post = async (event_type: string, landing_path: string) => (await fetch(
      `http://127.0.0.1:${port}/api/events`,
      {
        method: "POST",
        headers: { origin: "https://chinasupplyradar.com", "Content-Type": "application/json" },
        body: JSON.stringify({ ...evt, event_id: crypto.randomUUID(), event_type, landing_path }),
      },
    )).status;
    const deadline = "/tools/reorder-deadline-calculator/";
    for (const slug of ["reorder-deadline", "holiday", "reorder", "stockout-risk"]) {
      assert.equal(await post("calculator_used", `/tools/${slug}-calculator/`), 201);
    }
    assert.equal(await post("csv_export", deadline), 201);
    assert.equal(await post("app_store_cta_click", deadline), 201);
    assert.equal(await post("calculator_used", "/tools/"), 422);
    assert.equal(await post("csv_export", "/tools/reorder-calculator/"), 422);
    assert.equal(await db.growthEvent.count({ where: { isTest: true } }), 6);
  } finally {
    server.close();
  }
}));
test("App events are installation scoped. No backfill, no false cancellation, cleanup cascades",()=>sandbox(async db=>{
  const config={} as AppConfig;
  bindGrowthStore(config,db);
  const shop="local.invalid";
  const row=await db.shopSession.create({data:{shop,scope:"",accessTokenEncrypted:"unused",installedAt:new Date(Date.now()-5000)}});
  const at=row.installedAt.toISOString();
  const install=(trigger:string)=>trackGrowthEvent(config,{eventType:"INSTALL",shop,source:"shopify",metadata:{installed_at:at,trigger}});
  await install("installed_session_confirmation");
  await measure(db,shop,at,"first_sync_success");
  assert.equal(await db.growthEvent.count(),0);
  await install("managed_installation");
  await install("managed_installation");
  await measure(db,shop,at,"first_sync_success");
  await measure(db,shop,at,"first_sync_success");
  await measure(db,shop,new Date(0).toISOString(),"first_inventory_analysis");
  await measure(db,shop,at,"subscription_started","test",true);
  await measure(db,shop,at,"subscription_started","test",true);
  await trackGrowthEvent(config,{eventType:"SUBSCRIPTION_CANCEL",shop,source:"shopify"});
  assert.equal(await db.growthEvent.count(),3);
  assert.equal(await db.growthEvent.count({where:{isTest:true}}),1);
  assert.equal(await db.growthEvent.count({where:{isTest:false}}),0);
  await db.shopSession.delete({where:{shop}});
  assert.equal(await db.growthEvent.count(),0);
}));
