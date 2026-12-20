import { NextResponse } from "next/server";
import { simulateDemoEbaySync } from "@/lib/demo-store";
import {
  fetchActiveEbayOffersWithMeta,
  fetchActivePromotedRates,
  fetchEbayItemDetails,
  fetchEbayListingTrafficStats,
  isEbayConfigured,
  type NormalizedEbayOffer,
} from "@/lib/ebay";
import { roundCurrency } from "@/lib/stale-engine";
import { getSupabaseServerClient, isSupabaseConfigured } from "@/lib/supabase";
import type { EbaySyncResponse, MarketplaceType } from "@/lib/types";

export const maxDuration = 60;

function chunkArray<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

/**
 * Extracts a resolution-independent photo key so eBay's GalleryURL
 * (`.../images/g/ABC123/s-l140.jpg`) matches full-res PictureURL
 * (`.../images/g/ABC123/s-l1600.jpg`).
 */
function extractCanonicalPhotoKey(url: string | null | undefined): string {
  const raw = String(url || "").trim();
  if (!raw) return "";
  const ebayToken = raw.match(/\/images\/g\/([^/]+)\//i)?.[1];
  if (ebayToken) return `ebay:${ebayToken}`;
  return raw.split("?")[0].toLowerCase();
}

function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise<T>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve(fallback);
      }
    }, ms);
    promise
      .then((val) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(val);
        }
      })
      .catch(() => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(fallback);
        }
      });
  });
}

/**
 * POST /api/ebay/sync
 * Pulls ALL active eBay listings (up to 2,000 via paginated Trading API + Sell
 * Inventory API) into Supabase `inventory_items` and `marketplace_listings`
 * using batched inserts/upserts, AND reconciles any previously active eBay
 * listings that are no longer live on eBay (marking sold items `sold` and
 * delisted/expired items `ended` so they never stay stuck in Active Inventory).
 */
export async function POST() {
  const supabase = getSupabaseServerClient();
  const canRunLive = Boolean(
    supabase && isSupabaseConfigured() && isEbayConfigured()
  );

  if (!canRunLive) {
    const demoResult = simulateDemoEbaySync();
    const response: EbaySyncResponse = {
      mode: "demo",
      syncedCount: demoResult.syncedCount,
      createdCount: demoResult.createdCount,
      updatedCount: demoResult.updatedCount,
      syncedAt: demoResult.syncedAt,
      message:
        demoResult.createdCount > 0
          ? `Demo sync complete: imported ${demoResult.createdCount} new eBay SKU and refreshed ${demoResult.updatedCount} active listings.`
          : `Demo sync complete: refreshed ${demoResult.syncedCount} active eBay listings (connect Supabase + eBay keys in .env.local for live sync).`,
    };
    return NextResponse.json(response);
  }

  try {
    const [{ offers, tradingSucceeded }, promotedRates] = await Promise.all([
      fetchActiveEbayOffersWithMeta(2000),
      withTimeout(fetchActivePromotedRates(), 10_000, new Map<string, number>()),
    ]);
    const syncedAt = new Date().toISOString();

    // 1. Match existing inventory items by eBay external_listing_id FIRST (so SKU renames
    //    made in eBay Seller Hub update the existing row instead of creating duplicates!),
    //    then fall back to exact SKU or slash/dash-normalized SKU.
    type ExistingItemMeta = {
      id: string;
      sku: string;
      title: string;
      status: string;
      imageUrls: string[];
      itemSpecifics: Record<string, unknown>;
    };

    const normalizeSkuKey = (s: string) =>
      s.trim().replace(/\//g, "-").toLowerCase();

    const extIdToItemId = new Map<string, string>();
    const allExtIds = Array.from(
      new Set(
        offers
          .map((o) => o.externalListingId)
          .filter((id): id is string => Boolean(id && id.trim()))
      )
    );
    // Fetch real 30-day Views & Impressions from eBay Sell Analytics in parallel with DB lookups
    // Guarded with a 12s timeout so slow eBay Analytics API never triggers a 60s Vercel timeout!
    const trafficStatsPromise = withTimeout(
      fetchEbayListingTrafficStats(allExtIds, 30),
      12_000,
      { status: "error" as const, stats: new Map() }
    );
    for (const extChunk of chunkArray(allExtIds, 200)) {
      const { data: extRows, error: extErr } = await supabase!
        .from("marketplace_listings")
        .select("external_listing_id, item_id")
        .eq("marketplace", "ebay")
        .in("external_listing_id", extChunk);
      if (extErr) throw extErr;
      for (const row of extRows ?? []) {
        if (row.external_listing_id && row.item_id) {
          extIdToItemId.set(
            String(row.external_listing_id),
            String(row.item_id)
          );
        }
      }
    }

    const idToExisting = new Map<string, ExistingItemMeta>();
    const skuToExisting = new Map<string, ExistingItemMeta>();
    const normSkuToExisting = new Map<string, ExistingItemMeta>();

    const registerExisting = (row: {
      id: unknown;
      sku: unknown;
      title?: unknown;
      status?: unknown;
      image_urls?: unknown;
      item_specifics?: unknown;
    }) => {
      const id = String(row.id);
      const sku = String(row.sku || "");
      const title = String(row.title || "");
      const imgs = Array.isArray(row.image_urls)
        ? row.image_urls.filter((u): u is string => typeof u === "string" && u.trim().length > 0)
        : [];
      const meta: ExistingItemMeta = {
        id,
        sku,
        title,
        status: String(row.status || "active"),
        imageUrls: imgs,
        itemSpecifics:
          (row.item_specifics as Record<string, unknown> | null) ?? {},
      };
      idToExisting.set(id, meta);
      if (sku) {
        skuToExisting.set(sku, meta);
        normSkuToExisting.set(normalizeSkuKey(sku), meta);
      }
    };

    // Fetch existing inventory_items referenced by matched external_listing_ids
    const matchedIdsByExt = Array.from(new Set(extIdToItemId.values()));
    for (const idChunk of chunkArray(matchedIdsByExt, 200)) {
      const { data: existingRows, error: lookupError } = await supabase!
        .from("inventory_items")
        .select("id, sku, title, status, image_urls, item_specifics")
        .in("id", idChunk);
      if (lookupError) throw lookupError;
      for (const row of existingRows ?? []) {
        registerExisting(row);
      }
    }

    // Fetch existing inventory_items by SKU (including slash <-> dash date variants)
    const skuCandidates = Array.from(
      new Set(
        offers.flatMap((o) => {
          const s = o.sku;
          const dashed = s.replace(/\//g, "-");
          const slashed = s.replace(/(\b\d{1,2})-(\d{1,2})-(\d{2,4}\b)/g, "$1/$2/$3");
          return [s, dashed, slashed].filter(Boolean);
        })
      )
    );
    for (const skuChunk of chunkArray(skuCandidates, 200)) {
      const { data: existingRows, error: lookupError } = await supabase!
        .from("inventory_items")
        .select("id, sku, title, status, image_urls, item_specifics")
        .in("sku", skuChunk);
      if (lookupError) throw lookupError;
      for (const row of existingRows ?? []) {
        registerExisting(row);
      }
    }

    const offerToItemId = new Map<NormalizedEbayOffer, string>();
    const claimedItemIds = new Set<string>();
    const newOffers: NormalizedEbayOffer[] = [];
    const existingOffers: Array<{
      id: string;
      existingSku: string;
      existingTitle: string;
      existingStatus: string;
      existingImageUrls: string[];
      existingSpecs: Record<string, unknown>;
      offer: NormalizedEbayOffer;
    }> = [];

    for (const offer of offers) {
      const byExtId = offer.externalListingId
        ? extIdToItemId.get(offer.externalListingId)
        : undefined;
      const existing =
        (byExtId ? idToExisting.get(byExtId) : undefined) ??
        skuToExisting.get(offer.sku) ??
        normSkuToExisting.get(normalizeSkuKey(offer.sku));

      if (existing && !claimedItemIds.has(existing.id)) {
        claimedItemIds.add(existing.id);
        offerToItemId.set(offer, existing.id);
        existingOffers.push({
          id: existing.id,
          existingSku: existing.sku,
          existingTitle: existing.title,
          existingStatus: existing.status,
          existingImageUrls: existing.imageUrls,
          existingSpecs: existing.itemSpecifics,
          offer,
        });
      } else {
        newOffers.push(offer);
      }
    }

    // Detect duplicate hero photos shared across 2+ active listings (e.g. from Sell Similar or draft collision)
    const existingHeroFreq = new Map<string, number>();
    for (const entry of existingOffers) {
      const heroKey = extractCanonicalPhotoKey(entry.existingImageUrls[0]);
      if (heroKey) {
        existingHeroFreq.set(heroKey, (existingHeroFreq.get(heroKey) || 0) + 1);
      }
    }

    // 2. Batch-insert brand-new SKUs in chunks of 100 (deduplicating any duplicate SKUs from eBay)
    const usedNewSkus = new Set<string>(skuToExisting.keys());
    const newOfferInsertPairs: Array<{
      offer: NormalizedEbayOffer;
      insertSku: string;
    }> = [];
    for (const offer of newOffers) {
      let insertSku = offer.sku;
      if (usedNewSkus.has(insertSku)) {
        const suffix = (offer.externalListingId || Date.now().toString()).slice(-5);
        insertSku = `${offer.sku.slice(0, 42)}-${suffix}`;
      }
      usedNewSkus.add(insertSku);
      newOfferInsertPairs.push({ offer, insertSku });
    }

    for (const batch of chunkArray(newOfferInsertPairs, 100)) {
      const rows = batch.map(({ offer, insertSku }) => ({
        sku: insertSku,
        title: offer.title,
        description_html: offer.descriptionHtml || null,
        description_plain: offer.descriptionPlain || null,
        condition: offer.condition,
        brand: offer.brand,
        category_hint: offer.categoryHint,
        cogs: 0,
        target_price: offer.listedPrice,
        floor_price: roundCurrency(offer.listedPrice * 0.7),
        weight_oz: offer.weightOz,
        item_specifics: {
          ...offer.itemSpecifics,
          quantity_available: String(Math.max(1, offer.quantityAvailable || 1)),
          quantity_total: String(
            Math.max(1, offer.quantityTotal || offer.quantityAvailable || 1)
          ),
          quantity_sold: String(Math.max(0, offer.quantitySold || 0)),
        },
        image_urls: offer.imageUrls,
        status: "active",
        acquired_at: offer.listedAt,
        updated_at: syncedAt,
      }));

      const { data: inserted, error: insertErr } = await supabase!
        .from("inventory_items")
        .insert(rows)
        .select("id, sku");
      if (insertErr) throw insertErr;
      const insertedBySku = new Map<string, string>();
      for (const row of inserted ?? []) {
        insertedBySku.set(String(row.sku), String(row.id));
      }
      for (const { offer, insertSku } of batch) {
        const createdId = insertedBySku.get(insertSku);
        if (createdId) {
          offerToItemId.set(offer, createdId);
        }
      }
    }

    // 3. Update ONLY changed existing items in parallel chunks of 40 (skipping unchanged rows saves ~90% of DB writes & prevents 60s timeouts!)
    let photoDriftRefreshes = 0;
    const MAX_PHOTO_DRIFT_REFRESHES = 5;

    for (const batch of chunkArray(existingOffers, 40)) {
      await Promise.all(
        batch.map(async ({ id, existingSku, existingTitle, existingStatus, existingImageUrls, existingSpecs, offer }) => {
          const patch: Record<string, unknown> = {};
          let changed = false;

          if (existingTitle !== offer.title) {
            patch.title = offer.title;
            changed = true;
          }
          if (existingStatus !== "active") {
            patch.status = "active";
            changed = true;
          }

          // Sync Seller Hub SKU renames cleanly without crashing on unique constraint,
          // while preserving Command Center local SKU overrides (e.g. Shelf Bin tags on REST-locked eBay listings).
          const localSkuOverride =
            typeof existingSpecs.local_sku_override === "string"
              ? existingSpecs.local_sku_override.trim()
              : "";
          const lockedEbaySku =
            typeof existingSpecs.ebay_locked_sku === "string"
              ? existingSpecs.ebay_locked_sku.trim()
              : "";
          const preserveLocalSku =
            Boolean(localSkuOverride) &&
            localSkuOverride === existingSku &&
            (!lockedEbaySku || offer.sku === lockedEbaySku);

          if (offer.sku && offer.sku !== existingSku && !preserveLocalSku) {
            const occupant = skuToExisting.get(offer.sku);
            if (!occupant) {
              patch.sku = offer.sku;
              changed = true;
            } else if (occupant.id !== id && !claimedItemIds.has(occupant.id)) {
              // Move non-live ghost/archived occupant's SKU aside so the live listing claims the clean SKU
              const retiredSku = `${occupant.sku.slice(0, 38)}-OLD-${occupant.id.slice(0, 5)}`;
              const { error: retireErr } = await supabase!
                .from("inventory_items")
                .update({ sku: retiredSku, updated_at: syncedAt })
                .eq("id", occupant.id);
              if (!retireErr) {
                patch.sku = offer.sku;
                changed = true;
              }
            }
          }

          const existingImageCount = existingImageUrls.length;
          const existingHeroKey = extractCanonicalPhotoKey(existingImageUrls[0]);
          const liveHeroKey = extractCanonicalPhotoKey(offer.imageUrls[0]);
          const existingKeys = new Set(
            existingImageUrls.map((u) => extractCanonicalPhotoKey(u)).filter(Boolean)
          );
          const storedUsesEbayCdn = existingImageUrls.some((u) =>
            /ebayimg\.com\/images\/g\//i.test(u)
          );
          const hasDuplicateHeroAcrossItems = Boolean(
            existingHeroKey && (existingHeroFreq.get(existingHeroKey) || 0) > 1
          );
          const ebayHeroDrifted = Boolean(
            liveHeroKey &&
              storedUsesEbayCdn &&
              existingImageCount > 0 &&
              !existingKeys.has(liveHeroKey)
          );

          let clearPhotoRankOrder = false;

          if (hasDuplicateHeroAcrossItems || ebayHeroDrifted) {
            // Live eBay photo disagrees with stored photos (or another active item shares this exact hero photo)
            let freshImages = offer.imageUrls;
            if (
              offer.externalListingId &&
              photoDriftRefreshes < MAX_PHOTO_DRIFT_REFRESHES
            ) {
              photoDriftRefreshes += 1;
              const details = await withTimeout(
                fetchEbayItemDetails(offer.externalListingId),
                4_000,
                null
              );
              if (details && details.imageUrls.length > 0) {
                freshImages = details.imageUrls;
              }
            }
            if (freshImages.length > 0) {
              patch.image_urls = freshImages;
              clearPhotoRankOrder = true;
              changed = true;
            }
          } else if (
            offer.imageUrls.length > existingImageCount &&
            offer.imageUrls.length > 0
          ) {
            patch.image_urls = offer.imageUrls;
            changed = true;
          }

          const qtyStr = String(Math.max(1, offer.quantityAvailable || 1));
          const qtyTotalStr = String(
            Math.max(1, offer.quantityTotal || offer.quantityAvailable || 1)
          );
          const qtySoldStr = String(Math.max(0, offer.quantitySold || 0));
          const hasIncomingSpecs = Object.keys(offer.itemSpecifics).length > 0;
          if (
            hasIncomingSpecs ||
            clearPhotoRankOrder ||
            existingSpecs.quantity_available !== qtyStr ||
            existingSpecs.quantity_total !== qtyTotalStr ||
            existingSpecs.quantity_sold !== qtySoldStr
          ) {
            const nextSpecs: Record<string, unknown> = {
              ...existingSpecs,
              ...offer.itemSpecifics,
              quantity_available: qtyStr,
              quantity_total: qtyTotalStr,
              quantity_sold: qtySoldStr,
            };
            if (clearPhotoRankOrder) {
              delete nextSpecs.photo_rank_order;
            }
            patch.item_specifics = nextSpecs;
            changed = true;
          }

          if (!changed) return;

          patch.condition = offer.condition;
          patch.category_hint = offer.categoryHint;
          patch.updated_at = syncedAt;
          if (offer.descriptionHtml) patch.description_html = offer.descriptionHtml;
          if (offer.descriptionPlain) patch.description_plain = offer.descriptionPlain;
          if (offer.brand) patch.brand = offer.brand;
          if (offer.weightOz !== null) patch.weight_oz = offer.weightOz;

          const { error: updErr } = await supabase!
            .from("inventory_items")
            .update(patch)
            .eq("id", id);
          if (updErr) {
            // If a rare SKU race occurred, retry the metadata update without changing SKU
            if (patch.sku) {
              delete patch.sku;
              const { error: retryErr } = await supabase!
                .from("inventory_items")
                .update(patch)
                .eq("id", id);
              if (retryErr) throw retryErr;
            } else {
              throw updErr;
            }
          }
        })
      );
    }

    // 4. Batch-upsert marketplace_listings in chunks of 100
    //    Look up existing listed_at (and views/impressions fallback) first so offers lacking
    //    a real eBay StartTime never overwrite older listed_at, and transient Analytics API
    //    failures never clobber previously synced views/impressions back to 0.
    const existingListingMetaByItemId = new Map<
      string,
      { listedAt: string | null; viewsCount: number; impressionsCount: number }
    >();
    const allSyncedItemIds = Array.from(new Set(offerToItemId.values()));
    for (const idChunk of chunkArray(allSyncedItemIds, 200)) {
      const { data: existingListings } = await supabase!
        .from("marketplace_listings")
        .select("item_id, listed_at, views_count, impressions_count")
        .eq("marketplace", "ebay")
        .in("item_id", idChunk);
      for (const row of existingListings ?? []) {
        if (row.item_id) {
          existingListingMetaByItemId.set(row.item_id as string, {
            listedAt:
              typeof row.listed_at === "string" && row.listed_at
                ? row.listed_at
                : null,
            viewsCount: Number(row.views_count || 0) || 0,
            impressionsCount: Number(row.impressions_count || 0) || 0,
          });
        }
      }
    }

    const trafficResult = await trafficStatsPromise;
    let listingsWithViewsCount = 0;

    const listingRows = offers
      .map((offer) => {
        const itemId = offerToItemId.get(offer);
        if (!itemId) return null;
        const prevMeta = existingListingMetaByItemId.get(itemId);
        const resolvedListedAt =
          offer.hasRealListedAt !== false
            ? offer.listedAt
            : prevMeta?.listedAt || offer.listedAt;

        const traffic = offer.externalListingId
          ? trafficResult.stats.get(offer.externalListingId)
          : undefined;
        const resolvedViewsCount =
          trafficResult.status === "ok"
            ? Math.max(traffic?.views ?? 0, offer.viewsCount)
            : Math.max(offer.viewsCount, prevMeta?.viewsCount ?? 0);
        const resolvedImpressionsCount =
          trafficResult.status === "ok"
            ? Math.max(traffic?.impressions ?? 0, offer.impressionsCount)
            : Math.max(offer.impressionsCount, prevMeta?.impressionsCount ?? 0);
        if (resolvedViewsCount > 0) listingsWithViewsCount += 1;

        return {
          item_id: itemId,
          marketplace: "ebay",
          external_listing_id: offer.externalListingId,
          external_url: offer.externalUrl,
          listed_price: offer.listedPrice,
          shipping_price: offer.shippingPrice,
          status: "active",
          views_count: resolvedViewsCount,
          watchers_count: offer.watchersCount,
          impressions_count: resolvedImpressionsCount,
          promoted_ad_rate_pct:
            (offer.externalListingId
              ? promotedRates.get(offer.externalListingId)
              : 0) ?? 0,
          listed_at: resolvedListedAt,
          last_synced_at: syncedAt,
        };
      })
      .filter((r): r is NonNullable<typeof r> => r !== null);

    for (const batch of chunkArray(listingRows, 100)) {
      const { error: upsertErr } = await supabase!
        .from("marketplace_listings")
        .upsert(batch, { onConflict: "item_id,marketplace" });
      if (upsertErr) throw upsertErr;
    }

    // 5. Reconcile previously active eBay listings that are NO LONGER live on eBay
    //    (Safety guard: only run when Trading API succeeded cleanly and returned offers)
    let reconciledSoldCount = 0;
    let reconciledEndedCount = 0;
    const crossListedSoldWarnings: Array<{
      itemId: string;
      sku: string;
      title: string;
      marketplaces: MarketplaceType[];
    }> = [];

    if (tradingSucceeded && offers.length > 0) {
      const liveEbayItemIds = new Set(listingRows.map((r) => r.item_id));
      const dbActiveEbayListings: Array<{ id: string; item_id: string }> = [];

      for (let from = 0; from < 5000; from += 1000) {
        const { data: activeRows, error: activeErr } = await supabase!
          .from("marketplace_listings")
          .select("id, item_id")
          .eq("marketplace", "ebay")
          .eq("status", "active")
          .range(from, from + 999);
        if (activeErr) throw activeErr;
        for (const r of activeRows ?? []) {
          dbActiveEbayListings.push({
            id: String(r.id),
            item_id: String(r.item_id),
          });
        }
        if ((activeRows ?? []).length < 1000) break;
      }

      const staleListings = dbActiveEbayListings.filter(
        (l) => !liveEbayItemIds.has(l.item_id)
      );

      if (staleListings.length > 0) {
        const staleItemIds = [...new Set(staleListings.map((l) => l.item_id))];

        // Check which disappeared eBay listings have a paid/shipped sale in sales_orders
        const soldItemIds = new Set<string>();
        for (const chunk of chunkArray(staleItemIds, 200)) {
          const { data: saleRows } = await supabase!
            .from("sales_orders")
            .select("item_id, fulfillment_status, restocked")
            .in("item_id", chunk);
          for (const s of saleRows ?? []) {
            if (
              s.fulfillment_status !== "unpaid" &&
              s.fulfillment_status !== "returned" &&
              !s.restocked
            ) {
              soldItemIds.add(String(s.item_id));
            }
          }
        }

        // Check which disappeared eBay items STILL have active cross-listings on Poshmark/Mercari/Etsy/FB
        const otherActiveByItem = new Map<string, MarketplaceType[]>();
        for (const chunk of chunkArray(staleItemIds, 200)) {
          const { data: otherRows } = await supabase!
            .from("marketplace_listings")
            .select("item_id, marketplace")
            .in("item_id", chunk)
            .neq("marketplace", "ebay")
            .eq("status", "active");
          for (const o of otherRows ?? []) {
            const iid = String(o.item_id);
            const list = otherActiveByItem.get(iid) ?? [];
            const mp = o.marketplace as MarketplaceType;
            if (!list.includes(mp)) list.push(mp);
            otherActiveByItem.set(iid, list);
          }
        }

        const soldListingIds: string[] = [];
        const endedListingIds: string[] = [];
        const markInvSoldIds: string[] = [];
        const markInvArchivedIds: string[] = [];

        for (const st of staleListings) {
          if (soldItemIds.has(st.item_id)) {
            soldListingIds.push(st.id);
            markInvSoldIds.push(st.item_id);
          } else {
            endedListingIds.push(st.id);
            if (!otherActiveByItem.has(st.item_id)) {
              markInvArchivedIds.push(st.item_id);
            }
          }
        }

        for (const chunk of chunkArray(soldListingIds, 100)) {
          await supabase!
            .from("marketplace_listings")
            .update({ status: "sold", last_synced_at: syncedAt })
            .in("id", chunk);
        }
        for (const chunk of chunkArray([...new Set(markInvSoldIds)], 100)) {
          await supabase!
            .from("inventory_items")
            .update({ status: "sold", updated_at: syncedAt })
            .in("id", chunk);
        }
        for (const chunk of chunkArray(endedListingIds, 100)) {
          await supabase!
            .from("marketplace_listings")
            .update({ status: "ended", last_synced_at: syncedAt })
            .in("id", chunk);
        }
        for (const chunk of chunkArray([...new Set(markInvArchivedIds)], 100)) {
          await supabase!
            .from("inventory_items")
            .update({ status: "archived", updated_at: syncedAt })
            .in("id", chunk)
            .eq("status", "active");
        }

        reconciledSoldCount = new Set(markInvSoldIds).size;
        reconciledEndedCount = new Set(
          staleListings
            .filter((s) => !soldItemIds.has(s.item_id))
            .map((s) => s.item_id)
        ).size;

        // Collect warnings for sold eBay items that STILL have active cross-listings elsewhere
        const warnIds = [...soldItemIds].filter((id) =>
          otherActiveByItem.has(id)
        );
        if (warnIds.length > 0) {
          for (const chunk of chunkArray(warnIds, 100)) {
            const { data: warnItems } = await supabase!
              .from("inventory_items")
              .select("id, sku, title")
              .in("id", chunk);
            for (const w of warnItems ?? []) {
              const iid = String(w.id);
              const mps = otherActiveByItem.get(iid) ?? [];
              if (mps.length > 0) {
                crossListedSoldWarnings.push({
                  itemId: iid,
                  sku: String(w.sku || ""),
                  title: String(w.title || ""),
                  marketplaces: mps,
                });
              }
            }
          }
        }
      }
    }

    await supabase!.from("marketplace_accounts").upsert(
      {
        marketplace: "ebay",
        is_api_connected: true,
        default_fee_pct: 13.25,
        price_markup_pct: 0,
        updated_at: syncedAt,
      },
      { onConflict: "marketplace" }
    );

    const reconcileParts: string[] = [];
    if (trafficResult.status === "ok" && listingsWithViewsCount > 0) {
      reconcileParts.push(`synced 30d views (${listingsWithViewsCount} with views)`);
    } else if (trafficResult.status === "missing_scope") {
      reconcileParts.push("reconnect eBay once to grant Analytics scope for 30d Views");
    }
    if (reconciledSoldCount > 0) {
      reconcileParts.push(
        `marked ${reconciledSoldCount} already-sold item${reconciledSoldCount === 1 ? "" : "s"} as Sold`
      );
    }
    if (reconciledEndedCount > 0) {
      reconcileParts.push(
        `removed ${reconciledEndedCount} ended/delisted listing${reconciledEndedCount === 1 ? "" : "s"}`
      );
    }
    const reconcileSuffix =
      reconcileParts.length > 0 ? ` · ${reconcileParts.join(" · ")}` : "";

    const response: EbaySyncResponse = {
      mode: "live",
      syncedCount: offers.length,
      createdCount: newOffers.length,
      updatedCount: existingOffers.length,
      reconciledSoldCount,
      reconciledEndedCount,
      crossListedSoldWarnings,
      syncedAt,
      message: `Live eBay sync complete: ${offers.length} active listings (${newOffers.length} new, ${existingOffers.length} updated)${reconcileSuffix}.`,
    };

    return NextResponse.json(response);
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "eBay sync failed";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
