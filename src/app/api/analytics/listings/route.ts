import { NextResponse } from "next/server";
import { getEnvReadiness, getSupabaseServerClient } from "@/lib/supabase";
import type { ListingStatus, MarketplaceType } from "@/lib/types";

export const dynamic = "force-dynamic";

export interface ListingAnalyticsRecord {
  id: string;
  itemId: string;
  sku: string;
  title: string;
  marketplace: MarketplaceType;
  listedPrice: number;
  cogs: number;
  status: ListingStatus;
  listedAt: string;
  wasRelisted: boolean;
}

interface RawListingRow {
  id: string;
  item_id: string;
  marketplace: MarketplaceType;
  listed_price: number | string | null;
  status: ListingStatus;
  listed_at: string | null;
  last_refreshed_at: string | null;
  last_synced_at: string | null;
}

interface RawItemRow {
  id: string;
  sku: string | null;
  title: string | null;
  cogs: number | string | null;
  prep_cost: number | string | null;
  target_price: number | string | null;
  acquired_at: string | null;
  created_at: string | null;
}

/**
 * GET /api/analytics/listings
 * Returns lightweight historical listing rows across ALL marketplaces and ALL
 * non-draft statuses (active, sold, ended) so Listing Analytics accurately tracks
 * how many items were listed, for how much, and on which marketplaces by day,
 * week, month, or year — even after items sell.
 */
export async function GET() {
  const envReadiness = getEnvReadiness();
  const supabase = getSupabaseServerClient();

  if (!supabase || !envReadiness.isSupabaseReady) {
    return NextResponse.json({
      mode: "demo",
      records: [] as ListingAnalyticsRecord[],
    });
  }

  try {
    const allListings: RawListingRow[] = [];
    const pageSize = 1000;
    for (let from = 0; from < 15000; from += pageSize) {
      const { data, error } = await supabase
        .from("marketplace_listings")
        .select(
          "id, item_id, marketplace, listed_price, status, listed_at, last_refreshed_at, last_synced_at"
        )
        .in("status", ["active", "sold", "ended"])
        .order("listed_at", { ascending: false, nullsFirst: false })
        .order("id", { ascending: false })
        .range(from, from + pageSize - 1);

      if (error) throw error;
      const page = (data ?? []) as RawListingRow[];
      allListings.push(...page);
      if (page.length < pageSize) break;
    }

    const uniqueItemIds = Array.from(
      new Set(allListings.map((r) => r.item_id).filter(Boolean))
    );
    const itemMap = new Map<string, RawItemRow>();
    const chunkSize = 300;
    for (let i = 0; i < uniqueItemIds.length; i += chunkSize) {
      const chunk = uniqueItemIds.slice(i, i + chunkSize);
      const { data, error } = await supabase
        .from("inventory_items")
        .select(
          "id, sku, title, cogs, prep_cost, target_price, acquired_at, created_at"
        )
        .in("id", chunk);
      if (error) throw error;
      for (const it of (data ?? []) as RawItemRow[]) {
        itemMap.set(it.id, it);
      }
    }

    const records: ListingAnalyticsRecord[] = [];
    for (const row of allListings) {
      const item = itemMap.get(row.item_id);
      const listedAt =
        row.listed_at ||
        item?.acquired_at ||
        item?.created_at ||
        row.last_synced_at;
      if (!listedAt) continue;

      const parsedPrice = Number(row.listed_price);
      const fallbackPrice = Number(item?.target_price ?? 0);
      const listedPrice =
        Number.isFinite(parsedPrice) && parsedPrice > 0
          ? parsedPrice
          : Number.isFinite(fallbackPrice) && fallbackPrice > 0
            ? fallbackPrice
            : 0;

      const cogs =
        (Number(item?.cogs ?? 0) || 0) + (Number(item?.prep_cost ?? 0) || 0);

      records.push({
        id: row.id,
        itemId: row.item_id,
        sku: item?.sku || "—",
        title: item?.title || "Untitled Listing",
        marketplace: row.marketplace,
        listedPrice: Math.round(listedPrice * 100) / 100,
        cogs: Math.round(cogs * 100) / 100,
        status: row.status,
        listedAt,
        wasRelisted: Boolean(row.last_refreshed_at),
      });
    }

    return NextResponse.json({
      mode: "live",
      records,
    });
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Could not load listing analytics";
    console.error("[/api/analytics/listings] Error:", message);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
