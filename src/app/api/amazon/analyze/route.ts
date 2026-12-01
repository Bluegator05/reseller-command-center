import { NextResponse } from "next/server";
import {
  analyzeAmazonProfit,
  buildAmazonResearchLinks,
  type AmazonCategoryKey,
  type AmazonConditionType,
  type AmazonGatingStatus,
  type AmazonProfitAnalysis,
} from "@/lib/amazon-fees";
import {
  detectIdentifierType,
  fetchLiveAmazonProductSnapshot,
  getAmazonSpApiConfigStatus,
  type LiveAmazonSnapshot,
} from "@/lib/amazon-sp-api";

export const maxDuration = 30;

export interface AmazonAnalyzeRequest {
  identifier?: string;
  title?: string;
  unitCost: number;
  packSize?: number;
  salePrice?: number;
  category?: AmazonCategoryKey;
  condition?: AmazonConditionType;
  bsr?: number | null;
  weightOz?: number;
  lengthIn?: number;
  widthIn?: number;
  heightIn?: number;
  inboundPerLb?: number;
  inboundPlacementPerUnit?: number;
  prepCostPerUnit?: number;
  fbmPackingSupplies?: number;
  returnReservePct?: number;
  isPeakSeason?: boolean;
  isIndividualPlan?: boolean;
  isMediaMailEligible?: boolean;
  gatingStatus?: AmazonGatingStatus;
  fbaSellerCount?: number | null;
  fbmSellerCount?: number | null;
  amazonOnListing?: boolean;
  minProfitUsd?: number;
  minRoiPct?: number;
  maxFbaDaysToSell?: number;
}

export interface AmazonAnalyzeResponse {
  mode: "live_sp_api" | "estimator";
  identifierType: "ASIN" | "UPC" | "EAN" | "ISBN" | "KEYWORD" | "MANUAL";
  snapshot: LiveAmazonSnapshot | null;
  analysis: AmazonProfitAnalysis;
  links: ReturnType<typeof buildAmazonResearchLinks>;
  notice?: string;
}

export async function POST(request: Request) {
  let body: AmazonAnalyzeRequest;
  try {
    body = (await request.json()) as AmazonAnalyzeRequest;
  } catch {
    return NextResponse.json(
      { error: "Invalid JSON payload" },
      { status: 400 }
    );
  }

  const spStatus = getAmazonSpApiConfigStatus();
  const rawIdentifier = (body.identifier || "").trim();
  const detected = rawIdentifier
    ? detectIdentifierType(rawIdentifier)
    : { cleaned: "", type: "MANUAL" as const };

  let snapshot: LiveAmazonSnapshot | null = null;
  let mode: "live_sp_api" | "estimator" = "estimator";
  let notice: string | undefined;

  if (spStatus.configured && rawIdentifier) {
    try {
      snapshot = await fetchLiveAmazonProductSnapshot({
        identifier: rawIdentifier,
        conditionType: body.condition ?? "new_new",
        overrideSalePrice:
          body.salePrice && body.salePrice > 0 ? body.salePrice : null,
      });
      mode = "live_sp_api";
    } catch (err: unknown) {
      notice =
        err instanceof Error
          ? `Live SP-API lookup failed (${err.message}). Showing estimator math instead.`
          : "Live SP-API lookup failed; showing estimator math instead.";
    }
  } else if (!spStatus.configured && rawIdentifier) {
    notice =
      "SP-API credentials not connected yet — running full US 2025/2026 FBA & FBM fee estimator. Use the Seller Central & Keepa links below for instant manual checks.";
  }

  const resolvedSalePrice =
    body.salePrice && body.salePrice > 0
      ? body.salePrice
      : snapshot?.buyBoxPrice ??
        snapshot?.lowestFbaPrice ??
        snapshot?.lowestFbmPrice ??
        0;

  const resolvedCategory: AmazonCategoryKey =
    snapshot?.categoryKey ?? body.category ?? "home_kitchen";

  const analysis = analyzeAmazonProfit({
    salePrice: resolvedSalePrice,
    unitCost: Number(body.unitCost) || 0,
    packSize: body.packSize ?? 1,
    category: resolvedCategory,
    condition: body.condition ?? "new_new",
    bsr: snapshot?.bsr ?? body.bsr ?? null,
    weightOz: snapshot?.weightOz ?? body.weightOz ?? 16,
    lengthIn: snapshot?.lengthIn ?? body.lengthIn ?? 10,
    widthIn: snapshot?.widthIn ?? body.widthIn ?? 7,
    heightIn: snapshot?.heightIn ?? body.heightIn ?? 4,
    liveReferralFee: snapshot?.liveFees.referralFee ?? null,
    liveVariableClosingFee: snapshot?.liveFees.variableClosingFee ?? null,
    liveFbaFulfillmentFee: snapshot?.liveFees.fbaFulfillmentFee ?? null,
    inboundPerLb: body.inboundPerLb,
    inboundPlacementPerUnit: body.inboundPlacementPerUnit,
    prepCostPerUnit: body.prepCostPerUnit,
    fbmPackingSupplies: body.fbmPackingSupplies,
    returnReservePct: body.returnReservePct,
    isPeakSeason: body.isPeakSeason,
    isIndividualPlan: body.isIndividualPlan,
    isMediaMailEligible: body.isMediaMailEligible,
    gatingStatus: snapshot?.gatingStatus ?? body.gatingStatus ?? "unknown",
    fbaSellerCount: snapshot?.fbaSellerCount ?? body.fbaSellerCount ?? null,
    fbmSellerCount: snapshot?.fbmSellerCount ?? body.fbmSellerCount ?? null,
    amazonOnListing: snapshot?.amazonOnListing ?? body.amazonOnListing ?? false,
    minProfitUsd: body.minProfitUsd,
    minRoiPct: body.minRoiPct,
    maxFbaDaysToSell: body.maxFbaDaysToSell,
  });

  const links = buildAmazonResearchLinks(
    snapshot?.asin || rawIdentifier || body.title || ""
  );

  const response: AmazonAnalyzeResponse = {
    mode,
    identifierType: detected.type,
    snapshot,
    analysis,
    links,
    notice,
  };

  return NextResponse.json(response);
}
