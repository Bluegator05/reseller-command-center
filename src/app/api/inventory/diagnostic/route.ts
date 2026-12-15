import { connection, NextResponse } from "next/server";
import { getSupabaseServerClient, isSupabaseConfigured } from "@/lib/supabase";

export const maxDuration = 30;

/**
 * GET /api/inventory/diagnostic?q=<sku_or_title_fragment>  OR  ?itemId=<uuid>
 * Returns a clean, secret-free diagnostic snapshot of an item's inventory status,
 * marketplace_listings, all-time sales_orders, and recent channel_jobs for rapid debugging.
 */
export async function GET(request: Request) {
  await connection();
  try {
    const { searchParams } = new URL(request.url);
    const itemId = searchParams.get("itemId")?.trim() || "";
    const q = searchParams.get("q")?.trim() || "";

    if (!itemId && q.length < 2) {
      return NextResponse.json(
        { error: "Provide ?itemId=<uuid> or ?q=<sku or title> (min 2 chars)." },
        { status: 400 }
      );
    }

    const supabase = getSupabaseServerClient();
    if (!supabase || !isSupabaseConfigured()) {
      return NextResponse.json(
        { error: "Supabase is not configured." },
        { status: 400 }
      );
    }

    let items: Array<{
      id: string;
      sku: string;
      title: string;
      status: string;
      bin_location: string | null;
      item_specifics: Record<string, unknown> | null;
      created_at: string;
      updated_at: string;
    }> = [];

    if (itemId) {
      const { data, error } = await supabase
        .from("inventory_items")
        .select("id, sku, title, status, bin_location, item_specifics, created_at, updated_at")
        .eq("id", itemId)
        .limit(5);
      if (error) throw error;
      items = (data ?? []) as typeof items;
    } else {
      const safeQ = q.replace(/[%_,()]/g, " ").trim();
      const { data, error } = await supabase
        .from("inventory_items")
        .select("id, sku, title, status, bin_location, item_specifics, created_at, updated_at")
        .or(`sku.ilike.%${safeQ}%,title.ilike.%${safeQ}%`)
        .order("updated_at", { ascending: false })
        .limit(5);
      if (error) throw error;
      items = (data ?? []) as typeof items;
    }

    if (items.length === 0) {
      return NextResponse.json({
        query: itemId || q,
        matchCount: 0,
        items: [],
      });
    }

    const ids = items.map((it) => it.id);
    const [listingsRes, salesRes, jobsRes] = await Promise.all([
      supabase
        .from("marketplace_listings")
        .select(
          "id, item_id, marketplace, status, external_listing_id, external_url, listed_price, listed_at, last_synced_at"
        )
        .in("item_id", ids)
        .order("last_synced_at", { ascending: false }),
      supabase
        .from("sales_orders")
        .select(
          "id, item_id, marketplace, external_order_id, gross_sale_price, fulfillment_status, sold_at, created_at"
        )
        .in("item_id", ids)
        .order("sold_at", { ascending: false }),
      supabase
        .from("channel_jobs")
        .select(
          "id, item_id, marketplace, action, execution_mode, status, attempts, error_message, payload, created_at, started_at, completed_at"
        )
        .in("item_id", ids)
        .order("created_at", { ascending: false })
        .limit(40),
    ]);

    if (listingsRes.error) throw listingsRes.error;
    if (salesRes.error) throw salesRes.error;
    if (jobsRes.error) throw jobsRes.error;

    const report = items.map((it) => {
      const sp =
        it.item_specifics && typeof it.item_specifics === "object"
          ? it.item_specifics
          : {};
      return {
        id: it.id,
        sku: it.sku,
        title: it.title,
        status: it.status,
        bin_location: it.bin_location,
        quantity_available: Number(sp.quantity_available) || 1,
        channel_only_ok: sp.channel_only_ok === true,
        created_at: it.created_at,
        updated_at: it.updated_at,
        marketplace_listings: (listingsRes.data ?? []).filter(
          (l) => l.item_id === it.id
        ),
        sales_orders: (salesRes.data ?? []).filter((s) => s.item_id === it.id),
        channel_jobs: (jobsRes.data ?? [])
          .filter((j) => j.item_id === it.id)
          .map((j) => {
            const p = (j.payload || {}) as Record<string, unknown>;
            return {
              id: j.id,
              marketplace: j.marketplace,
              action: j.action,
              execution_mode: j.execution_mode,
              status: j.status,
              attempts: j.attempts,
              reason: p.reason || p.operation || null,
              externalListingId: p.externalListingId || null,
              error_message: j.error_message,
              created_at: j.created_at,
              completed_at: j.completed_at,
            };
          }),
      };
    });

    return NextResponse.json({
      generatedAt: new Date().toISOString(),
      query: itemId || q,
      matchCount: report.length,
      items: report,
    });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Failed generating SKU diagnostic";
    console.error("[GET /api/inventory/diagnostic] Error:", error);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
