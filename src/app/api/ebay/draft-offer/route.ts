import { NextResponse } from "next/server";
import { fetchUnpublishedEbayDraftOffers, isEbayConfigured } from "@/lib/ebay";

export const maxDuration = 30;

/**
 * GET /api/ebay/draft-offer
 * Recovers unpublished Sell Inventory REST draft offers (including all already-uploaded
 * eBay photo URLs, title, specifics, and price) — either by specific `?offerId=...`
 * or by scanning recent UNPUBLISHED offers.
 */
export async function GET(request: Request) {
  if (!isEbayConfigured()) {
    return NextResponse.json(
      { error: "eBay API is not configured." },
      { status: 400 }
    );
  }

  try {
    const { searchParams } = new URL(request.url);
    const offerId = searchParams.get("offerId")?.trim() || null;
    const drafts = await fetchUnpublishedEbayDraftOffers(offerId);
    return NextResponse.json({ mode: "live", drafts });
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Failed to load eBay draft offers";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
