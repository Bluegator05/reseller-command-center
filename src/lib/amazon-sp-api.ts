import {
  isPermanentBlockMessage,
  mapRawCategoryToKey,
  type AmazonCategoryKey,
  type AmazonConditionType,
  type AmazonGatingStatus,
} from "./amazon-fees";

const SP_API_NA_BASE = "https://sellingpartnerapi-na.amazon.com";
const LWA_TOKEN_URL = "https://api.amazon.com/auth/o2/token";
const DEFAULT_US_MARKETPLACE_ID = "ATVPDKIKX0DER";
// Amazon Retail's primary US merchant ID
const AMAZON_RETAIL_SELLER_IDS = new Set(["ATVPDKIKX0DER", "A2R2RITDJNW1Q6"]);

export interface AmazonSpApiStatus {
  configured: boolean;
  marketplaceId: string;
  sellerIdPreview: string | null;
  missingVars: string[];
}

export function getAmazonSpApiConfigStatus(): AmazonSpApiStatus {
  const clientId = process.env.AMAZON_SP_CLIENT_ID?.trim();
  const clientSecret = process.env.AMAZON_SP_CLIENT_SECRET?.trim();
  const refreshToken = process.env.AMAZON_SP_REFRESH_TOKEN?.trim();
  const sellerId = process.env.AMAZON_SELLER_ID?.trim();
  const marketplaceId =
    process.env.AMAZON_MARKETPLACE_ID?.trim() || DEFAULT_US_MARKETPLACE_ID;

  const missingVars: string[] = [];
  if (!clientId) missingVars.push("AMAZON_SP_CLIENT_ID");
  if (!clientSecret) missingVars.push("AMAZON_SP_CLIENT_SECRET");
  if (!refreshToken) missingVars.push("AMAZON_SP_REFRESH_TOKEN");
  if (!sellerId) missingVars.push("AMAZON_SELLER_ID");

  return {
    configured: missingVars.length === 0,
    marketplaceId,
    sellerIdPreview: sellerId
      ? `${sellerId.slice(0, 4)}…${sellerId.slice(-3)}`
      : null,
    missingVars,
  };
}

let cachedAccessToken: { token: string; expiresAt: number } | null = null;

async function getLwaAccessToken(): Promise<string> {
  if (cachedAccessToken && Date.now() < cachedAccessToken.expiresAt - 60_000) {
    return cachedAccessToken.token;
  }

  const clientId = process.env.AMAZON_SP_CLIENT_ID?.trim();
  const clientSecret = process.env.AMAZON_SP_CLIENT_SECRET?.trim();
  const refreshToken = process.env.AMAZON_SP_REFRESH_TOKEN?.trim();

  if (!clientId || !clientSecret || !refreshToken) {
    throw new Error(
      "Amazon SP-API credentials are not configured in environment variables."
    );
  }

  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    client_id: clientId,
    client_secret: clientSecret,
  });

  const res = await fetch(LWA_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
    cache: "no-store",
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(
      `Amazon LWA OAuth token refresh failed (${res.status}): ${errText.slice(0, 240)}`
    );
  }

  const json = (await res.json()) as {
    access_token?: string;
    expires_in?: number;
  };
  if (!json.access_token) {
    throw new Error("Amazon LWA response missing access_token");
  }

  cachedAccessToken = {
    token: json.access_token,
    expiresAt: Date.now() + (json.expires_in ?? 3600) * 1000,
  };

  return cachedAccessToken.token;
}

async function spApiFetch<T>(
  path: string,
  options: { method?: "GET" | "POST"; body?: unknown } = {}
): Promise<T> {
  const token = await getLwaAccessToken();
  const url = `${SP_API_NA_BASE}${path}`;
  const res = await fetch(url, {
    method: options.method ?? "GET",
    headers: {
      "x-amz-access-token": token,
      Accept: "application/json",
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      "User-Agent": "ResellerCommandCenter/1.0 (Language=TypeScript)",
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
    cache: "no-store",
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(
      `SP-API ${options.method ?? "GET"} ${path.split("?")[0]} failed (${res.status}): ${errText.slice(0, 260)}`
    );
  }

  return (await res.json()) as T;
}

export function detectIdentifierType(raw: string): {
  cleaned: string;
  type: "ASIN" | "UPC" | "EAN" | "ISBN" | "KEYWORD";
} {
  const trimmed = raw.trim();
  const upper = trimmed.toUpperCase();
  const digitsOnly = trimmed.replace(/[^0-9X]/gi, "");

  // Amazon ASIN (starts with B0 or 10 alphanumeric chars containing letters)
  if (/^B0[A-Z0-9]{8}$/.test(upper)) {
    return { cleaned: upper, type: "ASIN" };
  }
  // 10-digit ISBN (books)
  if (/^\d{9}[\dX]$/i.test(digitsOnly)) {
    return { cleaned: digitsOnly.toUpperCase(), type: "ISBN" };
  }
  // 12-digit UPC
  if (/^\d{12}$/.test(digitsOnly)) {
    return { cleaned: digitsOnly, type: "UPC" };
  }
  // 13-digit EAN / ISBN-13
  if (/^\d{13}$/.test(digitsOnly)) {
    return {
      cleaned: digitsOnly,
      type:
        digitsOnly.startsWith("978") || digitsOnly.startsWith("979")
          ? "ISBN"
          : "EAN",
    };
  }
  // Generic 10-char ASIN
  if (/^[A-Z0-9]{10}$/.test(upper)) {
    return { cleaned: upper, type: "ASIN" };
  }
  return { cleaned: trimmed, type: "KEYWORD" };
}

function toInches(value?: number, unit?: string): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return null;
  }
  const u = (unit || "").toLowerCase();
  if (u.includes("centimeter") || u === "cm") return value / 2.54;
  if (u.includes("millimeter") || u === "mm") return value / 25.4;
  if (u.includes("foot") || u === "ft") return value * 12;
  return value; // inches default
}

function toOunces(value?: number, unit?: string): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return null;
  }
  const u = (unit || "").toLowerCase();
  if (u.includes("pound") || u === "lb" || u === "lbs") return value * 16;
  if (u.includes("kilogram") || u === "kg") return value * 35.274;
  if (u.includes("gram") || u === "g") return value * 0.035274;
  return value; // ounces default
}

export interface LiveAmazonSnapshot {
  asin: string;
  upc: string | null;
  title: string;
  brand: string | null;
  imageUrl: string | null;
  rawCategory: string | null;
  categoryKey: AmazonCategoryKey;
  bsr: number | null;
  bsrCategoryTitle: string | null;
  weightOz: number | null;
  lengthIn: number | null;
  widthIn: number | null;
  heightIn: number | null;
  gatingStatus: AmazonGatingStatus;
  gatingReasons: string[];
  gatingApprovalUrl: string | null;
  buyBoxPrice: number | null;
  lowestFbaPrice: number | null;
  lowestFbmPrice: number | null;
  fbaSellerCount: number | null;
  fbmSellerCount: number | null;
  amazonOnListing: boolean;
  liveFees: {
    referralFee: number | null;
    variableClosingFee: number | null;
    fbaFulfillmentFee: number | null;
    perItemFee: number | null;
    totalFbaFees: number | null;
  };
  apiWarnings: string[];
}

interface CatalogDimensionNode {
  value?: number;
  unit?: string;
}

interface CatalogItemPayload {
  asin?: string;
  summaries?: Array<{
    itemName?: string;
    brand?: string;
    browseClassification?: { displayName?: string };
    websiteDisplayGroupName?: string;
  }>;
  images?: Array<{
    images?: Array<{ link?: string; variant?: string; width?: number }>;
  }>;
  dimensions?: Array<{
    package?: {
      length?: CatalogDimensionNode;
      width?: CatalogDimensionNode;
      height?: CatalogDimensionNode;
      weight?: CatalogDimensionNode;
    };
    item?: {
      length?: CatalogDimensionNode;
      width?: CatalogDimensionNode;
      height?: CatalogDimensionNode;
      weight?: CatalogDimensionNode;
    };
  }>;
  salesRanks?: Array<{
    displayGroupRanks?: Array<{ title?: string; rank?: number }>;
    classificationRanks?: Array<{ title?: string; rank?: number }>;
  }>;
  identifiers?: Array<{
    identifiers?: Array<{ identifierType?: string; identifier?: string }>;
  }>;
}

async function lookupCatalogItem(
  identifier: string,
  marketplaceId: string
): Promise<CatalogItemPayload | null> {
  const detected = detectIdentifierType(identifier);
  const includedData = "summaries,images,dimensions,salesRanks,identifiers";

  if (detected.type === "ASIN") {
    return spApiFetch<CatalogItemPayload>(
      `/catalog/2022-04-01/items/${encodeURIComponent(detected.cleaned)}?marketplaceIds=${marketplaceId}&includedData=${includedData}`
    );
  }

  const params = new URLSearchParams({
    marketplaceIds: marketplaceId,
    includedData,
    pageSize: "5",
  });

  if (detected.type === "KEYWORD") {
    params.set("keywords", detected.cleaned);
  } else {
    params.set("identifiers", detected.cleaned);
    params.set("identifiersType", detected.type);
  }

  const searchRes = await spApiFetch<{ items?: CatalogItemPayload[] }>(
    `/catalog/2022-04-01/items?${params.toString()}`
  );
  return searchRes.items?.[0] ?? null;
}

async function checkListingsRestrictions(params: {
  asin: string;
  sellerId: string;
  marketplaceId: string;
  conditionType: AmazonConditionType;
}): Promise<{
  status: AmazonGatingStatus;
  reasons: string[];
  approvalUrl: string | null;
}> {
  const qs = new URLSearchParams({
    asin: params.asin,
    sellerId: params.sellerId,
    marketplaceIds: params.marketplaceId,
    conditionType: params.conditionType,
  });

  const res = await spApiFetch<{
    restrictions?: Array<{
      conditionType?: string;
      reasons?: Array<{
        reasonCode?: string;
        message?: string;
        links?: Array<{ resource?: string; title?: string }>;
      }>;
    }>;
  }>(`/listings/2021-08-01/restrictions?${qs.toString()}`);

  const restrictions = res.restrictions ?? [];
  if (restrictions.length === 0) {
    return { status: "ungated", reasons: [], approvalUrl: null };
  }

  const reasons: string[] = [];
  let approvalUrl: string | null = null;
  let hasNotEligible = false;
  let hasApprovalRequired = false;

  for (const r of restrictions) {
    for (const reason of r.reasons ?? []) {
      if (reason.message) reasons.push(reason.message);
      if (reason.reasonCode === "NOT_ELIGIBLE") hasNotEligible = true;
      if (reason.reasonCode === "APPROVAL_REQUIRED") hasApprovalRequired = true;
      if (!approvalUrl && reason.links?.[0]?.resource) {
        approvalUrl = reason.links[0].resource;
      }
    }
  }

  // Amazon sometimes returns APPROVAL_REQUIRED even when the brand is closed
  // to new applications (e.g. "we are currently not accepting applications")
  // or requires business insurance. Treat those as permanent blocks.
  const permanentBlock = reasons.some((m) =>
    isPermanentBlockMessage(m)
  );

  return {
    status:
      hasNotEligible || permanentBlock
        ? "not_eligible"
        : hasApprovalRequired
        ? "approval_required"
        : "approval_required",
    reasons: Array.from(new Set(reasons)),
    approvalUrl,
  };
}

async function fetchCompetitiveOffers(params: {
  asin: string;
  marketplaceId: string;
  conditionType: AmazonConditionType;
}): Promise<{
  buyBoxPrice: number | null;
  lowestFbaPrice: number | null;
  lowestFbmPrice: number | null;
  fbaSellerCount: number | null;
  fbmSellerCount: number | null;
  amazonOnListing: boolean;
}> {
  const itemCondition = params.conditionType.startsWith("used")
    ? "Used"
    : params.conditionType.startsWith("collectible")
    ? "Collectible"
    : "New";

  const qs = new URLSearchParams({
    MarketplaceId: params.marketplaceId,
    ItemCondition: itemCondition,
  });

  const res = await spApiFetch<{
    payload?: {
      Summary?: {
        NumberOfOffers?: Array<{
          condition?: string;
          fulfillmentChannel?: string;
          OfferCount?: number;
        }>;
        LowestPrices?: Array<{
          condition?: string;
          fulfillmentChannel?: string;
          LandedPrice?: { Amount?: number };
        }>;
        BuyBoxPrices?: Array<{
          condition?: string;
          LandedPrice?: { Amount?: number };
        }>;
      };
      Offers?: Array<{
        SellerId?: string;
        IsFulfilledByAmazon?: boolean;
        IsBuyBoxWinner?: boolean;
        ListingPrice?: { Amount?: number };
        Shipping?: { Amount?: number };
      }>;
    };
  }>(`/products/pricing/v0/items/${encodeURIComponent(params.asin)}/offers?${qs.toString()}`);

  const summary = res.payload?.Summary;
  const offers = res.payload?.Offers ?? [];

  const buyBoxPrice =
    summary?.BuyBoxPrices?.[0]?.LandedPrice?.Amount ??
    (() => {
      const winner = offers.find((o) => o.IsBuyBoxWinner);
      if (!winner) return null;
      return (
        (winner.ListingPrice?.Amount ?? 0) + (winner.Shipping?.Amount ?? 0)
      );
    })();

  const lowestFbaPrice =
    summary?.LowestPrices?.find(
      (p) => p.fulfillmentChannel?.toLowerCase() === "amazon"
    )?.LandedPrice?.Amount ?? null;

  const lowestFbmPrice =
    summary?.LowestPrices?.find(
      (p) => p.fulfillmentChannel?.toLowerCase() === "merchant"
    )?.LandedPrice?.Amount ?? null;

  let fbaSellerCount: number | null = null;
  let fbmSellerCount: number | null = null;
  if (summary?.NumberOfOffers) {
    fbaSellerCount = summary.NumberOfOffers.filter(
      (n) => n.fulfillmentChannel?.toLowerCase() === "amazon"
    ).reduce((acc, n) => acc + (n.OfferCount ?? 0), 0);
    fbmSellerCount = summary.NumberOfOffers.filter(
      (n) => n.fulfillmentChannel?.toLowerCase() === "merchant"
    ).reduce((acc, n) => acc + (n.OfferCount ?? 0), 0);
  }

  const amazonOnListing = offers.some(
    (o) => o.SellerId && AMAZON_RETAIL_SELLER_IDS.has(o.SellerId)
  );

  return {
    buyBoxPrice,
    lowestFbaPrice,
    lowestFbmPrice,
    fbaSellerCount,
    fbmSellerCount,
    amazonOnListing,
  };
}

async function fetchLiveFbaFeesEstimate(params: {
  asin: string;
  marketplaceId: string;
  salePrice: number;
}): Promise<{
  referralFee: number | null;
  variableClosingFee: number | null;
  fbaFulfillmentFee: number | null;
  perItemFee: number | null;
  totalFbaFees: number | null;
}> {
  if (params.salePrice <= 0) {
    return {
      referralFee: null,
      variableClosingFee: null,
      fbaFulfillmentFee: null,
      perItemFee: null,
      totalFbaFees: null,
    };
  }

  const res = await spApiFetch<{
    payload?: {
      FeesEstimateResult?: {
        Status?: string;
        FeesEstimate?: {
          TotalFeesEstimate?: { Amount?: number };
          FeeDetailList?: Array<{
            FeeType?: string;
            FinalFee?: { Amount?: number };
          }>;
        };
      };
    };
  }>(`/products/fees/v0/items/${encodeURIComponent(params.asin)}/feesEstimate`, {
    method: "POST",
    body: {
      FeesEstimateRequest: {
        MarketplaceId: params.marketplaceId,
        IsAmazonFulfilled: true,
        Identifier: `${params.asin}-${Date.now()}`,
        PriceToEstimateFees: {
          ListingPrice: {
            CurrencyCode: "USD",
            Amount: Number(params.salePrice.toFixed(2)),
          },
          Shipping: { CurrencyCode: "USD", Amount: 0 },
        },
      },
    },
  });

  const estimate = res.payload?.FeesEstimateResult?.FeesEstimate;
  if (!estimate) {
    return {
      referralFee: null,
      variableClosingFee: null,
      fbaFulfillmentFee: null,
      perItemFee: null,
      totalFbaFees: null,
    };
  }

  const list = estimate.FeeDetailList ?? [];
  const findFee = (type: string) => {
    const match = list.find(
      (f) => f.FeeType?.toLowerCase() === type.toLowerCase()
    );
    return typeof match?.FinalFee?.Amount === "number"
      ? match.FinalFee.Amount
      : null;
  };

  return {
    referralFee: findFee("ReferralFee"),
    variableClosingFee: findFee("VariableClosingFee") ?? 0,
    fbaFulfillmentFee: findFee("FBAFees"),
    perItemFee: findFee("PerItemFee") ?? 0,
    totalFbaFees: estimate.TotalFeesEstimate?.Amount ?? null,
  };
}

/**
 * Full live SP-API lookup for an ASIN / UPC / EAN / ISBN:
 * Catalog + Per-Account Gating + Competitive Offers + Exact Live Fees.
 */
export async function fetchLiveAmazonProductSnapshot(params: {
  identifier: string;
  conditionType?: AmazonConditionType;
  overrideSalePrice?: number | null;
}): Promise<LiveAmazonSnapshot> {
  const status = getAmazonSpApiConfigStatus();
  if (!status.configured) {
    throw new Error(
      `SP-API missing env vars: ${status.missingVars.join(", ")}`
    );
  }

  const sellerId = process.env.AMAZON_SELLER_ID!.trim();
  const marketplaceId = status.marketplaceId;
  const conditionType = params.conditionType ?? "new_new";
  const apiWarnings: string[] = [];

  const item = await lookupCatalogItem(params.identifier, marketplaceId);
  if (!item?.asin) {
    throw new Error(
      `No matching Amazon US catalog item found for "${params.identifier}".`
    );
  }

  const asin = item.asin;
  const summary = item.summaries?.[0];
  const dims = item.dimensions?.[0]?.package ?? item.dimensions?.[0]?.item;
  const mainImage =
    item.images?.[0]?.images?.find((img) => img.variant === "MAIN")?.link ??
    item.images?.[0]?.images?.[0]?.link ??
    null;

  const displayRank = item.salesRanks?.[0]?.displayGroupRanks?.[0];
  const classRank = item.salesRanks?.[0]?.classificationRanks?.[0];
  const primaryRank = displayRank ?? classRank;

  const rawCategory =
    displayRank?.title ??
    summary?.websiteDisplayGroupName ??
    summary?.browseClassification?.displayName ??
    null;

  const upc =
    item.identifiers?.[0]?.identifiers?.find(
      (id) =>
        id.identifierType === "UPC" ||
        id.identifierType === "EAN" ||
        id.identifierType === "ISBN"
    )?.identifier ?? null;

  // Run Gating Restrictions & Competitive Pricing in parallel
  const [gatingResult, offersResult] = await Promise.all([
    checkListingsRestrictions({
      asin,
      sellerId,
      marketplaceId,
      conditionType,
    }).catch((err: unknown) => {
      apiWarnings.push(
        `Gating check unavailable: ${err instanceof Error ? err.message : "unknown error"}`
      );
      return {
        status: "unknown" as AmazonGatingStatus,
        reasons: [],
        approvalUrl: null,
      };
    }),
    fetchCompetitiveOffers({
      asin,
      marketplaceId,
      conditionType,
    }).catch((err: unknown) => {
      apiWarnings.push(
        `Competitive offers unavailable: ${err instanceof Error ? err.message : "unknown error"}`
      );
      return {
        buyBoxPrice: null,
        lowestFbaPrice: null,
        lowestFbmPrice: null,
        fbaSellerCount: null,
        fbmSellerCount: null,
        amazonOnListing: false,
      };
    }),
  ]);

  const targetFeePrice =
    params.overrideSalePrice && params.overrideSalePrice > 0
      ? params.overrideSalePrice
      : offersResult.buyBoxPrice ??
        offersResult.lowestFbaPrice ??
        offersResult.lowestFbmPrice ??
        0;

  const liveFees =
    targetFeePrice > 0
      ? await fetchLiveFbaFeesEstimate({
          asin,
          marketplaceId,
          salePrice: targetFeePrice,
        }).catch((err: unknown) => {
          apiWarnings.push(
            `Live Fees API fallback to US schedule: ${err instanceof Error ? err.message : "unknown error"}`
          );
          return {
            referralFee: null,
            variableClosingFee: null,
            fbaFulfillmentFee: null,
            perItemFee: null,
            totalFbaFees: null,
          };
        })
      : {
          referralFee: null,
          variableClosingFee: null,
          fbaFulfillmentFee: null,
          perItemFee: null,
          totalFbaFees: null,
        };

  return {
    asin,
    upc,
    title: summary?.itemName ?? `Amazon ASIN ${asin}`,
    brand: summary?.brand ?? null,
    imageUrl: mainImage,
    rawCategory,
    categoryKey: mapRawCategoryToKey(rawCategory),
    bsr: primaryRank?.rank ?? null,
    bsrCategoryTitle: primaryRank?.title ?? rawCategory,
    weightOz: toOunces(dims?.weight?.value, dims?.weight?.unit),
    lengthIn: toInches(dims?.length?.value, dims?.length?.unit),
    widthIn: toInches(dims?.width?.value, dims?.width?.unit),
    heightIn: toInches(dims?.height?.value, dims?.height?.unit),
    gatingStatus: gatingResult.status,
    gatingReasons: gatingResult.reasons,
    gatingApprovalUrl: gatingResult.approvalUrl,
    buyBoxPrice: offersResult.buyBoxPrice,
    lowestFbaPrice: offersResult.lowestFbaPrice,
    lowestFbmPrice: offersResult.lowestFbmPrice,
    fbaSellerCount: offersResult.fbaSellerCount,
    fbmSellerCount: offersResult.fbmSellerCount,
    amazonOnListing: offersResult.amazonOnListing,
    liveFees,
    apiWarnings,
  };
}
