import { connection, NextResponse } from "next/server";
import { cascadeDelistOtherChannelsForSoldItem } from "@/lib/auto-delist";
import { getSupabaseServerClient, isSupabaseConfigured } from "@/lib/supabase";
import type { MarketplaceType } from "@/lib/types";

export const maxDuration = 60;

export interface DelistQcViolation {
  salesOrderId: string;
  itemId: string;
  sku: string;
  title: string;
  soldOnMarketplace: MarketplaceType;
  externalOrderId: string;
  grossSalePrice: number;
  soldAt: string;
  stillActiveChannels: Array<{
    listingId: string;
    marketplace: MarketplaceType;
    externalListingId: string | null;
    externalUrl: string | null;
    listedPrice: number;
  }>;
  failedOrStuckJobs: Array<{
    jobId: string;
    marketplace: MarketplaceType;
    status: string;
    errorMessage: string | null;
  }>;
}

export interface DelistQcSummary {
  mode: "live" | "demo";
  checkedAt: string;
  windowDays: number;
  health: {
    totalDelistJobs14d: number;
    completedCount: number;
    needsConfirmCount: number;
    failedCount: number;
    pendingCount: number;
    successRatePct: number;
  };
  violations: DelistQcViolation[];
}

export async function GET() {
  await connection();
  try {
    const supabase = getSupabaseServerClient();
    if (!supabase || !isSupabaseConfigured()) {
      const empty: DelistQcSummary = {
        mode: "demo",
        checkedAt: new Date().toISOString(),
        windowDays: 30,
        health: {
          totalDelistJobs14d: 0,
          completedCount: 0,
          needsConfirmCount: 0,
          failedCount: 0,
          pendingCount: 0,
          successRatePct: 100,
        },
        violations: [],
      };
      return NextResponse.json(empty);
    }

    const nowMs = Date.now();
    const thirtyDaysAgoIso = new Date(
      nowMs - 30 * 24 * 60 * 60 * 1000
    ).toISOString();
    const fourteenDaysAgoIso = new Date(
      nowMs - 14 * 24 * 60 * 60 * 1000
    ).toISOString();

    const [{ data: recentOrders, error: ordErr }, { data: recentJobs, error: jobErr }] =
      await Promise.all([
        supabase
          .from("sales_orders")
          .select(
            "id, item_id, marketplace, external_order_id, gross_sale_price, sold_at, fulfillment_status, inventory_items(id, sku, title, status, item_specifics)"
          )
          .gte("sold_at", thirtyDaysAgoIso)
          .not("fulfillment_status", "in", "(unpaid,returned)")
          .order("sold_at", { ascending: false })
          .limit(300),
        supabase
          .from("channel_jobs")
          .select(
            "id, item_id, marketplace, status, error_message, created_at"
          )
          .eq("action", "delist")
          .gte("created_at", fourteenDaysAgoIso)
          .order("created_at", { ascending: false })
          .limit(400),
      ]);

    if (ordErr) throw ordErr;
    if (jobErr) throw jobErr;

    // 1. Compute 14-day Delist Health Score
    const allJobs = recentJobs ?? [];
    const completedCount = allJobs.filter((j) => j.status === "completed").length;
    const needsConfirmCount = allJobs.filter(
      (j) => j.status === "needs_user_confirm"
    ).length;
    const failedCount = allJobs.filter((j) => j.status === "failed").length;
    const pendingCount = allJobs.filter(
      (j) => j.status === "pending" || j.status === "processing"
    ).length;
    const resolvedTotal = completedCount + needsConfirmCount + failedCount;
    const successRatePct =
      resolvedTotal > 0 ? Math.round((completedCount / resolvedTotal) * 100) : 100;

    // 2. Find single-qty sold items (past 30d) that STILL have active cross-listings elsewhere
    const soldItemMeta = new Map<
      string,
      {
        salesOrderId: string;
        sku: string;
        title: string;
        soldOnMarketplace: MarketplaceType;
        externalOrderId: string;
        grossSalePrice: number;
        soldAt: string;
        invStatus: string;
      }
    >();

    for (const ord of recentOrders ?? []) {
      const iid = String(ord.item_id || "");
      if (!iid || soldItemMeta.has(iid)) continue;
      const invRaw = ord.inventory_items as
        | {
            id?: string;
            sku?: string;
            title?: string;
            status?: string;
            item_specifics?: Record<string, unknown> | null;
          }
        | Array<{
            id?: string;
            sku?: string;
            title?: string;
            status?: string;
            item_specifics?: Record<string, unknown> | null;
          }>
        | null;
      const inv = Array.isArray(invRaw) ? invRaw[0] : invRaw;
      if (!inv) continue;

      // Skip multi-quantity items that legitimately still have stock left
      const specs =
        inv.item_specifics && typeof inv.item_specifics === "object"
          ? inv.item_specifics
          : {};
      const qtyAvail = Number(specs.quantity_available);
      if (Number.isFinite(qtyAvail) && qtyAvail > 1) continue;

      soldItemMeta.set(iid, {
        salesOrderId: String(ord.id || ""),
        sku: String(inv.sku || ""),
        title: String(inv.title || ""),
        soldOnMarketplace: ord.marketplace as MarketplaceType,
        externalOrderId: String(ord.external_order_id || ""),
        grossSalePrice: Number(ord.gross_sale_price ?? 0),
        soldAt: String(ord.sold_at || ""),
        invStatus: String(inv.status || "active"),
      });
    }

    const soldIds = Array.from(soldItemMeta.keys());
    const activeByItem = new Map<
      string,
      DelistQcViolation["stillActiveChannels"]
    >();
    const stillInStockOnSellingChannel = new Set<string>();

    for (let i = 0; i < soldIds.length; i += 200) {
      const chunk = soldIds.slice(i, i + 200);
      const { data: activeRows, error: actErr } = await supabase
        .from("marketplace_listings")
        .select(
          "id, item_id, marketplace, external_listing_id, external_url, listed_price, status"
        )
        .in("item_id", chunk)
        .in("status", ["active", "draft"]);
      if (actErr) throw actErr;

      for (const row of activeRows ?? []) {
        const iid = String(row.item_id || "");
        const meta = soldItemMeta.get(iid);
        if (!meta) continue;
        // If the selling channel itself is STILL active (e.g. multi-qty item went 2 -> 1 on eBay),
        // stock remains — do NOT flag other channels as needing delist!
        if (row.marketplace === meta.soldOnMarketplace) {
          if (row.status === "active" && meta.invStatus === "active") {
            stillInStockOnSellingChannel.add(iid);
          }
          continue;
        }
        const arr = activeByItem.get(iid) ?? [];
        arr.push({
          listingId: String(row.id),
          marketplace: row.marketplace as MarketplaceType,
          externalListingId: row.external_listing_id
            ? String(row.external_listing_id)
            : null,
          externalUrl: row.external_url ? String(row.external_url) : null,
          listedPrice: Number(row.listed_price ?? 0),
        });
        activeByItem.set(iid, arr);
      }
    }

    for (const iid of stillInStockOnSellingChannel) {
      activeByItem.delete(iid);
    }

    const badJobsByItem = new Map<
      string,
      DelistQcViolation["failedOrStuckJobs"]
    >();
    const tenMinAgoMs = nowMs - 10 * 60 * 1000;
    for (const j of allJobs) {
      const iid = String(j.item_id || "");
      const isBad =
        j.status === "failed" ||
        j.status === "needs_user_confirm" ||
        ((j.status === "pending" || j.status === "processing") &&
          j.created_at &&
          Date.parse(String(j.created_at)) < tenMinAgoMs);
      if (!iid || !isBad) continue;
      const arr = badJobsByItem.get(iid) ?? [];
      arr.push({
        jobId: String(j.id),
        marketplace: j.marketplace as MarketplaceType,
        status: String(j.status),
        errorMessage: j.error_message ? String(j.error_message) : null,
      });
      badJobsByItem.set(iid, arr);
    }

    const violations: DelistQcViolation[] = [];
    for (const [itemId, activeChannels] of activeByItem.entries()) {
      const meta = soldItemMeta.get(itemId);
      if (!meta || activeChannels.length === 0) continue;
      violations.push({
        salesOrderId: meta.salesOrderId,
        itemId,
        sku: meta.sku,
        title: meta.title,
        soldOnMarketplace: meta.soldOnMarketplace,
        externalOrderId: meta.externalOrderId,
        grossSalePrice: meta.grossSalePrice,
        soldAt: meta.soldAt,
        stillActiveChannels: activeChannels,
        failedOrStuckJobs: badJobsByItem.get(itemId) ?? [],
      });
    }

    const payload: DelistQcSummary = {
      mode: "live",
      checkedAt: new Date().toISOString(),
      windowDays: 30,
      health: {
        totalDelistJobs14d: allJobs.length,
        completedCount,
        needsConfirmCount,
        failedCount,
        pendingCount,
        successRatePct,
      },
      violations,
    };
    return NextResponse.json(payload);
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Failed running Delist QC audit";
    console.error("[GET /api/inventory/delist-qc] Error:", error);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

interface FixDelistBody {
  itemId: string;
  soldOnMarketplace: MarketplaceType;
  externalOrderId?: string;
}

export async function POST(request: Request) {
  try {
    const body = (await request.json()) as {
      action?: "requeue" | "delete_false_sale" | "mark_already_delisted";
      salesOrderId?: string;
      items?: FixDelistBody[];
      itemId?: string;
      soldOnMarketplace?: MarketplaceType;
      externalOrderId?: string;
      listingIds?: string[];
      marketplaces?: MarketplaceType[];
    };
    const supabase = getSupabaseServerClient();
    if (!supabase || !isSupabaseConfigured()) {
      return NextResponse.json(
        { error: "Supabase is not configured in this environment." },
        { status: 400 }
      );
    }

    // Mark stale cross-listings as already ended when the item genuinely sold
    // and the user verified the listing is no longer live on the other channel(s).
    if (body.action === "mark_already_delisted") {
      const itemId = body.itemId?.trim();
      const listingIds = Array.isArray(body.listingIds)
        ? body.listingIds.map((id) => String(id).trim()).filter(Boolean)
        : [];
      const marketplaces = Array.isArray(body.marketplaces)
        ? body.marketplaces.filter(Boolean)
        : [];
      if (!itemId) {
        return NextResponse.json(
          { error: "itemId is required." },
          { status: 400 }
        );
      }

      const nowIso = new Date().toISOString();
      if (listingIds.length > 0) {
        const { error: updErr } = await supabase
          .from("marketplace_listings")
          .update({ status: "ended", last_synced_at: nowIso })
          .in("id", listingIds);
        if (updErr) throw updErr;
      } else if (body.soldOnMarketplace) {
        const { error: updErr } = await supabase
          .from("marketplace_listings")
          .update({ status: "ended", last_synced_at: nowIso })
          .eq("item_id", itemId)
          .neq("marketplace", body.soldOnMarketplace)
          .in("status", ["active", "draft"]);
        if (updErr) throw updErr;
      }

      let jobQuery = supabase
        .from("channel_jobs")
        .update({
          status: "completed",
          completed_at: nowIso,
          error_message: "Marked already gone via Delist QC",
        })
        .eq("item_id", itemId)
        .eq("action", "delist")
        .in("status", ["pending", "processing", "needs_user_confirm"]);
      if (marketplaces.length > 0) {
        jobQuery = jobQuery.in("marketplace", marketplaces);
      }
      await jobQuery;

      return NextResponse.json({
        ok: true,
        action: "mark_already_delisted",
        itemId,
        message: "Marked stale cross-listing(s) as Ended and kept the sale record.",
      });
    }

    // Remove a bogus historical sales_orders row (e.g. from the Dec 1 Mercari /active scrape)
    // and restore the item + selling channel back to active without touching any live listings!
    if (body.action === "delete_false_sale") {
      const salesOrderId = body.salesOrderId?.trim();
      const itemId = body.itemId?.trim();
      if (!salesOrderId) {
        return NextResponse.json(
          { error: "salesOrderId is required." },
          { status: 400 }
        );
      }

      const { error: delErr } = await supabase
        .from("sales_orders")
        .delete()
        .eq("id", salesOrderId);
      if (delErr) throw delErr;

      if (itemId) {
        const nowIso = new Date().toISOString();
        await supabase
          .from("inventory_items")
          .update({ status: "active", updated_at: nowIso })
          .eq("id", itemId);
        if (body.soldOnMarketplace) {
          await supabase
            .from("marketplace_listings")
            .update({ status: "active", last_synced_at: nowIso })
            .eq("item_id", itemId)
            .eq("marketplace", body.soldOnMarketplace)
            .eq("status", "sold");
        }
      }

      return NextResponse.json({
        ok: true,
        action: "delete_false_sale",
        salesOrderId,
        message: "Removed false sale record and restored item to Active.",
      });
    }

    const targets: FixDelistBody[] = Array.isArray(body.items)
      ? body.items.slice(0, 20)
      : body.itemId && body.soldOnMarketplace
        ? [
            {
              itemId: body.itemId,
              soldOnMarketplace: body.soldOnMarketplace,
              externalOrderId: body.externalOrderId,
            },
          ]
        : [];

    if (targets.length === 0) {
      return NextResponse.json(
        { error: "No items provided to delist." },
        { status: 400 }
      );
    }

    let endedCount = 0;
    let queuedCount = 0;
    let failedCount = 0;

    for (const t of targets) {
      // Clear failed / needs_user_confirm delist jobs so fresh retries can run
      await supabase
        .from("channel_jobs")
        .update({
          status: "failed",
          error_message: "Superseded by Delist QC re-queue",
        })
        .eq("item_id", t.itemId)
        .eq("action", "delist")
        .in("status", ["needs_user_confirm"]);

      const results = await cascadeDelistOtherChannelsForSoldItem({
        itemId: t.itemId,
        soldOnMarketplace: t.soldOnMarketplace,
        externalOrderId:
          t.externalOrderId || `QC-REQUEUE-${Date.now().toString(36)}`,
      });
      endedCount += results.filter((r) => r.status === "delisted").length;
      queuedCount += results.filter(
        (r) => r.status === "queued_extension"
      ).length;
      failedCount += results.filter((r) => r.status === "failed").length;
    }

    return NextResponse.json({
      ok: true,
      endedCount,
      queuedCount,
      failedCount,
      message: `Delist QC triggered: ended ${endedCount} API listing${endedCount === 1 ? "" : "s"} & queued ${queuedCount} extension delist${queuedCount === 1 ? "" : "s"}${failedCount > 0 ? ` (${failedCount} failed)` : ""}.`,
    });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Failed re-queueing delists";
    console.error("[POST /api/inventory/delist-qc] Error:", error);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
