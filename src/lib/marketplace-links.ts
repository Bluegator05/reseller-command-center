import type { ChannelJob } from "./types";

function isSyntheticPlaceholder(raw: string): boolean {
  const s = (raw || "").trim();
  if (!s) return true;
  return (
    /^(poshmark|mercari|facebook|depop)-(?:draft-)?\d{5,}$/i.test(s) ||
    /\/(?:listing|item|products)\/(poshmark|mercari|facebook|depop)-(?:draft-)?\d{5,}/i.test(s)
  );
}

/**
 * Resolves the best direct clickable marketplace URL for a `channel_jobs` row
 * (preferring the direct edit/delete page for delist jobs, falling back to the
 * live listing URL or a marketplace search for the item title).
 */
export function resolveChannelJobUrl(job: ChannelJob): {
  url: string;
  label: string;
} {
  const payload = (job.payload || {}) as Record<string, unknown>;
  const extUrl = typeof payload.externalUrl === "string" ? payload.externalUrl.trim() : "";
  const extId =
    typeof payload.externalListingId === "string"
      ? payload.externalListingId.trim()
      : "";
  const title = String(payload.mappedTitle || payload.title || job.item_title || job.item_sku || "").trim();
  const isDelist = job.action === "delist";
  const isFixShipping = payload.operation === "fix_mercari_shipping";
  const hasRealUrl = Boolean(extUrl && /^https?:\/\//i.test(extUrl) && !isSyntheticPlaceholder(extUrl));
  const hasRealId = Boolean(extId && !isSyntheticPlaceholder(extId));

  if (job.marketplace === "poshmark") {
    const pmMatch =
      (hasRealId ? extId.match(/([0-9a-f]{24})/i) : null) ||
      (hasRealUrl ? extUrl.match(/([0-9a-f]{24})/i) : null);
    if (pmMatch?.[1]) {
      return {
        url: isDelist
          ? `https://poshmark.com/edit-listing/${pmMatch[1]}`
          : `https://poshmark.com/listing/${pmMatch[1]}`,
        label: isDelist ? "Open Poshmark Edit" : "Open Poshmark",
      };
    }
    if (hasRealUrl) {
      return { url: extUrl, label: "Open Poshmark" };
    }
    return {
      url: title
        ? `https://poshmark.com/search?query=${encodeURIComponent(title)}&type=listings`
        : "https://poshmark.com/closet",
      label: "Find on Poshmark",
    };
  }

  if (job.marketplace === "mercari") {
    if (hasRealUrl && /\/mypage\/listings\/draft/i.test(extUrl)) {
      return { url: extUrl, label: "Open Mercari Draft" };
    }
    const mcMatch =
      (hasRealId ? extId.match(/(?:^|[^a-z0-9])(m\d{9,13})(?:$|[^a-z0-9])/i) : null) ||
      (hasRealUrl ? extUrl.match(/(?:^|[^a-z0-9])(m\d{9,13})(?:$|[^a-z0-9])/i) : null);
    if (mcMatch?.[1]) {
      return {
        url: isDelist || isFixShipping
          ? `https://www.mercari.com/sell/edit/${mcMatch[1]}/`
          : `https://www.mercari.com/us/item/${mcMatch[1]}/`,
        label: isDelist || isFixShipping ? "Open Mercari Edit" : "Open Mercari",
      };
    }
    if (hasRealUrl) {
      return { url: extUrl, label: "Open Mercari" };
    }
    return {
      url: "https://www.mercari.com/mypage/listings/active/",
      label: "Open Mercari Listings",
    };
  }

  if (job.marketplace === "depop") {
    const depopSlugMatch =
      (hasRealUrl ? extUrl.match(/\/products\/(?:edit\/)?([a-z0-9_-]{3,})/i) : null) ||
      (hasRealId && !/^https?:/i.test(extId) ? [extId, extId] : null);
    if (depopSlugMatch?.[1]) {
      const slug = depopSlugMatch[1].replace(/\/+$/, "");
      return {
        url: isDelist
          ? `https://www.depop.com/products/edit/${slug}/`
          : `https://www.depop.com/products/${slug}/`,
        label: isDelist ? "Open Depop Edit" : "Open Depop",
      };
    }
    if (hasRealUrl) {
      return { url: extUrl, label: "Open Depop" };
    }
    return {
      url: "https://www.depop.com/sellinghub/selling/",
      label: "Open Depop Selling Hub",
    };
  }

  if (job.marketplace === "ebay") {
    if (hasRealUrl) return { url: extUrl, label: "Open eBay" };
    if (hasRealId && /^\d{9,15}$/.test(extId)) {
      return { url: `https://www.ebay.com/itm/${extId}`, label: "Open eBay" };
    }
    return {
      url: "https://www.ebay.com/sh/lst/active",
      label: "Open eBay Seller Hub",
    };
  }

  if (job.marketplace === "etsy") {
    if (hasRealUrl) return { url: extUrl, label: "Open Etsy" };
    if (hasRealId && /^\d+$/.test(extId)) {
      return { url: `https://www.etsy.com/listing/${extId}`, label: "Open Etsy" };
    }
    return {
      url: "https://www.etsy.com/your/shops/me/tools/listings",
      label: "Open Etsy Shop",
    };
  }

  // Facebook Marketplace
  if (hasRealUrl) {
    return { url: extUrl, label: "Open Facebook" };
  }
  return {
    url: "https://www.facebook.com/marketplace/you/selling",
    label: "Open FB Listings",
  };
}
