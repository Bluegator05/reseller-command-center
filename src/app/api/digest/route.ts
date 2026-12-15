import { connection, NextResponse } from "next/server";
import { getSupabaseServerClient, isSupabaseConfigured } from "@/lib/supabase";
import type { MarketplaceType } from "@/lib/types";

export const maxDuration = 30;

export interface DailyDigestPayload {
  mode: "live" | "demo";
  checkedAt: string;
  sales24h: {
    count: number;
    grossRevenue: number;
    byChannel: Partial<Record<MarketplaceType, number>>;
  };
  delists24h: {
    completed: number;
    needsConfirm: number;
    failed: number;
    pending: number;
  };
  delistQc: {
    riskCount: number;
    healthRate14dPct: number;
    sampleRiskSkus: string[];
  };
}

/**
 * GET /api/digest
 * Lightweight Daily Command Digest & Scheduled Delist QC health summary.
 */
export async function GET() {
  await connection();
  try {
    const supabase = getSupabaseServerClient();
    if (!supabase || !isSupabaseConfigured()) {
      const empty: DailyDigestPayload = {
        mode: "demo",
        checkedAt: new Date().toISOString(),
        sales24h: { count: 0, grossRevenue: 0, byChannel: {} },
        delists24h: { completed: 0, needsConfirm: 0, failed: 0, pending: 0 },
        delistQc: { riskCount: 0, healthRate14dPct: 100, sampleRiskSkus: [] },
      };
      return NextResponse.json(empty);
    }

    const nowMs = Date.now();
    const twentyFourHoursAgoIso = new Date(
      nowMs - 24 * 60 * 60 * 1000
    ).toISOString();
    const fourteenDaysAgoIso = new Date(
      nowMs - 14 * 24 * 60 * 60 * 1000
    ).toISOString();
    const thirtyDaysAgoIso = new Date(
      nowMs - 30 * 24 * 60 * 60 * 1000
    ).toISOString();

    const [
      { data: recentOrders, error: ordErr },
      { data: recentDelistJobs, error: jobErr },
    ] = await Promise.all([
      supabase
        .from("sales_orders")
        .select(
          "id, item_id, marketplace, gross_sale_price, sold_at, fulfillment_status, inventory_items(id, sku, status, item_specifics)"
        )
        .gte("sold_at", thirtyDaysAgoIso)
        .not("fulfillment_status", "in", "(unpaid,returned)")
        .order("sold_at", { ascending: false })
        .limit(300),
      supabase
        .from("channel_jobs")
        .select("id, status, created_at")
        .eq("action", "delist")
        .gte("created_at", fourteenDaysAgoIso)
        .order("created_at", { ascending: false })
        .limit(400),
    ]);

    if (ordErr) throw ordErr;
    if (jobErr) throw jobErr;

    // 1. 24h Sales summary
    const byChannel: Partial<Record<MarketplaceType, number>> = {};
    let sales24hCount = 0;
    let sales24hGross = 0;
    const cutoff24hMs = Date.parse(twentyFourHoursAgoIso);

    const soldMeta = new Map<
      string,
      { sku: string; soldOn: MarketplaceType; invStatus: string }
    >();

    for (const ord of recentOrders ?? []) {
      const soldMs = Date.parse(String(ord.sold_at || ""));
      if (!Number.isNaN(soldMs) && soldMs >= cutoff24hMs) {
        sales24hCount += 1;
        sales24hGross += Number(ord.gross_sale_price ?? 0);
        const mkt = ord.marketplace as MarketplaceType;
        byChannel[mkt] = (byChannel[mkt] || 0) + 1;
      }

      const iid = String(ord.item_id || "");
      if (!iid || soldMeta.has(iid)) continue;
      const invRaw = ord.inventory_items as
        | { id?: string; sku?: string; status?: string; item_specifics?: Record<string, unknown> | null }
        | Array<{ id?: string; sku?: string; status?: string; item_specifics?: Record<string, unknown> | null }>
        | null;
      const inv = Array.isArray(invRaw) ? invRaw[0] : invRaw;
      if (!inv) continue;
      const specs =
        inv.item_specifics && typeof inv.item_specifics === "object"
          ? inv.item_specifics
          : {};
      const qtyAvail = Number(specs.quantity_available);
      if (Number.isFinite(qtyAvail) && qtyAvail > 1) continue;

      soldMeta.set(iid, {
        sku: String(inv.sku || ""),
        soldOn: ord.marketplace as MarketplaceType,
        invStatus: String(inv.status || "active"),
      });
    }

    // 2. Delist jobs (24h + 14d health)
    const jobs = recentDelistJobs ?? [];
    let delist24hCompleted = 0;
    let delist24hNeedsConfirm = 0;
    let delist24hFailed = 0;
    let delist24hPending = 0;

    let health14dOk = 0;
    let health14dResolved = 0;

    for (const j of jobs) {
      const st = String(j.status || "");
      if (st === "completed") {
        health14dOk += 1;
        health14dResolved += 1;
      } else if (st === "needs_user_confirm" || st === "failed") {
        health14dResolved += 1;
      }

      const createdMs = Date.parse(String(j.created_at || ""));
      if (!Number.isNaN(createdMs) && createdMs >= cutoff24hMs) {
        if (st === "completed") delist24hCompleted += 1;
        else if (st === "needs_user_confirm") delist24hNeedsConfirm += 1;
        else if (st === "failed") delist24hFailed += 1;
        else if (st === "pending" || st === "processing") delist24hPending += 1;
      }
    }

    const healthRate14dPct =
      health14dResolved > 0
        ? Math.round((health14dOk / health14dResolved) * 100)
        : 100;

    // 3. Delist QC risk count (30d single-qty sold items with active cross-listings)
    const soldIds = Array.from(soldMeta.keys());
    const riskItemIds = new Set<string>();
    const stillInStockOnSellingChannel = new Set<string>();
    for (let i = 0; i < soldIds.length; i += 200) {
      const { data: activeRows, error: actErr } = await supabase
        .from("marketplace_listings")
        .select("item_id, marketplace, status")
        .in("item_id", soldIds.slice(i, i + 200))
        .in("status", ["active", "draft"]);
      if (actErr) throw actErr;
      for (const r of activeRows ?? []) {
        const iid = String(r.item_id || "");
        const meta = soldMeta.get(iid);
        if (!meta) continue;
        if (r.marketplace === meta.soldOn) {
          if (r.status === "active" && meta.invStatus === "active") {
            stillInStockOnSellingChannel.add(iid);
          }
          continue;
        }
        riskItemIds.add(iid);
      }
    }
    for (const iid of stillInStockOnSellingChannel) {
      riskItemIds.delete(iid);
    }

    const sampleRiskSkus = Array.from(riskItemIds)
      .slice(0, 3)
      .map((id) => soldMeta.get(id)?.sku || id.slice(0, 8));

    const payload: DailyDigestPayload = {
      mode: "live",
      checkedAt: new Date().toISOString(),
      sales24h: {
        count: sales24hCount,
        grossRevenue: Math.round(sales24hGross * 100) / 100,
        byChannel,
      },
      delists24h: {
        completed: delist24hCompleted,
        needsConfirm: delist24hNeedsConfirm,
        failed: delist24hFailed,
        pending: delist24hPending,
      },
      delistQc: {
        riskCount: riskItemIds.size,
        healthRate14dPct,
        sampleRiskSkus,
      },
    };

    return NextResponse.json(payload);
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Failed loading daily digest";
    console.error("[GET /api/digest] Error:", error);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
