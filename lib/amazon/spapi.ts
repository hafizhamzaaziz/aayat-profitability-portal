import { fetchAccessToken } from "./lwa";
import type {
  ListFinancialEventGroupsResponse,
  ListFinancialEventsResponse,
} from "./finance-types";

/**
 * Minimal Amazon SP-API client.
 *
 * Auth model (current SP-API, post-2024 simplification):
 *   - No AWS SigV4 signing required for "standard" operations.
 *   - Authentication is a single header:  x-amz-access-token: <LWA access token>
 *   - The access token is short-lived (~1h) and obtained by trading the
 *     long-lived refresh token against LWA.
 *
 * Region routing — the endpoint host differs by region; the seller's
 * marketplace_ids determine which one we hit:
 *   EU  -> https://sellingpartnerapi-eu.amazon.com   (UK, DE, FR, IT, ES, NL, SE, PL, BE, ...)
 *   NA  -> https://sellingpartnerapi-na.amazon.com   (US, CA, MX, BR)
 *   FE  -> https://sellingpartnerapi-fe.amazon.com   (JP, AU, SG, IN)
 *
 * Rate limits are returned in the response header `x-amzn-RateLimit-Limit`.
 * On 429 we retry with capped exponential backoff. On 5xx we retry once.
 */

export type SpRegion = "eu" | "na" | "fe";

export type CatalogItem = {
  asin?: string;
  summaries?: Array<{ itemName?: string; brand?: string }>;
  relationships?: Array<{
    marketplaceId?: string;
    parentAsins?: string[];
    relationships?: Array<{ parentAsins?: string[]; type?: string }>;
  }>;
  salesRanks?: Array<{ displayGroupRanks?: Array<{ title?: string; rank?: number }> }>;
  identifiers?: Array<{
    identifiers?: Array<{ identifier?: string; identifierType?: string }>;
  }>;
};

const REGION_ENDPOINTS: Record<SpRegion, string> = {
  eu: "https://sellingpartnerapi-eu.amazon.com",
  na: "https://sellingpartnerapi-na.amazon.com",
  fe: "https://sellingpartnerapi-fe.amazon.com",
};

export class SpApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly body: string,
    public readonly path: string
  ) {
    super(message);
    this.name = "SpApiError";
  }
}

type CachedToken = { accessToken: string; expiresAt: number };

// Module-level cache keyed by refresh token. In a serverless context this is
// per-instance, which is fine — each cold start re-fetches a token at most
// once per hour per refresh token.
const tokenCache = new Map<string, CachedToken>();

const ACCESS_TOKEN_SAFETY_MARGIN_SEC = 60;

export class SpApiClient {
  readonly endpoint: string;
  constructor(
    private readonly refreshToken: string,
    region: SpRegion = "eu"
  ) {
    this.endpoint = REGION_ENDPOINTS[region];
  }

  private async getAccessToken(): Promise<string> {
    const cached = tokenCache.get(this.refreshToken);
    const now = Math.floor(Date.now() / 1000);
    if (cached && cached.expiresAt - ACCESS_TOKEN_SAFETY_MARGIN_SEC > now) {
      return cached.accessToken;
    }
    const fresh = await fetchAccessToken(this.refreshToken);
    tokenCache.set(this.refreshToken, {
      accessToken: fresh.access_token,
      expiresAt: now + fresh.expires_in,
    });
    return fresh.access_token;
  }

  /**
   * Low-level SP-API request. Returns the parsed JSON body on success.
   * Throws SpApiError on any non-2xx after retries.
   */
  async request<T = unknown>(
    path: string,
    init: {
      method?: "GET" | "POST" | "PUT" | "DELETE";
      query?: Record<string, string | number | string[] | undefined>;
      body?: unknown;
      maxRetries?: number;
    } = {}
  ): Promise<T> {
    const method = init.method || "GET";
    const maxRetries = init.maxRetries ?? 3;

    const url = new URL(this.endpoint + path);
    if (init.query) {
      for (const [k, v] of Object.entries(init.query)) {
        if (v === undefined || v === null || v === "") continue;
        if (Array.isArray(v)) {
          // SP-API expects comma-separated list values for most array params.
          url.searchParams.set(k, v.join(","));
        } else {
          url.searchParams.set(k, String(v));
        }
      }
    }

    let attempt = 0;
    let lastError: SpApiError | null = null;
    while (attempt <= maxRetries) {
      const accessToken = await this.getAccessToken();
      const res = await fetch(url.toString(), {
        method,
        headers: {
          "x-amz-access-token": accessToken,
          "user-agent": "aayat-profitability-portal/1.0 (Language=Node.js)",
          "content-type": "application/json",
          accept: "application/json",
        },
        body: init.body ? JSON.stringify(init.body) : undefined,
        cache: "no-store",
      });
      const text = await res.text();

      // Token expired between cache check and request — invalidate and retry once.
      if (res.status === 401 || res.status === 403) {
        tokenCache.delete(this.refreshToken);
        if (attempt === 0) {
          attempt++;
          continue;
        }
      }

      // Rate-limited — back off with jitter.
      if (res.status === 429 && attempt < maxRetries) {
        const retryAfter = Number(res.headers.get("retry-after"));
        const backoffMs =
          Number.isFinite(retryAfter) && retryAfter > 0
            ? Math.min(retryAfter * 1000, 25000)
            : Math.min(20000, 1500 * Math.pow(2, attempt));
        await new Promise((r) => setTimeout(r, backoffMs));
        attempt++;
        continue;
      }

      // Transient server error — single retry.
      if (res.status >= 500 && res.status < 600 && attempt < maxRetries) {
        const backoffMs = 750 * Math.pow(2, attempt) + Math.random() * 250;
        await new Promise((r) => setTimeout(r, backoffMs));
        attempt++;
        continue;
      }

      if (!res.ok) {
        lastError = new SpApiError(res.status, `SP-API ${method} ${path} → ${res.status}`, text, path);
        throw lastError;
      }

      return text ? (JSON.parse(text) as T) : (undefined as T);
    }

    throw lastError || new SpApiError(0, `SP-API ${method} ${path} failed after retries`, "", path);
  }

  // -------- Convenience wrappers for specific endpoints --------

  /**
   * GET /sellers/v1/marketplaceParticipations
   * Lists the marketplaces this seller is registered in. Cheapest possible
   * endpoint — perfect for a "Test connection" smoke check.
   * Rate: 0.016 req/sec, burst 15.
   */
  async getMarketplaceParticipations(): Promise<{
    payload: Array<{
      marketplace: { id: string; name: string; countryCode: string; defaultCurrencyCode: string };
      participation: { isParticipating: boolean; hasSuspendedListings: boolean };
    }>;
  }> {
    return this.request("/sellers/v1/marketplaceParticipations");
  }

  /**
   * GET /orders/v0/orders
   * Lists orders within a time window. We use it for a "data smoke test"
   * (counting orders in the last 30 days proves we can pull real data).
   * Rate: 0.0167 req/sec, burst 20.
   */
  async listOrders(params: {
    marketplaceIds: string[];
    createdAfter?: string;
    createdBefore?: string;
    lastUpdatedAfter?: string;
    maxResultsPerPage?: number;
    nextToken?: string;
  }): Promise<{
    payload: {
      Orders: Array<{
        AmazonOrderId: string;
        PurchaseDate: string;
        OrderStatus: string;
        MarketplaceId?: string;
        /** AFN = Fulfilled by Amazon (FBA), MFN = merchant fulfilled (FBM). */
        FulfillmentChannel?: "AFN" | "MFN" | string;
      }>;
      NextToken?: string;
    };
  }> {
    return this.request("/orders/v0/orders", {
      query: {
        MarketplaceIds: params.marketplaceIds,
        CreatedAfter: params.createdAfter,
        CreatedBefore: params.createdBefore,
        LastUpdatedAfter: params.lastUpdatedAfter,
        MaxResultsPerPage: params.maxResultsPerPage,
        NextToken: params.nextToken,
      },
    });
  }

  /**
   * GET /orders/v0/orders/{orderId}/orderItems
   * Per-SKU quantities (inventory) and ItemPrice (Deferred sales estimates).
   */
  async getOrderItems(orderId: string, nextToken?: string): Promise<{
    payload: {
      OrderItems: Array<{
        OrderItemId?: string;
        SellerSKU?: string;
        ASIN?: string;
        QuantityOrdered?: number;
        QuantityShipped?: number;
        Title?: string;
        ItemPrice?: { CurrencyCode?: string; Amount?: number };
        ItemTax?: { CurrencyCode?: string; Amount?: number };
        PromotionDiscount?: { CurrencyCode?: string; Amount?: number };
        PromotionDiscountTax?: { CurrencyCode?: string; Amount?: number };
        ShippingPrice?: { CurrencyCode?: string; Amount?: number };
        ShippingTax?: { CurrencyCode?: string; Amount?: number };
      }>;
      NextToken?: string;
      AmazonOrderId?: string;
    };
  }> {
    return this.request(`/orders/v0/orders/${encodeURIComponent(orderId)}/orderItems`, {
      query: { NextToken: nextToken },
    });
  }

  /**
   * GET /orders/v0/orders?AmazonOrderIds=...
   * Batch lookup (max 50 IDs) used to stamp PurchaseDate onto Finance Order
   * rows for inventory velocity (order date ≠ settlement PostedDate).
   */
  async getOrdersByIds(params: {
    marketplaceIds: string[];
    amazonOrderIds: string[];
  }): Promise<{
    payload: {
      Orders: Array<{ AmazonOrderId: string; PurchaseDate: string; OrderStatus: string }>;
    };
  }> {
    const ids = params.amazonOrderIds.map((id) => id.trim()).filter(Boolean).slice(0, 50);
    return this.request("/orders/v0/orders", {
      query: {
        MarketplaceIds: params.marketplaceIds,
        AmazonOrderIds: ids,
      },
    });
  }

  /**
   * GET /fba/inventory/v1/summaries
   * Live FBA stock per seller SKU (fulfillable, reserved, inbound working /
   * shipped / receiving). Requires the "Amazon Fulfillment" (or Product
   * Listing) role — a 403 means the role has not been granted yet.
   * Rate: 2 req/sec, burst 2.
   */
  async getInventorySummaries(params: {
    marketplaceId: string;
    nextToken?: string;
    startDateTime?: string;
  }): Promise<{
    payload?: {
      granularity?: { granularityType?: string; granularityId?: string };
      inventorySummaries?: Array<{
        asin?: string;
        fnSku?: string;
        sellerSku?: string;
        condition?: string;
        lastUpdatedTime?: string;
        productName?: string;
        totalQuantity?: number;
        inventoryDetails?: {
          fulfillableQuantity?: number;
          inboundWorkingQuantity?: number;
          inboundShippedQuantity?: number;
          inboundReceivingQuantity?: number;
          reservedQuantity?: {
            totalReservedQuantity?: number;
            pendingCustomerOrderQuantity?: number;
            pendingTransshipmentQuantity?: number;
            fcProcessingQuantity?: number;
          };
          unfulfillableQuantity?: { totalUnfulfillableQuantity?: number };
        };
      }>;
    };
    pagination?: { nextToken?: string };
  }> {
    return this.request("/fba/inventory/v1/summaries", {
      query: {
        details: "true",
        granularityType: "Marketplace",
        granularityId: params.marketplaceId,
        marketplaceIds: [params.marketplaceId],
        startDateTime: params.startDateTime,
        nextToken: params.nextToken,
      },
    });
  }

  /**
   * GET /catalog/2022-04-01/items/{asin}
   * Title, parent ASIN, and sales ranks when Amazon has them.
   * Does not return review count or star rating.
   */
  async getCatalogItem(
    asin: string,
    marketplaceId: string
  ): Promise<CatalogItem> {
    return this.request(`/catalog/2022-04-01/items/${encodeURIComponent(asin)}`, {
      query: {
        marketplaceIds: marketplaceId,
        includedData: "summaries,relationships,salesRanks",
      },
    });
  }

  /**
   * GET /catalog/2022-04-01/items
   * Look up items by Seller SKU (requires sellerId) or ASIN list.
   */
  async searchCatalogItems(params: {
    marketplaceId: string;
    identifiers: string[];
    identifiersType: "ASIN" | "SKU" | "UPC" | "EAN" | "ISBN" | "JAN";
    sellerId?: string;
  }): Promise<{ items?: CatalogItem[]; numberOfResults?: number }> {
    return this.request("/catalog/2022-04-01/items", {
      query: {
        marketplaceIds: params.marketplaceId,
        identifiers: params.identifiers,
        identifiersType: params.identifiersType,
        sellerId: params.sellerId,
        includedData: "summaries,relationships,salesRanks,identifiers",
      },
    });
  }

  /**
   * GET /finances/v0/financialEventGroups
   * Lists settlement-period groups. Use this to discover the IDs of
   * financial-event groups that ended within a date range, then call
   * listFinancialEventsByGroup for each group.
   *
   * Rate: 0.5 req/sec, burst 30.
   */
  async listFinancialEventGroups(params: {
    financialEventGroupStartedAfter?: string;
    financialEventGroupStartedBefore?: string;
    maxResultsPerPage?: number;
    nextToken?: string;
  }): Promise<ListFinancialEventGroupsResponse> {
    return this.request("/finances/v0/financialEventGroups", {
      query: {
        FinancialEventGroupStartedAfter: params.financialEventGroupStartedAfter,
        FinancialEventGroupStartedBefore: params.financialEventGroupStartedBefore,
        MaxResultsPerPage: params.maxResultsPerPage,
        NextToken: params.nextToken,
      },
    });
  }

  /**
   * GET /finances/v0/financialEvents
   * Lists all financial events posted within a date range. Returns the full
   * "FinancialEvents" payload (ShipmentEvent, RefundEvent, ServiceFeeEvent,
   * AdjustmentEvent, RetrochargeEvent, ProductAdsPaymentEvent, etc.).
   *
   * Use postedAfter/postedBefore for an event-time query (what we want for
   * a P&L), or financialEventGroupId for a settlement-grouped query.
   *
   * Rate: 0.5 req/sec, burst 30.
   */
  /**
   * POST /reports/2021-06-30/reports
   * Used for the Seller Central "Detail page sales and traffic by parent item" report.
   */
  async createReport(body: {
    reportType: string;
    marketplaceIds: string[];
    dataStartTime?: string;
    dataEndTime?: string;
    reportOptions?: Record<string, string>;
  }): Promise<{ reportId: string }> {
    return this.request("/reports/2021-06-30/reports", { method: "POST", body });
  }

  /**
   * GET /reports/2021-06-30/reports
   * Used to reuse an in-flight or recently finished listings report instead of
   * creating a new one on every sync round (Amazon often needs 1–3 minutes).
   */
  async listReports(params: {
    reportTypes: string[];
    processingStatuses?: Array<"IN_QUEUE" | "IN_PROGRESS" | "DONE" | "CANCELLED" | "FATAL" | string>;
    createdSince?: string;
    pageSize?: number;
  }): Promise<{
    reports: Array<{
      reportId: string;
      reportType: string;
      processingStatus: string;
      marketplaceIds?: string[];
      reportDocumentId?: string;
      createdTime?: string;
    }>;
  }> {
    return this.request("/reports/2021-06-30/reports", {
      query: {
        reportTypes: params.reportTypes,
        processingStatuses: params.processingStatuses,
        createdSince: params.createdSince,
        pageSize: params.pageSize ?? 20,
      },
    });
  }

  async getReport(reportId: string): Promise<{
    reportId: string;
    processingStatus: "IN_QUEUE" | "IN_PROGRESS" | "DONE" | "CANCELLED" | "FATAL" | string;
    reportDocumentId?: string;
  }> {
    return this.request(`/reports/2021-06-30/reports/${encodeURIComponent(reportId)}`);
  }

  async getReportDocument(reportDocumentId: string): Promise<{
    reportDocumentId: string;
    url: string;
    compressionAlgorithm?: "GZIP";
  }> {
    return this.request(`/reports/2021-06-30/documents/${encodeURIComponent(reportDocumentId)}`, { maxRetries: 6 });
  }

  async listFinancialEvents(params: {
    postedAfter?: string;
    postedBefore?: string;
    financialEventGroupId?: string;
    amazonOrderId?: string;
    maxResultsPerPage?: number;
    nextToken?: string;
  }): Promise<ListFinancialEventsResponse> {
    return this.request("/finances/v0/financialEvents", {
      query: {
        PostedAfter: params.postedAfter,
        PostedBefore: params.postedBefore,
        FinancialEventGroupId: params.financialEventGroupId,
        AmazonOrderId: params.amazonOrderId,
        MaxResultsPerPage: params.maxResultsPerPage,
        NextToken: params.nextToken,
      },
    });
  }
}
