import { NextResponse } from "next/server";
import {
  analyzeAmazonProfit,
  buildAmazonResearchLinks,
  mapRawCategoryToKey,
  type AmazonCategoryKey,
  type AmazonConditionType,
  type AmazonGatingStatus,
  type AmazonVerdict,
} from "@/lib/amazon-fees";
import {
  fetchLiveAmazonProductSnapshot,
  getAmazonSpApiConfigStatus,
} from "@/lib/amazon-sp-api";

export const maxDuration = 60;

export interface BulkScanInputRow {
  rowId: string;
  identifier: string;
  title?: string;
  unitCost: number;
  packSize?: number;
  estSalePrice?: number;
  bsr?: number | null;
  category?: string;
  weightOz?: number;
  lengthIn?: number;
  widthIn?: number;
  heightIn?: number;
  gatingStatus?: AmazonGatingStatus;
}

export interface BulkScanSettings {
  condition?: AmazonConditionType;
  inboundPerLb?: number;
  inboundPlacementPerUnit?: number;
  prepCostPerUnit?: number;
  fbmPackingSupplies?: number;
  returnReservePct?: number;
  isPeakSeason?: boolean;
  minProfitUsd?: number;
  minRoiPct?: number;
  maxFbaDaysToSell?: number;
  defaultCategory?: AmazonCategoryKey;
}

export interface BulkScanResultRow {
  rowId: string;
  identifier: string;
  asin: string | null;
  title: string;
  brand: string | null;
  categoryKey: AmazonCategoryKey;
  unitCost: number;
  packSize: number;
  effectiveUnitCost: number;
  salePrice: number;
  bsr: number | null;
  estMonthlySalesMid: number | null;
  estDaysToSell: number | null;
  gatingStatus: AmazonGatingStatus;
  gatingApprovalUrl: string | null;
  gatingReasons: string[];
  amazonOnListing: boolean;
  fbaSellerCount: number | null;
  fbaFees: number;
  fbaNetProfit: number;
  fbaRoiPct: number;
  fbmNetProfit: number;
  fbmRoiPct: number;
  maxBuyCost: number;
  verdict: AmazonVerdict;
  verdictLabel: string;
  recommendedChannel: "fba" | "fbm" | "none";
  recommendedTestOrderQty: number;
  recommendedTestOrderSpend: number;
  links: ReturnType<typeof buildAmazonResearchLinks>;
  mode: "live_sp_api" | "estimator";
  error?: string;
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function POST(request: Request) {
  let body: { rows?: BulkScanInputRow[]; settings?: BulkScanSettings };
  try {
    body = (await request.json()) as {
      rows?: BulkScanInputRow[];
      settings?: BulkScanSettings;
    };
  } catch {
    return NextResponse.json(
      { error: "Invalid JSON payload" },
      { status: 400 }
    );
  }

  const rows = Array.isArray(body.rows) ? body.rows.slice(0, 25) : [];
  if (rows.length === 0) {
    return NextResponse.json(
      { error: "Provide at least one row to scan (max 25 per batch)" },
      { status: 400 }
    );
  }

  const settings = body.settings ?? {};
  const spStatus = getAmazonSpApiConfigStatus();
  const results: BulkScanResultRow[] = [];

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const cleanId = (row.identifier || "").trim();
    const packSize = Math.max(1, Math.round(row.packSize || 1));
    const unitCost = Math.max(0, Number(row.unitCost) || 0);

    let mode: "live_sp_api" | "estimator" = "estimator";
    let asin: string | null = /^[A-Z0-9]{10}$/i.test(cleanId)
      ? cleanId.toUpperCase()
      : null;
    let title = row.title?.trim() || cleanId || `Row ${i + 1}`;
    let brand: string | null = null;
    let categoryKey: AmazonCategoryKey = row.category
      ? mapRawCategoryToKey(row.category)
      : settings.defaultCategory ?? "home_kitchen";
    let salePrice = Math.max(0, Number(row.estSalePrice) || 0);
    let bsr: number | null =
      typeof row.bsr === "number" && row.bsr > 0 ? row.bsr : null;
    let weightOz = row.weightOz && row.weightOz > 0 ? row.weightOz : 16;
    let lengthIn = row.lengthIn && row.lengthIn > 0 ? row.lengthIn : 10;
    let widthIn = row.widthIn && row.widthIn > 0 ? row.widthIn : 7;
    let heightIn = row.heightIn && row.heightIn > 0 ? row.heightIn : 4;
    let gatingStatus: AmazonGatingStatus = row.gatingStatus ?? "unknown";
    let gatingApprovalUrl: string | null = null;
    let gatingReasons: string[] = [];
    let amazonOnListing = false;
    let fbaSellerCount: number | null = null;
    let liveReferralFee: number | null = null;
    let liveVariableClosingFee: number | null = null;
    let liveFbaFulfillmentFee: number | null = null;
    let rowError: string | undefined;

    if (spStatus.configured && cleanId) {
      try {
        const snap = await fetchLiveAmazonProductSnapshot({
          identifier: cleanId,
          conditionType: settings.condition ?? "new_new",
          overrideSalePrice: salePrice > 0 ? salePrice : null,
        });
        mode = "live_sp_api";
        asin = snap.asin;
        title = snap.title || title;
        brand = snap.brand;
        categoryKey = snap.categoryKey;
        salePrice =
          salePrice > 0
            ? salePrice
            : snap.buyBoxPrice ??
              snap.lowestFbaPrice ??
              snap.lowestFbmPrice ??
              0;
        bsr = snap.bsr ?? bsr;
        weightOz = snap.weightOz ?? weightOz;
        lengthIn = snap.lengthIn ?? lengthIn;
        widthIn = snap.widthIn ?? widthIn;
        heightIn = snap.heightIn ?? heightIn;
        gatingStatus = snap.gatingStatus;
        gatingApprovalUrl = snap.gatingApprovalUrl;
        gatingReasons = snap.gatingReasons;
        amazonOnListing = snap.amazonOnListing;
        fbaSellerCount = snap.fbaSellerCount;
        liveReferralFee = snap.liveFees.referralFee;
        liveVariableClosingFee = snap.liveFees.variableClosingFee;
        liveFbaFulfillmentFee = snap.liveFees.fbaFulfillmentFee;
      } catch (err: unknown) {
        rowError =
          err instanceof Error ? err.message : "SP-API lookup failed";
      }

      // Gentle throttle between live SP-API calls to respect burst/restore quotas
      if (i < rows.length - 1) {
        await sleep(320);
      }
    }

    const analysis = analyzeAmazonProfit({
      salePrice,
      unitCost,
      packSize,
      category: categoryKey,
      condition: settings.condition ?? "new_new",
      bsr,
      weightOz,
      lengthIn,
      widthIn,
      heightIn,
      liveReferralFee,
      liveVariableClosingFee,
      liveFbaFulfillmentFee,
      inboundPerLb: settings.inboundPerLb,
      inboundPlacementPerUnit: settings.inboundPlacementPerUnit,
      prepCostPerUnit: settings.prepCostPerUnit,
      fbmPackingSupplies: settings.fbmPackingSupplies,
      returnReservePct: settings.returnReservePct,
      isPeakSeason: settings.isPeakSeason,
      gatingStatus,
      fbaSellerCount,
      amazonOnListing,
      minProfitUsd: settings.minProfitUsd,
      minRoiPct: settings.minRoiPct,
      maxFbaDaysToSell: settings.maxFbaDaysToSell,
    });

    results.push({
      rowId: row.rowId,
      identifier: cleanId,
      asin,
      title,
      brand,
      categoryKey,
      unitCost,
      packSize,
      effectiveUnitCost: analysis.effectiveUnitCost,
      salePrice: analysis.salePrice,
      bsr: analysis.velocity.bsr,
      estMonthlySalesMid: analysis.velocity.estMonthlySalesMid,
      estDaysToSell: analysis.velocity.estDaysToSell,
      gatingStatus,
      gatingApprovalUrl,
      gatingReasons,
      amazonOnListing,
      fbaSellerCount,
      fbaFees: analysis.fba.totalAmazonFees,
      fbaNetProfit: analysis.fba.netProfit,
      fbaRoiPct: analysis.fba.roiPct,
      fbmNetProfit: analysis.fbm.netProfit,
      fbmRoiPct: analysis.fbm.roiPct,
      maxBuyCost: Math.max(
        analysis.fba.maxBuyCostForTargetRoi,
        analysis.fbm.maxBuyCostForTargetRoi
      ),
      verdict: analysis.verdict,
      verdictLabel: analysis.verdictLabel,
      recommendedChannel: analysis.recommendedChannel,
      recommendedTestOrderQty: analysis.recommendedTestOrderQty,
      recommendedTestOrderSpend: analysis.recommendedTestOrderSpend,
      links: buildAmazonResearchLinks(asin || cleanId || title),
      mode,
      error: rowError,
    });
  }

  return NextResponse.json({
    spApiConnected: spStatus.configured,
    processedCount: results.length,
    results,
  });
}
