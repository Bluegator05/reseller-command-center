import { NextResponse } from "next/server";
import { endAndSellSimilarEbayOffer, isEbayConfigured } from "@/lib/ebay";
import { getSupabaseServerClient, isSupabaseConfigured } from "@/lib/supabase";
import type { MarketplaceType } from "@/lib/types";

export const maxDuration = 60;

interface RestoreListingBody {
  itemId: string;
  marketplace: MarketplaceType;
  externalListingId?: string | null;
  soldOrderId?: string | null;
  reason?: string | null;
  removeFalseSale?: boolean;
}

function parseSoldMarketplaceFromReason(reason?: string | null): MarketplaceType | null {
  if (!reason) return null;
  const m = reason.toUpperCase().match(/SOLD_ON_(EBAY|POSHMARK|MERCARI|DEPOP|ETSY|FACEBOOK)/);
  if (!m) return null;
  return m[1].toLowerCase() as MarketplaceType;
}

/**
 * POST /api/ebay/restore
 * 1-Click Relist / Restore for accidentally ended listings (eBay API relist + optional
 * false-sale cleanup, or reactivating parent inventory so extension channels can re-queue).
 */
export async function POST(request: Request) {
  try {
    const body = (await request.json()) as RestoreListingBody;
    const itemId = String(body.itemId || "").trim();
    const marketplace = body.marketplace;
    if (!itemId || !marketplace) {
      return NextResponse.json(
        { error: "itemId and marketplace are required." },
        { status: 400 }
      );
    }

    const supabase = getSupabaseServerClient();
    if (!supabase || !isSupabaseConfigured()) {
      return NextResponse.json(
        { error: "Supabase is not configured in this environment." },
        { status: 400 }
      );
    }

    const nowIso = new Date().toISOString();
    const { data: itemRow, error: itemErr } = await supabase
      .from("inventory_items")
      .select("id, sku, title, target_price, image_urls, status")
      .eq("id", itemId)
      .maybeSingle();

    if (itemErr) throw itemErr;
    if (!itemRow) {
      return NextResponse.json(
        { error: "Inventory item not found." },
        { status: 404 }
      );
    }

    // 1. Optionally remove the false sale record that triggered the accidental delist
    let removedFalseSaleCount = 0;
    const shouldRemoveFalseSale = body.removeFalseSale !== false;
    if (shouldRemoveFalseSale) {
      const soldOrderId = String(body.soldOrderId || "").trim();
      const soldMkt = parseSoldMarketplaceFromReason(body.reason);

      if (soldOrderId) {
        const { data: deleted } = await supabase
          .from("sales_orders")
          .delete()
          .eq("item_id", itemId)
          .eq("external_order_id", soldOrderId)
          .select("id");
        removedFalseSaleCount += (deleted ?? []).length;
      }

      if (removedFalseSaleCount === 0 && soldMkt && soldMkt !== marketplace) {
        const thirtyDaysAgoIso = new Date(
          Date.now() - 30 * 24 * 60 * 60 * 1000
        ).toISOString();
        const { data: recentSales } = await supabase
          .from("sales_orders")
          .select("id")
          .eq("item_id", itemId)
          .eq("marketplace", soldMkt)
          .gte("sold_at", thirtyDaysAgoIso)
          .order("sold_at", { ascending: false })
          .limit(1);
        if (recentSales && recentSales.length > 0) {
          const { data: deleted } = await supabase
            .from("sales_orders")
            .delete()
            .eq("id", recentSales[0].id)
            .select("id");
          removedFalseSaleCount += (deleted ?? []).length;
        }
      }

      // Restore the selling channel listing row back to active if it was flipped to sold
      if (soldMkt) {
        await supabase
          .from("marketplace_listings")
          .update({ status: "active", last_synced_at: nowIso })
          .eq("item_id", itemId)
          .eq("marketplace", soldMkt)
          .eq("status", "sold");
      }
    }

    // Always restore parent inventory_items row to active
    await supabase
      .from("inventory_items")
      .update({ status: "active", updated_at: nowIso })
      .eq("id", itemId);

    // 2. If restoring an eBay listing, execute live RelistFixedPriceItem / Sell Similar via eBay API
    if (marketplace === "ebay") {
      if (!isEbayConfigured()) {
        return NextResponse.json(
          { error: "eBay API credentials are not configured." },
          { status: 400 }
        );
      }

      const { data: ebayListing } = await supabase
        .from("marketplace_listings")
        .select("id, external_listing_id, listed_price")
        .eq("item_id", itemId)
        .eq("marketplace", "ebay")
        .maybeSingle();

      const targetOfferOrItemId =
        String(body.externalListingId || "").trim() ||
        String(ebayListing?.external_listing_id || "").trim();

      if (!targetOfferOrItemId) {
        return NextResponse.json(
          {
            error:
              "No previous eBay Item ID found on this item to relist. Please relist from eBay Seller Hub or Listing Studio.",
          },
          { status: 400 }
        );
      }

      const fallbackImages = Array.isArray(itemRow.image_urls)
        ? (itemRow.image_urls as unknown[]).filter(
            (u): u is string => typeof u === "string" && /^https?:\/\//i.test(u)
          )
        : [];

      const relistRes = await endAndSellSimilarEbayOffer({
        offerId: targetOfferOrItemId,
        sku: String(itemRow.sku || "").trim() || undefined,
        fallbackExistingImageUrls: fallbackImages,
      });

      const listedPrice =
        Number(ebayListing?.listed_price || itemRow.target_price || 0) || 0;

      await supabase.from("marketplace_listings").upsert(
        {
          item_id: itemId,
          marketplace: "ebay",
          external_listing_id: relistRes.newListingId,
          external_url: relistRes.newExternalUrl,
          listed_price: listedPrice,
          shipping_price: 0,
          status: "active",
          listed_at: nowIso,
          last_synced_at: nowIso,
        },
        { onConflict: "item_id,marketplace" }
      );

      return NextResponse.json({
        ok: true,
        marketplace: "ebay",
        itemId,
        sku: itemRow.sku,
        newListingId: relistRes.newListingId,
        newExternalUrl: relistRes.newExternalUrl,
        removedFalseSaleCount,
        message: `Restored & relisted ${itemRow.sku} live on eBay (Item #${relistRes.newListingId})${removedFalseSaleCount > 0 ? " and removed the false sale record" : ""}!`,
      });
    }

    // 3. For extension channels (Poshmark, Mercari, Depop, Facebook), item is now active & ready to re-queue
    return NextResponse.json({
      ok: true,
      marketplace,
      itemId,
      sku: itemRow.sku,
      restoredToActive: true,
      removedFalseSaleCount,
      message: `Restored ${itemRow.sku} to Active${removedFalseSaleCount > 0 ? " & removed the false sale record" : ""} — ready to re-queue on ${marketplace}.`,
    });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Failed to restore and relist item";
    console.error("[POST /api/ebay/restore] Error:", error);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
