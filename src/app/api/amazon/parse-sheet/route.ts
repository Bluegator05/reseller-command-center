import { NextResponse } from "next/server";
import { parseXlsxBuffer } from "@/lib/xlsx-parser";

export const maxDuration = 30;

export interface ParsedDistributorItem {
  itemNo: string;
  upc: string;
  title: string;
  brand: string;
  productType: string;
  availability: string;
  isInStock: boolean;
  channelRestrictions: string;
  isAmazonPermitted: boolean;
  isAssortment: boolean;
  casePack: number;
  origUnitCost: number;
  saleUnitCost: number | null;
  effectiveUnitCost: number;
  discountPct: number;
  minCaseCost: number;
  /** Estimated retail MSRP (2x regular wholesale keystone) for pre-SP-API triage */
  estKeystoneRetail: number;
  /** Flags rare EE Distribution sheet rows where Case-of-N sale price was double-divided */
  priceAnomalyWarning: boolean;
  supplierUrl: string | null;
}

export interface ParseSheetResponse {
  fileName: string;
  format: "ee_distribution" | "generic";
  headers: string[];
  rows: string[][];
  eeItems?: ParsedDistributorItem[];
  eeStats?: {
    totalRaw: number;
    inStockCount: number;
    outOfStockRemoved: number;
    amazonRestrictedRemoved: number;
    assortmentCount: number;
    solidAmazonInStockCount: number;
    onSaleCount: number;
    brands: Array<{ name: string; count: number }>;
  };
}

function parseNum(raw?: string): number {
  if (!raw) return 0;
  const cleaned = raw.replace(/[^0-9.\-]/g, "");
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : 0;
}

function isAmazonAllowed(restrictions: string): boolean {
  const lower = (restrictions || "").toLowerCase().trim();
  if (!lower) return true;
  return !(
    lower.includes("no amazon") ||
    lower.includes("3rd party") ||
    lower.includes("third party") ||
    lower.includes("no online") ||
    lower.includes("brick-and-mortar storefronts only")
  );
}

function detectAssortment(title: string): boolean {
  const lower = title.toLowerCase();
  return (
    /\bcase of \d+\b/.test(lower) ||
    /\bmix \d+\b/.test(lower) ||
    lower.includes("assortment") ||
    lower.includes("asst.") ||
    lower.includes("blind box") ||
    lower.includes("display tray") ||
    lower.includes("random ")
  );
}

function isEeDistributionHeaders(headers: string[]): boolean {
  const normalized = headers.map((h) => h.toLowerCase().trim());
  return (
    normalized.includes("item no.") &&
    normalized.includes("availability") &&
    normalized.includes("channel restrictions") &&
    normalized.includes("price per piece")
  );
}

export async function POST(request: Request) {
  let formData: FormData;
  try {
    formData = await request.formData();
  } catch {
    return NextResponse.json(
      { error: "Expected multipart/form-data with a 'file' upload." },
      { status: 400 }
    );
  }

  const file = formData.get("file");
  if (!(file instanceof File)) {
    return NextResponse.json(
      { error: "Missing 'file' field in upload." },
      { status: 400 }
    );
  }

  const fileName = file.name || "catalog.xlsx";
  const lowerName = fileName.toLowerCase();
  if (!lowerName.endsWith(".xlsx")) {
    return NextResponse.json(
      { error: "Only .xlsx files should be sent to /api/amazon/parse-sheet (CSV parses in-browser)." },
      { status: 400 }
    );
  }

  try {
    const arrayBuffer = await file.arrayBuffer();
    const buf = Buffer.from(arrayBuffer);
    const { headers, rows } = parseXlsxBuffer(buf);

    if (headers.length === 0 || rows.length === 0) {
      return NextResponse.json(
        { error: "Spreadsheet appears empty." },
        { status: 400 }
      );
    }

    if (isEeDistributionHeaders(headers)) {
      const idxOf = (name: string) =>
        headers.findIndex((h) => h.toLowerCase().trim() === name.toLowerCase());

      const iItemNo = idxOf("Item No.");
      const iName = idxOf("Name");
      const iAvail = idxOf("Availability");
      const iUpc = idxOf("UPC");
      const iCasePack = idxOf("Case Pack");
      const iPricePiece = idxOf("Price Per Piece");
      const iOrigPiece = idxOf("Original Price Per Piece");
      const iSalePiece = idxOf("Sale Price Per Piece");
      const iUrl = idxOf("Website URL");
      const iCompany = idxOf("Company");
      const iType = idxOf("Product Type");
      const iRestrictions = idxOf("Channel Restrictions");

      let inStockCount = 0;
      let outOfStockRemoved = 0;
      let amazonRestrictedRemoved = 0;
      let assortmentCount = 0;
      let solidAmazonInStockCount = 0;
      let onSaleCount = 0;
      const brandMap = new Map<string, number>();

      const eeItems: ParsedDistributorItem[] = [];

      for (const r of rows) {
        const title = (r[iName] || "").trim();
        const upc = (r[iUpc] || "").trim();
        if (!title && !upc) continue;

        const availability = (r[iAvail] || "").trim();
        const isInStock = availability.toLowerCase() === "in stock";
        const channelRestrictions = (r[iRestrictions] || "").trim();
        const isAmazonPermitted = isAmazonAllowed(channelRestrictions);
        const isAssortment = detectAssortment(title);

        if (isInStock) inStockCount++;
        else outOfStockRemoved++;
        if (!isAmazonPermitted) amazonRestrictedRemoved++;
        if (isAssortment) assortmentCount++;

        const casePack = Math.max(1, Math.round(parseNum(r[iCasePack]) || 1));
        const origUnitCost = parseNum(r[iOrigPiece]) || parseNum(r[iPricePiece]);
        const rawSale = parseNum(r[iSalePiece]);
        const saleUnitCost =
          rawSale > 0 && (origUnitCost <= 0 || rawSale < origUnitCost)
            ? rawSale
            : null;
        const effectiveUnitCost = saleUnitCost ?? origUnitCost;
        const discountPct =
          saleUnitCost && origUnitCost > 0
            ? Math.round(((origUnitCost - saleUnitCost) / origUnitCost) * 100)
            : 0;
        const priceAnomalyWarning = discountPct >= 70 && casePack > 1;
        const minCaseCost =
          Math.round((effectiveUnitCost * casePack + Number.EPSILON) * 100) /
          100;
        // Standard 2x keystone retail estimate (regular wholesale * 2) for quick pre-SP-API triage
        const estKeystoneRetail =
          origUnitCost > 0
            ? Math.round((origUnitCost * 2 + Number.EPSILON) * 100) / 100
            : 0;
        const brand = (r[iCompany] || "Unknown").trim() || "Unknown";

        if (isInStock && isAmazonPermitted && !isAssortment && upc) {
          solidAmazonInStockCount++;
          brandMap.set(brand, (brandMap.get(brand) ?? 0) + 1);
          if (discountPct >= 20 && !priceAnomalyWarning) {
            onSaleCount++;
          }
        }

        eeItems.push({
          itemNo: (r[iItemNo] || "").trim(),
          upc,
          title,
          brand,
          productType: (r[iType] || "Toys & Games").trim(),
          availability,
          isInStock,
          channelRestrictions,
          isAmazonPermitted,
          isAssortment,
          casePack,
          origUnitCost,
          saleUnitCost,
          effectiveUnitCost,
          discountPct,
          minCaseCost,
          estKeystoneRetail,
          priceAnomalyWarning,
          supplierUrl: (r[iUrl] || "").trim() || null,
        });
      }

      const brands = Array.from(brandMap.entries())
        .map(([name, count]) => ({ name, count }))
        .sort((a, b) => b.count - a.count);

      const response: ParseSheetResponse = {
        fileName,
        format: "ee_distribution",
        headers,
        rows: [], // Use structured eeItems instead to keep payload light
        eeItems,
        eeStats: {
          totalRaw: eeItems.length,
          inStockCount,
          outOfStockRemoved,
          amazonRestrictedRemoved,
          assortmentCount,
          solidAmazonInStockCount,
          onSaleCount,
          brands,
        },
      };
      return NextResponse.json(response);
    }

    const response: ParseSheetResponse = {
      fileName,
      format: "generic",
      headers,
      rows: rows.slice(0, 5000),
    };
    return NextResponse.json(response);
  } catch (err: unknown) {
    return NextResponse.json(
      {
        error:
          err instanceof Error
            ? `Failed to parse XLSX: ${err.message}`
            : "Failed to parse XLSX file.",
      },
      { status: 500 }
    );
  }
}
