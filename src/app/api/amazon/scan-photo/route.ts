import { NextResponse } from "next/server";
import {
  mapRawCategoryToKey,
  type AmazonCategoryKey,
} from "@/lib/amazon-fees";
import { generateGeminiJson, getGeminiApiKey } from "@/lib/gemini-client";

export const maxDuration = 30;

export interface AmazonPhotoScanResponse {
  mode: "gemini" | "unavailable";
  upcOrIsbn: string | null;
  title: string;
  brand: string | null;
  categoryKey: AmazonCategoryKey;
  estSalePrice: number;
  estWeightOz: number;
  estLengthIn: number;
  estWidthIn: number;
  estHeightIn: number;
  gatingRiskNote: string;
  modelUsed?: string;
}

export async function POST(request: Request) {
  let body: { imageBase64?: string; mimeType?: string };
  try {
    body = (await request.json()) as {
      imageBase64?: string;
      mimeType?: string;
    };
  } catch {
    return NextResponse.json(
      { error: "Invalid JSON payload" },
      { status: 400 }
    );
  }

  const rawB64 = (body.imageBase64 || "").trim();
  if (!rawB64) {
    return NextResponse.json(
      { error: "Provide imageBase64 from camera or file upload" },
      { status: 400 }
    );
  }

  const dataUrlMatch = rawB64.match(/^data:([^;]+);base64,(.+)$/);
  const mimeType = dataUrlMatch?.[1] || body.mimeType || "image/jpeg";
  const cleanBase64 = dataUrlMatch?.[2] || rawB64;

  const apiKey = getGeminiApiKey();
  if (!apiKey) {
    return NextResponse.json(
      {
        error:
          "GEMINI_API_KEY is not configured — type the UPC/ISBN/ASIN manually.",
      },
      { status: 503 }
    );
  }

  try {
    const prompt = `You are an Amazon FBA/FBM sourcing assistant reading a product photo or barcode snapshot.
1. If a UPC, EAN, ISBN-10, ISBN-13, or ASIN barcode number is clearly legible in the photo, transcribe the EXACT digits (no spaces or dashes) into "upcOrIsbn". Do NOT guess or fabricate digits if blurry or absent — return null.
2. Identify the product brand, model/title, Amazon US category, typical Amazon Buy Box price (USD), and packaged shipping dimensions & weight.
3. Briefly note any likely Amazon gating/hazmat/IP risk for the brand or category.

Return ONLY valid JSON with these exact keys:
{
  "upcOrIsbn": string or null,
  "title": "Concise Amazon catalog-style product title (max 80 chars)",
  "brand": "Exact visible brand name or null",
  "rawCategory": "Amazon US category name (e.g. Home & Kitchen, Books, Toys & Games, Beauty & Personal Care, Tools & Home Improvement, Consumer Electronics, Office Products, Health & Household)",
  "estSalePrice": number (typical Amazon US USD price),
  "estWeightOz": number (packaged weight in ounces),
  "estLengthIn": number (packaged length in inches),
  "estWidthIn": number (packaged width in inches),
  "estHeightIn": number (packaged height in inches),
  "gatingRiskNote": "1-sentence Amazon gating, hazmat, or IP watch-out"
}`;

    const { data: parsed, modelUsed } = await generateGeminiJson<{
      upcOrIsbn?: string | null;
      title?: string;
      brand?: string | null;
      rawCategory?: string;
      estSalePrice?: number;
      estWeightOz?: number;
      estLengthIn?: number;
      estWidthIn?: number;
      estHeightIn?: number;
      gatingRiskNote?: string;
    }>({
      task: "vision",
      apiKey,
      parts: [
        { text: prompt },
        {
          inline_data: {
            mime_type: mimeType,
            data: cleanBase64,
          },
        },
      ],
    });

    const cleanCode = parsed.upcOrIsbn
      ? String(parsed.upcOrIsbn).replace(/[^0-9A-Za-z]/g, "")
      : null;

    const response: AmazonPhotoScanResponse = {
      mode: "gemini",
      upcOrIsbn: cleanCode && cleanCode.length >= 8 ? cleanCode : null,
      title: parsed.title?.trim() || "Scanned Amazon Product",
      brand: parsed.brand?.trim() || null,
      categoryKey: mapRawCategoryToKey(parsed.rawCategory),
      estSalePrice: Number(parsed.estSalePrice) > 0 ? Number(parsed.estSalePrice) : 29.99,
      estWeightOz: Number(parsed.estWeightOz) > 0 ? Number(parsed.estWeightOz) : 16,
      estLengthIn: Number(parsed.estLengthIn) > 0 ? Number(parsed.estLengthIn) : 10,
      estWidthIn: Number(parsed.estWidthIn) > 0 ? Number(parsed.estWidthIn) : 7,
      estHeightIn: Number(parsed.estHeightIn) > 0 ? Number(parsed.estHeightIn) : 4,
      gatingRiskNote:
        parsed.gatingRiskNote?.trim() ||
        "Verify brand/category gating in Seller Central before purchasing.",
      modelUsed,
    };

    return NextResponse.json(response);
  } catch (err: unknown) {
    return NextResponse.json(
      {
        error:
          err instanceof Error
            ? `Photo scan failed: ${err.message}`
            : "Photo scan failed",
      },
      { status: 500 }
    );
  }
}
