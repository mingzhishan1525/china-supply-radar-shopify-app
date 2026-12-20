import { ShopifyTokenError } from "../server/tokenErrors.ts";
import type { SessionStore } from "../server/sessionStore.ts";

export type ShopifyGraphqlClient = {
  shop: string;
  graphql<TData>(query: string, variables?: Record<string, unknown>): Promise<TData>;
};

export type ShopifyAdminClientOptions = {
  apiVersion?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
};

export class ShopifyAdminError extends Error {
  readonly code:
    | "unauthorized"
    | "throttled"
    | "shop_not_installed"
    | "network_error"
    | "graphql_error";
  retryAfterMs?: number;
  readonly status?: number;

  constructor(
    code:
      | "unauthorized"
      | "throttled"
      | "shop_not_installed"
      | "network_error"
      | "graphql_error",
    message: string,
    status?: number,
  ) {
    super(message);
    this.name = "ShopifyAdminError";
    this.code = code;
    this.status = status;
  }
}

export async function createShopifyAdminClient(
  shop: string,
  sessionStore: SessionStore,
  options: ShopifyAdminClientOptions = {},
): Promise<ShopifyGraphqlClient> {
  let session = await sessionStore.load(shop);

  if (!session || !session.isInstalled) {
    throw new ShopifyAdminError(
      "shop_not_installed",
      `Shop ${shop} is not installed`,
      403,
    );
  }

  const apiVersion = options.apiVersion || "2026-04";
  const fetchImpl = options.fetchImpl || fetch;
  const timeoutMs = options.timeoutMs ?? 15000;

  return {
    shop,
    async graphql<TData>(
      query: string,
      variables: Record<string, unknown> = {},
    ): Promise<TData> {
      let response: Response;

      try {
        const send = () => fetchImpl(
          `https://${shop}/admin/api/${apiVersion}/graphql.json`,
          {
            method: "POST",
            signal: AbortSignal.timeout(timeoutMs),
            headers: {
              "Content-Type": "application/json",
              "X-Shopify-Access-Token": session!.accessToken,
            },
            body: JSON.stringify({ query, variables }),
          },
        );
        response = await send();
        if (response.status === 401 && sessionStore.reauthorize) {
          session = await sessionStore.reauthorize(shop);
          response = await send();
        }
      } catch (error) {
        if (error instanceof ShopifyTokenError) throw error;
        throw new ShopifyAdminError(
          "network_error",
          error instanceof Error && error.name === "TimeoutError"
            ? `Shopify Admin API request timed out after ${timeoutMs}ms`
            : error instanceof Error
              ? error.message
              : "Shopify network request failed",
        );
      }

      if (response.status === 401 || response.status === 403) {
        throw new ShopifyAdminError(
          "unauthorized",
          "Shopify Admin API rejected the access token",
          response.status,
        );
      }

      if (response.status === 429) {
        const limit=new ShopifyAdminError(
          "throttled",
          "Shopify Admin API throttled the request",
          response.status,
        );
        const delay=Number(response.headers.get("Retry-After"))
        limit.retryAfterMs=Number.isFinite(delay)?delay*1000:0
        throw limit
      }

      if (!response.ok) {
        throw new ShopifyAdminError(
          "network_error",
          `Shopify Admin API request failed with ${response.status}`,
          response.status,
        );
      }

      const payload = (await response.json()) as {
        data?: TData;
        errors?: Array<{ message: string; extensions?:{code?:string} }>;
        extensions?:{cost?:{requestedQueryCost:number;throttleStatus?:{currentlyAvailable:number;restoreRate:number}}};
      };

      if (payload.errors?.some(e=>e.extensions?.code==="THROTTLED")) {
        const cost=payload.extensions?.cost,t=cost?.throttleStatus
        const err=new ShopifyAdminError("throttled","Shopify throttled the request",429)
        if(t&&cost&&t.restoreRate>0)err.retryAfterMs=Math.ceil(1000*Math.max(0,cost.requestedQueryCost-t.currentlyAvailable)/t.restoreRate)
        throw err
      }
      if (payload.errors?.length) {
        throw new ShopifyAdminError(
          "graphql_error",
          payload.errors.map((error) => error.message).join("; "),
          502,
        );
      }

      if (!payload.data) {
        throw new ShopifyAdminError("graphql_error", "Shopify response did not include data");
      }

      return payload.data;
    },
  };
}
