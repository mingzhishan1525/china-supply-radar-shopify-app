import { documentHeaders } from "../security/documentHeaders.ts";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { it } from "node:test";
import { authenticateShopRequest } from "./requestAuth.ts";
import { MemorySessionStore } from "./sessionStore.ts";
import { ShopifyTokenError } from "./tokenErrors.ts";
import { createShopifyAdminClient } from "../shopify/adminClient.ts";
import { createProSubscriptionApprovalUrl, createSubscriptionApprovalUrl, SubscriptionRequestError } from "./billing.ts";
import { handleApiRequest } from "./api.ts";
import { MemoryVariantSnapshotStore } from "./variantSnapshotStore.ts";
import { MemorySupplyChainStore } from "./memorySupplyChainStore.ts";

const shop = "auth-fixture.myshopify.com";
const config = { apiKey: "key", apiSecret: "secret", appUrl: "https://example.com", encryptionSecret: "test-secret", scopes: ["read_products"], revenueOsPlanAmount: 29, revenueOsCurrency: "USD" };
function header(overrides: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1000);
  const parts = [ { alg: "HS256" }, { aud: "key", iss: `https://${shop}/admin`, dest: `https://${shop}`, nbf: now - 1, exp: now + 60, ...overrides } ].map(x => Buffer.from(JSON.stringify(x)).toString("base64url"));
  const message = parts.join(".");
  return `Bearer ${message}.${createHmac("sha256", "secret").update(message).digest("base64url")}`;
}
async function installed() {
  const store = new MemorySessionStore();
  await store.save({ shop, accessToken: "offline", scope: "read_products" });
  return store;
}
it("rejects missing, invalid, expired, wrong audience/issuer, and cross-shop tokens before side effects", async () => {
  const store = await installed();
  for (const authorization of [null, "Bearer invalid", header({ exp: 1 }), header({ aud: "other" }), header({ iss: "https://other.myshopify.com/admin" }), header({ dest: "http://auth-fixture.myshopify.com" }), header({ nbf: undefined })]) {
    await assert.rejects(authenticateShopRequest(shop, authorization, config, store), (e: unknown) => e instanceof ShopifyTokenError && e.status === 401);
  }
  await assert.rejects(authenticateShopRequest("other.myshopify.com", header(), config, store));
  for (const [method,path] of [["GET","/api/shop"],["POST","/api/extension/link-code"],["POST","/api/sync/products"]]) {
    const response = await handleApiRequest(method,path,new URLSearchParams({shop}), {config,sessionStore:store,prisma:new MemoryVariantSnapshotStore(),supplyChain:new MemorySupplyChainStore()});
    assert.equal(response.status,401);
  }
});
it("reuses cached offline sessions with zero token exchange calls", async () => {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls++; throw new Error("unexpected network"); };
  try {
    const store = await installed();
    await Promise.all(Array.from({length:5},()=>authenticateShopRequest(shop,header(),config,store)));
    assert.equal(calls,0);
  } finally {globalThis.fetch=original;}
});
it("bootstraps managed installation once for concurrent authenticated requests and records granted scopes", async () => {
  const original=globalThis.fetch; let calls=0;
  globalThis.fetch=async()=>{calls++;await new Promise(r=>setTimeout(r,5));return Response.json({access_token:"new",scope:"read_products,read_orders"});};
  try {
    const store=new MemorySessionStore();
    const results=await Promise.all(Array.from({length:5},()=>authenticateShopRequest(shop,header(),config,store)));
    assert.equal(calls,1);assert.equal(results[0].session.scope,"read_products,read_orders");
  } finally {globalThis.fetch=original;}
});
it("maps rejected token exchange to retryable authentication response and network failure to 503",async()=>{
  const original=globalThis.fetch;
  try {
    for (const [status,code] of [[400,401],[503,503]]) {
      globalThis.fetch=async()=>new Response("",{status});
      await assert.rejects(authenticateShopRequest(shop,header(),config,new MemorySessionStore()),(e:unknown)=>e instanceof ShopifyTokenError&&e.status===code);
    }
    globalThis.fetch=async()=>{throw new TypeError("network");};
    await assert.rejects(authenticateShopRequest(shop,header(),config,new MemorySessionStore()),(e:unknown)=>e instanceof ShopifyTokenError&&e.status===503);
  }finally{globalThis.fetch=original;}
});
it("recovers an explicitly rejected offline token once, without retrying ambiguous mutations",async()=>{
  const original=globalThis.fetch;let exchanges=0;let requests=0;
  globalThis.fetch=async()=>{exchanges++;return Response.json({access_token:"renewed",scope:"read_products"});};
  try {
    const {store}=await authenticateShopRequest(shop,header(),config,await installed());
    const client=await createShopifyAdminClient(shop,store,{fetchImpl:async(_url,init)=>{
      requests++;if(requests===1)return new Response("",{status:401});
      assert.equal((init?.headers as Record<string,string>)["X-Shopify-Access-Token"],"renewed");
      return Response.json({data:{ok:true}});
    }});
    assert.deepEqual(await client.graphql("query {shop{id}}"),{ok:true});assert.equal(requests,2);assert.equal(exchanges,1);
    const failed=await createShopifyAdminClient(shop,store,{fetchImpl:async()=>{requests++;return new Response("",{status:500});}});
    await assert.rejects(failed.graphql("mutation { appSubscriptionCreate { id } }"));
    assert.equal(requests,3);assert.equal(exchanges,1);
  }finally{globalThis.fetch=original;}
});

it("tracks one managed install under concurrency and does not count token recovery as a new install", async () => {
  const original = globalThis.fetch;
  const events: any[] = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith("https://growth.example/")) { events.push(JSON.parse(String(init?.body))); return Response.json({ok:true}); }
    return Response.json({access_token:"managed-offline",scope:"read_products"});
  };
  try {
    const store = new MemorySessionStore();
    const cfg = {...config,growthEngineApiUrl:"https://growth.example"};
    const results = await Promise.all(Array.from({length:5}, () => authenticateShopRequest(shop,header(),cfg,store)));
    assert.equal(events.length,1);
    assert.equal(events[0].event_type,"INSTALL");
    assert.equal(events[0].visitor_id,shop);
    assert.equal(events[0].metadata.installed_at,results[0].session.installedAt);
    await results[0].store.reauthorize!(shop);
    assert.equal(events.length,1);
    assert.equal((await store.load(shop))!.installedAt,results[0].session.installedAt);
  } finally { globalThis.fetch = original; }
});

const policy = (query: URLSearchParams) => documentHeaders(query, config)["Content-Security-Policy"];
const denied = "frame-ancestors 'none';";

it("isolates signed Shopify HTML launches and prevents shared caching", () => {
  for (const name of [shop, "second-fixture.myshopify.com"]) {
    const query = new URLSearchParams({ embedded: "1", shop: name, timestamp: String(Math.floor(Date.now()/1000)) });
    query.set("hmac", createHmac("sha256", config.apiSecret).update(query.toString()).digest("hex"));
    assert.equal(policy(query), `frame-ancestors https://${name} https://admin.shopify.com;`);
    assert.equal(documentHeaders(query, config)["Cache-Control"], "private, no-store");
    query.set("shop", "other.myshopify.com");
    assert.equal(policy(query), "frame-ancestors https://admin.shopify.com;");
  }
});

it("only adds the ID token's own shop to the ancestor list", () => {
  const query = new URLSearchParams({ shop, id_token: header().slice(7) });
  assert.equal(policy(query), `frame-ancestors https://${shop} https://admin.shopify.com;`);
  query.set("shop", "other.myshopify.com");
  assert.equal(policy(query), denied);
  assert.equal(policy(new URLSearchParams({ shop, id_token: header({ exp: 1 }).slice(7) })), denied);
});

it("defaults to no framing without shop context, even with a host or ambiguous launch", () => {
  assert.equal(policy(new URLSearchParams({ host: "admin.shopify.com" })), denied);
  assert.equal(policy(new URLSearchParams({ shop })), denied);
  for (const invalid of ["", "bad-.myshopify.com", "bad.example", "a.b.myshopify.com", "a.myshopify.com:443"]) {
    assert.equal(policy(new URLSearchParams({ shop: invalid, embedded: "1" })), denied);
  }
  for (const key of ["shop", "id_token", "hmac", "embedded"]) {
    const query = new URLSearchParams({ shop, id_token: header().slice(7), embedded: "1", hmac: "invalid" });
    query.append(key, "duplicate");
    assert.equal(policy(query), denied);
  }
});

for (const route of ["/api/billing/create", "/api/billing/subscribe"]) {
  it(`blocks legacy approvals on ${route} before tracking or billing, including old installs`, async () => {
    const sessionStore = await installed();
    const deps = {
      config: { ...config, growthEngineApiUrl: "https://growth.example" },
      sessionStore, authorizationHeader: header(),
      prisma: new MemoryVariantSnapshotStore(), supplyChain: new MemorySupplyChainStore(),
    };
    const original = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = async () => { calls++; throw new Error("unexpected network"); };
    try {
      for (const installedAt of [new Date().toISOString(), "2025-01-01T00:00:00Z"]) {
        await sessionStore.save({ shop, installedAt, scope: "read_products", accessToken: "offline" });
        for (const plan of ["PRO", " pro ", "Pro", "LEGACY_PRO", ["PRO"], null]) {
          const response = await handleApiRequest("POST", route, new URLSearchParams({ shop }), deps,
            { plan, legacyEligible: true, test: true, price: 29, status: "ACTIVE" });
          const legacy = typeof plan === "string" && plan.trim().toUpperCase() === "PRO";
          assert.equal(response.status, legacy ? 403 : 400);
          assert.equal((response.body as {error:string}).error, legacy ? "legacy_purchase_restricted" : "invalid_plan");
          assert.ok(!("confirmationUrl" in (response.body as object)));
        }
      }
      const query = new URLSearchParams({ shop, plan: "PRO" });
      assert.equal((await handleApiRequest("POST", route, query, deps)).status, 400);
      for (const target of [shop, "another.myshopify.com"]) {
        const response = await handleApiRequest("POST", route, new URLSearchParams({ shop: target }),
          { ...deps, authorizationHeader: target === shop ? null : header() }, {plan:"PRO"});
        assert.equal(response.status, 401);
      }
      assert.equal(calls, 0);
    } finally { globalThis.fetch = original; }
  });
}

it("rejects direct legacy helper calls including the implicit legacy default", async () => {
  const store = await installed();
  const client = {shop, graphql: async () => { throw new Error("unexpected Shopify request"); }};
  await assert.rejects(createSubscriptionApprovalUrl(shop, "PRO", config, store, client), SubscriptionRequestError);
  await assert.rejects(createProSubscriptionApprovalUrl(shop, config, store, client), SubscriptionRequestError);
});

it("keeps both public AI prices and ignores client-supplied pricing", async () => {
  const original = globalThis.fetch;
  try {
    for (const [plan, amount] of [["AI_PRO", 9.99], ["AI_BUSINESS", 29.99]] as const) {
      let seen: {test:boolean; lineItems:{plan:{appRecurringPricingDetails:{price:unknown}}}[]} | undefined;
      globalThis.fetch = async (_, init) => {
        const {query, variables} = JSON.parse(String(init?.body));
        if (query.includes("BillingShopPlan")) return Response.json({data:{shop:{plan:{partnerDevelopment:true}}}});
        assert.ok(query.includes("appSubscriptionCreate"));
        seen = variables;
        return Response.json({data:{appSubscriptionCreate:{confirmationUrl:"https://example.com/test",userErrors:[]}}});
      };
      const result = await handleApiRequest("POST", "/api/billing/create", new URLSearchParams({shop}), {
        config, sessionStore: await installed(), authorizationHeader: header(),
        prisma: new MemoryVariantSnapshotStore(), supplyChain: new MemorySupplyChainStore(),
      }, {plan, price:29, name:"China Supply Radar Pro"});
      assert.equal(result.status, 200);
      const sent = seen;
      assert.ok(sent);
      assert.equal(sent.test, true);
      assert.deepEqual(sent.lineItems[0].plan.appRecurringPricingDetails.price, {amount, currencyCode:"USD"});
    }
  } finally { globalThis.fetch = original; }
});
