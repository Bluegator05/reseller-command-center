import { NextResponse } from "next/server";
import { sendPushoverAlert } from "@/lib/pushover";
import { getSupabaseServerClient, isSupabaseConfigured } from "@/lib/supabase";
import type { MarketplaceType } from "@/lib/types";

export const maxDuration = 60;

interface ScannedListingInput {
  externalListingId?: string | null;
  externalUrl?: string | null;
  title: string;
  description?: string | null;
  price?: number;
  sku?: string | null;
  imageUrl?: string | null;
  shippingMode?: "prepaid_verified" | "free_or_own" | null;
  shippingPrice?: number | null;
  shippingDetail?: string | null;
}

interface ImportListingsBody {
  // Mode A: Direct 1-item link (from CrossListDrawer or Extension review confirm)
  itemId?: string;
  marketplace: Exclude<MarketplaceType, "ebay">;
  externalUrl?: string | null;
  externalListingId?: string | null;
  listedPrice?: number;
  // Mode B: Bulk scan from Poshmark Closet / Mercari Active Listings / FB Selling page
  listings?: ScannedListingInput[];
  // Mode C: Import unmatched standalone marketplace listings as new inventory items (e.g. FB Local Only)
  action?: "import_standalone";
}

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
  "vguc",
  "size",
  "sz",
  "mens",
  "men",
  "womens",
  "women",
  "unisex",
  "vintage",
  "vtg",
  "lot",
  "of",
  "in",
  "on",
  "to",
  "by",
  "a",
  "an",
]);

function stripDepopSlugHash(raw: string): string {
  const trimmed = raw.trim();
  const m = trimmed.match(
    /^(.{6,}?)[-_ ]([a-f0-9]{4}|(?=[a-z0-9]*\d)(?=[a-z0-9]*[a-z])[a-z0-9]{4})$/i
  );
  if (m && !/^(19|20)\d{2}$/.test(m[2]) && !/^[2-6]xl$/i.test(m[2])) {
    return m[1].trim();
  }
  return trimmed;
}

function tokenizeTitle(raw: string): string[] {
  return stripDepopSlugHash(raw)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 2 && !STOPWORDS.has(t));
}

function scoreTitleMatch(
  scannedTitle: string,
  invTitle: string,
  invBrand: string | null,
  options?: { allowShortPrefixBoost?: boolean }
): number {
  const aTokens = tokenizeTitle(scannedTitle);
  const bTokens = tokenizeTitle(invTitle);
  if (aTokens.length === 0 || bTokens.length === 0) return 0;

  const setA = new Set(aTokens);
  const setB = new Set(bTokens);
  let intersection = 0;
  for (const tok of setA) {
    if (setB.has(tok)) intersection += 1;
  }
  if (intersection === 0) return 0;

  // Dice similarity + containment bonus (Poshmark & Depop titles/slugs are often shorter subsets of eBay titles)
  const dice = (2 * intersection) / (setA.size + setB.size);
  const containment = intersection / Math.min(setA.size, setB.size);
  const shortPrefixBoost =
    options?.allowShortPrefixBoost &&
    ((setA.size >= 3 && setA.size <= 6 && containment >= 0.75) ||
      (setA.size === 2 && containment === 1.0));
  let score = shortPrefixBoost
    ? dice * 0.4 + containment * 0.6
    : dice * 0.65 + containment * 0.35;

  if (
    invBrand &&
    invBrand.trim().length >= 2 &&
    scannedTitle.toLowerCase().includes(invBrand.trim().toLowerCase())
  ) {
    score = Math.min(1, score + 0.08);
  }

  return Math.round(score * 100) / 100;
}

function extractIdFromUrl(
  marketplace: string,
  url: string | null | undefined
): string | null {
  if (!url) return null;
  if (marketplace === "poshmark") {
    const m = url.match(/([0-9a-f]{24})(?:[/?#]|$)/i);
    if (m) return m[1];
  }
  if (marketplace === "mercari") {
    const m = url.match(/\/item\/(m\d+)/i);
    if (m) return m[1];
  }
  if (marketplace === "depop") {
    const m = url.match(/\/products\/(?:edit\/)?([a-z0-9_-]{3,})/i);
    if (m) return m[1];
  }
  if (marketplace === "facebook") {
    const m = url.match(/\/item\/(\d+)/i);
    if (m) return m[1];
  }
  return url.split("/").filter(Boolean).at(-1)?.slice(0, 64) || null;
}

/**
 * POST /api/extension/import-listings
 * Links already-cross-listed Poshmark, Mercari, Depop, Etsy, or Facebook Marketplace listings
 * into Supabase `marketplace_listings` — either via bulk page scan matching or
 * direct 1-item URL linking.
 */
export async function POST(request: Request) {
  let body: ImportListingsBody;
  try {
    body = (await request.json()) as ImportListingsBody;
  } catch {
    return NextResponse.json({ error: "Invalid JSON payload" }, { status: 400 });
  }

  const marketplace = body.marketplace;
  if (!["poshmark", "mercari", "depop", "facebook", "etsy"].includes(marketplace)) {
    return NextResponse.json(
      { error: "Unsupported marketplace" },
      { status: 400 }
    );
  }

  const supabase = getSupabaseServerClient();
  if (!supabase || !isSupabaseConfigured()) {
    return NextResponse.json(
      { error: "Supabase must be connected to import existing listings" },
      { status: 400 }
    );
  }

  const nowIso = new Date().toISOString();

  // Mode A: Direct 1-item link
  if (body.itemId) {
    const extId =
      body.externalListingId?.trim() ||
      extractIdFromUrl(marketplace, body.externalUrl) ||
      `${marketplace}-${Date.now()}`;
    const price = Number(body.listedPrice) || 0;

    const { error } = await supabase.from("marketplace_listings").upsert(
      {
        item_id: body.itemId,
        marketplace,
        external_listing_id: extId,
        external_url: body.externalUrl?.trim() || null,
        listed_price: price > 0 ? price : 0,
        shipping_price: 0,
        status: "active",
        listed_at: nowIso,
        last_synced_at: nowIso,
      },
      { onConflict: "item_id,marketplace" }
    );

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }

    // Clear any stale pending create jobs for this already-listed item+marketplace
    await supabase
      .from("channel_jobs")
      .delete()
      .eq("item_id", body.itemId)
      .eq("marketplace", marketplace)
      .eq("action", "create")
      .in("status", ["pending", "processing", "needs_user_confirm"]);

    return NextResponse.json({
      mode: "direct_link",
      linked: true,
      itemId: body.itemId,
      marketplace,
      externalListingId: extId,
    });
  }

  // Mode C: Import unmatched standalone listings (e.g. Facebook-Local-Only items not on eBay)
  if (body.action === "import_standalone") {
    const incoming = Array.isArray(body.listings) ? body.listings : [];
    if (incoming.length === 0) {
      return NextResponse.json(
        { error: "Provide at least one listing to import." },
        { status: 400 }
      );
    }

    // Load existing listings on this marketplace to avoid duplicates
    const { data: existingMktRows } = await supabase
      .from("marketplace_listings")
      .select("external_listing_id, item_id, inventory_items(title)")
      .eq("marketplace", marketplace)
      .in("status", ["active", "draft"]);

    const existingExtIds = new Set<string>();
    const existingTitleKeys = new Set<string>();
    for (const r of existingMktRows ?? []) {
      const rec = r as {
        external_listing_id?: string | null;
        inventory_items?:
          | { title?: string | null }
          | Array<{ title?: string | null }>
          | null;
      };
      if (rec.external_listing_id) {
        existingExtIds.add(rec.external_listing_id.trim());
      }
      const inv = Array.isArray(rec.inventory_items)
        ? rec.inventory_items[0]
        : rec.inventory_items;
      if (inv?.title) {
        existingTitleKeys.add(
          inv.title.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()
        );
      }
    }

    const imported: Array<{ id: string; sku: string; title: string; price: number }> = [];
    let skippedCount = 0;

    for (const raw of incoming) {
      const cleanTitle = (raw.title || "").trim();
      if (cleanTitle.length < 3) continue;

      const extId =
        raw.externalListingId?.trim() ||
        extractIdFromUrl(marketplace, raw.externalUrl) ||
        `${marketplace}-${Math.random().toString(36).slice(2, 10)}`;
      const titleKey = cleanTitle
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, " ")
        .trim();

      if (existingExtIds.has(extId) || existingTitleKeys.has(titleKey)) {
        skippedCount += 1;
        continue;
      }

      const price = Math.max(0, Number(raw.price) || 0);
      const floorPrice =
        price > 0 ? Math.max(1, Math.round(price * 0.7)) : 0;
      const skuPrefix = marketplace === "facebook" ? "FB" : marketplace.slice(0, 3).toUpperCase();
      const shortToken =
        extId.replace(/[^a-zA-Z0-9]/g, "").slice(-6).toUpperCase() ||
        Math.random().toString(36).slice(2, 8).toUpperCase();
      const sku = `${skuPrefix}-${shortToken}-${Math.random().toString(36).slice(2, 5).toUpperCase()}`;
      const imageUrl =
        typeof raw.imageUrl === "string" && raw.imageUrl.trim().startsWith("http")
          ? raw.imageUrl.trim()
          : null;

      const isFb = marketplace === "facebook";
      const { data: created, error: insErr } = await supabase
        .from("inventory_items")
        .insert({
          sku,
          title: cleanTitle,
          condition: "Used",
          cogs: 0,
          prep_cost: 0,
          target_price: price,
          floor_price: floorPrice,
          image_urls: imageUrl ? [imageUrl] : [],
          source_type: "thrift",
          tax_category: "inventory_cogs",
          status: "active",
          acquired_at: nowIso,
          updated_at: nowIso,
          item_specifics: isFb
            ? {
                fb_local_only: "true",
                fulfillment_type: "local_pickup",
                imported_from: "facebook",
              }
            : { imported_from: marketplace },
        })
        .select("id, sku, title")
        .single();

      if (insErr || !created) {
        continue;
      }

      await supabase.from("marketplace_listings").upsert(
        {
          item_id: created.id,
          marketplace,
          external_listing_id: extId,
          external_url: raw.externalUrl?.trim() || null,
          listed_price: price,
          shipping_price: 0,
          status: "active",
          listed_at: nowIso,
          last_synced_at: nowIso,
        },
        { onConflict: "item_id,marketplace" }
      );

      existingExtIds.add(extId);
      existingTitleKeys.add(titleKey);
      imported.push({
        id: created.id as string,
        sku: created.sku as string,
        title: created.title as string,
        price,
      });
    }

    return NextResponse.json({
      mode: "import_standalone",
      marketplace,
      importedCount: imported.length,
      skippedCount,
      imported,
    });
  }

  // Mode B: Bulk scan matching from Mac Mini Chrome Extension
  const scanned = Array.isArray(body.listings) ? body.listings : [];
  if (scanned.length === 0) {
    return NextResponse.json(
      { error: "No active listings were found on the current page." },
      { status: 400 }
    );
  }

  // Load all active/draft inventory items (paginated past 1,000-row cap)
  const inventory: Array<{
    id: string;
    sku: string;
    title: string;
    brand: string | null;
    target_price: number;
  }> = [];

  for (let from = 0; from < 5000; from += 1000) {
    const { data: page, error } = await supabase
      .from("inventory_items")
      .select("id, sku, title, brand, target_price")
      .in("status", ["active", "draft"])
      .range(from, from + 999);
    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }
    const rows = (page ?? []) as typeof inventory;
    inventory.push(...rows);
    if (rows.length < 1000) break;
  }

  // Also check existing listings already linked on this marketplace (including placeholder URLs that need direct links!)
  const { data: existingChannelRows } = await supabase
    .from("marketplace_listings")
    .select("item_id, external_listing_id, external_url, listed_price")
    .eq("marketplace", marketplace)
    .in("status", ["active", "draft"]);

  const isPlaceholderChannelUrl = (
    mkt: string,
    url: string | null | undefined,
    extId: string | null | undefined
  ): boolean => {
    const u = (url || "").trim().toLowerCase();
    const id = (extId || "").trim();
    if (!u) return true;
    if (/^(?:poshmark|mercari|depop|facebook)-\d+$/i.test(id)) return true;
    if (mkt === "depop") {
      if (!u.includes("depop.com")) return true;
      if (
        u.includes("/sellinghub") ||
        u.includes("/products/create") ||
        u.includes("/products/new") ||
        u.includes("/products/drafts") ||
        !/\/products\/[a-z0-9_-]{4,}/i.test(u)
      ) {
        return true;
      }
    }
    return false;
  };

  const existingByExtId = new Map<string, string>();
  const existingChannelByItemId = new Map<
    string,
    { external_listing_id: string | null; external_url: string | null; listed_price: number }
  >();
  const needsDirectUrlItemIds = new Set<string>();

  for (const r of existingChannelRows ?? []) {
    const rec = r as {
      item_id: string;
      external_listing_id?: string | null;
      external_url?: string | null;
      listed_price?: number | null;
    };
    const extTrim = (rec.external_listing_id || "").trim();
    const isSynthetic = /^(?:poshmark|mercari|depop|facebook)-\d+$/i.test(extTrim);
    if (extTrim && !isSynthetic) {
      existingByExtId.set(extTrim, rec.item_id);
    }
    existingChannelByItemId.set(rec.item_id, {
      external_listing_id: rec.external_listing_id ?? null,
      external_url: rec.external_url ?? null,
      listed_price: Number(rec.listed_price ?? 0) || 0,
    });
    if (isPlaceholderChannelUrl(marketplace, rec.external_url, rec.external_listing_id)) {
      needsDirectUrlItemIds.add(rec.item_id);
    }
  }
  const invById = new Map(inventory.map((i) => [i.id, i]));

  const autoLinkedRows: Array<Record<string, unknown>> = [];
  const autoLinkedSummary: Array<{
    sku: string;
    title: string;
    confidence: number;
    price: number;
  }> = [];
  const reviewMatches: Array<{
    scannedTitle: string;
    scannedPrice: number;
    externalUrl: string | null;
    externalListingId: string | null;
    imageUrl: string | null;
    candidateItemId: string;
    candidateSku: string;
    candidateTitle: string;
    confidence: number;
  }> = [];
  const unmatchedListings: Array<{
    title: string;
    price: number;
    externalUrl: string | null;
    externalListingId: string;
    imageUrl: string | null;
  }> = [];
  let unmatchedCount = 0;

  const usedItemIds = new Set<string>();

  type PreparedScanned = {
    raw: ScannedListingInput;
    cleanTitle: string;
    firstDescLine: string;
    fullDescLower: string;
    slugTitle: string;
    extId: string;
    externalUrl: string | null;
    scannedPrice: number;
    scannedSkuLower: string;
    imageUrl: string | null;
  };

  const prepared: PreparedScanned[] = [];
  for (const item of scanned) {
    const cleanTitle = (item.title || "").trim();
    const rawDesc = typeof item.description === "string" ? item.description.trim() : "";
    const firstDescLine =
      rawDesc
        .split(/\r?\n/)
        .map((s) => s.trim())
        .find((s) => s.length >= 4) || "";
    const effectiveTitle = cleanTitle || firstDescLine;
    if (!effectiveTitle) continue;

    const extId =
      item.externalListingId?.trim() ||
      extractIdFromUrl(marketplace, item.externalUrl) ||
      `${marketplace}-${Math.random().toString(36).slice(2, 10)}`;
    const imageUrl =
      typeof item.imageUrl === "string" && item.imageUrl.trim().startsWith("http")
        ? item.imageUrl.trim()
        : null;

    let slugTitle = "";
    if (marketplace === "depop" && extId && !/^depop-\d+$/i.test(extId)) {
      // Strip leading "<handle>-" prefix if present (handles like cb5starsales-nike-tee-f4e9)
      const withoutHash = stripDepopSlugHash(extId);
      const parts = withoutHash.split("-");
      const withoutHandle = parts.length >= 4 ? parts.slice(1).join(" ") : withoutHash.replace(/[-_]+/g, " ");
      slugTitle = withoutHandle.replace(/\s+/g, " ").trim();
    }

    const rawUrl = item.externalUrl?.trim() || null;
    const normalizedUrl =
      marketplace === "depop" && extId && !/^depop-\d+$/i.test(extId) && !/^(create|new|drafts?)$/i.test(extId)
        ? `https://www.depop.com/products/${extId}/`
        : rawUrl;

    prepared.push({
      raw: item,
      cleanTitle: effectiveTitle,
      firstDescLine,
      fullDescLower: rawDesc.toLowerCase(),
      slugTitle,
      extId,
      externalUrl: normalizedUrl,
      scannedPrice: Number(item.price) || 0,
      scannedSkuLower: (item.sku || "").trim().toLowerCase(),
      imageUrl,
    });
  }

  const scoreCandidate = (
    p: PreparedScanned,
    inv: (typeof inventory)[number]
  ): { titleScore: number; effectiveScore: number; exact: boolean } => {
    const invSkuLower = inv.sku.trim().toLowerCase();
    const titleLower = p.cleanTitle.toLowerCase();
    if (
      (p.scannedSkuLower && p.scannedSkuLower === invSkuLower) ||
      (invSkuLower.length >= 6 &&
        !invSkuLower.startsWith("ebay-") &&
        (titleLower.includes(invSkuLower) || p.fullDescLower.includes(invSkuLower)))
    ) {
      return { titleScore: 1.0, effectiveScore: 1.0, exact: true };
    }

    const isDepop = marketplace === "depop";
    const s1 = scoreTitleMatch(p.cleanTitle, inv.title, inv.brand, {
      allowShortPrefixBoost: isDepop,
    });
    const s2 = p.firstDescLine
      ? scoreTitleMatch(p.firstDescLine, inv.title, inv.brand, {
          allowShortPrefixBoost: isDepop,
        })
      : 0;
    const s3 = p.slugTitle
      ? scoreTitleMatch(p.slugTitle, inv.title, inv.brand, {
          allowShortPrefixBoost: true,
        })
      : 0;
    const titleScore = Math.max(s1, s2, s3);
    if (titleScore < 0.28) {
      return { titleScore, effectiveScore: titleScore, exact: false };
    }

    let effective = titleScore;
    const existingRow = existingChannelByItemId.get(inv.id);
    const refPrice = Number(existingRow?.listed_price || inv.target_price || 0);
    const priceDiff =
      p.scannedPrice > 0 && refPrice > 0 ? Math.abs(p.scannedPrice - refPrice) : Infinity;

    if (needsDirectUrlItemIds.has(inv.id)) {
      // Strong signal: this inventory item ALREADY has a Depop listing missing its real direct URL!
      effective += 0.1;
      if (priceDiff <= 0.5) {
        effective += 0.22;
      } else if (priceDiff <= 2.0) {
        effective += 0.08;
      }
    } else if (priceDiff <= 0.5) {
      effective += 0.07;
    }

    return {
      titleScore,
      effectiveScore: Math.min(1, Math.round(effective * 100) / 100),
      exact: false,
    };
  };

  const mercariShippingUpdates: Array<{
    itemId: string;
    status: "prepaid_verified" | "free_or_own";
    detail: string;
  }> = [];

  const linkScannedToInv = (
    p: PreparedScanned,
    inv: (typeof inventory)[number],
    confidence: number
  ) => {
    usedItemIds.add(inv.id);
    const existingRow = existingChannelByItemId.get(inv.id);
    const price =
      p.scannedPrice > 0
        ? p.scannedPrice
        : Number(existingRow?.listed_price || inv.target_price || 0) || 0;
    // Never overwrite an already-valid direct URL with a blank or placeholder URL
    const finalUrl =
      p.externalUrl && !isPlaceholderChannelUrl(marketplace, p.externalUrl, p.extId)
        ? p.externalUrl
        : existingRow?.external_url || p.externalUrl;

    const rawShipPrice = Number(p.raw.shippingPrice);
    const resolvedShipPrice =
      Number.isFinite(rawShipPrice) && rawShipPrice >= 0 ? rawShipPrice : 0;

    if (
      marketplace === "mercari" &&
      (p.raw.shippingMode === "prepaid_verified" || p.raw.shippingMode === "free_or_own")
    ) {
      mercariShippingUpdates.push({
        itemId: inv.id,
        status: p.raw.shippingMode,
        detail:
          (typeof p.raw.shippingDetail === "string" && p.raw.shippingDetail.trim()) ||
          (p.raw.shippingMode === "free_or_own"
            ? "Free shipping / Ship on your own"
            : resolvedShipPrice > 0
              ? `Buyer pays · $${resolvedShipPrice.toFixed(2)}`
              : "Buyer pays · Mercari prepaid label"),
      });
    }

    autoLinkedRows.push({
      item_id: inv.id,
      marketplace,
      external_listing_id: p.extId,
      external_url: finalUrl,
      listed_price: price,
      shipping_price: resolvedShipPrice,
      status: "active",
      listed_at: nowIso,
      last_synced_at: nowIso,
    });
    autoLinkedSummary.push({
      sku: inv.sku,
      title: inv.title,
      confidence,
      price,
    });
  };

  const claimedScannedIdx = new Set<number>();

  // Pass 1: Pre-linked external_listing_id and exact SKU matches claim their inventory rows first
  prepared.forEach((p, idx) => {
    const preLinkedItemId = existingByExtId.get(p.extId);
    if (preLinkedItemId && !usedItemIds.has(preLinkedItemId)) {
      const found = invById.get(preLinkedItemId);
      if (found) {
        claimedScannedIdx.add(idx);
        linkScannedToInv(p, found, 1.0);
        return;
      }
    }
    for (const inv of inventory) {
      if (usedItemIds.has(inv.id)) continue;
      const scored = scoreCandidate(p, inv);
      if (scored.exact) {
        claimedScannedIdx.add(idx);
        linkScannedToInv(p, inv, 1.0);
        break;
      }
    }
  });

  // Pass 1.5: Dedicated backfill for items ALREADY active on this channel that only have a placeholder URL!
  // Running this before general inventory Pass 2 guarantees unlisted eBay items never steal a Depop URL
  // from an inventory item we already know is live on Depop.
  if (needsDirectUrlItemIds.size > 0) {
    const placeholderInventory = inventory.filter(
      (inv) => needsDirectUrlItemIds.has(inv.id) && !usedItemIds.has(inv.id)
    );
    const backfillPairs: Array<{
      idx: number;
      p: PreparedScanned;
      inv: (typeof inventory)[number];
      titleScore: number;
      effectiveScore: number;
      exactPrice: boolean;
    }> = [];

    prepared.forEach((p, idx) => {
      if (claimedScannedIdx.has(idx)) return;
      for (const inv of placeholderInventory) {
        const s = scoreCandidate(p, inv);
        const existingRow = existingChannelByItemId.get(inv.id);
        const refPrice = Number(existingRow?.listed_price || inv.target_price || 0);
        const exactPrice =
          p.scannedPrice > 0 && refPrice > 0 && Math.abs(p.scannedPrice - refPrice) <= 0.5;
        if (
          (s.effectiveScore >= 0.55 && s.titleScore >= 0.32) ||
          (exactPrice && s.titleScore >= 0.28)
        ) {
          backfillPairs.push({
            idx,
            p,
            inv,
            titleScore: s.titleScore,
            effectiveScore: s.effectiveScore,
            exactPrice,
          });
        }
      }
    });

    backfillPairs.sort(
      (a, b) =>
        b.effectiveScore - a.effectiveScore ||
        b.titleScore - a.titleScore ||
        Number(b.exactPrice) - Number(a.exactPrice)
    );

    for (const pair of backfillPairs) {
      if (claimedScannedIdx.has(pair.idx) || usedItemIds.has(pair.inv.id)) continue;
      claimedScannedIdx.add(pair.idx);
      linkScannedToInv(pair.p, pair.inv, pair.effectiveScore);
    }
  }

  // Pass 2: Best-first fuzzy + price matching against remaining inventory
  // Compute best candidate for each unclaimed scanned listing, then assign highest-confidence pairs first
  const scoredCandidates: Array<{
    idx: number;
    p: PreparedScanned;
    bestInv: (typeof inventory)[number] | null;
    titleScore: number;
    effectiveScore: number;
  }> = [];

  prepared.forEach((p, idx) => {
    if (claimedScannedIdx.has(idx)) return;
    let bestInv: (typeof inventory)[number] | null = null;
    let bestTitleScore = 0;
    let bestEffective = 0;
    for (const inv of inventory) {
      if (usedItemIds.has(inv.id)) continue;
      const s = scoreCandidate(p, inv);
      if (
        s.effectiveScore > bestEffective ||
        (s.effectiveScore === bestEffective && s.titleScore > bestTitleScore)
      ) {
        bestEffective = s.effectiveScore;
        bestTitleScore = s.titleScore;
        bestInv = inv;
      }
    }
    scoredCandidates.push({
      idx,
      p,
      bestInv,
      titleScore: bestTitleScore,
      effectiveScore: bestEffective,
    });
  });

  scoredCandidates.sort(
    (a, b) => b.effectiveScore - a.effectiveScore || b.titleScore - a.titleScore
  );

  for (const entry of scoredCandidates) {
    const { p } = entry;
    let bestInv = entry.bestInv;
    let titleScore = entry.titleScore;
    let effectiveScore = entry.effectiveScore;

    // Recompute best remaining unused inventory item if our initial top choice was already claimed
    if (bestInv && usedItemIds.has(bestInv.id)) {
      bestInv = null;
      titleScore = 0;
      effectiveScore = 0;
      for (const inv of inventory) {
        if (usedItemIds.has(inv.id)) continue;
        const s = scoreCandidate(p, inv);
        if (
          s.effectiveScore > effectiveScore ||
          (s.effectiveScore === effectiveScore && s.titleScore > titleScore)
        ) {
          effectiveScore = s.effectiveScore;
          titleScore = s.titleScore;
          bestInv = inv;
        }
      }
    }

    const price =
      p.scannedPrice > 0 ? p.scannedPrice : Number(bestInv?.target_price ?? 0) || 0;
    const isPlaceholderBackfill = Boolean(bestInv && needsDirectUrlItemIds.has(bestInv.id));
    const shouldAutoLink = Boolean(
      bestInv &&
        ((effectiveScore >= 0.65 && titleScore >= 0.42) ||
          (isPlaceholderBackfill && effectiveScore >= 0.55 && titleScore >= 0.32))
    );

    if (shouldAutoLink && bestInv) {
      claimedScannedIdx.add(entry.idx);
      linkScannedToInv(p, bestInv, effectiveScore);
    } else if (bestInv && effectiveScore >= 0.38) {
      reviewMatches.push({
        scannedTitle: p.cleanTitle,
        scannedPrice: price,
        externalUrl: p.externalUrl,
        externalListingId: p.extId,
        imageUrl: p.imageUrl,
        candidateItemId: bestInv.id,
        candidateSku: bestInv.sku,
        candidateTitle: bestInv.title,
        confidence: effectiveScore,
      });
    } else {
      unmatchedCount += 1;
      if (unmatchedListings.length < 50) {
        unmatchedListings.push({
          title: p.cleanTitle,
          price,
          externalUrl: p.externalUrl,
          externalListingId: p.extId,
          imageUrl: p.imageUrl,
        });
      }
    }
  }

  // Batch upsert all high-confidence matches into marketplace_listings
  for (let i = 0; i < autoLinkedRows.length; i += 100) {
    const chunk = autoLinkedRows.slice(i, i + 100);
    const { error: upsertErr } = await supabase
      .from("marketplace_listings")
      .upsert(chunk, { onConflict: "item_id,marketplace" });
    if (upsertErr) {
      return NextResponse.json({ error: upsertErr.message }, { status: 500 });
    }
  }

  // Clear any pending create jobs for items we just confirmed are already listed
  const linkedItemIds = Array.from(usedItemIds);
  for (let i = 0; i < linkedItemIds.length; i += 100) {
    const idChunk = linkedItemIds.slice(i, i + 100);
    await supabase
      .from("channel_jobs")
      .delete()
      .in("item_id", idChunk)
      .eq("marketplace", marketplace)
      .eq("action", "create")
      .in("status", ["pending", "processing", "needs_user_confirm"]);
  }

  // ANTI-DOUBLE-SELL ZOMBIE LISTING DETECTOR:
  // Check unclaimed live listings from this closet/shop scan against items ALREADY SOLD
  // on another channel (e.g. eBay) in the past 60 days. If a sold-out item is still live
  // on Poshmark/Mercari/Depop/Facebook, immediately queue an urgent delist job!
  const zombieDelists: Array<{
    sku: string;
    title: string;
    soldOn: string;
    externalUrl: string | null;
  }> = [];
  const unclaimedScanned = prepared.filter((_, idx) => !claimedScannedIdx.has(idx));

  const staleSoldCleared: Array<{ sku: string; title: string }> = [];

  if (unclaimedScanned.length > 0 || prepared.length >= 5) {
    const oneYearAgoIso = new Date(Date.now() - 365 * 24 * 60 * 60 * 1000).toISOString();
    // Check ALL-TIME (365d) sold items across ALL marketplaces (including same-channel!)
    // so an accidentally re-posted duplicate on the same marketplace is also caught & delisted.
    const { data: recentSoldOrders } = await supabase
      .from("sales_orders")
      .select("item_id, marketplace, external_order_id, inventory_items(id, sku, title, brand, status, item_specifics)")
      .gte("sold_at", oneYearAgoIso)
      .not("fulfillment_status", "in", "(unpaid,returned)")
      .order("sold_at", { ascending: false })
      .limit(1000);

    const soldCandidates = new Map<
      string,
      {
        id: string;
        sku: string;
        title: string;
        brand: string | null;
        soldOn: string;
        orderId: string;
      }
    >();
    for (const r of recentSoldOrders ?? []) {
      const invRaw = r.inventory_items as
        | { id?: string; sku?: string; title?: string; brand?: string | null; status?: string; item_specifics?: Record<string, unknown> | null }
        | Array<{ id?: string; sku?: string; title?: string; brand?: string | null; status?: string; item_specifics?: Record<string, unknown> | null }>
        | null;
      const inv = Array.isArray(invRaw) ? invRaw[0] : invRaw;
      const iid = String(inv?.id || r.item_id || "");
      // Strictly protect multi-quantity items (quantity_available > 1) and active items!
      const specs =
        inv?.item_specifics && typeof inv.item_specifics === "object"
          ? inv.item_specifics
          : {};
      const qtyAvail = Number(specs.quantity_available);
      if (Number.isFinite(qtyAvail) && qtyAvail > 1) continue;
      if (!iid || inv?.status !== "sold" || soldCandidates.has(iid)) continue;
      soldCandidates.set(iid, {
        id: iid,
        sku: String(inv.sku || "").trim(),
        title: String(inv.title || "").trim(),
        brand: inv.brand ?? null,
        soldOn: String(r.marketplace || "other"),
        orderId: String(r.external_order_id || ""),
      });
    }

    const soldIds = Array.from(soldCandidates.keys());
    if (soldIds.length > 0) {
      // Exclude any sold item that still has an active eBay listing (extra multi-qty safety)
      const [{ data: activeEbayForSold }, { data: existingMktForSold }, { data: existingDelistJobs }] =
        await Promise.all([
          supabase
            .from("marketplace_listings")
            .select("item_id")
            .eq("marketplace", "ebay")
            .eq("status", "active")
            .in("item_id", soldIds.slice(0, 300)),
          supabase
            .from("marketplace_listings")
            .select("id, item_id, external_listing_id, status")
            .eq("marketplace", marketplace)
            .in("item_id", soldIds.slice(0, 300)),
          supabase
            .from("channel_jobs")
            .select("item_id, status, started_at")
            .eq("marketplace", marketplace)
            .eq("action", "delist")
            .in("status", ["pending", "processing"])
            .in("item_id", soldIds.slice(0, 300)),
        ]);

      const stillActiveOnEbay = new Set(
        (activeEbayForSold ?? []).map((r) => String(r.item_id || ""))
      );
      const fifteenMinAgoMs = Date.now() - 15 * 60 * 1000;
      const alreadyHasDelist = new Set(
        (existingDelistJobs ?? [])
          .filter(
            (r) =>
              r.status === "pending" ||
              (r.status === "processing" &&
                r.started_at &&
                Date.parse(String(r.started_at)) > fifteenMinAgoMs)
          )
          .map((r) => String(r.item_id || ""))
      );
      const soldByExtId = new Map<string, string>();
      for (const r of existingMktForSold ?? []) {
        const ext = String(r.external_listing_id || "").trim();
        if (ext && !/^(?:poshmark|mercari|depop|facebook)-\d+$/i.test(ext)) {
          soldByExtId.set(ext, String(r.item_id));
        }
      }

      const eligibleSoldList = Array.from(soldCandidates.values()).filter(
        (s) => !stillActiveOnEbay.has(s.id)
      );
      const claimedSoldIds = new Set<string>();
      const zombieExtIds = new Set<string>();

      for (const p of unclaimedScanned) {
        if (zombieDelists.length >= 15) break;

        let matchedSold: (typeof eligibleSoldList)[number] | null = null;
        const byExtId = soldByExtId.get(p.extId);
        if (byExtId && !claimedSoldIds.has(byExtId) && !stillActiveOnEbay.has(byExtId)) {
          matchedSold = soldCandidates.get(byExtId) || null;
        }

        if (!matchedSold) {
          let bestScore = 0;
          for (const s of eligibleSoldList) {
            if (claimedSoldIds.has(s.id)) continue;
            const invSkuLower = s.sku.toLowerCase();
            if (
              (p.scannedSkuLower && p.scannedSkuLower === invSkuLower) ||
              (invSkuLower.length >= 6 &&
                !invSkuLower.startsWith("ebay-") &&
                (p.cleanTitle.toLowerCase().includes(invSkuLower) ||
                  p.fullDescLower.includes(invSkuLower)))
            ) {
              matchedSold = s;
              bestScore = 1.0;
              break;
            }
            const t1 = scoreTitleMatch(p.cleanTitle, s.title, s.brand, {
              allowShortPrefixBoost: marketplace === "depop",
            });
            const t2 = p.firstDescLine
              ? scoreTitleMatch(p.firstDescLine, s.title, s.brand, {
                  allowShortPrefixBoost: marketplace === "depop",
                })
              : 0;
            const sc = Math.max(t1, t2);
            if (sc > bestScore) {
              bestScore = sc;
              matchedSold = s;
            }
          }
          if (bestScore < 0.78) {
            matchedSold = null;
          }
        }

        if (!matchedSold) continue;
        claimedSoldIds.add(matchedSold.id);
        zombieExtIds.add(p.extId);

        // Upsert the live zombie listing URL so the delist worker knows the exact listing to delete
        const { data: upsertedListing } = await supabase
          .from("marketplace_listings")
          .upsert(
            {
              item_id: matchedSold.id,
              marketplace,
              external_listing_id: p.extId,
              external_url: p.externalUrl,
              listed_price: p.scannedPrice,
              shipping_price: 0,
              status: "active",
              listed_at: nowIso,
              last_synced_at: nowIso,
            },
            { onConflict: "item_id,marketplace" }
          )
          .select("id")
          .single();

        if (!alreadyHasDelist.has(matchedSold.id)) {
          await supabase.from("channel_jobs").insert({
            item_id: matchedSold.id,
            listing_id: upsertedListing?.id ?? null,
            marketplace,
            action: "delist",
            execution_mode: marketplace === "etsy" ? "api" : "extension",
            payload: {
              sku: matchedSold.sku,
              title: matchedSold.title,
              externalListingId: p.extId,
              externalUrl: p.externalUrl,
              reason: `ALREADY_SOLD_ON_${matchedSold.soldOn.toUpperCase()}`,
              soldOrderId: matchedSold.orderId,
            },
            status: "pending",
            attempts: 0,
          });
          alreadyHasDelist.add(matchedSold.id);
          zombieDelists.push({
            sku: matchedSold.sku,
            title: matchedSold.title,
            soldOn: matchedSold.soldOn,
            externalUrl: p.externalUrl,
          });
        }
      }

      if (zombieExtIds.size > 0) {
        // Remove detected zombies from reviewMatches & unmatchedListings so user doesn't accidentally link them as active
        for (let i = reviewMatches.length - 1; i >= 0; i--) {
          if (
            reviewMatches[i].externalListingId &&
            zombieExtIds.has(reviewMatches[i].externalListingId!)
          ) {
            reviewMatches.splice(i, 1);
          }
        }
        for (let i = unmatchedListings.length - 1; i >= 0; i--) {
          if (zombieExtIds.has(unmatchedListings[i].externalListingId)) {
            unmatchedListings.splice(i, 1);
            unmatchedCount = Math.max(0, unmatchedCount - 1);
          }
        }
      }

      // STALE SOLD RECONCILIATION:
      // If a full closet/shop scan (>= 5 live listings) did NOT find a sold item's
      // stale active/draft marketplace_listings row by ID or title, mark it "ended"
      // so Delist QC stops flagging listings that are already gone on that channel.
      if (prepared.length >= 5) {
        const allScannedExtIds = new Set(prepared.map((p) => p.extId));
        const staleListingIds: string[] = [];
        const staleItemIds: string[] = [];

        for (const r of existingMktForSold ?? []) {
          const st = String((r as { status?: string }).status || "");
          if (st !== "active" && st !== "draft") continue;
          const iid = String(r.item_id || "");
          if (!iid || claimedSoldIds.has(iid) || stillActiveOnEbay.has(iid)) continue;
          const ext = String(r.external_listing_id || "").trim();
          if (ext && allScannedExtIds.has(ext)) continue;

          const soldMeta = soldCandidates.get(iid);
          if (!soldMeta) continue;

          // Double-check title similarity against all scanned live listings so we never
          // mark a genuinely live listing ended if its external_listing_id was a placeholder
          const stillLiveByTitle = prepared.some(
            (p) =>
              scoreTitleMatch(p.cleanTitle, soldMeta.title, soldMeta.brand, {
                allowShortPrefixBoost: marketplace === "depop",
              }) >= 0.72
          );
          if (stillLiveByTitle) continue;

          staleListingIds.push(String(r.id));
          staleItemIds.push(iid);
          staleSoldCleared.push({ sku: soldMeta.sku, title: soldMeta.title });
        }

        if (staleListingIds.length > 0) {
          for (let i = 0; i < staleListingIds.length; i += 100) {
            await supabase
              .from("marketplace_listings")
              .update({ status: "ended", last_synced_at: nowIso })
              .in("id", staleListingIds.slice(i, i + 100));
          }
          for (let i = 0; i < staleItemIds.length; i += 100) {
            await supabase
              .from("channel_jobs")
              .update({
                status: "completed",
                completed_at: nowIso,
                error_message: `Verified already gone during ${marketplace} sync`,
              })
              .in("item_id", staleItemIds.slice(i, i + 100))
              .eq("marketplace", marketplace)
              .eq("action", "delist")
              .in("status", ["pending", "needs_user_confirm"]);
          }
        }
      }
    }
  }

  // Report any active channel rows that STILL lack a direct listing URL after this scan
  const remainingPlaceholderItems: Array<{ sku: string; title: string; price: number }> = [];
  for (const itemId of needsDirectUrlItemIds) {
    if (usedItemIds.has(itemId)) continue;
    const inv = invById.get(itemId);
    if (!inv) continue;
    const row = existingChannelByItemId.get(itemId);
    remainingPlaceholderItems.push({
      sku: inv.sku,
      title: inv.title,
      price: Number(row?.listed_price || inv.target_price || 0) || 0,
    });
  }

  // Persist audited Mercari shipping statuses (prepaid_verified vs free_or_own) onto inventory_items.item_specifics
  let mercariFreeOrOwnCount = 0;
  let mercariPrepaidCount = 0;
  if (marketplace === "mercari" && mercariShippingUpdates.length > 0) {
    const dedupMap = new Map<
      string,
      { itemId: string; status: "prepaid_verified" | "free_or_own"; detail: string }
    >();
    for (const u of mercariShippingUpdates) {
      dedupMap.set(u.itemId, u);
    }
    const uniqueUpdates = Array.from(dedupMap.values());
    for (const u of uniqueUpdates) {
      if (u.status === "free_or_own") mercariFreeOrOwnCount += 1;
      else mercariPrepaidCount += 1;
    }

    for (let i = 0; i < uniqueUpdates.length; i += 100) {
      const slice = uniqueUpdates.slice(i, i + 100);
      const { data: specRows } = await supabase
        .from("inventory_items")
        .select("id, item_specifics")
        .in(
          "id",
          slice.map((s) => s.itemId)
        );
      const specById = new Map<string, Record<string, unknown>>();
      for (const r of specRows ?? []) {
        specById.set(
          String(r.id),
          r.item_specifics && typeof r.item_specifics === "object"
            ? (r.item_specifics as Record<string, unknown>)
            : {}
        );
      }

      for (let j = 0; j < slice.length; j += 20) {
        const batch = slice.slice(j, j + 20);
        await Promise.all(
          batch.map(async (u) => {
            const prev = specById.get(u.itemId) || {};
            await supabase
              .from("inventory_items")
              .update({
                item_specifics: {
                  ...prev,
                  mercari_shipping_status: u.status,
                  mercari_shipping_detail: u.detail,
                  mercari_shipping_checked_at: nowIso,
                },
                updated_at: nowIso,
              })
              .eq("id", u.itemId);
          })
        );
      }
    }
  }

  if (zombieDelists.length > 0) {
    const preview = zombieDelists
      .slice(0, 3)
      .map((z) => `${z.sku || z.title.slice(0, 28)} (sold on ${z.soldOn})`)
      .join(", ");
    await sendPushoverAlert({
      title: `🧟 Caught ${zombieDelists.length} Zombie Listing${zombieDelists.length === 1 ? "" : "s"} on ${marketplace.toUpperCase()}`,
      message: `Queued auto-delist for: ${preview}${zombieDelists.length > 3 ? ` +${zombieDelists.length - 3} more` : ""}`,
      priority: 1,
      dedupeKey: `zombie-sync:${marketplace}:${zombieDelists.length}`,
    });
  }

  return NextResponse.json({
    mode: "bulk_scan",
    marketplace,
    scannedCount: scanned.length,
    matchedCount: autoLinkedRows.length,
    reviewMatches: reviewMatches.slice(0, 30),
    unmatchedCount,
    unmatchedListings,
    autoLinked: autoLinkedSummary.slice(0, 20),
    remainingPlaceholderCount: remainingPlaceholderItems.length,
    remainingPlaceholderItems: remainingPlaceholderItems.slice(0, 15),
    zombieDelistsQueued: zombieDelists.length,
    zombieDelists: zombieDelists.slice(0, 15),
    staleSoldClearedCount: staleSoldCleared.length,
    staleSoldCleared: staleSoldCleared.slice(0, 15),
    mercariAudit:
      marketplace === "mercari"
        ? {
            freeOrOwnCount: mercariFreeOrOwnCount,
            prepaidCount: mercariPrepaidCount,
            unknownCount: Math.max(
              0,
              autoLinkedRows.length - mercariFreeOrOwnCount - mercariPrepaidCount
            ),
          }
        : undefined,
  });
}

/**
 * DELETE /api/extension/import-listings?itemId=<uuid>&marketplace=<channel>
 * Unlinks a non-eBay marketplace_listings record (e.g., after a manual delist or accidental link).
 */
export async function DELETE(request: Request) {
  const { searchParams } = new URL(request.url);
  const itemId = searchParams.get("itemId")?.trim();
  const marketplace = searchParams.get("marketplace")?.trim();

  if (!itemId || !marketplace || marketplace === "ebay") {
    return NextResponse.json(
      { error: "Provide valid itemId and non-eBay marketplace" },
      { status: 400 }
    );
  }

  const supabase = getSupabaseServerClient();
  if (!supabase || !isSupabaseConfigured()) {
    return NextResponse.json(
      { error: "Supabase must be connected" },
      { status: 400 }
    );
  }

  const { error } = await supabase
    .from("marketplace_listings")
    .delete()
    .eq("item_id", itemId)
    .eq("marketplace", marketplace);

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 400 });
  }

  return NextResponse.json({ unlinked: true, itemId, marketplace });
}

/**
 * GET /api/extension/import-listings?marketplace=depop
 * Returns lightweight currently-active listings for a channel so the Extension's
 * Sale Watcher can directly verify any active Depop slug that disappeared from the
 * active shop grid (detecting SOLD items 100% reliably via product JSON-LD!).
 */
export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const marketplace = searchParams.get("marketplace")?.trim().toLowerCase() || "";
  if (!["poshmark", "mercari", "depop", "facebook", "etsy"].includes(marketplace)) {
    return NextResponse.json({ error: "Unsupported marketplace" }, { status: 400 });
  }

  const supabase = getSupabaseServerClient();
  if (!supabase || !isSupabaseConfigured()) {
    return NextResponse.json({ marketplace, activeListings: [] });
  }

  const { data, error } = await supabase
    .from("marketplace_listings")
    .select("item_id, external_listing_id, external_url, listed_price, inventory_items(sku, title)")
    .eq("marketplace", marketplace)
    .eq("status", "active")
    .limit(500);

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }

  const activeListings = (data ?? [])
    .map((r) => {
      const invRaw = r.inventory_items as
        | { sku?: string; title?: string }
        | Array<{ sku?: string; title?: string }>
        | null;
      const inv = Array.isArray(invRaw) ? invRaw[0] : invRaw;
      const slug = String(r.external_listing_id || "").trim();
      return {
        itemId: String(r.item_id || ""),
        sku: String(inv?.sku || "").trim(),
        title: String(inv?.title || "").trim(),
        externalListingId: slug,
        externalUrl: r.external_url ? String(r.external_url).trim() : null,
        listedPrice: Number(r.listed_price ?? 0) || 0,
      };
    })
    .filter(
      (x) =>
        x.externalListingId &&
        !/^(?:poshmark|mercari|depop|facebook)-\d+$/i.test(x.externalListingId) &&
        !/^(?:create|new|drafts?|selling|sellinghub)$/i.test(x.externalListingId)
    );

  // Infer the seller's Depop shop handle from stored slugs (e.g. "cb5starsales-nike-tee-a1b2" -> "cb5starsales")
  // so background Sale Watch on any Mac Mini works immediately even with 0 Depop tabs open!
  let inferredShopHandle: string | null = null;
  if (marketplace === "depop" && activeListings.length > 0) {
    const prefixCounts = new Map<string, number>();
    for (const item of activeListings) {
      const m = item.externalListingId.match(/^([a-z0-9._-]{2,35})-/i);
      if (m?.[1]) {
        const p = m[1].toLowerCase();
        prefixCounts.set(p, (prefixCounts.get(p) || 0) + 1);
      }
    }
    let topPrefix: string | null = null;
    let topCount = 0;
    for (const [prefix, cnt] of prefixCounts.entries()) {
      if (cnt > topCount) {
        topCount = cnt;
        topPrefix = prefix;
      }
    }
    if (topPrefix && (topCount >= 2 || activeListings.length === 1)) {
      inferredShopHandle = topPrefix;
    }
  }

  return NextResponse.json({
    marketplace,
    count: activeListings.length,
    inferredShopHandle,
    activeListings,
  });
}
