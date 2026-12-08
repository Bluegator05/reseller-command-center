import { NextResponse } from "next/server";
import {
  extractRecommendedEbayAspectsFromText,
  normalizeAndValidateEbayAspects,
  sanitizeConditionDescriptionForEbay,
  suggestEbayCategories,
  type StudioConditionChoice,
  type SuggestedEbayCategory,
} from "@/lib/ebay";
import { generateGeminiJson, getGeminiApiKey } from "@/lib/gemini-client";
import { roundCurrency } from "@/lib/stale-engine";
import {
  buildAiRulesPromptSection,
  type StudioAiRulesConfig,
} from "@/lib/ai-rules";

export const maxDuration = 45;

export interface DetectedPhotoMeasurement {
  label: string;
  value: string;
  source: "scale" | "tape_measure" | "card" | "tag";
}

export interface ListingStudioDraftResponse {
  mode: "gemini" | "heuristic";
  modelUsed: string;
  title: string;
  brand: string;
  conditionChoice: StudioConditionChoice;
  conditionDescription: string;
  descriptionPlain: string;
  descriptionHtml: string;
  facebookCopy: string;
  categorySearchQuery: string;
  suggestedCategories: SuggestedEbayCategory[];
  selectedCategoryId: string;
  selectedCategoryPath: string;
  itemSpecifics: Array<{ name: string; value: string }>;
  suggestedPrice: number;
  lowCompPrice: number;
  highCompPrice: number;
  floorPrice: number;
  weightOz: number;
  lengthIn: number;
  widthIn: number;
  heightIn: number;
  detectedScaleReading: string | null;
  scalePhotoIndices: number[];
  detectedMeasurements: DetectedPhotoMeasurement[];
  isMediaEligible: boolean;
  isLocalPickupRecommended: boolean;
  ebaySoldUrl: string;
  ebayActiveUrl: string;
  facebookSoldUrl: string;
  facebookActiveUrl: string;
}

interface StudioRequestBody {
  images?: Array<{ base64: string; mimeType?: string }>;
  sku?: string;
  whatIsIt?: string;
  testedStatus?: string;
  conditionInput?: "decide" | StudioConditionChoice;
  included?: string;
  missing?: string;
  flaws?: string;
  measurementsWeight?: string;
  includeMeasurementsInDescription?: boolean;
  notes?: string;
  lowestPrice?: number | null;
  cogs?: number | null;
  aiRules?: StudioAiRulesConfig | null;
}

function buildCleanDescriptionHtml(params: {
  summary: string;
  conditionLine: string;
  testedLine: string;
  includedLine: string;
  missingLine: string;
  flawsLine: string;
  measurementsLine: string;
  bullets: string[];
}): string {
  const esc = (s: string) =>
    s
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");

  const rows: string[] = [];
  if (params.conditionLine) {
    rows.push(`<li><strong>Condition:</strong> ${esc(params.conditionLine)}</li>`);
  }
  if (params.testedLine) {
    rows.push(`<li><strong>Testing:</strong> ${esc(params.testedLine)}</li>`);
  }
  if (params.includedLine) {
    rows.push(`<li><strong>Included:</strong> ${esc(params.includedLine)}</li>`);
  }
  if (params.missingLine) {
    rows.push(`<li><strong>Not Included:</strong> ${esc(params.missingLine)}</li>`);
  }
  if (params.flawsLine) {
    rows.push(`<li><strong>Flaws / Wear Noted:</strong> ${esc(params.flawsLine)}</li>`);
  }
  if (params.measurementsLine) {
    rows.push(`<li><strong>Measurements / Details:</strong> ${esc(params.measurementsLine)}</li>`);
  }
  for (const b of params.bullets) {
    if (b.trim()) rows.push(`<li>${esc(b.trim())}</li>`);
  }

  return `<div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; color: #1f2937; line-height: 1.55; max-width: 720px;">
  <p style="margin: 0 0 12px 0; font-size: 15px;">${esc(params.summary)}</p>
  ${
    rows.length > 0
      ? `<ul style="margin: 0 0 14px 0; padding-left: 20px; font-size: 14px;">\n    ${rows.join("\n    ")}\n  </ul>`
      : ""
  }
  <p style="margin: 0; font-size: 13px; color: #4b5563;">Please review all photos closely as they are part of the description. Carefully packed and shipped fast via USPS Ground Advantage or UPS Ground.</p>
</div>`;
}

export async function POST(request: Request) {
  let body: StudioRequestBody;
  try {
    body = (await request.json()) as StudioRequestBody;
  } catch {
    return NextResponse.json({ error: "Invalid JSON payload" }, { status: 400 });
  }

  const rawImages = Array.isArray(body.images) ? body.images.slice(0, 10) : [];
  if (rawImages.length === 0 && !body.whatIsIt?.trim()) {
    return NextResponse.json(
      { error: "Add at least 1 photo or describe what the item is." },
      { status: 400 }
    );
  }

  const apiKey = getGeminiApiKey();

  const userFacts = [
    body.whatIsIt?.trim() ? `Seller hint / item name: ${body.whatIsIt.trim()}` : null,
    body.testedStatus && body.testedStatus !== "Doesn't apply"
      ? `Tested status: ${body.testedStatus}`
      : null,
    body.conditionInput && body.conditionInput !== "decide"
      ? `Seller selected condition: ${body.conditionInput}`
      : `Seller wants AI to decide condition accurately from the photos`,
    body.included?.trim() ? `Included: ${body.included.trim()}` : null,
    body.missing?.trim() ? `Missing / NOT included: ${body.missing.trim()}` : null,
    body.flaws?.trim() ? `Flaws noticed by seller: ${body.flaws.trim()}` : null,
    body.measurementsWeight?.trim()
      ? `Measurements / scale weight entered by seller: ${body.measurementsWeight.trim()}`
      : null,
    body.notes?.trim() ? `Extra seller notes: ${body.notes.trim()}` : null,
    body.lowestPrice ? `Lowest price seller would accept: $${body.lowestPrice}` : null,
  ]
    .filter(Boolean)
    .join("\n");

  interface GeminiStudioOutput {
    title: string;
    brand: string;
    ebayCategoryQuery: string;
    compSearchQuery: string;
    conditionChoice: StudioConditionChoice;
    conditionDescription: string;
    summaryParagraph: string;
    extraBullets: string[];
    facebookCopy: string;
    itemSpecifics: Array<{ name: string; value: string }>;
    lowCompPrice: number;
    suggestedPrice: number;
    highCompPrice: number;
    weightOz: number;
    lengthIn: number;
    widthIn: number;
    heightIn: number;
    detectedScaleReading: string | null;
    scalePhotoIndices: number[];
    detectedMeasurements: Array<{
      label?: string;
      value?: string;
      source?: "scale" | "tape_measure" | "card" | "tag";
    }>;
    isMediaEligible: boolean;
    isLocalPickupRecommended: boolean;
  }

  let ai: Partial<GeminiStudioOutput> = {};
  let mode: "gemini" | "heuristic" = "heuristic";
  let modelUsed = "heuristic";

  if (apiKey) {
    try {
      const aiRulesSection = buildAiRulesPromptSection(
        body.aiRules,
        [body.whatIsIt, body.notes].filter(Boolean).join(" ")
      );
      const prompt = `You are a top-rated full-time eBay & multi-channel reseller copywriter creating a ready-to-publish eBay listing.
Inspect ALL provided photos carefully — read every visible brand logo, model number, size tag, material tag, barcode, packaging detail, visible flaw, DIGITAL SHIPPING/KITCHEN SCALE DISPLAY, TAPE MEASURE / RULER / YARDSTICK READING, and HANDWRITTEN/PRINTED MEASUREMENT CARD.
NEVER invent a brand, model number, scale reading, measurement, or feature that is not visible in the photos or stated in the seller facts below.

SELLER FACTS:
${userFacts || "(None provided — rely on photos)"}
${aiRulesSection}
Return ONLY valid JSON with these exact keys:
{
  "title": "High-converting eBay Cassini SEO title: target 72-80 characters (STRICTLY <= 80 chars), Title Case. Front-load highest-intent buyer keywords in order: Brand + Department/Gender + Product/Style + Model # (if visible) + Key Material/Feature + Color + Size + High-Intent Occasion/Condition (e.g. NWT, Party, Prom, Cocktail, Casual, Vintage, Y2K). Use '&' instead of 'and' when helpful. ZERO filler ('Cute', 'Nice', 'Awesome', 'LOOK!', 'L@@K', 'WOW'), ZERO emojis, ZERO punctuation spam ('***', '!!!'), ZERO duplicate words.",
  "brand": "Exact visible brand name or Unbranded",
  "ebayCategoryQuery": "Clean 3-6 word product type + brand query for eBay category lookup (e.g. 'Men Performance T-Shirt' or 'Christmas Village Collectible Figurine')",
  "compSearchQuery": "Clean 4-7 word search query for eBay & Facebook Sold Comps",
  "conditionChoice": "new_sealed" | "new_opened" | "pre_owned" | "for_parts" | "new_with_tags" | "new_without_tags" | "new_with_defects" | "pre_owned_excellent" | "pre_owned_good" | "pre_owned_fair",
  "conditionDescription": "Honest 1-2 sentence physical condition & flaw summary ONLY (empty string if new_sealed or new_with_tags). NEVER mention prices/MSRP ($), brand names, shipping, returns, or promotions here — eBay's condition filter rejects them!",
  "summaryParagraph": "SEO-rich 2-3 sentence buyer-friendly product overview that naturally incorporates the primary search phrase (Brand + Item Type + Style/Model + Material/Color + Occasion/Use Case) plus key features buyers search for",
  "extraBullets": ["4 to 6 concise factual bullet highlights read from the photos/tags (exact size/measurements, material/fabric, pattern, closure, accents, era/style, care instructions, model #)"],
  "facebookCopy": "Friendly 3-5 line Facebook Marketplace post with title, condition, flaws/included info, measurements, and local pickup note",
  "itemSpecifics": [
    { "name": "Brand", "value": "..." },
    { "name": "Type", "value": "..." },
    { "name": "Color", "value": "..." }
  ],
  "lowCompPrice": number (conservative USD eBay sold price),
  "suggestedPrice": number (competitive USD eBay Buy It Now price),
  "highCompPrice": number (top-end USD eBay sold price),
  "weightOz": number (PACKAGED shipping weight in ounces. If a digital scale is visible in ANY photo showing lb/oz, oz, g, or kg, read the EXACT display, convert to total ounces, and add 3 oz for a poly mailer or 5-8 oz for a shipping box! If seller gave weight, convert accurately + packaging buffer),
  "lengthIn": number (packaged shipping box length in inches),
  "widthIn": number (packaged shipping box width in inches),
  "heightIn": number (packaged shipping box height in inches),
  "detectedScaleReading": string or null (ONLY if a shipping/kitchen scale display is actually visible in a photo — e.g. "1 lb 3.4 oz (19.4 oz) raw on scale" or "342 g (12.1 oz) raw on scale"; otherwise null),
  "scalePhotoIndices": number[] (0-based Photo indices of ONLY the photo(s) showing the item sitting on a digital shipping/kitchen scale to capture shipping weight. These will be auto-hidden before publishing! NEVER include tape-measure/ruler measurement photos that buyers want to see, and return [] if no scale photo is present),
  "detectedMeasurements": [
    { "label": "e.g. Pit-to-Pit, Length, Waist (flat), Inseam, Rise, Sleeve, Item Height, Item Width", "value": "e.g. 21 in or 10.5 in", "source": "tape_measure" | "card" | "tag" | "scale" }
  ],
  "isMediaEligible": boolean (true ONLY for books, vinyl, CDs, DVDs, VHS),
  "isLocalPickupRecommended": boolean (true if oversized/heavy >20 lbs or >30 in longest side)
}

Important rules for Scale & Tape-Measure Reading:
- Each attached image is prefixed with its 0-based index ("Photo 0", "Photo 1", ...). When a photo shows the item on a digital shipping/kitchen scale for weighing, report its exact 0-based index in "scalePhotoIndices" so the app can automatically exclude it from buyer listing photos (leave normal tape-measure/ruler photos OUT of scalePhotoIndices so buyers still see measurements!).
- Inspect EVERY photo for a digital scale LCD, soft measuring tape, metal tape measure, wooden yardstick, ruler, whiteboard, or handwritten measurement card.
- When a tape measure or yardstick has BOTH inches and centimeters, read INCHES (the larger numbered markings spaced 1 inch apart).
- Check BOTH ends of the tape/yardstick: confirm where 0 starts and read the exact inch mark (to nearest 0.5 in, e.g. "21.5 in") where the garment/item edge lands.
- For clothing laid flat: label chest measurement as "Pit-to-Pit" (e.g. "21 in") and also populate eBay Item Specific "Chest Size" if clearly measurable (doubled flat pit-to-pit, e.g. "42 in"); for pants/jeans, read flat waist (double it for eBay "Waist Size", e.g. "34 in") and inner leg seam for "Inseam" (e.g. "30 in"); for hardgoods/collectibles, include "Item Height", "Item Width", or "Item Length" in itemSpecifics.
- Only include entries in detectedMeasurements that are ACTUALLY visible in the photos — return [] if no ruler, tape, scale, or measurement card appears.

Important rules for conditionChoice & itemSpecifics:
- For clothing, shoes, and fashion accessories, ALWAYS prefer eBay's official apparel conditions: "new_with_tags" (if retail hang tags are attached), "new_without_tags", "new_with_defects" (new with imperfections/flaws), "pre_owned_excellent", "pre_owned_good", or "pre_owned_fair".
- For non-clothing items, use "new_sealed", "new_opened", "pre_owned", or "for_parts".
- For clothing, ALWAYS include "Department" ("Women", "Men", "Girls", "Boys", "Unisex Adults"), "Size", AND "Size Type" ("Regular", "Juniors", "Petite", "Plus", "Tall", "Big & Tall", "Maternity").
- CRITICAL eBay sizing rule: Odd women's numeric sizes (1, 3, 5, 7, 9, 11, 13, 15) MUST have Size Type = "Juniors" (never "Regular"). If a tag says a dual size like "3/4" or "5/6", set Size to a single standard value like "3" or "5" (not "3/4") and put "3/4" in the title/description.
- CRITICAL bilingual North American tag rule: "XS/TP" = Size "XS", "S/P" = Size "S" (P = Petit in French, NOT Petite!), "M/M" = Size "M", "L/G" = Size "L" (Grand), "XL/TG" = Size "XL" (Très Grand), "XXL/TTG" or "2XL/TTG" = Size "2XL".
- NEVER put "See Measurements", "See Photos", "Unmarked", "No Tag", or "Unknown" in Size — eBay rejects custom Size values with Error 25129! If a tag is genuinely missing, estimate the closest standard eBay letter size (XS, S, M, L, XL, 2XL) from visible measurements (and note "estimated from measurements" in the description).
- CRITICAL Jeans, Pants & Trousers rule: eBay REQUIRES "Inseam" AND "Waist Size" AND "Size"! ALWAYS include "Waist Size" (e.g. "34 in" — read from tag like 34x30 OR double the flat waist reading on any visible yardstick/tape measure!) and "Inseam" (e.g. "30 in" — read from tag like 34x30 OR directly off the yardstick/tape measure along the inner leg in the photos!). Also include "Style", "Fit", "Rise", "Closure", "Fabric Type", and "Department".
- For shoes, use "US Shoe Size" (number only like "9" or "10.5"), "Department", "Style", "Type", "Color", "Upper Material", "Toe Shape", "Closure", and "Brand".
- For books/media/games, ALWAYS include "Language" ("English"), "Format", and "Author"/"Book Title" or "Platform"/"Game Name" or "Movie/TV Title".
- CRITICAL eBay Electronics / GPS Accessory Bundle rule (prevents Error 25019 LP_Miscat_*): Whenever selling an electronic device (GPS navigator, camera, camcorder, game console, phone, tablet, laptop, headphones, etc.) WITH accessories mentioned in the title (e.g. suction mount, car charger, power cord, cables, case, cradle, controllers, games, remote), you MUST include the word "Bundle" in the title (e.g. "Garmin Nuvi 765 GPS Navigator Bundle w/ Suction Mount & Car Charger"). Otherwise eBay's category bot flags it as accessories-only and blocks publishing!
- MAXIMIZE eBay Cassini filter visibility: include 14 to 20 factual, high-traffic eBay Item Specifics visible in the photos/tags (e.g. Brand, Type, Model, Color, Size, Size Type, Waist Size, Inseam, Chest Size, Department, Material, Fabric Type, Pattern, Style, Neckline, Sleeve Length, Dress Length, Closure, Accents, Features, Occasion, Season, Theme, Garment Care, Vintage, MPN, Country/Region of Manufacture). Only include specifics you can genuinely see or infer with high confidence — NEVER fabricate.
- Never include empty values or "N/A". Each value must be <= 60 chars.
- If the seller specified flaws, missing items, or testing status, reflect them accurately and honestly.`;

      const imageParts = rawImages.flatMap((img, idx) => {
        const m = (img.base64 || "").match(/^data:([^;]+);base64,(.+)$/);
        return [
          { text: `Photo ${idx}:` },
          {
            inline_data: {
              mime_type: m?.[1] || img.mimeType || "image/jpeg",
              data: m?.[2] || img.base64,
            },
          },
        ];
      });

      const res = await generateGeminiJson<Partial<GeminiStudioOutput>>({
        task: "vision",
        apiKey,
        parts: [{ text: prompt }, ...imageParts],
      });

      ai = res.data || {};
      mode = "gemini";
      modelUsed = res.modelUsed;
    } catch (err) {
      console.warn("[/api/ai/listing-studio] Gemini fallback:", err);
    }
  }

  let title = (ai.title || body.whatIsIt || "Pre-Owned Collectible Item")
    .trim()
    .slice(0, 80);

  // Deterministic guard: eBay blocks GPS/electronics titles mentioning accessories
  // (mount, charger, cables, case, cradle) without the word "Bundle" (Error 25019 LP_Miscat_*).
  if (
    !/\bbundle\b/i.test(title) &&
    /\b(gps|nuvi|garmin|tomtom|magellan|navigator|sat\s*nav)\b/i.test(title) &&
    /\b(mount|charger|cable|cord|cradle|adapter|case|dock|accessor)/i.test(title)
  ) {
    const inserted = /\bw\/|\bwith\b/i.test(title)
      ? title.replace(/\s+(w\/|with)\b/i, " Bundle $1")
      : `${title} Bundle`;
    if (inserted.length <= 80) {
      title = inserted;
    } else {
      const trimmedFiller = inserted
        .replace(/\b(Automotive|Portable|Original|Genuine|Car|Vehicle)\s+/gi, "")
        .replace(/\s+/g, " ")
        .trim();
      title =
        trimmedFiller.length <= 80
          ? trimmedFiller
          : trimmedFiller.slice(0, 80).replace(/\s+\S*$/, "").trim();
    }
  }
  const brand = (ai.brand || "Unbranded").trim();

  const validStudioConditions = new Set<StudioConditionChoice>([
    "new_sealed",
    "new_opened",
    "pre_owned",
    "for_parts",
    "new_with_tags",
    "new_without_tags",
    "new_with_defects",
    "pre_owned_excellent",
    "pre_owned_good",
    "pre_owned_fair",
  ]);
  const resolvedCondition: StudioConditionChoice =
    body.conditionInput && body.conditionInput !== "decide"
      ? body.conditionInput
      : ai.conditionChoice && validStudioConditions.has(ai.conditionChoice)
        ? ai.conditionChoice
        : "pre_owned";

  const conditionLabelMap: Record<StudioConditionChoice, string> = {
    new_sealed: "New, sealed",
    new_opened: "New, open box",
    pre_owned: "Pre-owned",
    for_parts: "For parts or not working",
    new_with_tags: "New with tags",
    new_without_tags: "New without tags",
    new_with_defects: "New with imperfections",
    pre_owned_excellent: "Pre-owned - Excellent",
    pre_owned_good: "Pre-owned - Good",
    pre_owned_fair: "Pre-owned - Fair",
  };

  const testedLine =
    body.testedStatus && body.testedStatus !== "Doesn't apply"
      ? body.testedStatus
      : "";
  const includedLine = body.included?.trim() || "";
  const missingLine = body.missing?.trim() || "";
  const flawsLine = body.flaws?.trim() || "";
  const detectedScaleReading =
    typeof ai.detectedScaleReading === "string" &&
    ai.detectedScaleReading.trim() &&
    !/^(none|null|n\/?a)$/i.test(ai.detectedScaleReading.trim())
      ? ai.detectedScaleReading.trim().slice(0, 120)
      : null;

  const rawScaleIndices = Array.isArray(ai.scalePhotoIndices)
    ? Array.from(
        new Set(
          ai.scalePhotoIndices
            .map((n) => Number(n))
            .filter(
              (n) =>
                Number.isInteger(n) && n >= 0 && n < rawImages.length
            )
        )
      ).sort((a, b) => a - b)
    : [];
  // Safety: never auto-hide EVERY photo of a listing
  const scalePhotoIndices =
    rawImages.length <= 1
      ? []
      : rawScaleIndices.length >= rawImages.length
        ? rawScaleIndices.filter((n) => n !== 0)
        : rawScaleIndices;

  const validSources = new Set(["scale", "tape_measure", "card", "tag"]);
  const detectedMeasurements: DetectedPhotoMeasurement[] = Array.isArray(
    ai.detectedMeasurements
  )
    ? ai.detectedMeasurements
        .filter(
          (m) =>
            m &&
            typeof m.label === "string" &&
            m.label.trim().length > 0 &&
            typeof m.value === "string" &&
            m.value.trim().length > 0 &&
            !/^(none|null|n\/?a)$/i.test(m.value.trim())
        )
        .slice(0, 10)
        .map((m) => ({
          label: String(m.label).trim().slice(0, 40),
          value: String(m.value).trim().slice(0, 40),
          source: (validSources.has(String(m.source))
            ? m.source
            : "tape_measure") as DetectedPhotoMeasurement["source"],
        }))
    : [];

  const includeMeasurements = body.includeMeasurementsInDescription !== false;
  const aiMeasurementsSummary = detectedMeasurements
    .filter((m) => m.source !== "scale")
    .map((m) => `${m.label}: ${m.value}`)
    .join(" · ");

  const manualMeasurements = body.measurementsWeight?.trim() || "";
  const measurementsLine = includeMeasurements
    ? [manualMeasurements, aiMeasurementsSummary].filter(Boolean).join(" | ")
    : manualMeasurements;

  const conditionDescription = (
    ai.conditionDescription ||
    [
      conditionLabelMap[resolvedCondition],
      testedLine ? `Testing: ${testedLine}` : "",
      flawsLine ? `Flaws: ${flawsLine}` : "",
      missingLine ? `Missing: ${missingLine}` : "",
    ]
      .filter(Boolean)
      .join(". ")
  ).trim();

  const summary =
    ai.summaryParagraph?.trim() ||
    `${title}. ${conditionDescription || "See all photos for full condition and details."}`;
  const extraBullets = Array.isArray(ai.extraBullets)
    ? ai.extraBullets.filter((b): b is string => typeof b === "string" && b.trim().length > 0).slice(0, 6)
    : [];

  const plainLines = [
    summary,
    "",
    `Condition: ${conditionLabelMap[resolvedCondition]}`,
    testedLine ? `Testing: ${testedLine}` : "",
    includedLine ? `Included: ${includedLine}` : "",
    missingLine ? `Not Included: ${missingLine}` : "",
    flawsLine ? `Flaws / Wear Noted: ${flawsLine}` : "",
    measurementsLine ? `Measurements / Details: ${measurementsLine}` : "",
    ...extraBullets.map((b) => `• ${b}`),
    "",
    "Please review all photos closely as they are part of the description. Ships fast via USPS Ground Advantage or UPS Ground.",
  ].filter((line, idx, arr) => line !== "" || (idx > 0 && arr[idx - 1] !== ""));

  const descriptionPlain = plainLines.join("\n").trim();
  const descriptionHtml = buildCleanDescriptionHtml({
    summary,
    conditionLine: conditionLabelMap[resolvedCondition],
    testedLine,
    includedLine,
    missingLine,
    flawsLine,
    measurementsLine,
    bullets: extraBullets,
  });

  const suggestedPrice = roundCurrency(
    Math.max(4, Number(ai.suggestedPrice) || Number(body.lowestPrice || 0) * 1.35 || 24.99)
  );
  const lowCompPrice = roundCurrency(
    Math.max(3, Number(ai.lowCompPrice) || suggestedPrice * 0.78)
  );
  const highCompPrice = roundCurrency(
    Math.max(suggestedPrice, Number(ai.highCompPrice) || suggestedPrice * 1.28)
  );
  const floorPrice =
    body.lowestPrice && Number(body.lowestPrice) > 0
      ? roundCurrency(Number(body.lowestPrice))
      : roundCurrency(
          Math.max(
            (Number(body.cogs) || 0) * 1.35,
            suggestedPrice * 0.72
          )
        );

  const weightOz = Math.max(2, Math.round(Number(ai.weightOz) || 14));
  const lengthIn = Math.max(4, Math.round(Number(ai.lengthIn) || 10));
  const widthIn = Math.max(4, Math.round(Number(ai.widthIn) || 8));
  const heightIn = Math.max(1, Math.round(Number(ai.heightIn) || 4));
  const longestSide = Math.max(lengthIn, widthIn, heightIn);
  const isLocalPickupRecommended =
    Boolean(ai.isLocalPickupRecommended) || weightOz >= 320 || longestSide >= 30;

  const rawSpecs = Array.isArray(ai.itemSpecifics) ? ai.itemSpecifics : [];
  const itemSpecifics: Array<{ name: string; value: string }> = [];
  const seenNames = new Set<string>();
  for (const s of rawSpecs) {
    const name = String(s?.name || "").trim();
    const value = String(s?.value || "").trim();
    if (!name || !value || /^n\/?a$/i.test(value)) continue;
    const key = name.toLowerCase();
    if (seenNames.has(key)) continue;
    seenNames.add(key);
    itemSpecifics.push({ name: name.slice(0, 40), value: value.slice(0, 65) });
  }
  if (!seenNames.has("brand") && brand) {
    itemSpecifics.unshift({ name: "Brand", value: brand });
  }

  const categorySearchQuery = (
    ai.ebayCategoryQuery ||
    ai.compSearchQuery ||
    body.whatIsIt ||
    title
  ).trim();
  const compQuery = (ai.compSearchQuery || title).trim();
  const typeSpec = itemSpecifics.find((s) =>
    /^(type|product\s*type|style|item\s*type)$/i.test(s.name)
  )?.value;
  const extraCategoryQueries = [
    ai.compSearchQuery,
    body.whatIsIt,
    typeSpec && brand && !/^unbranded$/i.test(brand)
      ? `${brand} ${typeSpec}`
      : null,
    typeSpec,
    title,
  ].filter((q): q is string => Boolean(q && q.trim()));

  // Fetch real leaf eBay categories from eBay Commerce Taxonomy API (with shorter keyword fallbacks)
  const suggestedCategories = await suggestEbayCategories(
    categorySearchQuery,
    extraCategoryQueries
  );
  const primaryCat = suggestedCategories[0];

  // Validate & constraint-solve AI specifics against eBay's live Taxonomy rules
  // right away, AND enrich with eBay's high-traffic RECOMMENDED buyer-filter specifics
  // (Occasion, Pattern, Fabric Type, Closure, Accents, Season, Theme, Garment Care, etc.)
  let validatedSpecs = itemSpecifics;
  if (primaryCat?.categoryId) {
    try {
      const checked = await normalizeAndValidateEbayAspects({
        categoryId: primaryCat.categoryId,
        specs: itemSpecifics,
        title,
        description: descriptionPlain,
        brand,
        conditionChoice: resolvedCondition,
      });

      const textCorpus = [title, descriptionPlain, userFacts]
        .filter(Boolean)
        .join("\n");
      const rec = extractRecommendedEbayAspectsFromText({
        aspectsMeta: checked.aspectsMeta,
        existingSpecs: checked.specs,
        textCorpus,
      });
      validatedSpecs = rec.enrichedSpecs;

      let finalMissingRequired = checked.missingRequired;

      // Fast lightweight text-only Gemini pass (~1s, no images) to fill any remaining
      // genuinely supported high-traffic eBay filter specifics from exact allowed values
      if (apiKey && rec.unfilledHighValue.length >= 3 && validatedSpecs.length < 18) {
        try {
          const aspectCatalog = rec.unfilledHighValue.slice(0, 10).map((a) => ({
            name: a.name,
            mode: a.selectionOnly ? "SELECTION_ONLY" : "PREFERRED",
            allowedValues: a.allowedValues.slice(0, 20),
          }));
          const enrichPrompt = `You are an eBay Cassini SEO specialist. Fill ONLY the missing eBay Item Specifics below that are genuinely supported by the listing title & description. Skip any aspect that is uncertain or not applicable.
When allowedValues are provided, you MUST pick an exact value from allowedValues.

Listing Title: ${title}
Description: ${descriptionPlain.slice(0, 900)}
Already Filled Specifics: ${JSON.stringify(validatedSpecs)}
Missing eBay Recommended Filter Specifics:
${JSON.stringify(aspectCatalog)}

Return ONLY valid JSON: { "additionalSpecifics": [{ "name": "...", "value": "..." }] }`;

          const enrichRes = await generateGeminiJson<{
            additionalSpecifics?: Array<{ name?: string; value?: string }>;
          }>({
            task: "mapper",
            apiKey,
            parts: [{ text: enrichPrompt }],
          });
          const extras = Array.isArray(enrichRes.data?.additionalSpecifics)
            ? enrichRes.data.additionalSpecifics
                .filter(
                  (s): s is { name: string; value: string } =>
                    Boolean(s?.name?.trim() && s?.value?.trim())
                )
                .map((s) => ({ name: s.name.trim(), value: s.value.trim() }))
            : [];
          if (extras.length > 0) {
            const merged = [...validatedSpecs, ...extras];
            // Re-validate against cached Taxonomy rules so every enriched value is 100% compliant
            const rechecked = await normalizeAndValidateEbayAspects({
              categoryId: primaryCat.categoryId,
              specs: merged,
              title,
              description: descriptionPlain,
              brand,
              conditionChoice: resolvedCondition,
            });
            validatedSpecs = rechecked.specs;
            finalMissingRequired = rechecked.missingRequired;
          }
        } catch (enrichErr) {
          console.warn(
            "[/api/ai/listing-studio] Recommended aspect AI enrichment skipped:",
            enrichErr
          );
        }
      }

      // If any factual eBay-REQUIRED specific (e.g. Inseam, Waist Size, Size, US Shoe Size)
      // still couldn't be read from photos/text, surface it at the top as a highlighted empty field!
      if (finalMissingRequired.length > 0) {
        const existingKeys = new Set(
          validatedSpecs.map((s) => s.name.trim().toLowerCase())
        );
        const placeholders = finalMissingRequired
          .filter((reqName) => !existingKeys.has(reqName.toLowerCase()))
          .map((reqName) => ({ name: reqName, value: "" }));
        if (placeholders.length > 0) {
          validatedSpecs = [...placeholders, ...validatedSpecs];
        }
      }
    } catch (taxErr) {
      console.warn("[/api/ai/listing-studio] Taxonomy pre-check warning:", taxErr);
    }
  }

  // Smarter Item Specifics post-processing:
  // 1) Block hallucinated Size Type = "Maternity" or "Juniors" unless actually supported
  //    by title, description, seller notes, or an odd women's numeric size (1, 3, 5, 7, 9, 11, 13, 15).
  const fullListingContext = [title, descriptionPlain, userFacts]
    .filter(Boolean)
    .join(" ");
  const sizeSpecValue = (
    validatedSpecs.find((s) => s.name.trim().toLowerCase() === "size")?.value || ""
  ).trim();
  const isOddWomensNumericSize = /^(1|3|5|7|9|11|13|15)$/.test(sizeSpecValue);
  const deptSpecValue = (
    validatedSpecs.find((s) => s.name.trim().toLowerCase() === "department")?.value || ""
  ).trim();
  const isLikelyWomens =
    !deptSpecValue || /\bwomen|female|ladies|unisex/i.test(deptSpecValue);

  validatedSpecs = validatedSpecs.map((spec) => {
    if (spec.name.trim().toLowerCase() !== "size type") return spec;
    const val = spec.value.trim();
    if (
      /^maternity$/i.test(val) &&
      !/\b(maternity|pregnant|pregnancy|nursing)\b/i.test(fullListingContext)
    ) {
      return { ...spec, value: "Regular" };
    }
    if (
      /^juniors?$/i.test(val) &&
      !/\bjuniors?\b/i.test(fullListingContext) &&
      !(isOddWomensNumericSize && isLikelyWomens)
    ) {
      return { ...spec, value: "Regular" };
    }
    return spec;
  });

  // 2) Prioritize required placeholders + cross-listing critical fields under eBay's 30-specific cap
  //    so optional specifics never crowd out Brand, Size, Color, Department, Waist, Inseam, etc.
  const CRITICAL_SPEC_NAMES = new Set([
    "brand",
    "size",
    "us shoe size",
    "color",
    "department",
    "gender",
    "type",
    "style",
    "size type",
    "material",
    "waist size",
    "inseam",
    "chest size",
    "vintage",
    "model",
    "mpn",
    "occasion",
    "pattern",
    "sleeve length",
    "closure",
    "fabric type",
    "upper material",
    "language",
    "format",
  ]);
  const dedupedSpecs: Array<{ name: string; value: string }> = [];
  const seenFinal = new Set<string>();
  for (const s of validatedSpecs) {
    const key = s.name.trim().toLowerCase();
    if (!key || seenFinal.has(key)) continue;
    seenFinal.add(key);
    dedupedSpecs.push(s);
  }
  const emptyRequiredSpecs = dedupedSpecs.filter((s) => !s.value.trim());
  const criticalFilledSpecs = dedupedSpecs.filter(
    (s) => s.value.trim() && CRITICAL_SPEC_NAMES.has(s.name.trim().toLowerCase())
  );
  const optionalFilledSpecs = dedupedSpecs.filter(
    (s) => s.value.trim() && !CRITICAL_SPEC_NAMES.has(s.name.trim().toLowerCase())
  );
  validatedSpecs = [
    ...emptyRequiredSpecs,
    ...criticalFilledSpecs,
    ...optionalFilledSpecs,
  ].slice(0, 30);

  const safeConditionDescription =
    resolvedCondition === "new_sealed" || resolvedCondition === "new_with_tags"
      ? ""
      : sanitizeConditionDescriptionForEbay(conditionDescription);

  const facebookCopy = (
    ai.facebookCopy?.trim() ||
    `${title}\n\nCondition: ${conditionLabelMap[resolvedCondition]}${testedLine ? ` (${testedLine})` : ""}${flawsLine ? `\nFlaws noted: ${flawsLine}` : ""}${includedLine ? `\nIncludes: ${includedLine}` : ""}${measurementsLine ? `\nMeasurements: ${measurementsLine}` : ""}\n\nPrice: $${Math.round(suggestedPrice)} — Local pickup available. Message if interested!`
  ).trim();

  const encQ = encodeURIComponent(compQuery);
  const payload: ListingStudioDraftResponse = {
    mode,
    modelUsed,
    title,
    brand,
    conditionChoice: resolvedCondition,
    conditionDescription: safeConditionDescription,
    descriptionPlain,
    descriptionHtml,
    facebookCopy,
    categorySearchQuery,
    suggestedCategories,
    selectedCategoryId: primaryCat?.categoryId || "",
    selectedCategoryPath: primaryCat?.categoryPath || "",
    itemSpecifics: validatedSpecs,
    suggestedPrice,
    lowCompPrice,
    highCompPrice,
    floorPrice,
    weightOz,
    lengthIn,
    widthIn,
    heightIn,
    detectedScaleReading,
    scalePhotoIndices,
    detectedMeasurements,
    isMediaEligible: Boolean(ai.isMediaEligible),
    isLocalPickupRecommended,
    ebaySoldUrl: `https://www.ebay.com/sch/i.html?_nkw=${encQ}&LH_Sold=1&LH_Complete=1&_sop=13`,
    ebayActiveUrl: `https://www.ebay.com/sch/i.html?_nkw=${encQ}&_sop=15`,
    facebookSoldUrl: `https://www.facebook.com/marketplace/search/?query=${encQ}&availability=out%20of%20stock`,
    facebookActiveUrl: `https://www.facebook.com/marketplace/search/?query=${encQ}`,
  };

  return NextResponse.json(payload);
}
