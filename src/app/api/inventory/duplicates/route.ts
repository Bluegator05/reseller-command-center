import { connection, NextResponse } from "next/server";
import { cascadeDelistOtherChannelsForSoldItem } from "@/lib/auto-delist";
import { isEbayConfigured, withdrawEbayOffer } from "@/lib/ebay";
import { deactivateEtsyListing, isEtsyConfigured } from "@/lib/etsy";
import { getSupabaseServerClient, isSupabaseConfigured } from "@/lib/supabase";
import type { MarketplaceType } from "@/lib/types";

export const maxDuration = 60;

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

function extractTrailingItemNumber(sku?: string | null): string | null {
  const m = String(sku || "").trim().match(/-\s*(\d{4,6})\s*$/);
  return m ? m[1] : null;
}

function tokenizeTitle(raw?: string | null): Set<string> {
  return new Set(
    String(raw || "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .split(/\s+/)
      .filter((w) => w.length >= 2 && !STOPWORDS.has(w))
  );
}

function titleDiceScore(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let hit = 0;
  for (const w of a) {
    if (b.has(w)) hit += 1;
  }
  return (2 * hit) / (a.size + b.size);
}

function isSyntheticExtId(extId?: string | null): boolean {
  const s = String(extId || "").trim();
  return !s || /^(poshmark|mercari|facebook|depop)-(?:draft-)?\d{5,}$/i.test(s);
}

export interface DuplicateAuditListing {
  id: string;
  marketplace: MarketplaceType;
  externalListingId: string | null;
  externalUrl: string | null;
  listedPrice: number;
  status: string;
}

export interface DuplicateAuditSale {
  id: string;
  marketplace: MarketplaceType;
  externalOrderId: string;
  grossSalePrice: number;
  soldAt: string;
  fulfillmentStatus: string;
}

export interface DuplicateAuditItem {
  id: string;
  sku: string;
  title: string;
  status: string;
  targetPrice: number;
  thumbUrl: string | null;
  updatedAt: string | null;
  listings: DuplicateAuditListing[];
  sales: DuplicateAuditSale[];
  activeChannelCount: number;
  hasActiveEbay: boolean;
}

export interface DuplicateAuditGroup {
  groupId: string;
  severity: "critical" | "warning";
  kind: "double_sell_risk" | "active_duplicate";
  reasons: string[];
  recommendedKeepId: string;
  items: DuplicateAuditItem[];
}

export async function GET() {
  await connection();
  try {
    const supabase = getSupabaseServerClient();
    if (!supabase || !isSupabaseConfigured()) {
      return NextResponse.json({
        mode: "demo",
        groups: [] as DuplicateAuditGroup[],
        scannedItems: 0,
      });
    }

    const ninetyDaysAgoIso = new Date(
      Date.now() - 90 * 24 * 60 * 60 * 1000
    ).toISOString();

    interface RawInvRow {
      id: string;
      sku: string;
      title: string;
      status: string;
      target_price: number;
      image_urls: string[] | null;
      updated_at: string | null;
    }

    const invRows: RawInvRow[] = [];

    // 1. Load all active items
    for (let from = 0; from < 10000; from += 1000) {
      const { data, error } = await supabase
        .from("inventory_items")
        .select("id, sku, title, status, target_price, image_urls, updated_at")
        .eq("status", "active")
        .range(from, from + 999);
      if (error) throw error;
      for (const r of data ?? []) {
        invRows.push(r as RawInvRow);
      }
      if ((data ?? []).length < 1000) break;
    }

    // 2. Load recently sold items (past 90 days) to catch Active × Sold double-sell risks
    for (let from = 0; from < 5000; from += 1000) {
      const { data, error } = await supabase
        .from("inventory_items")
        .select("id, sku, title, status, target_price, image_urls, updated_at")
        .eq("status", "sold")
        .gte("updated_at", ninetyDaysAgoIso)
        .range(from, from + 999);
      if (error) throw error;
      for (const r of data ?? []) {
        invRows.push(r as RawInvRow);
      }
      if ((data ?? []).length < 1000) break;
    }

    const itemById = new Map<string, RawInvRow>();
    const tokensById = new Map<string, Set<string>>();
    const suffixBuckets = new Map<string, string[]>();
    const firstTokenBuckets = new Map<string, string[]>();

    for (const row of invRows) {
      const id = String(row.id);
      itemById.set(id, row);
      const tok = tokenizeTitle(row.title);
      tokensById.set(id, tok);

      const suffix = extractTrailingItemNumber(row.sku);
      if (suffix) {
        const arr = suffixBuckets.get(suffix) ?? [];
        arr.push(id);
        suffixBuckets.set(suffix, arr);
      }

      // Index by first 2 sorted tokens to avoid O(N^2) title comparisons across thousands of items
      if (tok.size >= 4) {
        const sorted = Array.from(tok).sort();
        const keys = [sorted[0], sorted[1]];
        for (const k of keys) {
          const arr = firstTokenBuckets.get(k) ?? [];
          arr.push(id);
          firstTokenBuckets.set(k, arr);
        }
      }
    }

    const allIds = Array.from(itemById.keys());
    const listingsByItem = new Map<string, DuplicateAuditListing[]>();
    const extListingBuckets = new Map<string, string[]>();

    for (let i = 0; i < allIds.length; i += 200) {
      const chunk = allIds.slice(i, i + 200);
      const { data, error } = await supabase
        .from("marketplace_listings")
        .select(
          "id, item_id, marketplace, external_listing_id, external_url, listed_price, status"
        )
        .in("item_id", chunk);
      if (error) throw error;
      for (const row of data ?? []) {
        const iid = String(row.item_id || "");
        if (!iid) continue;
        const entry: DuplicateAuditListing = {
          id: String(row.id),
          marketplace: row.marketplace as MarketplaceType,
          externalListingId: row.external_listing_id
            ? String(row.external_listing_id)
            : null,
          externalUrl: row.external_url ? String(row.external_url) : null,
          listedPrice: Number(row.listed_price ?? 0),
          status: String(row.status || ""),
        };
        const arr = listingsByItem.get(iid) ?? [];
        arr.push(entry);
        listingsByItem.set(iid, arr);

        if (!isSyntheticExtId(entry.externalListingId)) {
          const key = `${entry.marketplace}:${entry.externalListingId!.trim()}`;
          const b = extListingBuckets.get(key) ?? [];
          if (!b.includes(iid)) b.push(iid);
          extListingBuckets.set(key, b);
        }
      }
    }

    // Union-Find for grouping duplicates + recording reasons
    const parent = new Map<string, string>();
    const find = (x: string): string => {
      let cur = x;
      while (parent.has(cur) && parent.get(cur) !== cur) {
        cur = parent.get(cur)!;
      }
      let p = x;
      while (parent.has(p) && parent.get(p) !== cur) {
        const next = parent.get(p)!;
        parent.set(p, cur);
        p = next;
      }
      return cur;
    };
    const pairReasons = new Map<string, Set<string>>();
    const linkPair = (a: string, b: string, reason: string) => {
      if (a === b) return;
      const ra = itemById.get(a);
      const rb = itemById.get(b);
      if (!ra || !rb) return;
      // Must include at least one ACTIVE item (two historical sold items are not a live risk)
      if (ra.status !== "active" && rb.status !== "active") return;

      if (!parent.has(a)) parent.set(a, a);
      if (!parent.has(b)) parent.set(b, b);
      const rootA = find(a);
      const rootB = find(b);
      if (rootA !== rootB) parent.set(rootB, rootA);

      const pairKey = a < b ? `${a}|${b}` : `${b}|${a}`;
      let set = pairReasons.get(pairKey);
      if (!set) {
        set = new Set<string>();
        pairReasons.set(pairKey, set);
      }
      set.add(reason);
    };

    // Signal 1: Shared non-synthetic marketplace external_listing_id
    for (const [key, ids] of extListingBuckets.entries()) {
      if (ids.length < 2) continue;
      const [mkt] = key.split(":");
      for (let i = 0; i < ids.length; i++) {
        for (let j = i + 1; j < ids.length; j++) {
          linkPair(ids[i], ids[j], `Shared ${mkt.toUpperCase()} Listing ID`);
        }
      }
    }

    // Signal 2: Same trailing 4-6 digit SKU item number (e.g. `- 18167`) + >=60% title overlap
    for (const [suffix, ids] of suffixBuckets.entries()) {
      if (ids.length < 2) continue;
      for (let i = 0; i < ids.length; i++) {
        for (let j = i + 1; j < ids.length; j++) {
          const ta = tokensById.get(ids[i]) ?? new Set<string>();
          const tb = tokensById.get(ids[j]) ?? new Set<string>();
          if (titleDiceScore(ta, tb) >= 0.6) {
            linkPair(ids[i], ids[j], `Same Item #${suffix}`);
          }
        }
      }
    }

    // Signal 3: Near-identical title (>=90% token overlap, >=4 tokens)
    const checkedTitlePairs = new Set<string>();
    for (const ids of firstTokenBuckets.values()) {
      if (ids.length < 2 || ids.length > 80) continue;
      for (let i = 0; i < ids.length; i++) {
        const idA = ids[i];
        const rowA = itemById.get(idA);
        if (!rowA) continue;
        for (let j = i + 1; j < ids.length; j++) {
          const idB = ids[j];
          const rowB = itemById.get(idB);
          if (!rowB) continue;
          if (rowA.status !== "active" && rowB.status !== "active") continue;
          const pk = idA < idB ? `${idA}|${idB}` : `${idB}|${idA}`;
          if (checkedTitlePairs.has(pk)) continue;
          checkedTitlePairs.add(pk);

          const ta = tokensById.get(idA) ?? new Set<string>();
          const tb = tokensById.get(idB) ?? new Set<string>();
          if (titleDiceScore(ta, tb) >= 0.9) {
            linkPair(idA, idB, "Identical Title");
          }
        }
      }
    }

    // Collect connected components
    const componentMembers = new Map<string, string[]>();
    for (const id of parent.keys()) {
      const root = find(id);
      const arr = componentMembers.get(root) ?? [];
      arr.push(id);
      componentMembers.set(root, arr);
    }

    const matchedIds = Array.from(parent.keys());
    const salesByItem = new Map<string, DuplicateAuditSale[]>();
    for (let i = 0; i < matchedIds.length; i += 200) {
      const chunk = matchedIds.slice(i, i + 200);
      const { data, error } = await supabase
        .from("sales_orders")
        .select(
          "id, item_id, marketplace, external_order_id, gross_sale_price, sold_at, fulfillment_status"
        )
        .in("item_id", chunk)
        .order("sold_at", { ascending: false });
      if (error) throw error;
      for (const s of data ?? []) {
        const iid = String(s.item_id || "");
        if (!iid) continue;
        const arr = salesByItem.get(iid) ?? [];
        arr.push({
          id: String(s.id),
          marketplace: s.marketplace as MarketplaceType,
          externalOrderId: String(s.external_order_id || ""),
          grossSalePrice: Number(s.gross_sale_price ?? 0),
          soldAt: String(s.sold_at || ""),
          fulfillmentStatus: String(s.fulfillment_status || "shipped"),
        });
        salesByItem.set(iid, arr);
      }
    }

    const groups: DuplicateAuditGroup[] = [];

    for (const members of componentMembers.values()) {
      if (members.length < 2) continue;

      const reasonsSet = new Set<string>();
      for (let i = 0; i < members.length; i++) {
        for (let j = i + 1; j < members.length; j++) {
          const pk =
            members[i] < members[j]
              ? `${members[i]}|${members[j]}`
              : `${members[j]}|${members[i]}`;
          const r = pairReasons.get(pk);
          if (r) {
            for (const label of r) reasonsSet.add(label);
          }
        }
      }

      const items: DuplicateAuditItem[] = members
        .map((id) => {
          const row = itemById.get(id)!;
          const listings = listingsByItem.get(id) ?? [];
          const sales = salesByItem.get(id) ?? [];
          const activeListings = listings.filter(
            (l) => l.status === "active" || l.status === "draft"
          );
          const hasActiveEbay = activeListings.some(
            (l) => l.marketplace === "ebay"
          );
          return {
            id,
            sku: row.sku,
            title: row.title,
            status: row.status,
            targetPrice: Number(row.target_price ?? 0),
            thumbUrl:
              Array.isArray(row.image_urls) && row.image_urls[0]
                ? String(row.image_urls[0])
                : null,
            updatedAt: row.updated_at,
            listings,
            sales,
            activeChannelCount: activeListings.length,
            hasActiveEbay,
          };
        })
        .sort((a, b) => {
          const score = (it: DuplicateAuditItem) =>
            (it.status === "active" ? 1000 : 0) +
            (it.hasActiveEbay ? 100 : 0) +
            it.activeChannelCount * 10;
          return score(b) - score(a);
        });

      const hasActive = items.some((i) => i.status === "active");
      const hasPaidSold = items.some(
        (i) =>
          i.status === "sold" &&
          i.sales.some(
            (s) =>
              s.fulfillmentStatus !== "unpaid" &&
              s.fulfillmentStatus !== "returned"
          )
      );

      if (!hasActive) continue;

      const kind: DuplicateAuditGroup["kind"] = hasPaidSold
        ? "double_sell_risk"
        : "active_duplicate";
      const severity: DuplicateAuditGroup["severity"] = hasPaidSold
        ? "critical"
        : "warning";

      const recommendedKeepId = items[0].id;
      const groupId = [...members].sort().join("__");

      groups.push({
        groupId,
        severity,
        kind,
        reasons: Array.from(reasonsSet),
        recommendedKeepId,
        items,
      });
    }

    groups.sort((a, b) => {
      if (a.severity !== b.severity) {
        return a.severity === "critical" ? -1 : 1;
      }
      return b.items.length - a.items.length;
    });

    return NextResponse.json({
      mode: "live",
      scannedItems: invRows.length,
      criticalCount: groups.filter((g) => g.severity === "critical").length,
      warningCount: groups.filter((g) => g.severity === "warning").length,
      groups,
    });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Failed scanning duplicates";
    console.error("[GET /api/inventory/duplicates] Error:", error);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

interface MergeOrDelistBody {
  action: "merge" | "delist_and_merge";
  keepItemId?: string;
  removeItemId?: string;
  activeDuplicateId?: string;
  soldItemId?: string;
  soldOnMarketplace?: MarketplaceType;
  externalOrderId?: string;
}

async function mergeInventoryItems(
  supabase: NonNullable<ReturnType<typeof getSupabaseServerClient>>,
  keepItemId: string,
  removeItemId: string,
  opts?: { delistDuplicateLiveListings?: boolean }
): Promise<{
  archivedInstead: boolean;
  endedCount: number;
  queuedCount: number;
  failedCount: number;
}> {
  const nowIso = new Date().toISOString();
  let endedCount = 0;
  let queuedCount = 0;
  let failedCount = 0;

  const { data: removeInv } = await supabase
    .from("inventory_items")
    .select("sku, title")
    .eq("id", removeItemId)
    .maybeSingle();
  const removeSku = String(removeInv?.sku || "");
  const removeTitle = String(removeInv?.title || "");

  // 1. Move sales_orders to keepItemId
  await supabase
    .from("sales_orders")
    .update({ item_id: keepItemId })
    .eq("item_id", removeItemId);

  // 2. Move channel_jobs to keepItemId
  await supabase
    .from("channel_jobs")
    .update({ item_id: keepItemId })
    .eq("item_id", removeItemId);

  // 3. Reconcile marketplace_listings (and end/queue delist for separate live duplicate listings!)
  const [{ data: keepListings }, { data: removeListings }] = await Promise.all([
    supabase
      .from("marketplace_listings")
      .select("id, marketplace, external_listing_id, external_url, status")
      .eq("item_id", keepItemId),
    supabase
      .from("marketplace_listings")
      .select("id, marketplace, external_listing_id, external_url, status")
      .eq("item_id", removeItemId),
  ]);

  const keepByMkt = new Map<
    string,
    { id: string; status: string; externalListingId: string }
  >();
  for (const l of keepListings ?? []) {
    keepByMkt.set(String(l.marketplace), {
      id: String(l.id),
      status: String(l.status || ""),
      externalListingId: String(l.external_listing_id || "").trim(),
    });
  }

  const shouldDelistDupes = opts?.delistDuplicateLiveListings !== false;

  for (const rem of removeListings ?? []) {
    const mkt = String(rem.marketplace) as MarketplaceType;
    const remStatus = String(rem.status || "");
    const remExtId = String(rem.external_listing_id || "").trim();
    const remExtUrl = rem.external_url ? String(rem.external_url) : null;
    const remIsLive = remStatus === "active" || remStatus === "draft";
    const existing = keepByMkt.get(mkt);

    if (!existing) {
      await supabase
        .from("marketplace_listings")
        .update({ item_id: keepItemId })
        .eq("id", rem.id);
      keepByMkt.set(mkt, {
        id: String(rem.id),
        status: remStatus,
        externalListingId: remExtId,
      });
    } else if (existing.status !== "active" && existing.status !== "draft" && remIsLive) {
      await supabase.from("marketplace_listings").delete().eq("id", existing.id);
      await supabase
        .from("marketplace_listings")
        .update({ item_id: keepItemId })
        .eq("id", rem.id);
      keepByMkt.set(mkt, {
        id: String(rem.id),
        status: remStatus,
        externalListingId: remExtId,
      });
    } else {
      // Both kept item and duplicate item have a listing on this marketplace.
      // If the duplicate's listing is LIVE and has a DIFFERENT external_listing_id,
      // end it via API (eBay/Etsy) or queue an urgent extension delist job (Posh/Mercari/Depop/FB)!
      const isDistinctLiveListing =
        shouldDelistDupes &&
        remIsLive &&
        (!existing.externalListingId ||
          !remExtId ||
          existing.externalListingId !== remExtId);

      if (isDistinctLiveListing) {
        const isApi = mkt === "ebay" || mkt === "etsy";
        const { data: jobRow } = await supabase
          .from("channel_jobs")
          .insert({
            item_id: keepItemId,
            listing_id: null,
            marketplace: mkt,
            action: "delist",
            execution_mode: isApi ? "api" : "extension",
            payload: {
              sku: removeSku,
              title: removeTitle,
              externalListingId: remExtId || null,
              externalUrl: remExtUrl,
              reason: "DUPLICATE_MERGE",
            },
            status: isApi ? "processing" : "pending",
            attempts: isApi ? 1 : 0,
            started_at: isApi ? nowIso : null,
          })
          .select("id")
          .single();

        const jobId = jobRow?.id ?? null;

        if (isApi) {
          try {
            if (mkt === "ebay" && remExtId && isEbayConfigured()) {
              await withdrawEbayOffer(remExtId, removeSku || undefined);
            } else if (mkt === "etsy" && remExtId && isEtsyConfigured()) {
              await deactivateEtsyListing(remExtId);
            }
            if (jobId) {
              await supabase
                .from("channel_jobs")
                .update({
                  status: "completed",
                  completed_at: new Date().toISOString(),
                })
                .eq("id", jobId);
            }
            endedCount += 1;
          } catch (err) {
            const msg =
              err instanceof Error ? err.message : "API duplicate delist failed";
            if (jobId) {
              await supabase
                .from("channel_jobs")
                .update({
                  status: "failed",
                  error_message: msg,
                  completed_at: new Date().toISOString(),
                })
                .eq("id", jobId);
            }
            failedCount += 1;
          }
        } else {
          queuedCount += 1;
        }
      }

      await supabase.from("marketplace_listings").delete().eq("id", rem.id);
    }
  }

  // 4. Delete duplicate inventory_items row (archive if any other FK prevents delete)
  const { error: delErr } = await supabase
    .from("inventory_items")
    .delete()
    .eq("id", removeItemId);

  if (delErr) {
    await supabase
      .from("inventory_items")
      .update({ status: "archived", updated_at: new Date().toISOString() })
      .eq("id", removeItemId);
    return { archivedInstead: true, endedCount, queuedCount, failedCount };
  }
  return { archivedInstead: false, endedCount, queuedCount, failedCount };
}

export async function POST(request: Request) {
  try {
    const body = (await request.json()) as MergeOrDelistBody;
    const supabase = getSupabaseServerClient();
    if (!supabase || !isSupabaseConfigured()) {
      return NextResponse.json(
        { error: "Supabase is not configured in this environment." },
        { status: 400 }
      );
    }

    if (body.action === "merge") {
      const keepItemId = body.keepItemId?.trim();
      const removeItemId = body.removeItemId?.trim();
      if (!keepItemId || !removeItemId || keepItemId === removeItemId) {
        return NextResponse.json(
          { error: "keepItemId and removeItemId must be two distinct item IDs." },
          { status: 400 }
        );
      }

      const { archivedInstead, endedCount, queuedCount, failedCount } =
        await mergeInventoryItems(supabase, keepItemId, removeItemId, {
          delistDuplicateLiveListings: true,
        });

      return NextResponse.json({
        ok: true,
        action: "merge",
        keepItemId,
        removeItemId,
        archivedInstead,
        endedCount,
        queuedCount,
        failedCount,
        message:
          endedCount > 0 || queuedCount > 0
            ? `Merged duplicate — ended ${endedCount} API listing${endedCount === 1 ? "" : "s"} & queued ${queuedCount} extension delist${queuedCount === 1 ? "" : "s"}${failedCount > 0 ? ` (${failedCount} failed)` : ""}.`
            : "Merged duplicate item records cleanly (no separate live duplicate listings needed delisting).",
      });
    }

    if (body.action === "delist_and_merge") {
      const activeDuplicateId = body.activeDuplicateId?.trim();
      const soldItemId = body.soldItemId?.trim();
      const soldOnMarketplace = body.soldOnMarketplace || "poshmark";
      const externalOrderId =
        body.externalOrderId?.trim() || `DUP-DELIST-${Date.now().toString(36)}`;

      if (!activeDuplicateId || !soldItemId || activeDuplicateId === soldItemId) {
        return NextResponse.json(
          {
            error:
              "activeDuplicateId and soldItemId must be two distinct item IDs.",
          },
          { status: 400 }
        );
      }

      const cascaded = await cascadeDelistOtherChannelsForSoldItem({
        itemId: activeDuplicateId,
        soldOnMarketplace,
        externalOrderId,
        _includeSiblings: false,
      });

      const { archivedInstead } = await mergeInventoryItems(
        supabase,
        soldItemId,
        activeDuplicateId,
        { delistDuplicateLiveListings: false }
      );

      const endedCount = cascaded.filter((c) => c.status === "delisted").length;
      const queuedCount = cascaded.filter(
        (c) => c.status === "queued_extension"
      ).length;
      const failedCount = cascaded.filter((c) => c.status === "failed").length;

      return NextResponse.json({
        ok: true,
        action: "delist_and_merge",
        endedCount,
        queuedCount,
        failedCount,
        archivedInstead,
        cascaded,
        message: `Ended ${endedCount} API listing${endedCount === 1 ? "" : "s"}, queued ${queuedCount} extension delist${queuedCount === 1 ? "" : "s"}, and merged duplicate into the sold record${failedCount > 0 ? ` (${failedCount} failed — check Queue)` : ""}.`,
      });
    }

    return NextResponse.json(
      { error: "Unsupported action. Use 'merge' or 'delist_and_merge'." },
      { status: 400 }
    );
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Failed resolving duplicate";
    console.error("[POST /api/inventory/duplicates] Error:", error);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
