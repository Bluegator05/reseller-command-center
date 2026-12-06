import { getEnvReadiness } from "./supabase";
import { roundCurrency } from "./stale-engine";

const EBAY_API_BASE = {
  PRODUCTION: "https://api.ebay.com",
  SANDBOX: "https://api.sandbox.ebay.com",
} as const;

const EBAY_WEB_BASE = {
  PRODUCTION: "https://www.ebay.com/itm",
  SANDBOX: "https://sandbox.ebay.com/itm",
} as const;

export const EBAY_OAUTH_SCOPES = [
  "https://api.ebay.com/oauth/api_scope",
  "https://api.ebay.com/oauth/api_scope/sell.inventory",
  "https://api.ebay.com/oauth/api_scope/sell.marketing",
  "https://api.ebay.com/oauth/api_scope/sell.account",
  "https://api.ebay.com/oauth/api_scope/sell.analytics.readonly",
  "https://api.ebay.com/oauth/api_scope/sell.fulfillment",
].join(" ");

interface CachedEbayToken {
  accessToken: string;
  expiresAtMs: number;
}

let cachedToken: CachedEbayToken | null = null;
let cachedAppToken: CachedEbayToken | null = null;

const EBAY_APP_OAUTH_SCOPE = "https://api.ebay.com/oauth/api_scope";

export interface NormalizedEbayOffer {
  sku: string;
  title: string;
  descriptionHtml: string;
  descriptionPlain: string;
  condition: string;
  brand: string | null;
  categoryHint: string | null;
  imageUrls: string[];
  itemSpecifics: Record<string, string | string[]>;
  externalOfferId: string;
  externalListingId: string | null;
  externalUrl: string | null;
  listedPrice: number;
  shippingPrice: number;
  listedAt: string;
  hasRealListedAt?: boolean;
  viewsCount: number;
  watchersCount: number;
  impressionsCount: number;
  promotedAdRatePct?: number;
  weightOz: number | null;
  quantityAvailable: number;
  quantityTotal?: number;
  quantitySold?: number;
}

export function isEbayConfigured(): boolean {
  return getEnvReadiness().isEbayReady;
}

export function hasEbayAppCredentials(): boolean {
  return Boolean(
    process.env.EBAY_CLIENT_ID?.trim() &&
      process.env.EBAY_CLIENT_SECRET?.trim()
  );
}

export function getEbayBaseUrls() {
  const env =
    (process.env.EBAY_ENV || "PRODUCTION").toUpperCase() === "SANDBOX"
      ? "SANDBOX"
      : "PRODUCTION";
  return {
    env,
    apiBase: EBAY_API_BASE[env],
    webBase: EBAY_WEB_BASE[env],
  };
}

/**
 * Mints an app-only OAuth2 Application Access Token (`client_credentials` grant
 * with `https://api.ebay.com/oauth/api_scope`), caching it in memory until
 * 60 seconds before expiry. Required for public Commerce Taxonomy API calls.
 */
export async function getEbayAppAccessToken(
  forceRefresh = false
): Promise<string> {
  const now = Date.now();
  if (!forceRefresh && cachedAppToken && cachedAppToken.expiresAtMs - 60_000 > now) {
    return cachedAppToken.accessToken;
  }

  const clientId = process.env.EBAY_CLIENT_ID?.trim();
  const clientSecret = process.env.EBAY_CLIENT_SECRET?.trim();

  if (!clientId || !clientSecret) {
    throw new Error(
      "Missing eBay application credentials (EBAY_CLIENT_ID, EBAY_CLIENT_SECRET)."
    );
  }

  const { apiBase } = getEbayBaseUrls();
  const basicAuth = Buffer.from(`${clientId}:${clientSecret}`).toString(
    "base64"
  );

  const body = new URLSearchParams({
    grant_type: "client_credentials",
    scope: EBAY_APP_OAUTH_SCOPE,
  });

  const response = await fetch(`${apiBase}/identity/v1/oauth2/token`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${basicAuth}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: body.toString(),
    cache: "no-store",
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(
      `eBay app OAuth client_credentials token failed (${response.status}): ${errText}`
    );
  }

  const data = (await response.json()) as {
    access_token: string;
    expires_in: number;
  };

  cachedAppToken = {
    accessToken: data.access_token,
    expiresAtMs: now + (data.expires_in || 7200) * 1000,
  };

  return cachedAppToken.accessToken;
}

/**
 * Exchanges EBAY_REFRESH_TOKEN for a short-lived OAuth2 User Access Token,
 * caching it in memory until 60 seconds before expiry.
 */
export async function getEbayAccessToken(): Promise<string> {
  const now = Date.now();
  if (cachedToken && cachedToken.expiresAtMs - 60_000 > now) {
    return cachedToken.accessToken;
  }

  const clientId = process.env.EBAY_CLIENT_ID?.trim();
  const clientSecret = process.env.EBAY_CLIENT_SECRET?.trim();
  const refreshToken = process.env.EBAY_REFRESH_TOKEN?.trim();

  if (!clientId || !clientSecret || !refreshToken) {
    throw new Error(
      "Missing eBay OAuth credentials (EBAY_CLIENT_ID, EBAY_CLIENT_SECRET, EBAY_REFRESH_TOKEN)."
    );
  }

  const { apiBase } = getEbayBaseUrls();
  const basicAuth = Buffer.from(`${clientId}:${clientSecret}`).toString(
    "base64"
  );

  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    scope: EBAY_OAUTH_SCOPES,
  });

  const response = await fetch(`${apiBase}/identity/v1/oauth2/token`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${basicAuth}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: body.toString(),
    cache: "no-store",
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(
      `eBay OAuth token refresh failed (${response.status}): ${errText}`
    );
  }

  const data = (await response.json()) as {
    access_token: string;
    expires_in: number;
  };

  cachedToken = {
    accessToken: data.access_token,
    expiresAtMs: now + (data.expires_in || 7200) * 1000,
  };

  return cachedToken.accessToken;
}

async function ebayRequest<T>(
  path: string,
  init: RequestInit = {}
): Promise<T> {
  const token = await getEbayAccessToken();
  const { apiBase } = getEbayBaseUrls();

  const response = await fetch(`${apiBase}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "Content-Language": "en-US",
      "Accept-Language": "en-US",
      Accept: "application/json",
      ...(init.headers || {}),
    },
    cache: "no-store",
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`eBay API ${path} failed (${response.status}): ${errText}`);
  }

  if (response.status === 204) {
    return {} as T;
  }

  const rawText = await response.text();
  if (!rawText.trim()) {
    return {} as T;
  }

  return JSON.parse(rawText) as T;
}

/**
 * Calls eBay Trading API (`ws/api.dll`) using the same OAuth access token via
 * `X-EBAY-API-IAF-TOKEN`, enabling full support for listings created in
 * eBay Seller Hub and the eBay mobile app (including real WatchCount, HitCount,
 * and exact StartTime).
 */
const EBAY_SITE_NAME_TO_ID: Record<string, string> = {
  us: "0",
  canada: "2",
  uk: "3",
  australia: "15",
  austria: "16",
  belgium_french: "23",
  france: "71",
  germany: "77",
  ebaymotors: "100",
  motors: "100",
  italy: "101",
  belgium_dutch: "123",
  netherlands: "146",
  spain: "186",
  switzerland: "193",
  hongkong: "201",
  india: "203",
  ireland: "205",
  malaysia: "207",
  canadafrench: "210",
  philippines: "211",
  poland: "212",
  singapore: "216",
};

function resolveEbaySiteId(siteName?: string | null): string {
  if (!siteName) return "0";
  const key = siteName.trim().toLowerCase();
  if (/^\d+$/.test(key)) return key;
  return EBAY_SITE_NAME_TO_ID[key] || "0";
}

function isWrongEbaySiteError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err || "");
  return /not\s+created\s+on\s+this\s+eBay\s+site|different\s+eBay\s+site|created\s+on\s+a\s+different\s+site|site\s*id\s*(mismatch|invalid)|21916519|21916518/i.test(
    msg
  );
}

async function ebayTradingRequest(
  callName: string,
  innerXml: string,
  siteId = "0"
): Promise<string> {
  const token = await getEbayAccessToken();
  const { apiBase } = getEbayBaseUrls();
  const xmlPayload = `<?xml version="1.0" encoding="utf-8"?>
<${callName}Request xmlns="urn:ebay:apis:eBLBaseComponents">
  <ErrorLanguage>en_US</ErrorLanguage>
  <WarningLevel>High</WarningLevel>
  ${innerXml}
</${callName}Request>`;

  const sendOnce = async (targetSiteId: string): Promise<string> => {
    const response = await fetch(`${apiBase}/ws/api.dll`, {
      method: "POST",
      headers: {
        "X-EBAY-API-SITEID": targetSiteId,
        "X-EBAY-API-COMPATIBILITY-LEVEL": "1355",
        "X-EBAY-API-CALL-NAME": callName,
        "X-EBAY-API-IAF-TOKEN": token,
        "Content-Type": "text/xml; charset=utf-8",
      },
      body: xmlPayload,
      cache: "no-store",
    });

    const text = await response.text();
    if (!response.ok) {
      throw new Error(
        `eBay Trading API ${callName} failed (${response.status}): ${text.slice(0, 240)}`
      );
    }

    const ack = extractXmlTag(text, "Ack");
    if (ack && ack !== "Success" && ack !== "Warning") {
      const errBlocks = extractAllXmlTags(text, "Errors");
      const severeBlocks = errBlocks.filter((b) => {
        const sev = (extractXmlTag(b, "SeverityCode") || "").toLowerCase();
        return !sev || sev === "error";
      });
      const chosenBlocks = severeBlocks.length > 0 ? severeBlocks : errBlocks;
      const parts: string[] = [];
      for (const blk of chosenBlocks) {
        const code = extractXmlTag(blk, "ErrorCode");
        const msg = decodeXmlEntities(
          extractXmlTag(blk, "LongMessage") ||
            extractXmlTag(blk, "ShortMessage") ||
            ""
        ).trim();
        if (!msg) continue;
        const formatted = code ? `[#${code}] ${msg}` : msg;
        if (!parts.includes(formatted)) parts.push(formatted);
      }
      const combined =
        parts.length > 0
          ? parts.join(" | ")
          : decodeXmlEntities(
              extractXmlTag(text, "LongMessage") ||
                extractXmlTag(text, "ShortMessage") ||
                "Trading API returned Failure"
            );
      throw new Error(`eBay ${callName} error: ${combined}`);
    }

    return text;
  };

  try {
    return await sendOnce(siteId);
  } catch (err) {
    // Listings created on eBay Motors use SiteID 100 instead of US SiteID 0
    if (siteId === "0" && isWrongEbaySiteError(err)) {
      console.warn(
        `[ebay] ${callName} hit wrong eBay site on SiteID 0 — retrying on eBay Motors (SiteID 100)`
      );
      return await sendOnce("100");
    }
    throw err;
  }
}

function decodeXmlEntities(input: string): string {
  return input
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .trim();
}

function extractXmlTag(xml: string, tagName: string): string | null {
  const re = new RegExp(`<${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tagName}>`, "i");
  const m = xml.match(re);
  return m ? decodeXmlEntities(m[1]) : null;
}

function extractAllXmlTags(xml: string, tagName: string): string[] {
  const re = new RegExp(
    `<${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tagName}>`,
    "gi"
  );
  const out: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null) {
    out.push(m[1]);
  }
  return out;
}

function stripHtmlTags(html: string): string {
  return html
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:p|div|li|tr|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/[ \t]+/g, " ")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function upgradeEbayImageUrl(url: string): string {
  const clean = decodeXmlEntities(url).trim();
  if (!clean) return "";
  if (/i\.ebayimg\.com/i.test(clean)) {
    return clean
      .replace(/\/s-l(?:64|96|140|200|225|300|400|500)\.(jpg|jpeg|png|webp)/i, "/s-l1600.$1")
      .replace(/\$_(?:1|12|35)\.(JPG|JPEG|PNG)/i, "$_57.$1");
  }
  return clean;
}

export interface EbayFullItemDetails {
  itemId: string;
  imageUrls: string[];
  descriptionHtml: string;
  descriptionPlain: string;
  brand: string | null;
  condition: string | null;
  categoryId: string | null;
  categoryHint: string | null;
  itemSpecifics: Record<string, string[]>;
  weightOz: number | null;
  lengthIn: number | null;
  widthIn: number | null;
  heightIn: number | null;
  shippingProfileName: string | null;
  shippingType: string | null;
  currentPrice: number | null;
  bestOfferEnabled: boolean;
  bestOfferAutoAcceptPrice: number | null;
  minimumBestOfferPrice: number | null;
  site: string;
  siteId: string;
}

/**
 * Fetches full listing details from eBay Trading API `GetItem` — including ALL
 * full-resolution photos (`<PictureURL>` array, up to 24), full HTML/plain
 * description, Brand, Item Specifics, real ShippingPackageDetails weight/dims,
 * and live Best Offer auto-accept / auto-decline thresholds.
 */
export async function fetchEbayItemDetails(
  itemId: string
): Promise<EbayFullItemDetails | null> {
  const cleanId = itemId.trim();
  if (!cleanId || !/^\d+$/.test(cleanId)) return null;
  if (!isEbayConfigured()) return null;

  try {
    const xml = await ebayTradingRequest(
      "GetItem",
      `<ItemID>${cleanId}</ItemID>
      <DetailLevel>ReturnAll</DetailLevel>
      <IncludeItemSpecifics>true</IncludeItemSpecifics>`
    );

    const itemBlock = extractXmlTag(xml, "Item") || xml;
    const picBlock = extractXmlTag(itemBlock, "PictureDetails") || "";
    const rawPics = extractAllXmlTags(picBlock, "PictureURL")
      .map(upgradeEbayImageUrl)
      .filter(Boolean);
    const gallery = extractXmlTag(picBlock, "GalleryURL");
    if (rawPics.length === 0 && gallery) {
      const upgraded = upgradeEbayImageUrl(gallery);
      if (upgraded) rawPics.push(upgraded);
    }

    // Deduplicate while preserving eBay's exact photo order
    const seen = new Set<string>();
    const imageUrls: string[] = [];
    for (const u of rawPics) {
      if (!seen.has(u)) {
        seen.add(u);
        imageUrls.push(u);
      }
    }

    const descriptionHtml = extractXmlTag(itemBlock, "Description") || "";
    const conditionDesc = extractXmlTag(itemBlock, "ConditionDescription") || "";
    const strippedBody = stripHtmlTags(descriptionHtml);
    const descriptionPlain = conditionDesc && !strippedBody.includes(conditionDesc)
      ? `Condition notes: ${conditionDesc}\n\n${strippedBody}`.trim()
      : strippedBody;

    const specificsBlock = extractXmlTag(itemBlock, "ItemSpecifics") || "";
    const nvlBlocks = extractAllXmlTags(specificsBlock, "NameValueList");
    const itemSpecifics: Record<string, string[]> = {};
    for (const nvl of nvlBlocks) {
      const name = extractXmlTag(nvl, "Name");
      const vals = extractAllXmlTags(nvl, "Value")
        .map((v) => decodeXmlEntities(v))
        .filter(Boolean);
      if (name && vals.length > 0) {
        itemSpecifics[name] = vals;
      }
    }

    const brand =
      itemSpecifics["Brand"]?.[0] ||
      itemSpecifics["Manufacturer"]?.[0] ||
      itemSpecifics["Designer"]?.[0] ||
      null;
    const condition = extractXmlTag(itemBlock, "ConditionDisplayName");
    const categoryBlock = extractXmlTag(itemBlock, "PrimaryCategory") || "";
    const categoryId = extractXmlTag(categoryBlock, "CategoryID");
    const categoryHint = extractXmlTag(categoryBlock, "CategoryName");

    // Extract live package weight & dimensions from ShippingPackageDetails / CalculatedShippingRate
    const pkgBlock =
      extractXmlTag(itemBlock, "ShippingPackageDetails") ||
      extractXmlTag(itemBlock, "CalculatedShippingRate") ||
      "";
    const wMajor = Number(extractXmlTag(pkgBlock, "WeightMajor") || 0);
    const wMinor = Number(extractXmlTag(pkgBlock, "WeightMinor") || 0);
    const totalOz = wMajor * 16 + wMinor;
    const weightOz =
      Number.isFinite(totalOz) && totalOz > 0 ? Math.round(totalOz) : null;

    const rawLen = Number(extractXmlTag(pkgBlock, "PackageLength") || 0);
    const rawWid = Number(extractXmlTag(pkgBlock, "PackageWidth") || 0);
    const rawHgt = Number(extractXmlTag(pkgBlock, "PackageDepth") || 0);
    const lengthIn = Number.isFinite(rawLen) && rawLen > 0 ? rawLen : null;
    const widthIn = Number.isFinite(rawWid) && rawWid > 0 ? rawWid : null;
    const heightIn = Number.isFinite(rawHgt) && rawHgt > 0 ? rawHgt : null;

    const shipProfileBlock = extractXmlTag(itemBlock, "SellerShippingProfile") || "";
    const shippingProfileName = extractXmlTag(
      shipProfileBlock,
      "ShippingProfileName"
    );
    const shipDetailsBlock = extractXmlTag(itemBlock, "ShippingDetails") || "";
    const shippingType = extractXmlTag(shipDetailsBlock, "ShippingType");

    // Extract live Buy It Now price & Best Offer auto-accept / minimum (auto-decline) thresholds
    const sellingStatusBlock = extractXmlTag(itemBlock, "SellingStatus") || "";
    const rawCurrentPrice = Number(
      extractXmlTag(sellingStatusBlock, "CurrentPrice") ||
        extractXmlTag(itemBlock, "StartPrice") ||
        0
    );
    const currentPrice =
      Number.isFinite(rawCurrentPrice) && rawCurrentPrice > 0
        ? roundCurrency(rawCurrentPrice)
        : null;

    const bestOfferBlock = extractXmlTag(itemBlock, "BestOfferDetails") || "";
    const bestOfferEnabled =
      extractXmlTag(bestOfferBlock, "BestOfferEnabled")?.toLowerCase() === "true";

    const listingDetailsBlock = extractXmlTag(itemBlock, "ListingDetails") || "";
    const rawAutoAccept = Number(
      extractXmlTag(listingDetailsBlock, "BestOfferAutoAcceptPrice") || 0
    );
    const rawMinOffer = Number(
      extractXmlTag(listingDetailsBlock, "MinimumBestOfferPrice") || 0
    );
    const bestOfferAutoAcceptPrice =
      Number.isFinite(rawAutoAccept) && rawAutoAccept > 0
        ? roundCurrency(rawAutoAccept)
        : null;
    const minimumBestOfferPrice =
      Number.isFinite(rawMinOffer) && rawMinOffer > 0
        ? roundCurrency(rawMinOffer)
        : null;

    // Extract listing-level <Site> (strip <Seller> first because Seller.Site is always US even for eBayMotors listings)
    const itemWithoutSeller = itemBlock
      .replace(/<Seller\b[^>]*>[\s\S]*?<\/Seller>/gi, "")
      .replace(/<Buyer\b[^>]*>[\s\S]*?<\/Buyer>/gi, "");
    const site = extractXmlTag(itemWithoutSeller, "Site") || "US";
    const siteId = resolveEbaySiteId(site);

    return {
      itemId: cleanId,
      imageUrls,
      descriptionHtml,
      descriptionPlain,
      brand,
      condition,
      categoryId,
      categoryHint,
      itemSpecifics,
      weightOz,
      lengthIn,
      widthIn,
      heightIn,
      shippingProfileName,
      shippingType,
      currentPrice,
      bestOfferEnabled,
      bestOfferAutoAcceptPrice,
      minimumBestOfferPrice,
      site,
      siteId,
    };
  } catch (err) {
    console.warn(`[ebay] GetItem(${cleanId}) warning:`, err);
    return null;
  }
}

/**
 * Lightweight Trading API `GetItem` call requesting only PictureDetails to
 * backfill thumbnails for historical sold eBay orders.
 */
export async function fetchEbayItemThumbnail(
  itemId: string
): Promise<string | null> {
  const cleanId = itemId.trim();
  if (!cleanId || !/^\d+$/.test(cleanId)) return null;
  if (!isEbayConfigured()) return null;

  try {
    const xml = await ebayTradingRequest(
      "GetItem",
      `<ItemID>${cleanId}</ItemID>
      <OutputSelector>Item.PictureDetails.PictureURL</OutputSelector>
      <OutputSelector>Item.PictureDetails.GalleryURL</OutputSelector>`
    );

    const picBlock = extractXmlTag(xml, "PictureDetails") || xml;
    const firstPic = extractAllXmlTags(picBlock, "PictureURL")[0];
    const gallery = extractXmlTag(picBlock, "GalleryURL");
    const chosen = firstPic || gallery;
    return chosen ? upgradeEbayImageUrl(chosen) || chosen : null;
  } catch {
    return null;
  }
}

interface EbayInventoryItemRecord {
  sku: string;
  condition?: string;
  product?: {
    title?: string;
    description?: string;
    brand?: string;
    imageUrls?: string[];
    aspects?: Record<string, string[]>;
  };
  packageWeightAndSize?: {
    weight?: { value?: number; unit?: string };
  };
}

interface EbayOfferRecord {
  offerId: string;
  sku: string;
  status?: string;
  categoryId?: string;
  availableQuantity?: number;
  listingDescription?: string;
  pricingSummary?: {
    price?: { value?: string; currency?: string };
  };
  listing?: {
    listingId?: string;
    listingStatus?: string;
    soldQuantity?: number;
  };
  listingStartDate?: string;
}

/**
 * Pulls active Seller Hub / Mobile App / Legacy listings via eBay Trading API
 * `GetMyeBaySelling`, capturing real WatchCount, HitCount, QuantityAvailable, and StartTime.
 */
async function fetchActiveTradingListings(
  limit = 2000
): Promise<NormalizedEbayOffer[]> {
  const { webBase } = getEbayBaseUrls();
  const normalized: NormalizedEbayOffer[] = [];
  const entriesPerPage = Math.min(limit, 200);
  const maxPages = Math.max(1, Math.ceil(limit / entriesPerPage));

  for (let page = 1; page <= maxPages; page++) {
    const xml = await ebayTradingRequest(
      "GetMyeBaySelling",
      `<ActiveList>
        <Include>true</Include>
        <Sort>StartTimeDescending</Sort>
        <Pagination>
          <EntriesPerPage>${entriesPerPage}</EntriesPerPage>
          <PageNumber>${page}</PageNumber>
        </Pagination>
      </ActiveList>
      <DetailLevel>ReturnAll</DetailLevel>`
    );

    const activeListBlock = extractXmlTag(xml, "ActiveList") || xml;
    const itemBlocks = extractAllXmlTags(activeListBlock, "Item");
    if (itemBlocks.length === 0) break;

    for (const block of itemBlocks) {
      const itemId = extractXmlTag(block, "ItemID");
      if (!itemId) continue;

      const rawSku = extractXmlTag(block, "SKU");
      const sku = rawSku && rawSku.length > 0 ? rawSku : `EBAY-${itemId}`;
      const title = extractXmlTag(block, "Title") || `eBay Item #${itemId}`;

      const sellingStatusBlock = extractXmlTag(block, "SellingStatus") || "";
      const currentPriceStr =
        extractXmlTag(sellingStatusBlock, "CurrentPrice") ||
        extractXmlTag(block, "BuyItNowPrice") ||
        extractXmlTag(block, "StartPrice") ||
        "0";
      const listedPrice = roundCurrency(Number(currentPriceStr) || 0);

      const shippingBlock = extractXmlTag(block, "ShippingDetails") || "";
      const shipCostStr =
        extractXmlTag(shippingBlock, "ShippingServiceCost") || "0";
      const shippingPrice = roundCurrency(Number(shipCostStr) || 0);

      const listingDetailsBlock = extractXmlTag(block, "ListingDetails") || "";
      const rawStartTime =
        extractXmlTag(listingDetailsBlock, "StartTime") ||
        extractXmlTag(block, "StartTime");
      const hasRealStartTime = Boolean(
        rawStartTime && !Number.isNaN(Date.parse(rawStartTime))
      );
      const startTime = hasRealStartTime
        ? new Date(Date.parse(rawStartTime!)).toISOString()
        : new Date().toISOString();
      const viewItemUrl =
        extractXmlTag(listingDetailsBlock, "ViewItemURL") ||
        `${webBase}/${itemId}`;

      const watchCount = Number(extractXmlTag(block, "WatchCount") || 0) || 0;
      const hitCount = Number(extractXmlTag(block, "HitCount") || 0) || 0;

      const rawQtyAvail = extractXmlTag(block, "QuantityAvailable");
      const rawQtyTotal = Number(extractXmlTag(block, "Quantity") || 1) || 1;
      const rawQtySold =
        Number(extractXmlTag(sellingStatusBlock, "QuantitySold") || 0) || 0;
      const computedQtyAvail =
        rawQtyAvail !== null && rawQtyAvail !== "" && Number.isFinite(Number(rawQtyAvail))
          ? Math.floor(Number(rawQtyAvail))
          : Math.floor(rawQtyTotal - rawQtySold);
      // Skip sold-out / Out-Of-Stock (0 available qty) listings so eBay OOS listings never stay active
      if (computedQtyAvail <= 0) continue;
      const quantityAvailable = Math.max(1, computedQtyAvail);

      const picBlock = extractXmlTag(block, "PictureDetails") || "";
      const picUrls = extractAllXmlTags(picBlock, "PictureURL")
        .map((u) => decodeXmlEntities(u))
        .filter(Boolean);
      const galleryUrl = extractXmlTag(picBlock, "GalleryURL");
      if (picUrls.length === 0 && galleryUrl) {
        picUrls.push(galleryUrl);
      }

      const categoryBlock = extractXmlTag(block, "PrimaryCategory") || "";
      const categoryHint = extractXmlTag(categoryBlock, "CategoryName");
      const condition =
        extractXmlTag(block, "ConditionDisplayName") || "Pre-owned";

      normalized.push({
        sku,
        title,
        descriptionHtml: "",
        descriptionPlain: "",
        condition,
        brand: null,
        categoryHint,
        imageUrls: picUrls,
        itemSpecifics: {},
        externalOfferId: itemId,
        externalListingId: itemId,
        externalUrl: viewItemUrl,
        listedPrice,
        shippingPrice,
        listedAt: startTime,
        hasRealListedAt: hasRealStartTime,
        viewsCount: hitCount,
        watchersCount: watchCount,
        impressionsCount: hitCount,
        weightOz: null,
        quantityAvailable,
        quantityTotal: Math.max(quantityAvailable, Math.floor(rawQtyTotal), quantityAvailable + Math.max(0, Math.floor(rawQtySold))),
        quantitySold: Math.max(0, Math.floor(rawQtySold)),
      });
    }

    const totalPages =
      Number(
        extractXmlTag(
          extractXmlTag(activeListBlock, "PaginationResult") || "",
          "TotalNumberOfPages"
        ) || 1
      ) || 1;
    if (page >= totalPages || normalized.length >= limit) break;
  }

  return normalized.slice(0, limit);
}

/**
 * Lightweight Trading API `GetMyeBaySelling` check returning ONLY live active
 * ItemIDs, SKUs, and remaining QuantityAvailable (strictly > 0).
 * Used by sales sync to distinguish truly sold-out listings from multi-quantity
 * listings that still have units live on eBay. Returns null if eBay fails.
 */
export async function fetchLiveActiveEbayIds(limit = 2000): Promise<{
  listingIds: Set<string>;
  skus: Set<string>;
  qtyByListingId: Map<string, number>;
  qtyBySku: Map<string, number>;
} | null> {
  if (!isEbayConfigured()) return null;
  try {
    const listingIds = new Set<string>();
    const skus = new Set<string>();
    const qtyByListingId = new Map<string, number>();
    const qtyBySku = new Map<string, number>();
    const entriesPerPage = Math.min(limit, 200);
    const maxPages = Math.max(1, Math.ceil(limit / entriesPerPage));
    let seen = 0;

    for (let page = 1; page <= maxPages; page++) {
      const xml = await ebayTradingRequest(
        "GetMyeBaySelling",
        `<ActiveList>
          <Include>true</Include>
          <Pagination>
            <EntriesPerPage>${entriesPerPage}</EntriesPerPage>
            <PageNumber>${page}</PageNumber>
          </Pagination>
        </ActiveList>
        <OutputSelector>ActiveList.ItemArray.Item.ItemID</OutputSelector>
        <OutputSelector>ActiveList.ItemArray.Item.SKU</OutputSelector>
        <OutputSelector>ActiveList.ItemArray.Item.Quantity</OutputSelector>
        <OutputSelector>ActiveList.ItemArray.Item.QuantityAvailable</OutputSelector>
        <OutputSelector>ActiveList.ItemArray.Item.SellingStatus.QuantitySold</OutputSelector>
        <OutputSelector>ActiveList.PaginationResult</OutputSelector>`
      );

      const activeListBlock = extractXmlTag(xml, "ActiveList") || xml;
      const itemBlocks = extractAllXmlTags(activeListBlock, "Item");
      if (itemBlocks.length === 0) break;

      for (const block of itemBlocks) {
        const itemId = extractXmlTag(block, "ItemID")?.trim();
        if (!itemId) continue;
        const rawSku = extractXmlTag(block, "SKU")?.trim() || "";
        const sellingStatusBlock = extractXmlTag(block, "SellingStatus") || "";
        const rawQtyAvail = extractXmlTag(block, "QuantityAvailable");
        const rawQtyTotal = Number(extractXmlTag(block, "Quantity") || 1) || 1;
        const rawQtySold =
          Number(extractXmlTag(sellingStatusBlock, "QuantitySold") || 0) || 0;
        const computedQtyAvail =
          rawQtyAvail !== null && rawQtyAvail !== "" && Number.isFinite(Number(rawQtyAvail))
            ? Math.floor(Number(rawQtyAvail))
            : Math.floor(rawQtyTotal - rawQtySold);

        if (computedQtyAvail <= 0) continue;

        listingIds.add(itemId);
        qtyByListingId.set(itemId, computedQtyAvail);
        if (rawSku) {
          const skuKey = rawSku.toLowerCase();
          skus.add(skuKey);
          qtyBySku.set(skuKey, computedQtyAvail);
        }
        seen += 1;
      }

      const totalPages =
        Number(
          extractXmlTag(
            extractXmlTag(activeListBlock, "PaginationResult") || "",
            "TotalNumberOfPages"
          ) || 1
        ) || 1;
      if (page >= totalPages || seen >= limit) break;
    }

    return { listingIds, skus, qtyByListingId, qtyBySku };
  } catch (err) {
    console.warn("[ebay] fetchLiveActiveEbayIds warning:", err);
    return null;
  }
}

/**
 * Pulls active eBay listings from BOTH Trading API (Seller Hub / Mobile App,
 * with real WatchCount, HitCount & StartTime) AND Sell Inventory API, merging
 * them without duplicates so 100% of active eBay listings sync cleanly.
 * Also reports `tradingSucceeded` so callers know it is safe to reconcile
 * disappeared/sold listings against the full active catalog.
 */
export async function fetchActiveEbayOffersWithMeta(
  limit = 2000
): Promise<{ offers: NormalizedEbayOffer[]; tradingSucceeded: boolean }> {
  const { webBase } = getEbayBaseUrls();
  const byListingId = new Map<string, NormalizedEbayOffer>();
  const bySku = new Map<string, NormalizedEbayOffer>();
  let tradingError: Error | null = null;
  let tradingSucceeded = false;

  // 1. Primary pull: Trading API GetMyeBaySelling (covers Seller Hub + App + real Watchers/Views)
  try {
    const tradingItems = await fetchActiveTradingListings(limit);
    tradingSucceeded = true;
    for (const item of tradingItems) {
      if (bySku.has(item.sku) && item.externalListingId) {
        item.sku = `${item.sku}-${item.externalListingId.slice(-5)}`;
      }
      if (item.externalListingId) byListingId.set(item.externalListingId, item);
      bySku.set(item.sku, item);
    }
  } catch (err) {
    tradingError = err instanceof Error ? err : new Error(String(err));
    console.warn("[ebay] Trading API GetMyeBaySelling warning:", tradingError.message);
  }

  // 2. Modernized REST pull / enrichment: Sell Inventory API (paginated + parallelized)
  try {
    const allInventoryItems: EbayInventoryItemRecord[] = [];
    const pageLimit = 100;
    for (let offset = 0; offset < limit; offset += pageLimit) {
      const invRes = await ebayRequest<{
        inventoryItems?: EbayInventoryItemRecord[];
        total?: number;
        next?: string;
      }>(`/sell/inventory/v1/inventory_item?limit=${pageLimit}&offset=${offset}`);
      const batch = invRes.inventoryItems ?? [];
      allInventoryItems.push(...batch);
      if (batch.length < pageLimit || (!invRes.next && (invRes.total ?? 0) <= offset + batch.length)) {
        break;
      }
    }

    const offerBatchSize = 6;
    for (let i = 0; i < allInventoryItems.length; i += offerBatchSize) {
      const chunk = allInventoryItems.slice(i, i + offerBatchSize);
      await Promise.all(
        chunk.map(async (inv) => {
          try {
            const offerRes = await ebayRequest<{ offers?: EbayOfferRecord[] }>(
              `/sell/inventory/v1/offer?sku=${encodeURIComponent(inv.sku)}`
            );

            const publishedOffers = (offerRes.offers ?? []).filter(
              (o) =>
                (o.status === "PUBLISHED" || o.listing?.listingStatus === "ACTIVE") &&
                (typeof o.availableQuantity !== "number" || o.availableQuantity > 0)
            );

            for (const offer of publishedOffers) {
              const listingId = offer.listing?.listingId || null;
              const priceVal = Number(offer.pricingSummary?.price?.value || 0);
              const descriptionHtml =
                offer.listingDescription || inv.product?.description || "";
              const weightVal = inv.packageWeightAndSize?.weight?.value ?? null;
              const weightUnit = inv.packageWeightAndSize?.weight?.unit;
              const weightOz =
                weightVal !== null
                  ? weightUnit === "POUND"
                    ? roundCurrency(weightVal * 16)
                    : weightVal
                  : null;
              const offerQty =
                typeof offer.availableQuantity === "number" && offer.availableQuantity >= 1
                  ? Math.floor(offer.availableQuantity)
                  : 1;

              const existing =
                (listingId && byListingId.get(listingId)) || bySku.get(inv.sku);

              if (existing) {
                // Enrich listing with Sell Inventory REST specifics/weight/description
                existing.externalOfferId = offer.offerId;
                if (descriptionHtml) {
                  existing.descriptionHtml = descriptionHtml;
                  existing.descriptionPlain = stripHtmlTags(descriptionHtml);
                }
                if (inv.product?.brand) existing.brand = inv.product.brand;
                if (weightOz !== null) existing.weightOz = weightOz;
                if (inv.product?.aspects) existing.itemSpecifics = inv.product.aspects;
                const invSoldQty = Math.max(0, Math.floor(Number(offer.listing?.soldQuantity || 0)));
                if (offerQty > 1) existing.quantityAvailable = offerQty;
                existing.quantitySold = Math.max(existing.quantitySold ?? 0, invSoldQty);
                existing.quantityTotal = Math.max(
                  existing.quantityTotal ?? 1,
                  existing.quantityAvailable + (existing.quantitySold ?? 0)
                );
                if (
                  existing.imageUrls.length === 0 &&
                  inv.product?.imageUrls?.length
                ) {
                  existing.imageUrls = inv.product.imageUrls;
                }
              } else {
                const invSoldQty = Math.max(0, Math.floor(Number(offer.listing?.soldQuantity || 0)));
                const hasRealOfferStartDate = Boolean(
                  offer.listingStartDate &&
                    !Number.isNaN(Date.parse(offer.listingStartDate))
                );
                const record: NormalizedEbayOffer = {
                  sku: inv.sku,
                  title: inv.product?.title || `SKU ${inv.sku}`,
                  descriptionHtml,
                  descriptionPlain: stripHtmlTags(descriptionHtml),
                  condition: inv.condition || "USED_EXCELLENT",
                  brand: inv.product?.brand || null,
                  categoryHint: offer.categoryId || null,
                  imageUrls: inv.product?.imageUrls ?? [],
                  itemSpecifics: inv.product?.aspects ?? {},
                  externalOfferId: offer.offerId,
                  externalListingId: listingId || offer.offerId,
                  externalUrl: listingId ? `${webBase}/${listingId}` : null,
                  listedPrice: roundCurrency(priceVal),
                  shippingPrice: 0,
                  listedAt: hasRealOfferStartDate
                    ? new Date(Date.parse(offer.listingStartDate!)).toISOString()
                    : new Date().toISOString(),
                  hasRealListedAt: hasRealOfferStartDate,
                  viewsCount: 0,
                  watchersCount: 0,
                  impressionsCount: 0,
                  weightOz,
                  quantityAvailable: offerQty,
                  quantityTotal: offerQty + invSoldQty,
                  quantitySold: invSoldQty,
                };
                if (record.externalListingId) {
                  byListingId.set(record.externalListingId, record);
                }
                bySku.set(record.sku, record);
              }
            }
          } catch {
            // skip individual offer lookup failures
          }
        })
      );
    }
  } catch (invErr) {
    // If both Trading API and Inventory API failed, surface the error
    if (bySku.size === 0) {
      throw tradingError ?? (invErr instanceof Error ? invErr : new Error(String(invErr)));
    }
  }

  return { offers: Array.from(bySku.values()), tradingSucceeded };
}

export async function fetchActiveEbayOffers(
  limit = 2000
): Promise<NormalizedEbayOffer[]> {
  const { offers } = await fetchActiveEbayOffersWithMeta(limit);
  return offers;
}

/**
 * Migrates a legacy Seller Hub / Trading API listing into eBay's Modernized
 * Sell Inventory REST API via `POST /sell/inventory/v1/bulk_migrate_listing`,
 * returning its new REST `offerId` if successful.
 */
async function tryMigrateLegacyListingToInventoryApi(
  listingId: string
): Promise<string | null> {
  const cleanId = listingId.trim();
  if (!/^\d{9,15}$/.test(cleanId)) return null;
  try {
    const res = await ebayRequest<{
      responses?: Array<{
        statusCode?: number;
        listingId?: string;
        inventoryItems?: Array<{ sku?: string; offerId?: string }>;
      }>;
    }>("/sell/inventory/v1/bulk_migrate_listing", {
      method: "POST",
      body: JSON.stringify({
        requests: [{ listingId: cleanId }],
      }),
    });
    const first = res.responses?.[0];
    if (
      first &&
      first.statusCode === 200 &&
      first.inventoryItems?.[0]?.offerId
    ) {
      return first.inventoryItems[0].offerId;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Resolves an eBay Sell Inventory API offerId.
 * Checks both raw SKU and REST-sanitized SKU, and automatically migrates legacy
 * Seller Hub listings via `bulk_migrate_listing` so price drops, delists, and
 * relists run on Modernized REST APIs with zero Trading API calls!
 */
async function resolveInventoryOfferId(
  offerOrListingId: string,
  sku?: string
): Promise<string | null> {
  const candidateSkus: string[] = [];
  if (sku && !sku.startsWith("EBAY-")) {
    candidateSkus.push(sku);
    const sanitized = sku.replace(/[^a-zA-Z0-9._ -]/g, "-").slice(0, 50);
    if (sanitized && sanitized !== sku) {
      candidateSkus.push(sanitized);
    }
  }

  const trimmedTargetId = offerOrListingId.trim();

  for (const candSku of candidateSkus) {
    try {
      const res = await ebayRequest<{ offers?: EbayOfferRecord[] }>(
        `/sell/inventory/v1/offer?sku=${encodeURIComponent(candSku)}`
      );
      const exactMatch = (res.offers ?? []).find(
        (o) =>
          o.offerId === trimmedTargetId ||
          o.listing?.listingId === trimmedTargetId
      );
      if (exactMatch?.offerId) return exactMatch.offerId;
      // Only allow status-based fallback when no specific listing/offer ID was provided;
      // otherwise we risk withdrawing/modifying a DIFFERENT live listing that shares a SKU.
      if (!trimmedTargetId) {
        const pubMatch = (res.offers ?? []).find(
          (o) =>
            o.status === "PUBLISHED" || o.listing?.listingStatus === "ACTIVE"
        );
        if (pubMatch?.offerId) return pubMatch.offerId;
      }
    } catch {
      // Try next SKU or migration
    }
  }

  // Auto-migrate legacy 12-digit Seller Hub listing into Sell Inventory REST API!
  if (/^\d{9,15}$/.test(offerOrListingId.trim())) {
    const migratedOfferId = await tryMigrateLegacyListingToInventoryApi(
      offerOrListingId.trim()
    );
    if (migratedOfferId) return migratedOfferId;
  }

  return null;
}

interface BestOfferPlan {
  autoAcceptToSet: number | null;
  minOfferToSet: number | null;
  deleteAutoAccept: boolean;
  deleteMinOffer: boolean;
  listingDetailsXml: string;
  deletedFieldsXml: string;
  note: string | null;
}

function isBestOfferUnavailableError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err || "");
  return /best\s*offer[^.\n]*(unavailable|disabled|not\s*(available|supported|allowed|applicable)|cannot\s*be\s*(enabled|used))|21915292|219026/i.test(
    msg
  );
}

function isBestOfferThresholdError(err: unknown): boolean {
  if (isBestOfferUnavailableError(err)) return false;
  const msg = err instanceof Error ? err.message : String(err || "");
  return /best\s*offer|auto[- ]?accept|minimum.*offer|auto[- ]?decline|2191660[3456]/i.test(
    msg
  );
}

function parseIncompatibleAspectPairError(err: unknown): {
  badValue: string;
  targetAspect: string;
  driverAspect: string;
  driverValue: string;
} | null {
  const msg = err instanceof Error ? err.message : String(err || "");
  const m = msg.match(
    /"([^"]+)"\s+is\s+not\s+a\s+valid\s+(?:value\s+for\s+)?(.+?)\s+for\s+(?:the\s+)?(.+?)\s+"([^"]+)"\./i
  );
  if (!m) return null;
  return {
    badValue: m[1].trim(),
    targetAspect: m[2].trim(),
    driverAspect: m[3].trim(),
    driverValue: m[4].trim(),
  };
}

function parseInvalidItemSpecificError(
  err: unknown
): { badValue: string; aspectName: string } | null {
  if (parseIncompatibleAspectPairError(err)) return null;
  const msg = err instanceof Error ? err.message : String(err || "");
  const m = msg.match(
    /"([^"]+)"\s+is\s+not\s+a\s+valid\s+value\s+for\s+([^.]+?)\./i
  );
  if (!m) return null;
  return {
    badValue: m[1].trim(),
    aspectName: m[2].trim(),
  };
}

function buildItemSpecificsXml(
  specsMap: Map<string, { name: string; values: string[] }>
): string {
  const nvlXml = [...specsMap.values()]
    .filter((entry) => entry.name.trim() && entry.values.length > 0)
    .slice(0, 35)
    .map(
      (entry) => `      <NameValueList>
        <Name>${escapeXml(entry.name.trim().slice(0, 40))}</Name>
        ${entry.values
          .slice(0, 5)
          .map((v) => `<Value>${escapeXml(v.trim().slice(0, 65))}</Value>`)
          .join("\n        ")}
      </NameValueList>`
    )
    .join("\n");
  return nvlXml ? `<ItemSpecifics>\n${nvlXml}\n    </ItemSpecifics>` : "";
}

export interface EbayTaxonomyAspect {
  localizedAspectName?: string;
  aspectConstraint?: {
    aspectRequired?: boolean;
    aspectMode?: string; // "FREE_TEXT" | "SELECTION_ONLY"
    aspectDataType?: string;
    aspectMaxLength?: number;
    itemToAspectCardinality?: string; // "SINGLE" | "MULTI"
    aspectUsage?: string;
  };
  aspectValues?: Array<{
    localizedValue?: string;
    valueConstraints?: Array<{
      applicableForLocalizedAspectName?: string;
      applicableForLocalizedAspectValues?: string[];
    }>;
  }>;
}

const categoryAspectsCache = new Map<
  string,
  { aspects: EbayTaxonomyAspect[]; expiresAtMs: number }
>();

export async function fetchEbayCategoryAspects(
  categoryId: string,
  siteId = "0"
): Promise<EbayTaxonomyAspect[]> {
  if (!categoryId || !/^\d+$/.test(categoryId)) return [];
  const treeId = siteId === "100" ? "100" : "0";
  const cacheKey = `${treeId}:${categoryId}`;
  const cached = categoryAspectsCache.get(cacheKey);
  if (cached && Date.now() < cached.expiresAtMs) {
    return cached.aspects;
  }

  const path = `/commerce/taxonomy/v1/category_tree/${treeId}/get_item_aspects_for_category?category_id=${encodeURIComponent(
    categoryId
  )}`;

  const saveCache = (aspects: EbayTaxonomyAspect[]) => {
    if (aspects.length === 0) return aspects;
    if (categoryAspectsCache.size > 200) {
      const oldestKey = categoryAspectsCache.keys().next().value;
      if (oldestKey) categoryAspectsCache.delete(oldestKey);
    }
    categoryAspectsCache.set(cacheKey, {
      aspects,
      expiresAtMs: Date.now() + 6 * 60 * 60 * 1000,
    });
    return aspects;
  };

  // Primary: Application OAuth token (Taxonomy API is public application-scoped)
  try {
    const { apiBase } = getEbayBaseUrls();
    const url = `${apiBase}${path}`;
    const send = async (forceRefresh: boolean) => {
      const token = await getEbayAppAccessToken(forceRefresh);
      return fetch(url, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
          "Content-Language": "en-US",
        },
        cache: "no-store",
      });
    };
    let res = await send(false);
    if (res.status === 401) {
      res = await send(true);
    }
    if (res.ok) {
      const data = (await res.json()) as { aspects?: EbayTaxonomyAspect[] };
      return saveCache(Array.isArray(data.aspects) ? data.aspects : []);
    }
  } catch {
    // Fall back to user-scoped ebayRequest below
  }

  try {
    const data = await ebayRequest<{ aspects?: EbayTaxonomyAspect[] }>(path);
    return saveCache(Array.isArray(data.aspects) ? data.aspects : []);
  } catch (err) {
    console.warn(
      `[ebay] Taxonomy get_item_aspects_for_category(${categoryId}) warning:`,
      err
    );
    return [];
  }
}

async function fetchEbayCategoryAspectOptions(
  categoryId: string,
  aspectName: string,
  siteId = "0"
): Promise<{ required: boolean; values: string[] } | null> {
  const aspects = await fetchEbayCategoryAspects(categoryId, siteId);
  const target = aspectName.trim().toLowerCase();
  const matched = aspects.find(
    (a) => a.localizedAspectName?.trim().toLowerCase() === target
  );
  if (!matched) return null;
  const values = (matched.aspectValues || [])
    .map((v) => v.localizedValue?.trim() || "")
    .filter(Boolean);
  return {
    required: Boolean(matched.aspectConstraint?.aspectRequired),
    values,
  };
}

async function resolveCompatibleEbayDependentAspect(params: {
  categoryId: string | null | undefined;
  targetAspect: string;
  badValue: string;
  driverAspect: string;
  driverValue: string;
  siteId?: string;
}): Promise<
  | { action: "replace"; value: string; sampleOptions: string[] }
  | { action: "remove"; sampleOptions: string[] }
  | { action: "unmatched"; sampleOptions: string[] }
> {
  const {
    categoryId,
    targetAspect,
    badValue,
    driverAspect,
    driverValue,
    siteId = "0",
  } = params;

  const targetLower = targetAspect.trim().toLowerCase();
  const driverLower = driverAspect.trim().toLowerCase();
  const driverValLower = driverValue.trim().toLowerCase();
  const badLower = badValue.trim().toLowerCase();

  const aspects = categoryId
    ? await fetchEbayCategoryAspects(categoryId, siteId)
    : [];
  const targetMeta = aspects.find(
    (a) => a.localizedAspectName?.trim().toLowerCase() === targetLower
  );
  const driverMeta = aspects.find(
    (a) => a.localizedAspectName?.trim().toLowerCase() === driverLower
  );

  const compatible: string[] = [];

  // 1. Forward constraint lookup: driverAspect (e.g. Size = "5") -> applicable targetAspect (e.g. Size Type = ["Juniors"])
  if (driverMeta?.aspectValues) {
    const driverValEntry = driverMeta.aspectValues.find(
      (v) => v.localizedValue?.trim().toLowerCase() === driverValLower
    );
    for (const vc of driverValEntry?.valueConstraints || []) {
      if (
        vc.applicableForLocalizedAspectName?.trim().toLowerCase() === targetLower
      ) {
        for (const allowed of vc.applicableForLocalizedAspectValues || []) {
          const clean = allowed.trim();
          if (clean && !compatible.includes(clean)) compatible.push(clean);
        }
      }
    }
  }

  // 2. Reverse constraint lookup: targetAspect values whose valueConstraints list driverValue
  if (compatible.length === 0 && targetMeta?.aspectValues) {
    for (const tv of targetMeta.aspectValues) {
      const valName = tv.localizedValue?.trim();
      if (!valName) continue;
      const matchesDriver = (tv.valueConstraints || []).some(
        (vc) =>
          vc.applicableForLocalizedAspectName?.trim().toLowerCase() ===
            driverLower &&
          (vc.applicableForLocalizedAspectValues || []).some(
            (dv) => dv.trim().toLowerCase() === driverValLower
          )
      );
      if (matchesDriver && !compatible.includes(valName)) {
        compatible.push(valName);
      }
    }
  }

  const usable = compatible.filter((v) => v.toLowerCase() !== badLower);
  if (usable.length > 0) {
    return { action: "replace", value: usable[0], sampleOptions: usable.slice(0, 12) };
  }

  // 3. Deterministic eBay clothing Size -> Size Type fallback
  if (targetLower === "size type" && driverLower === "size") {
    const cleanDriver = driverValue.trim().toUpperCase();
    let inferred: string | null = null;
    if (/^\d+$/.test(cleanDriver)) {
      const n = Number(cleanDriver);
      if (n % 2 === 1 && n >= 1 && n <= 21) {
        inferred = "Juniors";
      } else if (n % 2 === 0 && n >= 14 && n <= 32) {
        inferred = badLower === "regular" ? "Plus" : "Regular";
      } else if (n % 2 === 0 && n >= 0 && n <= 14) {
        inferred = "Regular";
      }
    } else if (/^(\d+P|X{0,2}[SML]P)$/i.test(cleanDriver)) {
      inferred = "Petite";
    } else if (/^([1-6]X|\d+W)$/i.test(cleanDriver)) {
      inferred = "Plus";
    } else if (/^(X{0,3}[ML]T|\d+T)$/i.test(cleanDriver) && !/^[2-5]T$/i.test(cleanDriver)) {
      inferred = "Tall";
    }
    if (inferred && inferred.toLowerCase() !== badLower) {
      return { action: "replace", value: inferred, sampleOptions: [inferred] };
    }
  }

  const targetOptions = (targetMeta?.aspectValues || [])
    .map((v) => v.localizedValue?.trim() || "")
    .filter(Boolean)
    .slice(0, 12);

  if (targetMeta && !targetMeta.aspectConstraint?.aspectRequired) {
    return { action: "remove", sampleOptions: targetOptions };
  }

  return { action: "unmatched", sampleOptions: targetOptions };
}

function pickBestEbayAspectValue(
  badValue: string,
  allowedValues: string[]
): string | null {
  if (allowedValues.length === 0) return null;
  const clean = badValue.trim();
  const lower = clean.toLowerCase();
  const compact = (s: string) => s.toLowerCase().replace(/[^a-z0-9.]/g, "");

  const byLower = new Map<string, string>();
  const byCompact = new Map<string, string>();
  for (const val of allowedValues) {
    const l = val.toLowerCase();
    if (!byLower.has(l)) byLower.set(l, val);
    const c = compact(val);
    if (c && !byCompact.has(c)) byCompact.set(c, val);
  }

  // 1. Exact case-insensitive or compact alphanumeric match
  if (byLower.has(lower)) return byLower.get(lower)!;
  if (byCompact.has(compact(clean))) return byCompact.get(compact(clean))!;

  // 2. Common size / abbreviation aliases (including North American bilingual English/French/Spanish tags like S/P, L/G, XL/TG)
  const aliasGroups: string[][] = [
    ["xxs", "2xs", "xx-small", "extra extra small", "xxs/ttp"],
    ["xs", "x-small", "extra small", "xs/tp", "tp"],
    ["s", "sm", "small", "s/p", "s/ch"],
    ["m", "med", "medium", "m/m", "regular"],
    ["l", "lg", "lrg", "large", "l/g"],
    ["xl", "x-large", "extra large", "xl/tg", "xl/eg", "tg"],
    ["2xl", "xxl", "2x", "xx-large", "extra extra large", "2xl/ttg", "xxl/ttg", "2xl/2tg", "ttg"],
    ["3xl", "xxxl", "3x", "xxx-large", "3xl/tttg", "3xl/3tg"],
    ["4xl", "xxxxl", "4x", "4xl/4tg"],
    ["os", "osfa", "one size", "one size fits all", "one size fits most"],
    ["nb", "newborn"],
  ];
  for (const group of aliasGroups) {
    if (group.includes(lower) || group.includes(compact(clean))) {
      for (const cand of group) {
        if (byLower.has(cand)) return byLower.get(cand)!;
        if (byCompact.has(compact(cand))) return byCompact.get(compact(cand))!;
      }
    }
  }

  // 3. Baby / infant month sizing (e.g. "2M" -> "2 Months" or "0-3 Months" when category uses month buckets)
  const monthMatch = clean.match(/^(\d+(?:\.\d+)?)\s*m(?:o|os|onths?)?$/i);
  if (monthMatch) {
    const n = Number(monthMatch[1]);
    for (const cand of [
      `${monthMatch[1]} months`,
      `${monthMatch[1]} month`,
      `${monthMatch[1]} mo`,
      `${monthMatch[1]}m`,
    ]) {
      if (byLower.has(cand)) return byLower.get(cand)!;
      if (byCompact.has(compact(cand))) return byCompact.get(compact(cand))!;
    }
    // Narrowest matching month range (e.g. "0-3 Months" for 2M)
    let bestRange: { val: string; span: number } | null = null;
    for (const val of allowedValues) {
      const rm = val.match(/^(\d+)\s*[-–to]+\s*(\d+)\s*months?$/i);
      if (!rm) continue;
      const lo = Number(rm[1]);
      const hi = Number(rm[2]);
      if (n >= lo && n <= hi) {
        const span = hi - lo;
        if (!bestRange || span < bestRange.span) {
          bestRange = { val, span };
        }
      }
    }
    if (bestRange) return bestRange.val;
  }

  // 4. Numeric + fit/width/length suffix (e.g. "2M" -> "2 Medium", "2 Regular", "2"; "8.5W" -> "8.5"; "10P" -> "10P" / "10")
  const numSuffix = clean.match(/^(\d+(?:\.\d+)?)\s*([a-z]+)$/i);
  if (numSuffix) {
    const num = numSuffix[1];
    const suf = numSuffix[2].toLowerCase();
    const suffixExpansions: Record<string, string[]> = {
      m: ["medium", "regular", "med", "m"],
      r: ["regular", "reg", "r"],
      p: ["petite", "p"],
      t: ["tall", "t"],
      w: ["wide", "women's", "w"],
      l: ["long", "l"],
      s: ["short", "s"],
      d: ["medium", "d"],
      b: ["medium", "b"],
      n: ["narrow", "n"],
    };
    const expanded = suffixExpansions[suf] || [suf];
    for (const exp of expanded) {
      for (const cand of [`${num} ${exp}`, `${num}${exp}`, `size ${num} ${exp}`]) {
        if (byLower.has(cand)) return byLower.get(cand)!;
        if (byCompact.has(compact(cand))) return byCompact.get(compact(cand))!;
      }
    }
    for (const cand of [num, `size ${num}`, `us ${num}`, `${num} us`]) {
      if (byLower.has(cand)) return byLower.get(cand)!;
      if (byCompact.has(compact(cand))) return byCompact.get(compact(cand))!;
    }
  }

  // 5. Prefix-stripped sizes (e.g. "US 8" -> "8", "Size 2" -> "2")
  const prefixStrip = clean.match(/^(?:us|size|sz|eu|uk)\s*[:#-]?\s*([a-z0-9.]+)$/i);
  if (prefixStrip) {
    const bare = prefixStrip[1].toLowerCase();
    if (byLower.has(bare)) return byLower.get(bare)!;
    if (byCompact.has(compact(bare))) return byCompact.get(compact(bare))!;
  }

  // 6. Slash / dual sizes (e.g. "3/4" -> "3" or "4", "S/M" -> "S" or "M", "10/12" -> "10")
  const dualMatch = clean.match(/^([a-z0-9.]+)\s*[/-]\s*([a-z0-9.]+)$/i);
  if (dualMatch) {
    for (const part of [dualMatch[1], dualMatch[2]]) {
      const pLower = part.toLowerCase();
      if (byLower.has(pLower)) return byLower.get(pLower)!;
      if (byCompact.has(compact(pLower))) return byCompact.get(compact(pLower))!;
    }
  }

  // 7. Jeans / pants waist x inseam (e.g. "32x30" -> "32 in" / "32") & inch unit variants
  const waistInseam = clean.match(/^(\d{2})\s*[x×]\s*(\d{2})$/i);
  if (waistInseam) {
    for (const cand of [`${waistInseam[1]} in`, waistInseam[1]]) {
      if (byLower.has(cand)) return byLower.get(cand)!;
    }
  }
  const numOnly = clean.match(/^(\d+(?:\.\d+)?)\s*(?:in|inch|inches|")?$/i);
  if (numOnly) {
    for (const cand of [numOnly[1], `${numOnly[1]} in`, `${numOnly[1]}"`]) {
      if (byLower.has(cand)) return byLower.get(cand)!;
    }
  }

  // 8. Standard eBay color synonyms (e.g. "Navy Blue" -> "Blue", "Burgundy" -> "Red", "Tan" -> "Beige")
  const colorSynonyms: Array<{ test: RegExp; targets: string[] }> = [
    {
      test: /\b(navy|royal|cobalt|sky|baby\s*blue|light\s*blue|dark\s*blue|indigo|denim|cerulean|periwinkle|slate\s*blue|teal|turquoise|aqua)\b/i,
      targets: ["blue", "navy"],
    },
    {
      test: /\b(burgundy|maroon|wine|crimson|scarlet|brick|garnet|ruby|cherry|coral)\b/i,
      targets: ["red", "burgundy"],
    },
    {
      test: /\b(hot\s*pink|blush|rose|magenta|fuchsia|mauve|salmon|dusty\s*pink)\b/i,
      targets: ["pink"],
    },
    {
      test: /\b(cream|off[\s-]?white|eggshell|ecru|pearl|alabaster|bone|champagne)\b/i,
      targets: ["ivory", "beige", "white"],
    },
    {
      test: /\b(tan|khaki|camel|taupe|sand|nude|oatmeal|stone|buff|wheat)\b/i,
      targets: ["beige", "brown"],
    },
    {
      test: /\b(charcoal|slate|heather\s*gr[ae]y|light\s*gr[ae]y|dark\s*gr[ae]y|grey|gray|ash|pewter)\b/i,
      targets: ["gray", "grey", "silver"],
    },
    {
      test: /\b(olive|sage|emerald|forest|mint|lime|hunter|kelly|moss|jade|army|khaki\s*green|seafoam)\b/i,
      targets: ["green"],
    },
    {
      test: /\b(mustard|lemon|canary|ochre|amber|sunflower|butter)\b/i,
      targets: ["yellow", "gold"],
    },
    {
      test: /\b(lavender|lilac|plum|violet|eggplant|aubergine|orchid|amethyst|grape)\b/i,
      targets: ["purple"],
    },
    {
      test: /\b(espresso|chocolate|cognac|mahogany|chestnut|rust|copper|bronze|mocha|cinnamon|walnut)\b/i,
      targets: ["brown"],
    },
    {
      test: /\b(multi[\s-]?colou?r|multi|rainbow|floral|tie[\s-]?dye|camo|camouflage|plaid|checkered)\b/i,
      targets: ["multicolor", "multi-color"],
    },
    {
      test: /\b(peach|apricot|tangerine|burnt\s*orange|terracotta)\b/i,
      targets: ["orange"],
    },
    {
      test: /\b(jet\s*black|ebony|onyx|noir)\b/i,
      targets: ["black"],
    },
  ];
  for (const rule of colorSynonyms) {
    if (rule.test.test(clean)) {
      for (const t of rule.targets) {
        if (byLower.has(t)) return byLower.get(t)!;
      }
    }
  }

  // 9. Standard eBay Department synonyms
  const deptGroups: string[][] = [
    ["women", "womens", "women's", "woman", "ladies", "female", "juniors", "junior"],
    ["men", "mens", "men's", "man", "male"],
    ["unisex adults", "unisex", "adults", "adult"],
    ["unisex kids", "kids", "youth", "children", "child"],
    ["unisex baby & toddler", "baby & toddler", "baby", "infant", "toddler"],
    ["girls", "girl", "girl's"],
    ["boys", "boy", "boy's"],
  ];
  for (const grp of deptGroups) {
    if (grp.includes(lower)) {
      for (const cand of grp) {
        if (byLower.has(cand)) return byLower.get(cand)!;
      }
    }
  }

  // 10. Clean "&" / "and" / hyphen / word-subset match for multi-word eBay standard labels
  // (e.g. "Fit and Flare" -> "Fit & Flare", "A Line" -> "A-Line", "Knee-Length" -> "Knee Length")
  const normWords = (s: string) =>
    s
      .toLowerCase()
      .replace(/&/g, " and ")
      .replace(/[^a-z0-9]+/g, " ")
      .trim()
      .split(/\s+/)
      .filter(Boolean);
  const inputWords = normWords(clean);
  if (inputWords.length > 0) {
    const inputJoined = inputWords.join(" ");
    for (const val of allowedValues) {
      if (normWords(val).join(" ") === inputJoined) return val;
    }
    // Check if an allowed value's words are all contained in the input (longest match first)
    const sortedAllowed = [...allowedValues].sort((a, b) => b.length - a.length);
    for (const val of sortedAllowed) {
      const vw = normWords(val);
      if (vw.length === 0) continue;
      if (vw.every((w) => inputWords.includes(w))) {
        return val;
      }
    }
  }

  return null;
}

async function resolveValidEbayAspectReplacement(params: {
  categoryId: string | null | undefined;
  aspectName: string;
  badValue: string;
  siteId?: string;
}): Promise<
  | { action: "replace"; value: string; sampleOptions: string[] }
  | { action: "remove"; sampleOptions: string[] }
  | { action: "unmatched"; sampleOptions: string[] }
> {
  const { categoryId, aspectName, badValue, siteId = "0" } = params;
  const aspectInfo = categoryId
    ? await fetchEbayCategoryAspectOptions(categoryId, aspectName, siteId)
    : null;
  const allowedValues = aspectInfo?.values || [];
  const sampleOptions = allowedValues.slice(0, 12);

  if (allowedValues.length > 0) {
    const matched = pickBestEbayAspectValue(badValue, allowedValues);
    if (matched && matched.toLowerCase() !== badValue.trim().toLowerCase()) {
      return { action: "replace", value: matched, sampleOptions };
    }
    if (aspectInfo && !aspectInfo.required) {
      return { action: "remove", sampleOptions };
    }
    return { action: "unmatched", sampleOptions };
  }

  // Fallback when Taxonomy API didn't return options for this category:
  // strip single trailing width/fit letter from numeric size (e.g. "2M" -> "2", "8.5W" -> "8.5")
  const numFit = badValue.trim().match(/^(\d+(?:\.\d+)?)\s*[mwrdbnlps]$/i);
  if (numFit) {
    return { action: "replace", value: numFit[1], sampleOptions: [] };
  }

  return { action: "unmatched", sampleOptions: [] };
}

/**
 * Strips retail prices ($ / MSRP), return/shipping policy remarks, and promo
 * fluff from `conditionDescription` so eBay's `SPx_ItemConditionField_IrrelventTerms`
 * (error 25019) never rejects a listing.
 */
export function sanitizeConditionDescriptionForEbay(
  raw: string | null | undefined
): string {
  const text = (raw || "").trim();
  if (!text) return "";

  const sentences = text
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const kept: string[] = [];
  for (const s of sentences) {
    // Drop sentences that mention returns, refunds, shipping, promos, or URLs
    if (
      /\b(no\s+returns?|returns?\s+accepted|return\s+policy|refund|free\s+shipping|fast\s+shipping|ships?\s+fast|check\s+out\s+my\s+store|bundle\s+and\s+save|https?:\/\/|www\.)\b/i.test(
        s
      )
    ) {
      continue;
    }
    // Strip inline price/MSRP fragments like "(MSRP $49.90)" or "retails for $88"
    const cleaned = s
      .replace(
        /\(?\b(?:msrp|retail(?:s\s+for)?|orig(?:inal(?:ly)?)?|price|value|tag(?:ged)?\s+at)\s*[:=]?\s*\$?\d+(?:[.,]\d{1,2})?\)?/gi,
        ""
      )
      .replace(/\$\d+(?:[.,]\d{1,2})?/g, "")
      .replace(/\s{2,}/g, " ")
      .replace(/\s+([.,;!?])/g, "$1")
      .trim();
    if (cleaned.length >= 4) {
      kept.push(cleaned);
    }
  }

  return kept.join(" ").trim().slice(0, 1000);
}

function cleanEbayErrorText(raw: string): string {
  return raw
    .replace(/<[^>]+>/g, " ")
    .replace(/&ldquo;|&rdquo;|&quot;/gi, '"')
    .replace(/&lsquo;|&rsquo;|&#39;|&apos;/gi, "'")
    .replace(/&gt;/gi, ">")
    .replace(/&lt;/gi, "<")
    .replace(/&amp;/gi, "&")
    .replace(/&nbsp;/gi, " ")
    .replace(/\(e\d+-\d+[a-z]?\)/gi, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Parses raw eBay Sell Inventory REST JSON error payloads into concise,
 * human-readable actionable text instead of raw JSON/HTML blobs.
 */
export function formatFriendlyEbayError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err || "eBay publish failed");
  const jsonStart = raw.indexOf("{");
  if (jsonStart === -1) return cleanEbayErrorText(raw);

  try {
    const parsed = JSON.parse(raw.slice(jsonStart)) as {
      errors?: Array<{
        errorId?: number;
        message?: string;
        longMessage?: string;
        parameters?: Array<{ name?: string; value?: string }>;
      }>;
    };
    const first = parsed.errors?.[0];
    if (!first) return cleanEbayErrorText(raw);

    const code = first.errorId ? `eBay Error ${first.errorId}` : "eBay Error";
    const baseMsg = cleanEbayErrorText(first.longMessage || first.message || "");
    const seen = new Set<string>();
    const paramDetails: string[] = [];
    for (const p of first.parameters || []) {
      const cleaned = cleanEbayErrorText(p.value || "");
      if (
        cleaned.length <= 6 ||
        /^\d+$/.test(cleaned) ||
        /^LP_[A-Za-z0-9_]+$/i.test(cleaned)
      ) {
        continue;
      }
      const norm = cleaned.toLowerCase();
      if (seen.has(norm)) continue;
      // Skip shorter duplicates already contained inside a previously added detail
      if (paramDetails.some((d) => d.toLowerCase().includes(norm))) continue;
      seen.add(norm);
      paramDetails.push(cleaned);
    }

    const detailStr =
      paramDetails.length > 0 ? ` Details: ${paramDetails.join(" ")}` : "";
    return `${code}: ${baseMsg}${detailStr}`.trim();
  } catch {
    return cleanEbayErrorText(raw);
  }
}

/**
 * Deterministic inference for clothing `Size Type` from `Size` + listing `title`
 * (used both as a tie-breaker when multiple Size Types are allowed by eBay Taxonomy
 * and as a fallback if Taxonomy omits `valueConstraints`).
 */
function inferClothingSizeType(
  sizeVal: string,
  title: string,
  allowedSizeTypes: string[]
): string | null {
  const s = sizeVal.trim().toUpperCase();
  const t = title.toLowerCase();
  const pickAllowed = (preferred: string[]): string | null => {
    if (allowedSizeTypes.length === 0) return preferred[0] || null;
    for (const p of preferred) {
      const hit = allowedSizeTypes.find(
        (a) => a.toLowerCase() === p.toLowerCase()
      );
      if (hit) return hit;
    }
    return null;
  };

  // 1. Explicit size notation overrides everything
  if (/^(\d+P|X{0,2}[SML]P|P[SML]|PP)$/i.test(s)) {
    return pickAllowed(["Petite"]);
  }
  if (/^([1-6]X|\d+W|XXL\s*PLUS)$/i.test(s)) {
    return pickAllowed(["Plus", "Big & Tall"]);
  }
  if (/^(X{0,4}[ML]T|\d+T)$/i.test(s) && !/^[2-5]T$/i.test(s)) {
    return pickAllowed(["Tall", "Big & Tall"]);
  }
  // Odd integer women's sizes 1, 3, 5, 7, 9, 11, 13, 15, 17, 19, 21 are strictly Juniors on eBay!
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    if (n % 2 === 1 && n >= 1 && n <= 21) {
      return pickAllowed(["Juniors"]);
    }
    if (n % 2 === 0 && n >= 16 && n <= 32) {
      return pickAllowed(["Plus", "Regular"]);
    }
  }

  // 2. Explicit title hints (e.g. "B. Darlin Juniors", "Petite", "Maternity", "Plus Size")
  if (/\bmaternity\b/i.test(t)) return pickAllowed(["Maternity"]);
  if (/\bjuniors?\b/i.test(t)) return pickAllowed(["Juniors"]);
  if (/\bpetite\b/i.test(t)) return pickAllowed(["Petite"]);
  if (/\bplus\s*size\b|\bplus\b/i.test(t)) return pickAllowed(["Plus"]);
  if (/\bbig\s*(?:&|and)\s*tall\b/i.test(t)) return pickAllowed(["Big & Tall", "Tall"]);
  if (/\btall\b/i.test(t)) return pickAllowed(["Tall", "Big & Tall"]);

  return pickAllowed(["Regular"]);
}

const INVALID_SIZE_PLACEHOLDER_RE =
  /^(?:see\s+(?:measurements?|photos?|pictures?|description|pics?)|check\s+(?:measurements?|photos?)|unmarked|no\s+tag|missing\s+tag|not\s+tagged|not\s+specified|unknown|varies|custom|other|read\s+description|n\/?a|none|-)$/i;

/**
 * Extracts a standard eBay garment Size from listing title/description text
 * when AI or a draft provided a non-standard placeholder like "See Measurements"
 * or a bilingual tag like "S/P", "L/G", "XL/TG".
 */
function extractStandardSizeFromText(
  corpus: string,
  deptHint: string,
  allowedValues: string[]
): string | null {
  if (!corpus.trim()) return null;

  const tryMap = (raw: string): string | null => {
    if (allowedValues.length === 0) return raw;
    return pickBestEbayAspectValue(raw, allowedValues);
  };

  // 1. Bilingual North American tags (S/P, L/G, XL/TG, XS/TP, M/M, XXL/TTG, 2XL/TTG)
  const bilingualPatterns: Array<{ re: RegExp; size: string }> = [
    { re: /\b(?:xxs\/ttp)\b/i, size: "XXS" },
    { re: /\b(?:xs\/tp)\b/i, size: "XS" },
    { re: /\b(?:s\/p|s\/ch)\b/i, size: "S" },
    { re: /\b(?:m\/m)\b/i, size: "M" },
    { re: /\b(?:l\/g)\b/i, size: "L" },
    { re: /\b(?:xl\/tg|xl\/eg)\b/i, size: "XL" },
    { re: /\b(?:2xl\/ttg|xxl\/ttg|2xl\/2tg)\b/i, size: "2XL" },
    { re: /\b(?:3xl\/tttg|3xl\/3tg)\b/i, size: "3XL" },
  ];
  for (const bp of bilingualPatterns) {
    if (bp.re.test(corpus)) {
      const hit = tryMap(bp.size);
      if (hit) return hit;
    }
  }

  // 2. Explicit size mentions ("Size S", "Sz M", "Size: Large", "Size 3/4", "Size 10")
  const explicitMatch = corpus.match(
    /\b(?:size|sz)\s*[:#-]?\s*(xxs|xs|small|sm|s|medium|med|m|large|lg|l|x-?large|xl|2xl|xxl|3xl|xxxl|4xl|one\s+size|\d{1,2}(?:\/\d{1,2})?[pwlt]?)\b/i
  );
  if (explicitMatch?.[1]) {
    const hit = tryMap(explicitMatch[1]);
    if (hit) return hit;
  }

  // 3. Standalone unmistakable size words in title/description
  const wordMatch = corpus.match(
    /\b(x-?small|small|medium|large|x-?large|xx-?large|2xl|xxl|3xl|xxxl|4xl|xs|xl)\b/i
  );
  if (wordMatch?.[1]) {
    const hit = tryMap(wordMatch[1]);
    if (hit) return hit;
  }

  // 4. Estimate standard letter size from pit-to-pit / chest measurement when tag is truly missing
  const pitMatch =
    corpus.match(/(\d{2}(?:\.\d+)?)\s*(?:"|in\.?|inches?)?\s*(?:pit[\s-]?to[\s-]?pit|p2p|armpit[\s-]?to[\s-]?armpit|chest\s+flat)/i) ||
    corpus.match(/(?:pit[\s-]?to[\s-]?pit|p2p|armpit[\s-]?to[\s-]?armpit)\s*[:=~-]?\s*(?:approx\.?\s*)?(\d{2}(?:\.\d+)?)/i);
  if (pitMatch?.[1]) {
    const pit = Number(pitMatch[1]);
    if (Number.isFinite(pit) && pit >= 14 && pit <= 34) {
      const isWomen = /\b(women|womens|women's|ladies|juniors|dress|blouse)\b/i.test(
        `${deptHint} ${corpus}`
      );
      let est = "M";
      if (isWomen) {
        if (pit < 17) est = "XS";
        else if (pit < 19) est = "S";
        else if (pit < 21) est = "M";
        else if (pit < 23) est = "L";
        else if (pit < 25) est = "XL";
        else est = "2XL";
      } else {
        if (pit < 18.5) est = "XS";
        else if (pit < 20.5) est = "S";
        else if (pit < 22.5) est = "M";
        else if (pit < 24.5) est = "L";
        else if (pit < 26.5) est = "XL";
        else if (pit < 28.5) est = "2XL";
        else est = "3XL";
      }
      const hit = tryMap(est);
      if (hit) return hit;
    }
  }

  return null;
}

/**
 * Extracts standard eBay Inseam (e.g. "30 in", "32 in") from title/description/Size
 * (supports "Inseam: 31\"", "31\" inseam", "34x30", "W34 L30", etc.).
 */
function extractInseamFromText(
  corpus: string,
  sizeSpecVal: string,
  allowedValues: string[]
): string | null {
  const formatHit = (rawNum: string): string | null => {
    const n = Number(rawNum);
    if (!Number.isFinite(n) || n < 20 || n > 40) return null;
    const rounded = Number.isInteger(n) ? String(n) : String(Math.round(n));
    const exactStr = String(n);
    if (allowedValues.length > 0) {
      for (const cand of [
        `${exactStr} in`,
        `${rounded} in`,
        exactStr,
        rounded,
        `${rounded}"`,
      ]) {
        const hit = pickBestEbayAspectValue(cand, allowedValues);
        if (hit) return hit;
      }
      // Closest allowed numeric inseam
      let best: { val: string; diff: number } | null = null;
      for (const av of allowedValues) {
        const m = av.match(/^(\d+(?:\.\d+)?)\s*(?:in|")?$/i);
        if (!m) continue;
        const diff = Math.abs(Number(m[1]) - n);
        if (diff <= 1 && (!best || diff < best.diff)) {
          best = { val: av, diff };
        }
      }
      if (best) return best.val;
    }
    return `${rounded} in`;
  };

  const combined = `${corpus}\n${sizeSpecVal}`;
  // 1. Explicit "inseam: 31"" / "31" inseam" / "inseam approx 31 in"
  const m1 =
    combined.match(/\binseam\s*[:=~-]?\s*(?:approx\.?\s*)?(\d{2}(?:\.\d+)?)\s*(?:"|in\.?|inches?)?/i) ||
    combined.match(/(\d{2}(?:\.\d+)?)\s*(?:"|in\.?|inches?)\s*inseam\b/i);
  if (m1?.[1]) {
    const hit = formatHit(m1[1]);
    if (hit) return hit;
  }
  // 2. Jeans "34x30", "34 x 30", "W34 L30", "34W x 30L"
  const m2 =
    combined.match(/\bw?\s*(\d{2})\s*[x×]\s*l?\s*(\d{2})\b/i) ||
    combined.match(/\bw\s*(\d{2})\s+l\s*(\d{2})\b/i);
  if (m2?.[2]) {
    const hit = formatHit(m2[2]);
    if (hit) return hit;
  }
  return null;
}

/**
 * Extracts standard eBay Waist Size (e.g. "34 in") from title/description/Size
 * (supports "Waist: 34\"", "17\" flat waist" -> 34 in, "34x30", "W34 L30", numeric Size 24-54).
 */
function extractWaistSizeFromText(
  corpus: string,
  sizeSpecVal: string,
  allowedValues: string[]
): string | null {
  const formatHit = (n: number): string | null => {
    if (!Number.isFinite(n) || n < 22 || n > 60) return null;
    const rounded = String(Math.round(n));
    if (allowedValues.length > 0) {
      for (const cand of [`${rounded} in`, rounded, `${rounded}"`]) {
        const hit = pickBestEbayAspectValue(cand, allowedValues);
        if (hit) return hit;
      }
    }
    return `${rounded} in`;
  };

  const combined = `${corpus}\n${sizeSpecVal}`;
  // 1. Jeans "34x30" / "W34 L30"
  const m1 =
    combined.match(/\bw?\s*(\d{2})\s*[x×]\s*l?\s*(\d{2})\b/i) ||
    combined.match(/\bw\s*(\d{2})\s+l\s*(\d{2})\b/i);
  if (m1?.[1]) {
    const hit = formatHit(Number(m1[1]));
    if (hit) return hit;
  }
  // 2. Explicit "waist: 34"" or "17" flat waist" (values 11-22 are flat measurements -> double!)
  const m2 =
    combined.match(/\bwaist\s*(?:flat|across)?\s*[:=~-]?\s*(?:approx\.?\s*)?(\d{2}(?:\.\d+)?)\s*(?:"|in\.?|inches?)?/i) ||
    combined.match(/(\d{2}(?:\.\d+)?)\s*(?:"|in\.?|inches?)\s*(?:flat\s+)?waist\b/i);
  if (m2?.[1]) {
    const raw = Number(m2[1]);
    const waist = raw >= 11 && raw <= 22 ? raw * 2 : raw;
    const hit = formatHit(waist);
    if (hit) return hit;
  }
  // 3. Numeric waist in Size spec (e.g. Size="34")
  if (/^\d{2}$/.test(sizeSpecVal.trim())) {
    const hit = formatHit(Number(sizeSpecVal.trim()));
    if (hit) return hit;
  }
  return null;
}

/**
 * Extracts standard eBay US Shoe Size (e.g. "10.5", "9") from title/description/Size.
 */
function extractShoeSizeFromText(
  corpus: string,
  sizeSpecVal: string,
  allowedValues: string[]
): string | null {
  const tryVal = (raw: string): string | null => {
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 1 || n > 20) return null;
    if (allowedValues.length > 0) {
      return pickBestEbayAspectValue(raw, allowedValues);
    }
    return raw;
  };
  if (sizeSpecVal.trim()) {
    const fromSpec = tryVal(sizeSpecVal.trim().replace(/^us\s*/i, ""));
    if (fromSpec) return fromSpec;
  }
  const m = corpus.match(/\b(?:us\s*(?:size\s*)?|size\s*|sz\s*)(\d{1,2}(?:\.5)?)\b/i);
  if (m?.[1]) {
    const hit = tryVal(m[1]);
    if (hit) return hit;
  }
  return null;
}

/**
 * Validates, normalizes, and constraint-solves Item Specifics against eBay's live
 * Commerce Taxonomy API (`get_item_aspects_for_category`) BEFORE listing creation
 * or publishing. Eliminates:
 * - Error 25129 (custom values in SELECTION_ONLY aspects like Size/Department/Color, e.g. "See Measurements" or "S/P")
 * - Error 25129 (incompatible dependent aspects like `Size: 3` + `Size Type: Regular` -> auto-sets `Size Type: Juniors`)
 * - Error 25002 (missing required category aspects like Inseam/Waist Size/US Shoe Size, wrong casing, overlong values)
 */
export async function normalizeAndValidateEbayAspects(params: {
  categoryId: string;
  specs: Array<{ name: string; value: string }>;
  title?: string;
  description?: string;
  brand?: string;
  conditionChoice?: StudioConditionChoice;
  siteId?: string;
}): Promise<{
  specs: Array<{ name: string; value: string }>;
  adjustments: string[];
  aspectsMeta: EbayTaxonomyAspect[];
  missingRequired: string[];
}> {
  const {
    categoryId,
    title = "",
    description = "",
    brand = "",
    conditionChoice = "pre_owned",
    siteId = "0",
  } = params;
  const fullTextCorpus = [title, description].filter(Boolean).join("\n");
  const deptHintFromSpecs =
    params.specs.find((s) => s.name?.trim().toLowerCase() === "department")
      ?.value || "";

  const adjustments: string[] = [];
  const aspectsMeta =
    categoryId && /^\d+$/.test(categoryId)
      ? await fetchEbayCategoryAspects(categoryId, siteId)
      : [];

  const metaByLower = new Map<string, EbayTaxonomyAspect>();
  for (const a of aspectsMeta) {
    const n = a.localizedAspectName?.trim();
    if (n) metaByLower.set(n.toLowerCase(), a);
  }

  // Canonical aspect name aliases when a category uses a specific name
  const resolveCanonicalAspectMeta = (rawName: string): EbayTaxonomyAspect | undefined => {
    const lower = rawName.trim().toLowerCase();
    const direct = metaByLower.get(lower);
    if (direct) return direct;

    const aliasMap: Record<string, string[]> = {
      colour: ["color", "exterior color", "main color"],
      color: ["exterior color", "main color"],
      "shoe size": ["us shoe size"],
      size: metaByLower.has("us shoe size") && !metaByLower.has("size")
        ? ["us shoe size"]
        : [],
      waist: ["waist size"],
      gender: ["department"],
      "item type": ["type"],
      "product type": ["type"],
      "dress style": ["style"],
      length: ["dress length", "length", "garment length"],
    };
    for (const candidate of aliasMap[lower] || []) {
      const hit = metaByLower.get(candidate);
      if (hit) return hit;
    }
    return undefined;
  };

  // Step 1: Canonicalize names, enforce max length, normalize SELECTION_ONLY & standard values
  const working = new Map<string, { name: string; value: string }>();
  const setSpec = (name: string, value: string) => {
    const cleanName = name.trim().slice(0, 40);
    const cleanVal = value.trim().slice(0, 65);
    if (!cleanName || !cleanVal) return;
    working.set(cleanName.toLowerCase(), { name: cleanName, value: cleanVal });
  };
  const getSpec = (lowerName: string): { name: string; value: string } | undefined =>
    working.get(lowerName.toLowerCase());

  const STANDARDIZED_ASPECTS = new Set([
    "size",
    "size type",
    "department",
    "us shoe size",
    "dress length",
    "sleeve length",
    "color",
    "waist size",
    "inseam",
  ]);

  for (const s of params.specs) {
    const rawName = (s.name || "").trim();
    const rawVal = (s.value || "").trim();
    if (!rawName || !rawVal) continue;
    if (/^(n\/?a|none|-)$/i.test(rawVal)) continue;

    const meta = resolveCanonicalAspectMeta(rawName);
    const canonicalName = meta?.localizedAspectName?.trim() || rawName;
    const canonicalLower = canonicalName.toLowerCase();
    const maxLen = Math.min(65, meta?.aspectConstraint?.aspectMaxLength || 65);
    let finalVal = rawVal.slice(0, maxLen).trim();

    const allowed = (meta?.aspectValues || [])
      .map((v) => v.localizedValue?.trim() || "")
      .filter(Boolean);

    // Catch non-standard placeholder values in Size (e.g. "See Measurements", "See Photos", "Unmarked")
    // even if Taxonomy metadata wasn't loaded!
    if (canonicalLower === "size" && INVALID_SIZE_PLACEHOLDER_RE.test(finalVal)) {
      const extracted = extractStandardSizeFromText(
        fullTextCorpus,
        deptHintFromSpecs,
        allowed
      );
      if (extracted) {
        adjustments.push(`Size: "${finalVal}" → "${extracted}" (extracted from listing/measurements)`);
        finalVal = extracted;
      } else {
        const oneSizeHit = allowed.find((v) => /^one\s+size$/i.test(v));
        if (oneSizeHit && /\b(hat|cap|beanie|scarf|bag|purse|belt|osfa|one\s+size)\b/i.test(fullTextCorpus)) {
          adjustments.push(`Size: "${finalVal}" → "${oneSizeHit}"`);
          finalVal = oneSizeHit;
        } else {
          adjustments.push(`Dropped invalid Size placeholder "${finalVal}"`);
          continue;
        }
      }
    }

    if (meta && allowed.length > 0) {
      const exactHit = allowed.find(
        (v) => v.toLowerCase() === finalVal.toLowerCase()
      );
      if (exactHit) {
        finalVal = exactHit;
      } else {
        const isSelectionOnly =
          meta.aspectConstraint?.aspectMode === "SELECTION_ONLY";
        const shouldNormalize =
          isSelectionOnly || STANDARDIZED_ASPECTS.has(canonicalLower);
        if (shouldNormalize) {
          const matched =
            pickBestEbayAspectValue(finalVal, allowed) ||
            (canonicalLower === "size"
              ? extractStandardSizeFromText(
                  fullTextCorpus,
                  deptHintFromSpecs,
                  allowed
                )
              : null);
          if (matched) {
            adjustments.push(`${canonicalName}: "${finalVal}" → "${matched}"`);
            finalVal = matched;
          } else if (isSelectionOnly && !meta.aspectConstraint?.aspectRequired) {
            adjustments.push(
              `Dropped unsupported custom ${canonicalName}="${finalVal}"`
            );
            continue;
          }
        }
      }
    }

    if (!working.has(canonicalLower)) {
      setSpec(canonicalName, finalVal);
    }
  }

  // Step 2: Solve dependent aspect valueConstraints (e.g. Size="3" -> Size Type="Juniors", Metal Purity -> Metal)
  if (aspectsMeta.length > 0) {
    for (const [, entry] of Array.from(working.entries())) {
      const meta = metaByLower.get(entry.name.toLowerCase());
      if (!meta?.aspectValues?.length) continue;

      const matchingEntries = meta.aspectValues.filter(
        (v) => v.localizedValue?.trim().toLowerCase() === entry.value.toLowerCase()
      );
      if (matchingEntries.length === 0) continue;

      // Group applicable constraints by parent aspect name (union across matching entries)
      const constraintsByParent = new Map<string, Set<string>>();
      for (const mv of matchingEntries) {
        for (const vc of mv.valueConstraints || []) {
          const parentName = vc.applicableForLocalizedAspectName?.trim();
          if (!parentName) continue;
          const set = constraintsByParent.get(parentName) || new Set<string>();
          for (const pv of vc.applicableForLocalizedAspectValues || []) {
            const cleanPv = pv.trim();
            if (cleanPv) set.add(cleanPv);
          }
          if (set.size > 0) constraintsByParent.set(parentName, set);
        }
      }

      for (const [parentName, allowedParentSet] of constraintsByParent.entries()) {
        const allowedParents = Array.from(allowedParentSet);
        const parentMeta = metaByLower.get(parentName.toLowerCase());
        const canonicalParentName =
          parentMeta?.localizedAspectName?.trim() || parentName;
        const currentParent = getSpec(canonicalParentName);

        if (currentParent) {
          const exactOk = allowedParents.find(
            (v) => v.toLowerCase() === currentParent.value.toLowerCase()
          );
          if (exactOk) {
            if (exactOk !== currentParent.value) {
              setSpec(canonicalParentName, exactOk);
            }
          } else {
            // Incompatible parent value! Auto-resolve to compatible value.
            const chosen =
              canonicalParentName.toLowerCase() === "size type"
                ? inferClothingSizeType(entry.value, title, allowedParents) ||
                  allowedParents[0]
                : allowedParents.find((v) =>
                    new RegExp(`\\b${v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(
                      title
                    )
                  ) || allowedParents[0];
            if (chosen) {
              adjustments.push(
                `${canonicalParentName}: "${currentParent.value}" → "${chosen}" (required for ${entry.name}="${entry.value}")`
              );
              setSpec(canonicalParentName, chosen);
            }
          }
        } else if (
          parentMeta?.aspectConstraint?.aspectRequired ||
          canonicalParentName.toLowerCase() === "size type" ||
          canonicalParentName.toLowerCase() === "department"
        ) {
          // Missing constraining parent aspect (e.g. Size="3" with no Size Type -> add Size Type="Juniors")
          const chosen =
            canonicalParentName.toLowerCase() === "size type"
              ? inferClothingSizeType(entry.value, title, allowedParents) ||
                allowedParents[0]
              : allowedParents.find((v) =>
                  new RegExp(`\\b${v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(
                    title
                  )
                ) || allowedParents[0];
          if (chosen) {
            adjustments.push(
              `Added ${canonicalParentName}="${chosen}" (for ${entry.name}="${entry.value}")`
            );
            setSpec(canonicalParentName, chosen);
          }
        }
      }
    }
  }

  // Step 3: Deterministic Clothing Size -> Size Type safety net (even if Taxonomy returned no constraints)
  const sizeSpec = getSpec("size");
  const sizeTypeMeta = metaByLower.get("size type");
  if (sizeSpec && (sizeTypeMeta || /\b(dress|shirt|top|blouse|pants|jeans|skirt|jacket|coat|sweater|hoodie|shorts|romper|jumpsuit|blazer|leggings)\b/i.test(title))) {
    const allowedSizeTypes = (sizeTypeMeta?.aspectValues || [])
      .map((v) => v.localizedValue?.trim() || "")
      .filter(Boolean);
    const inferred = inferClothingSizeType(
      sizeSpec.value,
      title,
      allowedSizeTypes
    );
    const currentSt = getSpec("size type");
    if (inferred) {
      if (!currentSt) {
        adjustments.push(`Added Size Type="${inferred}" (for Size="${sizeSpec.value}")`);
        setSpec("Size Type", inferred);
      } else if (
        /^\d+$/.test(sizeSpec.value.trim()) &&
        Number(sizeSpec.value.trim()) % 2 === 1 &&
        Number(sizeSpec.value.trim()) <= 21 &&
        currentSt.value.toLowerCase() === "regular" &&
        inferred.toLowerCase() === "juniors"
      ) {
        adjustments.push(
          `Size Type: "${currentSt.value}" → "${inferred}" (odd Size="${sizeSpec.value}" is Juniors)`
        );
        setSpec("Size Type", inferred);
      }
    }
  }

  // Step 4: Pre-fill any missing REQUIRED category aspects using title extraction or safe constraint-aware defaults
  const isNewCond =
    conditionChoice === "new_sealed" ||
    conditionChoice === "new_opened" ||
    conditionChoice === "new_with_tags" ||
    conditionChoice === "new_without_tags" ||
    conditionChoice === "new_with_defects";

  const isValueCompatibleWithCurrentSpecs = (
    valEntry: NonNullable<EbayTaxonomyAspect["aspectValues"]>[number]
  ): boolean => {
    const vcs = valEntry.valueConstraints || [];
    if (vcs.length === 0) return true;
    for (const vc of vcs) {
      const pName = vc.applicableForLocalizedAspectName?.trim();
      if (!pName) continue;
      const cur = getSpec(pName);
      if (!cur) continue;
      const ok = (vc.applicableForLocalizedAspectValues || []).some(
        (v) => v.trim().toLowerCase() === cur.value.toLowerCase()
      );
      if (!ok) return false;
    }
    return true;
  };

  const missingRequired: string[] = [];

  for (const meta of aspectsMeta) {
    if (!meta.aspectConstraint?.aspectRequired) continue;
    const canonicalName = meta.localizedAspectName?.trim();
    if (!canonicalName) continue;
    const key = canonicalName.toLowerCase();
    if (working.has(key)) continue;

    const compatibleAllowed = (meta.aspectValues || [])
      .filter(isValueCompatibleWithCurrentSpecs)
      .map((v) => v.localizedValue?.trim() || "")
      .filter(Boolean);

    // For required Size, try extracting an actual standard size from title/description/measurements
    if (key === "size") {
      const fromText = extractStandardSizeFromText(
        fullTextCorpus,
        getSpec("department")?.value || deptHintFromSpecs,
        compatibleAllowed
      );
      if (fromText) {
        adjustments.push(`Auto-filled required Size="${fromText}" from title/measurements`);
        setSpec(canonicalName, fromText);
      } else {
        missingRequired.push(canonicalName);
      }
      continue;
    }

    // For required Inseam (Jeans / Pants), extract from description/title/34x30 tag!
    if (key === "inseam") {
      const fromInseam = extractInseamFromText(
        fullTextCorpus,
        getSpec("size")?.value || "",
        compatibleAllowed
      );
      if (fromInseam) {
        adjustments.push(`Auto-filled required Inseam="${fromInseam}" from title/measurements`);
        setSpec(canonicalName, fromInseam);
      } else {
        missingRequired.push(canonicalName);
      }
      continue;
    }

    // For required Waist Size (Jeans / Pants), extract from description/title/flat waist/34x30 tag!
    if (key === "waist size") {
      const fromWaist = extractWaistSizeFromText(
        fullTextCorpus,
        getSpec("size")?.value || "",
        compatibleAllowed
      );
      if (fromWaist) {
        adjustments.push(`Auto-filled required Waist Size="${fromWaist}" from title/measurements`);
        setSpec(canonicalName, fromWaist);
      } else {
        missingRequired.push(canonicalName);
      }
      continue;
    }

    // For required US Shoe Size, extract from title/description/Size!
    if (key === "us shoe size" || key === "shoe size") {
      const fromShoe = extractShoeSizeFromText(
        fullTextCorpus,
        getSpec("size")?.value || "",
        compatibleAllowed
      );
      if (fromShoe) {
        adjustments.push(`Auto-filled required ${canonicalName}="${fromShoe}" from title/measurements`);
        setSpec(canonicalName, fromShoe);
      } else {
        missingRequired.push(canonicalName);
      }
      continue;
    }

    // Never fabricate other UK/EU sizes if completely missing
    if (/^(?:uk |eu )?size$/i.test(key)) {
      missingRequired.push(canonicalName);
      continue;
    }

    if (key === "brand") {
      setSpec(canonicalName, brand.trim() || "Unbranded");
      continue;
    }

    // 4a. Try matching a standard value directly from the listing title (longest match first)
    if (title && compatibleAllowed.length > 0) {
      const sorted = [...compatibleAllowed].sort((a, b) => b.length - a.length);
      const fromTitle = sorted.find((val) => {
        if (val.length < 3) return false;
        const escaped = val.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        return new RegExp(`\\b${escaped}\\b`, "i").test(title);
      });
      if (fromTitle) {
        adjustments.push(`Auto-filled required ${canonicalName}="${fromTitle}" from title`);
        setSpec(canonicalName, fromTitle);
        continue;
      }
    }

    // 4b. Curated safe defaults (filtered through compatibleAllowed when available)
    const matchAllowed = (cands: string[]): string | null => {
      for (const c of cands) {
        const hit = compatibleAllowed.find(
          (v) => v.toLowerCase() === c.toLowerCase()
        );
        if (hit) return hit;
      }
      return null;
    };

    const curatedRequired: Record<string, string[]> = {
      "size type": [
        inferClothingSizeType(sizeSpec?.value || "", title, compatibleAllowed) ||
          "Regular",
        "Regular",
      ],
      department: /\b(women|womens|women's|ladies|juniors|dress|skirt|blouse)\b/i.test(
        title
      )
        ? ["Women", "Unisex Adults"]
        : /\b(men|mens|men's)\b/i.test(title)
          ? ["Men", "Unisex Adults"]
          : /\b(girls?)\b/i.test(title)
            ? ["Girls", "Unisex Kids"]
            : /\b(boys?)\b/i.test(title)
              ? ["Boys", "Unisex Kids"]
              : ["Unisex Adults", "Women", "Men"],
      color: ["Multicolor", "Black", "Blue", "White"],
      "dress length": ["Knee Length", "Short", "Midi", "Long"],
      style: ["A-Line", "Fit & Flare", "Shift", "Straight", "Cargo", "Casual", "Classic", "Other"],
      type: ["Jeans", "Pants", "Standard", "Casual", "Other"],
      grade: ["Ungraded"],
      certification: ["Uncertified"],
      graded: ["No"],
      quality: isNewCond
        ? ["Mint Never Hinged/MNH", "Mint", "New"]
        : ["Used", "Mint Never Hinged/MNH"],
      "place of origin": [
        /\b(usps|united states|u\.?s\.?a?\.?)\b/i.test(title)
          ? "United States"
          : "Unknown",
        "United States",
      ],
      "country/region of manufacture": ["Unknown", "United States"],
      "modified item": ["No"],
      "custom bundle": ["No"],
      autographed: ["No"],
      vintage: ["No"],
      signed: ["No"],
    };

    const preferred = curatedRequired[key];
    let fallbackVal: string | null = null;
    if (preferred) {
      fallbackVal =
        compatibleAllowed.length > 0
          ? matchAllowed(preferred)
          : preferred[0];
    }
    if (!fallbackVal && compatibleAllowed.length > 0) {
      fallbackVal = matchAllowed([
        "Ungraded",
        "Uncertified",
        "Unbranded",
        "Does not apply",
        "Not Specified",
        "Unknown",
        "Other",
        "Assorted",
        "Various",
        "No",
      ]);
    }
    if (!fallbackVal && meta.aspectConstraint?.aspectMode !== "SELECTION_ONLY") {
      fallbackVal = "Does not apply";
    }
    if (fallbackVal) {
      adjustments.push(`Auto-filled required ${canonicalName}="${fallbackVal}"`);
      setSpec(canonicalName, fallbackVal);
    } else {
      missingRequired.push(canonicalName);
    }
  }

  return {
    specs: Array.from(working.values()),
    adjustments,
    aspectsMeta,
    missingRequired,
  };
}

/**
 * Enriches a listing's Item Specifics with eBay's high-traffic `RECOMMENDED`
 * buyer-filter aspects (Occasion, Pattern, Fabric Type, Closure, Accents,
 * Features, Season, Theme, Garment Care, Fit, Rise, Heel Style, Toe Shape, etc.)
 * strictly using facts already present in the listing copy + returns the
 * remaining unfilled high-value recommended aspects for optional fast AI pass.
 */
export function extractRecommendedEbayAspectsFromText(params: {
  aspectsMeta: EbayTaxonomyAspect[];
  existingSpecs: Array<{ name: string; value: string }>;
  textCorpus: string;
}): {
  enrichedSpecs: Array<{ name: string; value: string }>;
  added: string[];
  unfilledHighValue: Array<{
    name: string;
    allowedValues: string[];
    selectionOnly: boolean;
  }>;
} {
  const { aspectsMeta, existingSpecs, textCorpus } = params;
  const enriched = [...existingSpecs];
  const existingMap = new Map<string, string>();
  for (const s of existingSpecs) {
    existingMap.set(s.name.trim().toLowerCase(), s.value.trim());
  }
  const added: string[] = [];
  const unfilledHighValue: Array<{
    name: string;
    allowedValues: string[];
    selectionOnly: boolean;
  }> = [];

  if (aspectsMeta.length === 0) {
    return { enrichedSpecs: enriched, added, unfilledHighValue };
  }

  // Never guess factual measurements, SKUs, or identifiers
  const SKIP_ASPECT_RE =
    /^(?:(?:us |uk |eu |au )?size|waist size|inseam|chest size|bust|hip|length|width|height|weight|mpn|upc|ean|isbn|gtin|year manufactured|release year|manufacturer part number|california prop 65 warning|personalize|personalization instructions|country\/region of manufacture|custom bundle|bundle description)$/i;

  const HIGH_TRAFFIC_FILTER_ASPECTS = new Set([
    "occasion",
    "pattern",
    "fabric type",
    "closure",
    "accents",
    "features",
    "season",
    "theme",
    "garment care",
    "fit",
    "rise",
    "neckline",
    "sleeve length",
    "sleeve type",
    "dress length",
    "collar style",
    "toe shape",
    "heel style",
    "upper material",
    "outsole material",
    "lining material",
    "style",
    "type",
    "material",
    "vintage",
    "character",
    "era",
    "format",
    "language",
    "genre",
    "platform",
    "connectivity",
    "compatible brand",
    "power source",
  ]);

  const isCompatible = (
    valEntry: NonNullable<EbayTaxonomyAspect["aspectValues"]>[number]
  ): boolean => {
    const vcs = valEntry.valueConstraints || [];
    if (vcs.length === 0) return true;
    for (const vc of vcs) {
      const pName = vc.applicableForLocalizedAspectName?.trim().toLowerCase();
      if (!pName) continue;
      const cur = existingMap.get(pName);
      if (!cur) continue;
      const ok = (vc.applicableForLocalizedAspectValues || []).some(
        (v) => v.trim().toLowerCase() === cur.toLowerCase()
      );
      if (!ok) return false;
    }
    return true;
  };

  // High-precision keyword -> standard eBay value rules for the top Cassini filter facets
  const KEYWORD_RULES: Record<
    string,
    Array<{ test: RegExp; prefer: string[] }>
  > = {
    closure: [
      { test: /\b(zipper|zip[\s-]?back|zip[\s-]?up|hidden\s+zip|full\s+zip|quarter\s+zip|half\s+zip)\b/i, prefer: ["Zip"] },
      { test: /\b(button[\s-]?up|button[\s-]?down|button[\s-]?front|buttons)\b/i, prefer: ["Button"] },
      { test: /\b(pullover|pull[\s-]?on|slip[\s-]?on)\b/i, prefer: ["Pullover", "Pull On", "Slip On"] },
      { test: /\b(lace[\s-]?up|shoelace)\b/i, prefer: ["Lace Up"] },
      { test: /\b(hook\s*(?:&|and)\s*eye)\b/i, prefer: ["Hook & Eye"] },
      { test: /\b(hook\s*(?:&|and)\s*loop|velcro)\b/i, prefer: ["Hook & Loop"] },
      { test: /\b(snap\s+closure|snap\s+button|snaps)\b/i, prefer: ["Snap"] },
      { test: /\b(tie[\s-]?back|tie[\s-]?waist|wrap\s+tie|tie\s+closure)\b/i, prefer: ["Tie"] },
      { test: /\b(drawstring)\b/i, prefer: ["Drawstring"] },
      { test: /\b(buckle)\b/i, prefer: ["Buckle"] },
    ],
    occasion: [
      { test: /\b(homecoming|prom|cocktail|party|parties|semi[\s-]?formal|evening|clubwear|night\s+out)\b/i, prefer: ["Party/Cocktail", "Formal"] },
      { test: /\b(wedding|bridal|bridesmaid)\b/i, prefer: ["Wedding", "Formal"] },
      { test: /\b(business|office|career|professional|workwear)\b/i, prefer: ["Business", "Workwear"] },
      { test: /\b(activewear|workout|gym|running|athleisure|athletic|yoga)\b/i, prefer: ["Activewear"] },
      { test: /\b(travel|vacation|resort|beach)\b/i, prefer: ["Travel", "Casual"] },
      { test: /\b(casual|everyday|weekend)\b/i, prefer: ["Casual"] },
    ],
    "fabric type": [
      { test: /\b(lace|floral\s+lace)\b/i, prefer: ["Lace"] },
      { test: /\b(denim)\b/i, prefer: ["Denim"] },
      { test: /\b(chiffon)\b/i, prefer: ["Chiffon"] },
      { test: /\b(satin)\b/i, prefer: ["Satin"] },
      { test: /\b(velvet)\b/i, prefer: ["Velvet"] },
      { test: /\b(corduroy)\b/i, prefer: ["Corduroy"] },
      { test: /\b(fleece)\b/i, prefer: ["Fleece"] },
      { test: /\b(knit|ribbed\s+knit)\b/i, prefer: ["Knit"] },
      { test: /\b(mesh|tulle)\b/i, prefer: ["Mesh", "Tulle"] },
      { test: /\b(linen)\b/i, prefer: ["Linen"] },
      { test: /\b(flannel)\b/i, prefer: ["Flannel"] },
      { test: /\b(jersey)\b/i, prefer: ["Jersey"] },
      { test: /\b(tweed)\b/i, prefer: ["Tweed"] },
      { test: /\b(canvas)\b/i, prefer: ["Canvas"] },
      { test: /\b(chambray)\b/i, prefer: ["Chambray"] },
    ],
    pattern: [
      { test: /\b(floral|flower|botanical)\b/i, prefer: ["Floral"] },
      { test: /\b(striped|stripes|pinstripe)\b/i, prefer: ["Striped"] },
      { test: /\b(plaid|tartan|gingham|checkered)\b/i, prefer: ["Plaid", "Check"] },
      { test: /\b(polka\s+dot|spotted)\b/i, prefer: ["Polka Dot"] },
      { test: /\b(leopard|cheetah|zebra|animal\s+print|snakeskin)\b/i, prefer: ["Animal Print"] },
      { test: /\b(camo|camouflage)\b/i, prefer: ["Camouflage"] },
      { test: /\b(tie[\s-]?dye)\b/i, prefer: ["Tie-Dye"] },
      { test: /\b(paisley)\b/i, prefer: ["Paisley"] },
      { test: /\b(geometric|chevron|argyle|herringbone)\b/i, prefer: ["Geometric"] },
      { test: /\b(colorblock|color[\s-]?block)\b/i, prefer: ["Colorblock"] },
      { test: /\b(solid\s+color|solid)\b/i, prefer: ["Solid"] },
    ],
    accents: [
      { test: /\b(bow|tie[\s-]?back\s+bow)\b/i, prefer: ["Bow"] },
      { test: /\b(ruffle|ruffled|ruffles)\b/i, prefer: ["Ruffle"] },
      { test: /\b(sequin|sequined|sequins)\b/i, prefer: ["Sequin"] },
      { test: /\b(embroidered|embroidery)\b/i, prefer: ["Embroidered"] },
      { test: /\b(pleated|pleats)\b/i, prefer: ["Pleated"] },
      { test: /\b(beaded|beading|rhinestone)\b/i, prefer: ["Beaded", "Rhinestone"] },
      { test: /\b(fringe|tassel)\b/i, prefer: ["Fringe", "Tassel"] },
      { test: /\b(lace\s+trim|lace\s+bodice|lace)\b/i, prefer: ["Lace"] },
      { test: /\b(zipper)\b/i, prefer: ["Zipper"] },
      { test: /\b(button|buttons)\b/i, prefer: ["Button"] },
      { test: /\b(logo)\b/i, prefer: ["Logo"] },
    ],
    "garment care": [
      { test: /\b(machine\s+wash(?:able)?)\b/i, prefer: ["Machine Washable"] },
      { test: /\b(hand\s+wash)\b/i, prefer: ["Hand Wash Only"] },
      { test: /\b(dry\s+clean)\b/i, prefer: ["Dry Clean Only"] },
    ],
    vintage: [
      { test: /\b(vintage|vtg|1950s|1960s|1970s|1980s|1990s|50s|60s|70s|80s|90s|y2k|retro\s+90s)\b/i, prefer: ["Yes"] },
    ],
  };

  for (const meta of aspectsMeta) {
    const canonicalName = meta.localizedAspectName?.trim();
    if (!canonicalName) continue;
    const key = canonicalName.toLowerCase();
    if (existingMap.has(key) || SKIP_ASPECT_RE.test(key)) continue;

    const isRecommended =
      meta.aspectConstraint?.aspectUsage === "RECOMMENDED" ||
      Boolean(meta.aspectConstraint?.aspectRequired) ||
      HIGH_TRAFFIC_FILTER_ASPECTS.has(key);
    if (!isRecommended) continue;

    const allowed = (meta.aspectValues || [])
      .filter(isCompatible)
      .map((v) => v.localizedValue?.trim() || "")
      .filter(Boolean);

    const pickFromAllowed = (prefs: string[]): string | null => {
      if (allowed.length === 0) return prefs[0] || null;
      for (const p of prefs) {
        const hit = allowed.find((a) => a.toLowerCase() === p.toLowerCase());
        if (hit) return hit;
      }
      return null;
    };

    let matchedVal: string | null = null;

    // 1. High-precision keyword rules first
    const rules = KEYWORD_RULES[key];
    if (rules) {
      for (const r of rules) {
        if (r.test.test(textCorpus)) {
          const hit = pickFromAllowed(r.prefer);
          if (hit) {
            matchedVal = hit;
            break;
          }
        }
      }
    }

    // 2. Direct whole-word match against category's official standard values (longest first, >= 5 chars to avoid false hits)
    if (!matchedVal && allowed.length > 0 && HIGH_TRAFFIC_FILTER_ASPECTS.has(key)) {
      const sorted = [...allowed]
        .filter((v) => v.length >= 5 && !/^(other|mixed|multi|none|solid|small|large)$/i.test(v))
        .sort((a, b) => b.length - a.length);
      for (const val of sorted) {
        const escaped = val.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        if (new RegExp(`\\b${escaped}\\b`, "i").test(textCorpus)) {
          matchedVal = val;
          break;
        }
      }
    }

    if (matchedVal) {
      enriched.push({ name: canonicalName, value: matchedVal });
      existingMap.set(key, matchedVal);
      added.push(`${canonicalName}="${matchedVal}"`);
    } else if (
      HIGH_TRAFFIC_FILTER_ASPECTS.has(key) &&
      unfilledHighValue.length < 12
    ) {
      unfilledHighValue.push({
        name: canonicalName,
        allowedValues: allowed.slice(0, 24),
        selectionOnly: meta.aspectConstraint?.aspectMode === "SELECTION_ONLY",
      });
    }
  }

  return { enrichedSpecs: enriched, added, unfilledHighValue };
}

/**
 * Reconciles eBay Best Offer Auto-Accept and Minimum Best Offer (auto-decline)
 * thresholds against a target Buy It Now price so eBay NEVER rejects
 * `RelistFixedPriceItem` or `ReviseFixedPriceItem` when the asking price drops.
 *
 * eBay rules:
 * - BestOfferAutoAcceptPrice must be strictly < StartPrice (and >= $0.99)
 * - MinimumBestOfferPrice must be strictly < BestOfferAutoAcceptPrice (if set) AND < StartPrice (and >= $0.99)
 */
function resolveBestOfferPlan(params: {
  targetPrice: number;
  previousPrice?: number | null;
  existingAutoAccept: number | null;
  existingMinOffer: number | null;
  requestedAutoAccept?: number | null; // undefined = preserve/auto-scale, null = clear
  requestedMinOffer?: number | null; // undefined = preserve/auto-scale, null = clear
  currency?: string;
}): BestOfferPlan {
  const {
    targetPrice,
    previousPrice,
    existingAutoAccept,
    existingMinOffer,
    requestedAutoAccept,
    requestedMinOffer,
    currency = "USD",
  } = params;

  const cleanTarget = roundCurrency(targetPrice);
  const stepDown = (ceiling: number): number => {
    const gap = ceiling >= 10 ? 0.5 : ceiling >= 3 ? 0.25 : 0.05;
    return roundCurrency(ceiling - gap);
  };

  let nextAutoAccept: number | null = existingAutoAccept;
  let autoAcceptChanged = false;
  let deleteAutoAccept = false;

  if (requestedAutoAccept === null) {
    nextAutoAccept = null;
    if (existingAutoAccept !== null) {
      deleteAutoAccept = true;
      autoAcceptChanged = true;
    }
  } else if (typeof requestedAutoAccept === "number" && requestedAutoAccept > 0) {
    let val = roundCurrency(requestedAutoAccept);
    if (val >= cleanTarget) {
      val = stepDown(cleanTarget);
    }
    if (val < 0.99) {
      nextAutoAccept = null;
      if (existingAutoAccept !== null) {
        deleteAutoAccept = true;
        autoAcceptChanged = true;
      }
    } else {
      nextAutoAccept = val;
      if (existingAutoAccept === null || Math.abs(val - existingAutoAccept) > 0.005) {
        autoAcceptChanged = true;
      }
    }
  } else if (existingAutoAccept !== null && existingAutoAccept >= cleanTarget - 0.01) {
    // Existing auto-accept would block the new lower price — scale proportionally
    const ratio =
      previousPrice && previousPrice > 0 && existingAutoAccept < previousPrice
        ? existingAutoAccept / previousPrice
        : 0.9;
    let scaled = roundCurrency(cleanTarget * Math.min(0.95, Math.max(0.5, ratio)));
    if (scaled >= cleanTarget) {
      scaled = stepDown(cleanTarget);
    }
    if (scaled < 0.99) {
      nextAutoAccept = null;
      deleteAutoAccept = true;
      autoAcceptChanged = true;
    } else {
      nextAutoAccept = scaled;
      autoAcceptChanged = true;
    }
  }

  const minCeiling = nextAutoAccept !== null ? nextAutoAccept : cleanTarget;
  let nextMinOffer: number | null = existingMinOffer;
  let minOfferChanged = false;
  let deleteMinOffer = false;

  if (requestedMinOffer === null) {
    nextMinOffer = null;
    if (existingMinOffer !== null) {
      deleteMinOffer = true;
      minOfferChanged = true;
    }
  } else if (typeof requestedMinOffer === "number" && requestedMinOffer > 0) {
    let val = roundCurrency(requestedMinOffer);
    if (val >= minCeiling) {
      val = stepDown(minCeiling);
    }
    if (val < 0.99) {
      nextMinOffer = null;
      if (existingMinOffer !== null) {
        deleteMinOffer = true;
        minOfferChanged = true;
      }
    } else {
      nextMinOffer = val;
      if (existingMinOffer === null || Math.abs(val - existingMinOffer) > 0.005) {
        minOfferChanged = true;
      }
    }
  } else if (existingMinOffer !== null && existingMinOffer >= minCeiling - 0.01) {
    // Existing minimum best offer would block the new lower price — scale proportionally
    const ratio =
      previousPrice && previousPrice > 0 && existingMinOffer < previousPrice
        ? existingMinOffer / previousPrice
        : 0.75;
    let scaled = roundCurrency(cleanTarget * Math.min(0.85, Math.max(0.4, ratio)));
    if (scaled >= minCeiling) {
      scaled = stepDown(minCeiling);
    }
    if (scaled < 0.99) {
      nextMinOffer = null;
      deleteMinOffer = true;
      minOfferChanged = true;
    } else {
      nextMinOffer = scaled;
      minOfferChanged = true;
    }
  }

  const autoAcceptToSet =
    autoAcceptChanged && !deleteAutoAccept && nextAutoAccept !== null
      ? nextAutoAccept
      : null;
  const minOfferToSet =
    minOfferChanged && !deleteMinOffer && nextMinOffer !== null
      ? nextMinOffer
      : null;

  const listingDetailLines: string[] = [];
  if (autoAcceptToSet !== null) {
    listingDetailLines.push(
      `      <BestOfferAutoAcceptPrice currencyID="${currency}">${autoAcceptToSet.toFixed(2)}</BestOfferAutoAcceptPrice>`
    );
  }
  if (minOfferToSet !== null) {
    listingDetailLines.push(
      `      <MinimumBestOfferPrice currencyID="${currency}">${minOfferToSet.toFixed(2)}</MinimumBestOfferPrice>`
    );
  }
  const listingDetailsXml =
    listingDetailLines.length > 0
      ? `<ListingDetails>\n${listingDetailLines.join("\n")}\n    </ListingDetails>`
      : "";

  const deletedFieldLines: string[] = [];
  if (deleteAutoAccept) {
    deletedFieldLines.push(
      `<DeletedField>Item.ListingDetails.BestOfferAutoAcceptPrice</DeletedField>`
    );
  }
  if (deleteMinOffer) {
    deletedFieldLines.push(
      `<DeletedField>Item.ListingDetails.MinimumBestOfferPrice</DeletedField>`
    );
  }
  const deletedFieldsXml = deletedFieldLines.join("\n    ");

  let note: string | null = null;
  if (autoAcceptChanged || minOfferChanged) {
    const parts: string[] = [];
    if (deleteAutoAccept && deleteMinOffer) {
      parts.push("Best Offer auto-rules cleared");
    } else {
      if (autoAcceptToSet !== null) {
        parts.push(`auto-accept $${autoAcceptToSet.toFixed(2)}`);
      } else if (deleteAutoAccept) {
        parts.push("auto-accept cleared");
      }
      if (minOfferToSet !== null) {
        parts.push(`min offer $${minOfferToSet.toFixed(2)}`);
      } else if (deleteMinOffer) {
        parts.push("min offer cleared");
      }
    }
    if (parts.length > 0) {
      note = `Best Offer (${parts.join(", ")})`;
    }
  }

  return {
    autoAcceptToSet,
    minOfferToSet,
    deleteAutoAccept,
    deleteMinOffer,
    listingDetailsXml,
    deletedFieldsXml,
    note,
  };
}

/**
 * Updates an active eBay listing price.
 * Uses Sell Inventory API if managed as an Offer, or Trading API
 * `ReviseFixedPriceItem` for standard Seller Hub / mobile app listings.
 * Automatically reconciles any Best Offer Auto-Accept / Minimum Offer rules
 * that would otherwise block a lower asking price.
 */
export async function updateEbayOfferPrice(params: {
  offerId: string;
  sku?: string;
  newPrice: number;
  currency?: string;
}): Promise<{ offerId: string; updatedPrice: number }> {
  const { offerId: rawId, sku, newPrice, currency = "USD" } = params;
  const formattedPrice = roundCurrency(newPrice).toFixed(2);
  const invOfferId = await resolveInventoryOfferId(rawId, sku);

  if (invOfferId) {
    const existingOffer = await ebayRequest<Record<string, unknown>>(
      `/sell/inventory/v1/offer/${encodeURIComponent(invOfferId)}`
    );

    const existingPricing =
      (existingOffer.pricingSummary as Record<string, unknown> | undefined) ||
      {};
    const prevPriceVal = Number(
      (existingPricing.price as { value?: string } | undefined)?.value || 0
    );

    const updatedPayload: Record<string, unknown> = {
      ...existingOffer,
      pricingSummary: {
        ...existingPricing,
        price: {
          value: formattedPrice,
          currency,
        },
      },
    };

    // Reconcile Inventory API bestOfferTerms if autoAcceptPrice / autoDeclinePrice conflict
    const policies =
      (existingOffer.listingPolicies as Record<string, unknown> | undefined) ||
      null;
    const bestOfferTerms =
      (policies?.bestOfferTerms as Record<string, unknown> | undefined) || null;
    if (bestOfferTerms) {
      const existingAuto = Number(
        (bestOfferTerms.autoAcceptPrice as { value?: string } | undefined)
          ?.value || 0
      );
      const existingMin = Number(
        (bestOfferTerms.autoDeclinePrice as { value?: string } | undefined)
          ?.value || 0
      );
      const plan = resolveBestOfferPlan({
        targetPrice: Number(formattedPrice),
        previousPrice: prevPriceVal > 0 ? prevPriceVal : null,
        existingAutoAccept: existingAuto > 0 ? existingAuto : null,
        existingMinOffer: existingMin > 0 ? existingMin : null,
        currency,
      });
      if (
        plan.autoAcceptToSet !== null ||
        plan.minOfferToSet !== null ||
        plan.deleteAutoAccept ||
        plan.deleteMinOffer
      ) {
        const nextTerms: Record<string, unknown> = { ...bestOfferTerms };
        if (plan.deleteAutoAccept) delete nextTerms.autoAcceptPrice;
        else if (plan.autoAcceptToSet !== null) {
          nextTerms.autoAcceptPrice = {
            value: plan.autoAcceptToSet.toFixed(2),
            currency,
          };
        }
        if (plan.deleteMinOffer) delete nextTerms.autoDeclinePrice;
        else if (plan.minOfferToSet !== null) {
          nextTerms.autoDeclinePrice = {
            value: plan.minOfferToSet.toFixed(2),
            currency,
          };
        }
        updatedPayload.listingPolicies = {
          ...policies,
          bestOfferTerms: nextTerms,
        };
      }
    }

    await ebayRequest(
      `/sell/inventory/v1/offer/${encodeURIComponent(invOfferId)}`,
      {
        method: "PUT",
        body: JSON.stringify(updatedPayload),
      }
    );

    return {
      offerId: invOfferId,
      updatedPrice: Number(formattedPrice),
    };
  }

  // Fallback for Seller Hub / Trading API listings (12-digit ItemID)
  const existingDetails = await fetchEbayItemDetails(rawId);
  const listingSiteId = existingDetails?.siteId || "0";
  const bestOfferPlan = resolveBestOfferPlan({
    targetPrice: Number(formattedPrice),
    previousPrice: existingDetails?.currentPrice ?? null,
    existingAutoAccept: existingDetails?.bestOfferAutoAcceptPrice ?? null,
    existingMinOffer: existingDetails?.minimumBestOfferPrice ?? null,
    currency,
  });

  const revisePriceWithoutBestOffer = async (): Promise<void> => {
    try {
      await ebayTradingRequest(
        "ReviseFixedPriceItem",
        `<Item>
        <ItemID>${rawId}</ItemID>
        <StartPrice currencyID="${currency}">${formattedPrice}</StartPrice>
        <BestOfferDetails>
          <BestOfferEnabled>false</BestOfferEnabled>
        </BestOfferDetails>
      </Item>`,
        listingSiteId
      );
    } catch (errA) {
      if (!isBestOfferUnavailableError(errA) && !isBestOfferThresholdError(errA)) {
        throw errA;
      }
      await ebayTradingRequest(
        "ReviseFixedPriceItem",
        `<Item>
        <ItemID>${rawId}</ItemID>
        <StartPrice currencyID="${currency}">${formattedPrice}</StartPrice>
      </Item>`,
        listingSiteId
      );
    }
  };

  try {
    await ebayTradingRequest(
      "ReviseFixedPriceItem",
      `<Item>
      <ItemID>${rawId}</ItemID>
      <StartPrice currencyID="${currency}">${formattedPrice}</StartPrice>
      ${bestOfferPlan.listingDetailsXml}
    </Item>
    ${bestOfferPlan.deletedFieldsXml}`,
      listingSiteId
    );
  } catch (err) {
    if (isBestOfferUnavailableError(err)) {
      await revisePriceWithoutBestOffer();
    } else if (isBestOfferThresholdError(err)) {
      try {
        await ebayTradingRequest(
          "ReviseFixedPriceItem",
          `<Item>
          <ItemID>${rawId}</ItemID>
          <StartPrice currencyID="${currency}">${formattedPrice}</StartPrice>
        </Item>
        <DeletedField>Item.ListingDetails.BestOfferAutoAcceptPrice</DeletedField>
        <DeletedField>Item.ListingDetails.MinimumBestOfferPrice</DeletedField>`,
          listingSiteId
        );
      } catch (retryErr) {
        if (isBestOfferUnavailableError(retryErr)) {
          await revisePriceWithoutBestOffer();
        } else {
          throw retryErr;
        }
      }
    } else {
      throw err;
    }
  }

  return {
    offerId: rawId,
    updatedPrice: Number(formattedPrice),
  };
}

/**
 * Updates the Custom Label (SKU) on a live eBay fixed-price listing via
 * Trading API `ReviseFixedPriceItem` (with `ReviseItem` fallback) and verifies
 * that eBay actually persisted the new `<SKU>` via response/GetItem check.
 * - Works on Seller Hub / mobile app / Trading API listings (12-digit ItemID).
 * - Gracefully detects eBay Sell Inventory API listings (where eBay locks the
 *   SKU after publishing) and returns a clear warning without crashing.
 */
export async function updateEbayListingSku(params: {
  listingId: string;
  newSku: string;
}): Promise<{
  synced: boolean;
  method: "trading" | "skipped_rest" | "error";
  listingId: string;
  sku: string;
  liveEbaySku?: string | null;
  warning?: string;
}> {
  const rawId = String(params.listingId || "").trim();
  const cleanSku = String(params.newSku || "").trim();

  if (!rawId || !/^\d{9,15}$/.test(rawId)) {
    return {
      synced: false,
      method: "skipped_rest",
      listingId: rawId,
      sku: cleanSku,
      warning:
        "No live numeric eBay Item ID found for this listing — SKU saved locally only.",
    };
  }

  if (!cleanSku) {
    return {
      synced: false,
      method: "error",
      listingId: rawId,
      sku: cleanSku,
      warning: "Custom SKU cannot be blank.",
    };
  }

  if (cleanSku.length > 50) {
    return {
      synced: false,
      method: "error",
      listingId: rawId,
      sku: cleanSku,
      warning: `eBay Custom Labels are limited to 50 characters (yours is ${cleanSku.length}). Shorten it to sync to eBay.`,
    };
  }

  const bodyXml = `<Item>
      <ItemID>${rawId}</ItemID>
      <SKU>${escapeXml(cleanSku)}</SKU>
    </Item>`;

  const extractWarnings = (xml: string): string[] => {
    const blocks = extractAllXmlTags(xml, "Errors");
    const notes: string[] = [];
    for (const blk of blocks) {
      const code = extractXmlTag(blk, "ErrorCode");
      const msg = decodeXmlEntities(
        extractXmlTag(blk, "LongMessage") ||
          extractXmlTag(blk, "ShortMessage") ||
          ""
      ).trim();
      if (!msg) continue;
      // Ignore noisy generic eBay deprecation/policy advisories unrelated to SKU
      if (/return policy|listing designer|shipping service|dispatch time/i.test(msg)) {
        continue;
      }
      const line = code ? `[#${code}] ${msg}` : msg;
      if (!notes.includes(line)) notes.push(line);
    }
    return notes;
  };

  const readLiveEbaySku = async (siteId: string): Promise<string | null> => {
    try {
      const getXml = await ebayTradingRequest(
        "GetItem",
        `<ItemID>${rawId}</ItemID>
         <OutputSelector>Item.SKU</OutputSelector>`,
        siteId
      );
      const rawSkuTag = extractXmlTag(getXml, "SKU");
      return rawSkuTag !== null ? decodeXmlEntities(rawSkuTag).trim() : null;
    } catch {
      return null;
    }
  };

  const runAndVerify = async (
    callName: "ReviseFixedPriceItem" | "ReviseItem",
    siteId: string
  ): Promise<{
    verified: boolean;
    liveSku: string | null;
    warnings: string[];
  }> => {
    const respXml = await ebayTradingRequest(callName, bodyXml, siteId);
    const warnings = extractWarnings(respXml);
    const respSkuRaw = extractXmlTag(respXml, "SKU");
    const respSku = respSkuRaw !== null ? decodeXmlEntities(respSkuRaw).trim() : null;
    if (respSku === cleanSku) {
      return { verified: true, liveSku: respSku, warnings };
    }
    // Always verify live SKU via lightweight GetItem when response omits or differs from cleanSku
    const liveSku = await readLiveEbaySku(siteId);
    if (liveSku === cleanSku) {
      return { verified: true, liveSku, warnings };
    }
    return { verified: false, liveSku: liveSku ?? respSku, warnings };
  };

  let activeSiteId = "0";
  let lastWarnings: string[] = [];
  let lastLiveSku: string | null = null;

  try {
    let check = await runAndVerify("ReviseFixedPriceItem", activeSiteId);
    lastWarnings = check.warnings;
    lastLiveSku = check.liveSku;
    if (check.verified) {
      return {
        synced: true,
        method: "trading",
        listingId: rawId,
        sku: cleanSku,
        liveEbaySku: check.liveSku,
      };
    }

    // Fallback to ReviseItem if ReviseFixedPriceItem returned OK/Warning without updating SKU
    try {
      check = await runAndVerify("ReviseItem", activeSiteId);
      if (check.warnings.length > 0) lastWarnings = check.warnings;
      if (check.liveSku !== null) lastLiveSku = check.liveSku;
      if (check.verified) {
        return {
          synced: true,
          method: "trading",
          listingId: rawId,
          sku: cleanSku,
          liveEbaySku: check.liveSku,
        };
      }
    } catch {
      // fall through to clear unverified warning below
    }

    const warnDetail =
      lastWarnings.length > 0
        ? `eBay warning: ${lastWarnings.join(" | ")}`
        : `eBay accepted the call but live listing #${rawId} still has Custom Label "${lastLiveSku ?? "(blank)"}".`;
    return {
      synced: false,
      method: "error",
      listingId: rawId,
      sku: cleanSku,
      liveEbaySku: lastLiveSku,
      warning: warnDetail,
    };
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err || "");

    // Retry with the listing's actual site ID if eBay flags a site mismatch
    if (/\bsite\b/i.test(rawMsg)) {
      try {
        const details = await fetchEbayItemDetails(rawId);
        if (details?.siteId && details.siteId !== "0") {
          activeSiteId = details.siteId;
          const retryCheck = await runAndVerify("ReviseFixedPriceItem", activeSiteId);
          if (retryCheck.verified) {
            return {
              synced: true,
              method: "trading",
              listingId: rawId,
              sku: cleanSku,
              liveEbaySku: retryCheck.liveSku,
            };
          }
        }
      } catch {
        // fall through to formatted error below
      }
    }

    if (
      /inventory[- ]based|inventory api|21919067|not currently supported by this tool/i.test(
        rawMsg
      )
    ) {
      return {
        synced: false,
        method: "skipped_rest",
        listingId: rawId,
        sku: cleanSku,
        warning:
          "This eBay listing was created via Listing Studio (eBay Inventory API), where eBay locks the SKU after publishing. Next eBay Sync will restore eBay's SKU unless you use Sell Similar.",
      };
    }

    // If ReviseFixedPriceItem threw an error (e.g., non-fixed-price or Best Offer quirk), try ReviseItem once
    try {
      const fallbackCheck = await runAndVerify("ReviseItem", activeSiteId);
      if (fallbackCheck.verified) {
        return {
          synced: true,
          method: "trading",
          listingId: rawId,
          sku: cleanSku,
          liveEbaySku: fallbackCheck.liveSku,
        };
      }
    } catch {
      // keep original formatted error
    }

    return {
      synced: false,
      method: "error",
      listingId: rawId,
      sku: cleanSku,
      warning: formatFriendlyEbayError(err),
    };
  }
}

/**
 * Updates the available quantity on a live eBay fixed-price listing.
 * - For Listing Studio / eBay Sell Inventory REST API listings: updates both
 *   `shipToLocationAvailability.quantity` and the offer's `availableQuantity`
 *   via `bulk_update_price_quantity` (with PUT inventory_item + PUT offer fallback).
 * - For Seller Hub / Trading API listings (12-digit ItemID): uses
 *   `ReviseInventoryStatus` (which sets exact available qty directly) with
 *   `ReviseFixedPriceItem` (`available + sold`) fallback and live `GetItem` verification.
 */
export async function updateEbayListingQuantity(params: {
  listingId: string;
  sku?: string | null;
  newQuantity: number;
}): Promise<{
  synced: boolean;
  method: "inventory_api" | "trading" | "error";
  listingId: string;
  quantity: number;
  liveEbayQuantity?: number | null;
  liveEbaySold?: number | null;
  warning?: string;
}> {
  const rawId = String(params.listingId || "").trim();
  const cleanQty = Math.max(1, Math.min(999, Math.floor(Number(params.newQuantity) || 0)));

  if (!rawId) {
    return {
      synced: false,
      method: "error",
      listingId: rawId,
      quantity: cleanQty,
      warning: "No live eBay listing ID found — quantity saved locally only.",
    };
  }

  if (!Number.isFinite(params.newQuantity) || params.newQuantity < 1) {
    return {
      synced: false,
      method: "error",
      listingId: rawId,
      quantity: cleanQty,
      warning: "Quantity must be at least 1 (use End/Delist to take a listing down).",
    };
  }

  // 1. Try eBay Sell Inventory REST API first when listing is managed as an Offer
  const invOfferId = await resolveInventoryOfferId(rawId, params.sku || undefined);
  if (invOfferId) {
    try {
      const existingOffer = await ebayRequest<Record<string, unknown>>(
        `/sell/inventory/v1/offer/${encodeURIComponent(invOfferId)}`
      );
      const offerSku = String(existingOffer.sku || params.sku || "").trim();

      if (offerSku) {
        try {
          const bulkResp = await ebayRequest<{
            responses?: Array<{
              statusCode?: number;
              errors?: Array<{ message?: string; longMessage?: string }>;
            }>;
          }>("/sell/inventory/v1/bulk_update_price_quantity", {
            method: "POST",
            body: JSON.stringify({
              requests: [
                {
                  sku: offerSku,
                  shipToLocationAvailability: { quantity: cleanQty },
                  offers: [{ offerId: invOfferId, availableQuantity: cleanQty }],
                },
              ],
            }),
          });

          const first = bulkResp?.responses?.[0];
          if (first && (first.statusCode === 200 || first.statusCode === 204)) {
            return {
              synced: true,
              method: "inventory_api",
              listingId: rawId,
              quantity: cleanQty,
              liveEbayQuantity: cleanQty,
            };
          }
        } catch {
          // Fall through to direct PUT inventory_item + PUT offer
        }

        // Direct PUT inventory_item so shipToLocationAvailability.quantity >= availableQuantity
        try {
          const existingInv = await ebayRequest<Record<string, unknown>>(
            `/sell/inventory/v1/inventory_item/${encodeURIComponent(offerSku)}`
          );
          const existingAvail =
            (existingInv.availability as Record<string, unknown> | undefined) || {};
          const existingShip =
            (existingAvail.shipToLocationAvailability as Record<string, unknown> | undefined) || {};
          await ebayRequest(
            `/sell/inventory/v1/inventory_item/${encodeURIComponent(offerSku)}`,
            {
              method: "PUT",
              body: JSON.stringify({
                ...existingInv,
                availability: {
                  ...existingAvail,
                  shipToLocationAvailability: {
                    ...existingShip,
                    quantity: cleanQty,
                  },
                },
              }),
            }
          );
        } catch {
          // Proceed to PUT offer anyway in case inventory item already has enough qty
        }
      }

      await ebayRequest(
        `/sell/inventory/v1/offer/${encodeURIComponent(invOfferId)}`,
        {
          method: "PUT",
          body: JSON.stringify({
            ...existingOffer,
            availableQuantity: cleanQty,
          }),
        }
      );

      return {
        synced: true,
        method: "inventory_api",
        listingId: rawId,
        quantity: cleanQty,
        liveEbayQuantity: cleanQty,
      };
    } catch (restErr) {
      // If REST fails on a numeric 12-digit ItemID, fall through to Trading API; otherwise surface error
      if (!/^\d{9,15}$/.test(rawId)) {
        return {
          synced: false,
          method: "error",
          listingId: rawId,
          quantity: cleanQty,
          warning: formatFriendlyEbayError(restErr),
        };
      }
    }
  }

  // 2. Trading API path for Seller Hub / mobile app fixed-price listings (12-digit ItemID)
  if (!/^\d{9,15}$/.test(rawId)) {
    return {
      synced: false,
      method: "error",
      listingId: rawId,
      quantity: cleanQty,
      warning:
        "No live numeric eBay Item ID or Inventory Offer found — quantity saved locally only.",
    };
  }

  const readLiveQty = async (
    siteId: string
  ): Promise<{ available: number | null; sold: number; total: number | null }> => {
    try {
      const xml = await ebayTradingRequest(
        "GetItem",
        `<ItemID>${rawId}</ItemID>
         <OutputSelector>Item.Quantity</OutputSelector>
         <OutputSelector>Item.SellingStatus.QuantitySold</OutputSelector>`,
        siteId
      );
      const totalRaw = Number(extractXmlTag(xml, "Quantity"));
      const soldRaw = Number(extractXmlTag(xml, "QuantitySold") || 0);
      const sold = Number.isFinite(soldRaw) && soldRaw >= 0 ? Math.floor(soldRaw) : 0;
      if (Number.isFinite(totalRaw) && totalRaw >= 0) {
        return {
          available: Math.max(0, Math.floor(totalRaw) - sold),
          sold,
          total: Math.floor(totalRaw),
        };
      }
      return { available: null, sold, total: null };
    } catch {
      return { available: null, sold: 0, total: null };
    }
  };

  let activeSiteId = "0";
  let lastErr: unknown = null;

  // 2a. Primary: ReviseInventoryStatus sets exact AVAILABLE quantity directly (excluding sold units)
  try {
    await ebayTradingRequest(
      "ReviseInventoryStatus",
      `<InventoryStatus>
        <ItemID>${rawId}</ItemID>
        <Quantity>${cleanQty}</Quantity>
      </InventoryStatus>`,
      activeSiteId
    );
    const live = await readLiveQty(activeSiteId);
    if (live.available === cleanQty || live.available === null) {
      return {
        synced: true,
        method: "trading",
        listingId: rawId,
        quantity: cleanQty,
        liveEbayQuantity: live.available ?? cleanQty,
        liveEbaySold: live.sold,
      };
    }
  } catch (err) {
    lastErr = err;
    const rawMsg = err instanceof Error ? err.message : String(err || "");
    if (/\bsite\b/i.test(rawMsg)) {
      const details = await fetchEbayItemDetails(rawId).catch(() => null);
      if (details?.siteId && details.siteId !== "0") {
        activeSiteId = details.siteId;
      }
    }
  }

  // 2b. Fallback: ReviseFixedPriceItem takes TOTAL quantity (available + already sold)
  try {
    const before = await readLiveQty(activeSiteId);
    const totalToSet = cleanQty + before.sold;
    await ebayTradingRequest(
      "ReviseFixedPriceItem",
      `<Item>
        <ItemID>${rawId}</ItemID>
        <Quantity>${totalToSet}</Quantity>
      </Item>`,
      activeSiteId
    );
    const after = await readLiveQty(activeSiteId);
    if (after.available === cleanQty || after.available === null) {
      return {
        synced: true,
        method: "trading",
        listingId: rawId,
        quantity: cleanQty,
        liveEbayQuantity: after.available ?? cleanQty,
        liveEbaySold: after.sold,
      };
    }
    return {
      synced: false,
      method: "error",
      listingId: rawId,
      quantity: cleanQty,
      liveEbayQuantity: after.available,
      liveEbaySold: after.sold,
      warning: `eBay accepted the update but live listing #${rawId} still reports Qty ${after.available}.`,
    };
  } catch (fallbackErr) {
    return {
      synced: false,
      method: "error",
      listingId: rawId,
      quantity: cleanQty,
      warning: formatFriendlyEbayError(fallbackErr || lastErr),
    };
  }
}

/**
 * Executes TRUE End & Sell Similar on eBay so eBay assigns a brand-new 12-digit
 * eBay Item Number and fresh "Newly Listed" Cassini boost.
 * - For Inventory API offers: withdraw -> delete -> create fresh offer -> publish.
 * - For Seller Hub / Trading API listings: EndFixedPriceItem -> RelistFixedPriceItem
 *   (which mints a brand-new 12-digit ItemID with optional updated StartPrice,
 *   Title, ItemSpecifics, Package Weight/Dims, and reconciled Best Offer thresholds).
 */
export async function endAndSellSimilarEbayOffer(params: {
  offerId: string;
  sku?: string;
  newPrice?: number;
  newTitle?: string;
  weightOz?: number;
  lengthIn?: number;
  widthIn?: number;
  heightIn?: number;
  addItemSpecifics?: Array<{ name: string; value: string }>;
  bestOfferAutoAcceptPrice?: number | null;
  minimumBestOfferPrice?: number | null;
}): Promise<{
  previousOfferId: string;
  previousListingId: string | null;
  newOfferId: string;
  newListingId: string;
  newExternalUrl: string;
  bestOfferNote?: string | null;
}> {
  const {
    offerId: rawId,
    sku,
    newPrice,
    newTitle,
    weightOz,
    lengthIn,
    widthIn,
    heightIn,
    addItemSpecifics,
    bestOfferAutoAcceptPrice,
    minimumBestOfferPrice,
  } = params;
  const cleanNewTitle = newTitle?.trim().slice(0, 80) || "";
  const cleanAddSpecs = (addItemSpecifics || []).filter(
    (s) => s.name?.trim() && s.value?.trim()
  );
  const hasPkgOverride =
    (typeof weightOz === "number" && weightOz > 0) ||
    (typeof lengthIn === "number" && lengthIn > 0);
  const hasBestOfferOverride =
    bestOfferAutoAcceptPrice !== undefined ||
    minimumBestOfferPrice !== undefined;
  const { webBase } = getEbayBaseUrls();
  const invOfferId = await resolveInventoryOfferId(rawId, sku);

  if (invOfferId) {
    const existingOffer = await ebayRequest<Record<string, unknown>>(
      `/sell/inventory/v1/offer/${encodeURIComponent(invOfferId)}`
    );

    const previousListingId =
      ((existingOffer.listing as Record<string, unknown> | undefined)
        ?.listingId as string | undefined) ?? null;

    await ebayRequest(
      `/sell/inventory/v1/offer/${encodeURIComponent(invOfferId)}/withdraw`,
      { method: "POST" }
    );

    await ebayRequest(
      `/sell/inventory/v1/offer/${encodeURIComponent(invOfferId)}`,
      { method: "DELETE" }
    );

    // If title, specifics, or weight changed on Inventory API, update the inventory item first
    if ((cleanNewTitle || cleanAddSpecs.length > 0 || hasPkgOverride) && sku) {
      try {
        const invItem = await ebayRequest<Record<string, unknown>>(
          `/sell/inventory/v1/inventory_item/${encodeURIComponent(sku)}`
        );
        const prod =
          (invItem.product as Record<string, unknown> | undefined) || {};
        const aspects = {
          ...((prod.aspects as Record<string, string[]> | undefined) || {}),
        };
        for (const s of cleanAddSpecs) {
          aspects[s.name.trim()] = [s.value.trim().slice(0, 65)];
        }
        const nextPkg = {
          ...((invItem.packageWeightAndSize as Record<string, unknown> | undefined) ||
            {}),
        };
        if (typeof weightOz === "number" && weightOz > 0) {
          nextPkg.weight = { value: roundCurrency(weightOz), unit: "OUNCE" };
        }
        if (
          typeof lengthIn === "number" &&
          lengthIn > 0 &&
          typeof widthIn === "number" &&
          widthIn > 0 &&
          typeof heightIn === "number" &&
          heightIn > 0
        ) {
          nextPkg.dimensions = {
            length: lengthIn,
            width: widthIn,
            height: heightIn,
            unit: "INCH",
          };
        }
        await ebayRequest(
          `/sell/inventory/v1/inventory_item/${encodeURIComponent(sku)}`,
          {
            method: "PUT",
            body: JSON.stringify({
              ...invItem,
              product: {
                ...prod,
                ...(cleanNewTitle ? { title: cleanNewTitle } : {}),
                ...(cleanAddSpecs.length > 0 ? { aspects } : {}),
              },
              ...(hasPkgOverride ? { packageWeightAndSize: nextPkg } : {}),
            }),
          }
        );
      } catch (err) {
        console.warn("[ebay] Inventory item update warning:", err);
      }
    }

    const clonePayload: Record<string, unknown> = { ...existingOffer };
    delete clonePayload.offerId;
    delete clonePayload.status;
    delete clonePayload.listing;
    delete clonePayload.listingStartDate;

    const existingPricing =
      (clonePayload.pricingSummary as Record<string, unknown> | undefined) ||
      {};
    const prevPriceVal = Number(
      (existingPricing.price as { value?: string } | undefined)?.value || 0
    );
    const effectiveTargetPrice =
      typeof newPrice === "number" && newPrice > 0
        ? roundCurrency(newPrice)
        : prevPriceVal;

    if (typeof newPrice === "number" && newPrice > 0) {
      clonePayload.pricingSummary = {
        ...existingPricing,
        price: {
          value: effectiveTargetPrice.toFixed(2),
          currency: "USD",
        },
      };
    }

    // Reconcile Inventory API Best Offer terms against the new price
    let bestOfferNote: string | null = null;
    const policies =
      (clonePayload.listingPolicies as Record<string, unknown> | undefined) ||
      null;
    const bestOfferTerms =
      (policies?.bestOfferTerms as Record<string, unknown> | undefined) || null;
    if (
      effectiveTargetPrice > 0 &&
      (bestOfferTerms || hasBestOfferOverride)
    ) {
      const existingAuto = Number(
        (bestOfferTerms?.autoAcceptPrice as { value?: string } | undefined)
          ?.value || 0
      );
      const existingMin = Number(
        (bestOfferTerms?.autoDeclinePrice as { value?: string } | undefined)
          ?.value || 0
      );
      const plan = resolveBestOfferPlan({
        targetPrice: effectiveTargetPrice,
        previousPrice: prevPriceVal > 0 ? prevPriceVal : null,
        existingAutoAccept: existingAuto > 0 ? existingAuto : null,
        existingMinOffer: existingMin > 0 ? existingMin : null,
        requestedAutoAccept: bestOfferAutoAcceptPrice,
        requestedMinOffer: minimumBestOfferPrice,
      });
      bestOfferNote = plan.note;
      if (
        plan.autoAcceptToSet !== null ||
        plan.minOfferToSet !== null ||
        plan.deleteAutoAccept ||
        plan.deleteMinOffer
      ) {
        const nextTerms: Record<string, unknown> = {
          bestOfferEnabled: true,
          ...(bestOfferTerms || {}),
        };
        if (plan.deleteAutoAccept) delete nextTerms.autoAcceptPrice;
        else if (plan.autoAcceptToSet !== null) {
          nextTerms.autoAcceptPrice = {
            value: plan.autoAcceptToSet.toFixed(2),
            currency: "USD",
          };
        }
        if (plan.deleteMinOffer) delete nextTerms.autoDeclinePrice;
        else if (plan.minOfferToSet !== null) {
          nextTerms.autoDeclinePrice = {
            value: plan.minOfferToSet.toFixed(2),
            currency: "USD",
          };
        }
        clonePayload.listingPolicies = {
          ...(policies || {}),
          bestOfferTerms: nextTerms,
        };
      }
    }

    const created = await ebayRequest<{ offerId: string }>(
      `/sell/inventory/v1/offer`,
      {
        method: "POST",
        body: JSON.stringify(clonePayload),
      }
    );

    const published = await ebayRequest<{ listingId: string }>(
      `/sell/inventory/v1/offer/${encodeURIComponent(created.offerId)}/publish`,
      { method: "POST" }
    );

    return {
      previousOfferId: invOfferId,
      previousListingId,
      newOfferId: created.offerId,
      newListingId: published.listingId,
      newExternalUrl: `${webBase}/${published.listingId}`,
      bestOfferNote,
    };
  }

  // Seller Hub / Trading API path:
  // ALWAYS fetch live GetItem details BEFORE ending the listing whenever price,
  // Best Offer rules, Item Specifics, or Package Details are involved so we:
  // 1) Safely merge ItemSpecifics without wiping existing fields
  // 2) Auto-adjust or clear any Best Offer Auto-Accept / Minimum Best Offer rules
  //    that are >= the new StartPrice (preventing eBay from rejecting the relist!)
  const existingDetails = await fetchEbayItemDetails(rawId);

  let mergedSpecsXml = "";
  let pkgOverrideXml = "";

  if (cleanAddSpecs.length > 0) {
    const mergedMap = new Map<string, { name: string; values: string[] }>();
    for (const [k, vals] of Object.entries(
      existingDetails?.itemSpecifics || {}
    )) {
      if (k.trim() && Array.isArray(vals) && vals.length > 0) {
        mergedMap.set(k.trim().toLowerCase(), { name: k.trim(), values: vals });
      }
    }
    for (const s of cleanAddSpecs) {
      const key = s.name.trim().toLowerCase();
      mergedMap.set(key, {
        name: s.name.trim().slice(0, 40),
        values: [s.value.trim().slice(0, 65)],
      });
    }
    const nvlXml = [...mergedMap.values()]
      .slice(0, 35)
      .map(
        (entry) => `      <NameValueList>
        <Name>${escapeXml(entry.name)}</Name>
        ${entry.values
          .slice(0, 5)
          .map((v) => `<Value>${escapeXml(v.slice(0, 65))}</Value>`)
          .join("\n        ")}
      </NameValueList>`
      )
      .join("\n");
    if (nvlXml) {
      mergedSpecsXml = `<ItemSpecifics>\n${nvlXml}\n    </ItemSpecifics>`;
    }
  }

  if (hasPkgOverride) {
    const finalOz = Math.max(
      1,
      Math.round(weightOz || existingDetails?.weightOz || 12)
    );
    const wMajor = Math.floor(finalOz / 16);
    const wMinor = finalOz % 16;
    const finalLen = Math.max(
      1,
      Math.round(lengthIn || existingDetails?.lengthIn || 10)
    );
    const finalWid = Math.max(
      1,
      Math.round(widthIn || existingDetails?.widthIn || 8)
    );
    const finalHgt = Math.max(
      1,
      Math.round(heightIn || existingDetails?.heightIn || 4)
    );
    pkgOverrideXml = `<ShippingPackageDetails>
      <MeasurementUnit>English</MeasurementUnit>
      <PackageDepth unit="in">${finalHgt}</PackageDepth>
      <PackageLength unit="in">${finalLen}</PackageLength>
      <PackageWidth unit="in">${finalWid}</PackageWidth>
      <WeightMajor unit="lbs">${wMajor}</WeightMajor>
      <WeightMinor unit="oz">${wMinor}</WeightMinor>
    </ShippingPackageDetails>`;
  }

  const effectiveTargetPrice =
    typeof newPrice === "number" && newPrice > 0
      ? roundCurrency(newPrice)
      : existingDetails?.currentPrice ?? 0;

  const bestOfferPlan =
    effectiveTargetPrice > 0
      ? resolveBestOfferPlan({
          targetPrice: effectiveTargetPrice,
          previousPrice: existingDetails?.currentPrice ?? null,
          existingAutoAccept: existingDetails?.bestOfferAutoAcceptPrice ?? null,
          existingMinOffer: existingDetails?.minimumBestOfferPrice ?? null,
          requestedAutoAccept: bestOfferAutoAcceptPrice,
          requestedMinOffer: minimumBestOfferPrice,
        })
      : {
          autoAcceptToSet: null,
          minOfferToSet: null,
          deleteAutoAccept: false,
          deleteMinOffer: false,
          listingDetailsXml: "",
          deletedFieldsXml: "",
          note: null,
        };

  const listingSiteId = existingDetails?.siteId || "0";

  // EndFixedPriceItem -> RelistFixedPriceItem (fresh 12-digit ItemID)
  // Tolerate "already ended" so a previously interrupted relist can recover cleanly!
  try {
    await ebayTradingRequest(
      "EndFixedPriceItem",
      `<ItemID>${rawId}</ItemID>
       <EndingReason>NotAvailable</EndingReason>`,
      listingSiteId
    );
  } catch (endErr) {
    const endMsg = endErr instanceof Error ? endErr.message : String(endErr || "");
    if (
      !/already\s*(been\s*)?(ended|closed)|has\s*(already\s*)?ended|listing\s*is\s*closed|cannot\s*be\s*ended|closed|1047/i.test(
        endMsg
      )
    ) {
      throw endErr;
    }
    console.warn(`[ebay] EndFixedPriceItem(${rawId}) already ended — continuing to Relist:`, endMsg);
  }

  const titleOverrideXml = cleanNewTitle
    ? `<Title>${escapeXml(cleanNewTitle)}</Title>`
    : "";
  const priceOverrideXml =
    typeof newPrice === "number" && newPrice > 0
      ? `<StartPrice currencyID="USD">${roundCurrency(newPrice).toFixed(2)}</StartPrice>`
      : "";

  const buildBaseRelistXml = (specsXml: string) => `
      <ItemID>${rawId}</ItemID>
      ${titleOverrideXml}
      ${priceOverrideXml}
      ${specsXml}
      ${pkgOverrideXml}`;

  let finalBestOfferNote = bestOfferPlan.note;

  // Executes RelistFixedPriceItem with full Best Offer fallback ladder for a given ItemSpecifics XML
  const attemptRelistWithSpecs = async (specsXml: string): Promise<string> => {
    const baseFieldsXml = buildBaseRelistXml(specsXml);

    // Fallback ladder when eBay says Best Offer is unavailable/disabled for the category or listing type:
    // A) Explicitly set BestOfferEnabled=false (overrides inherited BestOfferEnabled=true)
    // B) Set BestOfferEnabled=false AND delete inherited auto-accept / min-offer thresholds
    // C) Bare relist omitting all BestOfferDetails, ListingDetails, and DeletedField tags
    const relistWithoutBestOffer = async (): Promise<string> => {
      try {
        return await ebayTradingRequest(
          "RelistFixedPriceItem",
          `<Item>${baseFieldsXml}
      <BestOfferDetails>
        <BestOfferEnabled>false</BestOfferEnabled>
      </BestOfferDetails>
    </Item>`,
          listingSiteId
        );
      } catch (errA) {
        if (!isBestOfferUnavailableError(errA) && !isBestOfferThresholdError(errA)) {
          throw errA;
        }
        try {
          return await ebayTradingRequest(
            "RelistFixedPriceItem",
            `<Item>${baseFieldsXml}
      <BestOfferDetails>
        <BestOfferEnabled>false</BestOfferEnabled>
      </BestOfferDetails>
    </Item>
    <DeletedField>Item.ListingDetails.BestOfferAutoAcceptPrice</DeletedField>
    <DeletedField>Item.ListingDetails.MinimumBestOfferPrice</DeletedField>`,
            listingSiteId
          );
        } catch (errB) {
          if (!isBestOfferUnavailableError(errB) && !isBestOfferThresholdError(errB)) {
            throw errB;
          }
          return await ebayTradingRequest(
            "RelistFixedPriceItem",
            `<Item>${baseFieldsXml}
    </Item>`,
            listingSiteId
          );
        }
      }
    };

    try {
      return await ebayTradingRequest(
        "RelistFixedPriceItem",
        `<Item>${baseFieldsXml}
      ${bestOfferPlan.listingDetailsXml}
    </Item>
    ${bestOfferPlan.deletedFieldsXml}`,
        listingSiteId
      );
    } catch (relistErr) {
      if (isBestOfferUnavailableError(relistErr)) {
        console.warn(
          `[ebay] RelistFixedPriceItem(${rawId}) hit Best Offer unavailable for category/listing type — retrying with Best Offer disabled:`,
          relistErr
        );
        finalBestOfferNote =
          "Best Offer disabled (not supported by this eBay category/listing type)";
        return await relistWithoutBestOffer();
      }
      if (isBestOfferThresholdError(relistErr)) {
        // Last-resort failsafe: if eBay still rejects due to Best Offer thresholds,
        // immediately clear BestOfferAutoAcceptPrice & MinimumBestOfferPrice and retry
        // so the ended listing is NEVER left stranded unpublished!
        console.warn(
          `[ebay] RelistFixedPriceItem(${rawId}) hit Best Offer threshold conflict — retrying with cleared Best Offer auto-rules:`,
          relistErr
        );
        try {
          const xml = await ebayTradingRequest(
            "RelistFixedPriceItem",
            `<Item>${baseFieldsXml}
      </Item>
      <DeletedField>Item.ListingDetails.BestOfferAutoAcceptPrice</DeletedField>
      <DeletedField>Item.ListingDetails.MinimumBestOfferPrice</DeletedField>`,
            listingSiteId
          );
          finalBestOfferNote = "Best Offer auto-rules cleared to allow lower price";
          return xml;
        } catch (retryErr) {
          if (isBestOfferUnavailableError(retryErr)) {
            console.warn(
              `[ebay] RelistFixedPriceItem(${rawId}) retry hit Best Offer unavailable — retrying with Best Offer disabled:`,
              retryErr
            );
            finalBestOfferNote =
              "Best Offer disabled (not supported by this eBay category/listing type)";
            return await relistWithoutBestOffer();
          }
          throw retryErr;
        }
      }
      throw relistErr;
    }
  };

  // Auto-repair up to 3 invalid or incompatible Item Specifics (e.g. `"2M" is not a valid value for Size`,
  // or `"Regular" is not a valid Size Type for the Size "5"`) using eBay's Taxonomy API.
  let relistXml = "";
  let currentSpecsXml = mergedSpecsXml;
  let workingSpecsMap: Map<string, { name: string; values: string[] }> | null = null;
  const repairedAspects = new Set<string>();
  const specAdjustmentNotes: string[] = [];

  for (let pass = 0; pass < 4; pass++) {
    try {
      relistXml = await attemptRelistWithSpecs(currentSpecsXml);
      break;
    } catch (passErr) {
      const pairErr = parseIncompatibleAspectPairError(passErr);
      const singleErr = pairErr ? null : parseInvalidItemSpecificError(passErr);
      const targetAspectName = pairErr
        ? pairErr.targetAspect
        : singleErr?.aspectName || "";
      const badValue = pairErr ? pairErr.badValue : singleErr?.badValue || "";
      const aspectKey = targetAspectName.toLowerCase();

      if ((!pairErr && !singleErr) || pass >= 3 || repairedAspects.has(aspectKey)) {
        throw passErr;
      }
      repairedAspects.add(aspectKey);

      const resolution = pairErr
        ? await resolveCompatibleEbayDependentAspect({
            categoryId: existingDetails?.categoryId,
            targetAspect: pairErr.targetAspect,
            badValue: pairErr.badValue,
            driverAspect: pairErr.driverAspect,
            driverValue: pairErr.driverValue,
            siteId: listingSiteId,
          })
        : await resolveValidEbayAspectReplacement({
            categoryId: existingDetails?.categoryId,
            aspectName: singleErr!.aspectName,
            badValue: singleErr!.badValue,
            siteId: listingSiteId,
          });

      if (resolution.action === "unmatched") {
        if (resolution.sampleOptions.length > 0) {
          throw new Error(
            `${passErr instanceof Error ? passErr.message : String(passErr)} Valid eBay options for ${targetAspectName}: ${resolution.sampleOptions.join(", ")}`
          );
        }
        throw passErr;
      }

      if (!workingSpecsMap) {
        workingSpecsMap = new Map<string, { name: string; values: string[] }>();
        for (const [k, vals] of Object.entries(
          existingDetails?.itemSpecifics || {}
        )) {
          if (k.trim() && Array.isArray(vals) && vals.length > 0) {
            workingSpecsMap.set(k.trim().toLowerCase(), {
              name: k.trim(),
              values: [...vals],
            });
          }
        }
        for (const s of cleanAddSpecs) {
          workingSpecsMap.set(s.name.trim().toLowerCase(), {
            name: s.name.trim().slice(0, 40),
            values: [s.value.trim().slice(0, 65)],
          });
        }
      }

      const existingEntry = workingSpecsMap.get(aspectKey);
      if (resolution.action === "replace") {
        workingSpecsMap.set(aspectKey, {
          name: existingEntry?.name || targetAspectName,
          values: [resolution.value],
        });
        specAdjustmentNotes.push(
          `${targetAspectName} "${badValue}" → "${resolution.value}"`
        );
        console.warn(
          `[ebay] RelistFixedPriceItem(${rawId}) auto-adjusted ${targetAspectName}: "${badValue}" -> "${resolution.value}"`
        );
      } else {
        workingSpecsMap.delete(aspectKey);
        specAdjustmentNotes.push(
          `Removed incompatible optional ${targetAspectName} ("${badValue}")`
        );
        console.warn(
          `[ebay] RelistFixedPriceItem(${rawId}) removed incompatible optional ${targetAspectName}: "${badValue}"`
        );
      }

      currentSpecsXml = buildItemSpecificsXml(workingSpecsMap);
    }
  }

  if (specAdjustmentNotes.length > 0) {
    finalBestOfferNote = [finalBestOfferNote, ...specAdjustmentNotes]
      .filter(Boolean)
      .join(" · ");
  }

  const newListingId = extractXmlTag(relistXml, "ItemID") || rawId;
  return {
    previousOfferId: rawId,
    previousListingId: rawId,
    newOfferId: newListingId,
    newListingId,
    newExternalUrl: `${webBase}/${newListingId}`,
    bestOfferNote: finalBestOfferNote,
  };
}

/**
 * Queries eBay's Negotiation API (`find_eligible_items`) to return ONLY the
 * exact 12-digit eBay listingIds that currently have eligible interested buyers
 * and do NOT already have an active seller-initiated offer.
 */
export async function fetchEligibleOfferListingIds(
  maxItems = 1000
): Promise<string[]> {
  const ids: string[] = [];
  const pageSize = 200;

  for (let offset = 0; offset < maxItems; offset += pageSize) {
    const res = await ebayRequest<{
      eligibleItems?: Array<{ listingId?: string }>;
      total?: number;
    }>(
      `/sell/negotiation/v1/find_eligible_items?limit=${pageSize}&offset=${offset}`,
      {
        headers: {
          "X-EBAY-C-MARKETPLACE-ID": "EBAY_US",
        },
      }
    );

    const batch = (res.eligibleItems ?? [])
      .map((i) => i.listingId)
      .filter((id): id is string => Boolean(id));
    ids.push(...batch);

    const total = res.total ?? batch.length;
    if (batch.length < pageSize || ids.length >= total) break;
  }

  return Array.from(new Set(ids));
}

/**
 * Sends a targeted discount offer to interested buyers/watchers via eBay Negotiation API.
 */
export async function sendEbayOfferToWatchers(params: {
  listingId: string;
  discountPct: number;
  message?: string;
}): Promise<{ offersSent: number }> {
  const {
    listingId,
    discountPct,
    message = "Thanks for watching! Grab it today with an exclusive watcher discount.",
  } = params;

  const result = await ebayRequest<{ offers?: Array<{ offerId: string }> }>(
    `/sell/negotiation/v1/send_offer_to_interested_buyers`,
    {
      method: "POST",
      headers: {
        "X-EBAY-C-MARKETPLACE-ID": "EBAY_US",
      },
      body: JSON.stringify({
        allowCounterOffer: false,
        message,
        offeredItems: [
          {
            discountPercentage: String(Math.max(5, Math.round(discountPct))),
            listingId,
            quantity: 1,
          },
        ],
      }),
    }
  );

  return {
    offersSent: result.offers?.length ?? 0,
  };
}

/**
 * Ends an active eBay listing (supports both Inventory API offers and Seller Hub
 * Trading API ItemIDs). Used by Phase 4 anti-double-sell when an item sells elsewhere.
 */
export async function withdrawEbayOffer(
  offerOrListingId: string,
  sku?: string
): Promise<void> {
  const invOfferId = await resolveInventoryOfferId(offerOrListingId, sku);
  if (invOfferId) {
    await ebayRequest(
      `/sell/inventory/v1/offer/${encodeURIComponent(invOfferId)}/withdraw`,
      { method: "POST" }
    );
    return;
  }

  await ebayTradingRequest(
    "EndFixedPriceItem",
    `<ItemID>${offerOrListingId}</ItemID>
     <EndingReason>NotAvailable</EndingReason>`
  );
}

let cachedCpsCampaignId: string | null = null;

interface EbayCampaignRecord {
  campaignId: string;
  campaignName?: string;
  campaignStatus?: string;
  marketplaceId?: string;
  fundingStrategy?: {
    fundingModel?: string;
    bidPercentage?: string;
  };
  campaignCriterion?: {
    selectionRules?: unknown[];
    autoSelectFutureInventory?: boolean;
  };
}

/**
 * Resolves the eBay Promoted Listings General (`COST_PER_SALE`) key-based campaign ID:
 * 1. Uses explicit `campaignId` arg or `EBAY_AD_CAMPAIGN_ID` env var if set.
 * 2. Otherwise queries running `COST_PER_SALE` campaigns on `EBAY_US` and reuses
 *    an existing key-based campaign (preferring "Reseller Command Center Auto-Promote").
 * 3. If none exists, creates a new key-based `COST_PER_SALE` campaign automatically.
 */
async function resolveOrCreateCpsCampaignId(
  adRatePct: number,
  explicitCampaignId?: string
): Promise<string> {
  const configured =
    explicitCampaignId?.trim() || process.env.EBAY_AD_CAMPAIGN_ID?.trim();
  if (configured) return configured;
  if (cachedCpsCampaignId) return cachedCpsCampaignId;

  const listRes = await ebayRequest<{ campaigns?: EbayCampaignRecord[] }>(
    `/sell/marketing/v1/ad_campaign?campaign_status=RUNNING&funding_strategy=COST_PER_SALE&limit=50`
  );

  const runningKeyBased = (listRes.campaigns ?? []).filter(
    (c) =>
      c.campaignStatus === "RUNNING" &&
      (!c.marketplaceId || c.marketplaceId === "EBAY_US") &&
      (!c.fundingStrategy?.fundingModel ||
        c.fundingStrategy.fundingModel === "COST_PER_SALE") &&
      !c.campaignCriterion?.selectionRules?.length &&
      !c.campaignCriterion?.autoSelectFutureInventory
  );

  const preferred =
    runningKeyBased.find((c) =>
      (c.campaignName || "").toLowerCase().includes("reseller command center")
    ) || runningKeyBased[0];

  if (preferred?.campaignId) {
    cachedCpsCampaignId = preferred.campaignId;
    return preferred.campaignId;
  }

  // Create a dedicated key-based Promoted Listings General (CPS) campaign automatically
  const token = await getEbayAccessToken();
  const { apiBase } = getEbayBaseUrls();
  const createRes = await fetch(`${apiBase}/sell/marketing/v1/ad_campaign`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "Content-Language": "en-US",
      Accept: "application/json",
    },
    body: JSON.stringify({
      campaignName: "Reseller Command Center Auto-Promote",
      marketplaceId: "EBAY_US",
      startDate: new Date().toISOString(),
      fundingStrategy: {
        fundingModel: "COST_PER_SALE",
        bidPercentage: adRatePct.toFixed(1),
      },
    }),
    cache: "no-store",
  });

  if (!createRes.ok) {
    const errText = await createRes.text();
    throw new Error(
      `Failed to create eBay Promoted Listings campaign (${createRes.status}): ${errText}`
    );
  }

  const location = createRes.headers.get("location") || "";
  const idFromHeader = location.split("/").filter(Boolean).at(-1);
  if (idFromHeader) {
    cachedCpsCampaignId = idFromHeader;
    return idFromHeader;
  }

  // Fallback: re-fetch campaigns to pick up the newly created campaign ID
  const afterRes = await ebayRequest<{ campaigns?: EbayCampaignRecord[] }>(
    `/sell/marketing/v1/ad_campaign?campaign_status=RUNNING&funding_strategy=COST_PER_SALE&limit=20`
  );
  const created = (afterRes.campaigns ?? []).find((c) =>
    (c.campaignName || "").toLowerCase().includes("reseller command center")
  );
  if (created?.campaignId) {
    cachedCpsCampaignId = created.campaignId;
    return created.campaignId;
  }

  throw new Error(
    "Created eBay ad campaign but could not read its campaign ID from response."
  );
}

/**
 * Fetches live Promoted Listings General (`COST_PER_SALE`) ad rates for all
 * active ads across the seller's running campaigns so Sync eBay shows real
 * promoted percentages (e.g., 2%, 4%, 7%) instead of 0%.
 */
export async function fetchActivePromotedRates(): Promise<Map<string, number>> {
  const rates = new Map<string, number>();
  try {
    const listRes = await ebayRequest<{ campaigns?: EbayCampaignRecord[] }>(
      `/sell/marketing/v1/ad_campaign?campaign_status=RUNNING&funding_strategy=COST_PER_SALE&limit=50`
    );

    const campaigns = (listRes.campaigns ?? []).filter(
      (c) => c.campaignStatus === "RUNNING"
    );

    for (const c of campaigns) {
      for (let offset = 0; offset < 2500; offset += 500) {
        const adsRes = await ebayRequest<{
          ads?: Array<{
            listingId?: string;
            bidPercentage?: string;
            adStatus?: string;
          }>;
          total?: number;
        }>(
          `/sell/marketing/v1/ad_campaign/${encodeURIComponent(c.campaignId)}/ad?limit=500&offset=${offset}`
        );
        const ads = adsRes.ads ?? [];
        for (const ad of ads) {
          if (!ad.listingId) continue;
          if (ad.adStatus && ad.adStatus !== "ACTIVE") continue;
          const pct = Number(ad.bidPercentage ?? 0);
          if (pct > 0) {
            rates.set(ad.listingId, pct);
          }
        }
        if (ads.length < 500) break;
      }
    }
  } catch (err) {
    console.warn(
      "[ebay] Could not fetch promoted listing rates:",
      err instanceof Error ? err.message : err
    );
  }
  return rates;
}

interface EbayTrafficReportResponse {
  header?: {
    dimensionKeys?: Array<{ key?: string }>;
    metrics?: Array<{ key?: string }>;
  };
  records?: Array<{
    dimensionValues?: Array<{ value?: string; applicable?: boolean }>;
    metricValues?: Array<{ value?: number | string; applicable?: boolean }>;
  }>;
}

function formatPacificYmd(date: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Los_Angeles",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  })
    .format(date)
    .replace(/-/g, "");
}

/**
 * Fetches real 30-day listing views (`LISTING_VIEWS_TOTAL`) and total
 * impressions (`TOTAL_IMPRESSION_TOTAL` / `LISTING_IMPRESSION_TOTAL`) from
 * eBay Sell Analytics `GET /sell/analytics/v1/traffic_report`.
 * Replaces deprecated Trading API `HitCount` (which eBay now returns as 0).
 */
export async function fetchEbayListingTrafficStats(
  listingIds: string[],
  lookbackDays = 30
): Promise<{
  stats: Map<string, { views: number; impressions: number }>;
  status: "ok" | "missing_scope" | "error";
  warning?: string;
}> {
  const stats = new Map<string, { views: number; impressions: number }>();
  const cleanIds = Array.from(
    new Set(
      listingIds
        .map((id) => String(id || "").trim())
        .filter((id) => /^\d{9,15}$/.test(id))
    )
  );

  if (cleanIds.length === 0) {
    return { stats, status: "ok" };
  }

  const batchSize = 150;
  const batches: string[][] = [];
  for (let i = 0; i < cleanIds.length; i += batchSize) {
    batches.push(cleanIds.slice(i, i + batchSize));
  }

  const safeDays = Math.max(1, Math.min(90, Math.floor(lookbackDays)));
  const buildDateRange = (endOffsetDays: number) => {
    const endDate = new Date(Date.now() - endOffsetDays * 86_400_000);
    const startDate = new Date(
      endDate.getTime() - (safeDays - 1) * 86_400_000
    );
    return {
      startYmd: formatPacificYmd(startDate),
      endYmd: formatPacificYmd(endDate),
    };
  };

  type ReportConfig = {
    includeMarketplace: boolean;
    metrics: string;
    endOffsetDays: number;
  };

  const buildPath = (ids: string[], cfg: ReportConfig) => {
    const { startYmd, endYmd } = buildDateRange(cfg.endOffsetDays);
    const filterParts: string[] = [];
    if (cfg.includeMarketplace) {
      filterParts.push(`marketplace_ids:${encodeURIComponent("{EBAY_US}")}`);
    }
    filterParts.push(
      `listing_ids:${encodeURIComponent(`{${ids.join("|")}}`)}`
    );
    filterParts.push(
      `date_range:${encodeURIComponent(`[${startYmd}..${endYmd}]`)}`
    );
    return `/sell/analytics/v1/traffic_report?dimension=LISTING&filter=${filterParts.join(",")}&metric=${encodeURIComponent(cfg.metrics)}`;
  };

  const ingestReport = (res: EbayTrafficReportResponse) => {
    const metricKeys = (res.header?.metrics ?? []).map((m) =>
      String(m.key || "")
    );
    const viewsIdx = metricKeys.indexOf("LISTING_VIEWS_TOTAL");
    const totalImpIdx = metricKeys.indexOf("TOTAL_IMPRESSION_TOTAL");
    const listingImpIdx = metricKeys.indexOf("LISTING_IMPRESSION_TOTAL");
    const impIdx = totalImpIdx !== -1 ? totalImpIdx : listingImpIdx;

    for (const rec of res.records ?? []) {
      const lid = String(rec.dimensionValues?.[0]?.value || "").trim();
      if (!lid) continue;
      const viewsRaw =
        viewsIdx >= 0 ? rec.metricValues?.[viewsIdx]?.value : undefined;
      const impRaw =
        impIdx >= 0 ? rec.metricValues?.[impIdx]?.value : undefined;
      const views = Math.max(0, Math.round(Number(viewsRaw ?? 0) || 0));
      const impressions = Math.max(0, Math.round(Number(impRaw ?? 0) || 0));
      stats.set(lid, { views, impressions });
    }
  };

  const candidateConfigs: ReportConfig[] = [
    {
      includeMarketplace: false,
      metrics: "LISTING_VIEWS_TOTAL,TOTAL_IMPRESSION_TOTAL",
      endOffsetDays: 0,
    },
    {
      includeMarketplace: true,
      metrics: "LISTING_VIEWS_TOTAL,TOTAL_IMPRESSION_TOTAL",
      endOffsetDays: 0,
    },
    {
      includeMarketplace: false,
      metrics: "LISTING_VIEWS_TOTAL,LISTING_IMPRESSION_TOTAL",
      endOffsetDays: 1,
    },
    {
      includeMarketplace: true,
      metrics: "LISTING_VIEWS_TOTAL,LISTING_IMPRESSION_TOTAL",
      endOffsetDays: 1,
    },
  ];

  // Probe the first batch to lock in the working filter/metric combination
  let winningConfig: ReportConfig | null = null;
  let lastErrorMsg = "";
  for (const cfg of candidateConfigs) {
    try {
      const firstRes = await ebayRequest<EbayTrafficReportResponse>(
        buildPath(batches[0], cfg)
      );
      ingestReport(firstRes);
      winningConfig = cfg;
      break;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err || "");
      lastErrorMsg = msg;
      if (/\b403\b|access denied|insufficient permissions|unauthorized|scope/i.test(msg)) {
        console.warn("[ebay] Analytics traffic_report missing OAuth scope:", msg);
        return {
          stats,
          status: "missing_scope",
          warning:
            "Reconnect eBay once to grant Analytics permission for 30-day Views.",
        };
      }
      // On 400/parameter issues, try next fallback config
    }
  }

  if (!winningConfig) {
    console.warn(
      "[ebay] Could not fetch Analytics traffic_report views:",
      lastErrorMsg
    );
    return {
      stats,
      status: "error",
      warning: lastErrorMsg || "Could not fetch eBay 30-day traffic report.",
    };
  }

  // Fetch remaining batches in small parallel chunks of 4
  const remaining = batches.slice(1);
  for (let i = 0; i < remaining.length; i += 4) {
    const chunk = remaining.slice(i, i + 4);
    await Promise.all(
      chunk.map(async (batch) => {
        try {
          const res = await ebayRequest<EbayTrafficReportResponse>(
            buildPath(batch, winningConfig!)
          );
          ingestReport(res);
        } catch (err) {
          console.warn(
            "[ebay] Analytics traffic_report batch warning:",
            err instanceof Error ? err.message : err
          );
        }
      })
    );
  }

  return { stats, status: "ok" };
}

/**
 * Promotes an active eBay listing via eBay Sell Marketing API (Promoted Listings General / CPS).
 * Automatically discovers or creates a running COST_PER_SALE campaign when
 * `EBAY_AD_CAMPAIGN_ID` is not set, and updates the ad bid rate cleanly via
 * `bulk_update_ads_bid_by_listing_id` if the listing is already promoted (Error 35036).
 */
export async function promoteEbayListing(params: {
  listingId: string;
  adRatePct?: number;
  campaignId?: string;
}): Promise<{ adId: string; adRatePct: number; campaignId: string }> {
  const adRate = Math.max(2, Math.min(20, roundCurrency(params.adRatePct ?? 4)));
  const bidStr = adRate.toFixed(1);
  const campaignId = await resolveOrCreateCpsCampaignId(
    adRate,
    params.campaignId
  );

  const tryUpdateBidInCampaign = async (targetCampaignId: string) => {
    const updRes = await ebayRequest<{
      responses?: Array<{
        statusCode?: number;
        listingId?: string;
        errors?: Array<{ message?: string }>;
      }>;
    }>(
      `/sell/marketing/v1/ad_campaign/${encodeURIComponent(targetCampaignId)}/bulk_update_ads_bid_by_listing_id`,
      {
        method: "POST",
        body: JSON.stringify({
          requests: [
            {
              listingId: params.listingId,
              bidPercentage: bidStr,
            },
          ],
        }),
      }
    );
    const first = updRes.responses?.[0];
    if (!first || (first.statusCode && first.statusCode >= 200 && first.statusCode < 300)) {
      return {
        adId: `updated-${params.listingId}`,
        adRatePct: adRate,
        campaignId: targetCampaignId,
      };
    }
    return null;
  };

  try {
    const res = await ebayRequest<{ adId?: string }>(
      `/sell/marketing/v1/ad_campaign/${encodeURIComponent(campaignId)}/ad`,
      {
        method: "POST",
        body: JSON.stringify({
          listingId: params.listingId,
          bidPercentage: bidStr,
        }),
      }
    );

    return {
      adId: res.adId || `ad-${params.listingId}`,
      adRatePct: adRate,
      campaignId,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // Error 35036 / 35048 / 35049: Ad for this listingId already exists in a campaign
    if (
      msg.includes("35036") ||
      msg.includes("35048") ||
      msg.includes("35049") ||
      msg.toLowerCase().includes("already exists") ||
      msg.toLowerCase().includes("already")
    ) {
      // 1. Try updating bid directly in the primary campaign first
      const directUpdate = await tryUpdateBidInCampaign(campaignId).catch(
        () => null
      );
      if (directUpdate) return directUpdate;

      // 2. Otherwise locate which campaign owns this listing and update bid there
      const found = await ebayRequest<{
        campaigns?: Array<{ campaignId?: string }>;
      }>(
        `/sell/marketing/v1/ad_campaign/find_campaign_by_ad_reference?listing_id=${encodeURIComponent(params.listingId)}`
      );
      const otherCampaignId = found.campaigns?.[0]?.campaignId;
      if (otherCampaignId) {
        const otherUpdate = await tryUpdateBidInCampaign(otherCampaignId);
        if (otherUpdate) return otherUpdate;
      }
    }
    throw err;
  }
}

export interface NormalizedEbaySaleLine {
  externalOrderId: string;
  legacyItemId: string | null;
  sku: string;
  title: string;
  quantity: number;
  grossSalePrice: number;
  marketplaceFees: number;
  shippingCost: number;
  refundAmount: number;
  fulfillmentStatus: "to_ship" | "shipped" | "returned" | "partial_refund" | "unpaid";
  trackingNumber: string | null;
  shippedAt: string | null;
  returnReason: string | null;
  soldAt: string;
  buyerCity?: string | null;
  buyerState?: string | null;
  buyerPostal?: string | null;
  buyerCountry?: string | null;
}

interface EbayFulfillmentOrder {
  orderId: string;
  creationDate: string;
  lastModifiedDate?: string;
  orderFulfillmentStatus?: "FULFILLED" | "IN_PROGRESS" | "NOT_STARTED";
  orderPaymentStatus?: "PAID" | "PENDING" | "FAILED" | "FULLY_REFUNDED" | "PARTIALLY_REFUNDED";
  cancelStatus?: {
    cancelState?: "CANCELED" | "IN_PROGRESS" | "NONE_REQUESTED";
    cancelRequests?: Array<{ cancelReason?: string }>;
  };
  pricingSummary?: {
    priceSubtotal?: { value?: string };
    deliveryCost?: { value?: string };
    total?: { value?: string };
  };
  totalMarketplaceFee?: { value?: string };
  paymentSummary?: {
    refunds?: Array<{
      refundStatus?: string;
      amount?: { value?: string };
    }>;
  };
  fulfillmentStartInstructions?: Array<{
    shippingStep?: {
      shipTo?: {
        contactAddress?: {
          city?: string;
          stateOrProvince?: string;
          postalCode?: string;
          countryCode?: string;
        };
      };
    };
  }>;
  lineItems?: Array<{
    lineItemId?: string;
    legacyItemId?: string;
    sku?: string;
    title?: string;
    quantity?: number;
    lineItemCost?: { value?: string };
    deliveryCost?: { shippingCost?: { value?: string } };
    total?: { value?: string };
    lineItemFulfillmentStatus?: "FULFILLED" | "IN_PROGRESS" | "NOT_STARTED";
  }>;
}

/**
 * Fetches historical eBay Seller orders via the Fulfillment API (supports up to 2 years
 * with exact eBay final-value fees & refund totals), falling back to Trading API `GetOrders`
 * (up to 90 days) if Fulfillment API scope is unavailable.
 */
export async function fetchEbaySalesOrders(daysBack = 365): Promise<{
  orders: NormalizedEbaySaleLine[];
  sourceApi: "fulfillment_v1" | "trading_get_orders";
  daysBack: number;
}> {
  const clampedDays = Math.max(7, Math.min(730, Math.round(daysBack)));
  const endDate = new Date();
  const startDate = new Date(endDate.getTime() - clampedDays * 24 * 60 * 60 * 1000);
  const startIso = startDate.toISOString();
  const endIso = endDate.toISOString();

  // 1. Try eBay Fulfillment API (supports up to 2 years + exact totalMarketplaceFee + refunds)
  try {
    const rawOrders: EbayFulfillmentOrder[] = [];
    const limit = 200;
    // Open upper bound prevents minor clock skew from missing orders placed moments ago
    const filter = `creationdate:[${startIso}..]`;

    for (let page = 0; page < 10; page++) {
      const offset = page * limit;
      const res = await ebayRequest<{
        orders?: EbayFulfillmentOrder[];
        total?: number;
      }>(
        `/sell/fulfillment/v1/order?limit=${limit}&offset=${offset}&filter=${encodeURIComponent(filter)}`
      );
      const batch = res.orders || [];
      rawOrders.push(...batch);
      if (batch.length < limit || (res.total && rawOrders.length >= res.total)) {
        break;
      }
    }

    const lines: NormalizedEbaySaleLine[] = [];

    for (const order of rawOrders) {
      const items = order.lineItems || [];
      if (items.length === 0) continue;

      const orderShipping = Number(order.pricingSummary?.deliveryCost?.value || 0);
      const orderFeeRaw =
        order.totalMarketplaceFee?.value !== undefined
          ? Number(order.totalMarketplaceFee.value)
          : null;
      const orderRefundTotal = (order.paymentSummary?.refunds || [])
        .filter((r) => r.refundStatus !== "FAILED")
        .reduce((sum, r) => sum + (Number(r.amount?.value) || 0), 0);

      const rawLineGrosses = items.map((li) => {
        const itemCost = Number(li.lineItemCost?.value || 0);
        const shipCost =
          li.deliveryCost?.shippingCost?.value !== undefined
            ? Number(li.deliveryCost.shippingCost.value)
            : items.length === 1
              ? orderShipping
              : 0;
        return { itemCost, shipCost, gross: roundCurrency(itemCost + shipCost) };
      });
      const totalOrderGross = rawLineGrosses.reduce((s, x) => s + x.gross, 0);

      const isCanceled = order.cancelStatus?.cancelState === "CANCELED";
      const cancelReason =
        order.cancelStatus?.cancelRequests?.[0]?.cancelReason || null;

      const shipAddr =
        order.fulfillmentStartInstructions?.[0]?.shippingStep?.shipTo
          ?.contactAddress;
      const buyerCity = shipAddr?.city?.trim() || null;
      const buyerState = shipAddr?.stateOrProvince?.trim() || null;
      const buyerPostal = shipAddr?.postalCode?.trim() || null;
      const buyerCountry = shipAddr?.countryCode?.trim() || null;

      items.forEach((li, idx) => {
        const { gross, shipCost } = rawLineGrosses[idx];
        const share =
          totalOrderGross > 0 ? gross / totalOrderGross : 1 / items.length;
        const fees =
          orderFeeRaw !== null && Number.isFinite(orderFeeRaw)
            ? roundCurrency(orderFeeRaw * share)
            : roundCurrency(gross * 0.1325 + (idx === 0 ? 0.3 : 0));
        let refund = roundCurrency(orderRefundTotal * share);

        let status: NormalizedEbaySaleLine["fulfillmentStatus"] = "to_ship";
        if (
          isCanceled ||
          order.orderPaymentStatus === "FAILED" ||
          order.orderPaymentStatus === "PENDING"
        ) {
          status = "unpaid";
          if (refund === 0 && isCanceled) refund = gross;
        } else if (
          order.orderPaymentStatus === "FULLY_REFUNDED" ||
          (refund > 0 && refund >= gross - 0.01)
        ) {
          status = "returned";
        } else if (
          order.orderPaymentStatus === "PARTIALLY_REFUNDED" ||
          refund > 0
        ) {
          status = "partial_refund";
        } else if (
          li.lineItemFulfillmentStatus === "FULFILLED" ||
          order.orderFulfillmentStatus === "FULFILLED"
        ) {
          status = "shipped";
        }

        const extOrderId =
          items.length === 1 ? order.orderId : `${order.orderId}#${idx + 1}`;
        const legacyId = li.legacyItemId?.trim() || null;
        const sku =
          (li.sku || "").trim() ||
          (legacyId ? `EBAY-${legacyId}` : `EBAY-ORD-${extOrderId}`);

        lines.push({
          externalOrderId: extOrderId,
          legacyItemId: legacyId,
          sku,
          title: (li.title || "eBay Sold Item").trim(),
          quantity: Math.max(1, Number(li.quantity || 1)),
          grossSalePrice: gross,
          marketplaceFees: fees,
          shippingCost: roundCurrency(shipCost),
          refundAmount: refund,
          fulfillmentStatus: status,
          trackingNumber: null,
          shippedAt:
            status === "shipped"
              ? order.lastModifiedDate || order.creationDate
              : null,
          returnReason: cancelReason,
          soldAt: order.creationDate || new Date().toISOString(),
          buyerCity,
          buyerState,
          buyerPostal,
          buyerCountry,
        });
      });
    }

    return {
      orders: lines,
      sourceApi: "fulfillment_v1",
      daysBack: clampedDays,
    };
  } catch (fulfillmentErr) {
    const msg =
      fulfillmentErr instanceof Error
        ? fulfillmentErr.message
        : String(fulfillmentErr);
    // Only fall back to Trading API GetOrders on permission/scope issues
    if (!msg.includes("401") && !msg.includes("403") && !msg.includes("scope")) {
      throw fulfillmentErr;
    }
  }

  // 2. Fallback: eBay Trading API GetOrders (supports up to 90 days)
  const tradingDays = Math.min(90, clampedDays);
  const tradingStart = new Date(
    endDate.getTime() - tradingDays * 24 * 60 * 60 * 1000
  ).toISOString();
  const lines: NormalizedEbaySaleLine[] = [];

  for (let page = 1; page <= 10; page++) {
    const xml = await ebayTradingRequest(
      "GetOrders",
      `<CreateTimeFrom>${tradingStart}</CreateTimeFrom>
      <CreateTimeTo>${endIso}</CreateTimeTo>
      <OrderRole>Seller</OrderRole>
      <OrderStatus>All</OrderStatus>
      <Pagination>
        <EntriesPerPage>100</EntriesPerPage>
        <PageNumber>${page}</PageNumber>
      </Pagination>`
    );

    const orderBlocks = extractAllXmlTags(xml, "Order");
    for (const ob of orderBlocks) {
      const orderId = extractXmlTag(ob, "OrderID") || "";
      if (!orderId) continue;
      const orderStatus = (extractXmlTag(ob, "OrderStatus") || "").toLowerCase();
      const createdTime =
        extractXmlTag(ob, "CreatedTime") || new Date().toISOString();
      const shippedTime = extractXmlTag(ob, "ShippedTime") || null;
      const orderShipCost = Number(
        extractXmlTag(
          extractXmlTag(ob, "ShippingServiceSelected") || "",
          "ShippingServiceCost"
        ) || 0
      );

      const shipAddrBlock = extractXmlTag(ob, "ShippingAddress") || "";
      const buyerCity =
        decodeXmlEntities(extractXmlTag(shipAddrBlock, "CityName") || "").trim() ||
        null;
      const buyerState =
        decodeXmlEntities(
          extractXmlTag(shipAddrBlock, "StateOrProvince") || ""
        ).trim() || null;
      const buyerPostal =
        decodeXmlEntities(extractXmlTag(shipAddrBlock, "PostalCode") || "").trim() ||
        null;
      const buyerCountry =
        decodeXmlEntities(extractXmlTag(shipAddrBlock, "Country") || "").trim() ||
        null;

      const txBlocks = extractAllXmlTags(ob, "Transaction");
      txBlocks.forEach((tx, idx) => {
        const itemBlock = extractXmlTag(tx, "Item") || "";
        const legacyId = extractXmlTag(itemBlock, "ItemID") || null;
        const title = decodeXmlEntities(
          extractXmlTag(itemBlock, "Title") || "eBay Sold Item"
        );
        const sku =
          decodeXmlEntities(
            extractXmlTag(itemBlock, "SKU") || extractXmlTag(tx, "SKU") || ""
          ).trim() ||
          (legacyId ? `EBAY-${legacyId}` : `EBAY-ORD-${orderId}`);
        const qty = Math.max(1, Number(extractXmlTag(tx, "QuantityPurchased") || 1));
        const unitPrice = Number(extractXmlTag(tx, "TransactionPrice") || 0);
        const lineShip = idx === 0 ? orderShipCost : 0;
        const gross = roundCurrency(unitPrice * qty + lineShip);
        const fvf = Number(extractXmlTag(tx, "FinalValueFee") || 0);
        const fees =
          fvf > 0
            ? roundCurrency(fvf)
            : roundCurrency(gross * 0.1325 + (idx === 0 ? 0.3 : 0));
        const tracking =
          extractXmlTag(tx, "ShipmentTrackingNumber") || null;

        let status: NormalizedEbaySaleLine["fulfillmentStatus"] = "to_ship";
        if (orderStatus.includes("cancel") || orderStatus.includes("inactive")) {
          status = "unpaid";
        } else if (shippedTime || tracking) {
          status = "shipped";
        }

        lines.push({
          externalOrderId:
            txBlocks.length === 1 ? orderId : `${orderId}#${idx + 1}`,
          legacyItemId: legacyId,
          sku,
          title,
          quantity: qty,
          grossSalePrice: gross,
          marketplaceFees: fees,
          shippingCost: roundCurrency(lineShip),
          refundAmount: status === "unpaid" ? gross : 0,
          fulfillmentStatus: status,
          trackingNumber: tracking,
          shippedAt: shippedTime,
          returnReason: null,
          soldAt: createdTime,
          buyerCity,
          buyerState,
          buyerPostal,
          buyerCountry,
        });
      });
    }

    const hasMore = (extractXmlTag(xml, "HasMoreOrders") || "").toLowerCase();
    if (hasMore !== "true" || orderBlocks.length === 0) break;
  }

  return {
    orders: lines,
    sourceApi: "trading_get_orders",
    daysBack: tradingDays,
  };
}

function escapeXml(raw: string): string {
  return String(raw || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function detectImageMime(buf: Buffer, fileName: string): string {
  if (buf.length >= 4) {
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
      return "image/png";
    }
    if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) {
      return "image/gif";
    }
    if (
      buf.length >= 12 &&
      buf.subarray(0, 4).toString("ascii") === "RIFF" &&
      buf.subarray(8, 12).toString("ascii") === "WEBP"
    ) {
      return "image/webp";
    }
  }
  const lower = fileName.toLowerCase();
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".gif")) return "image/gif";
  return "image/jpeg";
}

/**
 * Uploads a JPEG/PNG/WEBP image binary directly to eBay Picture Services (EPS)
 * via eBay's modern Commerce Media API (`createImageFromFile` on `apim.ebay.com`)
 * using the existing `sell.inventory` OAuth scope, returning the permanent
 * `i.ebayimg.com` HTTPS URL.
 *
 * (Replaces legacy Trading API `UploadSiteHostedPictures`, which eBay
 * decommissioned with HTTP 404 in late 2026.)
 */
export async function uploadEbayHostedPicture(
  imageBuffer: Buffer,
  fileName = "listing-photo.jpg"
): Promise<string> {
  const token = await getEbayAccessToken();
  const { env } = getEbayBaseUrls();
  const mediaBase =
    env === "SANDBOX" ? "https://apim.sandbox.ebay.com" : "https://apim.ebay.com";
  const endpoint = `${mediaBase}/commerce/media/v1_beta/image/create_image_from_file`;

  const safeName = fileName.replace(/[^a-zA-Z0-9._-]/g, "_") || "photo.jpg";
  const mimeType = detectImageMime(imageBuffer, safeName);

  const attemptUpload = async (fieldName: "image" | "file") => {
    const form = new FormData();
    const blob = new Blob([new Uint8Array(imageBuffer)], { type: mimeType });
    form.append(fieldName, blob, safeName);

    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
      },
      body: form,
      cache: "no-store",
    });

    const text = await response.text();
    const locationHeader = response.headers.get("location") || "";
    return { response, text, locationHeader };
  };

  let attempt = await attemptUpload("image");
  if (!attempt.response.ok && attempt.response.status === 400) {
    // Fallback in case eBay's multipart parser expects field name "file"
    const fallback = await attemptUpload("file");
    if (fallback.response.ok) {
      attempt = fallback;
    }
  }

  if (!attempt.response.ok) {
    let errDetail = attempt.text.slice(0, 260);
    try {
      const parsed = JSON.parse(attempt.text) as {
        errors?: Array<{ longMessage?: string; message?: string }>;
      };
      const first = parsed.errors?.[0];
      if (first?.longMessage || first?.message) {
        errDetail = first.longMessage || first.message || errDetail;
      }
    } catch {
      // keep raw snippet
    }
    throw new Error(
      `eBay Media API photo upload failed (${attempt.response.status}): ${errDetail}`
    );
  }

  let imageUrl: string | null = null;
  if (attempt.text.trim()) {
    try {
      const parsed = JSON.parse(attempt.text) as { imageUrl?: string };
      if (parsed.imageUrl) imageUrl = parsed.imageUrl;
    } catch {
      // check Location header below
    }
  }

  // Some Media API responses return the getImage URI in the Location header
  if (!imageUrl && attempt.locationHeader) {
    const getRes = await fetch(attempt.locationHeader, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
      },
      cache: "no-store",
    });
    if (getRes.ok) {
      const getData = (await getRes.json().catch(() => ({}))) as {
        imageUrl?: string;
      };
      if (getData.imageUrl) imageUrl = getData.imageUrl;
    }
  }

  if (!imageUrl) {
    throw new Error(
      "eBay Media API createImageFromFile succeeded but did not return an imageUrl."
    );
  }

  return upgradeEbayImageUrl(imageUrl) || imageUrl;
}

export interface SuggestedEbayCategory {
  categoryId: string;
  categoryName: string;
  categoryPath: string;
  percentItemFound: number;
}

interface EbayTaxonomyCategorySuggestion {
  category?: {
    categoryId?: string;
    categoryName?: string;
  };
  categoryTreeNodeAncestors?: Array<{
    categoryId?: string;
    categoryName?: string;
    categoryTreeNodeLevel?: number;
  }>;
  categoryTreeNodeLevel?: number;
  relevancy?: string;
}

interface EbayCategorySuggestionsResponse {
  categorySuggestions?: EbayTaxonomyCategorySuggestion[];
  categoryTreeId?: string;
  categoryTreeVersion?: string;
}

const CATEGORY_QUERY_NOISE_WORDS = new Set([
  "nwt",
  "nwot",
  "nib",
  "bnib",
  "bnwt",
  "euc",
  "guc",
  "vguc",
  "pre-owned",
  "preowned",
  "used",
  "new",
  "sealed",
  "open",
  "opened",
  "box",
  "tested",
  "works",
  "working",
  "untested",
  "mint",
  "excellent",
  "good",
  "great",
  "clean",
  "nice",
  "rare",
  "htf",
  "vintage",
  "vtg",
  "retro",
  "lot",
  "bundle",
  "free",
  "ship",
  "shipping",
  "fast",
  "read",
  "see",
  "photos",
  "pics",
  "as",
  "is",
  "for",
  "parts",
  "repair",
  "only",
  "w",
  "with",
  "without",
  "no",
  "the",
  "and",
  "or",
  "of",
  "in",
  "on",
  "by",
  "to",
  "a",
  "an",
  "size",
  "sz",
  "xs",
  "sm",
  "md",
  "lg",
  "xl",
  "xxl",
  "xxxl",
  "2xl",
  "3xl",
  "4xl",
  "small",
  "medium",
  "large",
  "black",
  "white",
  "blue",
  "red",
  "green",
  "pink",
  "purple",
  "yellow",
  "orange",
  "brown",
  "gray",
  "grey",
  "beige",
  "tan",
  "navy",
  "silver",
  "gold",
  "cream",
  "ivory",
  "multicolor",
  "multi",
]);

function cleanTaxonomyQueryText(raw: string): string {
  return raw
    .replace(/['’]/g, "")
    .replace(/[|\\/()[\]{}"`,;:•–—!?*#@$%+=~^]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function extractMeaningfulKeywords(raw: string): string[] {
  const cleaned = cleanTaxonomyQueryText(raw);
  if (!cleaned) return [];
  return cleaned
    .split(" ")
    .map((w) => w.replace(/^-+|-+$/g, ""))
    .filter((w) => {
      if (w.length < 2) return false;
      // Drop pure numbers, dimensions (e.g. 9x9, 12oz), and alphanumeric model codes containing digits
      if (/\d/.test(w)) return false;
      const lower = w.toLowerCase();
      if (CATEGORY_QUERY_NOISE_WORDS.has(lower)) return false;
      return true;
    });
}

function buildCategoryFallbackQueries(
  primaryQuery: string,
  extraQueries?: string[]
): string[] {
  const candidates: string[] = [];
  const seen = new Set<string>();

  const pushCandidate = (q?: string | null) => {
    if (!q) return;
    const normalized = q.replace(/\s+/g, " ").trim().slice(0, 100);
    if (normalized.length < 2) return;
    const key = normalized.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(normalized);
  };

  // 1. Exact primary query first
  pushCandidate(primaryQuery);

  // 2. Explicit extra hints provided by caller (e.g. AI category query, seller's "what is it", item specific Type)
  for (const extra of extraQueries || []) {
    pushCandidate(extra);
  }

  // 3. Punctuation-cleaned primary query (when concise) + progressively shorter keyword slices
  const cleanedPrimary = cleanTaxonomyQueryText(primaryQuery);
  if (cleanedPrimary.split(" ").length <= 7) {
    pushCandidate(cleanedPrimary);
  }

  const meaningful = extractMeaningfulKeywords(primaryQuery);
  if (meaningful.length > 0) {
    if (meaningful.length > 5) {
      pushCandidate(meaningful.slice(0, 5).join(" "));
    }
    if (meaningful.length >= 4) {
      pushCandidate(meaningful.slice(-4).join(" "));
    }
    if (meaningful.length >= 3) {
      pushCandidate(meaningful.slice(-3).join(" "));
      pushCandidate(meaningful.slice(0, 3).join(" "));
    }
    if (meaningful.length >= 2) {
      pushCandidate(meaningful.slice(-2).join(" "));
      pushCandidate(meaningful.slice(0, 2).join(" "));
    }
    // Last-resort single product noun (often the final word in an English title)
    const lastWord = meaningful[meaningful.length - 1];
    if (lastWord && lastWord.length >= 3) {
      pushCandidate(lastWord);
    }
  } else {
    const rawWords = cleanedPrimary.split(" ").filter((w) => w.length >= 2);
    if (rawWords.length > 4) pushCandidate(rawWords.slice(0, 4).join(" "));
    if (rawWords.length >= 2) pushCandidate(rawWords.slice(-2).join(" "));
  }

  // Also add short fallback slices from extraQueries if primary had few meaningful words
  if (candidates.length < 4 && extraQueries?.length) {
    for (const extra of extraQueries) {
      const words = extractMeaningfulKeywords(extra);
      if (words.length >= 2) pushCandidate(words.slice(-2).join(" "));
      if (words.length >= 1 && words[words.length - 1].length >= 3) {
        pushCandidate(words[words.length - 1]);
      }
    }
  }

  return candidates.slice(0, 8);
}

function parseTaxonomySuggestions(
  data: EbayCategorySuggestionsResponse
): SuggestedEbayCategory[] {
  const rawList = Array.isArray(data.categorySuggestions)
    ? data.categorySuggestions
    : [];
  const out: SuggestedEbayCategory[] = [];
  const seenIds = new Set<string>();

  for (const item of rawList) {
    const categoryId = item.category?.categoryId?.trim();
    const categoryName = item.category?.categoryName?.trim();
    if (!categoryId || !categoryName || seenIds.has(categoryId)) continue;
    seenIds.add(categoryId);

    const rawAncestors = Array.isArray(item.categoryTreeNodeAncestors)
      ? item.categoryTreeNodeAncestors
      : [];
    const hasLevels = rawAncestors.some(
      (a) => typeof a.categoryTreeNodeLevel === "number"
    );
    const orderedAncestors = hasLevels
      ? [...rawAncestors].sort(
          (a, b) =>
            (a.categoryTreeNodeLevel ?? 999) - (b.categoryTreeNodeLevel ?? 999)
        )
      : [...rawAncestors].reverse();

    const parentNames = orderedAncestors
      .filter((a) => {
        const name = a.categoryName?.trim();
        if (!name || name.toLowerCase() === "root") return false;
        if (a.categoryTreeNodeLevel === 0) return false;
        return true;
      })
      .map((a) => a.categoryName!.trim());

    out.push({
      categoryId,
      categoryName,
      categoryPath: [...parentNames, categoryName].join(" > "),
      percentItemFound: 0,
    });

    if (out.length >= 8) break;
  }

  return out;
}

async function fetchTaxonomyCategorySuggestionsOnce(
  query: string,
  categoryTreeId = "0"
): Promise<SuggestedEbayCategory[]> {
  const { apiBase } = getEbayBaseUrls();
  const url = `${apiBase}/commerce/taxonomy/v1/category_tree/${encodeURIComponent(
    categoryTreeId
  )}/get_category_suggestions?q=${encodeURIComponent(query)}`;

  const sendRequest = async (forceRefreshToken: boolean): Promise<Response> => {
    const appToken = await getEbayAppAccessToken(forceRefreshToken);
    return fetch(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${appToken}`,
        Accept: "application/json",
        "Content-Language": "en-US",
      },
      cache: "no-store",
    });
  };

  let response = await sendRequest(false);
  if (response.status === 401) {
    // Refresh cached app token once in case it was invalidated early
    response = await sendRequest(true);
  }

  if (response.status === 204 || response.status === 404) {
    return [];
  }

  if (!response.ok) {
    const errText = await response.text().catch(() => "");
    throw new Error(
      `eBay Commerce Taxonomy get_category_suggestions failed (${response.status}): ${errText.slice(0, 240)}`
    );
  }

  const rawText = await response.text();
  if (!rawText.trim()) return [];

  const data = JSON.parse(rawText) as EbayCategorySuggestionsResponse;
  return parseTaxonomySuggestions(data);
}

/**
 * Fetches top real leaf eBay categories for a search query via eBay's Commerce
 * Taxonomy API (`GET /commerce/taxonomy/v1/category_tree/0/get_category_suggestions`)
 * authenticated with an app-only `client_credentials` OAuth token
 * (`https://api.ebay.com/oauth/api_scope`). Automatically falls back to shorter,
 * cleaner keyword queries if a full 80-char listing title returns no suggestions.
 */
export async function suggestEbayCategories(
  query: string,
  extraQueries?: string[]
): Promise<SuggestedEbayCategory[]> {
  if (!hasEbayAppCredentials()) return [];

  const candidates = buildCategoryFallbackQueries(query, extraQueries);
  if (candidates.length === 0) return [];

  for (const candidate of candidates) {
    try {
      const suggestions = await fetchTaxonomyCategorySuggestionsOnce(
        candidate,
        "0"
      );
      if (suggestions.length > 0) {
        return suggestions;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err || "");
      console.warn(
        `[ebay] Commerce Taxonomy get_category_suggestions("${candidate}") warning:`,
        msg
      );
      // Stop immediately if OAuth app token minting itself failed
      if (/client_credentials|Missing eBay application credentials/i.test(msg)) {
        return [];
      }
    }
  }

  return [];
}

export type StudioConditionChoice =
  | "new_sealed"
  | "new_opened"
  | "pre_owned"
  | "for_parts"
  | "new_with_tags"
  | "new_without_tags"
  | "new_with_defects"
  | "pre_owned_excellent"
  | "pre_owned_good"
  | "pre_owned_fair";

interface ValidEbayConditionOption {
  id: number;
  name: string;
}

const CONDITION_PREFERENCE_ORDER: Record<StudioConditionChoice, number[]> = {
  new_sealed: [1000, 1500, 1750, 2750, 2990, 3000],
  new_opened: [1500, 1750, 1000, 2750, 2990, 3000],
  pre_owned: [3000, 2990, 4000, 5000, 2500, 2750, 3010, 6000, 1500, 1750, 1000],
  for_parts: [7000, 6000, 3010, 5000, 3000, 1000],
  new_with_tags: [1000, 1500, 1750, 2750, 2990, 3000],
  new_without_tags: [1500, 1750, 1000, 2750, 2990, 3000],
  new_with_defects: [1750, 1500, 3000, 2990, 3010, 1000],
  pre_owned_excellent: [2990, 2750, 3000, 4000, 5000, 1500, 1000],
  pre_owned_good: [3000, 2990, 5000, 4000, 3010, 6000, 1500, 1000],
  pre_owned_fair: [3010, 6000, 5000, 3000, 2990, 7000, 1000],
};

const CONDITION_ID_LABEL: Record<number, string> = {
  1000: "New",
  1500: "Open box",
  1750: "New with imperfections",
  2000: "Certified - Refurbished",
  2500: "Seller refurbished",
  2750: "Like New",
  2990: "Pre-owned - Excellent",
  3000: "Used",
  3010: "Pre-owned - Fair",
  4000: "Very Good",
  5000: "Good",
  6000: "Acceptable",
  7000: "For parts or not working",
};

function isInvalidConditionError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err || "");
  return /condition\s*id\s*is\s*invalid|invalid\s+condition|condition[^.\n]*(not\s*(valid|applicable|supported|allowed)|does\s*not\s*apply|cannot\s*be\s*used)|2191688[345]|21916519/i.test(
    msg
  );
}

/**
 * Fetches allowed item conditions for a leaf eBay category via the modern
 * Sell Metadata API (`get_item_condition_policies`), avoiding GetCategoryFeatures
 * SiteDefaults pollution.
 */
async function fetchEbayCategoryConditionPolicies(categoryId: string): Promise<{
  known: boolean;
  disabled: boolean;
  conditions: ValidEbayConditionOption[];
}> {
  const { apiBase } = getEbayBaseUrls();
  const url = `${apiBase}/sell/metadata/v1/marketplace/EBAY_US/get_item_condition_policies?filter=${encodeURIComponent(
    `categoryIds:{${categoryId}}`
  )}`;

  const send = async (forceRefresh: boolean): Promise<Response> => {
    const token = await getEbayAppAccessToken(forceRefresh);
    return fetch(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        "Content-Language": "en-US",
      },
      cache: "no-store",
    });
  };

  let res = await send(false);
  if (res.status === 401) {
    res = await send(true);
  }
  if (!res.ok) {
    return { known: false, disabled: false, conditions: [] };
  }

  const data = (await res.json()) as {
    itemConditionPolicies?: Array<{
      categoryId?: string;
      itemConditionRequired?: boolean;
      itemConditions?: Array<{
        conditionId?: string | number;
        conditionDescription?: string;
      }>;
    }>;
  };

  const policies = Array.isArray(data.itemConditionPolicies)
    ? data.itemConditionPolicies
    : [];
  const policy =
    policies.find((p) => String(p.categoryId || "").trim() === categoryId) ??
    policies[0];
  if (!policy) {
    return { known: false, disabled: false, conditions: [] };
  }

  const rawConds = Array.isArray(policy.itemConditions)
    ? policy.itemConditions
    : [];
  const conditions = rawConds
    .map((c) => {
      const id = Number(c.conditionId || 0);
      const name =
        String(c.conditionDescription || "").trim() ||
        CONDITION_ID_LABEL[id] ||
        `Condition ${id}`;
      return { id, name };
    })
    .filter((c) => Number.isFinite(c.id) && c.id > 0);

  if (conditions.length === 0 && policy.itemConditionRequired === false) {
    return { known: true, disabled: true, conditions: [] };
  }

  return {
    known: conditions.length > 0,
    disabled: false,
    conditions,
  };
}

function pickPreferredCondition(
  valid: ValidEbayConditionOption[],
  desired: StudioConditionChoice
): ValidEbayConditionOption {
  const pref = CONDITION_PREFERENCE_ORDER[desired] || CONDITION_PREFERENCE_ORDER.pre_owned;
  for (const candidateId of pref) {
    const hit = valid.find((v) => v.id === candidateId);
    if (hit) return hit;
  }
  return valid[0];
}

/**
 * Resolves an exact valid eBay `ConditionID` for a leaf category via Sell Metadata API
 * (`get_item_condition_policies`) with a strictly Category-scoped `GetCategoryFeatures`
 * fallback (never letting `<SiteDefaults>` pollute category-specific conditions).
 */
export async function resolveValidEbayCondition(
  categoryId: string,
  desired: StudioConditionChoice
): Promise<{
  conditionId: number | null;
  conditionName: string;
  validConditions: ValidEbayConditionOption[];
}> {
  const defaultMap: Record<StudioConditionChoice, { id: number; name: string }> = {
    new_sealed: { id: 1000, name: "New" },
    new_opened: { id: 1500, name: "Open box" },
    pre_owned: { id: 3000, name: "Used" },
    for_parts: { id: 7000, name: "For parts or not working" },
    new_with_tags: { id: 1000, name: "New with tags" },
    new_without_tags: { id: 1500, name: "New without tags" },
    new_with_defects: { id: 1750, name: "New with imperfections" },
    pre_owned_excellent: { id: 2990, name: "Pre-owned - Excellent" },
    pre_owned_good: { id: 3000, name: "Pre-owned - Good" },
    pre_owned_fair: { id: 3010, name: "Pre-owned - Fair" },
  };
  const fallback = defaultMap[desired] || defaultMap.pre_owned;

  if (!categoryId || !isEbayConfigured()) {
    return {
      conditionId: fallback.id,
      conditionName: fallback.name,
      validConditions: [],
    };
  }

  // 1. Primary: Modern Sell Metadata API (exact leaf category condition policies)
  try {
    const meta = await fetchEbayCategoryConditionPolicies(categoryId);
    if (meta.known) {
      if (meta.disabled || meta.conditions.length === 0) {
        return {
          conditionId: null,
          conditionName: "Not applicable",
          validConditions: [],
        };
      }
      const chosen = pickPreferredCondition(meta.conditions, desired);
      return {
        conditionId: chosen.id,
        conditionName: chosen.name,
        validConditions: meta.conditions,
      };
    }
  } catch (metaErr) {
    console.warn(
      `[ebay] get_item_condition_policies(${categoryId}) warning:`,
      metaErr
    );
  }

  // 2. Fallback: Trading API GetCategoryFeatures — strictly scoped to <Category> block
  try {
    const xml = await ebayTradingRequest(
      "GetCategoryFeatures",
      `<CategoryID>${escapeXml(categoryId)}</CategoryID>
      <DetailLevel>ReturnAll</DetailLevel>
      <FeatureID>ConditionEnabled</FeatureID>
      <FeatureID>ConditionValues</FeatureID>`
    );

    const categoryBlocks = extractAllXmlTags(xml, "Category");
    const matchingCategoryBlock =
      categoryBlocks.find(
        (b) => (extractXmlTag(b, "CategoryID") || "").trim() === categoryId
      ) ??
      categoryBlocks[0] ??
      "";
    const siteDefaultsBlock = extractXmlTag(xml, "SiteDefaults") || "";

    const catEnabled = (
      extractXmlTag(matchingCategoryBlock, "ConditionEnabled") ||
      extractXmlTag(siteDefaultsBlock, "ConditionEnabled") ||
      ""
    ).toLowerCase();
    if (catEnabled === "disabled") {
      return {
        conditionId: null,
        conditionName: "Not applicable",
        validConditions: [],
      };
    }

    const catCondValues = extractXmlTag(matchingCategoryBlock, "ConditionValues");
    const sourceBlock = catCondValues
      ? catCondValues
      : extractXmlTag(siteDefaultsBlock, "ConditionValues") || "";
    const condBlocks = extractAllXmlTags(sourceBlock, "Condition");
    const valid = condBlocks
      .map((b) => ({
        id: Number(extractXmlTag(b, "ID") || 0),
        name: decodeXmlEntities(extractXmlTag(b, "DisplayName") || ""),
      }))
      .filter((c) => c.id > 0);

    if (valid.length === 0) {
      return {
        conditionId: fallback.id,
        conditionName: fallback.name,
        validConditions: [],
      };
    }

    const chosen = pickPreferredCondition(valid, desired);
    return {
      conditionId: chosen.id,
      conditionName: chosen.name,
      validConditions: valid,
    };
  } catch (err) {
    console.warn(`[ebay] GetCategoryFeatures(${categoryId}) warning:`, err);
    return {
      conditionId: fallback.id,
      conditionName: fallback.name,
      validConditions: [],
    };
  }
}

interface EbaySellerListingDefaults {
  postalCode: string;
  location: string;
  merchantLocationKey?: string;
  dispatchTimeMax: number;
  useSellerProfiles: boolean;
  paymentProfileId?: string;
  returnProfileId?: string;
  calculatedShippingProfileId?: string;
  freeShippingProfileId?: string;
}

/**
 * Auto-detects the seller's Business Policies, merchant inventory location,
 * PostalCode, and dispatch time via eBay's Modernized REST APIs FIRST
 * (Sell Account + Sell Inventory Location — zero Trading API calls!).
 * Only falls back to legacy Trading API `GetMyeBaySelling` / `GetItem` if
 * Business Policies are not enabled on the account.
 * Strictly avoids selecting any USPS Priority Mail policy.
 */
let cachedSellerDefaults: {
  value: EbaySellerListingDefaults;
  expiresAtMs: number;
} | null = null;

async function detectEbaySellerListingDefaults(
  sampleItemId?: string | null
): Promise<EbaySellerListingDefaults> {
  if (cachedSellerDefaults && Date.now() < cachedSellerDefaults.expiresAtMs) {
    return cachedSellerDefaults.value;
  }

  const defaults: EbaySellerListingDefaults = {
    postalCode: process.env.EBAY_POSTAL_CODE?.trim() || "75001",
    location: process.env.EBAY_LOCATION?.trim() || "United States",
    dispatchTimeMax: 2,
    useSellerProfiles: false,
  };

  let gotPostal = Boolean(process.env.EBAY_POSTAL_CODE?.trim());

  // 1. PRIMARY: Modernized eBay REST APIs (Sell Account Policies + Sell Inventory Location)
  try {
    const [fulfillRes, payRes, retRes, locRes] = await Promise.allSettled([
      ebayRequest<{
        fulfillmentPolicies?: Array<{
          fulfillmentPolicyId?: string;
          name?: string;
          handlingTime?: { value?: number; unit?: string };
          shippingOptions?: Array<{
            costType?: string;
            shippingServices?: Array<{
              shippingServiceCode?: string;
              freeShipping?: boolean;
            }>;
          }>;
        }>;
      }>("/sell/account/v1/fulfillment_policy?marketplace_id=EBAY_US"),
      ebayRequest<{
        paymentPolicies?: Array<{ paymentPolicyId?: string; name?: string }>;
      }>("/sell/account/v1/payment_policy?marketplace_id=EBAY_US"),
      ebayRequest<{
        returnPolicies?: Array<{ returnPolicyId?: string; name?: string }>;
      }>("/sell/account/v1/return_policy?marketplace_id=EBAY_US"),
      ebayRequest<{
        locations?: Array<{
          merchantLocationKey?: string;
          merchantLocationStatus?: string;
          location?: {
            address?: {
              postalCode?: string;
              city?: string;
              stateOrProvince?: string;
              country?: string;
            };
          };
        }>;
      }>("/sell/inventory/v1/location?limit=10"),
    ]);

    if (payRes.status === "fulfilled" && payRes.value?.paymentPolicies?.length) {
      const pid = payRes.value.paymentPolicies[0]?.paymentPolicyId;
      if (pid) defaults.paymentProfileId = pid;
    }
    if (retRes.status === "fulfilled" && retRes.value?.returnPolicies?.length) {
      const rid = retRes.value.returnPolicies[0]?.returnPolicyId;
      if (rid) defaults.returnProfileId = rid;
    }
    if (fulfillRes.status === "fulfilled") {
      const policies = fulfillRes.value?.fulfillmentPolicies || [];
      let fallbackShipId: string | undefined;
      for (const p of policies) {
        const id = p.fulfillmentPolicyId;
        if (!id) continue;
        const nameLower = (p.name || "").toLowerCase();
        const services = (p.shippingOptions || []).flatMap(
          (o) => o.shippingServices || []
        );
        const hasPriority =
          nameLower.includes("priority") ||
          services.some((s) =>
            (s.shippingServiceCode || "").toLowerCase().includes("priority")
          );
        if (hasPriority) continue; // Strictly never pick USPS Priority Mail!

        const handlingDays = Number(p.handlingTime?.value || 0);
        if (handlingDays > 0 && handlingDays <= 5) {
          defaults.dispatchTimeMax = handlingDays;
        }

        if (!fallbackShipId) fallbackShipId = id;
        const isFree =
          nameLower.includes("free") ||
          services.some((s) => Boolean(s.freeShipping));
        const isCalc = (p.shippingOptions || []).some(
          (o) => (o.costType || "").toUpperCase() === "CALCULATED"
        );

        if (isFree && !defaults.freeShippingProfileId) {
          defaults.freeShippingProfileId = id;
        } else if (isCalc && !defaults.calculatedShippingProfileId) {
          defaults.calculatedShippingProfileId = id;
        }
      }
      if (!defaults.calculatedShippingProfileId && fallbackShipId) {
        defaults.calculatedShippingProfileId = fallbackShipId;
      }
    }

    if (locRes.status === "fulfilled" && locRes.value?.locations?.length) {
      const enabledLoc =
        locRes.value.locations.find(
          (l) =>
            l.merchantLocationKey && l.merchantLocationStatus !== "DISABLED"
        ) ?? locRes.value.locations.find((l) => l.merchantLocationKey);
      if (enabledLoc?.merchantLocationKey) {
        defaults.merchantLocationKey = enabledLoc.merchantLocationKey;
        const addr = enabledLoc.location?.address;
        const zip5 = (addr?.postalCode || "").match(/\b(\d{5})\b/)?.[1];
        if (zip5) {
          defaults.postalCode = zip5;
          gotPostal = true;
        }
        const cityState = [addr?.city, addr?.stateOrProvince]
          .filter(Boolean)
          .join(", ")
          .trim();
        if (cityState) {
          defaults.location = cityState;
        }
      }
    }

    if (
      defaults.paymentProfileId &&
      defaults.returnProfileId &&
      (defaults.calculatedShippingProfileId || defaults.freeShippingProfileId)
    ) {
      defaults.useSellerProfiles = true;
    }
  } catch {
    // Account/Location REST scopes optional — will fall back below if needed
  }

  // 2. LEGACY FALLBACK ONLY: If Business Policies were NOT found via Sell Account REST API,
  // inspect existing active listings via Trading API to read postal code / shipping defaults.
  if (!defaults.useSellerProfiles) {
    const candidateIds: string[] = [];
    if (sampleItemId?.trim() && /^\d+$/.test(sampleItemId.trim())) {
      candidateIds.push(sampleItemId.trim());
    }
    try {
      const activeXml = await ebayTradingRequest(
        "GetMyeBaySelling",
        `<ActiveList>
          <Include>true</Include>
          <Pagination><EntriesPerPage>8</EntriesPerPage><PageNumber>1</PageNumber></Pagination>
        </ActiveList>
        <OutputSelector>ActiveList.ItemArray.Item.ItemID</OutputSelector>`
      );
      for (const id of extractAllXmlTags(activeXml, "ItemID")) {
        const clean = id.trim();
        if (/^\d+$/.test(clean) && !candidateIds.includes(clean)) {
          candidateIds.push(clean);
        }
      }
    } catch {
      // ignore (e.g. Trading API #518 rate limit)
    }

    for (const targetSampleId of candidateIds.slice(0, 6)) {
      try {
        const itemXml = await ebayTradingRequest(
          "GetItem",
          `<ItemID>${targetSampleId}</ItemID>
          <OutputSelector>Item.PostalCode</OutputSelector>
          <OutputSelector>Item.Location</OutputSelector>
          <OutputSelector>Item.DispatchTimeMax</OutputSelector>
          <OutputSelector>Item.SellerProfiles</OutputSelector>`
        );
        const rawPostal = (extractXmlTag(itemXml, "PostalCode") || "").trim();
        const zip5 = rawPostal.match(/\b(\d{5})\b/)?.[1];
        const loc = (extractXmlTag(itemXml, "Location") || "").trim();
        const dispatch = Number(extractXmlTag(itemXml, "DispatchTimeMax") || 0);
        if (zip5 && !gotPostal) {
          defaults.postalCode = zip5;
          gotPostal = true;
        }
        if (loc && defaults.location === "United States") defaults.location = loc;
        if (dispatch > 0 && dispatch <= 5) defaults.dispatchTimeMax = dispatch;

        const profilesBlock = extractXmlTag(itemXml, "SellerProfiles");
        if (profilesBlock) {
          const payBlock = extractXmlTag(profilesBlock, "SellerPaymentProfile") || "";
          const retBlock = extractXmlTag(profilesBlock, "SellerReturnProfile") || "";
          const shipBlock = extractXmlTag(profilesBlock, "SellerShippingProfile") || "";
          const payId = extractXmlTag(payBlock, "PaymentProfileID");
          const retId = extractXmlTag(retBlock, "ReturnProfileID");
          const shipId = extractXmlTag(shipBlock, "ShippingProfileID");
          const shipName = (extractXmlTag(shipBlock, "ShippingProfileName") || "").toLowerCase();

          if (payId && retId) {
            defaults.useSellerProfiles = true;
            if (!defaults.paymentProfileId) defaults.paymentProfileId = payId;
            if (!defaults.returnProfileId) defaults.returnProfileId = retId;
            if (shipId && !shipName.includes("priority")) {
              if (shipName.includes("free") && !defaults.freeShippingProfileId) {
                defaults.freeShippingProfileId = shipId;
              } else if (!shipName.includes("free") && !defaults.calculatedShippingProfileId) {
                defaults.calculatedShippingProfileId = shipId;
              }
            }
          }
        }

        if (
          gotPostal &&
          (!defaults.useSellerProfiles || Boolean(defaults.calculatedShippingProfileId))
        ) {
          break;
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/518|usage limit/i.test(msg)) break;
        console.warn("[ebay] Sample listing defaults check warning:", err);
      }
    }
  }

  cachedSellerDefaults = {
    value: defaults,
    expiresAtMs: Date.now() + 30 * 60 * 1000,
  };
  return defaults;
}

export interface PublishEbayListingParams {
  sku: string;
  title: string;
  descriptionHtml: string;
  categoryId: string;
  conditionChoice: StudioConditionChoice;
  conditionDescription?: string | null;
  price: number;
  floorPrice?: number | null;
  quantity?: number;
  imageUrls: string[];
  itemSpecifics: Array<{ name: string; value: string }>;
  weightOz: number;
  lengthIn: number;
  widthIn: number;
  heightIn: number;
  freeShipping: boolean;
  sampleExistingEbayItemId?: string | null;
}

/**
 * Publishes a brand-new Fixed Price (Buy It Now, Good 'Til Cancelled) listing
 * directly to eBay Production via eBay's Modernized Sell Inventory REST API
 * (`PUT /inventory_item` + `POST /offer` + `POST /offer/{id}/publish`, OAuth 2.0,
 * zero Trading API calls) when Business Policies are enabled, falling back to
 * legacy Trading API `AddFixedPriceItem` only if Business Policies are not configured.
 * Default shipping is Buyer Pays Calculated (USPS Ground Advantage + UPS Ground —
 * strictly NO USPS Priority Mail).
 */
export async function publishEbayFixedPriceListing(
  params: PublishEbayListingParams
): Promise<{
  itemId: string;
  listingUrl: string;
  conditionId: number | null;
  conditionName: string;
  sku: string;
}> {
  const { webBase } = getEbayBaseUrls();
  // Clean control chars, smart quotes, em-dashes, and collapse whitespace so eBay never rejects title chars
  const cleanTitle = params.title
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .replace(/[“”„]/g, '"')
    .replace(/[‘’‚]/g, "'")
    .replace(/[–—]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
  const cleanSku = params.sku.trim().slice(0, 50);
  const cleanConditionDesc = sanitizeConditionDescriptionForEbay(
    params.conditionDescription
  );
  const priceStr = Math.max(0.99, roundCurrency(params.price)).toFixed(2);
  const qty = Math.max(1, Math.min(999, Math.round(params.quantity || 1)));

  // Extract standard product identifiers for eBay's <ProductListingDetails> / REST product.isbn|upc|ean
  const normalizeProductCode = (raw: string): string => {
    const trimmed = raw.trim();
    if (!trimmed) return "";
    if (/^(does\s*not\s*apply|n\/?a|none|unbranded)$/i.test(trimmed)) {
      return "Does not apply";
    }
    const stripped = trimmed.replace(/[-\s]/g, "");
    return stripped || trimmed;
  };

  let prodIsbn = "";
  let prodUpc = "";
  let prodEan = "";
  let prodBrand = "";
  let prodMpn = "";

  // Deduplicate and sanitize raw item specifics before Taxonomy validation
  const seenSpec = new Set<string>();
  const rawFilteredSpecs: Array<{ name: string; value: string }> = [];
  for (const s of params.itemSpecifics) {
    const rawName = s.name?.trim() || "";
    const rawVal = s.value?.trim() || "";
    if (!rawName || !rawVal) continue;
    const k = rawName.toLowerCase();
    if (k === "isbn" || k === "isbn-10" || k === "isbn-13") {
      if (!prodIsbn) prodIsbn = normalizeProductCode(rawVal);
      continue;
    }
    if (k === "upc") {
      if (!prodUpc) prodUpc = normalizeProductCode(rawVal);
      continue;
    }
    if (k === "ean" || k === "gtin") {
      if (!prodEan) prodEan = normalizeProductCode(rawVal);
      continue;
    }
    if (k === "brand" && !prodBrand) prodBrand = rawVal.slice(0, 65);
    if (k === "mpn" && !prodMpn) prodMpn = rawVal.slice(0, 65);
    if (seenSpec.has(k)) continue;
    seenSpec.add(k);
    rawFilteredSpecs.push({ name: rawName, value: rawVal });
  }

  const plainDescForValidation = (params.descriptionHtml || "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  // Run Condition Policy lookup, Seller Defaults lookup, AND Taxonomy Aspect Pre-Flight Validator in parallel!
  const [resolvedCond, sellerDefaults, preValidated] = await Promise.all([
    resolveValidEbayCondition(params.categoryId, params.conditionChoice),
    detectEbaySellerListingDefaults(params.sampleExistingEbayItemId),
    normalizeAndValidateEbayAspects({
      categoryId: params.categoryId,
      specs: rawFilteredSpecs,
      title: cleanTitle,
      description: plainDescForValidation,
      brand: prodBrand,
      conditionChoice: params.conditionChoice,
    }),
  ]);

  const filteredSpecs = preValidated.specs;
  if (preValidated.adjustments.length > 0) {
    console.info(
      `[ebay] pre-flight aspect normalization (${cleanSku}, cat ${params.categoryId}): ${preValidated.adjustments.join(" | ")}`
    );
  }
  const brandSpecAfter = filteredSpecs.find(
    (s) => s.name.toLowerCase() === "brand"
  );
  if (!prodBrand && brandSpecAfter?.value) {
    prodBrand = brandSpecAfter.value.slice(0, 65);
  }

  const totalOz = Math.max(1, Math.round(params.weightOz || 12));
  const weightMajor = Math.floor(totalOz / 16);
  const weightMinor = totalOz % 16;
  const len = Math.max(1, Math.round(params.lengthIn || 10));
  const wid = Math.max(1, Math.round(params.widthIn || 8));
  const hgt = Math.max(1, Math.round(params.heightIn || 4));

  const picXml = params.imageUrls
    .filter((u) => /^https?:\/\//i.test(u))
    .slice(0, 24)
    .map((u) => `      <PictureURL>${escapeXml(u)}</PictureURL>`)
    .join("\n");

  const chosenShippingProfileId = params.freeShipping
    ? sellerDefaults.freeShippingProfileId
    : sellerDefaults.calculatedShippingProfileId;

  const cleanOriginZip =
    sellerDefaults.postalCode.match(/\b(\d{5})\b/)?.[1] || "75001";

  let policyOrShippingXml = "";
  if (
    sellerDefaults.useSellerProfiles &&
    sellerDefaults.paymentProfileId &&
    sellerDefaults.returnProfileId &&
    chosenShippingProfileId
  ) {
    policyOrShippingXml = `
    <SellerProfiles>
      <SellerPaymentProfile>
        <PaymentProfileID>${escapeXml(sellerDefaults.paymentProfileId)}</PaymentProfileID>
      </SellerPaymentProfile>
      <SellerReturnProfile>
        <ReturnProfileID>${escapeXml(sellerDefaults.returnProfileId)}</ReturnProfileID>
      </SellerReturnProfile>
      <SellerShippingProfile>
        <ShippingProfileID>${escapeXml(chosenShippingProfileId)}</ShippingProfileID>
      </SellerShippingProfile>
    </SellerProfiles>`;
  } else if (params.freeShipping) {
    // eBay Trading API uses `USPSParcel` as the ShippingService code for USPS Ground Advantage
    policyOrShippingXml = `
    <ReturnPolicy>
      <ReturnsAcceptedOption>ReturnsAccepted</ReturnsAcceptedOption>
      <RefundOption>MoneyBack</RefundOption>
      <ReturnsWithinOption>Days_30</ReturnsWithinOption>
      <ShippingCostPaidByOption>Buyer</ShippingCostPaidByOption>
    </ReturnPolicy>
    <ShippingDetails>
      <ShippingType>Flat</ShippingType>
      <ShippingServiceOptions>
        <ShippingServicePriority>1</ShippingServicePriority>
        <ShippingService>USPSParcel</ShippingService>
        <ShippingServiceCost currencyID="USD">0.00</ShippingServiceCost>
        <ShippingServiceAdditionalCost currencyID="USD">0.00</ShippingServiceAdditionalCost>
        <FreeShipping>true</FreeShipping>
      </ShippingServiceOptions>
    </ShippingDetails>`;
  } else {
    // Default: Buyer Pays Calculated USPS Ground Advantage (`USPSParcel` in eBay Trading API)
    // + UPS Ground for 1lb+ packages (strictly NO USPS Priority Mail!)
    const upsOptionXml =
      totalOz >= 16
        ? `
      <ShippingServiceOptions>
        <ShippingServicePriority>2</ShippingServicePriority>
        <ShippingService>UPSGround</ShippingService>
      </ShippingServiceOptions>`
        : "";
    policyOrShippingXml = `
    <ReturnPolicy>
      <ReturnsAcceptedOption>ReturnsAccepted</ReturnsAcceptedOption>
      <RefundOption>MoneyBack</RefundOption>
      <ReturnsWithinOption>Days_30</ReturnsWithinOption>
      <ShippingCostPaidByOption>Buyer</ShippingCostPaidByOption>
    </ReturnPolicy>
    <ShippingDetails>
      <ShippingType>Calculated</ShippingType>
      <CalculatedShippingRate>
        <OriginatingPostalCode>${escapeXml(cleanOriginZip)}</OriginatingPostalCode>
        <PackagingHandlingCosts currencyID="USD">0.00</PackagingHandlingCosts>
      </CalculatedShippingRate>
      <ShippingServiceOptions>
        <ShippingServicePriority>1</ShippingServicePriority>
        <ShippingService>USPSParcel</ShippingService>
      </ShippingServiceOptions>${upsOptionXml}
    </ShippingDetails>`;
  }

  const floorVal = Number(params.floorPrice || 0);
  const bestOfferXml =
    floorVal > 0 && floorVal < Number(priceStr)
      ? `<BestOfferDetails>
      <BestOfferEnabled>true</BestOfferEnabled>
    </BestOfferDetails>
    <ListingDetails>
      <MinimumBestOfferPrice currencyID="USD">${roundCurrency(floorVal).toFixed(2)}</MinimumBestOfferPrice>
    </ListingDetails>`
      : `<BestOfferDetails>
      <BestOfferEnabled>true</BestOfferEnabled>
    </BestOfferDetails>`;

  const safeDescHtml = (params.descriptionHtml || "").replace(/\]\]>/g, "]]&gt;");

  const buildProductDetailsXml = (ids: {
    isbn: string;
    upc: string;
    ean: string;
  }) => {
    const inner: string[] = [];
    if (ids.isbn) inner.push(`      <ISBN>${escapeXml(ids.isbn.slice(0, 65))}</ISBN>`);
    if (ids.upc) inner.push(`      <UPC>${escapeXml(ids.upc.slice(0, 65))}</UPC>`);
    if (ids.ean) inner.push(`      <EAN>${escapeXml(ids.ean.slice(0, 65))}</EAN>`);
    if (prodBrand && prodMpn) {
      inner.push(
        `      <BrandMPN>\n        <Brand>${escapeXml(prodBrand)}</Brand>\n        <MPN>${escapeXml(prodMpn)}</MPN>\n      </BrandMPN>`
      );
    }
    if (inner.length === 0) return "";
    return `<ProductListingDetails>\n${inner.join("\n")}\n    </ProductListingDetails>`;
  };

  const buildSpecsXml = (specs: Array<{ name: string; value: string }>) =>
    specs
      .slice(0, 35)
      .map(
        (s) => `      <NameValueList>
        <Name>${escapeXml(s.name.slice(0, 40))}</Name>
        <Value>${escapeXml(s.value.slice(0, 65))}</Value>
      </NameValueList>`
      )
      .join("\n");

  const buildItemXml = (
    condId: number | null,
    includeBestOffer: boolean,
    prodIds: { isbn: string; upc: string; ean: string },
    specs: Array<{ name: string; value: string }>
  ) => {
    const condXml =
      condId !== null ? `<ConditionID>${condId}</ConditionID>` : "";
    const condDescXml =
      params.conditionDescription?.trim() &&
      condId !== null &&
      condId !== 1000
        ? `<ConditionDescription>${escapeXml(params.conditionDescription.trim().slice(0, 1000))}</ConditionDescription>`
        : "";
    const prodDetailsXml = buildProductDetailsXml(prodIds);
    const dynamicSpecXml = buildSpecsXml(specs);
    return `<Item>
    <Title>${escapeXml(cleanTitle)}</Title>
    <SKU>${escapeXml(cleanSku)}</SKU>
    <Description><![CDATA[${safeDescHtml}]]></Description>
    <PrimaryCategory>
      <CategoryID>${escapeXml(params.categoryId)}</CategoryID>
    </PrimaryCategory>
    <StartPrice currencyID="USD">${priceStr}</StartPrice>
    <CategoryMappingAllowed>true</CategoryMappingAllowed>
    <Country>US</Country>
    <Currency>USD</Currency>
    <DispatchTimeMax>${sellerDefaults.dispatchTimeMax}</DispatchTimeMax>
    <ListingDuration>GTC</ListingDuration>
    <ListingType>FixedPriceItem</ListingType>
    <Location>${escapeXml(sellerDefaults.location)}</Location>
    <PostalCode>${escapeXml(sellerDefaults.postalCode)}</PostalCode>
    <Quantity>${qty}</Quantity>
    ${condXml}
    ${condDescXml}
    ${includeBestOffer ? bestOfferXml : ""}
    <PictureDetails>
${picXml}
    </PictureDetails>
    ${prodDetailsXml}
    ${dynamicSpecXml ? `<ItemSpecifics>\n${dynamicSpecXml}\n    </ItemSpecifics>` : ""}
    <ShippingPackageDetails>
      <MeasurementUnit>English</MeasurementUnit>
      <PackageDepth unit="in">${hgt}</PackageDepth>
      <PackageLength unit="in">${len}</PackageLength>
      <PackageWidth unit="in">${wid}</PackageWidth>
      <ShippingPackage>PackageThickEnvelope</ShippingPackage>
      <WeightMajor unit="lbs">${weightMajor}</WeightMajor>
      <WeightMinor unit="oz">${weightMinor}</WeightMinor>
    </ShippingPackageDetails>
    ${policyOrShippingXml}
  </Item>`;
  };

  // Ordered candidate conditions to try if eBay rejects the initial ConditionID for this category
  const candidateQueue: Array<{ id: number | null; name: string }> = [
    { id: resolvedCond.conditionId, name: resolvedCond.conditionName },
  ];
  const seenCondKeys = new Set<string>([String(resolvedCond.conditionId)]);
  const pushCondCandidate = (id: number | null, name?: string) => {
    const key = String(id);
    if (seenCondKeys.has(key)) return;
    seenCondKeys.add(key);
    candidateQueue.push({
      id,
      name:
        name ||
        (id === null
          ? "Not applicable"
          : CONDITION_ID_LABEL[id] || `Condition ${id}`),
    });
  };

  // Prefer remaining category-reported conditions in desired preference order
  const prefOrder =
    CONDITION_PREFERENCE_ORDER[params.conditionChoice] ||
    CONDITION_PREFERENCE_ORDER.pre_owned;
  for (const id of prefOrder) {
    const found = resolvedCond.validConditions.find((v) => v.id === id);
    if (found) pushCondCandidate(found.id, found.name);
  }
  for (const v of resolvedCond.validConditions) {
    pushCondCandidate(v.id, v.name);
  }
  // Universal safe fallbacks if category metadata was unavailable/incomplete
  for (const id of prefOrder) {
    if (id === 1000 || id === 3000 || id === 1500 || id === 1750 || id === 2750) {
      pushCondCandidate(id);
    }
  }
  pushCondCandidate(1000, "New");
  pushCondCandidate(3000, "Used");
  pushCondCandidate(null, "Not applicable");

  let includeBestOffer = true;
  let activeCond = candidateQueue[0];
  let condIndex = 0;
  const activeProdIds = { isbn: prodIsbn, upc: prodUpc, ean: prodEan };
  let activeSpecs = [...filteredSpecs];
  const activeSpecKeys = new Set(activeSpecs.map((s) => s.name.toLowerCase()));
  let cachedAspects: EbayTaxonomyAspect[] | null =
    preValidated.aspectsMeta.length > 0 ? preValidated.aspectsMeta : null;
  let resXml = "";

  const pickSafeFallbackAspectValue = (
    aspectName: string,
    aspectMeta?: EbayTaxonomyAspect
  ): string | null => {
    const key = aspectName.trim().toLowerCase();
    const allowed = (aspectMeta?.aspectValues || [])
      .map((v) => v.localizedValue?.trim() || "")
      .filter(Boolean);
    const matchAllowed = (candidates: string[]): string | null => {
      for (const c of candidates) {
        const hit = allowed.find((v) => v.toLowerCase() === c.toLowerCase());
        if (hit) return hit;
      }
      return null;
    };

    const isNewCond =
      params.conditionChoice === "new_sealed" ||
      params.conditionChoice === "new_opened" ||
      params.conditionChoice === "new_with_tags" ||
      params.conditionChoice === "new_without_tags" ||
      params.conditionChoice === "new_with_defects";
    const currentSizeVal =
      activeSpecs.find((s) => s.name.toLowerCase() === "size")?.value || "";
    const inferredSizeType =
      inferClothingSizeType(currentSizeVal, cleanTitle, allowed) || "Regular";
    const curatedMap: Record<string, string[]> = {
      grade: ["Ungraded"],
      certification: ["Uncertified"],
      graded: ["No"],
      quality: isNewCond
        ? ["Mint Never Hinged/MNH", "Mint", "New"]
        : ["Used", "Mint Never Hinged/MNH"],
      "place of origin": [
        /\b(usps|united states|u\.?s\.?a?\.?)\b/i.test(cleanTitle)
          ? "United States"
          : "Unknown",
        "United States",
      ],
      "country/region of manufacture": ["Unknown", "United States"],
      brand: ["Unbranded", "Does not apply"],
      department: /\b(women|womens|women's|ladies|juniors|dress|skirt|blouse)\b/i.test(
        cleanTitle
      )
        ? ["Women", "Unisex Adults"]
        : /\b(men|mens|men's)\b/i.test(cleanTitle)
          ? ["Men", "Unisex Adults"]
          : ["Unisex Adults", "Unisex"],
      "size type": [inferredSizeType, "Regular"],
      color: ["Multicolor", "Multi-Color"],
      "cancellation type": ["Uncanceled", "Unknown"],
      "year of issue": ["1991-2000", "2001-2010", "Unknown", "Assorted"],
      denomination: ["32 Cent", "33 Cent", "Forever Stamp", "Assorted", "Various"],
      topic: ["Historical Events", "History", "Cultures, Ethnicities", "Other"],
      "modified item": ["No"],
      "custom bundle": ["No"],
      autographed: ["No"],
      vintage: ["No"],
      signed: ["No"],
    };

    const preferred = curatedMap[key];
    if (preferred) {
      if (allowed.length > 0) {
        const matched = matchAllowed(preferred);
        if (matched) return matched;
      } else {
        return preferred[0];
      }
    }

    // Never fabricate factual clothing/shoe sizes if missing
    if (/^(?:us |uk |eu )?size$|^waist size$|^inseam$|^shoe size$/i.test(key)) {
      return null;
    }

    const neutralDefaults = [
      "Ungraded",
      "Uncertified",
      "Unbranded",
      "Does not apply",
      "Not Specified",
      "Unknown",
      "Other",
      "Assorted",
      "Various",
      "No",
    ];
    if (allowed.length > 0) {
      const neutralHit = matchAllowed(neutralDefaults);
      if (neutralHit) return neutralHit;
    }
    const mode = aspectMeta?.aspectConstraint?.aspectMode;
    if (mode !== "SELECTION_ONLY") {
      return "Does not apply";
    }
    return null;
  };

  const publishViaSellInventoryRest = async (): Promise<{
    itemId: string;
    listingUrl: string;
    conditionId: number | null;
    conditionName: string;
    sku: string;
  }> => {
    const fulfillmentPolicyId =
      chosenShippingProfileId ||
      sellerDefaults.calculatedShippingProfileId ||
      sellerDefaults.freeShippingProfileId;
    const paymentPolicyId = sellerDefaults.paymentProfileId;
    const returnPolicyId = sellerDefaults.returnProfileId;

    if (!fulfillmentPolicyId || !paymentPolicyId || !returnPolicyId) {
      throw new Error(
        "eBay Sell Account Business Policies (fulfillment, payment, return) are required for Sell Inventory REST publishing."
      );
    }

    const ensureDefaultLocation = async (): Promise<string> => {
      const defaultKey = "rcc-us-default";
      try {
        await ebayRequest(
          `/sell/inventory/v1/location/${encodeURIComponent(defaultKey)}`,
          {
            method: "POST",
            body: JSON.stringify({
              location: {
                address: {
                  postalCode: cleanOriginZip,
                  country: "US",
                },
              },
              locationTypes: ["WAREHOUSE"],
              merchantLocationStatus: "ENABLED",
              name: "Default Shipping Location",
            }),
          }
        );
      } catch (locErr) {
        const msg = locErr instanceof Error ? locErr.message : String(locErr);
        // 25803 / already exists is safe to ignore
        if (!/already exists|25803/i.test(msg)) {
          console.warn("[ebay REST] location creation note:", msg);
        }
      }
      return defaultKey;
    };

    // 1. Ensure a valid eBay merchant inventory location exists (reuse cached REST key when available)
    let merchantLocationKey = sellerDefaults.merchantLocationKey || "";
    if (!merchantLocationKey) {
      try {
        const locRes = await ebayRequest<{
          locations?: Array<{
            merchantLocationKey?: string;
            merchantLocationStatus?: string;
          }>;
        }>("/sell/inventory/v1/location?limit=10");
        const enabledLoc = (locRes.locations || []).find(
          (l) =>
            l.merchantLocationKey &&
            l.merchantLocationStatus !== "DISABLED"
        );
        merchantLocationKey = enabledLoc?.merchantLocationKey || "";
      } catch {
        // create default location below
      }
    }
    let triedDefaultLocation = merchantLocationKey === "rcc-us-default";
    if (!merchantLocationKey) {
      merchantLocationKey = await ensureDefaultLocation();
      triedDefaultLocation = true;
    }

    const condIdToRestEnum = (id: number | null): string | null => {
      switch (id) {
        case null:
          return null;
        case 1000:
          return "NEW";
        case 1500:
          return "NEW_OTHER";
        case 1750:
          return "NEW_WITH_DEFECTS";
        case 2000:
          return "CERTIFIED_REFURBISHED";
        case 2010:
          return "EXCELLENT_REFURBISHED";
        case 2020:
          return "VERY_GOOD_REFURBISHED";
        case 2030:
          return "GOOD_REFURBISHED";
        case 2500:
          return "SELLER_REFURBISHED";
        case 2750:
          return "LIKE_NEW";
        case 2990:
          return "PRE_OWNED_EXCELLENT";
        case 3000:
          return "USED_EXCELLENT";
        case 3010:
          return "PRE_OWNED_FAIR";
        case 4000:
          return "USED_VERY_GOOD";
        case 5000:
          return "USED_GOOD";
        case 6000:
          return "USED_ACCEPTABLE";
        case 7000:
          return "FOR_PARTS_OR_NOT_WORKING";
        default:
          switch (params.conditionChoice) {
            case "new_sealed":
            case "new_with_tags":
              return "NEW";
            case "new_opened":
            case "new_without_tags":
              return "NEW_OTHER";
            case "new_with_defects":
              return "NEW_WITH_DEFECTS";
            case "pre_owned_excellent":
              return "PRE_OWNED_EXCELLENT";
            case "pre_owned_fair":
              return "PRE_OWNED_FAIR";
            case "for_parts":
              return "FOR_PARTS_OR_NOT_WORKING";
            default:
              return "USED_EXCELLENT";
          }
      }
    };

    const validUrls = params.imageUrls
      .filter((u) => /^https?:\/\//i.test(u))
      .slice(0, 24);

    // Sell Inventory REST API rejects forward slashes in the {sku} path segment
    const restSku = cleanSku.replace(/[^a-zA-Z0-9._ -]/g, "-").slice(0, 50);

    // Safety guard: NEVER overwrite an already-PUBLISHED active eBay listing sharing this SKU!
    try {
      const existingCheck = await ebayRequest<{ offers?: EbayOfferRecord[] }>(
        `/sell/inventory/v1/offer?sku=${encodeURIComponent(restSku)}`
      );
      const liveCollision = (existingCheck.offers ?? []).find(
        (o) =>
          o.status === "PUBLISHED" || o.listing?.listingStatus === "ACTIVE"
      );
      if (liveCollision) {
        const liveId = liveCollision.listing?.listingId || liveCollision.offerId;
        throw new Error(
          `SKU "${restSku}" is already used by an active eBay listing (#${liveId}). Please bump or change the SKU before publishing so you don't overwrite that listing.`
        );
      }
    } catch (checkErr) {
      if (
        checkErr instanceof Error &&
        checkErr.message.includes("already used by an active eBay listing")
      ) {
        throw checkErr;
      }
      // 404 / no existing offers for this SKU is expected for brand-new SKUs
    }

    const triedRestConds = new Set<string>();
    const isPlaceholderBrandOrMpn = (v: string) =>
      !v ||
      /^(does\s*not\s*apply|n\/?a|none|unbranded|unknown|not\s*applicable|generic|no\s*brand)$/i.test(
        v.trim()
      );
    // eBay's Sell Inventory REST /publish maps top-level product.brand + product.mpn
    // to <BrandMPN> and rejects error 25002 if only one is provided or either is a placeholder.
    // Brand & MPN are always still sent inside product.aspects.
    let includeBrandMpn =
      !isPlaceholderBrandOrMpn(prodBrand) && !isPlaceholderBrandOrMpn(prodMpn);
    let includeConditionDesc = Boolean(cleanConditionDesc);
    let includeAutoDecline = floorVal > 0 && floorVal < Number(priceStr);
    let activeTitle = cleanTitle;
    let addedBundleToTitle = false;
    let activeCategoryId = params.categoryId;
    let activeDescHtml = safeDescHtml;
    let strippedHtml = false;
    let transientRetries = 0;
    const triedCategories = new Set<string>([activeCategoryId]);
    const attemptedAspectFixes = new Set<string>();
    let offerId = "";

    const upsertActiveSpec = (name: string, value: string) => {
      const cleanName = name.trim().slice(0, 40);
      const cleanVal = value.trim().slice(0, 65);
      if (!cleanName || !cleanVal) return;
      const lower = cleanName.toLowerCase();
      const idx = activeSpecs.findIndex((s) => s.name.toLowerCase() === lower);
      if (idx >= 0) {
        activeSpecs[idx] = { name: cleanName, value: cleanVal };
      } else {
        activeSpecs.push({ name: cleanName, value: cleanVal });
      }
      activeSpecKeys.add(lower);
    };

    const removeActiveSpec = (name: string) => {
      const lower = name.trim().toLowerCase();
      activeSpecs = activeSpecs.filter((s) => s.name.toLowerCase() !== lower);
      activeSpecKeys.delete(lower);
    };

    const parseEbayRestError = (raw: string): {
      errorId: number | null;
      message: string;
      paramValues: string[];
      paramsByName: Map<string, string>;
      combinedText: string;
    } => {
      const jsonStart = raw.indexOf("{");
      if (jsonStart !== -1) {
        try {
          const parsed = JSON.parse(raw.slice(jsonStart)) as {
            errors?: Array<{
              errorId?: number;
              message?: string;
              longMessage?: string;
              parameters?: Array<{ name?: string; value?: string }>;
            }>;
          };
          const first = parsed.errors?.[0];
          if (first) {
            const paramsByName = new Map<string, string>();
            const paramValues: string[] = [];
            for (const p of first.parameters || []) {
              const pn = String(p.name ?? "").trim();
              const pv = String(p.value ?? "").trim();
              if (pn && pv) paramsByName.set(pn, pv);
              if (pv) paramValues.push(pv);
            }
            const msg = String(first.longMessage || first.message || raw);
            return {
              errorId: typeof first.errorId === "number" ? first.errorId : null,
              message: msg,
              paramValues,
              paramsByName,
              combinedText: [msg, ...paramValues].join(" | "),
            };
          }
        } catch {
          // fallback to raw text
        }
      }
      return {
        errorId: null,
        message: raw,
        paramValues: [],
        paramsByName: new Map(),
        combinedText: raw,
      };
    };

    for (let attempt = 0; attempt < 14; attempt++) {
      const restCondition = condIdToRestEnum(activeCond.id);
      triedRestConds.add(String(restCondition));

      const aspectsMap: Record<string, string[]> = {};
      for (const s of activeSpecs) {
        const k = s.name.trim().slice(0, 40);
        const v = s.value.trim().slice(0, 65);
        if (!k || !v) continue;
        aspectsMap[k] = [v];
      }

      const invItemPayload: Record<string, unknown> = {
        availability: {
          shipToLocationAvailability: {
            quantity: qty,
          },
        },
        ...(restCondition ? { condition: restCondition } : {}),
        ...(includeConditionDesc &&
        cleanConditionDesc &&
        restCondition &&
        restCondition !== "NEW"
          ? {
              conditionDescription: cleanConditionDesc.slice(0, 1000),
            }
          : {}),
        packageWeightAndSize: {
          dimensions: {
            height: hgt,
            length: len,
            width: wid,
            unit: "INCH",
          },
          weight: {
            value: Math.max(0.1, Number((totalOz / 16).toFixed(2))),
            unit: "POUND",
          },
        },
        product: {
          title: activeTitle,
          description: activeDescHtml,
          aspects: aspectsMap,
          ...(includeBrandMpn ? { brand: prodBrand, mpn: prodMpn } : {}),
          imageUrls: validUrls,
          ...(activeProdIds.isbn ? { isbn: [activeProdIds.isbn] } : {}),
          ...(activeProdIds.upc ? { upc: [activeProdIds.upc] } : {}),
          ...(activeProdIds.ean ? { ean: [activeProdIds.ean] } : {}),
        },
      };

      const listingPolicies: Record<string, unknown> = {
        fulfillmentPolicyId,
        paymentPolicyId,
        returnPolicyId,
        ...(includeBestOffer
          ? {
              bestOfferTerms: {
                bestOfferEnabled: true,
                ...(includeAutoDecline
                  ? {
                      autoDeclinePrice: {
                        value: roundCurrency(floorVal).toFixed(2),
                        currency: "USD",
                      },
                    }
                  : {}),
              },
            }
          : {}),
      };

      const offerBody: Record<string, unknown> = {
        sku: restSku,
        marketplaceId: "EBAY_US",
        format: "FIXED_PRICE",
        availableQuantity: qty,
        categoryId: activeCategoryId,
        listingDescription: activeDescHtml,
        listingDuration: "GTC",
        merchantLocationKey,
        pricingSummary: {
          price: {
            value: priceStr,
            currency: "USD",
          },
        },
        listingPolicies,
      };

      try {
        // 2. Create or update Inventory Item (Modernized Sell Inventory REST API)
        await ebayRequest(
          `/sell/inventory/v1/inventory_item/${encodeURIComponent(restSku)}`,
          {
            method: "PUT",
            body: JSON.stringify(invItemPayload),
          }
        );

        // 3. Create or update Offer
        if (offerId) {
          await ebayRequest(
            `/sell/inventory/v1/offer/${encodeURIComponent(offerId)}`,
            {
              method: "PUT",
              body: JSON.stringify(offerBody),
            }
          );
        } else {
          try {
            const offerRes = await ebayRequest<{ offerId?: string }>(
              "/sell/inventory/v1/offer",
              {
                method: "POST",
                body: JSON.stringify(offerBody),
              }
            );
            offerId = offerRes.offerId || "";
          } catch (offerErr) {
            const msg =
              offerErr instanceof Error ? offerErr.message : String(offerErr);
            if (/already exists/i.test(msg)) {
              const existingRes = await ebayRequest<{
                offers?: Array<{
                  offerId?: string;
                  status?: string;
                  listing?: { listingId?: string; listingStatus?: string };
                }>;
              }>(
                `/sell/inventory/v1/offer?sku=${encodeURIComponent(restSku)}`
              );
              const existingUnpublished = existingRes.offers?.find(
                (o) =>
                  o.status !== "PUBLISHED" &&
                  o.listing?.listingStatus !== "ACTIVE"
              );
              if (!existingUnpublished?.offerId) {
                throw new Error(
                  `SKU "${restSku}" already has a live eBay offer. Please change the SKU so you don't overwrite that listing.`
                );
              }
              offerId = existingUnpublished.offerId;
              await ebayRequest(
                `/sell/inventory/v1/offer/${encodeURIComponent(offerId)}`,
                {
                  method: "PUT",
                  body: JSON.stringify(offerBody),
                }
              );
            } else {
              throw offerErr;
            }
          }
        }

        if (!offerId) {
          throw new Error("eBay Sell Inventory REST API could not create offer.");
        }

        // 4. Publish Offer -> live eBay Listing ID!
        const pubRes = await ebayRequest<{ listingId?: string }>(
          `/sell/inventory/v1/offer/${encodeURIComponent(offerId)}/publish`,
          { method: "POST" }
        );
        const listingId = pubRes.listingId?.trim();
        if (!listingId) {
          throw new Error(
            "eBay REST offer published but did not return a listingId."
          );
        }

        return {
          itemId: listingId,
          listingUrl: `${webBase}/${listingId}`,
          conditionId: activeCond.id,
          conditionName: activeCond.name,
          sku: restSku,
        };
      } catch (restErr) {
        const errMsg =
          restErr instanceof Error ? restErr.message : String(restErr);
        const parsedErr = parseEbayRestError(errMsg);
        const fullText = parsedErr.combinedText;

        // Self-heal 1: Best Offer unavailable for category
        if (
          includeBestOffer &&
          (isBestOfferUnavailableError(restErr) ||
            /best\s*offer[^.\n]*(?:not\s*(?:eligible|supported|available|allowed)|unavailable|disabled|cannot|invalid)/i.test(
              fullText
            ))
        ) {
          console.warn(
            `[ebay REST] publish(${restSku}) Best Offer unavailable for category ${activeCategoryId} — retrying without Best Offer`
          );
          includeBestOffer = false;
          continue;
        }

        // Self-heal 2: Best Offer auto-decline threshold rejected
        if (
          includeBestOffer &&
          includeAutoDecline &&
          isBestOfferThresholdError(restErr)
        ) {
          console.warn(
            `[ebay REST] publish(${restSku}) auto-decline threshold rejected — retrying with Best Offer enabled (no auto-decline)`
          );
          includeAutoDecline = false;
          continue;
        }

        // Self-heal 3: Missing or invalid ISBN / UPC / EAN / GTIN / BrandMPN / MPN / Manufacturer
        if (
          /\bisbn\b.*(?:missing|invalid|not valid|required|format)/i.test(
            fullText
          ) &&
          activeProdIds.isbn !== "Does not apply"
        ) {
          console.warn(
            `[ebay REST] publish(${restSku}) ISBN missing/rejected — retrying with isbn=["Does not apply"]`
          );
          activeProdIds.isbn = "Does not apply";
          continue;
        }
        if (
          /\bupc\b.*(?:missing|invalid|not valid|required|format)/i.test(
            fullText
          ) &&
          activeProdIds.upc !== "Does not apply"
        ) {
          console.warn(
            `[ebay REST] publish(${restSku}) UPC missing/rejected — retrying with upc=["Does not apply"]`
          );
          activeProdIds.upc = "Does not apply";
          continue;
        }
        if (
          /\b(?:ean|gtin)\b.*(?:missing|invalid|not valid|required|format)/i.test(
            fullText
          ) &&
          activeProdIds.ean !== "Does not apply"
        ) {
          console.warn(
            `[ebay REST] publish(${restSku}) EAN/GTIN missing/rejected — retrying with ean=["Does not apply"]`
          );
          activeProdIds.ean = "Does not apply";
          continue;
        }
        if (/brandmpn/i.test(fullText) && includeBrandMpn) {
          console.warn(
            `[ebay REST] publish(${restSku}) BrandMPN rejected — retrying with Brand/MPN in aspects only`
          );
          includeBrandMpn = false;
          continue;
        }
        if (
          /\bmpn\b.*(?:missing|required|invalid)/i.test(fullText) &&
          !activeSpecKeys.has("mpn")
        ) {
          console.warn(
            `[ebay REST] publish(${restSku}) MPN missing — setting MPN="Does not apply"`
          );
          upsertActiveSpec("MPN", "Does not apply");
          continue;
        }

        // Self-heal 4a: Error 25129 / Incompatible Dependent Aspect (e.g. "Regular is not a valid Size Type for the Size 3")
        // or Unsupported Custom Aspect Value (e.g. "no longer support custom values for Size")
        const depMatch = fullText.match(
          /([A-Za-z0-9 &/'".+-]+?)\s+is\s+not\s+a\s+valid\s+([A-Za-z0-9 &/'-]+?)\s+for\s+the\s+([A-Za-z0-9 &/'-]+?)\s+([A-Za-z0-9 ./'-]+?)(?:\.|,|\||$)/i
        );
        if (depMatch) {
          const badVal = depMatch[1].trim();
          const targetAspect = depMatch[2].trim();
          const driverAspect = depMatch[3].trim();
          const driverVal = depMatch[4].trim();
          const fixKey = `dep:${targetAspect.toLowerCase()}:${badVal.toLowerCase()}:${driverAspect.toLowerCase()}:${driverVal.toLowerCase()}`;
          if (!attemptedAspectFixes.has(fixKey)) {
            attemptedAspectFixes.add(fixKey);
            const resolved = await resolveCompatibleEbayDependentAspect({
              categoryId: activeCategoryId,
              targetAspect,
              badValue: badVal,
              driverAspect,
              driverValue: driverVal,
            });
            if (resolved.action === "replace") {
              console.warn(
                `[ebay REST] publish(${restSku}) self-healed dependent aspect ${targetAspect}: "${badVal}" -> "${resolved.value}" (for ${driverAspect}="${driverVal}")`
              );
              upsertActiveSpec(targetAspect, resolved.value);
              continue;
            } else if (resolved.action === "remove") {
              console.warn(
                `[ebay REST] publish(${restSku}) removed incompatible optional aspect ${targetAspect}="${badVal}"`
              );
              removeActiveSpec(targetAspect);
              continue;
            }
          }
        }

        // Self-heal 4a-ii: Error 25129 / 25002 custom or invalid value for an aspect
        const customAspectFromMsg =
          fullText.match(/no longer support custom values for\s+([^.\n,|]+?)(?:\.|,|\||$)/i)?.[1]?.trim() ||
          fullText.match(/(?:invalid|not a valid)\s+(?:trait\s+)?value(?:\(s\))?\s+for\s+(?:eBay recommended trait name\s+)?['"]?([^."'\n,|]+?)['"]?(?:\.|,|\||$)/i)?.[1]?.trim() ||
          (parsedErr.errorId === 25129 ? parsedErr.paramsByName.get("3")?.trim() : undefined);
        if (customAspectFromMsg) {
          const currentSpec = activeSpecs.find(
            (s) => s.name.toLowerCase() === customAspectFromMsg.toLowerCase()
          );
          const badVal =
            parsedErr.paramsByName.get("4")?.trim() || currentSpec?.value || "";
          const fixKey = `custom:${customAspectFromMsg.toLowerCase()}:${badVal.toLowerCase()}`;
          if (badVal && !attemptedAspectFixes.has(fixKey)) {
            attemptedAspectFixes.add(fixKey);
            // If it's Size and we haven't checked Size Type compatibility yet, check dependent Size Type first!
            if (customAspectFromMsg.toLowerCase() === "size") {
              const curSt =
                activeSpecs.find((s) => s.name.toLowerCase() === "size type")
                  ?.value || "Regular";
              const depFix = await resolveCompatibleEbayDependentAspect({
                categoryId: activeCategoryId,
                targetAspect: "Size Type",
                badValue: curSt,
                driverAspect: "Size",
                driverValue: badVal,
              });
              if (depFix.action === "replace") {
                console.warn(
                  `[ebay REST] publish(${restSku}) self-healed Size Type -> "${depFix.value}" for Size="${badVal}"`
                );
                upsertActiveSpec("Size Type", depFix.value);
                continue;
              }
            }
            const rep = await resolveValidEbayAspectReplacement({
              categoryId: activeCategoryId,
              aspectName: customAspectFromMsg,
              badValue: badVal,
            });
            if (rep.action === "replace") {
              console.warn(
                `[ebay REST] publish(${restSku}) self-healed ${customAspectFromMsg}: "${badVal}" -> "${rep.value}"`
              );
              upsertActiveSpec(customAspectFromMsg, rep.value);
              continue;
            } else if (rep.action === "remove") {
              console.warn(
                `[ebay REST] publish(${restSku}) removed unsupported optional ${customAspectFromMsg}="${badVal}"`
              );
              removeActiveSpec(customAspectFromMsg);
              continue;
            }
          }
        }

        // Self-heal 4b: Missing required item specifics / aspects (validated against Taxonomy REST API)
        const missingAspectNames = new Set<string>();
        for (const m of fullText.matchAll(
          /The item specific\s+['"]?([^."'\n|]+?)['"]?\s+is missing/gi
        )) {
          if (m[1]?.trim()) missingAspectNames.add(m[1].trim());
        }
        for (const m of fullText.matchAll(
          /(?:missing|required)\s+(?:item\s+specific|aspect)s?[:\s]+['"]?([^."'\n,|]+?)['"]?(?:\.|,|\||$)/gi
        )) {
          if (m[1]?.trim()) missingAspectNames.add(m[1].trim());
        }
        for (const m of fullText.matchAll(
          /aspect\s+['"]?([^."'\n|]+?)['"]?\s+is\s+(?:missing|required)/gi
        )) {
          if (m[1]?.trim()) missingAspectNames.add(m[1].trim());
        }
        const missingAspects = [...missingAspectNames].filter(
          (name) => name && !activeSpecKeys.has(name.toLowerCase())
        );
        if (missingAspects.length > 0) {
          if (cachedAspects === null) {
            cachedAspects = await fetchEbayCategoryAspects(activeCategoryId);
          }
          let addedAny = false;
          for (const aspName of missingAspects) {
            const meta = cachedAspects.find(
              (a) =>
                a.localizedAspectName?.trim().toLowerCase() ===
                aspName.toLowerCase()
            );
            const safeVal = pickSafeFallbackAspectValue(aspName, meta);
            if (safeVal) {
              const canonicalName =
                meta?.localizedAspectName?.trim() || aspName;
              upsertActiveSpec(canonicalName, safeVal);
              activeSpecKeys.add(aspName.toLowerCase());
              addedAny = true;
              console.warn(
                `[ebay REST] publish(${restSku}) auto-filled missing required specific ${canonicalName}="${safeVal}" for category ${activeCategoryId}`
              );
            }
          }
          if (addedAny) continue;
        }

        // Self-heal 4c: eBay SPx_ItemConditionField_IrrelventTerms (error 25019) rejects conditionDescription
        if (
          includeConditionDesc &&
          /SPx_ItemConditionField|item\s+condition\s+description\s+field|condition\s+unrelated\s+information/i.test(
            fullText
          )
        ) {
          console.warn(
            `[ebay REST] publish(${restSku}) conditionDescription rejected by eBay SPx filter — retrying without conditionDescription`
          );
          includeConditionDesc = false;
          continue;
        }

        // Self-heal 4c-bundle: eBay LP_Miscat_* (error 25019) requires the word "Bundle" in the title
        // when selling an electronic device (GPS, camera, console, etc.) with accessories
        if (
          !addedBundleToTitle &&
          !/\bbundle\b/i.test(activeTitle) &&
          /LP_Miscat_|include the word\s+(?:["“']|&ldquo;|&quot;)?bundle/i.test(
            fullText
          )
        ) {
          const inserted = /\bw\/|\bwith\b/i.test(activeTitle)
            ? activeTitle.replace(/\s+(w\/|with)\b/i, " Bundle $1")
            : `${activeTitle} Bundle`;
          if (inserted.length <= 80) {
            activeTitle = inserted;
          } else {
            const trimmed = inserted
              .replace(
                /\b(Automotive|Portable|Original|Genuine|Complete|Vehicle)\s+/gi,
                ""
              )
              .replace(/\s+/g, " ")
              .trim();
            activeTitle =
              trimmed.length <= 80
                ? trimmed
                : trimmed.slice(0, 80).replace(/\s+\S*$/, "").trim();
          }
          addedBundleToTitle = true;
          console.warn(
            `[ebay REST] publish(${restSku}) eBay LP_Miscat bundle filter triggered — auto-updated title to "${activeTitle}" and retrying`
          );
          continue;
        }

        // Self-heal 4d: Prohibited HTML / Active Content in listingDescription -> strip to clean paragraphs
        if (
          !strippedHtml &&
          /active\s*content|html\s*(?:tag|code|not\s*allowed)|javascript|listingDescription/i.test(
            fullText
          )
        ) {
          const plainOnly = activeDescHtml
            .replace(/<br\s*\/?>/gi, "\n")
            .replace(/<\/(?:p|div|li|h[1-6])>/gi, "\n")
            .replace(/<[^>]+>/g, " ")
            .replace(/\s+\n/g, "\n")
            .replace(/\n{3,}/g, "\n\n")
            .trim();
          activeDescHtml = plainOnly
            .split(/\n{2,}/)
            .map((p) => `<p>${escapeXml(p.trim())}</p>`)
            .join("");
          strippedHtml = true;
          console.warn(
            `[ebay REST] publish(${restSku}) stripped HTML formatting from description and retrying`
          );
          continue;
        }

        // Self-heal 4e: Invalid or non-leaf category ID (error 25005) -> auto-switch to live leaf category
        if (
          parsedErr.errorId === 25005 ||
          /(?:not\s+a\s+leaf\s+category|invalid\s+category|category\s+id\s+is\s+not\s+valid)/i.test(
            fullText
          )
        ) {
          const suggestions = await suggestEbayCategories(cleanTitle);
          const nextCat = suggestions.find(
            (c) => c.categoryId && !triedCategories.has(c.categoryId)
          );
          if (nextCat) {
            triedCategories.add(nextCat.categoryId);
            activeCategoryId = nextCat.categoryId;
            const reval = await normalizeAndValidateEbayAspects({
              categoryId: activeCategoryId,
              specs: activeSpecs,
              title: cleanTitle,
              brand: prodBrand,
              conditionChoice: params.conditionChoice,
            });
            activeSpecs = reval.specs;
            activeSpecKeys.clear();
            for (const s of activeSpecs) activeSpecKeys.add(s.name.toLowerCase());
            cachedAspects = reval.aspectsMeta;
            console.warn(
              `[ebay REST] publish(${restSku}) switched non-leaf/invalid category -> #${activeCategoryId} (${nextCat.categoryPath})`
            );
            continue;
          }
        }

        // Self-heal 5: Invalid condition enum for category — advance through Metadata-resolved candidateQueue
        if (
          isInvalidConditionError(restErr) ||
          /condition[^.\n]*(?:invalid|not\s*(?:valid|supported|applicable|allowed)|required|missing)/i.test(
            fullText
          )
        ) {
          let nextIdx = condIndex + 1;
          while (
            nextIdx < candidateQueue.length &&
            triedRestConds.has(String(condIdToRestEnum(candidateQueue[nextIdx].id)))
          ) {
            nextIdx += 1;
          }
          if (nextIdx < candidateQueue.length) {
            const nextCond = candidateQueue[nextIdx];
            console.warn(
              `[ebay REST] publish(${restSku}) rejected condition=${restCondition} for category ${activeCategoryId} — retrying with ConditionID=${nextCond.id} (${nextCond.name})`
            );
            condIndex = nextIdx;
            activeCond = nextCond;
            continue;
          }
        }

        // Self-heal 6: Invalid/disabled merchantLocationKey or missing Country/PostalCode -> switch to default location
        if (
          !triedDefaultLocation &&
          /merchant\s*location|inventory\s*location|item\.country|postal\s*code|country\s+is\s+required/i.test(
            fullText
          )
        ) {
          console.warn(
            `[ebay REST] publish(${restSku}) location "${merchantLocationKey}" rejected — switching to default location`
          );
          merchantLocationKey = await ensureDefaultLocation();
          triedDefaultLocation = true;
          continue;
        }

        // Self-heal 7: Transient eBay 5xx / 25001 system error -> brief backoff retry
        if (
          transientRetries < 2 &&
          (parsedErr.errorId === 25001 ||
            /system error has occurred|\(50[0234]\)/i.test(errMsg))
        ) {
          transientRetries += 1;
          console.warn(
            `[ebay REST] publish(${restSku}) transient eBay error (retry ${transientRetries}/2) — retrying in 1.2s`
          );
          await new Promise((r) => setTimeout(r, 1200));
          continue;
        }

        throw new Error(formatFriendlyEbayError(restErr));
      }
    }

    throw new Error(
      `eBay Sell Inventory REST publish(${restSku}) exhausted retry attempts.`
    );
  };

  // PRIMARY PATH: Modernized eBay Sell Inventory REST API (OAuth 2.0, 2M/day quota, zero Trading API calls)
  const hasRestBusinessPolicies = Boolean(
    sellerDefaults.useSellerProfiles &&
      sellerDefaults.paymentProfileId &&
      sellerDefaults.returnProfileId &&
      (chosenShippingProfileId ||
        sellerDefaults.calculatedShippingProfileId ||
        sellerDefaults.freeShippingProfileId)
  );
  if (hasRestBusinessPolicies) {
    return await publishViaSellInventoryRest();
  }

  // LEGACY FALLBACK ONLY: Used only when eBay Business Policies are not enabled on the seller's account.
  for (let attempt = 0; attempt < 12; attempt++) {
    try {
      resXml = await ebayTradingRequest(
        "AddFixedPriceItem",
        buildItemXml(activeCond.id, includeBestOffer, activeProdIds, activeSpecs)
      );
      break;
    } catch (addErr) {
      const errMsg = addErr instanceof Error ? addErr.message : String(addErr);
      if (/#518|exceeded usage limit/i.test(errMsg)) {
        console.warn(
          `[ebay] AddFixedPriceItem(${cleanSku}) hit Trading API #518 daily limit — attempting Sell Inventory REST API!`
        );
        return await publishViaSellInventoryRest();
      }
      if (isBestOfferUnavailableError(addErr) && includeBestOffer) {
        console.warn(
          `[ebay] AddFixedPriceItem(${cleanSku}) hit Best Offer unavailable for category ${params.categoryId} — retrying without Best Offer:`,
          addErr
        );
        includeBestOffer = false;
        continue;
      }
      if (
        /\bisbn\b.*(?:missing|invalid|not valid|required)/i.test(errMsg) &&
        activeProdIds.isbn !== "Does not apply"
      ) {
        console.warn(
          `[ebay] AddFixedPriceItem(${cleanSku}) ISBN rejected/missing — retrying with ISBN="Does not apply"`
        );
        activeProdIds.isbn = "Does not apply";
        continue;
      }
      if (
        /\bupc\b.*(?:missing|invalid|not valid|required)/i.test(errMsg) &&
        activeProdIds.upc !== "Does not apply"
      ) {
        console.warn(
          `[ebay] AddFixedPriceItem(${cleanSku}) UPC rejected/missing — retrying with UPC="Does not apply"`
        );
        activeProdIds.upc = "Does not apply";
        continue;
      }
      if (
        /\bean\b.*(?:missing|invalid|not valid|required)/i.test(errMsg) &&
        activeProdIds.ean !== "Does not apply"
      ) {
        console.warn(
          `[ebay] AddFixedPriceItem(${cleanSku}) EAN rejected/missing — retrying with EAN="Does not apply"`
        );
        activeProdIds.ean = "Does not apply";
        continue;
      }
      const missingAspects = [
        ...new Set(
          Array.from(
            errMsg.matchAll(/The item specific\s+([^.]+?)\s+is missing/gi)
          ).map((m) => m[1].trim())
        ),
      ].filter((name) => name && !activeSpecKeys.has(name.toLowerCase()));
      if (missingAspects.length > 0) {
        if (cachedAspects === null) {
          cachedAspects = await fetchEbayCategoryAspects(params.categoryId);
        }
        let addedAny = false;
        for (const aspName of missingAspects) {
          const meta = cachedAspects.find(
            (a) =>
              a.localizedAspectName?.trim().toLowerCase() ===
              aspName.toLowerCase()
          );
          const safeVal = pickSafeFallbackAspectValue(aspName, meta);
          if (safeVal) {
            const canonicalName = meta?.localizedAspectName?.trim() || aspName;
            activeSpecs.push({ name: canonicalName, value: safeVal });
            activeSpecKeys.add(canonicalName.toLowerCase());
            activeSpecKeys.add(aspName.toLowerCase());
            addedAny = true;
            console.warn(
              `[ebay] AddFixedPriceItem(${cleanSku}) auto-filled missing required specific ${canonicalName}="${safeVal}" for category ${params.categoryId}`
            );
          }
        }
        if (addedAny) continue;
      }
      if (isInvalidConditionError(addErr) && condIndex + 1 < candidateQueue.length) {
        const nextCond = candidateQueue[condIndex + 1];
        console.warn(
          `[ebay] AddFixedPriceItem(${cleanSku}) rejected ConditionID=${activeCond.id} for category ${params.categoryId} — retrying with ConditionID=${nextCond.id} (${nextCond.name})`
        );
        condIndex += 1;
        activeCond = nextCond;
        continue;
      }
      throw addErr;
    }
  }

  const newItemId = extractXmlTag(resXml, "ItemID");
  if (!newItemId) {
    throw new Error("eBay AddFixedPriceItem succeeded but did not return an ItemID.");
  }

  return {
    itemId: newItemId,
    listingUrl: `${webBase}/${newItemId}`,
    conditionId: activeCond.id,
    conditionName: activeCond.name,
    sku: cleanSku,
  };
}

export interface EbayUnpublishedDraftOffer {
  offerId: string;
  sku: string;
  title: string;
  brand: string;
  categoryId: string;
  price: number;
  floorPrice: number | null;
  quantity: number;
  conditionChoice: StudioConditionChoice;
  conditionDescription: string;
  descriptionHtml: string;
  descriptionPlain: string;
  imageUrls: string[];
  itemSpecifics: Array<{ name: string; value: string }>;
  weightOz: number;
  lengthIn: number;
  widthIn: number;
  heightIn: number;
}

function mapRestConditionToStudioChoice(
  cond: string | undefined,
  title: string
): StudioConditionChoice {
  const c = (cond || "").toUpperCase();
  const looksClothing =
    /\b(dress|shirt|blouse|pants|jeans|jacket|coat|sweater|hoodie|skirt|shorts|shoes|boots|sneakers|top|romper|jumpsuit|suit|blazer|express|nike|lululemon)\b/i.test(
      title
    );
  switch (c) {
    case "NEW":
      return looksClothing ? "new_with_tags" : "new_sealed";
    case "NEW_OTHER":
      return looksClothing ? "new_without_tags" : "new_opened";
    case "NEW_WITH_DEFECTS":
      return "new_with_defects";
    case "PRE_OWNED_EXCELLENT":
      return "pre_owned_excellent";
    case "PRE_OWNED_FAIR":
      return "pre_owned_fair";
    case "FOR_PARTS_OR_NOT_WORKING":
      return "for_parts";
    default:
      return looksClothing ? "pre_owned_good" : "pre_owned";
  }
}

/**
 * Recovers unpublished draft offers (and all their already-uploaded eBay Commerce Media
 * image URLs, title, description, aspects, and dimensions) from eBay's Sell Inventory REST API.
 */
export async function fetchUnpublishedEbayDraftOffers(
  offerId?: string | null
): Promise<EbayUnpublishedDraftOffer[]> {
  if (!isEbayConfigured()) return [];

  interface RawOfferDetail {
    offerId?: string;
    sku?: string;
    status?: string;
    categoryId?: string;
    availableQuantity?: number;
    listingDescription?: string;
    pricingSummary?: { price?: { value?: string | number } };
    listingPolicies?: {
      bestOfferTerms?: { autoDeclinePrice?: { value?: string | number } };
    };
  }

  interface RawInvItemDetail {
    sku?: string;
    condition?: string;
    conditionDescription?: string;
    packageWeightAndSize?: {
      dimensions?: { length?: number; width?: number; height?: number };
      weight?: { value?: number; unit?: string };
    };
    product?: {
      title?: string;
      description?: string;
      brand?: string;
      imageUrls?: string[];
      aspects?: Record<string, string[]>;
    };
  }

  const buildDraft = (
    offer: RawOfferDetail,
    inv: RawInvItemDetail
  ): EbayUnpublishedDraftOffer => {
    const title = (inv.product?.title || offer.sku || "Untitled eBay Draft").trim();
    const descHtml = offer.listingDescription || inv.product?.description || "";
    const descPlain = stripHtmlTags(descHtml);
    const aspects = inv.product?.aspects || {};
    const specs: Array<{ name: string; value: string }> = [];
    for (const [k, vals] of Object.entries(aspects)) {
      const v = Array.isArray(vals) ? vals[0] : "";
      if (k.trim() && v?.trim()) {
        specs.push({ name: k.trim(), value: v.trim() });
      }
    }
    const brand =
      inv.product?.brand?.trim() ||
      specs.find((s) => s.name.toLowerCase() === "brand")?.value ||
      "";
    const weightVal = Number(inv.packageWeightAndSize?.weight?.value || 0);
    const weightUnit = (inv.packageWeightAndSize?.weight?.unit || "POUND").toUpperCase();
    const weightOz =
      weightVal > 0
        ? Math.max(
            1,
            Math.round(weightUnit === "POUND" ? weightVal * 16 : weightVal)
          )
        : 12;
    const dims = inv.packageWeightAndSize?.dimensions;
    const price = Number(offer.pricingSummary?.price?.value || 0) || 0;
    const floorRaw = Number(
      offer.listingPolicies?.bestOfferTerms?.autoDeclinePrice?.value || 0
    );

    return {
      offerId: String(offer.offerId || ""),
      sku: String(offer.sku || inv.sku || ""),
      title,
      brand,
      categoryId: String(offer.categoryId || ""),
      price: roundCurrency(price),
      floorPrice: floorRaw > 0 ? roundCurrency(floorRaw) : null,
      quantity: Math.max(1, Math.round(Number(offer.availableQuantity || 1))),
      conditionChoice: mapRestConditionToStudioChoice(inv.condition, title),
      conditionDescription: (inv.conditionDescription || "").trim(),
      descriptionHtml: descHtml,
      descriptionPlain: descPlain,
      imageUrls: (inv.product?.imageUrls || []).filter((u) =>
        /^https?:\/\//i.test(u)
      ),
      itemSpecifics: specs,
      weightOz,
      lengthIn: Math.max(1, Math.round(Number(dims?.length || 10))),
      widthIn: Math.max(1, Math.round(Number(dims?.width || 8))),
      heightIn: Math.max(1, Math.round(Number(dims?.height || 4))),
    };
  };

  // Direct lookup by Offer ID (instant 2 REST calls)
  if (offerId?.trim()) {
    const cleanOfferId = offerId.trim();
    const offer = await ebayRequest<RawOfferDetail>(
      `/sell/inventory/v1/offer/${encodeURIComponent(cleanOfferId)}`
    );
    if (!offer?.sku) return [];
    const inv = await ebayRequest<RawInvItemDetail>(
      `/sell/inventory/v1/inventory_item/${encodeURIComponent(offer.sku)}`
    );
    return [buildDraft(offer, inv)];
  }

  // Otherwise scan inventory items for UNPUBLISHED offers (newest offer IDs first)
  const allItems: RawInvItemDetail[] = [];
  for (let offset = 0; offset < 300; offset += 100) {
    const invRes = await ebayRequest<{
      inventoryItems?: RawInvItemDetail[];
      next?: string;
      total?: number;
    }>(`/sell/inventory/v1/inventory_item?limit=100&offset=${offset}`);
    const batch = invRes.inventoryItems ?? [];
    allItems.push(...batch);
    if (batch.length < 100 || (!invRes.next && (invRes.total ?? 0) <= offset + batch.length)) {
      break;
    }
  }

  const drafts: EbayUnpublishedDraftOffer[] = [];
  const batchSize = 8;
  for (let i = 0; i < allItems.length; i += batchSize) {
    const chunk = allItems.slice(i, i + batchSize);
    await Promise.all(
      chunk.map(async (inv) => {
        if (!inv.sku) return;
        try {
          const offerRes = await ebayRequest<{ offers?: RawOfferDetail[] }>(
            `/sell/inventory/v1/offer?sku=${encodeURIComponent(inv.sku)}`
          );
          for (const offer of offerRes.offers ?? []) {
            if (offer.status === "UNPUBLISHED" && offer.offerId) {
              drafts.push(buildDraft(offer, inv));
            }
          }
        } catch {
          // ignore individual lookup errors
        }
      })
    );
  }

  // Sort newest offerId first (eBay offer IDs increase monotonically)
  drafts.sort((a, b) => {
    try {
      const diff = BigInt(b.offerId) - BigInt(a.offerId);
      return diff > BigInt(0) ? 1 : diff < BigInt(0) ? -1 : 0;
    } catch {
      return b.offerId.localeCompare(a.offerId);
    }
  });

  return drafts.slice(0, 20);
}


