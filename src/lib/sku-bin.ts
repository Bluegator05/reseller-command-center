/**
 * Parses a shelf + optional sub-bin from a bin_location string
 * (e.g. "Shelf B · Bin A", "Shelf H · Bin Mom", "Shelf C · Bin Toys", "Shelf B")
 * and applies it cleanly to an item's SKU so warehouse pick lists and orders
 * show the exact shelf & bin inside the SKU.
 */

export interface ParsedShelfBin {
  shelfId: string;
  subBin: string | null;
}

function normalizeSubBin(raw: string): string {
  const cleaned = raw
    .replace(/^[\s()[\]{}*.,;:\-–—·/\\]+|[\s()[\]{}*.,;:\-–—·/\\]+$/g, "")
    .replace(/\//g, "-")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  if (cleaned.length === 1) return cleaned.toUpperCase();
  return cleaned
    .split(" ")
    .map((w) =>
      w.length <= 2
        ? w.toUpperCase()
        : w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()
    )
    .join(" ");
}

export function parseShelfBinLocation(raw: string | null | undefined): ParsedShelfBin | null {
  const cleaned = String(raw || "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return null;

  // 1a. Shelf H Mom ("Shelf H · Bin Mom", "Shelf H - Mom", "Shelf H Mom")
  if (/\bshelf\s*[-#:]?\s*H(?:[\s,.\-–—·/()]+(?:bin[\s\-#:]+)?)mom\b/i.test(cleaned)) {
    return { shelfId: "H", subBin: "Mom" };
  }

  // 1b. Explicit "Shelf C · Bin A", "Shelf B Bin B", "Shelf G - Bin Small Toys"
  const explicitSub = cleaned.match(
    /\bshelf\s*[-#:]?\s*([A-Za-z]|\d{1,2})[\s,.\-–—·/()]*\bbin\s*[-#:]?\s*([A-Za-z0-9]+(?:\s+[A-Za-z0-9]+){0,2})/i
  );
  if (explicitSub) {
    const shelfId = explicitSub[1].toUpperCase();
    const subBin = normalizeSubBin(explicitSub[2]);
    return { shelfId, subBin: subBin || null };
  }

  // 2. Shorthand "Shelf H-A", "Shelf I (D)"
  const shortSub = cleaned.match(
    /\bshelf\s*[-#:]?\s*([A-Za-z])(?:\s*[-–—·]\s*|\s*\()([ABCD])(?=\)?(?:\s|$|[.,;)]))/i
  );
  if (shortSub) {
    return {
      shelfId: shortSub[1].toUpperCase(),
      subBin: shortSub[2].toUpperCase(),
    };
  }

  // 3. Plain "Shelf B" / "Shelf 1"
  const plainShelf = cleaned.match(/\bshelf\s*[-#:]?\s*([A-Za-z]|\d{1,2})(?=\b|[^A-Za-z0-9]|$)/i);
  if (plainShelf) {
    return { shelfId: plainShelf[1].toUpperCase(), subBin: null };
  }

  return null;
}

const EXISTING_SHELF_TOKEN_RE =
  /\bshelf\s*[-#:]?\s*(?:[A-Za-z]|\d{1,2})(?:(?:[\s,.\-–—·/()]*\bbin\s*[-#:]?\s*[A-Za-z0-9]+(?:\s+[A-Za-z0-9]+){0,2})|(?:\s*[-–—·]\s*[ABCD](?=\s|$|[.,;)]))|(?:\s*\([ABCD]\))|(?:[\s,.\-–—·/()]+mom\b))?/i;

/**
 * Returns the updated SKU reflecting the given shelf/sub-bin location.
 * - Replaces an existing "Shelf X [Bin Y]" segment in place (or strips "Bin Y" if cleared to "Shelf X").
 * - Inserts ". Shelf X Bin Y" before a trailing " - <itemNum>" if the SKU doesn't have a Shelf yet.
 * - Keeps the SKU <= 50 chars (eBay's <SKU> limit) and free of slashes.
 * - Returns `currentSku` unchanged if `nextBinLocation` is not a Shelf location.
 */
export function applyBinLocationToSku(
  currentSku: string,
  nextBinLocation: string | null | undefined
): string {
  const trimmedSku = String(currentSku || "").trim();
  if (!trimmedSku) return trimmedSku;

  const parsed = parseShelfBinLocation(nextBinLocation);
  if (!parsed) return trimmedSku;

  const fullToken = parsed.subBin
    ? `Shelf ${parsed.shelfId} Bin ${parsed.subBin}`
    : `Shelf ${parsed.shelfId}`;
  const compactToken =
    parsed.subBin && parsed.subBin.length <= 2
      ? `Shelf ${parsed.shelfId}-${parsed.subBin}`
      : fullToken;

  const buildCandidate = (token: string): string => {
    if (EXISTING_SHELF_TOKEN_RE.test(trimmedSku)) {
      return trimmedSku
        .replace(EXISTING_SHELF_TOKEN_RE, token)
        .replace(/\s{2,}/g, " ")
        .trim();
    }

    // Insert before trailing " - <itemNum>" (e.g. "SA929. 12-3-26 - 19096")
    const trailingItemMatch = trimmedSku.match(/^(.*?)(\s+-\s+[A-Za-z0-9_-]+)$/);
    if (trailingItemMatch) {
      const prefix = trailingItemMatch[1].replace(/[.\s]+$/, "");
      const suffix = trailingItemMatch[2];
      return `${prefix}. ${token}${suffix}`;
    }

    const cleanBase = trimmedSku.replace(/[.\s]+$/, "");
    return `${cleanBase}. ${token}`;
  };

  const fullResult = buildCandidate(fullToken);
  if (fullResult.length <= 50) return fullResult;

  const compactResult = buildCandidate(compactToken);
  if (compactResult.length <= 50) return compactResult;

  return fullResult.slice(0, 50).trim();
}
