/**
 * Account-wide & Category-Specific AI Listing Rules for Listing Studio
 * (Single + Batch modes). Stored locally so every listing automatically
 * follows the seller's category preferences without retyping notes.
 */

export interface CategoryAiRule {
  id: string;
  label: string;
  matchKeywords: string[];
  instructions: string;
  enabled: boolean;
}

export interface StudioAiRulesConfig {
  accountNotes: string;
  neverMentionMissingBox: boolean;
  keepClothingStyleCodesInDesc: boolean;
  categoryRules: CategoryAiRule[];
}

export const STORAGE_KEY_AI_RULES = "rcc_studio_ai_rules_v1";

export const DEFAULT_CATEGORY_AI_RULES: CategoryAiRule[] = [
  {
    id: "clothing",
    label: "Clothing & Apparel",
    matchKeywords: [
      "shirt",
      "jacket",
      "hoodie",
      "dress",
      "sweater",
      "coat",
      "blouse",
      "top",
      "cardigan",
      "polo",
      "fleece",
      "vest",
      "pullover",
      "tee",
      "jersey",
      "blazer",
    ],
    instructions:
      "Keep RN and internal style numbers in the description (not the title). Highlight fabric blend, fit, neckline, sleeve length, and closure. Never guess Maternity or Juniors unless explicitly printed on the garment tag.",
    enabled: true,
  },
  {
    id: "jeans-pants",
    label: "Jeans, Pants & Shorts",
    matchKeywords: [
      "jeans",
      "pants",
      "trousers",
      "chinos",
      "shorts",
      "leggings",
      "joggers",
      "denim",
      "khakis",
    ],
    instructions:
      "Always fill Waist Size (flat measurement x 2 or tag), Inseam, Rise, Fit, and Leg Style in eBay item specifics and description. Note stretch/elastane percentage if shown on the care tag.",
    enabled: true,
  },
  {
    id: "hats",
    label: "Hats & Caps",
    matchKeywords: [
      "hat",
      "cap",
      "snapback",
      "trucker",
      "beanie",
      "fitted",
      "strapback",
      "visor",
      "bucket hat",
      "new era",
      "richardson",
    ],
    instructions:
      "Specify crown structure (structured/unstructured), closure type (Snapback, Fitted, Strapback, Flexfit), brim style, and note that hats ship safely in a sturdy box.",
    enabled: true,
  },
  {
    id: "shoes",
    label: "Shoes & Boots",
    matchKeywords: [
      "shoe",
      "sneaker",
      "boot",
      "sandal",
      "loafer",
      "heel",
      "cleat",
      "clog",
      "slipper",
      "runner",
      "air max",
      "jordan",
    ],
    instructions:
      "Keep the exact style/model code in the title (e.g., 990v5, Air Max 90). Always fill US Shoe Size, Department, Upper Material, Toe Shape, and Closure. Describe outsole tread and insole wear honestly.",
    enabled: true,
  },
  {
    id: "electronics-gps",
    label: "Electronics & GPS",
    matchKeywords: [
      "gps",
      "garmin",
      "tomtom",
      "camera",
      "console",
      "controller",
      "headphones",
      "router",
      "adapter",
      "charger",
      "laptop",
      "speaker",
      "stereo",
      "remote",
    ],
    instructions:
      "Keep the exact model number in the title. Always include the word 'Bundle' in the title whenever cables, mounts, chargers, cases, or accessories are included. Clearly state power-on/tested status and list every included accessory.",
    enabled: true,
  },
  {
    id: "collectibles",
    label: "Collectibles & Hardgoods",
    matchKeywords: [
      "figurine",
      "mug",
      "plate",
      "toy",
      "plush",
      "vintage",
      "glass",
      "ceramic",
      "porcelain",
      "lego",
      "board game",
      "clock",
      "decor",
    ],
    instructions:
      "Include maker's mark, year/edition, and dimensions (height/width/length) from any visible tape measure or base stamp. Call out any chips, cracks, crazing, or paint wear explicitly.",
    enabled: true,
  },
];

export const DEFAULT_STUDIO_AI_RULES: StudioAiRulesConfig = {
  accountNotes: "",
  neverMentionMissingBox: true,
  keepClothingStyleCodesInDesc: true,
  categoryRules: DEFAULT_CATEGORY_AI_RULES,
};

export function loadStudioAiRules(): StudioAiRulesConfig {
  if (typeof window === "undefined") return DEFAULT_STUDIO_AI_RULES;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY_AI_RULES);
    if (!raw) return DEFAULT_STUDIO_AI_RULES;
    const parsed = JSON.parse(raw) as Partial<StudioAiRulesConfig>;
    return {
      accountNotes:
        typeof parsed.accountNotes === "string" ? parsed.accountNotes : "",
      neverMentionMissingBox:
        parsed.neverMentionMissingBox !== undefined
          ? Boolean(parsed.neverMentionMissingBox)
          : true,
      keepClothingStyleCodesInDesc:
        parsed.keepClothingStyleCodesInDesc !== undefined
          ? Boolean(parsed.keepClothingStyleCodesInDesc)
          : true,
      categoryRules:
        Array.isArray(parsed.categoryRules) && parsed.categoryRules.length > 0
          ? parsed.categoryRules.map((r, idx) => ({
              id: String(r?.id || `cat-${idx}`),
              label: String(r?.label || "Custom Category").slice(0, 60),
              matchKeywords: Array.isArray(r?.matchKeywords)
                ? r.matchKeywords
                    .map((k) => String(k || "").trim().toLowerCase())
                    .filter(Boolean)
                : [],
              instructions: String(r?.instructions || "").slice(0, 1200),
              enabled: r?.enabled !== false,
            }))
          : DEFAULT_CATEGORY_AI_RULES,
    };
  } catch {
    return DEFAULT_STUDIO_AI_RULES;
  }
}

export function saveStudioAiRules(config: StudioAiRulesConfig): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(STORAGE_KEY_AI_RULES, JSON.stringify(config));
  } catch {
    // ignore storage quota errors
  }
}

/**
 * Formats active account-wide & category-specific rules into a compact,
 * high-priority prompt section for Gemini.
 * Priority hierarchy (most specific wins): Per-Item Notes > Category Rule > Account Rule.
 */
export function buildAiRulesPromptSection(
  rules: StudioAiRulesConfig | null | undefined,
  hintText?: string
): string {
  if (!rules) return "";
  const lines: string[] = [];

  if (rules.neverMentionMissingBox) {
    lines.push(
      "- Do NOT mention a missing box or original packaging in the description or condition notes (only mention the box when the item actually includes one or the seller explicitly noted it is missing)."
    );
  }
  if (rules.keepClothingStyleCodesInDesc) {
    lines.push(
      "- For clothing/apparel, place internal style/RN/product codes in the description rather than cluttering the 80-char title. For shoes, boots, sneakers, electronics, and parts, DO keep the model/style number in the title."
    );
  }
  if (rules.accountNotes?.trim()) {
    lines.push(
      `- Account-wide seller preferences: ${rules.accountNotes.trim().slice(0, 1200)}`
    );
  }

  const enabledCats = (rules.categoryRules || []).filter(
    (r) => r.enabled && r.instructions.trim().length > 0
  );
  if (enabledCats.length > 0) {
    const lowerHint = (hintText || "").toLowerCase();
    const matched = lowerHint
      ? enabledCats.filter((r) =>
          r.matchKeywords.some((kw) => kw && lowerHint.includes(kw))
        )
      : [];

    if (matched.length > 0) {
      for (const r of matched) {
        lines.push(
          `- Category rule [${r.label}]: ${r.instructions.trim().slice(0, 800)}`
        );
      }
    } else {
      // No text hint matched yet (photo-only listing) — pass enabled category rules conditionally so Gemini applies whichever matches the item in the photos!
      for (const r of enabledCats.slice(0, 10)) {
        lines.push(
          `- If the item is ${r.label}: ${r.instructions.trim().slice(0, 600)}`
        );
      }
    }
  }

  if (lines.length === 0) return "";
  return `\nSELLER AI RULES (Priority: Per-Item Seller Facts > Matching Category Rule > Account-Wide Rules):\n${lines.join("\n")}\n`;
}
