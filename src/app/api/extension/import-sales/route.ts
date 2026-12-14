import { NextResponse } from "next/server";
import { cascadeDelistOtherChannelsForSoldItem } from "@/lib/auto-delist";
import { roundCurrency } from "@/lib/stale-engine";
import { getSupabaseServerClient, isSupabaseConfigured } from "@/lib/supabase";
import type { MarketplaceType, OrderFulfillmentStatus } from "@/lib/types";

export const maxDuration = 60;

interface ScannedSaleInput {
  externalOrderId: string;
  externalListingId?: string | null;
  sku?: string | null;
  title: string;
  imageUrl?: string | null;
  quantity?: number | null;
  grossSalePrice: number;
  marketplaceFees?: number | null;
  shippingCost?: number | null;
  refundAmount?: number | null;
  fulfillmentStatus?: OrderFulfillmentStatus | null;
  soldAt?: string | null;
  verifiedSold?: boolean;
}

type ImportableSalesMarketplace = Exclude<MarketplaceType, "ebay">;

interface ImportSalesBody {
  marketplace: ImportableSalesMarketplace;
  sales: ScannedSaleInput[];
  cascadeDelist?: boolean;
}

const STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "from",
  "new",
  "nwt",
  "nwot",
  "euc",
  "guc",
  "size",
  "sz",
  "mens",
  "men",
  "womens",
  "women",
  "vintage",
  "lot",
  "of",
  "in",
  "on",
  "to",
  "by",
]);

function stripDepopSlugHash(raw: string): string {
  const trimmed = String(raw || "").trim();
  const m = trimmed.match(
    /^(.{6,}?)[-_ ]([a-f0-9]{4}|(?=[a-z0-9]*\d)(?=[a-z0-9]*[a-z])[a-z0-9]{4})$/i
  );
  if (m && !/^(19|20)\d{2}$/.test(m[2]) && !/^[2-6]xl$/i.test(m[2])) {
    return m[1].trim();
  }
  return trimmed;
}

function tokenize(raw: string): Set<string> {
  return new Set(
    stripDepopSlugHash(raw)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .split(/\s+/)
      .filter((w) => w.length >= 2 && !STOPWORDS.has(w))
  );
}

function titleScore(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let hit = 0;
  for (const w of a) {
    if (b.has(w)) hit += 1;
  }
  if (hit === 0) return 0;
  const dice = (2 * hit) / (a.size + b.size);
  const contain = hit / Math.min(a.size, b.size);
  if (a.size >= 2 && a.size <= 6 && contain >= 0.8) {
    return dice * 0.45 + contain * 0.55;
  }
  return dice * 0.65 + contain * 0.35;
}

function estimateMarketplaceFee(
  marketplace: ImportableSalesMarketplace,
  gross: number
): number {
  if (gross <= 0) return 0;
  if (marketplace === "poshmark") {
    return gross < 15 ? 2.95 : roundCurrency(gross * 0.2);
  }
  if (marketplace === "mercari") {
    return roundCurrency(gross * 0.1);
  }
  if (marketplace === "etsy") {
    // 6.5% transaction fee + 3% + $0.25 payment processing + $0.20 listing fee
    return roundCurrency(gross * 0.095 + 0.45);
  }
  if (marketplace === "depop") {
    // US Depop: 0% selling fee, 3.3% + $0.45 payment processing
    return roundCurrency(gross * 0.033 + 0.45);
  }
  return roundCurrency(Math.max(0.8, gross * 0.1));
}

function normalizeIsoDate(raw?: string | null): string {
  if (raw) {
    const ms = Date.parse(raw);
    if (!Number.isNaN(ms)) {
      return new Date(ms).toISOString();
    }
  }
  return new Date().toISOString();
}

export async function POST(request: Request) {
  try {
    const body = (await request.json()) as ImportSalesBody;
    const marketplace = body?.marketplace;
    if (
      marketplace !== "poshmark" &&
      marketplace !== "mercari" &&
      marketplace !== "depop" &&
      marketplace !== "facebook" &&
      marketplace !== "etsy"
    ) {
      return NextResponse.json(
        { error: "marketplace must be poshmark, mercari, depop, etsy, or facebook" },
        { status: 400 }
      );
    }

    const rawSales = Array.isArray(body.sales) ? body.sales : [];
    if (rawSales.length === 0) {
      return NextResponse.json({
        mode: "live",
        marketplace,
        importedCount: 0,
        updatedCount: 0,
        skippedCount: 0,
        totalReceived: 0,
        message: `No ${marketplace} sold orders were found on the page.`,
      });
    }

    const supabase = getSupabaseServerClient();
    if (!supabase || !isSupabaseConfigured()) {
      return NextResponse.json(
        { error: "Supabase is not configured in this environment." },
        { status: 400 }
      );
    }

    // 1. Load existing sales_orders for this marketplace to avoid duplicates
    const existingSales = new Map<
      string,
      {
        id: string;
        item_id: string;
        item_sku: string;
        isOrphan: boolean;
        fulfillment_status: string;
        marketplace_fees: number;
        refund_amount: number;
      }
    >();

    const scrapedOrderIds = Array.from(
      new Set(
        rawSales
          .map((r) => String(r.externalOrderId || "").trim())
          .filter(Boolean)
      )
    );

    if (scrapedOrderIds.length > 0) {
      for (let i = 0; i < scrapedOrderIds.length; i += 200) {
        const chunk = scrapedOrderIds.slice(i, i + 200);
        const { data, error } = await supabase
          .from("sales_orders")
          .select(
            "id, item_id, external_order_id, fulfillment_status, marketplace_fees, refund_amount, inventory_items(sku)"
          )
          .eq("marketplace", marketplace)
          .in("external_order_id", chunk);
        if (error) throw error;
        for (const row of data ?? []) {
          if (row.external_order_id) {
            const invRaw = row.inventory_items as
              | { sku?: string }
              | Array<{ sku?: string }>
              | null;
            const invObj = Array.isArray(invRaw) ? invRaw[0] : invRaw;
            const itemSku = String(invObj?.sku || "");
            const isOrphan = /^(?:DP|PM|MC|ET|FB)-SOLD-/i.test(itemSku);
            existingSales.set(row.external_order_id, {
              id: row.id,
              item_id: row.item_id,
              item_sku: itemSku,
              isOrphan,
              fulfillment_status: row.fulfillment_status,
              marketplace_fees: Number(row.marketplace_fees ?? 0),
              refund_amount: Number(row.refund_amount ?? 0),
            });
          }
        }
      }
    }

    const initialCandidateNewSales = rawSales.filter((raw) => {
      const extOrderId = String(raw.externalOrderId || "").trim();
      const title = String(raw.title || "").trim();
      return Boolean(extOrderId && title && !existingSales.has(extOrderId));
    });

    const hasHealableOrphanSales = rawSales.some((raw) => {
      const extOrderId = String(raw.externalOrderId || "").trim();
      const ex = existingSales.get(extOrderId);
      if (!ex?.isOrphan) return false;
      const isGeneric = /^\d+\s+items?\s+sold\s+to\b|^sold\s+to\s+@/i.test(
        String(raw.title || "").trim()
      );
      return Boolean(raw.sku || raw.externalListingId || !isGeneric);
    });

    // 2. Load existing inventory_items & marketplace_listings ONLY when new sales (or healable orphan sales) need matching
    //    (Never pull image_urls across the whole warehouse on idle background sale-watch scans!)
    const existingItems: Array<{
      id: string;
      sku: string;
      status: string;
      titleTokens: Set<string>;
    }> = [];
    const existingItemById = new Map<
      string,
      { id: string; sku: string; status: string; titleTokens: Set<string> }
    >();
    const skuSet = new Set<string>();
    const itemsWithImages = new Set<string>();
    const listingIdToItemIds = new Map<string, string[]>();
    const activeListingItemIds = new Set<string>();
    const activeChannelsByItem = new Map<string, Set<string>>();

    if (initialCandidateNewSales.length > 0 || hasHealableOrphanSales) {
      for (let from = 0; from < 10000; from += 1000) {
        const { data, error } = await supabase
          .from("inventory_items")
          .select("id, sku, title, status")
          .range(from, from + 999);
        if (error) throw error;
        for (const row of data ?? []) {
          if (row.sku) skuSet.add(row.sku.trim().toLowerCase());
          const entry = {
            id: String(row.id),
            sku: String(row.sku || ""),
            status: String(row.status || "active"),
            titleTokens: tokenize(row.title || ""),
          };
          existingItems.push(entry);
          existingItemById.set(entry.id, entry);
        }
        if ((data ?? []).length < 1000) break;
      }

      for (let from = 0; from < 10000; from += 1000) {
        const { data, error } = await supabase
          .from("marketplace_listings")
          .select("item_id, marketplace, external_listing_id, status")
          .range(from, from + 999);
        if (error) throw error;
        for (const row of data ?? []) {
          const iid = row.item_id ? String(row.item_id) : "";
          const mkt = String(row.marketplace || "");
          const st = String(row.status || "");
          if (iid && (st === "active" || st === "draft")) {
            let set = activeChannelsByItem.get(iid);
            if (!set) {
              set = new Set<string>();
              activeChannelsByItem.set(iid, set);
            }
            if (mkt) set.add(mkt);
          }
          if (mkt === marketplace) {
            if (row.external_listing_id && iid) {
              const key = String(row.external_listing_id).trim();
              const arr = listingIdToItemIds.get(key) ?? [];
              if (!arr.includes(iid)) arr.push(iid);
              listingIdToItemIds.set(key, arr);
            }
            if (iid && (st === "active" || st === "draft")) {
              activeListingItemIds.add(iid);
            }
          }
        }
        if ((data ?? []).length < 1000) break;
      }
    }

    // Tie-breaker when duplicate inventory_items share the same listing ID or title:
    // prefer active inventory -> has active eBay listing -> most active cross-listings.
    const candidatePriority = (itemId: string): number => {
      const inv = existingItemById.get(itemId);
      const channels = activeChannelsByItem.get(itemId);
      const isActiveInv = inv?.status === "active" ? 1000 : 0;
      const hasEbay = channels?.has("ebay") ? 100 : 0;
      const channelCount = channels?.size ?? 0;
      return isActiveInv + hasEbay + channelCount;
    };

    const resolveBestListingItemId = (
      extId: string,
      requireActiveOnChannel = false
    ): string | null => {
      const ids = listingIdToItemIds.get(extId);
      if (!ids || ids.length === 0) return null;
      const filtered = requireActiveOnChannel
        ? ids.filter((id) => activeListingItemIds.has(id))
        : ids;
      if (filtered.length === 0) return null;
      return filtered.reduce((best, id) =>
        candidatePriority(id) > candidatePriority(best) ? id : best
      );
    };

    const pickBestTitleMatch = (
      tok: Set<string>,
      pool: typeof existingItems,
      minScore: number
    ): string | null => {
      let bestId: string | null = null;
      let bestScore = 0;
      let bestPrio = -1;
      for (const cand of pool) {
        const s = titleScore(tok, cand.titleTokens);
        if (s < minScore) continue;
        const prio = candidatePriority(cand.id);
        if (
          s > bestScore + 0.02 ||
          (Math.abs(s - bestScore) <= 0.02 && prio > bestPrio)
        ) {
          bestScore = s;
          bestId = cand.id;
          bestPrio = prio;
        }
      }
      return bestId;
    };

    const activeExistingItems = existingItems.filter((it) => activeListingItemIds.has(it.id));

    // Helper: does an undated verifiedSold shop-grid item match a CURRENTLY ACTIVE listing on this channel?
    const matchActiveListingForVerifiedSold = (raw: ScannedSaleInput): string | null => {
      const extId = raw.externalListingId?.trim() || "";
      if (extId) {
        const byExt = resolveBestListingItemId(extId, true);
        if (byExt) return byExt;
      }
      return pickBestTitleMatch(tokenize(raw.title || ""), activeExistingItems, 0.65);
    };

    // During background Sale Watch (`cascadeDelist: true`), ignore undated OR >14d-old historical
    // `verifiedSold` items that are NOT currently active in `marketplace_listings` so old sold
    // listings on Depop never trip the safety circuit breaker or create bogus orders!
    const fourteenDaysAgoFilterMs = Date.now() - 14 * 24 * 60 * 60 * 1000;
    const ignoredHistoricalOrderIds = new Set<string>();
    const candidateNewSales = initialCandidateNewSales.filter((raw) => {
      const parsedSoldMs = raw.soldAt ? Date.parse(String(raw.soldAt)) : NaN;
      const hasValidDate = !Number.isNaN(parsedSoldMs);
      const isOlderThan14d = hasValidDate && parsedSoldMs < fourteenDaysAgoFilterMs;
      if (body.cascadeDelist && raw.verifiedSold && (!hasValidDate || isOlderThan14d)) {
        const matchedActiveId = matchActiveListingForVerifiedSold(raw);
        if (!matchedActiveId) {
          ignoredHistoricalOrderIds.add(String(raw.externalOrderId || "").trim());
          return false;
        }
      }
      return true;
    });

    // SAFETY CIRCUIT BREAKER for background Sale Watch (`cascadeDelist: true`):
    // If a marketplace DOM scraper accidentally stays on an Active Listings page (e.g. Mercari /active)
    // instead of Sold Orders, it will send dozens of "new" items with missing soldAt dates.
    // Abort BEFORE inserting bogus sales_orders or triggering any cascade delists!
    if (body.cascadeDelist) {
      const suspiciousUndatedCount = candidateNewSales.filter(
        (raw) =>
          !raw.verifiedSold &&
          (!raw.soldAt || Number.isNaN(Date.parse(String(raw.soldAt))))
      ).length;
      if (
        candidateNewSales.length >= 6 ||
        (candidateNewSales.length >= 3 && suspiciousUndatedCount === candidateNewSales.length)
      ) {
        console.error(
          `[import-sales SAFETY BREAKER] Blocked suspicious background ${marketplace} batch: ${candidateNewSales.length} brand-new items (${suspiciousUndatedCount} unverified/undated). Zero sales imported, zero items delisted.`
        );
        return NextResponse.json({
          mode: "live",
          marketplace,
          importedCount: 0,
          updatedCount: 0,
          skippedCount: rawSales.length,
          delistedCount: 0,
          blockedByCircuitBreaker: true,
          totalReceived: rawSales.length,
          message: `Safety brake triggered: blocked ${candidateNewSales.length} unverified ${marketplace} items (${suspiciousUndatedCount} missing sale date) to prevent accidental mass delisting.`,
        });
      }
    }

    // Check image_urls ONLY for matched existing orders & matched listings (handful of rows)
    const imageCheckIds = Array.from(
      new Set<string>([
        ...[...existingSales.values()].map((s) => s.item_id).filter(Boolean),
        ...candidateNewSales
          .map((r) =>
            r.externalListingId
              ? resolveBestListingItemId(String(r.externalListingId).trim()) || ""
              : ""
          )
          .filter(Boolean),
      ])
    );
    for (let i = 0; i < imageCheckIds.length; i += 200) {
      const chunk = imageCheckIds.slice(i, i + 200);
      const { data, error } = await supabase
        .from("inventory_items")
        .select("id, image_urls")
        .in("id", chunk);
      if (error) throw error;
      for (const row of data ?? []) {
        if (Array.isArray(row.image_urls) && row.image_urls.length > 0) {
          itemsWithImages.add(row.id);
        }
      }
    }

    const prefix =
      marketplace === "poshmark"
        ? "PM"
        : marketplace === "mercari"
          ? "MC"
          : marketplace === "depop"
            ? "DP"
            : marketplace === "etsy"
              ? "ET"
              : "FB";

    const skuToItemId = new Map<string, string>();
    for (const cand of existingItems) {
      if (cand.sku) {
        skuToItemId.set(cand.sku.trim().toLowerCase(), cand.id);
      }
    }

    let importedCount = 0;
    let updatedCount = 0;
    let skippedCount = 0;

    const quantitiesByItem = new Map<
      string,
      Array<{ orderId: string; quantity: number }>
    >();
    const recordImportedQty = (
      invId: string | null | undefined,
      orderId: string,
      qtyRaw?: number | null
    ) => {
      if (!invId || !orderId) return;
      if (qtyRaw === undefined || qtyRaw === null) return;
      const n = Number(qtyRaw);
      if (!Number.isFinite(n) || n < 1) return;
      const cleanQty = Math.min(999, Math.max(1, Math.floor(n)));
      const list = quantitiesByItem.get(invId) ?? [];
      list.push({ orderId, quantity: cleanQty });
      quantitiesByItem.set(invId, list);
    };

    const newRows: Array<{
      item_id: string;
      marketplace: ImportableSalesMarketplace;
      external_order_id: string;
      gross_sale_price: number;
      marketplace_fees: number;
      shipping_cost: number;
      refund_amount: number;
      fulfillment_status: OrderFulfillmentStatus;
      shipped_at: string | null;
      restocked: boolean;
      sold_at: string;
    }> = [];

    for (const raw of rawSales) {
      const extOrderId = String(raw.externalOrderId || "").trim();
      const title = String(raw.title || "").trim();
      if (!extOrderId || !title) continue;
      if (ignoredHistoricalOrderIds.has(extOrderId)) {
        skippedCount += 1;
        continue;
      }

      const cleanImageUrl =
        typeof raw.imageUrl === "string" && /^https?:\/\//i.test(raw.imageUrl.trim())
          ? raw.imageUrl.trim()
          : null;

      const gross = roundCurrency(Math.max(0, Number(raw.grossSalePrice) || 0));
      const fees =
        raw.marketplaceFees !== undefined &&
        raw.marketplaceFees !== null &&
        Number.isFinite(Number(raw.marketplaceFees)) &&
        Number(raw.marketplaceFees) >= 0
          ? roundCurrency(Number(raw.marketplaceFees))
          : estimateMarketplaceFee(marketplace, gross);
      const shippingCost = roundCurrency(
        Math.max(0, Number(raw.shippingCost) || 0)
      );
      const status: OrderFulfillmentStatus =
        raw.fulfillmentStatus &&
        [
          "to_ship",
          "picked",
          "shipped",
          "returned",
          "partial_refund",
          "unpaid",
        ].includes(raw.fulfillmentStatus)
          ? raw.fulfillmentStatus
          : "shipped";
      const refundAmount =
        raw.refundAmount !== undefined &&
        raw.refundAmount !== null &&
        Number(raw.refundAmount) > 0
          ? roundCurrency(Number(raw.refundAmount))
          : status === "returned" || status === "unpaid"
            ? gross
            : 0;
      const soldAt = normalizeIsoDate(raw.soldAt);

      const lookupItemIdBySku = (rawSku?: string | null): string | null => {
        const s = String(rawSku || "").trim().toLowerCase();
        if (!s) return null;
        const direct = skuToItemId.get(s);
        if (direct) return direct;
        const dashed = s.replace(/\//g, "-");
        if (skuToItemId.has(dashed)) return skuToItemId.get(dashed)!;
        const slashed = s.replace(/(\b\d{1,2})-(\d{1,2})-(\d{2,4}\b)/g, "$1/$2/$3");
        if (skuToItemId.has(slashed)) return skuToItemId.get(slashed)!;
        return null;
      };

      const existing = existingSales.get(extOrderId);
      if (existing) {
        // Auto-heal orphan DP-SOLD-*/PM-SOLD-* sales when a fresh scrape recovers the real SKU, slug, or item title!
        let healedItemId: string | null = null;
        if (existing.isOrphan && existingItems.length > 0) {
          const candId =
            lookupItemIdBySku(raw.sku) ||
            (raw.externalListingId
              ? resolveBestListingItemId(raw.externalListingId.trim())
              : null) ||
            matchActiveListingForVerifiedSold(raw) ||
            pickBestTitleMatch(tokenize(title), existingItems, 0.72);
          const candObj = candId ? existingItemById.get(candId) : null;
          if (
            candId &&
            candId !== existing.item_id &&
            candObj &&
            !/^(?:DP|PM|MC|ET|FB)-SOLD-/i.test(candObj.sku)
          ) {
            const { error: relinkErr } = await supabase
              .from("sales_orders")
              .update({ item_id: candId })
              .eq("id", existing.id);
            if (!relinkErr) {
              const oldOrphanId = existing.item_id;
              existing.item_id = candId;
              existing.item_sku = candObj.sku;
              existing.isOrphan = false;
              healedItemId = candId;
              // Clean up the superseded orphan inventory_items row
              const { error: delOrphanErr } = await supabase
                .from("inventory_items")
                .delete()
                .eq("id", oldOrphanId);
              if (delOrphanErr) {
                await supabase
                  .from("inventory_items")
                  .update({ status: "archived", updated_at: new Date().toISOString() })
                  .eq("id", oldOrphanId);
              }
            }
          }
        }

        recordImportedQty(existing.item_id, extOrderId, raw.quantity);
        if (
          cleanImageUrl &&
          existing.item_id &&
          !itemsWithImages.has(existing.item_id)
        ) {
          const { error: picErr } = await supabase
            .from("inventory_items")
            .update({ image_urls: [cleanImageUrl] })
            .eq("id", existing.item_id);
          if (!picErr) itemsWithImages.add(existing.item_id);
        }

        // Never downgrade a shipped (or picked) order back to `to_ship` on subsequent marketplace scrapes!
        // (e.g. Mercari keeps shipped/in-transit/awaiting-rating orders under "In Progress" until rated,
        // and sellers may also manually mark an order Shipped in Command Center.)
        let resolvedStatus: OrderFulfillmentStatus = status;
        if (
          existing.fulfillment_status === "shipped" &&
          (status === "to_ship" || status === "picked")
        ) {
          resolvedStatus = "shipped";
        } else if (
          existing.fulfillment_status === "picked" &&
          status === "to_ship"
        ) {
          resolvedStatus = "picked";
        }

        const needsUpdate =
          existing.fulfillment_status !== resolvedStatus ||
          Math.abs(existing.marketplace_fees - fees) > 0.01 ||
          Math.abs(existing.refund_amount - refundAmount) > 0.01;
        if (needsUpdate) {
          const { error: updErr } = await supabase
            .from("sales_orders")
            .update({
              fulfillment_status: resolvedStatus,
              marketplace_fees: fees,
              refund_amount: refundAmount,
              ...(resolvedStatus === "shipped" &&
              existing.fulfillment_status !== "shipped"
                ? { shipped_at: soldAt }
                : {}),
            })
            .eq("id", existing.id);
          if (!updErr) updatedCount += 1;
        } else if (healedItemId) {
          updatedCount += 1;
        } else {
          skippedCount += 1;
        }
        continue;
      }

      // Resolve parent inventory_items ID (exact SKU -> external listing ID -> active channel title -> fuzzy title)
      let itemId: string | null =
        lookupItemIdBySku(raw.sku) ||
        (raw.externalListingId
          ? resolveBestListingItemId(raw.externalListingId.trim())
          : null) ||
        matchActiveListingForVerifiedSold(raw) ||
        null;

      if (!itemId) {
        itemId = pickBestTitleMatch(tokenize(title), existingItems, 0.72);
      }

      let resolvedItemSku = itemId ? existingItemById.get(itemId)?.sku || "" : "";

      if (!itemId) {
        const cleanId = extOrderId.replace(/[^a-zA-Z0-9_-]/g, "").slice(-16);
        let sku = `${prefix}-SOLD-${cleanId || Date.now().toString(36)}`;
        if (skuSet.has(sku.toLowerCase())) {
          sku = `${sku}-${Math.random().toString(36).slice(2, 6)}`;
        }
        const { data: created, error: createErr } = await supabase
          .from("inventory_items")
          .insert({
            sku,
            title: title.slice(0, 200),
            condition: "Used",
            cogs: 0,
            prep_cost: 0,
            target_price: Math.max(0.01, gross),
            floor_price: Math.max(0.01, gross),
            status: "sold",
            acquired_at: soldAt,
            ...(cleanImageUrl ? { image_urls: [cleanImageUrl] } : {}),
          })
          .select("id")
          .single();

        if (createErr || !created?.id) {
          console.warn(
            "[import-sales] Skipping sale due to inventory_items insert error:",
            extOrderId,
            createErr?.message
          );
          continue;
        }

        itemId = String(created.id);
        resolvedItemSku = sku;
        skuSet.add(sku.toLowerCase());
        if (cleanImageUrl) itemsWithImages.add(itemId);
        const createdEntry = {
          id: itemId,
          sku,
          status: "sold",
          titleTokens: tokenize(title),
        };
        existingItems.push(createdEntry);
        existingItemById.set(itemId, createdEntry);
        if (raw.externalListingId) {
          const extKey = raw.externalListingId.trim();
          const arr = listingIdToItemIds.get(extKey) ?? [];
          if (!arr.includes(itemId)) arr.push(itemId);
          listingIdToItemIds.set(extKey, arr);
        }
      } else if (cleanImageUrl && !itemsWithImages.has(itemId)) {
        const { data: imgCheck } = await supabase
          .from("inventory_items")
          .select("image_urls")
          .eq("id", itemId)
          .maybeSingle();
        if (Array.isArray(imgCheck?.image_urls) && imgCheck.image_urls.length > 0) {
          itemsWithImages.add(itemId);
        } else {
          const { error: picErr } = await supabase
            .from("inventory_items")
            .update({ image_urls: [cleanImageUrl] })
            .eq("id", itemId);
          if (!picErr) itemsWithImages.add(itemId);
        }
      }

      recordImportedQty(itemId, extOrderId, raw.quantity);

      existingSales.set(extOrderId, {
        id: "pending",
        item_id: itemId,
        item_sku: resolvedItemSku,
        isOrphan: /^(?:DP|PM|MC|ET|FB)-SOLD-/i.test(resolvedItemSku),
        fulfillment_status: status,
        marketplace_fees: fees,
        refund_amount: refundAmount,
      });

      newRows.push({
        item_id: itemId,
        marketplace,
        external_order_id: extOrderId,
        gross_sale_price: gross,
        marketplace_fees: fees,
        shipping_cost: shippingCost,
        refund_amount: refundAmount,
        fulfillment_status: status,
        shipped_at: status === "shipped" ? soldAt : null,
        restocked: false,
        sold_at: soldAt,
      });
    }

    for (let i = 0; i < newRows.length; i += 100) {
      const chunk = newRows.slice(i, i + 100);
      const { error: insErr } = await supabase.from("sales_orders").insert(chunk);
      if (insErr) {
        throw new Error(`Failed saving imported ${marketplace} sales: ${insErr.message}`);
      }
      importedCount += chunk.length;
    }

    if (quantitiesByItem.size > 0) {
      const qtyItemIds = [...quantitiesByItem.keys()];
      for (let i = 0; i < qtyItemIds.length; i += 100) {
        const chunkIds = qtyItemIds.slice(i, i + 100);
        const { data: invRows } = await supabase
          .from("inventory_items")
          .select("id, item_specifics")
          .in("id", chunkIds);

        const updates: Array<{ id: string; specs: Record<string, unknown> }> = [];
        for (const r of invRows ?? []) {
          const id = String(r.id);
          const entries = quantitiesByItem.get(id);
          if (!entries || entries.length === 0) continue;
          const prevSpecs =
            r.item_specifics && typeof r.item_specifics === "object"
              ? { ...(r.item_specifics as Record<string, unknown>) }
              : {};
          const prevQtys =
            prevSpecs.order_quantities &&
            typeof prevSpecs.order_quantities === "object"
              ? { ...(prevSpecs.order_quantities as Record<string, number>) }
              : {};
          const prevOverrides =
            prevSpecs.order_quantity_overrides &&
            typeof prevSpecs.order_quantity_overrides === "object"
              ? (prevSpecs.order_quantity_overrides as Record<string, boolean>)
              : {};

          let changed = false;
          for (const e of entries) {
            if (!prevOverrides[e.orderId] && prevQtys[e.orderId] !== e.quantity) {
              prevQtys[e.orderId] = e.quantity;
              changed = true;
            }
          }
          if (changed) {
            updates.push({
              id,
              specs: { ...prevSpecs, order_quantities: prevQtys },
            });
          }
        }
        for (let j = 0; j < updates.length; j += 10) {
          await Promise.all(
            updates.slice(j, j + 10).map((u) =>
              supabase
                .from("inventory_items")
                .update({ item_specifics: u.specs })
                .eq("id", u.id)
            )
          );
        }
      }
    }

    // Mark the selling channel's own marketplace_listings row as "sold" for all
    // paid/shipped orders so sold Poshmark/Mercari/FB listings never stay stuck as Active
    const paidSoldItemIds = [
      ...new Set(
        [...existingSales.values()]
          .filter(
            (s) =>
              s.item_id &&
              s.fulfillment_status !== "unpaid" &&
              s.fulfillment_status !== "returned"
          )
          .map((s) => s.item_id)
      ),
    ];
    if (paidSoldItemIds.length > 0) {
      const nowIso = new Date().toISOString();
      const multiQtyChannelSkipIds = new Set<string>();
      if (marketplace === "depop") {
        for (let i = 0; i < paidSoldItemIds.length; i += 100) {
          const { data: qRows } = await supabase
            .from("inventory_items")
            .select("id, item_specifics")
            .in("id", paidSoldItemIds.slice(i, i + 100));
          for (const r of qRows ?? []) {
            const sp =
              r.item_specifics && typeof r.item_specifics === "object"
                ? (r.item_specifics as Record<string, unknown>)
                : {};
            const q = Number(sp.quantity_available);
            if (Number.isFinite(q) && q > 1) {
              multiQtyChannelSkipIds.add(String(r.id));
            }
          }
        }
      }
      const markChannelSoldIds = paidSoldItemIds.filter(
        (id) => !multiQtyChannelSkipIds.has(id)
      );
      for (let i = 0; i < markChannelSoldIds.length; i += 100) {
        const chunk = markChannelSoldIds.slice(i, i + 100);
        await supabase
          .from("marketplace_listings")
          .update({ status: "sold", last_synced_at: nowIso })
          .eq("marketplace", marketplace)
          .in("item_id", chunk)
          .in("status", ["active", "draft"]);
      }

      // Also mark parent inventory_items as sold if no other active listing remains
      // (covers both newly imported sales AND previously imported sales whose item stayed Active)
      const otherActiveIds = new Set<string>();
      for (let i = 0; i < paidSoldItemIds.length; i += 100) {
        const { data: stillActive } = await supabase
          .from("marketplace_listings")
          .select("item_id")
          .in("item_id", paidSoldItemIds.slice(i, i + 100))
          .neq("marketplace", marketplace)
          .eq("status", "active");
        for (const row of stillActive ?? []) {
          if (row.item_id) otherActiveIds.add(String(row.item_id));
        }
      }
      const candidateMarkSoldIds = paidSoldItemIds.filter((id) => !otherActiveIds.has(id));
      const multiQtySkipIds = new Set<string>();
      for (let i = 0; i < candidateMarkSoldIds.length; i += 100) {
        const { data: qtyCheckRows } = await supabase
          .from("inventory_items")
          .select("id, item_specifics")
          .in("id", candidateMarkSoldIds.slice(i, i + 100));
        for (const r of qtyCheckRows ?? []) {
          const specs =
            r.item_specifics && typeof r.item_specifics === "object"
              ? (r.item_specifics as Record<string, unknown>)
              : {};
          const q = Number(specs.quantity_available);
          if (Number.isFinite(q) && q > 1) {
            multiQtySkipIds.add(String(r.id));
          }
        }
      }
      const markSoldInvIds = candidateMarkSoldIds.filter((id) => !multiQtySkipIds.has(id));
      for (let i = 0; i < markSoldInvIds.length; i += 100) {
        await supabase
          .from("inventory_items")
          .update({ status: "sold", updated_at: nowIso })
          .in("id", markSoldInvIds.slice(i, i + 100))
          .eq("status", "active");
      }
    }

    // Anti-Double-Sell Cascade: trigger for brand-new paid sales from the past 7 days,
    // verified SOLD active-listing transitions, AND previously imported paid sales from the
    // past 14 days on this channel that STILL have active cross-listings elsewhere!
    let delistedCount = 0;
    if (body.cascadeDelist) {
      const nowMs = Date.now();
      const sevenDaysAgoMs = nowMs - 7 * 24 * 60 * 60 * 1000;
      const twelveHoursAgoIso = new Date(nowMs - 12 * 60 * 60 * 1000).toISOString();
      const itemById = new Map(existingItems.map((it) => [it.id, it]));
      const rawByOrder = new Map(
        rawSales.map((s) => [String(s.externalOrderId || "").trim(), s])
      );

      const cascadeQueue = new Map<
        string,
        { itemId: string; externalOrderId: string; sku?: string; title?: string }
      >();

      for (const row of newRows) {
        if (
          row.fulfillment_status === "unpaid" ||
          row.fulfillment_status === "returned"
        ) {
          continue;
        }
        const orig = rawByOrder.get(row.external_order_id);
        const verifiedActiveFlip = Boolean(
          orig?.verifiedSold && activeListingItemIds.has(row.item_id)
        );
        const soldMs = orig?.soldAt ? Date.parse(String(orig.soldAt)) : NaN;
        const verifiedRecentDate = !Number.isNaN(soldMs) && soldMs >= sevenDaysAgoMs;
        if (!verifiedActiveFlip && !verifiedRecentDate) continue;
        const inv = itemById.get(row.item_id);
        cascadeQueue.set(row.item_id, {
          itemId: row.item_id,
          externalOrderId: row.external_order_id,
          sku: inv?.sku,
          title: orig?.title,
        });
      }

      // Sweep ONLY very recent previously imported paid sales on this marketplace (past 12 hours)
      // so transient failures retry automatically, while older (>12h) historical mismatches are
      // surfaced safely in Delist Quality Control for human review instead of silently auto-delisting.
      const { data: recentPaidChannelOrders } = await supabase
        .from("sales_orders")
        .select("item_id, external_order_id, inventory_items(sku, title)")
        .eq("marketplace", marketplace)
        .gte("sold_at", twelveHoursAgoIso)
        .not("fulfillment_status", "in", "(unpaid,returned)")
        .limit(50);

      const sweepCandidateIds = Array.from(
        new Set(
          (recentPaidChannelOrders ?? [])
            .map((r) => String(r.item_id || ""))
            .filter((id) => id && !cascadeQueue.has(id))
        )
      );

      if (sweepCandidateIds.length > 0) {
        const { data: otherActiveRows } = await supabase
          .from("marketplace_listings")
          .select("item_id, marketplace")
          .in("item_id", sweepCandidateIds)
          .neq("marketplace", marketplace)
          .eq("status", "active");

        const hasOtherActive = new Set(
          (otherActiveRows ?? []).map((r) => String(r.item_id || "")).filter(Boolean)
        );
        for (const r of recentPaidChannelOrders ?? []) {
          const iid = String(r.item_id || "");
          if (!iid || cascadeQueue.has(iid) || !hasOtherActive.has(iid)) continue;
          const invRaw = r.inventory_items as
            | { sku?: string; title?: string }
            | Array<{ sku?: string; title?: string }>
            | null;
          const inv = Array.isArray(invRaw) ? invRaw[0] : invRaw;
          cascadeQueue.set(iid, {
            itemId: iid,
            externalOrderId: String(r.external_order_id || `${prefix}-SWEEP-${iid.slice(0, 8)}`),
            sku: inv?.sku,
            title: inv?.title,
          });
        }
      }

      const verifiedCascadeItems = Array.from(cascadeQueue.values());
      if (verifiedCascadeItems.length <= 8) {
        for (const entry of verifiedCascadeItems) {
          const cascaded = await cascadeDelistOtherChannelsForSoldItem({
            itemId: entry.itemId,
            soldOnMarketplace: marketplace,
            externalOrderId: entry.externalOrderId,
            sku: entry.sku,
            title: entry.title,
          });
          delistedCount += cascaded.length;
        }
      } else {
        console.error(
          `[import-sales SAFETY BREAKER] Skipped cascadeDelist for ${verifiedCascadeItems.length} ${marketplace} items (>8 threshold).`
        );
      }
    }

    const label =
      marketplace === "poshmark"
        ? "Poshmark"
        : marketplace === "mercari"
          ? "Mercari"
          : marketplace === "depop"
            ? "Depop"
            : marketplace === "etsy"
              ? "Etsy"
              : "Facebook";

    return NextResponse.json({
      mode: "live",
      marketplace,
      importedCount,
      updatedCount,
      skippedCount,
      delistedCount,
      totalReceived: rawSales.length,
      message:
        importedCount > 0
          ? `Imported ${importedCount} ${label} sale${importedCount === 1 ? "" : "s"}${delistedCount > 0 ? ` & auto-delisted ${delistedCount} cross-listing${delistedCount === 1 ? "" : "s"}` : ""}${updatedCount > 0 ? ` (${updatedCount} updated)` : ""}!`
          : updatedCount > 0
            ? `Updated ${updatedCount} existing ${label} sale${updatedCount === 1 ? "" : "s"}.`
            : `All ${rawSales.length} ${label} sales are already up to date in your Sales Ledger.`,
    });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Marketplace sales import failed";
    console.error("[/api/extension/import-sales] Error:", error);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
