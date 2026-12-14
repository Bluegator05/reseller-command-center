import {
  getDemoStore,
  recordDemoJob,
  recordDemoSaleAndDelist,
} from "./demo-store";
import {
  isEbayConfigured,
  updateEbayListingQuantity,
  withdrawEbayOffer,
} from "./ebay";
import { deactivateEtsyListing, isEtsyConfigured } from "./etsy";
import { roundCurrency } from "./stale-engine";
import { getSupabaseServerClient, isSupabaseConfigured } from "./supabase";
import type {
  AutoDelistCascadeItem,
  AutoDelistCascadeResult,
  InventoryItem,
  MarketplaceListing,
  MarketplaceType,
  SalesOrderRecord,
} from "./types";

const DEFAULT_FEES: Record<MarketplaceType, number> = {
  ebay: 13.25,
  etsy: 9.5,
  poshmark: 20.0,
  mercari: 10.0,
  facebook: 5.0,
  depop: 3.3,
};

export interface ProcessSaleInput {
  itemId?: string;
  sku?: string;
  externalListingId?: string;
  marketplace: MarketplaceType;
  externalOrderId?: string | null;
  grossSalePrice?: number | null;
  shippingCost?: number;
  source: "webhook" | "inbound_email" | "manual";
}

/**
 * Atomic Anti-Double-Sell & Auto-Delist Cascade:
 * 1. Marks `inventory_items.status = 'sold'` and selling listing `'sold'`.
 * 2. Inserts a `sales_orders` ledger entry with calculated fees & net profit.
 * 3. Immediately delists all OTHER active API listings (eBay/Etsy) and queues
 *    urgent `action = 'delist'` extension jobs for Poshmark, Mercari, and FB Marketplace.
 */
export async function processSaleAndCascadeDelist(
  input: ProcessSaleInput
): Promise<AutoDelistCascadeResult> {
  const supabase = getSupabaseServerClient();
  const useLive = Boolean(supabase && isSupabaseConfigured());

  if (!useLive || !supabase) {
    return recordDemoSaleAndDelist(input);
  }

  // 1. Resolve master item
  let item: InventoryItem | null = null;
  if (input.itemId) {
    const { data } = await supabase
      .from("inventory_items")
      .select("*")
      .eq("id", input.itemId)
      .maybeSingle();
    item = (data as InventoryItem | null) ?? null;
  }
  if (!item && input.sku) {
    const { data } = await supabase
      .from("inventory_items")
      .select("*")
      .eq("sku", input.sku)
      .maybeSingle();
    item = (data as InventoryItem | null) ?? null;
  }
  if (!item && input.externalListingId) {
    const { data: lst } = await supabase
      .from("marketplace_listings")
      .select("item_id")
      .eq("external_listing_id", input.externalListingId)
      .maybeSingle();
    if (lst?.item_id) {
      const { data } = await supabase
        .from("inventory_items")
        .select("*")
        .eq("id", lst.item_id)
        .maybeSingle();
      item = (data as InventoryItem | null) ?? null;
    }
  }

  if (!item) {
    throw new Error(
      `Could not match sale to any inventory_items record (sku=${input.sku ?? "none"}, itemId=${input.itemId ?? "none"})`
    );
  }

  const nowIso = new Date().toISOString();
  const [{ data: listingsData }, { data: acctData }] = await Promise.all([
    supabase.from("marketplace_listings").select("*").eq("item_id", item.id),
    supabase
      .from("marketplace_accounts")
      .select("default_fee_pct")
      .eq("marketplace", input.marketplace)
      .maybeSingle(),
  ]);

  const itemListings = (listingsData ?? []) as MarketplaceListing[];
  const soldListing = itemListings.find(
    (l) => l.marketplace === input.marketplace
  );
  const grossPrice = roundCurrency(
    Number(
      input.grossSalePrice ??
        soldListing?.listed_price ??
        item.target_price
    )
  );
  const feePct = Number(
    acctData?.default_fee_pct ?? DEFAULT_FEES[input.marketplace]
  );
  const marketplaceFees = roundCurrency(grossPrice * (feePct / 100));
  const shippingCost = roundCurrency(Number(input.shippingCost ?? 0));

  // 2. Check multi-quantity stock: if remaining units > 0, decrement qty & keep active instead of delisting!
  const itemSpecs =
    item.item_specifics && typeof item.item_specifics === "object"
      ? { ...(item.item_specifics as Record<string, unknown>) }
      : {};
  const rawQtyAvail = Number(itemSpecs.quantity_available);
  const qtyAvail =
    Number.isFinite(rawQtyAvail) && rawQtyAvail > 1
      ? Math.floor(rawQtyAvail)
      : 1;
  const hasRemainingStock = qtyAvail > 1;
  const orderExtId =
    input.externalOrderId || `ORD-${Date.now().toString().slice(-6)}`;

  if (hasRemainingStock) {
    const prevDecremented = Array.isArray(itemSpecs.decremented_order_ids)
      ? itemSpecs.decremented_order_ids.map(String)
      : [];
    const alreadyDecremented = prevDecremented.includes(orderExtId);
    const nextQty = alreadyDecremented ? qtyAvail : Math.max(1, qtyAvail - 1);
    const nextSpecs: Record<string, unknown> = {
      ...itemSpecs,
      quantity_available: String(nextQty),
      decremented_order_ids: alreadyDecremented
        ? prevDecremented
        : [...prevDecremented.slice(-49), orderExtId],
    };
    await supabase
      .from("inventory_items")
      .update({
        status: "active",
        item_specifics: nextSpecs,
        updated_at: nowIso,
      })
      .eq("id", item.id);

    // Sync decremented quantity to eBay without ending the listing!
    if (!alreadyDecremented && input.marketplace !== "ebay" && isEbayConfigured()) {
      const ebayListing = itemListings.find(
        (l) =>
          l.marketplace === "ebay" &&
          l.external_listing_id &&
          (l.status === "active" || l.status === "draft")
      );
      if (ebayListing?.external_listing_id) {
        await updateEbayListingQuantity({
          listingId: ebayListing.external_listing_id,
          sku: item.sku,
          newQuantity: nextQty,
        }).catch((err) => {
          console.warn(
            `[auto-delist] Failed decrementing eBay qty for ${item.sku} to ${nextQty}:`,
            err
          );
        });
      }
    }
  } else {
    await supabase
      .from("inventory_items")
      .update({ status: "sold", updated_at: nowIso })
      .eq("id", item.id);
  }

  if (
    soldListing &&
    (!hasRemainingStock ||
      (input.marketplace !== "ebay" && input.marketplace !== "depop"))
  ) {
    await supabase
      .from("marketplace_listings")
      .update({ status: "sold", last_synced_at: nowIso })
      .eq("id", soldListing.id);
  }

  // 3. Record sales_orders ledger row
  const { data: orderRow, error: orderError } = await supabase
    .from("sales_orders")
    .insert({
      item_id: item.id,
      marketplace: input.marketplace,
      external_order_id: orderExtId,
      gross_sale_price: grossPrice,
      marketplace_fees: marketplaceFees,
      shipping_cost: shippingCost,
      sold_at: nowIso,
    })
    .select("*")
    .single();

  if (orderError || !orderRow) {
    throw orderError || new Error("Failed to insert sales_orders row");
  }

  // 4. Cascade delist across all OTHER active/draft listings (ONLY if out of stock!)
  const otherListings = hasRemainingStock
    ? []
    : itemListings.filter(
        (l) =>
          l.marketplace !== input.marketplace &&
          (l.status === "active" || l.status === "draft")
      );

  const cascadedDelists: AutoDelistCascadeItem[] = [];

  for (const other of otherListings) {
    const isApi = other.marketplace === "ebay" || other.marketplace === "etsy";
    const executionMode = isApi ? "api" : "extension";

    const { data: jobRow } = await supabase
      .from("channel_jobs")
      .insert({
        item_id: item.id,
        listing_id: other.id,
        marketplace: other.marketplace,
        action: "delist",
        execution_mode: executionMode,
        payload: {
          sku: item.sku,
          title: item.title,
          externalListingId: other.external_listing_id,
          externalUrl: other.external_url,
          reason: `SOLD_ON_${input.marketplace.toUpperCase()}`,
          soldOrderId: orderRow.external_order_id,
        },
        status: isApi ? "processing" : "pending",
        attempts: isApi ? 1 : 0,
        started_at: isApi ? nowIso : null,
      })
      .select("id")
      .single();

    const jobId = jobRow?.id ?? `delist-${other.marketplace}`;

    if (isApi) {
      try {
        if (
          other.marketplace === "ebay" &&
          other.external_listing_id &&
          isEbayConfigured()
        ) {
          await withdrawEbayOffer(other.external_listing_id);
        } else if (
          other.marketplace === "etsy" &&
          other.external_listing_id &&
          isEtsyConfigured()
        ) {
          await deactivateEtsyListing(other.external_listing_id);
        }

        await supabase
          .from("marketplace_listings")
          .update({ status: "ended", last_synced_at: nowIso })
          .eq("id", other.id);

        await supabase
          .from("channel_jobs")
          .update({
            status: "completed",
            completed_at: new Date().toISOString(),
          })
          .eq("id", jobId);

        cascadedDelists.push({
          marketplace: other.marketplace,
          executionMode: "api",
          status: "delisted",
          jobId,
          message: `Ended ${other.marketplace.toUpperCase()} listing #${other.external_listing_id} via API`,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : "API delist failed";
        await supabase
          .from("channel_jobs")
          .update({
            status: "failed",
            error_message: msg,
            completed_at: new Date().toISOString(),
          })
          .eq("id", jobId);

        cascadedDelists.push({
          marketplace: other.marketplace,
          executionMode: "api",
          status: "failed",
          jobId,
          message: msg,
        });
      }
    } else {
      cascadedDelists.push({
        marketplace: other.marketplace,
        executionMode: "extension",
        status: "queued_extension",
        jobId,
        message: `Queued urgent delist job for ${other.marketplace.toUpperCase()} Extension`,
      });
    }
  }

  const netProfit = roundCurrency(grossPrice - marketplaceFees - shippingCost);
  const cogs = Number(item.cogs);
  const order: SalesOrderRecord = {
    id: orderRow.id,
    item_id: item.id,
    sku: item.sku,
    title: item.title,
    marketplace: input.marketplace,
    external_order_id: orderRow.external_order_id,
    gross_sale_price: grossPrice,
    marketplace_fees: marketplaceFees,
    shipping_cost: shippingCost,
    cogs,
    net_profit: netProfit,
    true_net_after_cogs: roundCurrency(netProfit - cogs),
    sold_at: orderRow.sold_at,
    delisted_channels: cascadedDelists
      .filter((c) => c.status === "delisted")
      .map((c) => c.marketplace),
    pending_delist_channels: cascadedDelists
      .filter((c) => c.status !== "delisted")
      .map((c) => c.marketplace),
    source: input.source,
  };

  return {
    mode: "live",
    order,
    cascadedDelists,
    message:
      cascadedDelists.length > 0
        ? `Sold ${item.sku} on ${input.marketplace.toUpperCase()} ($${grossPrice.toFixed(2)}) — cascaded ${cascadedDelists.length} anti-double-sell delist${cascadedDelists.length === 1 ? "" : "s"}.`
        : `Sold ${item.sku} on ${input.marketplace.toUpperCase()} ($${grossPrice.toFixed(2)}) — no other active channels needed delisting.`,
  };
}

/**
 * Helper to fetch active inventory items for fuzzy order-email matching.
 */
export async function getActiveInventoryForMatching(): Promise<InventoryItem[]> {
  const supabase = getSupabaseServerClient();
  if (supabase && isSupabaseConfigured()) {
    const { data } = await supabase
      .from("inventory_items")
      .select("*")
      .eq("status", "active");
    if (data && data.length > 0) {
      return data as InventoryItem[];
    }
  }
  const store = getDemoStore();
  return store.items.filter((i) => i.status === "active");
}

export function getDemoJobRecorder() {
  return recordDemoJob;
}

function extractTrailingItemNumber(sku?: string | null): string | null {
  const m = String(sku || "").trim().match(/-\s*(\d{4,6})\s*$/);
  return m ? m[1] : null;
}

function normalizedTitleOverlap(a?: string | null, b?: string | null): number {
  const tok = (s?: string | null) =>
    new Set(
      String(s || "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, " ")
        .split(/\s+/)
        .filter((w) => w.length >= 2)
    );
  const ta = tok(a);
  const tb = tok(b);
  if (ta.size === 0 || tb.size === 0) return 0;
  let hit = 0;
  for (const w of ta) {
    if (tb.has(w)) hit += 1;
  }
  return (2 * hit) / (ta.size + tb.size);
}

/**
 * Safe cascade helper for live eBay / Poshmark / Mercari sale syncs.
 * Only called for BRAND-NEW recent paid sales (within last 7 days) so historical
 * sales imports can never accidentally end active listings.
 */
export async function cascadeDelistOtherChannelsForSoldItem(params: {
  itemId: string;
  soldOnMarketplace: MarketplaceType;
  externalOrderId: string;
  sku?: string;
  title?: string;
  soldQuantity?: number;
  _includeSiblings?: boolean;
}): Promise<AutoDelistCascadeItem[]> {
  const supabase = getSupabaseServerClient();
  if (!supabase || !isSupabaseConfigured()) return [];

  const nowIso = new Date().toISOString();
  const [{ data: listingsData }, { data: itemRow }] = await Promise.all([
    supabase
      .from("marketplace_listings")
      .select("*")
      .eq("item_id", params.itemId),
    supabase
      .from("inventory_items")
      .select("sku, title, item_specifics")
      .eq("id", params.itemId)
      .maybeSingle(),
  ]);

  const resolvedSku = params.sku || String(itemRow?.sku || "");
  const resolvedTitle = params.title || String(itemRow?.title || "");

  const itemListings = (listingsData ?? []) as MarketplaceListing[];

  // Multi-quantity protection: if this item has >1 units available in stock, NEVER delist
  // other channels when 1 unit sells — instead decrement quantity_available & sync eBay qty!
  const itemSpecs =
    itemRow?.item_specifics && typeof itemRow.item_specifics === "object"
      ? { ...(itemRow.item_specifics as Record<string, unknown>) }
      : {};
  const rawQtyAvail = Number(itemSpecs.quantity_available);
  const qtyAvail =
    Number.isFinite(rawQtyAvail) && rawQtyAvail > 1
      ? Math.floor(rawQtyAvail)
      : 1;
  const soldQty = Math.max(1, Math.floor(Number(params.soldQuantity ?? 1) || 1));

  // Mark selling channel's listing sold (only for single-unit channels when multi-qty, or always when out of stock)
  const soldListing = itemListings.find(
    (l) => l.marketplace === params.soldOnMarketplace
  );
  if (
    soldListing &&
    soldListing.status !== "sold" &&
    (qtyAvail <= soldQty ||
      (params.soldOnMarketplace !== "ebay" &&
        params.soldOnMarketplace !== "depop"))
  ) {
    await supabase
      .from("marketplace_listings")
      .update({ status: "sold", last_synced_at: nowIso })
      .eq("id", soldListing.id);
  }

  if (qtyAvail > soldQty) {
    const orderKey = String(params.externalOrderId || "").trim();
    const prevDecremented = Array.isArray(itemSpecs.decremented_order_ids)
      ? itemSpecs.decremented_order_ids.map(String)
      : [];
    const alreadyDecremented = Boolean(
      orderKey && prevDecremented.includes(orderKey)
    );
    const nextQty = alreadyDecremented
      ? qtyAvail
      : Math.max(1, qtyAvail - soldQty);

    if (!alreadyDecremented) {
      const nextSpecs: Record<string, unknown> = {
        ...itemSpecs,
        quantity_available: String(nextQty),
        ...(orderKey
          ? { decremented_order_ids: [...prevDecremented.slice(-49), orderKey] }
          : {}),
      };
      await supabase
        .from("inventory_items")
        .update({
          status: "active",
          item_specifics: nextSpecs,
          updated_at: nowIso,
        })
        .eq("id", params.itemId);

      // Decrement live eBay quantity by soldQty without ending the listing!
      if (params.soldOnMarketplace !== "ebay" && isEbayConfigured()) {
        const ebayListing = itemListings.find(
          (l) =>
            l.marketplace === "ebay" &&
            l.external_listing_id &&
            (l.status === "active" || l.status === "draft")
        );
        if (ebayListing?.external_listing_id) {
          await updateEbayListingQuantity({
            listingId: ebayListing.external_listing_id,
            sku: resolvedSku,
            newQuantity: nextQty,
          }).catch((err) => {
            console.warn(
              `[auto-delist] Failed decrementing eBay qty for multi-qty ${resolvedSku} to ${nextQty}:`,
              err
            );
          });
        }
      }
    }

    return [];
  }

  const otherListings = itemListings.filter(
    (l) =>
      l.marketplace !== params.soldOnMarketplace &&
      (l.status === "active" || l.status === "draft")
  );

  // Mark master inventory item sold
  await supabase
    .from("inventory_items")
    .update({ status: "sold", updated_at: nowIso })
    .eq("id", params.itemId);

  const results: AutoDelistCascadeItem[] = [];

  if (otherListings.length > 0) {
    // Only skip if a delist job is ALREADY pending or actively processing (<15 min old).
    // Never skip an active listing just because an older `completed` delist job exists
    // (e.g. from a previous relist or earlier cycle).
    const { data: existingDelists } = await supabase
      .from("channel_jobs")
      .select("listing_id, marketplace, status, started_at")
      .eq("item_id", params.itemId)
      .eq("action", "delist")
      .in("status", ["pending", "processing"]);

    const fifteenMinAgoMs = Date.now() - 15 * 60 * 1000;
    const activeQueuedListings = new Set<string>();
    const activeQueuedMarketplaces = new Set<string>();
    for (const j of existingDelists ?? []) {
      const isRecentProcessing =
        j.status === "processing" &&
        j.started_at &&
        Date.parse(String(j.started_at)) > fifteenMinAgoMs;
      if (j.status === "pending" || isRecentProcessing) {
        if (j.listing_id) activeQueuedListings.add(String(j.listing_id));
        if (j.marketplace) activeQueuedMarketplaces.add(String(j.marketplace));
      }
    }

    for (const other of otherListings) {
      if (
        activeQueuedListings.has(other.id) ||
        activeQueuedMarketplaces.has(other.marketplace)
      ) {
        continue;
      }

      const isApi = other.marketplace === "ebay" || other.marketplace === "etsy";
      const executionMode = isApi ? "api" : "extension";

      const { data: jobRow } = await supabase
        .from("channel_jobs")
        .insert({
          item_id: params.itemId,
          listing_id: other.id,
          marketplace: other.marketplace,
          action: "delist",
          execution_mode: executionMode,
          payload: {
            sku: resolvedSku,
            title: resolvedTitle,
            externalListingId: other.external_listing_id,
            externalUrl: other.external_url,
            reason: `SOLD_ON_${params.soldOnMarketplace.toUpperCase()}`,
            soldOrderId: params.externalOrderId,
          },
          status: isApi ? "processing" : "pending",
          attempts: isApi ? 1 : 0,
          started_at: isApi ? nowIso : null,
        })
        .select("id")
        .single();

      const jobId = jobRow?.id ?? `delist-${other.marketplace}`;

      if (isApi) {
        try {
          if (
            other.marketplace === "ebay" &&
            other.external_listing_id &&
            isEbayConfigured()
          ) {
            await withdrawEbayOffer(other.external_listing_id, resolvedSku);
          } else if (
            other.marketplace === "etsy" &&
            other.external_listing_id &&
            isEtsyConfigured()
          ) {
            await deactivateEtsyListing(other.external_listing_id);
          }

          await supabase
            .from("marketplace_listings")
            .update({ status: "ended", last_synced_at: nowIso })
            .eq("id", other.id);

          await supabase
            .from("channel_jobs")
            .update({
              status: "completed",
              completed_at: new Date().toISOString(),
            })
            .eq("id", jobId);

          results.push({
            marketplace: other.marketplace,
            executionMode: "api",
            status: "delisted",
            jobId,
            message: `Auto-ended ${other.marketplace.toUpperCase()} listing #${other.external_listing_id} via API`,
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : "API delist failed";
          await supabase
            .from("channel_jobs")
            .update({
              status: "failed",
              error_message: msg,
              completed_at: new Date().toISOString(),
            })
            .eq("id", jobId);

          results.push({
            marketplace: other.marketplace,
            executionMode: "api",
            status: "failed",
            jobId,
            message: msg,
          });
        }
      } else {
        results.push({
          marketplace: other.marketplace,
          executionMode: "extension",
          status: "queued_extension",
          jobId,
          message: `Queued urgent ${other.marketplace.toUpperCase()} auto-delist job`,
        });
      }
    }
  }

  // Duplicate-sibling safety net: if an earlier SKU rename or relist left a second active
  // `inventory_items` row for the SAME physical item (same selling external_listing_id OR
  // same trailing 4-6 digit SKU sequence number like `- 18167` + >=85% title match),
  // cascade delist its active cross-listings too so eBay/Mercari/Depop can never double-sell!
  if (params._includeSiblings !== false) {
    const siblingMap = new Map<string, { sku: string; title: string }>();

    const soldExtId = soldListing?.external_listing_id?.trim() || "";
    const isSyntheticExtId = /^(poshmark|mercari|facebook|depop)-(?:draft-)?\d{5,}$/i.test(
      soldExtId
    );
    if (soldExtId && !isSyntheticExtId) {
      const { data: sharedExtRows } = await supabase
        .from("marketplace_listings")
        .select("item_id, inventory_items(id, sku, title, status)")
        .eq("marketplace", params.soldOnMarketplace)
        .eq("external_listing_id", soldExtId)
        .neq("item_id", params.itemId);

      for (const row of sharedExtRows ?? []) {
        const invRaw = row.inventory_items as
          | { id?: string; sku?: string; title?: string; status?: string }
          | Array<{ id?: string; sku?: string; title?: string; status?: string }>
          | null;
        const inv = Array.isArray(invRaw) ? invRaw[0] : invRaw;
        if (inv?.id && inv.status === "active") {
          siblingMap.set(String(inv.id), {
            sku: String(inv.sku || ""),
            title: String(inv.title || ""),
          });
        }
      }
    }

    const trailingNum = extractTrailingItemNumber(resolvedSku);
    if (trailingNum && resolvedTitle.length >= 6) {
      const { data: sameSuffixRows } = await supabase
        .from("inventory_items")
        .select("id, sku, title, status")
        .eq("status", "active")
        .neq("id", params.itemId)
        .ilike("sku", `%${trailingNum}`)
        .limit(10);

      for (const row of sameSuffixRows ?? []) {
        const rowId = String(row.id || "");
        const rowSku = String(row.sku || "");
        const rowTitle = String(row.title || "");
        if (!rowId || siblingMap.has(rowId)) continue;
        if (extractTrailingItemNumber(rowSku) !== trailingNum) continue;
        if (normalizedTitleOverlap(resolvedTitle, rowTitle) >= 0.85) {
          siblingMap.set(rowId, { sku: rowSku, title: rowTitle });
        }
      }
    }

    for (const [siblingId, siblingMeta] of siblingMap.entries()) {
      const siblingResults = await cascadeDelistOtherChannelsForSoldItem({
        itemId: siblingId,
        soldOnMarketplace: params.soldOnMarketplace,
        externalOrderId: params.externalOrderId,
        sku: siblingMeta.sku,
        title: siblingMeta.title,
        _includeSiblings: false,
      });
      results.push(...siblingResults);
    }
  }

  return results;
}

