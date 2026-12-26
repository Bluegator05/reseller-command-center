import { NextResponse } from "next/server";
import {
  applyDemoMarketplacePolicyBlock,
  getDemoStore,
  recordDemoJob,
  updateDemoExtensionJob,
} from "@/lib/demo-store";
import { fetchEbayItemDetails } from "@/lib/ebay";
import { mapItemForMarketplace } from "@/lib/gemini-mapper";
import {
  applyPolicyBlockToSpecs,
  clearPolicyBlockInSpecs,
  evaluateMarketplaceCompliance,
  extractPrimaryPolicyBlock,
  MARKETPLACE_LIMITS,
  sanitizeMarketplaceCopy,
} from "@/lib/marketplace-compliance";
import {
  parseCachedPhotoRankOrder,
  selectBestPhotosForChannel,
  serializePhotoRankOrder,
} from "@/lib/photo-selector";
import { sendPushoverAlert } from "@/lib/pushover";
import { roundCurrency } from "@/lib/stale-engine";
import { getSupabaseServerClient, isSupabaseConfigured } from "@/lib/supabase";
import type {
  ChannelJob,
  CrossListDraftPayload,
  CrossListMarketplace,
  InventoryItem,
  JobStatusType,
  MarketplaceAccount,
  MarketplaceType,
} from "@/lib/types";

export const maxDuration = 60;

const EXTENSION_CHANNELS: MarketplaceType[] = [
  "poshmark",
  "mercari",
  "depop",
  "facebook",
];

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, x-owner-passcode",
};

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS_HEADERS });
}

/**
 * GET /api/extension/jobs
 * Returns extension-mode channel_jobs for the Chrome/Arc Companion Extension & Command Center UI.
 */
export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const filterAction = searchParams.get("action")?.trim() || "";
  const isSummaryOnly = searchParams.get("summary") === "1";
  const reqOrigin = request.headers.get("origin") || "";
  const isActiveOnly =
    searchParams.get("activeOnly") === "1" ||
    (reqOrigin.startsWith("chrome-extension://") && filterAction !== "delist");
  const rawLimit = Number(searchParams.get("limit") || 0);
  const queryLimit =
    Number.isFinite(rawLimit) && rawLimit > 0
      ? Math.min(200, Math.max(1, Math.floor(rawLimit)))
      : filterAction === "delist"
        ? 200
        : 20;

  const supabase = getSupabaseServerClient();

  if (supabase && isSupabaseConfigured()) {
    try {
      // Ultra-lightweight summary poll for CommandCenterShell (~1 KB instead of 1-3 MB full inventory)
      if (isSummaryOnly) {
        const { data, error } = await supabase
          .from("channel_jobs")
          .select("id, status, completed_at, started_at, attempts")
          .eq("execution_mode", "extension")
          .order("created_at", { ascending: false })
          .limit(30);
        if (error) throw error;
        const rows = data ?? [];
        const sig = rows
          .map(
            (r) =>
              `${r.id}:${r.status}:${r.completed_at || ""}:${r.attempts || 0}`
          )
          .join("|");
        const activeCount = rows.filter(
          (r) => r.status === "pending" || r.status === "processing"
        ).length;
        return NextResponse.json(
          { mode: "live", sig, activeCount },
          { headers: CORS_HEADERS }
        );
      }

      const slimFinishedPayload = (
        status: string,
        rawPayload: Record<string, unknown> | null | undefined
      ): Record<string, unknown> => {
        if (!rawPayload || typeof rawPayload !== "object") return {};
        // Keep 100% full payload for actionable & retryable jobs
        if (
          status === "pending" ||
          status === "processing" ||
          status === "needs_user_confirm" ||
          status === "failed"
        ) {
          return rawPayload;
        }
        // Completed/cancelled history rows only need lightweight display metadata
        const slim: Record<string, unknown> = {};
        for (const key of [
          "sku",
          "mappedTitle",
          "title",
          "suggestedPrice",
          "listedPrice",
          "externalUrl",
          "externalListingId",
          "reason",
          "orderId",
          "marketplace",
        ]) {
          if (rawPayload[key] !== undefined) {
            slim[key] = rawPayload[key];
          }
        }
        if (Array.isArray(rawPayload.imageUrls) && rawPayload.imageUrls.length > 0) {
          slim.imageUrls = [rawPayload.imageUrls[0]];
        }
        return slim;
      };

      const mapRow = (row: unknown): ChannelJob => {
        const rec = row as ChannelJob & {
          inventory_items?:
            | { sku?: string; title?: string }
            | Array<{ sku?: string; title?: string }>
            | null;
        };
        const inv = Array.isArray(rec.inventory_items)
          ? rec.inventory_items[0]
          : rec.inventory_items;
        return {
          ...rec,
          payload: slimFinishedPayload(
            rec.status,
            rec.payload as Record<string, unknown> | null | undefined
          ),
          item_sku: inv?.sku,
          item_title: inv?.title,
        };
      };

      if (filterAction === "delist") {
        const { data, error } = await supabase
          .from("channel_jobs")
          .select("*, inventory_items(sku, title)")
          .eq("action", "delist")
          .order("created_at", { ascending: false })
          .limit(queryLimit);
        if (error) throw error;
        return NextResponse.json(
          { mode: "live", jobs: (data ?? []).map(mapRow) },
          { headers: CORS_HEADERS }
        );
      }

      // Fetch actionable extension jobs first (tiny result set — 0 rows when idle = ~100 bytes egress!)
      const activeStatuses: JobStatusType[] = isActiveOnly
        ? ["pending", "processing", "needs_user_confirm"]
        : ["pending", "processing", "needs_user_confirm", "failed"];

      const activeRes = await supabase
        .from("channel_jobs")
        .select("*, inventory_items(sku, title)")
        .eq("execution_mode", "extension")
        .in("status", activeStatuses)
        .order("created_at", { ascending: false })
        .limit(100);

      if (activeRes.error) throw activeRes.error;

      let activeRows = (activeRes.data ?? []) as Array<Record<string, unknown>>;

      // Only issue a stale-recovery UPDATE when a processing job is actually stranded > 6 min
      // (avoids 2,880+ unnecessary DB writes & PostgREST log entries per day when idle)
      const staleCutoffMs = Date.now() - 6 * 60 * 1000;
      const staleIds = activeRows
        .filter((r) => {
          if (r.status !== "processing") return false;
          const attempts = Number(r.attempts ?? 0);
          if (attempts >= 3) return false;
          const startedAt = typeof r.started_at === "string" ? Date.parse(r.started_at) : NaN;
          return Number.isFinite(startedAt) && startedAt < staleCutoffMs;
        })
        .map((r) => String(r.id));

      if (staleIds.length > 0) {
        await supabase
          .from("channel_jobs")
          .update({
            status: "pending",
            started_at: null,
          })
          .in("id", staleIds);
        activeRows = activeRows.map((r) =>
          staleIds.includes(String(r.id))
            ? { ...r, status: "pending", started_at: null }
            : r
        );
      }

      // Extension background & popup polls ONLY use actionable jobs — skip completed history completely!
      if (isActiveOnly) {
        return NextResponse.json(
          { mode: "live", jobs: activeRows.map(mapRow) },
          { headers: CORS_HEADERS }
        );
      }

      // For the Command Center UI Queue tab, fetch recent completed rows WITHOUT the bulky payload JSONB
      const recentRes = await supabase
        .from("channel_jobs")
        .select(
          "id, item_id, listing_id, marketplace, action, execution_mode, status, attempts, error_message, created_at, started_at, completed_at, inventory_items(sku, title)"
        )
        .eq("execution_mode", "extension")
        .eq("status", "completed")
        .order("created_at", { ascending: false })
        .limit(queryLimit);

      if (recentRes.error) throw recentRes.error;

      const seenIds = new Set<string>();
      const merged: ChannelJob[] = [];
      for (const row of [...activeRows, ...(recentRes.data ?? [])]) {
        const mapped = mapRow(row);
        if (!mapped.id || seenIds.has(mapped.id)) continue;
        seenIds.add(mapped.id);
        merged.push(mapped);
      }

      return NextResponse.json(
        { mode: "live", jobs: merged },
        { headers: CORS_HEADERS }
      );
    } catch (err) {
      console.error("[extension/jobs GET] Falling back to demo:", err);
    }
  }

  const store = getDemoStore();
  if (isSummaryOnly) {
    const ext = store.jobs.filter((j) => j.execution_mode === "extension");
    const sig = ext.map((r) => `${r.id}:${r.status}`).join("|");
    const activeCount = ext.filter(
      (r) => r.status === "pending" || r.status === "processing"
    ).length;
    return NextResponse.json(
      { mode: "demo", sig, activeCount },
      { headers: CORS_HEADERS }
    );
  }
  const jobs =
    filterAction === "delist"
      ? store.jobs.filter((j) => j.action === "delist")
      : store.jobs.filter((j) => j.execution_mode === "extension");
  return NextResponse.json({ mode: "demo", jobs }, { headers: CORS_HEADERS });
}

interface QueueExtensionBody {
  itemId?: string;
  itemIds?: string[];
  marketplace?: MarketplaceType;
  action?: "create" | "delist" | "update_price";
  operation?: "fix_mercari_shipping";
  draft?: Partial<CrossListDraftPayload>;
  overrideCompliance?: boolean;
}

/**
 * POST /api/extension/jobs
 * Queues 1-click extension jobs for Poshmark, Mercari, Depop, or Facebook Marketplace.
 */
export async function POST(request: Request) {
  let body: QueueExtensionBody;
  try {
    body = (await request.json()) as QueueExtensionBody;
  } catch {
    return NextResponse.json(
      { error: "Invalid JSON payload" },
      { status: 400, headers: CORS_HEADERS }
    );
  }

  const isFixMercariShipping = body.operation === "fix_mercari_shipping";
  const marketplace = isFixMercariShipping ? "mercari" : body.marketplace;
  if (!marketplace || !EXTENSION_CHANNELS.includes(marketplace)) {
    return NextResponse.json(
      { error: "marketplace must be poshmark, mercari, depop, or facebook" },
      { status: 400, headers: CORS_HEADERS }
    );
  }

  const targetIds = Array.isArray(body.itemIds)
    ? body.itemIds
    : body.itemId
      ? [body.itemId]
      : [];

  if (targetIds.length === 0) {
    return NextResponse.json(
      { error: "Provide itemId or itemIds" },
      { status: 400, headers: CORS_HEADERS }
    );
  }

  const action = isFixMercariShipping ? "update_price" : body.action || "create";
  const supabase = getSupabaseServerClient();
  const useLive = Boolean(supabase && isSupabaseConfigured());
  const queuedJobs: ChannelJob[] = [];
  let skippedAlreadyListed = 0;
  let skippedAlreadyQueued = 0;
  let skippedPolicyBlocked = 0;

  // Fast path: queue Mercari shipping edit jobs ("fix_mercari_shipping") without running AI mapper/photo ranker
  if (isFixMercariShipping && useLive && supabase) {
    for (const itemId of targetIds) {
      const [itemRes, mcListingRes, existingJobRes] = await Promise.all([
        supabase
          .from("inventory_items")
          .select("id, sku, title, weight_oz, brand, category_hint, item_specifics")
          .eq("id", itemId)
          .maybeSingle(),
        supabase
          .from("marketplace_listings")
          .select("id, external_listing_id, external_url, listed_price, status")
          .eq("item_id", itemId)
          .eq("marketplace", "mercari")
          .eq("status", "active")
          .maybeSingle(),
        supabase
          .from("channel_jobs")
          .select("id")
          .eq("item_id", itemId)
          .eq("marketplace", "mercari")
          .eq("action", "update_price")
          .in("status", ["pending", "processing"])
          .limit(1)
          .maybeSingle(),
      ]);

      if (itemRes.error) {
        console.error(
          "[/api/extension/jobs] fix_mercari_shipping item lookup error:",
          itemRes.error.message
        );
      }
      if (!itemRes.data || !mcListingRes.data) {
        skippedAlreadyListed += 1;
        continue;
      }
      if (existingJobRes.data) {
        skippedAlreadyQueued += 1;
        continue;
      }

      const extId = String(mcListingRes.data.external_listing_id || "").trim();
      const extUrl = String(mcListingRes.data.external_url || "").trim();
      const hasRealMercariId =
        /(?:^|[^a-z0-9])m\d{8,15}(?:$|[^a-z0-9])/i.test(extId) ||
        /(?:^|[^a-z0-9])m\d{8,15}(?:$|[^a-z0-9])/i.test(extUrl);
      if (!hasRealMercariId) {
        skippedAlreadyListed += 1;
        continue;
      }

      const specsObj =
        itemRes.data.item_specifics &&
        typeof itemRes.data.item_specifics === "object"
          ? (itemRes.data.item_specifics as Record<string, unknown>)
          : {};
      const rawSpecSize =
        specsObj["Size"] ??
        specsObj["size"] ??
        specsObj["US Shoe Size"] ??
        specsObj["Shoe Size"] ??
        specsObj["Waist Size"] ??
        null;
      const derivedSize = Array.isArray(rawSpecSize)
        ? String(rawSpecSize[0] || "").trim() || null
        : typeof rawSpecSize === "string"
          ? rawSpecSize.trim() || null
          : null;

      const slimSpecs: Record<string, unknown> = {};
      for (const key of [
        "Size",
        "size",
        "US Shoe Size",
        "Shoe Size",
        "Waist Size",
        "Inseam",
        "Department",
        "Size Type",
        "Color",
        "Brand",
      ]) {
        if (specsObj[key] !== undefined && specsObj[key] !== null) {
          slimSpecs[key] = specsObj[key];
        }
      }

      const jobPayload = {
        operation: "fix_mercari_shipping",
        sku: String(itemRes.data.sku || ""),
        mappedTitle: String(itemRes.data.title || ""),
        externalListingId: extId || null,
        externalUrl: extUrl || `https://www.mercari.com/us/item/${extId}/`,
        suggestedPrice: Number(mcListingRes.data.listed_price || 0) || 0,
        weightOz: itemRes.data.weight_oz ?? null,
        size: derivedSize,
        brand: itemRes.data.brand ?? null,
        categoryHint: itemRes.data.category_hint ?? null,
        itemSpecifics: Object.keys(slimSpecs).length > 0 ? slimSpecs : null,
      };

      const { data: created, error: insErr } = await supabase
        .from("channel_jobs")
        .insert({
          item_id: itemId,
          listing_id: mcListingRes.data.id,
          marketplace: "mercari",
          action: "update_price",
          execution_mode: "extension",
          payload: jobPayload,
          status: "pending",
          attempts: 0,
        })
        .select("*")
        .single();

      if (insErr) {
        console.error(
          "[/api/extension/jobs] fix_mercari_shipping insert error:",
          insErr.message
        );
      } else if (created) {
        queuedJobs.push({
          ...(created as ChannelJob),
          item_sku: String(itemRes.data.sku || ""),
          item_title: String(itemRes.data.title || ""),
        });
      }
    }

    return NextResponse.json(
      {
        mode: "live",
        queuedCount: queuedJobs.length,
        skippedAlreadyListed,
        skippedAlreadyQueued,
        skippedPolicyBlocked,
        jobs: queuedJobs,
      },
      { headers: CORS_HEADERS }
    );
  }

  for (const itemId of targetIds) {
    let item: InventoryItem | null = null;
    let ebayPrice = 0;
    let targetAccount: MarketplaceAccount | undefined;

    if (useLive && supabase) {
      const [itemRes, listingRes, acctRes] = await Promise.all([
        supabase
          .from("inventory_items")
          .select("*")
          .eq("id", itemId)
          .maybeSingle(),
        supabase
          .from("marketplace_listings")
          .select("listed_price, external_listing_id")
          .eq("item_id", itemId)
          .eq("marketplace", "ebay")
          .maybeSingle(),
        supabase
          .from("marketplace_accounts")
          .select("*")
          .eq("marketplace", marketplace)
          .maybeSingle(),
      ]);

      if (itemRes.data) {
        item = itemRes.data as InventoryItem;
        ebayPrice = Number(listingRes.data?.listed_price ?? item.target_price);
        targetAccount = (acctRes.data as MarketplaceAccount | null) ?? undefined;

        const ebayExtId =
          (listingRes.data?.external_listing_id as string | null) ?? null;
        if (
          action === "create" &&
          ebayExtId &&
          ((item.image_urls?.length ?? 0) <= 1 ||
            !item.description_plain?.trim() ||
            !item.brand)
        ) {
          const details = await fetchEbayItemDetails(ebayExtId);
          if (details) {
            const mergedImages =
              details.imageUrls.length >= (item.image_urls?.length ?? 0) &&
              details.imageUrls.length > 0
                ? details.imageUrls
                : item.image_urls;
            const mergedDescPlain =
              item.description_plain?.trim() || details.descriptionPlain || null;
            const mergedDescHtml =
              item.description_html?.trim() || details.descriptionHtml || null;
            const mergedBrand = item.brand || details.brand || null;
            const mergedSpecifics =
              Object.keys(details.itemSpecifics).length > 0
                ? { ...(item.item_specifics || {}), ...details.itemSpecifics }
                : item.item_specifics;

            item = {
              ...item,
              image_urls: mergedImages,
              description_plain: mergedDescPlain,
              description_html: mergedDescHtml,
              brand: mergedBrand,
              item_specifics: mergedSpecifics,
            };

            await supabase
              .from("inventory_items")
              .update({
                image_urls: mergedImages,
                description_plain: mergedDescPlain,
                description_html: mergedDescHtml,
                brand: mergedBrand,
                item_specifics: mergedSpecifics,
                updated_at: new Date().toISOString(),
              })
              .eq("id", item.id);
          }
        }
      }
    }

    if (!item) {
      const store = getDemoStore();
      item = store.items.find((i) => i.id === itemId) ?? null;
      if (item) {
        const ebayListing = store.listings.find(
          (l) => l.item_id === item!.id && l.marketplace === "ebay"
        );
        ebayPrice = Number(ebayListing?.listed_price ?? item.target_price);
        targetAccount = store.accounts.find(
          (a) => a.marketplace === marketplace
        );
      }
    }

    if (!item) continue;

    const baseDraft = await mapItemForMarketplace({
      item,
      ebayListedPrice: ebayPrice,
      targetMarketplace: marketplace,
      targetAccount,
    });

    const override = targetIds.length === 1 ? body.draft : undefined;
    const limits = MARKETPLACE_LIMITS[marketplace];
    const rawPrice = Math.max(
      Number(item.floor_price),
      override?.pricing?.suggestedPrice ?? baseDraft.pricing.suggestedPrice
    );
    const suggestedPrice = limits.wholeDollarOnly
      ? Math.max(limits.minPrice, Math.ceil(rawPrice))
      : roundCurrency(rawPrice);

    const structuredCategory =
      override?.structuredCategory ?? baseDraft.structuredCategory;

    const sanitized = sanitizeMarketplaceCopy({
      title: override?.mappedTitle?.trim() || baseDraft.mappedTitle,
      description:
        override?.descriptionPlain?.trim() || baseDraft.descriptionPlain,
      targetMarketplace: marketplace,
    });

    if (action === "create" && useLive && supabase) {
      const specsObj =
        item.item_specifics && typeof item.item_specifics === "object"
          ? (item.item_specifics as Record<string, unknown>)
          : {};
      const qtyAvail = Number(specsObj.quantity_available);
      const isMultiQty = Number.isFinite(qtyAvail) && qtyAvail > 1;

      if (item.status === "sold" && !isMultiQty) {
        if (targetIds.length === 1) {
          return NextResponse.json(
            {
              error: `Item "${item.sku}" is already marked SOLD — blocked to prevent a duplicate/out-of-stock listing and cancellation penalty.`,
              alreadyListed: true,
            },
            { status: 409, headers: CORS_HEADERS }
          );
        }
        skippedAlreadyListed += 1;
        continue;
      }

      const [existingListingRes, existingJobRes] = await Promise.all([
        supabase
          .from("marketplace_listings")
          .select("id, external_url, status")
          .eq("item_id", item.id)
          .eq("marketplace", marketplace)
          .in("status", isMultiQty ? ["active"] : ["active", "sold"])
          .maybeSingle(),
        supabase
          .from("channel_jobs")
          .select("id, status")
          .eq("item_id", item.id)
          .eq("marketplace", marketplace)
          .eq("action", "create")
          .in("status", ["pending", "processing", "needs_user_confirm"])
          .maybeSingle(),
      ]);

      if (existingListingRes.data) {
        const wasSold = existingListingRes.data.status === "sold";
        if (targetIds.length === 1) {
          return NextResponse.json(
            {
              error: wasSold
                ? `Already sold on ${marketplace.toUpperCase()} — blocked to prevent reposting a sold item.`
                : `Already listed on ${marketplace.toUpperCase()} — unlink it first if you intend to relist.`,
              alreadyListed: true,
            },
            { status: 409, headers: CORS_HEADERS }
          );
        }
        skippedAlreadyListed += 1;
        continue;
      }

      if (existingJobRes.data) {
        if (targetIds.length === 1) {
          return NextResponse.json(
            {
              error: `This item is already queued / in progress for ${marketplace.toUpperCase()}.`,
              alreadyQueued: true,
            },
            { status: 409, headers: CORS_HEADERS }
          );
        }
        skippedAlreadyQueued += 1;
        continue;
      }
    }

    if (action === "create" && !body.overrideCompliance) {
      const compliance = evaluateMarketplaceCompliance({
        item,
        targetMarketplace: marketplace,
        suggestedPrice,
        whenMade: override?.whenMade ?? baseDraft.whenMade,
        isSupply: override?.isSupply ?? baseDraft.isSupply,
        aiPolicyIssues: baseDraft.compliance?.issues?.filter((i) =>
          i.code.startsWith("AI_POLICY_")
        ),
      });

      if (!compliance.allowed) {
        if (marketplace !== "ebay") {
          const ch = marketplace as CrossListMarketplace;
          const primary = extractPrimaryPolicyBlock(compliance);
          if (primary) {
            const nextSpecs = applyPolicyBlockToSpecs(
              (item.item_specifics || {}) as Record<string, unknown>,
              ch,
              primary
            );
            if (supabase && isSupabaseConfigured()) {
              await supabase
                .from("inventory_items")
                .update({
                  item_specifics: nextSpecs,
                  updated_at: new Date().toISOString(),
                })
                .eq("id", item.id);
            } else {
              applyDemoMarketplacePolicyBlock({
                itemId: item.id,
                marketplace: ch,
                blocked: true,
                block: primary,
              });
            }
          }
        }

        const blockReasons = compliance.issues
          .filter((i) => i.severity === "block")
          .map((i) => `${i.rule}: ${i.detail}`)
          .join(" | ");
        if (targetIds.length === 1) {
          return NextResponse.json(
            {
              error: `Blocked by ${marketplace.toUpperCase()} policy — ${blockReasons}`,
              compliance,
            },
            { status: 422, headers: CORS_HEADERS }
          );
        }
        skippedPolicyBlocked += 1;
        continue;
      }
    } else if (action === "create" && body.overrideCompliance && marketplace !== "ebay") {
      const ch = marketplace as CrossListMarketplace;
      const nextSpecs = clearPolicyBlockInSpecs(
        (item.item_specifics || {}) as Record<string, unknown>,
        ch,
        true
      );
      item = {
        ...item,
        item_specifics: nextSpecs as Record<string, string | string[]>,
      };
      if (supabase && isSupabaseConfigured()) {
        await supabase
          .from("inventory_items")
          .update({
            item_specifics: nextSpecs,
            updated_at: new Date().toISOString(),
          })
          .eq("id", item.id);
      } else {
        applyDemoMarketplacePolicyBlock({
          itemId: item.id,
          marketplace: ch,
          blocked: false,
          addOverride: true,
        });
      }
    }

    const allItemPhotos = item.image_urls || [];
    let selectedImageUrls = allItemPhotos.slice(0, limits.maxPhotos);

    if (action === "create" && allItemPhotos.length > limits.maxPhotos) {
      const cachedRank = parseCachedPhotoRankOrder(
        item.item_specifics,
        allItemPhotos.length
      );
      const selection = await selectBestPhotosForChannel({
        imageUrls: allItemPhotos,
        maxPhotos: limits.maxPhotos,
        title: item.title,
        channel: marketplace,
        cachedRankOrder: cachedRank,
      });
      selectedImageUrls = selection.selectedUrls;

      if (!cachedRank && useLive && supabase) {
        const nextSpecifics = {
          ...(item.item_specifics || {}),
          photo_rank_order: serializePhotoRankOrder(selection.rankOrder),
        };
        await supabase
          .from("inventory_items")
          .update({
            item_specifics: nextSpecifics,
            updated_at: new Date().toISOString(),
          })
          .eq("id", item.id);
      }
    }

    const rawQtySpec = Number(
      (item.item_specifics as Record<string, unknown> | null | undefined)
        ?.quantity_available
    );
    const quantityAvailable =
      Number.isFinite(rawQtySpec) && rawQtySpec > 1
        ? Math.min(999, Math.floor(rawQtySpec))
        : 1;

    const jobPayload = {
      sku: item.sku,
      mappedTitle: sanitized.title,
      descriptionPlain: sanitized.description,
      brand: item.brand,
      condition: structuredCategory?.conditionLabel || item.condition,
      categoryPath: override?.categoryPath || baseDraft.categoryPath,
      structuredCategory,
      targetPrice: Math.ceil(Number(item.target_price)),
      suggestedPrice,
      weightOz: item.weight_oz ?? null,
      quantity: quantityAvailable,
      imageUrls: selectedImageUrls,
      requiresUserConfirm: marketplace === "facebook",
    };

    const nowIso = new Date().toISOString();

    if (useLive && supabase) {
      const { data, error } = await supabase
        .from("channel_jobs")
        .insert({
          item_id: item.id,
          marketplace,
          action,
          execution_mode: "extension",
          payload: jobPayload,
          status: "pending",
          attempts: 0,
        })
        .select("*")
        .single();

      if (!error && data) {
        queuedJobs.push({
          ...(data as ChannelJob),
          item_sku: item.sku,
          item_title: item.title,
        });
      }
    } else {
      const job = recordDemoJob({
        item_id: item.id,
        listing_id: null,
        marketplace,
        action,
        execution_mode: "extension",
        payload: jobPayload,
        status: "pending",
        attempts: 0,
        error_message: null,
        created_at: nowIso,
        started_at: null,
        completed_at: null,
        item_sku: item.sku,
        item_title: item.title,
      });
      queuedJobs.push(job);
    }
  }

  return NextResponse.json(
    {
      mode: useLive ? "live" : "demo",
      queuedCount: queuedJobs.length,
      skippedAlreadyListed,
      skippedAlreadyQueued,
      skippedPolicyBlocked,
      jobs: queuedJobs,
      message: `Queued ${queuedJobs.length} ${marketplace} job${queuedJobs.length === 1 ? "" : "s"} for the Chrome/Arc Companion Extension.`,
    },
    { headers: CORS_HEADERS }
  );
}

/**
 * PATCH /api/extension/jobs
 * Advances an extension job's status (`processing`, `needs_user_confirm`, `completed`, `failed`).
 * When marked `completed` for `action = 'create'`, records the active `marketplace_listings` row.
 */
export async function PATCH(request: Request) {
  let body: {
    jobId?: string;
    status?: JobStatusType;
    externalUrl?: string;
    externalListingId?: string;
    listedPrice?: number;
    shippingPrice?: number;
    mercariShippingStatus?: "prepaid_verified" | "free_or_own";
    mercariShippingDetail?: string;
    errorMessage?: string;
  };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return NextResponse.json(
      { error: "Invalid JSON payload" },
      { status: 400, headers: CORS_HEADERS }
    );
  }

  const {
    jobId,
    status,
    externalUrl,
    listedPrice,
    shippingPrice,
    mercariShippingStatus,
    mercariShippingDetail,
    errorMessage,
  } = body;
  if (!jobId || !status) {
    return NextResponse.json(
      { error: "jobId and status are required" },
      { status: 400, headers: CORS_HEADERS }
    );
  }

  const supabase = getSupabaseServerClient();
  const useLive = Boolean(supabase && isSupabaseConfigured());
  const nowIso = new Date().toISOString();

  if (useLive && supabase) {
    const { data: existingJob, error: fetchErr } = await supabase
      .from("channel_jobs")
      .select("*")
      .eq("id", jobId)
      .maybeSingle();

    if (fetchErr || !existingJob) {
      return NextResponse.json(
        { error: "Job not found" },
        { status: 404, headers: CORS_HEADERS }
      );
    }

    const job = existingJob as ChannelJob;
    let listingId = job.listing_id;

    const staleProcessingMs = 90_000;
    const startedAtMs = job.started_at ? Date.parse(job.started_at) : 0;
    const isStaleProcessing =
      job.status === "processing" &&
      (!startedAtMs || Date.now() - startedAtMs > staleProcessingMs);

    // 1. Atomic claim guard when a worker starts `processing` so two devices/alarms can NEVER double-post
    if (status === "processing") {
      if (job.action === "create") {
        const { data: activeExisting } = await supabase
          .from("marketplace_listings")
          .select("id")
          .eq("item_id", job.item_id)
          .eq("marketplace", job.marketplace)
          .eq("status", "active")
          .maybeSingle();

        if (activeExisting) {
          await supabase
            .from("channel_jobs")
            .update({
              status: "failed",
              completed_at: nowIso,
              error_message: `Already listed on ${job.marketplace.toUpperCase()} — prevented duplicate post.`,
            })
            .eq("id", jobId)
            .in("status", ["pending", "needs_user_confirm", "processing"]);

          return NextResponse.json(
            {
              error: `Already listed on ${job.marketplace.toUpperCase()} — prevented duplicate post.`,
              alreadyClaimed: true,
              alreadyListed: true,
            },
            { status: 409, headers: CORS_HEADERS }
          );
        }
      }

      const claimQuery = supabase
        .from("channel_jobs")
        .update({
          status: "processing",
          attempts: (job.attempts || 0) + 1,
          started_at: nowIso,
          error_message: null,
        })
        .eq("id", jobId);

      const filteredClaim = isStaleProcessing
        ? job.started_at
          ? claimQuery.eq("status", "processing").eq("started_at", job.started_at)
          : claimQuery.eq("status", "processing")
        : claimQuery.in("status", ["pending", "needs_user_confirm"]);

      const { data: claimed, error: claimErr } = await filteredClaim
        .select("*")
        .maybeSingle();

      if (claimErr) {
        return NextResponse.json(
          { error: claimErr.message },
          { status: 500, headers: CORS_HEADERS }
        );
      }

      if (!claimed) {
        return NextResponse.json(
          {
            error: "Job already claimed or completed by another worker.",
            alreadyClaimed: true,
          },
          { status: 409, headers: CORS_HEADERS }
        );
      }

      return NextResponse.json(
        { mode: "live", job: claimed },
        { headers: CORS_HEADERS }
      );
    }

    if (status === "completed" && job.action === "create") {
      const price = roundCurrency(
        Number(listedPrice ?? job.payload?.suggestedPrice ?? 0)
      );
      const fallbackExtId = `${job.marketplace}-${Date.now().toString().slice(-7)}`;
      const fallbackUrl =
        job.marketplace === "poshmark"
          ? `https://poshmark.com/listing/${fallbackExtId}`
          : job.marketplace === "mercari"
            ? `https://www.mercari.com/us/item/${fallbackExtId}/`
            : job.marketplace === "depop"
              ? "https://www.depop.com/sellinghub/selling/"
              : `https://www.facebook.com/marketplace/item/${fallbackExtId}/`;

      const cleanUrl = (externalUrl || "").trim();
      let resolvedExtId =
        (typeof body.externalListingId === "string" &&
          body.externalListingId.trim()) ||
        "";
      if (!resolvedExtId && cleanUrl) {
        if (job.marketplace === "poshmark") {
          const m = cleanUrl.match(/([0-9a-f]{24})(?:[/?#]|$)/i);
          if (m) resolvedExtId = m[1];
        } else if (job.marketplace === "mercari") {
          const m = cleanUrl.match(/(?:^|[^a-z0-9])(m\d{9,13})(?:$|[^a-z0-9])/i);
          if (m) resolvedExtId = m[1];
        } else if (job.marketplace === "depop") {
          const m = cleanUrl.match(/\/products\/(?:edit\/)?([a-z0-9_-]{3,})/i);
          if (m && !/^(create|new|drafts?)$/i.test(m[1])) resolvedExtId = m[1];
        } else if (job.marketplace === "facebook") {
          const m = cleanUrl.match(/\/item\/(\d{6,})/);
          if (m) resolvedExtId = m[1];
        }
      }

      let safeUrl = cleanUrl || fallbackUrl;
      if (
        job.marketplace === "depop" &&
        resolvedExtId &&
        !/^depop-\d+$/i.test(resolvedExtId)
      ) {
        safeUrl = `https://www.depop.com/products/${resolvedExtId}/`;
      }
      let safeExtId = resolvedExtId || fallbackExtId;

      // Cross-item URL/ID collision guard: never link this item to a Poshmark/Mercari listing owned by a different item
      if (resolvedExtId || cleanUrl) {
        const filters: string[] = [];
        if (resolvedExtId) filters.push(`external_listing_id.eq.${resolvedExtId}`);
        if (cleanUrl && /\/(?:listing|item|products)\//i.test(cleanUrl)) {
          filters.push(`external_url.eq.${cleanUrl}`);
        }
        if (filters.length > 0) {
          const { data: collision } = await supabase
            .from("marketplace_listings")
            .select("id, item_id")
            .eq("marketplace", job.marketplace)
            .neq("item_id", job.item_id)
            .or(filters.join(","))
            .limit(1)
            .maybeSingle();

          if (collision) {
            console.warn(
              `[extension/jobs PATCH] Blocked colliding ${job.marketplace} URL (${safeUrl}) already linked to item ${collision.item_id}`
            );
            safeUrl = fallbackUrl;
            safeExtId = fallbackExtId;
          }
        }
      }

      const isMercariDraftUrl =
        job.marketplace === "mercari" && /\/draft\b/i.test(safeUrl);

      const { data: listingRow } = await supabase
        .from("marketplace_listings")
        .upsert(
          {
            item_id: job.item_id,
            marketplace: job.marketplace,
            external_listing_id: safeExtId,
            external_url: safeUrl,
            listed_price: price,
            shipping_price: 0,
            status: isMercariDraftUrl ? "draft" : "active",
            views_count: 0,
            watchers_count: 0,
            impressions_count: 0,
            listed_at: nowIso,
            last_synced_at: nowIso,
          },
          { onConflict: "item_id,marketplace" }
        )
        .select("id")
        .single();

      listingId = listingRow?.id ?? listingId;
    } else if (
      status === "needs_user_confirm" &&
      job.action === "create" &&
      job.marketplace === "mercari" &&
      ((typeof errorMessage === "string" && /saved mercari draft/i.test(errorMessage)) ||
        (typeof externalUrl === "string" && /\/draft\b/i.test(externalUrl)))
    ) {
      // Mercari accounts capped at 100 active listings save cross-listed items to Drafts —
      // record a "draft" marketplace_listings row so anti-double-sell auto-delist deletes them when sold!
      const draftPrice = roundCurrency(
        Number(listedPrice ?? job.payload?.suggestedPrice ?? 0)
      );
      const draftUrl =
        typeof externalUrl === "string" && /mercari\.com/i.test(externalUrl.trim())
          ? externalUrl.trim()
          : "https://www.mercari.com/mypage/listings/active/";
      const { data: existingMc } = await supabase
        .from("marketplace_listings")
        .select("id, status")
        .eq("item_id", job.item_id)
        .eq("marketplace", "mercari")
        .maybeSingle();

      if (!existingMc || existingMc.status !== "active") {
        const { data: draftRow } = await supabase
          .from("marketplace_listings")
          .upsert(
            {
              item_id: job.item_id,
              marketplace: "mercari",
              external_listing_id: `mercari-draft-${Date.now().toString().slice(-7)}`,
              external_url: draftUrl,
              listed_price: draftPrice,
              shipping_price: 0,
              status: "draft",
              views_count: 0,
              watchers_count: 0,
              impressions_count: 0,
              listed_at: nowIso,
              last_synced_at: nowIso,
            },
            { onConflict: "item_id,marketplace" }
          )
          .select("id")
          .single();
        listingId = draftRow?.id ?? listingId;
      }
    } else if (status === "completed" && job.action === "delist") {
      const delistReason =
        typeof job.payload?.reason === "string" ? job.payload.reason : "";
      const delistExtId =
        typeof job.payload?.externalListingId === "string"
          ? job.payload.externalListingId.trim()
          : "";
      if (delistReason === "DUPLICATE_MERGE") {
        // Only end a listing row if its exact external_listing_id matches the duplicate we delisted
        // (never end the kept item's live listing on the same marketplace!)
        if (delistExtId) {
          await supabase
            .from("marketplace_listings")
            .update({ status: "ended", last_synced_at: nowIso })
            .eq("item_id", job.item_id)
            .eq("marketplace", job.marketplace)
            .eq("external_listing_id", delistExtId);
        }
      } else {
        await supabase
          .from("marketplace_listings")
          .update({ status: "ended", last_synced_at: nowIso })
          .eq("item_id", job.item_id)
          .eq("marketplace", job.marketplace);
      }
    }

    // Record Mercari prepaid verification whenever a Mercari create or fix_mercari_shipping job completes!
    const isMercariPrepaidCompletion =
      status === "completed" &&
      job.marketplace === "mercari" &&
      (job.action === "create" ||
        job.payload?.operation === "fix_mercari_shipping" ||
        mercariShippingStatus === "prepaid_verified");

    if (isMercariPrepaidCompletion) {
      const { data: invSpecRow } = await supabase
        .from("inventory_items")
        .select("item_specifics")
        .eq("id", job.item_id)
        .maybeSingle();
      const prevSpecs =
        invSpecRow?.item_specifics && typeof invSpecRow.item_specifics === "object"
          ? (invSpecRow.item_specifics as Record<string, unknown>)
          : {};
      const nextStatus = mercariShippingStatus || "prepaid_verified";
      const nextDetail =
        (typeof mercariShippingDetail === "string" && mercariShippingDetail.trim()) ||
        "Buyer pays · Mercari prepaid label";
      await supabase
        .from("inventory_items")
        .update({
          item_specifics: {
            ...prevSpecs,
            mercari_shipping_status: nextStatus,
            mercari_shipping_detail: nextDetail,
            mercari_shipping_checked_at: nowIso,
          },
          updated_at: nowIso,
        })
        .eq("id", job.item_id);

      if (typeof shippingPrice === "number" && Number.isFinite(shippingPrice) && shippingPrice > 0) {
        await supabase
          .from("marketplace_listings")
          .update({ shipping_price: roundCurrency(shippingPrice), last_synced_at: nowIso })
          .eq("item_id", job.item_id)
          .eq("marketplace", "mercari");
      }
    }

    const { data: updated, error: updateErr } = await supabase
      .from("channel_jobs")
      .update({
        status,
        listing_id: listingId,
        ...(status === "pending"
          ? { started_at: null, attempts: 0 }
          : {}),
        completed_at:
          status === "completed" || status === "failed" ? nowIso : null,
        error_message: errorMessage ?? null,
      })
      .eq("id", jobId)
      .select("*")
      .single();

    if (updateErr) {
      return NextResponse.json(
        { error: updateErr.message },
        { status: 500, headers: CORS_HEADERS }
      );
    }

    // Event-driven Pushover alert: immediately ping phone if an auto-delist fails or needs manual confirm!
    if (
      job.action === "delist" &&
      (status === "failed" || status === "needs_user_confirm")
    ) {
      const p = (job.payload || {}) as Record<string, unknown>;
      const skuLabel = String(p.sku || job.item_id.slice(0, 8));
      const titleLabel = String(p.title || "").slice(0, 80);
      const listingUrl =
        typeof p.externalUrl === "string" && /^https?:\/\//i.test(p.externalUrl)
          ? p.externalUrl
          : null;
      await sendPushoverAlert({
        title: `⚠ Delist Needs Action (${String(job.marketplace).toUpperCase()})`,
        message: `${skuLabel}${titleLabel ? ` · ${titleLabel}` : ""}\n${errorMessage || "Manual delete confirmation needed to prevent double-sell."}`,
        url: listingUrl,
        urlTitle: listingUrl ? `Open ${job.marketplace} listing` : undefined,
        priority: 1,
        dedupeKey: `delist-fail:${job.id}:${status}`,
      });
    }

    return NextResponse.json(
      { mode: "live", job: updated },
      { headers: CORS_HEADERS }
    );
  }

  const updated = updateDemoExtensionJob({
    jobId,
    status,
    externalUrl,
    listedPrice,
    errorMessage,
  });

  if (!updated) {
    return NextResponse.json(
      { error: "Extension job not found" },
      { status: 404, headers: CORS_HEADERS }
    );
  }

  return NextResponse.json(
    { mode: "demo", job: updated },
    { headers: CORS_HEADERS }
  );
}

/**
 * DELETE /api/extension/jobs?id=<jobId>
 * Cancels and removes a queued extension job (e.g., if the item was already listed).
 */
export async function DELETE(request: Request) {
  const { searchParams } = new URL(request.url);
  const cancelPendingDelists =
    searchParams.get("cancelPendingDelists") === "true";
  const jobId = searchParams.get("id")?.trim();

  const supabase = getSupabaseServerClient();
  const useLive = Boolean(supabase && isSupabaseConfigured());

  if (cancelPendingDelists) {
    if (useLive && supabase) {
      const { data, error } = await supabase
        .from("channel_jobs")
        .delete()
        .eq("action", "delist")
        .in("status", ["pending", "processing", "needs_user_confirm"])
        .select("id");
      if (error) {
        return NextResponse.json(
          { error: error.message },
          { status: 400, headers: CORS_HEADERS }
        );
      }
      return NextResponse.json(
        {
          mode: "live",
          cancelledCount: (data ?? []).length,
        },
        { headers: CORS_HEADERS }
      );
    }
    return NextResponse.json(
      { mode: "demo", cancelledCount: 0 },
      { headers: CORS_HEADERS }
    );
  }

  if (!jobId) {
    return NextResponse.json(
      { error: "Missing required id query parameter" },
      { status: 400, headers: CORS_HEADERS }
    );
  }

  if (useLive && supabase) {
    const { error } = await supabase
      .from("channel_jobs")
      .delete()
      .eq("id", jobId);
    if (error) {
      return NextResponse.json(
        { error: error.message },
        { status: 400, headers: CORS_HEADERS }
      );
    }
    return NextResponse.json(
      { mode: "live", deletedId: jobId },
      { headers: CORS_HEADERS }
    );
  }

  const store = getDemoStore();
  store.jobs = store.jobs.filter((j) => j.id !== jobId);
  return NextResponse.json(
    { mode: "demo", deletedId: jobId },
    { headers: CORS_HEADERS }
  );
}
