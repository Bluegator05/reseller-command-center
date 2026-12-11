import { estimateShippingRates, type ShippingEstimateResult } from "./shipping";

export type AmazonCategoryKey =
  | "home_kitchen"
  | "toys_games"
  | "beauty_personal_care"
  | "health_household"
  | "grocery_gourmet"
  | "books"
  | "media_dvd_music"
  | "consumer_electronics"
  | "computers"
  | "electronics_accessories"
  | "office_products"
  | "tools_home_improvement"
  | "sports_outdoors"
  | "pet_supplies"
  | "baby_products"
  | "patio_lawn_garden"
  | "automotive"
  | "industrial_scientific"
  | "clothing_apparel"
  | "shoes_handbags"
  | "video_games"
  | "video_game_consoles"
  | "musical_instruments"
  | "arts_crafts"
  | "everything_else";

export type AmazonConditionType =
  | "new_new"
  | "used_like_new"
  | "used_very_good"
  | "used_good"
  | "collectible_like_new";

export type AmazonGatingStatus =
  | "ungated"
  | "approval_required"
  | "not_eligible"
  | "unknown";

/**
 * Amazon restriction messages that mean "you cannot get approved right now",
 * e.g. "You are not approved to list this brand and we are currently not
 * accepting applications". These are permanent blocks, not ungate candidates.
 */
const PERMANENT_BLOCK_PATTERNS: RegExp[] = [
  /not\s+(currently\s+)?accepting\s+(new\s+)?applications/i,
  /currently\s+not\s+accepting/i,
  /no\s+longer\s+accepting/i,
  /applications?\s+(are|is)\s+(currently\s+)?closed/i,
];

export function isPermanentBlockMessage(message: string): boolean {
  return PERMANENT_BLOCK_PATTERNS.some((re) => re.test(message));
}

/** Extra hard requirements (e.g. liability insurance) worth surfacing. */
export function detectGatingRequirementFlags(reasons: string[]): {
  permanentBlock: boolean;
  insuranceRequired: boolean;
} {
  return {
    permanentBlock: reasons.some(isPermanentBlockMessage),
    insuranceRequired: reasons.some((m) => /insurance/i.test(m)),
  };
}

export type AmazonSizeTier =
  | "small_standard"
  | "large_standard"
  | "large_bulky"
  | "extra_large_0_50"
  | "extra_large_50_70"
  | "extra_large_70_150"
  | "extra_large_150_plus";

export type AmazonVelocityGrade =
  | "rocket"
  | "fast_fba"
  | "moderate_fba"
  | "slow_fbm"
  | "very_slow_fbm"
  | "unknown";

export type AmazonVerdict =
  | "FBA_BUY"
  | "FBM_ONLY"
  | "GATED_APPLY"
  | "LOW_MARGIN"
  | "PASS";

export interface AmazonCategoryMeta {
  key: AmazonCategoryKey;
  label: string;
  /** Standard referral fee % (or tiered function) */
  referralLabel: string;
  isMedia: boolean;
  isApparel: boolean;
  /** Approximate active catalog size used to translate BSR into top-% & velocity */
  approxCatalogSize: number;
  /** Recommended maximum BSR for FBA replenishment */
  fbaSafeMaxBsr: number;
  /** Upper BSR where FBM long-tail still makes sense */
  fbmMaxBsr: number;
  /** Typical gating likelihood note for resellers */
  gatingNote: string;
}

export const AMAZON_CATEGORIES: Record<AmazonCategoryKey, AmazonCategoryMeta> = {
  home_kitchen: {
    key: "home_kitchen",
    label: "Home & Kitchen",
    referralLabel: "15%",
    isMedia: false,
    isApparel: false,
    approxCatalogSize: 32_000_000,
    fbaSafeMaxBsr: 120_000,
    fbmMaxBsr: 450_000,
    gatingNote: "Moderate brand gating; strong wholesale category.",
  },
  toys_games: {
    key: "toys_games",
    label: "Toys & Games",
    referralLabel: "15%",
    isMedia: false,
    isApparel: false,
    approxCatalogSize: 4_500_000,
    fbaSafeMaxBsr: 75_000,
    fbmMaxBsr: 250_000,
    gatingNote: "Major toy brands gated (10-unit distributor invoice unlocks many).",
  },
  beauty_personal_care: {
    key: "beauty_personal_care",
    label: "Beauty & Personal Care",
    referralLabel: "8% (≤$10) / 15%",
    isMedia: false,
    isApparel: false,
    approxCatalogSize: 6_500_000,
    fbaSafeMaxBsr: 80_000,
    fbmMaxBsr: 250_000,
    gatingNote: "Often gated + expiration date tracking required for FBA.",
  },
  health_household: {
    key: "health_household",
    label: "Health & Household",
    referralLabel: "8% (≤$10) / 15%",
    isMedia: false,
    isApparel: false,
    approxCatalogSize: 7_000_000,
    fbaSafeMaxBsr: 90_000,
    fbmMaxBsr: 280_000,
    gatingNote: "High replenishable volume; check expiration/hazmat rules.",
  },
  grocery_gourmet: {
    key: "grocery_gourmet",
    label: "Grocery & Gourmet Food",
    referralLabel: "8% (≤$15) / 15%",
    isMedia: false,
    isApparel: false,
    approxCatalogSize: 3_500_000,
    fbaSafeMaxBsr: 60_000,
    fbmMaxBsr: 180_000,
    gatingNote: "Meltable restrictions Apr 15–Oct 15; great repeat velocity.",
  },
  books: {
    key: "books",
    label: "Books",
    referralLabel: "15% + $1.80 VCF",
    isMedia: true,
    isApparel: false,
    approxCatalogSize: 45_000_000,
    fbaSafeMaxBsr: 350_000,
    fbmMaxBsr: 2_500_000,
    gatingNote: "Mostly ungated (watch select textbooks). Media Mail eligible for FBM.",
  },
  media_dvd_music: {
    key: "media_dvd_music",
    label: "Movies, TV, CDs & Vinyl",
    referralLabel: "15% + $1.80 VCF",
    isMedia: true,
    isApparel: false,
    approxCatalogSize: 6_000_000,
    fbaSafeMaxBsr: 60_000,
    fbmMaxBsr: 350_000,
    gatingNote: "DVDs often gated; CDs/Vinyl frequently auto-ungate on aged accounts.",
  },
  consumer_electronics: {
    key: "consumer_electronics",
    label: "Consumer Electronics",
    referralLabel: "8%",
    isMedia: false,
    isApparel: false,
    approxCatalogSize: 8_500_000,
    fbaSafeMaxBsr: 50_000,
    fbmMaxBsr: 200_000,
    gatingNote: "Low 8% referral fee; watch higher return rates & lithium battery rules.",
  },
  computers: {
    key: "computers",
    label: "Computers & Peripherals",
    referralLabel: "8%",
    isMedia: false,
    isApparel: false,
    approxCatalogSize: 4_000_000,
    fbaSafeMaxBsr: 35_000,
    fbmMaxBsr: 150_000,
    gatingNote: "Low 8% referral fee; verify brand authorization before bulk buying.",
  },
  electronics_accessories: {
    key: "electronics_accessories",
    label: "Electronics Accessories",
    referralLabel: "15% (≤$100) / 8%",
    isMedia: false,
    isApparel: false,
    approxCatalogSize: 6_000_000,
    fbaSafeMaxBsr: 60_000,
    fbmMaxBsr: 220_000,
    gatingNote: "Tiered fee: 15% up to $100, 8% on portion above $100.",
  },
  office_products: {
    key: "office_products",
    label: "Office Products",
    referralLabel: "15%",
    isMedia: false,
    isApparel: false,
    approxCatalogSize: 5_500_000,
    fbaSafeMaxBsr: 75_000,
    fbmMaxBsr: 250_000,
    gatingNote: "Excellent B2B / Amazon Business wholesale demand (ink, supplies).",
  },
  tools_home_improvement: {
    key: "tools_home_improvement",
    label: "Tools & Home Improvement",
    referralLabel: "15%",
    isMedia: false,
    isApparel: false,
    approxCatalogSize: 9_000_000,
    fbaSafeMaxBsr: 85_000,
    fbmMaxBsr: 300_000,
    gatingNote: "Strong wholesale margins; check weight/oversize FBA tiers.",
  },
  sports_outdoors: {
    key: "sports_outdoors",
    label: "Sports & Outdoors",
    referralLabel: "15%",
    isMedia: false,
    isApparel: false,
    approxCatalogSize: 12_000_000,
    fbaSafeMaxBsr: 90_000,
    fbmMaxBsr: 350_000,
    gatingNote: "Seasonal spikes; check oversize dims on gear.",
  },
  pet_supplies: {
    key: "pet_supplies",
    label: "Pet Supplies",
    referralLabel: "15%",
    isMedia: false,
    isApparel: false,
    approxCatalogSize: 4_000_000,
    fbaSafeMaxBsr: 60_000,
    fbmMaxBsr: 200_000,
    gatingNote: "Great repeat wholesale category; watch heavy bag FBA fees.",
  },
  baby_products: {
    key: "baby_products",
    label: "Baby Products",
    referralLabel: "8% (≤$10) / 15%",
    isMedia: false,
    isApparel: false,
    approxCatalogSize: 3_000_000,
    fbaSafeMaxBsr: 50_000,
    fbmMaxBsr: 160_000,
    gatingNote: "Safety/compliance docs often required for New baby gear.",
  },
  patio_lawn_garden: {
    key: "patio_lawn_garden",
    label: "Patio, Lawn & Garden",
    referralLabel: "15%",
    isMedia: false,
    isApparel: false,
    approxCatalogSize: 6_500_000,
    fbaSafeMaxBsr: 70_000,
    fbmMaxBsr: 250_000,
    gatingNote: "Strong spring/summer velocity; watch EPA pesticide rules.",
  },
  automotive: {
    key: "automotive",
    label: "Automotive Parts",
    referralLabel: "12%",
    isMedia: false,
    isApparel: false,
    approxCatalogSize: 10_000_000,
    fbaSafeMaxBsr: 75_000,
    fbmMaxBsr: 350_000,
    gatingNote: "Lower 12% referral fee; OEM replacement parts do well FBM too.",
  },
  industrial_scientific: {
    key: "industrial_scientific",
    label: "Industrial & Scientific",
    referralLabel: "12%",
    isMedia: false,
    isApparel: false,
    approxCatalogSize: 5_000_000,
    fbaSafeMaxBsr: 55_000,
    fbmMaxBsr: 220_000,
    gatingNote: "Lower 12% fee + strong Amazon Business (B2B) repeat orders.",
  },
  clothing_apparel: {
    key: "clothing_apparel",
    label: "Clothing & Accessories",
    referralLabel: "5% (<$15) / 10% (<$20) / 17%",
    isMedia: false,
    isApparel: true,
    approxCatalogSize: 28_000_000,
    fbaSafeMaxBsr: 100_000,
    fbmMaxBsr: 300_000,
    gatingNote: "Higher FBA return rate & apparel FBA fee surcharge.",
  },
  shoes_handbags: {
    key: "shoes_handbags",
    label: "Shoes, Handbags & Sunglasses",
    referralLabel: "15%",
    isMedia: false,
    isApparel: true,
    approxCatalogSize: 8_000_000,
    fbaSafeMaxBsr: 60_000,
    fbmMaxBsr: 200_000,
    gatingNote: "Major athletic brands strictly gated; invoice ungating common.",
  },
  video_games: {
    key: "video_games",
    label: "Video Games & Accessories",
    referralLabel: "15%",
    isMedia: false,
    isApparel: false,
    approxCatalogSize: 600_000,
    fbaSafeMaxBsr: 20_000,
    fbmMaxBsr: 80_000,
    gatingNote: "Smaller catalog—rank #50k here is MUCH slower than #50k in Books.",
  },
  video_game_consoles: {
    key: "video_game_consoles",
    label: "Video Game Consoles",
    referralLabel: "8%",
    isMedia: false,
    isApparel: false,
    approxCatalogSize: 100_000,
    fbaSafeMaxBsr: 10_000,
    fbmMaxBsr: 40_000,
    gatingNote: "Low 8% referral fee; Sony/Nintendo/Microsoft often gated.",
  },
  musical_instruments: {
    key: "musical_instruments",
    label: "Musical Instruments",
    referralLabel: "15%",
    isMedia: false,
    isApparel: false,
    approxCatalogSize: 1_200_000,
    fbaSafeMaxBsr: 25_000,
    fbmMaxBsr: 100_000,
    gatingNote: "Smaller catalog; accessories move fast, instruments often FBM.",
  },
  arts_crafts: {
    key: "arts_crafts",
    label: "Arts, Crafts & Sewing",
    referralLabel: "15%",
    isMedia: false,
    isApparel: false,
    approxCatalogSize: 5_000_000,
    fbaSafeMaxBsr: 70_000,
    fbmMaxBsr: 240_000,
    gatingNote: "Good lightweight wholesale replenishables (low FBA fees).",
  },
  everything_else: {
    key: "everything_else",
    label: "Everything Else / General",
    referralLabel: "15%",
    isMedia: false,
    isApparel: false,
    approxCatalogSize: 8_000_000,
    fbaSafeMaxBsr: 75_000,
    fbmMaxBsr: 250_000,
    gatingNote: "Default 15% referral fee estimate.",
  },
};

export const AMAZON_CATEGORY_LIST: AmazonCategoryMeta[] = Object.values(
  AMAZON_CATEGORIES
);

export function mapRawCategoryToKey(raw?: string | null): AmazonCategoryKey {
  if (!raw) return "everything_else";
  const s = raw.toLowerCase();
  if (s.includes("book")) return "books";
  if (s.includes("dvd") || s.includes("movie") || s.includes("vinyl") || s.includes("music") || s.includes("cd")) {
    return "media_dvd_music";
  }
  if (s.includes("console")) return "video_game_consoles";
  if (s.includes("video game") || s.includes("gaming")) return "video_games";
  if (s.includes("beauty") || s.includes("cosmetic") || s.includes("skin")) return "beauty_personal_care";
  if (s.includes("health") || s.includes("household") || s.includes("vitamin") || s.includes("supplement")) {
    return "health_household";
  }
  if (s.includes("grocery") || s.includes("food") || s.includes("gourmet")) return "grocery_gourmet";
  if (s.includes("toy") || s.includes("board game") || s.includes("game")) return "toys_games";
  if (s.includes("computer") || s.includes("laptop") || s.includes("pc")) return "computers";
  if (s.includes("electronic") && s.includes("accessor")) return "electronics_accessories";
  if (s.includes("electronic") || s.includes("camera") || s.includes("audio")) return "consumer_electronics";
  if (s.includes("office")) return "office_products";
  if (s.includes("tool") || s.includes("home improvement") || s.includes("hardware")) {
    return "tools_home_improvement";
  }
  if (s.includes("sport") || s.includes("outdoor")) return "sports_outdoors";
  if (s.includes("pet")) return "pet_supplies";
  if (s.includes("baby")) return "baby_products";
  if (s.includes("patio") || s.includes("lawn") || s.includes("garden")) return "patio_lawn_garden";
  if (s.includes("auto") || s.includes("car") || s.includes("motor")) return "automotive";
  if (s.includes("industrial") || s.includes("scientific") || s.includes("lab")) {
    return "industrial_scientific";
  }
  if (s.includes("shoe") || s.includes("handbag") || s.includes("sunglass")) return "shoes_handbags";
  if (s.includes("cloth") || s.includes("apparel") || s.includes("fashion")) return "clothing_apparel";
  if (s.includes("musical") || s.includes("instrument")) return "musical_instruments";
  if (s.includes("art") || s.includes("craft") || s.includes("sew")) return "arts_crafts";
  if (s.includes("home") || s.includes("kitchen") || s.includes("appliance")) return "home_kitchen";
  return "everything_else";
}

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

/**
 * Calculates Amazon US referral fee according to category rules (with $0.30 minimum).
 */
export function calculateReferralFee(
  salePrice: number,
  category: AmazonCategoryKey
): { fee: number; effectivePct: number } {
  const price = Math.max(0, salePrice);
  if (price <= 0) return { fee: 0, effectivePct: 0 };

  let rawFee = price * 0.15;

  switch (category) {
    case "consumer_electronics":
    case "computers":
    case "video_game_consoles":
      rawFee = price * 0.08;
      break;
    case "electronics_accessories":
      rawFee =
        price <= 100 ? price * 0.15 : 100 * 0.15 + (price - 100) * 0.08;
      break;
    case "beauty_personal_care":
    case "health_household":
    case "baby_products":
      rawFee = price <= 10 ? price * 0.08 : price * 0.15;
      break;
    case "grocery_gourmet":
      rawFee = price <= 15 ? price * 0.08 : price * 0.15;
      break;
    case "automotive":
    case "industrial_scientific":
      rawFee = price * 0.12;
      break;
    case "clothing_apparel":
      if (price < 15) rawFee = price * 0.05;
      else if (price < 20) rawFee = price * 0.1;
      else rawFee = price * 0.17;
      break;
    default:
      rawFee = price * 0.15;
      break;
  }

  const fee = round2(Math.max(0.3, rawFee));
  const effectivePct = round2((fee / price) * 100);
  return { fee, effectivePct };
}

export interface FbaSizeTierResult {
  tier: AmazonSizeTier;
  tierLabel: string;
  isOversize: boolean;
  unitWeightOz: number;
  unitWeightLb: number;
  dimWeightLb: number;
  billableWeightOz: number;
  billableWeightLb: number;
  cubicFt: number;
  longestSideIn: number;
  medianSideIn: number;
  shortestSideIn: number;
  lengthPlusGirthIn: number;
}

/**
 * Classifies package into Amazon US FBA Size Tiers.
 * Note: Amazon FBA dimensional weight uses divisor 139 (L * W * H / 139).
 */
export function classifyFbaSizeTier(input: {
  weightOz: number;
  lengthIn: number;
  widthIn: number;
  heightIn: number;
}): FbaSizeTierResult {
  const unitWeightOz = Math.max(1, input.weightOz || 12);
  const unitWeightLb = unitWeightOz / 16;
  const dims = [
    Math.max(0.1, input.lengthIn || 8),
    Math.max(0.1, input.widthIn || 6),
    Math.max(0.1, input.heightIn || 2),
  ].sort((a, b) => b - a);

  const [longest, median, shortest] = dims;
  const lengthPlusGirth = longest + 2 * (median + shortest);
  const cubicIn = longest * median * shortest;
  const cubicFt = cubicIn / 1728;
  const dimWeightLb = cubicIn / 139;

  // Small Standard: <= 16 oz (1 lb), <= 15" x 12" x 0.75" (uses unit weight only)
  if (
    unitWeightOz <= 16 &&
    longest <= 15 &&
    median <= 12 &&
    shortest <= 0.75
  ) {
    return {
      tier: "small_standard",
      tierLabel: "Small Standard",
      isOversize: false,
      unitWeightOz: round2(unitWeightOz),
      unitWeightLb: round2(unitWeightLb),
      dimWeightLb: round2(dimWeightLb),
      billableWeightOz: Math.ceil(unitWeightOz),
      billableWeightLb: round2(Math.ceil(unitWeightOz) / 16),
      cubicFt: round2(cubicFt),
      longestSideIn: round2(longest),
      medianSideIn: round2(median),
      shortestSideIn: round2(shortest),
      lengthPlusGirthIn: round2(lengthPlusGirth),
    };
  }

  // Large Standard: <= 20 lb, <= 18" x 14" x 8"
  // Shipping weight is greater of unit weight or dim weight
  if (unitWeightLb <= 20 && longest <= 18 && median <= 14 && shortest <= 8) {
    const billableLb = Math.max(unitWeightLb, dimWeightLb);
    const billableOz = Math.ceil(billableLb * 16);
    return {
      tier: "large_standard",
      tierLabel: "Large Standard",
      isOversize: false,
      unitWeightOz: round2(unitWeightOz),
      unitWeightLb: round2(unitWeightLb),
      dimWeightLb: round2(dimWeightLb),
      billableWeightOz: billableOz,
      billableWeightLb: round2(billableOz / 16),
      cubicFt: round2(cubicFt),
      longestSideIn: round2(longest),
      medianSideIn: round2(median),
      shortestSideIn: round2(shortest),
      lengthPlusGirthIn: round2(lengthPlusGirth),
    };
  }

  // Large Bulky: <= 50 lb, longest <= 59", median <= 33", shortest <= 33", L+G <= 130"
  const billableLb = Math.ceil(Math.max(unitWeightLb, dimWeightLb));
  if (
    billableLb <= 50 &&
    longest <= 59 &&
    median <= 33 &&
    shortest <= 33 &&
    lengthPlusGirth <= 130
  ) {
    return {
      tier: "large_bulky",
      tierLabel: "Large Bulky (Oversize)",
      isOversize: true,
      unitWeightOz: round2(unitWeightOz),
      unitWeightLb: round2(unitWeightLb),
      dimWeightLb: round2(dimWeightLb),
      billableWeightOz: billableLb * 16,
      billableWeightLb: billableLb,
      cubicFt: round2(cubicFt),
      longestSideIn: round2(longest),
      medianSideIn: round2(median),
      shortestSideIn: round2(shortest),
      lengthPlusGirthIn: round2(lengthPlusGirth),
    };
  }

  // Extra-Large tiers
  let tier: AmazonSizeTier = "extra_large_0_50";
  let tierLabel = "Extra-Large (0–50 lb)";
  if (billableLb > 150) {
    tier = "extra_large_150_plus";
    tierLabel = "Extra-Large (150+ lb)";
  } else if (billableLb > 70) {
    tier = "extra_large_70_150";
    tierLabel = "Extra-Large (70–150 lb)";
  } else if (billableLb > 50) {
    tier = "extra_large_50_70";
    tierLabel = "Extra-Large (50–70 lb)";
  }

  return {
    tier,
    tierLabel,
    isOversize: true,
    unitWeightOz: round2(unitWeightOz),
    unitWeightLb: round2(unitWeightLb),
    dimWeightLb: round2(dimWeightLb),
    billableWeightOz: billableLb * 16,
    billableWeightLb: billableLb,
    cubicFt: round2(cubicFt),
    longestSideIn: round2(longest),
    medianSideIn: round2(median),
    shortestSideIn: round2(shortest),
    lengthPlusGirthIn: round2(lengthPlusGirth),
  };
}

/**
 * Estimates Amazon US FBA Pick & Pack fulfillment fee (2025/2026 schedule).
 * Includes automatic Low-Price FBA discount (<$10), Apparel rate, and optional Q4 Peak surcharge.
 */
export function estimateFbaFulfillmentFee(params: {
  sizeTier: FbaSizeTierResult;
  salePrice: number;
  isApparel: boolean;
  isPeakSeason: boolean;
}): { fee: number; isLowPriceFba: boolean; note: string } {
  const { sizeTier, salePrice, isApparel, isPeakSeason } = params;
  const oz = sizeTier.billableWeightOz;
  const lb = sizeTier.billableWeightLb;
  const isLowPriceFba = salePrice > 0 && salePrice < 10 && !sizeTier.isOversize;

  let base = 0;

  if (sizeTier.tier === "small_standard") {
    if (oz <= 2) base = 3.06;
    else if (oz <= 4) base = 3.15;
    else if (oz <= 6) base = 3.24;
    else if (oz <= 8) base = 3.33;
    else if (oz <= 10) base = 3.43;
    else if (oz <= 12) base = 3.53;
    else if (oz <= 14) base = 3.6;
    else base = 3.65;
    if (isApparel) base += 0.35;
  } else if (sizeTier.tier === "large_standard") {
    if (oz <= 4) base = 3.68;
    else if (oz <= 8) base = 3.9;
    else if (oz <= 12) base = 4.15;
    else if (oz <= 16) base = 4.55;
    else if (lb <= 1.25) base = 4.99;
    else if (lb <= 1.5) base = 5.37;
    else if (lb <= 1.75) base = 5.52;
    else if (lb <= 2) base = 5.77;
    else if (lb <= 2.25) base = 5.87;
    else if (lb <= 2.5) base = 6.05;
    else if (lb <= 2.75) base = 6.21;
    else if (lb <= 3) base = 6.62;
    else {
      // 3+ lb: $6.92 + $0.08 per 4oz above 3 lb
      const extraQuarterLbs = Math.ceil((lb - 3) * 4);
      base = 6.92 + extraQuarterLbs * 0.08;
    }
    if (isApparel) base += 0.45;
  } else if (sizeTier.tier === "large_bulky") {
    base = 9.61 + Math.max(0, Math.ceil(lb) - 1) * 0.38;
  } else if (sizeTier.tier === "extra_large_0_50") {
    base = 26.33 + Math.max(0, Math.ceil(lb) - 1) * 0.38;
  } else if (sizeTier.tier === "extra_large_50_70") {
    base = 40.12 + Math.max(0, Math.ceil(lb) - 51) * 0.75;
  } else if (sizeTier.tier === "extra_large_70_150") {
    base = 54.81 + Math.max(0, Math.ceil(lb) - 71) * 0.75;
  } else {
    base = 194.95 + Math.max(0, Math.ceil(lb) - 151) * 0.19;
  }

  // Low-Price FBA saves ~$0.77/unit on eligible standard-size items under $10
  if (isLowPriceFba) {
    base = Math.max(2.29, base - 0.77);
  }

  // Peak season fulfillment surcharge (Oct 15 - Jan 14)
  if (isPeakSeason) {
    base += sizeTier.isOversize ? 1.0 : 0.25;
  }

  const notes: string[] = [sizeTier.tierLabel];
  if (isLowPriceFba) notes.push("Low-Price FBA (<$10 discount)");
  if (isApparel) notes.push("Apparel rate");
  if (isPeakSeason) notes.push("Q4 Peak rate");

  return {
    fee: round2(base),
    isLowPriceFba,
    note: notes.join(" · "),
  };
}

export interface BsrVelocityEstimate {
  bsr: number | null;
  topPercent: number | null;
  estMonthlySalesLow: number | null;
  estMonthlySalesHigh: number | null;
  estMonthlySalesMid: number | null;
  estDaysToSell: number | null;
  estMonthsInStorage: number;
  grade: AmazonVelocityGrade;
  gradeLabel: string;
  guidance: string;
  agedStorageRisk: boolean;
}

/**
 * Translates a category + BSR + competing FBA offer count into velocity,
 * estimated monthly sales, and estimated days to sell your share.
 */
export function estimateBsrVelocity(params: {
  bsr: number | null | undefined;
  category: AmazonCategoryKey;
  fbaSellerCount?: number | null;
  amazonOnListing?: boolean;
}): BsrVelocityEstimate {
  const { bsr, category, fbaSellerCount, amazonOnListing } = params;
  const meta = AMAZON_CATEGORIES[category];

  if (!bsr || bsr <= 0) {
    return {
      bsr: null,
      topPercent: null,
      estMonthlySalesLow: null,
      estMonthlySalesHigh: null,
      estMonthlySalesMid: null,
      estDaysToSell: null,
      estMonthsInStorage: 2,
      grade: "unknown",
      gradeLabel: "Rank Not Entered",
      guidance:
        "Enter BSR or connect SP-API to evaluate FBA speed vs. FBM long-tail hold.",
      agedStorageRisk: false,
    };
  }

  const topPctRaw = (bsr / meta.approxCatalogSize) * 100;
  const topPercent = round2(Math.min(100, Math.max(0.01, topPctRaw)));

  // Power-law curve anchored to category FBA safe cutoff (~30-45 sales/mo at fbaSafeMaxBsr)
  const ratio = bsr / meta.fbaSafeMaxBsr;
  let midMonthly: number;
  if (ratio <= 0.1) {
    midMonthly = Math.round(450 / Math.max(0.08, Math.pow(ratio, 0.72)));
  } else if (ratio <= 0.35) {
    midMonthly = Math.round(110 / Math.pow(ratio, 0.95));
  } else if (ratio <= 1.0) {
    midMonthly = Math.round(32 / Math.pow(ratio, 1.1));
  } else if (ratio <= 3.0) {
    midMonthly = Math.max(3, Math.round(30 / Math.pow(ratio, 1.35)));
  } else {
    midMonthly = Math.max(0.5, round2(8 / Math.pow(ratio / 2.5, 1.45)));
  }

  // Cap unrealistically extreme estimates for #1 ranks
  midMonthly = Math.min(15000, midMonthly);
  const lowMonthly =
    midMonthly < 2 ? round2(midMonthly * 0.5) : Math.max(1, Math.round(midMonthly * 0.65));
  const highMonthly =
    midMonthly < 2 ? round2(midMonthly * 1.6) : Math.max(lowMonthly + 1, Math.round(midMonthly * 1.4));

  // Estimate your share of Buy Box rotation
  const effectiveCompetitors =
    Math.max(1, (fbaSellerCount ?? 3) + 1) + (amazonOnListing ? 4 : 0);
  const yourMonthlyShare = Math.max(0.15, midMonthly / effectiveCompetitors);
  const estDaysToSell = Math.min(365, Math.max(1, Math.round(30 / yourMonthlyShare)));
  const estMonthsInStorage = Math.max(1, Math.min(12, Math.ceil(estDaysToSell / 30)));
  const agedStorageRisk = estDaysToSell >= 150;

  let grade: AmazonVelocityGrade;
  let gradeLabel: string;
  let guidance: string;

  if (bsr <= meta.fbaSafeMaxBsr * 0.25) {
    grade = "rocket";
    gradeLabel = "Rocket Velocity (Top Tier FBA)";
    guidance =
      "High daily turnover. Ideal for FBA replenishment—watch Buy Box competition & Amazon Retail.";
  } else if (bsr <= meta.fbaSafeMaxBsr) {
    grade = "fast_fba";
    gradeLabel = "Fast — FBA Ideal";
    guidance =
      "Healthy sales velocity for FBA. Minimal storage fee drag when buying 30–60 days of stock.";
  } else if (bsr <= meta.fbaSafeMaxBsr * 1.8) {
    grade = "moderate_fba";
    gradeLabel = "Moderate — FBA Test / Small Qty";
    guidance =
      "Decent velocity, but send small test quantities (5–10 units) to avoid aged-inventory surcharges.";
  } else if (bsr <= meta.fbmMaxBsr) {
    grade = "slow_fbm";
    gradeLabel = "Slow — FBM Recommended";
    guidance =
      "Too slow for FBA storage fees. Hold in your own bins and list FBM instead.";
  } else {
    grade = "very_slow_fbm";
    gradeLabel = "Very Slow — Long-Tail FBM Only";
    guidance =
      "Expect months between sales. Never send to FBA (storage + 181-day aged fees will wipe out margin).";
  }

  return {
    bsr,
    topPercent,
    estMonthlySalesLow: lowMonthly,
    estMonthlySalesHigh: highMonthly,
    estMonthlySalesMid: midMonthly,
    estDaysToSell,
    estMonthsInStorage,
    grade,
    gradeLabel,
    guidance,
    agedStorageRisk,
  };
}

export interface AmazonProfitInput {
  salePrice: number;
  unitCost: number;
  packSize?: number;
  category: AmazonCategoryKey;
  condition?: AmazonConditionType;
  bsr?: number | null;
  weightOz: number;
  lengthIn: number;
  widthIn: number;
  heightIn: number;
  /** Live SP-API overrides when connected */
  liveReferralFee?: number | null;
  liveVariableClosingFee?: number | null;
  liveFbaFulfillmentFee?: number | null;
  /** Seller cost assumptions */
  inboundPerLb?: number;
  inboundPlacementPerUnit?: number;
  prepCostPerUnit?: number;
  fbmPackingSupplies?: number;
  returnReservePct?: number;
  isPeakSeason?: boolean;
  isIndividualPlan?: boolean;
  isMediaMailEligible?: boolean;
  /** Gating & competition */
  gatingStatus?: AmazonGatingStatus;
  fbaSellerCount?: number | null;
  fbmSellerCount?: number | null;
  amazonOnListing?: boolean;
  /** Seller buy targets */
  minProfitUsd?: number;
  minRoiPct?: number;
  maxFbaDaysToSell?: number;
}

export interface ChannelProfitBreakdown {
  referralFee: number;
  referralEffectivePct: number;
  variableClosingFee: number;
  fulfillmentOrShippingFee: number;
  fulfillmentNote: string;
  monthlyStorageFee: number;
  storageMonthsAssumed: number;
  inboundShippingFee: number;
  inboundPlacementFee: number;
  prepAndSuppliesCost: number;
  returnReserveFee: number;
  individualPlanFee: number;
  totalAmazonFees: number;
  totalAllCosts: number;
  netProfit: number;
  roiPct: number;
  marginPct: number;
  breakevenPrice: number;
  maxBuyCostForTargetRoi: number;
}

export interface AmazonProfitAnalysis {
  salePrice: number;
  effectiveUnitCost: number;
  sizeTier: FbaSizeTierResult;
  velocity: BsrVelocityEstimate;
  fbmShippingQuotes: ShippingEstimateResult;
  fba: ChannelProfitBreakdown;
  fbm: ChannelProfitBreakdown;
  feeSource: "live_sp_api" | "us_schedule_estimate";
  verdict: AmazonVerdict;
  verdictLabel: string;
  verdictReason: string;
  recommendedChannel: "fba" | "fbm" | "none";
  recommendedTestOrderQty: number;
  recommendedTestOrderSpend: number;
  warnings: string[];
}

export function analyzeAmazonProfit(
  input: AmazonProfitInput
): AmazonProfitAnalysis {
  const salePrice = Math.max(0, input.salePrice || 0);
  const packSize = Math.max(1, Math.round(input.packSize || 1));
  const effectiveUnitCost = round2(Math.max(0, input.unitCost || 0) * packSize);
  const catMeta = AMAZON_CATEGORIES[input.category];

  const inboundPerLb = input.inboundPerLb ?? 0.65;
  const inboundPlacementPerUnit = input.inboundPlacementPerUnit ?? 0;
  const prepCostPerUnit = input.prepCostPerUnit ?? 0.25;
  const fbmPackingSupplies = input.fbmPackingSupplies ?? 0.45;
  const returnReservePct = input.returnReservePct ?? 2;
  const isPeakSeason = input.isPeakSeason ?? false;
  const individualPlanFee = input.isIndividualPlan ? 0.99 : 0;
  const minProfitUsd = input.minProfitUsd ?? 4;
  const minRoiPct = input.minRoiPct ?? 25;
  const maxFbaDaysToSell = input.maxFbaDaysToSell ?? 90;
  const gatingStatus = input.gatingStatus ?? "unknown";

  const sizeTier = classifyFbaSizeTier({
    weightOz: input.weightOz,
    lengthIn: input.lengthIn,
    widthIn: input.widthIn,
    heightIn: input.heightIn,
  });

  const velocity = estimateBsrVelocity({
    bsr: input.bsr,
    category: input.category,
    fbaSellerCount: input.fbaSellerCount,
    amazonOnListing: input.amazonOnListing,
  });

  const hasLiveFees =
    typeof input.liveReferralFee === "number" &&
    typeof input.liveFbaFulfillmentFee === "number";

  // Referral & Variable Closing Fees
  const estReferral = calculateReferralFee(salePrice, input.category);
  const referralFee =
    typeof input.liveReferralFee === "number"
      ? round2(input.liveReferralFee)
      : estReferral.fee;
  const referralEffectivePct =
    salePrice > 0 ? round2((referralFee / salePrice) * 100) : 0;

  const variableClosingFee =
    typeof input.liveVariableClosingFee === "number"
      ? round2(input.liveVariableClosingFee)
      : catMeta.isMedia
      ? 1.8
      : 0;

  // FBA Fulfillment Fee
  const estFbaFee = estimateFbaFulfillmentFee({
    sizeTier,
    salePrice,
    isApparel: catMeta.isApparel,
    isPeakSeason,
  });
  const fbaFulfillmentFee =
    typeof input.liveFbaFulfillmentFee === "number"
      ? round2(input.liveFbaFulfillmentFee)
      : estFbaFee.fee;

  // FBA Monthly Storage Fee (Jan-Sep vs Peak Oct-Dec)
  const monthlyStorageRatePerCuFt = sizeTier.isOversize
    ? isPeakSeason
      ? 1.4
      : 0.56
    : isPeakSeason
    ? 2.4
    : 0.78;
  const fbaStoragePerMonth = Math.max(
    0.01,
    sizeTier.cubicFt * monthlyStorageRatePerCuFt
  );
  const fbaStorageTotal = round2(fbaStoragePerMonth * velocity.estMonthsInStorage);

  // Inbound SPD shipping to Amazon FC (by unit weight)
  const inboundShippingFee = round2(
    Math.max(0.25, sizeTier.unitWeightLb * inboundPerLb)
  );
  const returnReserveFee = round2(salePrice * (returnReservePct / 100));

  const fbaTotalAmazonFees = round2(
    referralFee +
      variableClosingFee +
      fbaFulfillmentFee +
      fbaStorageTotal +
      inboundPlacementPerUnit +
      individualPlanFee
  );
  const fbaTotalAllCosts = round2(
    effectiveUnitCost +
      fbaTotalAmazonFees +
      inboundShippingFee +
      prepCostPerUnit +
      returnReserveFee
  );
  const fbaNetProfit = round2(salePrice - fbaTotalAllCosts);
  const fbaCapitalInvested = effectiveUnitCost + inboundShippingFee + prepCostPerUnit;
  const fbaRoiPct =
    fbaCapitalInvested > 0
      ? round2((fbaNetProfit / fbaCapitalInvested) * 100)
      : 0;
  const fbaMarginPct =
    salePrice > 0 ? round2((fbaNetProfit / salePrice) * 100) : 0;

  // Breakeven price approximation: fixed costs / (1 - refRate - returnRate)
  const refDecimal = referralEffectivePct / 100 || 0.15;
  const varRate = Math.min(0.85, refDecimal + returnReservePct / 100);
  const fbaFixed =
    effectiveUnitCost +
    variableClosingFee +
    fbaFulfillmentFee +
    fbaStorageTotal +
    inboundShippingFee +
    inboundPlacementPerUnit +
    prepCostPerUnit +
    individualPlanFee;
  const fbaBreakevenPrice = round2(fbaFixed / Math.max(0.15, 1 - varRate));

  // Max buy cost to achieve target ROI (and minProfitUsd)
  const fbaNonProductCosts =
    fbaTotalAmazonFees + inboundShippingFee + prepCostPerUnit + returnReserveFee;
  const maxBuyCostFbaByRoi =
    (salePrice - fbaNonProductCosts - (minRoiPct / 100) * (inboundShippingFee + prepCostPerUnit)) /
    (1 + minRoiPct / 100);
  const maxBuyCostFbaByProfit = salePrice - fbaNonProductCosts - minProfitUsd;
  const fbaMaxBuyCost = round2(
    Math.max(0, Math.min(maxBuyCostFbaByRoi, maxBuyCostFbaByProfit))
  );

  // FBM Shipping (using existing shipping.ts — strictly NO USPS Priority!)
  const fbmShippingQuotes = estimateShippingRates({
    weightOz: input.weightOz || 12,
    lengthIn: input.lengthIn || 8,
    widthIn: input.widthIn || 6,
    heightIn: input.heightIn || 2,
    isMediaEligible: input.isMediaMailEligible ?? catMeta.isMedia,
  });
  const fbmShippingCost = round2(fbmShippingQuotes.cheapest.price);
  const fbmTotalAmazonFees = round2(
    referralFee + variableClosingFee + individualPlanFee
  );
  const fbmTotalAllCosts = round2(
    effectiveUnitCost +
      fbmTotalAmazonFees +
      fbmShippingCost +
      fbmPackingSupplies +
      returnReserveFee
  );
  const fbmNetProfit = round2(salePrice - fbmTotalAllCosts);
  const fbmCapitalInvested = effectiveUnitCost + fbmPackingSupplies;
  const fbmRoiPct =
    fbmCapitalInvested > 0
      ? round2((fbmNetProfit / fbmCapitalInvested) * 100)
      : 0;
  const fbmMarginPct =
    salePrice > 0 ? round2((fbmNetProfit / salePrice) * 100) : 0;

  const fbmFixed =
    effectiveUnitCost +
    variableClosingFee +
    fbmShippingCost +
    fbmPackingSupplies +
    individualPlanFee;
  const fbmBreakevenPrice = round2(fbmFixed / Math.max(0.15, 1 - varRate));

  const fbmNonProductCosts =
    fbmTotalAmazonFees + fbmShippingCost + fbmPackingSupplies + returnReserveFee;
  const maxBuyCostFbmByRoi =
    (salePrice - fbmNonProductCosts - (minRoiPct / 100) * fbmPackingSupplies) /
    (1 + minRoiPct / 100);
  const maxBuyCostFbmByProfit = salePrice - fbmNonProductCosts - minProfitUsd;
  const fbmMaxBuyCost = round2(
    Math.max(0, Math.min(maxBuyCostFbmByRoi, maxBuyCostFbmByProfit))
  );

  const fba: ChannelProfitBreakdown = {
    referralFee,
    referralEffectivePct,
    variableClosingFee,
    fulfillmentOrShippingFee: fbaFulfillmentFee,
    fulfillmentNote: hasLiveFees
      ? `${sizeTier.tierLabel} · Live Amazon Fees API`
      : estFbaFee.note,
    monthlyStorageFee: fbaStorageTotal,
    storageMonthsAssumed: velocity.estMonthsInStorage,
    inboundShippingFee,
    inboundPlacementFee: round2(inboundPlacementPerUnit),
    prepAndSuppliesCost: round2(prepCostPerUnit),
    returnReserveFee,
    individualPlanFee,
    totalAmazonFees: fbaTotalAmazonFees,
    totalAllCosts: fbaTotalAllCosts,
    netProfit: fbaNetProfit,
    roiPct: fbaRoiPct,
    marginPct: fbaMarginPct,
    breakevenPrice: fbaBreakevenPrice,
    maxBuyCostForTargetRoi: fbaMaxBuyCost,
  };

  const fbm: ChannelProfitBreakdown = {
    referralFee,
    referralEffectivePct,
    variableClosingFee,
    fulfillmentOrShippingFee: fbmShippingCost,
    fulfillmentNote: `${fbmShippingQuotes.cheapest.label} (${fbmShippingQuotes.cheapest.billableLb} lb billable)`,
    monthlyStorageFee: 0,
    storageMonthsAssumed: 0,
    inboundShippingFee: 0,
    inboundPlacementFee: 0,
    prepAndSuppliesCost: round2(fbmPackingSupplies),
    returnReserveFee,
    individualPlanFee,
    totalAmazonFees: fbmTotalAmazonFees,
    totalAllCosts: fbmTotalAllCosts,
    netProfit: fbmNetProfit,
    roiPct: fbmRoiPct,
    marginPct: fbmMarginPct,
    breakevenPrice: fbmBreakevenPrice,
    maxBuyCostForTargetRoi: fbmMaxBuyCost,
  };

  // Risk warnings
  const warnings: string[] = [];
  const isUnranked = velocity.bsr === null;
  if (isUnranked) {
    warnings.push(
      "No Amazon Sales Rank (BSR) returned — listing may have zero recent sales. Verify real demand on Keepa before buying and do NOT send unranked items to FBA."
    );
  }
  if (input.amazonOnListing) {
    warnings.push(
      "Amazon Retail is selling on this listing — check Keepa to see if Amazon shares the Buy Box before buying."
    );
  }
  if (velocity.agedStorageRisk) {
    warnings.push(
      `Slow velocity (~${velocity.estDaysToSell} days/sale): FBA risks 181-day aged-inventory surcharges. Prefer FBM.`
    );
  }
  if (sizeTier.isOversize) {
    warnings.push(
      `Oversize tier (${sizeTier.tierLabel}): high FBA fulfillment & storage fees — compare FBM UPS/FedEx carefully.`
    );
  }
  if (input.fbaSellerCount !== null && input.fbaSellerCount !== undefined) {
    if (input.fbaSellerCount === 1) {
      warnings.push(
        "Only 1 FBA seller on listing — verify it is NOT a private-label or IP-enforced brand before sourcing."
      );
    } else if (input.fbaSellerCount >= 20) {
      warnings.push(
        `Crowded listing (${input.fbaSellerCount} FBA sellers) — price tanking risk is high.`
      );
    }
  }
  if (gatingStatus === "unknown") {
    warnings.push(
      "Gating not verified via SP-API yet — click 'Check Gating in Seller Central' before purchasing."
    );
  }

  // Verdict logic
  const fbaMeetsTargets =
    fba.netProfit >= minProfitUsd && fba.roiPct >= minRoiPct;
  const fbmMeetsTargets =
    fbm.netProfit >= minProfitUsd && fbm.roiPct >= minRoiPct;
  const isSlowForFba =
    velocity.grade === "slow_fbm" ||
    velocity.grade === "very_slow_fbm" ||
    (velocity.estDaysToSell !== null && velocity.estDaysToSell > maxFbaDaysToSell);

  let verdict: AmazonVerdict;
  let verdictLabel: string;
  let verdictReason: string;
  let recommendedChannel: "fba" | "fbm" | "none" = "none";

  if (gatingStatus === "not_eligible") {
    verdict = "PASS";
    verdictLabel = "BLOCKED — Can't Ungate";
    verdictReason =
      "Amazon reports you cannot list this ASIN/condition right now (brand not accepting applications or account ineligible). Do not buy for Amazon — mark it Blocked in the Gating Tracker.";
  } else if (gatingStatus === "approval_required") {
    if (fbaMeetsTargets || fbmMeetsTargets) {
      verdict = "GATED_APPLY";
      verdictLabel = "GATED — Worth Ungating";
      verdictReason = `Profitable (${fbaMeetsTargets ? `FBA $${fba.netProfit.toFixed(2)} / ${fba.roiPct}% ROI` : `FBM $${fbm.netProfit.toFixed(2)} / ${fbm.roiPct}% ROI`}), but approval is required. Open the Gate link to see the exact unit requirement (often 10 units, some brands 400+), then log it in the Gating Tracker.`;
      recommendedChannel =
        fbaMeetsTargets && !isSlowForFba && !isUnranked ? "fba" : "fbm";
    } else {
      verdict = "PASS";
      verdictLabel = "PASS — Gated & Low Margin";
      verdictReason =
        "Requires category/brand approval AND misses profit/ROI targets.";
    }
  } else if (isUnranked && (fbaMeetsTargets || fbmMeetsTargets)) {
    verdict = "FBM_ONLY";
    verdictLabel = "UNRANKED — Verify Keepa";
    verdictReason = `Margins look strong (FBA $${fba.netProfit.toFixed(2)} / FBM $${fbm.netProfit.toFixed(2)}), but Amazon returned NO sales rank (possible zero-sales listing). Check Keepa before ordering and avoid FBA storage.`;
    recommendedChannel = "fbm";
  } else if (fbaMeetsTargets && !isSlowForFba) {
    if (fbmMeetsTargets && fbm.netProfit > fba.netProfit + 3 && sizeTier.isOversize) {
      verdict = "FBM_ONLY";
      verdictLabel = "FBM BETTER — Oversize Savings";
      verdictReason = `Oversize FBA fees eat $${fba.fulfillmentOrShippingFee.toFixed(2)}/unit; FBM beats FBA by $${(fbm.netProfit - fba.netProfit).toFixed(2)}/unit.`;
      recommendedChannel = "fbm";
    } else {
      verdict = "FBA_BUY";
      verdictLabel = "FBA BUY";
      verdictReason = `Clears targets ($${fba.netProfit.toFixed(2)} net · ${fba.roiPct}% ROI) with FBA-safe sales velocity.`;
      recommendedChannel = "fba";
    }
  } else if (fbmMeetsTargets && isSlowForFba) {
    verdict = "FBM_ONLY";
    verdictLabel = "FBM-ONLY — Too Slow for FBA";
    verdictReason = `BSR is slow (${velocity.gradeLabel}), so FBA storage fees are risky—but FBM clears $${fbm.netProfit.toFixed(2)} net (${fbm.roiPct}% ROI) from your own bins.`;
    recommendedChannel = "fbm";
  } else if (fbmMeetsTargets && !fbaMeetsTargets) {
    verdict = "FBM_ONLY";
    verdictLabel = "FBM-ONLY — Fees Favor FBM";
    verdictReason = `FBA fees drop profit to $${fba.netProfit.toFixed(2)}, while FBM clears $${fbm.netProfit.toFixed(2)} net (${fbm.roiPct}% ROI).`;
    recommendedChannel = "fbm";
  } else if (fba.netProfit > 0 || fbm.netProfit > 0) {
    verdict = "LOW_MARGIN";
    verdictLabel = "LOW MARGIN — Negotiate Cost";
    const bestMaxBuy = Math.max(fba.maxBuyCostForTargetRoi, fbm.maxBuyCostForTargetRoi);
    verdictReason = `Positive profit, but below your $${minProfitUsd} / ${minRoiPct}% ROI floor. Negotiate unit cost down to $${bestMaxBuy.toFixed(2)} or less.`;
  } else {
    verdict = "PASS";
    verdictLabel = "PASS — Unprofitable";
    verdictReason = `Loses money after Amazon fees (FBA $${fba.netProfit.toFixed(2)} / FBM $${fbm.netProfit.toFixed(2)}).`;
  }

  // Test order quantity sizing (conservative 30-45 day velocity test batch, capped safely for Order #1)
  let recommendedTestOrderQty = 0;
  if (recommendedChannel === "fba") {
    const sharePerMonth =
      velocity.estMonthlySalesMid && velocity.estDaysToSell
        ? Math.max(1, Math.round(30 / velocity.estDaysToSell))
        : 6;
    recommendedTestOrderQty = Math.min(18, Math.max(6, Math.round(sharePerMonth * 1.1)));
  } else if (recommendedChannel === "fbm") {
    recommendedTestOrderQty =
      isUnranked || velocity.grade === "very_slow_fbm" ? 2 : 4;
  }

  const recommendedTestOrderSpend = round2(
    recommendedTestOrderQty * effectiveUnitCost
  );

  return {
    salePrice: round2(salePrice),
    effectiveUnitCost,
    sizeTier,
    velocity,
    fbmShippingQuotes,
    fba,
    fbm,
    feeSource: hasLiveFees ? "live_sp_api" : "us_schedule_estimate",
    verdict,
    verdictLabel,
    verdictReason,
    recommendedChannel,
    recommendedTestOrderQty,
    recommendedTestOrderSpend,
    warnings,
  };
}

export function buildAmazonResearchLinks(identifier: string) {
  const clean = identifier.trim();
  const isAsin = /^[A-Z0-9]{10}$/i.test(clean);
  const encoded = encodeURIComponent(clean);
  return {
    amazonUrl: isAsin
      ? `https://www.amazon.com/dp/${clean.toUpperCase()}`
      : `https://www.amazon.com/s?k=${encoded}`,
    sellerCentralGatingUrl: `https://sellercentral.amazon.com/product-search/search?q=${encoded}`,
    revenueCalculatorUrl: isAsin
      ? `https://sellercentral.amazon.com/revcal?asin=${clean.toUpperCase()}`
      : `https://sellercentral.amazon.com/revcal`,
    keepaUrl: isAsin
      ? `https://keepa.com/#!product/1-${clean.toUpperCase()}`
      : `https://keepa.com/#!search/1-${encoded}`,
    camelUrl: isAsin
      ? `https://camelcamelcamel.com/product/${clean.toUpperCase()}`
      : `https://camelcamelcamel.com/search?sq=${encoded}`,
  };
}
