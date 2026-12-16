import { connection, NextResponse } from "next/server";
import { getSupabaseServerClient, isSupabaseConfigured } from "@/lib/supabase";
import type { MarketplaceType } from "@/lib/types";

export const maxDuration = 60;

export interface CrossChannelAuditRow {
  listingId: string;
  itemId: string;
  sku: string;
  title: string;
  itemStatus: string;
  marketplace: MarketplaceType;
  externalListingId: string | null;
  externalUrl: string | null;
  listedPrice: number;
  category: "confirmed_zombie" | "orphan_no_ebay";
  reason: string;
  lastSoldOn: MarketplaceType | null;
  lastSoldAt: string | null;
}

export interface CrossChannelAuditResponse {
  mode: "live" | "demo";
  checkedAt: string;
  totalActiveNonEbay: number;
  multiQtyProtectedCount: number;
  whitelistedCount: number;
  confirmedZombies: CrossChannelAuditRow[];
  orphansNoEbay: CrossChannelAuditRow[];
}

const AUDIT_CHANNELS: MarketplaceType[] = ["poshmark", "mercari", "depop"];

/**
 * GET /api/inventory/cross-channel-audit
 * All-time Master Truth Audit comparing 100% of active Poshmark/Mercari/Depop listings
 * against Active eBay inventory and All-Time Sold/Ended/Disposed records.
 * Strictly protects multi-quantity items (quantity_available > 1) and active eBay items.
 */
export async function GET() {
  await connection();
  try {
    const supabase = getSupabaseServerClient();
    if (!supabase || !isSupabaseConfigured()) {
      const empty: CrossChannelAuditResponse = {
        mode: "demo",
        checkedAt: new Date().toISOString(),
        totalActiveNonEbay: 0,
        multiQtyProtectedCount: 0,
        whitelistedCount: 0,
        confirmedZombies: [],
        orphansNoEbay: [],
      };
      return NextResponse.json(empty);
    }

    // 1. Fetch all active/draft non-eBay cross-listings (Poshmark, Mercari, Depop)
    const nonEbayRows: Array<{
      id: string;
      item_id: string;
      marketplace: MarketplaceType;
      external_listing_id: string | null;
      external_url: string | null;
      listed_price: number;
      status: string;
    }> = [];
    for (let from = 0; from < 4000; from += 500) {
      const { data, error } = await supabase
        .from("marketplace_listings")
        .select(
          "id, item_id, marketplace, external_listing_id, external_url, listed_price, status"
        )
        .in("marketplace", AUDIT_CHANNELS)
        .in("status", ["active", "draft"])
        .range(from, from + 499);
      if (error) throw error;
      if (!data || data.length === 0) break;
      nonEbayRows.push(
        ...(data as typeof nonEbayRows)
      );
      if (data.length < 500) break;
    }

    const uniqueItemIds = Array.from(
      new Set(nonEbayRows.map((r) => String(r.item_id || "")).filter(Boolean))
    );

    // 2. Fetch parent inventory_items, active eBay listings, and ALL-TIME paid sales_orders for those items
    const itemById = new Map<
      string,
      {
        id: string;
        sku: string;
        title: string;
        status: string;
        qtyAvail: number;
        channelOnlyOk: boolean;
      }
    >();
    const activeEbayItemIds = new Set<string>();
    const latestSaleByItem = new Map<
      string,
      { marketplace: MarketplaceType; soldAt: string; externalOrderId: string }
    >();

    for (let i = 0; i < uniqueItemIds.length; i += 200) {
      const chunk = uniqueItemIds.slice(i, i + 200);
      const [invRes, ebayRes, salesRes] = await Promise.all([
        supabase
          .from("inventory_items")
          .select("id, sku, title, status, item_specifics")
          .in("id", chunk),
        supabase
          .from("marketplace_listings")
          .select("item_id")
          .eq("marketplace", "ebay")
          .eq("status", "active")
          .in("item_id", chunk),
        supabase
          .from("sales_orders")
          .select("item_id, marketplace, external_order_id, sold_at, fulfillment_status")
          .in("item_id", chunk)
          .not("fulfillment_status", "in", "(unpaid,returned)")
          .order("sold_at", { ascending: false }),
      ]);

      if (invRes.error) throw invRes.error;
      if (ebayRes.error) throw ebayRes.error;
      if (salesRes.error) throw salesRes.error;

      for (const it of invRes.data ?? []) {
        const specs =
          it.item_specifics && typeof it.item_specifics === "object"
            ? (it.item_specifics as Record<string, unknown>)
            : {};
        const q = Number(specs.quantity_available);
        itemById.set(String(it.id), {
          id: String(it.id),
          sku: String(it.sku || ""),
          title: String(it.title || ""),
          status: String(it.status || "active"),
          qtyAvail: Number.isFinite(q) && q > 0 ? q : 1,
          channelOnlyOk: specs.channel_only_ok === true,
        });
      }

      for (const eb of ebayRes.data ?? []) {
        if (eb.item_id) activeEbayItemIds.add(String(eb.item_id));
      }

      for (const s of salesRes.data ?? []) {
        const iid = String(s.item_id || "");
        if (!iid || latestSaleByItem.has(iid)) continue;
        latestSaleByItem.set(iid, {
          marketplace: s.marketplace as MarketplaceType,
          soldAt: String(s.sold_at || ""),
          externalOrderId: String(s.external_order_id || ""),
        });
      }
    }

    const confirmedZombies: CrossChannelAuditRow[] = [];
    const orphansNoEbay: CrossChannelAuditRow[] = [];
    let multiQtyProtectedCount = 0;
    let whitelistedCount = 0;

    for (const row of nonEbayRows) {
      const iid = String(row.item_id || "");
      const inv = itemById.get(iid);
      if (!inv) continue;

      // Skip archived/superseded rows (e.g. old slash-SKU rows replaced by dash-SKU active rows)
      if (inv.status === "archived") {
        continue;
      }

      // STRICT MULTI-QUANTITY PROTECTION: never flag multi-qty items with stock left
      if (inv.qtyAvail > 1) {
        multiQtyProtectedCount += 1;
        continue;
      }

      // Skip items still legitimately active on eBay (unless parent item itself is marked sold/disposed)
      const isLiveOnEbay = activeEbayItemIds.has(iid);
      const sale = latestSaleByItem.get(iid) || null;
      const isClosedStatus =
        inv.status === "sold" ||
        inv.status === "ended" ||
        inv.status === "donated" ||
        inv.status === "discarded";

      if (isClosedStatus || (sale && !isLiveOnEbay && sale.marketplace !== row.marketplace)) {
        const reason = sale
          ? `Sold on ${sale.marketplace.toUpperCase()} (${sale.soldAt ? new Date(sale.soldAt).toLocaleDateString() : "all-time"}) — still active on ${row.marketplace.toUpperCase()}`
          : `Item status is "${inv.status.toUpperCase()}" — still active on ${row.marketplace.toUpperCase()}`;
        confirmedZombies.push({
          listingId: String(row.id),
          itemId: iid,
          sku: inv.sku,
          title: inv.title,
          itemStatus: inv.status,
          marketplace: row.marketplace,
          externalListingId: row.external_listing_id ? String(row.external_listing_id) : null,
          externalUrl: row.external_url ? String(row.external_url) : null,
          listedPrice: Number(row.listed_price ?? 0),
          category: "confirmed_zombie",
          reason,
          lastSoldOn: sale?.marketplace ?? null,
          lastSoldAt: sale?.soldAt ?? null,
        });
        continue;
      }

      if (isLiveOnEbay) continue;

      // Active non-eBay listing with NO active eBay listing and no recorded sale
      if (inv.channelOnlyOk) {
        whitelistedCount += 1;
        continue;
      }

      orphansNoEbay.push({
        listingId: String(row.id),
        itemId: iid,
        sku: inv.sku,
        title: inv.title,
        itemStatus: inv.status,
        marketplace: row.marketplace,
        externalListingId: row.external_listing_id ? String(row.external_listing_id) : null,
        externalUrl: row.external_url ? String(row.external_url) : null,
        listedPrice: Number(row.listed_price ?? 0),
        category: "orphan_no_ebay",
        reason: `No active eBay listing found — verify if sold/ended or whitelist as ${row.marketplace.toUpperCase()}-only`,
        lastSoldOn: null,
        lastSoldAt: null,
      });
    }

    const payload: CrossChannelAuditResponse = {
      mode: "live",
      checkedAt: new Date().toISOString(),
      totalActiveNonEbay: nonEbayRows.length,
      multiQtyProtectedCount,
      whitelistedCount,
      confirmedZombies,
      orphansNoEbay,
    };
    return NextResponse.json(payload);
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Failed running Cross-Channel Truth Audit";
    console.error("[GET /api/inventory/cross-channel-audit] Error:", error);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export async function POST(request: Request) {
  try {
    const body = (await request.json()) as {
      action: "delist" | "mark_already_gone" | "whitelist_channel_only";
      targets?: Array<{
        listingId: string;
        itemId: string;
        marketplace: MarketplaceType;
        sku?: string;
        title?: string;
        externalListingId?: string | null;
        externalUrl?: string | null;
        reason?: string;
      }>;
    };

    const targets = Array.isArray(body.targets) ? body.targets.slice(0, 50) : [];
    if (targets.length === 0) {
      return NextResponse.json({ error: "No targets provided." }, { status: 400 });
    }

    const supabase = getSupabaseServerClient();
    if (!supabase || !isSupabaseConfigured()) {
      return NextResponse.json(
        { error: "Supabase is not configured." },
        { status: 400 }
      );
    }

    const nowIso = new Date().toISOString();

    if (body.action === "mark_already_gone") {
      const listingIds = targets.map((t) => t.listingId).filter(Boolean);
      if (listingIds.length > 0) {
        const { error } = await supabase
          .from("marketplace_listings")
          .update({ status: "ended", last_synced_at: nowIso })
          .in("id", listingIds);
        if (error) throw error;
      }
      return NextResponse.json({
        ok: true,
        updatedCount: listingIds.length,
        message: `Marked ${listingIds.length} stale cross-listing${listingIds.length === 1 ? "" : "s"} as Ended.`,
      });
    }

    if (body.action === "whitelist_channel_only") {
      const itemIds = Array.from(new Set(targets.map((t) => t.itemId).filter(Boolean)));
      const { data: rows } = await supabase
        .from("inventory_items")
        .select("id, item_specifics")
        .in("id", itemIds);
      for (const r of rows ?? []) {
        const prev =
          r.item_specifics && typeof r.item_specifics === "object"
            ? (r.item_specifics as Record<string, unknown>)
            : {};
        await supabase
          .from("inventory_items")
          .update({
            item_specifics: { ...prev, channel_only_ok: true },
            updated_at: nowIso,
          })
          .eq("id", r.id);
      }
      return NextResponse.json({
        ok: true,
        whitelistedCount: itemIds.length,
        message: `Whitelisted ${itemIds.length} item${itemIds.length === 1 ? "" : "s"} as Channel-Only OK.`,
      });
    }

    if (body.action === "delist") {
      // Double-check multi-quantity guard before inserting any delist job!
      const itemIds = Array.from(new Set(targets.map((t) => t.itemId).filter(Boolean)));
      const { data: invRows } = await supabase
        .from("inventory_items")
        .select("id, sku, title, item_specifics")
        .in("id", itemIds);

      const multiQtyIds = new Set<string>();
      const invMap = new Map<string, { sku: string; title: string }>();
      for (const r of invRows ?? []) {
        const sp =
          r.item_specifics && typeof r.item_specifics === "object"
            ? (r.item_specifics as Record<string, unknown>)
            : {};
        const q = Number(sp.quantity_available);
        if (Number.isFinite(q) && q > 1) {
          multiQtyIds.add(String(r.id));
        }
        invMap.set(String(r.id), {
          sku: String(r.sku || ""),
          title: String(r.title || ""),
        });
      }

      let queuedCount = 0;
      let skippedMultiQty = 0;

      for (const t of targets) {
        if (multiQtyIds.has(t.itemId)) {
          skippedMultiQty += 1;
          continue;
        }
        const meta = invMap.get(t.itemId);
        await supabase.from("channel_jobs").insert({
          item_id: t.itemId,
          listing_id: t.listingId || null,
          marketplace: t.marketplace,
          action: "delist",
          execution_mode: t.marketplace === "etsy" ? "api" : "extension",
          payload: {
            sku: t.sku || meta?.sku || "",
            title: t.title || meta?.title || "",
            externalListingId: t.externalListingId || null,
            externalUrl: t.externalUrl || null,
            reason: "CROSS_CHANNEL_AUDIT_ZOMBIE",
          },
          status: "pending",
          attempts: 0,
        });
        queuedCount += 1;
      }

      return NextResponse.json({
        ok: true,
        queuedCount,
        skippedMultiQty,
        message: `Queued ${queuedCount} delist job${queuedCount === 1 ? "" : "s"}${skippedMultiQty > 0 ? ` (protected ${skippedMultiQty} multi-qty item${skippedMultiQty === 1 ? "" : "s"})` : ""}.`,
      });
    }

    return NextResponse.json({ error: "Unsupported action." }, { status: 400 });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Cross-Channel Audit action failed";
    console.error("[POST /api/inventory/cross-channel-audit] Error:", error);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
