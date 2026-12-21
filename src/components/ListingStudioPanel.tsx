"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Camera,
  Check,
  CheckCircle2,
  Copy,
  Crop,
  Eraser,
  ExternalLink,
  History,
  ImagePlus,
  Layers,
  Loader2,
  Plus,
  Printer,
  RefreshCw,
  RotateCw,
  Rocket,
  Ruler,
  Scale,
  Search,
  Shirt,
  SlidersHorizontal,
  Sparkles,
  Square,
  Trash2,
  Upload,
  Wand2,
  X,
  Zap,
} from "lucide-react";
import type { ListingStudioDraftResponse } from "@/app/api/ai/listing-studio/route";
import {
  loadStudioAiRules,
  saveStudioAiRules,
  type StudioAiRulesConfig,
} from "@/lib/ai-rules";
import type {
  EbayUnpublishedDraftOffer,
  StudioConditionChoice,
  SuggestedEbayCategory,
} from "@/lib/ebay";
import { evaluateMarketplaceCompliance } from "@/lib/marketplace-compliance";
import { printThermalSkuLabels } from "@/lib/thermal-label";
import type {
  InventoryItem,
  MarketplaceComplianceResult,
  MarketplaceType,
} from "@/lib/types";
import { removeBackgroundSmart } from "@/lib/white-bg-ai";
import { AiRulesModal } from "./AiRulesModal";
import { BatchListingStudio } from "./BatchListingStudio";
import {
  GhostMannequinModal,
  type StudioAiPhotoMode,
} from "./GhostMannequinModal";
import { LiveProfitPreview } from "./LiveProfitPreview";
import {
  PhotoCropModal,
  type NormalizedCropRect,
} from "./PhotoCropModal";

const MAX_STUDIO_PHOTOS = 24;

interface ListingStudioPanelProps {
  draftItems: InventoryItem[];
  isLiveMode?: boolean;
  onPublished: (result: {
    sku: string;
    ebayUrl?: string | null;
    message: string;
  }) => Promise<void>;
}

interface StudioPhoto {
  id: string;
  name: string;
  originalDataUrl: string; // EXIF-stripped resized <= 1600px JPEG (or recovered HTTPS URL)
  processedDataUrl: string; // after rotation + crop + enhance + whiteBg
  cutoutDataUrl?: string | null; // cached AI cutout or studio-white render of originalDataUrl
  cutoutEngine?: "studio_ai" | "local_isnet" | null;
  cutoutEngineLabel?: string | null;
  rotation: number; // 0 | 90 | 180 | 270
  crop: NormalizedCropRect | null;
  enhanced: boolean;
  whiteBg: boolean;
  hostedUrl?: string | null;
  isScalePhoto?: boolean;
  excludeFromPublish?: boolean;
}

const TESTED_OPTIONS = [
  "Doesn't apply",
  "Not tested",
  "Powers on only",
  "Tested, works",
  "Tested, has issues",
] as const;

const CONDITION_OPTIONS: Array<{
  key: "decide" | StudioConditionChoice;
  label: string;
}> = [
  { key: "decide", label: "Decide from photos" },
  { key: "new_sealed", label: "New, sealed" },
  { key: "new_opened", label: "New, opened" },
  { key: "pre_owned", label: "Pre-owned" },
  { key: "for_parts", label: "For parts" },
];

const CLOTHING_CONDITION_OPTIONS: Array<{
  key: StudioConditionChoice;
  label: string;
}> = [
  { key: "new_with_tags", label: "New with tags" },
  { key: "new_without_tags", label: "New without tags" },
  { key: "new_with_defects", label: "New with imperfections" },
  { key: "pre_owned_excellent", label: "Pre-owned – Excellent" },
  { key: "pre_owned_good", label: "Pre-owned – Good" },
  { key: "pre_owned_fair", label: "Pre-owned – Fair" },
];

type LocationKind = "Shelf" | "Garage" | "Closet" | "Rack" | "Clothes";

const STORAGE_KEY_SKU_PREFS = "rcc_listing_studio_sku_prefs_v1";

function todayShortDate(): string {
  const d = new Date();
  return `${d.getMonth() + 1}-${d.getDate()}-${String(d.getFullYear()).slice(-2)}`;
}

function buildSkuString(parts: {
  source: string;
  dateStr: string;
  locKind: LocationKind;
  locCode: string;
  itemNum: string;
}): string {
  const src = parts.source.trim().replace(/\//g, "-");
  const dt = parts.dateStr.trim().replace(/\//g, "-");
  const code = parts.locCode.trim().toUpperCase().replace(/\//g, "-");
  const num = parts.itemNum.trim().replace(/\//g, "-");

  let locChunk = "";
  if (parts.locKind === "Shelf") {
    locChunk = code ? `Shelf ${code}` : "Shelf";
  } else if (parts.locKind === "Garage") {
    locChunk = code
      ? code.startsWith("G")
        ? code
        : `G${code}`
      : "G1";
  } else if (parts.locKind === "Closet") {
    locChunk = "Closet";
  } else if (parts.locKind === "Rack") {
    locChunk = "Rack";
  } else {
    locChunk = "";
  }

  const pieces = [src, dt, locChunk].filter(Boolean);
  const base = pieces.join(". ");
  if (num) {
    return base ? `${base} - ${num}` : num;
  }
  return base;
}

function buildBinLabel(locKind: LocationKind, locCode: string): string {
  const code = locCode.trim().toUpperCase();
  if (locKind === "Shelf") return code ? `Shelf ${code}` : "Shelf";
  if (locKind === "Garage") {
    return code ? (code.startsWith("G") ? code : `G${code}`) : "G1";
  }
  return locKind;
}

/**
 * Loads an uploaded File, auto-orients it via browser decoder, resizes to max 1600px,
 * and re-encodes as JPEG 0.90 — which strips 100% of EXIF/GPS metadata automatically.
 */
async function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error("Could not read photo file"));
    reader.readAsDataURL(blob);
  });
}

async function decodeImageFromBlob(blob: Blob): Promise<{ img: HTMLImageElement; dataUrl: string }> {
  const dataUrl = await blobToDataUrl(blob);
  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error("Could not decode image"));
    el.src = dataUrl;
  });
  return { img, dataUrl };
}

async function normalizeUploadedPhoto(file: File): Promise<string> {
  let decoded: { img: HTMLImageElement; dataUrl: string };
  try {
    decoded = await decodeImageFromBlob(file);
  } catch {
    // Chrome on macOS cannot natively decode modern iPhone .HEIC/.HEIF files dragged from Finder/Photos.
    // Lazily convert HEIC/HEIF → JPEG 100% client-side using modern heic-to (libheif 1.19+, iOS 18+ ready).
    const { heicTo } = await import("heic-to");
    const jpegBlob = await heicTo({
      blob: file,
      type: "image/jpeg",
      quality: 0.88,
    });
    decoded = await decodeImageFromBlob(jpegBlob);
  }

  const { img, dataUrl } = decoded;
  const maxDim = 1400;
  let w = img.naturalWidth || img.width;
  let h = img.naturalHeight || img.height;
  if (w > maxDim || h > maxDim) {
    const scale = maxDim / Math.max(w, h);
    w = Math.max(1, Math.round(w * scale));
    h = Math.max(1, Math.round(h * scale));
  }

  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) return dataUrl;
  ctx.fillStyle = "#FFFFFF";
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(img, 0, 0, w, h);
  return canvas.toDataURL("image/jpeg", 0.85);
}

/**
 * Applies optional Rotation, Crop, Auto-Enhance (brightness/contrast/saturation boost),
 * and White Studio Background (using the neural AI transparent PNG cutout centered
 * onto a crisp #FFFFFF 1:1 studio canvas) cleanly in the browser without modifying
 * the original photo.
 */
async function renderProcessedPhoto(
  originalDataUrl: string,
  opts: {
    rotation: number;
    crop: NormalizedCropRect | null;
    enhanced: boolean;
    whiteBg: boolean;
    cutoutDataUrl?: string | null;
  }
): Promise<string> {
  if (opts.rotation === 0 && !opts.crop && !opts.enhanced && !opts.whiteBg) {
    return originalDataUrl;
  }

  const useCutout = Boolean(opts.whiteBg && opts.cutoutDataUrl);
  const sourceUrl = useCutout ? opts.cutoutDataUrl! : originalDataUrl;

  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    if (/^https?:\/\//i.test(sourceUrl)) {
      el.crossOrigin = "anonymous";
    }
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error("Image processing failed"));
    el.src = sourceUrl;
  });

  const rad = ((opts.rotation % 360) * Math.PI) / 180;
  const rotated = opts.rotation % 180 !== 0;
  const rotW = rotated ? img.naturalHeight : img.naturalWidth;
  const rotH = rotated ? img.naturalWidth : img.naturalHeight;

  // Step 1: Draw rotated image onto intermediate canvas (transparent when compositing cutout)
  const rotCanvas = document.createElement("canvas");
  rotCanvas.width = rotW;
  rotCanvas.height = rotH;
  const rotCtx = rotCanvas.getContext("2d", { willReadFrequently: true });
  if (!rotCtx) return originalDataUrl;

  if (!useCutout) {
    rotCtx.fillStyle = "#FFFFFF";
    rotCtx.fillRect(0, 0, rotW, rotH);
  }
  rotCtx.save();
  rotCtx.translate(rotW / 2, rotH / 2);
  rotCtx.rotate(rad);
  if (opts.enhanced) {
    rotCtx.filter = useCutout
      ? "brightness(1.06) contrast(1.07) saturate(1.06)"
      : "brightness(1.08) contrast(1.09) saturate(1.07)";
  }
  rotCtx.drawImage(img, -img.naturalWidth / 2, -img.naturalHeight / 2);
  rotCtx.restore();

  // Step 2: Apply normalized crop rectangle (if set)
  const cropX = opts.crop ? Math.round(opts.crop.x * rotW) : 0;
  const cropY = opts.crop ? Math.round(opts.crop.y * rotH) : 0;
  const srcW = opts.crop
    ? Math.max(16, Math.round(opts.crop.w * rotW))
    : rotW;
  const srcH = opts.crop
    ? Math.max(16, Math.round(opts.crop.h * rotH))
    : rotH;

  if (useCutout) {
    // Extract cropped subject (transparent PNG from matting or pure-white studio image from Gemini)
    const subCanvas = document.createElement("canvas");
    subCanvas.width = srcW;
    subCanvas.height = srcH;
    const subCtx = subCanvas.getContext("2d", { willReadFrequently: true });
    if (!subCtx) return originalDataUrl;
    subCtx.drawImage(rotCanvas, cropX, cropY, srcW, srcH, 0, 0, srcW, srcH);

    // Detect whether the cutout carries real alpha transparency or is an opaque white-studio image
    const imgData = subCtx.getImageData(0, 0, srcW, srcH);
    const px = imgData.data;
    const totalPx = srcW * srcH;
    let hasTransparency = false;
    const stride = Math.max(1, Math.floor(totalPx / 4000));
    for (let idx = 0; idx < totalPx; idx += stride) {
      if (px[idx * 4 + 3] < 220) {
        hasTransparency = true;
        break;
      }
    }

    // For opaque studio-white renders (e.g. Gemini), normalize edge-connected near-white
    // background (#F4F4F4-#FFFFFF) to transparent so it blends into #FFFFFF with zero box seam
    if (!hasTransparency) {
      const visited = new Uint8Array(totalPx);
      const queue = new Int32Array(totalPx);
      let head = 0;
      let tail = 0;

      const isOuterNearWhite = (pos: number) => {
        const o = pos * 4;
        const r = px[o];
        const g = px[o + 1];
        const b = px[o + 2];
        const minC = Math.min(r, g, b);
        const maxC = Math.max(r, g, b);
        return minC >= 242 && maxC - minC <= 10;
      };

      const enqueue = (x: number, y: number) => {
        const pos = y * srcW + x;
        if (visited[pos] || !isOuterNearWhite(pos)) return;
        visited[pos] = 1;
        queue[tail++] = pos;
      };

      for (let x = 0; x < srcW; x++) {
        enqueue(x, 0);
        enqueue(x, srcH - 1);
      }
      for (let y = 1; y < srcH - 1; y++) {
        enqueue(0, y);
        enqueue(srcW - 1, y);
      }

      while (head < tail) {
        const pos = queue[head++];
        const x = pos % srcW;
        const y = (pos - x) / srcW;
        if (x > 0) enqueue(x - 1, y);
        if (x + 1 < srcW) enqueue(x + 1, y);
        if (y > 0) enqueue(x, y - 1);
        if (y + 1 < srcH) enqueue(x, y + 1);
      }

      // Only apply background transparency if >= 8% of subject pixels remain intact
      const remainingRatio = (totalPx - tail) / totalPx;
      if (tail > 0 && remainingRatio >= 0.08) {
        for (let i = 0; i < tail; i++) {
          px[queue[i] * 4 + 3] = 0;
        }
        subCtx.putImageData(imgData, 0, 0);
        hasTransparency = true;
      }
    }

    // Auto-trim transparent border around subject when no manual crop was specified
    let trimX = 0;
    let trimY = 0;
    let trimW = srcW;
    let trimH = srcH;

    if (!opts.crop && hasTransparency) {
      let minX = srcW;
      let minY = srcH;
      let maxX = -1;
      let maxY = -1;
      for (let y = 0; y < srcH; y++) {
        const rowOffset = y * srcW;
        for (let x = 0; x < srcW; x++) {
          if (px[(rowOffset + x) * 4 + 3] > 20) {
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
          }
        }
      }
      if (maxX > minX + 16 && maxY > minY + 16) {
        trimX = minX;
        trimY = minY;
        trimW = maxX - minX + 1;
        trimH = maxY - minY + 1;
      }
    }

    // Center subject onto crisp pure #FFFFFF 1:1 studio square with ~6% clean margin
    const side = Math.min(
      1400,
      Math.max(1000, Math.round(Math.max(trimW, trimH) / 0.88))
    );
    const sq = document.createElement("canvas");
    sq.width = side;
    sq.height = side;
    const sctx = sq.getContext("2d");
    if (sctx) {
      sctx.fillStyle = "#FFFFFF";
      sctx.fillRect(0, 0, side, side);
      const scale = Math.min(side / trimW, side / trimH) * 0.88;
      const dw = Math.max(1, Math.round(trimW * scale));
      const dh = Math.max(1, Math.round(trimH * scale));
      sctx.imageSmoothingEnabled = true;
      sctx.imageSmoothingQuality = "high";
      sctx.drawImage(
        subCanvas,
        trimX,
        trimY,
        trimW,
        trimH,
        Math.round((side - dw) / 2),
        Math.round((side - dh) / 2),
        dw,
        dh
      );
      return sq.toDataURL("image/jpeg", 0.86);
    }
  }

  const canvas = document.createElement("canvas");
  canvas.width = srcW;
  canvas.height = srcH;
  const ctx = canvas.getContext("2d");
  if (!ctx) return originalDataUrl;

  ctx.fillStyle = "#FFFFFF";
  ctx.fillRect(0, 0, srcW, srcH);
  ctx.drawImage(rotCanvas, cropX, cropY, srcW, srcH, 0, 0, srcW, srcH);

  return canvas.toDataURL("image/jpeg", 0.85);
}

/** Resize down to <= 800px JPEG 0.74 solely for fast Gemini Vision analysis payload */
async function shrinkForAiVision(dataUrl: string): Promise<string> {
  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error("Shrink failed"));
    el.src = dataUrl;
  });
  const maxDim = 800;
  let w = img.naturalWidth || img.width;
  let h = img.naturalHeight || img.height;
  if (w > maxDim || h > maxDim) {
    const scale = maxDim / Math.max(w, h);
    w = Math.max(1, Math.round(w * scale));
    h = Math.max(1, Math.round(h * scale));
  }
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const ctx = c.getContext("2d");
  if (!ctx) return dataUrl;
  ctx.fillStyle = "#FFFFFF";
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(img, 0, 0, w, h);
  return c.toDataURL("image/jpeg", 0.74);
}

/**
 * Samples up to `limit` representative photos across a large gallery (up to 24 photos)
 * so Gemini Vision always inspects the main cover, hero angle, middle angles, AND the
 * last 3 shots where brand/size tags, model plates, bottoms, and flaws usually live.
 */
function selectRepresentativeVisionPhotos<T>(list: T[], limit = 8): T[] {
  if (list.length <= limit) return list;
  const indices = new Set<number>();
  indices.add(0);
  indices.add(1);
  indices.add(list.length - 1);
  indices.add(list.length - 2);
  indices.add(list.length - 3);

  const slotsLeft = limit - indices.size;
  const midStart = 2;
  const midEnd = list.length - 4;
  if (slotsLeft > 0 && midEnd >= midStart) {
    for (let k = 1; k <= slotsLeft; k++) {
      const idx = Math.round(
        midStart + ((midEnd - midStart) * k) / (slotsLeft + 1)
      );
      indices.add(Math.min(midEnd, Math.max(midStart, idx)));
    }
  }

  return Array.from(indices)
    .sort((a, b) => a - b)
    .slice(0, limit)
    .map((i) => list[i]);
}

function buildHtmlFromPlain(plain: string): string {
  const esc = (s: string) =>
    s
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
  const blocks = plain
    .split(/\n{2,}/)
    .map((b) => b.trim())
    .filter(Boolean);
  const htmlBlocks = blocks.map((b) => {
    const lines = b.split("\n").map((l) => l.trim()).filter(Boolean);
    if (lines.every((l) => l.startsWith("•") || l.startsWith("-") || /^(Condition|Testing|Included|Not Included|Flaws|Measurements):/i.test(l))) {
      return `<ul style="margin:0 0 12px 0;padding-left:20px;font-size:14px;">${lines
        .map((l) => `<li>${esc(l.replace(/^[•\-]\s*/, ""))}</li>`)
        .join("")}</ul>`;
    }
    return `<p style="margin:0 0 12px 0;font-size:15px;">${lines.map(esc).join("<br/>")}</p>`;
  });
  return `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#1f2937;line-height:1.55;max-width:720px;">${htmlBlocks.join("")}</div>`;
}

export function ListingStudioPanel({
  draftItems,
  isLiveMode = false,
  onPublished,
}: ListingStudioPanelProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const cameraInputRef = useRef<HTMLInputElement | null>(null);
  const draftSectionRef = useRef<HTMLDivElement | null>(null);

  // Photos
  const [photos, setPhotos] = useState<StudioPhoto[]>([]);
  const [isDraggingFiles, setIsDraggingFiles] = useState(false);
  const [dragPhotoIdx, setDragPhotoIdx] = useState<number | null>(null);
  const [processingPhotoId, setProcessingPhotoId] = useState<string | null>(null);
  const [processingPhotoLabel, setProcessingPhotoLabel] = useState<string | null>(
    null
  );

  const loadSavedSkuPrefs = (): {
    source?: string;
    locKind?: LocationKind;
    locCode?: string;
    itemNum?: string;
  } => {
    if (typeof window === "undefined") return {};
    try {
      const raw = window.localStorage.getItem(STORAGE_KEY_SKU_PREFS);
      return raw
        ? (JSON.parse(raw) as {
            source?: string;
            locKind?: LocationKind;
            locCode?: string;
            itemNum?: string;
          })
        : {};
    } catch {
      return {};
    }
  };

  // SKU Builder & Basics
  const [loadedDraftId, setLoadedDraftId] = useState<string | null>(null);
  const [skuSource, setSkuSource] = useState(
    () => loadSavedSkuPrefs().source ?? "SA730"
  );
  const [skuDate, setSkuDate] = useState(() => todayShortDate());
  const [locKind, setLocKind] = useState<LocationKind>(
    () => loadSavedSkuPrefs().locKind ?? "Shelf"
  );
  const [locCode, setLocCode] = useState(
    () => loadSavedSkuPrefs().locCode ?? "N"
  );
  const [itemNum, setItemNum] = useState(
    () => loadSavedSkuPrefs().itemNum ?? ""
  );
  const [customSkuOverride, setCustomSkuOverride] = useState<string | null>(null);
  const [cogsInput, setCogsInput] = useState("");
  const [whatIsIt, setWhatIsIt] = useState("");
  const [studioMode, setStudioMode] = useState<"single" | "batch">("single");
  const [aiRules, setAiRules] = useState<StudioAiRulesConfig>(() =>
    loadStudioAiRules()
  );
  const [showAiRulesModal, setShowAiRulesModal] = useState(false);
  const [ghostModal, setGhostModal] = useState<{
    mode: StudioAiPhotoMode;
    photoId: string;
    originalDataUrl: string;
    generatedDataUrl: string | null;
    isLoading: boolean;
    errorMessage: string | null;
    modelUsed: string | null;
  } | null>(null);
  const [sellOn, setSellOn] = useState<"ebay" | "facebook" | "both" | "other">(
    "ebay"
  );
  const [crossListPoshmark, setCrossListPoshmark] = useState(true);
  const [crossListMercari, setCrossListMercari] = useState(true);
  const [crossListDepop, setCrossListDepop] = useState(true);
  const [crossListEtsy, setCrossListEtsy] = useState(false);
  const [crossListFacebook, setCrossListFacebook] = useState(false);
  const [freeShipping, setFreeShipping] = useState(false); // Default: Buyer Pays Calculated Shipping!
  const [instantPublish, setInstantPublish] = useState(false);

  // What You Know
  const [testedStatus, setTestedStatus] =
    useState<(typeof TESTED_OPTIONS)[number]>("Doesn't apply");
  const [conditionInput, setConditionInput] = useState<
    "decide" | StudioConditionChoice
  >("decide");
  const [included, setIncluded] = useState("");
  const [missing, setMissing] = useState("");
  const [flaws, setFlaws] = useState("");
  const [measurementsWeight, setMeasurementsWeight] = useState("");
  const [includeMeasurementsInDesc, setIncludeMeasurementsInDesc] =
    useState(true);
  const [notes, setNotes] = useState("");
  const [lowestPrice, setLowestPrice] = useState("");

  // AI Draft State
  const [isGenerating, setIsGenerating] = useState(false);
  const [draft, setDraft] = useState<ListingStudioDraftResponse | null>(null);
  const [editTitle, setEditTitle] = useState("");
  const [editBrand, setEditBrand] = useState("");
  const [editCategoryId, setEditCategoryId] = useState("");
  const [editCategoryPath, setEditCategoryPath] = useState("");
  const [categoryOptions, setCategoryOptions] = useState<
    SuggestedEbayCategory[]
  >([]);
  const [categorySearchQuery, setCategorySearchQuery] = useState("");
  const [isSearchingCategories, setIsSearchingCategories] = useState(false);
  const [categorySearchNote, setCategorySearchNote] = useState<string | null>(
    null
  );
  const [editCondition, setEditCondition] =
    useState<StudioConditionChoice>("pre_owned");
  const [editCondDesc, setEditCondDesc] = useState("");
  const [editDescPlain, setEditDescPlain] = useState("");
  const [editFbCopy, setEditFbCopy] = useState("");
  const [editPrice, setEditPrice] = useState("");
  const [editFloorPrice, setEditFloorPrice] = useState("");
  const [editQty, setEditQty] = useState("1");
  const [editWeightLbs, setEditWeightLbs] = useState("0");
  const [editWeightOz, setEditWeightOz] = useState("14");
  const [editLen, setEditLen] = useState("10");
  const [editWid, setEditWid] = useState("8");
  const [editHgt, setEditHgt] = useState("4");
  const [editSpecs, setEditSpecs] = useState<Array<{ name: string; value: string }>>(
    []
  );

  // Publish & Result State
  const [isPublishing, setIsPublishing] = useState(false);
  const [statusBanner, setStatusBanner] = useState<string | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [recoveryBanner, setRecoveryBanner] = useState<string | null>(null);
  const [isLoadingEbayDrafts, setIsLoadingEbayDrafts] = useState(false);
  const [ebayDraftPicker, setEbayDraftPicker] = useState<
    EbayUnpublishedDraftOffer[]
  >([]);
  const [showEbayDraftModal, setShowEbayDraftModal] = useState(false);
  const [manualOfferIdInput, setManualOfferIdInput] = useState("");
  const [copiedFb, setCopiedFb] = useState(false);
  const [publishedResult, setPublishedResult] = useState<{
    sku: string;
    title: string;
    price: number;
    bin: string;
    ebayListingId: string | null;
    ebayUrl: string | null;
    queuedCrossLists: string[];
    facebookCopy: string;
  } | null>(null);
  const [cropModal, setCropModal] = useState<{
    photoId: string;
    previewUrl: string;
    initialCrop: NormalizedCropRect | null;
  } | null>(null);

  useEffect(() => {
    try {
      window.localStorage.setItem(
        STORAGE_KEY_SKU_PREFS,
        JSON.stringify({ source: skuSource, locKind, locCode, itemNum })
      );
    } catch {
      // ignore
    }
  }, [skuSource, locKind, locCode, itemNum]);

  const computedSku = useMemo(
    () =>
      buildSkuString({
        source: skuSource,
        dateStr: skuDate,
        locKind,
        locCode,
        itemNum,
      }),
    [skuSource, skuDate, locKind, locCode, itemNum]
  );

  const finalSku = customSkuOverride !== null ? customSkuOverride : computedSku;
  const finalBin = useMemo(
    () => buildBinLabel(locKind, locCode),
    [locKind, locCode]
  );

  const handleFilesSelected = useCallback(async (files: FileList | File[]) => {
    const IMAGE_EXT_RE = /\.(jpe?g|png|webp|gif|heic|heif|bmp|tiff?|avif)$/i;
    const list = Array.from(files).filter(
      (f) =>
        f.type.startsWith("image/") ||
        (!f.type && IMAGE_EXT_RE.test(f.name || "")) ||
        IMAGE_EXT_RE.test(f.name || "")
    );
    if (list.length === 0) return;
    setErrorBanner(null);

    // CRITICAL for macOS Chrome drag-and-drop (Finder / Apple Photos):
    // Kick off ALL file.arrayBuffer() reads IMMEDIATELY in parallel BEFORE any Image/canvas/HEIC await,
    // because macOS/Chrome can invalidate DataTransfer temp file handles after the first async tick!
    const snapshotted = await Promise.all(
      list.map(async (file) => {
        try {
          const buf = await file.arrayBuffer();
          const memFile = new File([buf], file.name || "photo.jpg", {
            type: file.type || "",
          });
          return { ok: true as const, file: memFile, name: file.name || "photo.jpg" };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return { ok: false as const, name: file.name || "photo", error: msg };
        }
      })
    );

    const added: StudioPhoto[] = [];
    let skippedCount = 0;
    let firstSkipDetail = "";

    for (const entry of snapshotted) {
      if (!entry.ok) {
        skippedCount += 1;
        if (!firstSkipDetail) firstSkipDetail = `${entry.name}: ${entry.error}`;
        console.warn("Skipping unreadable dropped file:", entry.name, entry.error);
        continue;
      }
      try {
        const normalized = await normalizeUploadedPhoto(entry.file);
        added.push({
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          name: entry.name,
          originalDataUrl: normalized,
          processedDataUrl: normalized,
          cutoutDataUrl: null,
          rotation: 0,
          crop: null,
          enhanced: false,
          whiteBg: false,
          hostedUrl: null,
        });
      } catch (err) {
        skippedCount += 1;
        const msg =
          err instanceof Error
            ? err.message
            : typeof err === "object" && err !== null && "message" in err
              ? String((err as { message?: unknown }).message)
              : typeof err === "object" && err !== null
                ? JSON.stringify(err)
                : String(err);
        if (!firstSkipDetail) firstSkipDetail = `${entry.name}: ${msg}`;
        console.warn("Skipping unreadable image:", entry.name, err);
      }
    }

    if (added.length === 0 && skippedCount > 0) {
      setErrorBanner(
        `Could not read dropped photo${skippedCount === 1 ? "" : "s"} (${firstSkipDetail}). Try Choose Photos or drag from Finder.`
      );
      return;
    }

    setPhotos((prev) => {
      const combined = [...prev, ...added];
      if (combined.length > MAX_STUDIO_PHOTOS) {
        setErrorBanner(
          `Kept the first ${MAX_STUDIO_PHOTOS} photos (eBay's maximum). Extra photos were skipped.`
        );
      } else if (skippedCount > 0) {
        setErrorBanner(
          `Added ${added.length} photo${added.length === 1 ? "" : "s"} (${skippedCount} skipped — ${firstSkipDetail}).`
        );
      }
      return combined.slice(0, MAX_STUDIO_PHOTOS);
    });
  }, []);

  const updatePhotoTransform = async (
    photoId: string,
    patch: Partial<
      Pick<StudioPhoto, "rotation" | "crop" | "enhanced" | "whiteBg">
    >
  ) => {
    const target = photos.find((p) => p.id === photoId);
    if (!target) return;
    const nextRotation =
      patch.rotation !== undefined ? patch.rotation : target.rotation;
    const nextCrop =
      patch.crop !== undefined
        ? patch.crop
        : patch.rotation !== undefined && patch.rotation !== target.rotation
          ? null
          : target.crop;
    const nextOpts = {
      rotation: nextRotation,
      crop: nextCrop,
      enhanced: patch.enhanced !== undefined ? patch.enhanced : target.enhanced,
      whiteBg: patch.whiteBg !== undefined ? patch.whiteBg : target.whiteBg,
    };
    setErrorBanner(null);
    setProcessingPhotoId(photoId);
    setProcessingPhotoLabel(
      nextOpts.whiteBg && !target.cutoutDataUrl
        ? "Removing background (Studio AI)…"
        : null
    );
    try {
      let cutoutDataUrl = target.cutoutDataUrl ?? null;
      let cutoutEngine = target.cutoutEngine ?? null;
      let cutoutEngineLabel = target.cutoutEngineLabel ?? null;
      if (nextOpts.whiteBg && !cutoutDataUrl) {
        const bgResult = await removeBackgroundSmart(target.originalDataUrl, {
          mode: "auto",
          onProgress: (label) => setProcessingPhotoLabel(label),
        });
        cutoutDataUrl = bgResult.dataUrl;
        cutoutEngine = bgResult.engine;
        cutoutEngineLabel = bgResult.engineLabel;
      }
      const processed = await renderProcessedPhoto(target.originalDataUrl, {
        ...nextOpts,
        cutoutDataUrl,
      });
      setPhotos((prev) =>
        prev.map((p) =>
          p.id === photoId
            ? {
                ...p,
                ...nextOpts,
                cutoutDataUrl,
                cutoutEngine,
                cutoutEngineLabel,
                processedDataUrl: processed,
                hostedUrl: null, // Re-upload since pixels changed
              }
            : p
        )
      );
    } catch (err) {
      console.error("[ListingStudio] Photo edit failed:", err);
      setErrorBanner(
        err instanceof Error
          ? `White BG failed: ${err.message}`
          : "White BG failed. Please try again."
      );
    } finally {
      setProcessingPhotoId(null);
      setProcessingPhotoLabel(null);
    }
  };

  const switchPhotoBgEngine = async (photoId: string) => {
    const target = photos.find((p) => p.id === photoId);
    if (!target || !target.whiteBg) return;
    const nextMode =
      target.cutoutEngine === "studio_ai" ? "local_isnet" : "studio_ai";
    setErrorBanner(null);
    setProcessingPhotoId(photoId);
    setProcessingPhotoLabel(
      nextMode === "local_isnet"
        ? "Switching to Local AI cutout…"
        : "Switching to Studio AI…"
    );
    try {
      const bgResult = await removeBackgroundSmart(target.originalDataUrl, {
        mode: nextMode,
        onProgress: (label) => setProcessingPhotoLabel(label),
      });
      const processed = await renderProcessedPhoto(target.originalDataUrl, {
        rotation: target.rotation,
        crop: target.crop,
        enhanced: target.enhanced,
        whiteBg: true,
        cutoutDataUrl: bgResult.dataUrl,
      });
      setPhotos((prev) =>
        prev.map((p) =>
          p.id === photoId
            ? {
                ...p,
                whiteBg: true,
                cutoutDataUrl: bgResult.dataUrl,
                cutoutEngine: bgResult.engine,
                cutoutEngineLabel: bgResult.engineLabel,
                processedDataUrl: processed,
                hostedUrl: null,
              }
            : p
        )
      );
    } catch (err) {
      console.error("[ListingStudio] Switch BG engine failed:", err);
      setErrorBanner(
        err instanceof Error
          ? `Could not switch background model: ${err.message}`
          : "Could not switch background model. Please try again."
      );
    } finally {
      setProcessingPhotoId(null);
      setProcessingPhotoLabel(null);
    }
  };

  const openCropForPhoto = async (photo: StudioPhoto) => {
    const previewUrl =
      photo.rotation === 0
        ? photo.originalDataUrl
        : await renderProcessedPhoto(photo.originalDataUrl, {
            rotation: photo.rotation,
            crop: null,
            enhanced: false,
            whiteBg: false,
          });
    setCropModal({
      photoId: photo.id,
      previewUrl,
      initialCrop: photo.crop,
    });
  };

  const movePhoto = (fromIdx: number, toIdx: number) => {
    if (toIdx < 0 || toIdx >= photos.length || fromIdx === toIdx) return;
    setPhotos((prev) => {
      const next = [...prev];
      const [moved] = next.splice(fromIdx, 1);
      next.splice(toIdx, 0, moved);
      return next;
    });
  };

  const removePhoto = (photoId: string) => {
    setPhotos((prev) => prev.filter((p) => p.id !== photoId));
  };

  const loadFromDeathPile = (draftId: string) => {
    if (!draftId) {
      setLoadedDraftId(null);
      return;
    }
    const found = draftItems.find((d) => d.id === draftId);
    if (!found) return;
    setLoadedDraftId(found.id);
    setWhatIsIt(found.title || "");
    if (found.sku) setCustomSkuOverride(found.sku);
    if (found.cogs > 0) setCogsInput(String(found.cogs));
    if (found.floor_price > 0) setLowestPrice(String(found.floor_price));
    if (found.source_location) setSkuSource(found.source_location);
    if (found.notes) setNotes(found.notes);
    if (found.item_specifics?.fb_local_only === "true") {
      setSellOn("facebook");
    }
    setPublishedResult(null);
    setDraft(null);
    setErrorBanner(null);
  };

  const applyDraftToForm = (d: ListingStudioDraftResponse) => {
    setDraft(d);
    setEditTitle(d.title);
    setEditBrand(d.brand);
    setEditCategoryId(d.selectedCategoryId);
    setEditCategoryPath(d.selectedCategoryPath);
    setCategoryOptions(d.suggestedCategories || []);
    setCategorySearchQuery(d.categorySearchQuery || d.title || "");
    setCategorySearchNote(
      d.suggestedCategories.length === 0
        ? "No eBay category auto-matched yet — search keywords below or enter a numeric Category ID."
        : null
    );
    setEditCondition(d.conditionChoice);
    setEditCondDesc(d.conditionDescription);
    setEditDescPlain(d.descriptionPlain);
    setEditFbCopy(d.facebookCopy);
    setEditPrice(d.suggestedPrice.toFixed(2));
    setEditFloorPrice(d.floorPrice.toFixed(2));
    setEditQty("1");
    setEditWeightLbs(String(Math.floor(d.weightOz / 16)));
    setEditWeightOz(String(d.weightOz % 16));
    setEditLen(String(d.lengthIn));
    setEditWid(String(d.widthIn));
    setEditHgt(String(d.heightIn));
    setEditSpecs(d.itemSpecifics);
    if (d.isLocalPickupRecommended && sellOn === "ebay") {
      setSellOn("facebook");
    }
  };

  const applyRecoveredEbayDraft = (d: EbayUnpublishedDraftOffer) => {
    const recoveredPhotos: StudioPhoto[] = d.imageUrls.map((url, idx) => ({
      id: `ebay-draft-${d.offerId}-${idx}`,
      name: `ebay-photo-${idx + 1}.jpg`,
      originalDataUrl: url,
      processedDataUrl: url,
      rotation: 0,
      crop: null,
      enhanced: false,
      whiteBg: false,
      hostedUrl: url,
    }));

    const basePrice = d.price > 0 ? d.price : 24.99;
    const resolvedFloor =
      d.floorPrice && d.floorPrice > 0
        ? d.floorPrice
        : Math.max(5, Math.round(basePrice * 0.75));
    const qEnc = encodeURIComponent(d.title || d.sku);
    const fbCopy = [
      d.title,
      d.price > 0 ? `Price: $${d.price.toFixed(2)}` : "",
      d.descriptionPlain,
    ]
      .filter(Boolean)
      .join("\n\n");

    const syntheticDraft: ListingStudioDraftResponse = {
      mode: "heuristic",
      modelUsed: "ebay-draft-recovery",
      title: d.title,
      brand: d.brand,
      conditionChoice: d.conditionChoice,
      conditionDescription: d.conditionDescription,
      descriptionPlain: d.descriptionPlain,
      descriptionHtml:
        d.descriptionHtml || buildHtmlFromPlain(d.descriptionPlain),
      facebookCopy: fbCopy,
      categorySearchQuery: d.title,
      suggestedCategories: d.categoryId
        ? [
            {
              categoryId: d.categoryId,
              categoryName: `eBay Category #${d.categoryId}`,
              categoryPath: `eBay Category #${d.categoryId}`,
              percentItemFound: 100,
            },
          ]
        : [],
      selectedCategoryId: d.categoryId,
      selectedCategoryPath: d.categoryId
        ? `eBay Category #${d.categoryId}`
        : "",
      itemSpecifics: d.itemSpecifics,
      suggestedPrice: basePrice,
      lowCompPrice: resolvedFloor,
      highCompPrice: Math.round(basePrice * 1.25),
      floorPrice: resolvedFloor,
      weightOz: d.weightOz,
      lengthIn: d.lengthIn,
      widthIn: d.widthIn,
      heightIn: d.heightIn,
      detectedScaleReading: null,
      scalePhotoIndices: [],
      detectedMeasurements: [],
      isMediaEligible: false,
      isLocalPickupRecommended: false,
      ebaySoldUrl: `https://www.ebay.com/sch/i.html?_nkw=${qEnc}&LH_Sold=1&LH_Complete=1`,
      ebayActiveUrl: `https://www.ebay.com/sch/i.html?_nkw=${qEnc}`,
      facebookSoldUrl: `https://www.facebook.com/marketplace/search/?query=${qEnc}&availability=out%20of%20stock`,
      facebookActiveUrl: `https://www.facebook.com/marketplace/search/?query=${qEnc}`,
    };

    setPhotos(recoveredPhotos);
    setLoadedDraftId(null);
    setCustomSkuOverride(d.sku || null);
    setWhatIsIt(d.title || "");
    setConditionInput(d.conditionChoice);
    if (d.floorPrice && d.floorPrice > 0) {
      setLowestPrice(d.floorPrice.toFixed(2));
    }
    setPublishedResult(null);
    setErrorBanner(null);

    applyDraftToForm(syntheticDraft);
    setEditQty(String(Math.max(1, d.quantity || 1)));
    setShowEbayDraftModal(false);
    setRecoveryBanner(
      `Recovered "${d.title || d.sku}" with ${recoveredPhotos.length} photo${recoveredPhotos.length === 1 ? "" : "s"} from eBay draft #${d.offerId} (SKU: ${d.sku}). Photos are already hosted on eBay — verify Condition & click Publish to eBay!`
    );
  };

  const handleFetchUnpublishedEbayDrafts = async (specificOfferId?: string) => {
    setIsLoadingEbayDrafts(true);
    setErrorBanner(null);
    try {
      const cleanId = (specificOfferId ?? "").trim();
      const url = cleanId
        ? `/api/ebay/draft-offer?offerId=${encodeURIComponent(cleanId)}`
        : "/api/ebay/draft-offer";
      const res = await fetch(url, { cache: "no-store" });
      const data = (await res.json()) as {
        drafts?: EbayUnpublishedDraftOffer[];
        error?: string;
      };
      if (!res.ok) {
        throw new Error(data.error || "Failed to load eBay drafts");
      }

      const found = Array.isArray(data.drafts) ? data.drafts : [];
      setEbayDraftPicker(found);

      if (found.length === 1) {
        applyRecoveredEbayDraft(found[0]);
      } else {
        setShowEbayDraftModal(true);
        if (found.length === 0 && cleanId) {
          setErrorBanner(
            `No eBay draft found for Offer ID #${cleanId}. Double-check the Offer ID and try again.`
          );
        }
      }
    } catch (err) {
      setErrorBanner(
        err instanceof Error ? err.message : "Could not load eBay draft offers"
      );
      setShowEbayDraftModal(true);
    } finally {
      setIsLoadingEbayDrafts(false);
    }
  };

  const handleSearchCategories = async (queryOverride?: string) => {
    const q = (queryOverride ?? categorySearchQuery).trim() || editTitle.trim();
    if (!q) {
      setCategorySearchNote(
        "Enter 2–4 keywords (e.g. Men T-Shirt) or type a numeric eBay Category ID."
      );
      return;
    }

    setIsSearchingCategories(true);
    setCategorySearchNote(null);
    try {
      const res = await fetch(
        `/api/ebay/categories?q=${encodeURIComponent(q)}`,
        { cache: "no-store" }
      );
      const data = (await res.json()) as {
        categories?: SuggestedEbayCategory[];
        configured?: boolean;
        error?: string;
      };
      if (!res.ok) {
        throw new Error(data.error || "Category lookup failed");
      }
      const next = Array.isArray(data.categories) ? data.categories : [];
      if (next.length > 0) {
        setCategoryOptions(next);
        setEditCategoryId(next[0].categoryId);
        setEditCategoryPath(next[0].categoryPath);
        setCategorySearchNote(null);
      } else {
        setCategorySearchNote(
          data.configured === false
            ? "eBay API credentials not configured — enter a numeric Category ID manually."
            : `No eBay categories matched "${q}". Try 2–3 broader words or enter a numeric Category ID.`
        );
      }
    } catch (err) {
      setCategorySearchNote(
        err instanceof Error
          ? err.message
          : "Category lookup failed — enter a numeric Category ID manually."
      );
    } finally {
      setIsSearchingCategories(false);
    }
  };

  const executePublish = async (
    overrideDraft?: ListingStudioDraftResponse,
    overridePhotos?: StudioPhoto[]
  ) => {
    const sourcePhotos = overridePhotos ?? photos;
    const publishableEntries = sourcePhotos
      .map((photo, originalIdx) => ({ photo, originalIdx }))
      .filter(({ photo }) => !photo.excludeFromPublish);

    const activeTitle = (overrideDraft?.title ?? editTitle).trim();
    const activePrice = Number(overrideDraft?.suggestedPrice ?? editPrice) || 0;
    const activeFloor = Number(overrideDraft?.floorPrice ?? editFloorPrice) || 0;
    const activeCatId = (overrideDraft?.selectedCategoryId ?? editCategoryId)
      .replace(/^#/, "")
      .trim();
    const activeCatPath = (overrideDraft?.selectedCategoryPath ?? editCategoryPath).trim();
    const activeCatQuery = (
      overrideDraft?.categorySearchQuery ??
      categorySearchQuery ??
      draft?.categorySearchQuery ??
      ""
    ).trim();
    const activeCond = overrideDraft?.conditionChoice ?? editCondition;
    const activeCondDesc = overrideDraft?.conditionDescription ?? editCondDesc;
    const activeDescPlain = overrideDraft?.descriptionPlain ?? editDescPlain;
    const activeDescHtml =
      overrideDraft?.descriptionHtml || buildHtmlFromPlain(activeDescPlain);
    const activeFbCopy = overrideDraft?.facebookCopy ?? editFbCopy;
    const activeBrand = overrideDraft?.brand ?? editBrand;
    const activeSpecs = overrideDraft?.itemSpecifics ?? editSpecs;
    const activeWeightOz = overrideDraft
      ? overrideDraft.weightOz
      : Math.max(
          2,
          (Number(editWeightLbs) || 0) * 16 + (Number(editWeightOz) || 0)
        );
    const activeLen = overrideDraft ? overrideDraft.lengthIn : Number(editLen) || 10;
    const activeWid = overrideDraft ? overrideDraft.widthIn : Number(editWid) || 8;
    const activeHgt = overrideDraft ? overrideDraft.heightIn : Number(editHgt) || 4;

    if (!activeTitle) {
      setErrorBanner("Enter a listing title before publishing.");
      return;
    }
    if (
      publishableEntries.length === 0 &&
      (sellOn === "ebay" || sellOn === "both" || sellOn === "other")
    ) {
      setErrorBanner(
        "At least 1 non-hidden photo is required before publishing (un-hide a photo or add another photo)."
      );
      return;
    }

    setIsPublishing(true);
    setErrorBanner(null);

    try {
      // 1. Upload ONLY included (non-scale) photos to eBay Commerce Media in 3-at-a-time batches
      const updatedPhotos = [...sourcePhotos];
      const uploadedUrls: string[] = new Array(publishableEntries.length).fill("");
      let completedCount = 0;

      const uploadOne = async (pubIdx: number) => {
        const { photo: p, originalIdx } = publishableEntries[pubIdx];
        if (p.hostedUrl && /^https?:\/\//i.test(p.hostedUrl)) {
          uploadedUrls[pubIdx] = p.hostedUrl;
          completedCount += 1;
          return;
        }
        let upRes: Response;
        if (p.processedDataUrl.startsWith("data:")) {
          const blob = await (await fetch(p.processedDataUrl)).blob();
          const form = new FormData();
          form.append("file", blob, p.name || `photo-${pubIdx + 1}.jpg`);
          form.append("fileName", p.name || `photo-${pubIdx + 1}.jpg`);
          upRes = await fetch("/api/ebay/upload-photo", {
            method: "POST",
            body: form,
          });
        } else {
          upRes = await fetch("/api/ebay/upload-photo", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              imageBase64: p.processedDataUrl,
              fileName: p.name,
            }),
          });
        }
        const upData = (await upRes.json()) as { url?: string; error?: string };
        if (!upRes.ok || !upData.url) {
          throw new Error(
            upData.error || `Failed uploading photo #${pubIdx + 1}`
          );
        }
        uploadedUrls[pubIdx] = upData.url;
        updatedPhotos[originalIdx] = { ...p, hostedUrl: upData.url };
        completedCount += 1;
        setStatusBanner(
          `Uploading photos (${completedCount}/${publishableEntries.length})…`
        );
      };

      const pendingCount = publishableEntries.filter(
        ({ photo: p }) => !(p.hostedUrl && /^https?:\/\//i.test(p.hostedUrl))
      ).length;
      if (pendingCount > 0) {
        setStatusBanner(
          `Uploading ${pendingCount} photo${pendingCount === 1 ? "" : "s"}…`
        );
      }

      const BATCH_SIZE = 3;
      for (
        let start = 0;
        start < publishableEntries.length;
        start += BATCH_SIZE
      ) {
        const batchIndices: number[] = [];
        for (
          let idx = start;
          idx < Math.min(start + BATCH_SIZE, publishableEntries.length);
          idx++
        ) {
          batchIndices.push(idx);
        }
        await Promise.all(batchIndices.map((idx) => uploadOne(idx)));
      }
      setPhotos(updatedPhotos);

      // 2. Publish live to eBay (if enabled) + save into Command Center + queue selected non-eBay channels
      const publishToEbay = sellOn === "ebay" || sellOn === "both";
      const crossListTargets: Array<Exclude<MarketplaceType, "ebay">> = [];
      if (sellOn !== "facebook") {
        if (crossListPoshmark) crossListTargets.push("poshmark");
        if (crossListMercari) crossListTargets.push("mercari");
        if (crossListDepop) crossListTargets.push("depop");
        if (crossListEtsy) crossListTargets.push("etsy");
        if (sellOn === "other" && crossListFacebook) {
          crossListTargets.push("facebook");
        }
      }

      if (!publishToEbay && sellOn !== "facebook" && crossListTargets.length === 0) {
        setErrorBanner(
          "Select at least one marketplace (e.g. Mercari, Facebook, Etsy, or eBay) before publishing."
        );
        setIsPublishing(false);
        setStatusBanner(null);
        return;
      }

      setStatusBanner(
        sellOn === "facebook"
          ? "Saving Facebook Local-Only item to Command Center…"
          : !publishToEbay
            ? `Saving item & queueing ${crossListTargets.map((c) => c.toUpperCase()).join(", ")} (skipping eBay)…`
            : crossListTargets.length > 0 && uploadedUrls.length > 12
              ? "Publishing to eBay & curating best photos for cross-listing…"
              : "Publishing live to eBay & syncing Command Center…"
      );

      const pubRes = await fetch("/api/ebay/publish", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          draftItemId: loadedDraftId,
          sku: finalSku,
          binLocation: finalBin,
          sourceLocation: skuSource.trim() || null,
          cogs: Number(cogsInput) || 0,
          title: activeTitle,
          brand: activeBrand,
          categoryId: activeCatId,
          categoryPath: activeCatPath,
          categorySearchQuery: activeCatQuery || null,
          conditionChoice: activeCond,
          conditionDescription: activeCondDesc,
          descriptionPlain: activeDescPlain,
          descriptionHtml: activeDescHtml,
          facebookCopy: activeFbCopy,
          itemSpecifics: activeSpecs,
          price: activePrice,
          floorPrice: activeFloor,
          quantity: Math.max(1, Number(editQty) || 1),
          weightOz: activeWeightOz,
          lengthIn: activeLen,
          widthIn: activeWid,
          heightIn: activeHgt,
          freeShipping,
          imageUrls: uploadedUrls,
          sellOn,
          crossListTargets,
        }),
      });

      const pubData = (await pubRes.json()) as {
        sku?: string;
        ebayListingId?: string | null;
        ebayUrl?: string | null;
        queuedCrossLists?: string[];
        message?: string;
        error?: string;
      };

      if (!pubRes.ok) {
        throw new Error(pubData.error || "Publishing failed");
      }

      const finalResultSku = pubData.sku || finalSku;
      setPublishedResult({
        sku: finalResultSku,
        title: activeTitle,
        price: activePrice,
        bin: finalBin,
        ebayListingId: pubData.ebayListingId || null,
        ebayUrl: pubData.ebayUrl || null,
        queuedCrossLists: pubData.queuedCrossLists || [],
        facebookCopy: activeFbCopy,
      });

      await onPublished({
        sku: finalResultSku,
        ebayUrl: pubData.ebayUrl,
        message: pubData.message || "Listing published!",
      });
    } catch (err) {
      setErrorBanner(
        err instanceof Error ? err.message : "Could not publish listing"
      );
    } finally {
      setIsPublishing(false);
      setStatusBanner(null);
    }
  };

  const handleGenerate = async () => {
    if (photos.length === 0 && !whatIsIt.trim()) {
      setErrorBanner("Drop at least 1 photo or tell us what the item is.");
      return;
    }

    setIsGenerating(true);
    setErrorBanner(null);
    setPublishedResult(null);
    setStatusBanner("Analyzing photos (including scales & tape measures) & eBay category…");

    try {
      const sampledPhotos = selectRepresentativeVisionPhotos(photos, 10);
      const visionImages = await Promise.all(
        sampledPhotos.map(async (p) => ({
          base64: await shrinkForAiVision(p.processedDataUrl),
          mimeType: "image/jpeg",
        }))
      );

      const res = await fetch("/api/ai/listing-studio", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          images: visionImages,
          sku: finalSku,
          whatIsIt,
          testedStatus,
          conditionInput,
          included,
          missing,
          flaws,
          measurementsWeight,
          includeMeasurementsInDescription: includeMeasurementsInDesc,
          notes,
          lowestPrice: Number(lowestPrice) || null,
          cogs: Number(cogsInput) || null,
          aiRules,
        }),
      });

      const data = (await res.json()) as ListingStudioDraftResponse & {
        error?: string;
      };
      if (!res.ok) {
        throw new Error(data.error || "AI listing generation failed");
      }

      applyDraftToForm(data);

      let nextPhotosForPublish = photos;
      const detectedScaleIds = new Set<string>();
      if (Array.isArray(data.scalePhotoIndices) && photos.length > 1) {
        for (const idx of data.scalePhotoIndices) {
          const hit = sampledPhotos[idx];
          if (hit?.id) detectedScaleIds.add(hit.id);
        }
      }
      if (detectedScaleIds.size > 0 && detectedScaleIds.size < photos.length) {
        nextPhotosForPublish = photos.map((p) =>
          detectedScaleIds.has(p.id)
            ? { ...p, isScalePhoto: true, excludeFromPublish: true }
            : { ...p, isScalePhoto: false }
        );
        setPhotos(nextPhotosForPublish);
      }

      if (instantPublish) {
        await executePublish(data, nextPhotosForPublish);
      } else {
        setTimeout(() => {
          draftSectionRef.current?.scrollIntoView({
            behavior: "smooth",
            block: "start",
          });
        }, 120);
      }
    } catch (err) {
      setErrorBanner(
        err instanceof Error ? err.message : "Failed to generate listing"
      );
    } finally {
      setIsGenerating(false);
      setStatusBanner(null);
    }
  };

  const handleRunGhostMannequin = async (
    photo: StudioPhoto,
    mode: StudioAiPhotoMode = "ghost_mannequin"
  ) => {
    const sourceUrl = photo.processedDataUrl || photo.originalDataUrl;
    if (!sourceUrl) return;
    setGhostModal({
      mode,
      photoId: photo.id,
      originalDataUrl: sourceUrl,
      generatedDataUrl: null,
      isLoading: true,
      errorMessage: null,
      modelUsed: null,
    });
    try {
      const endpoint =
        mode === "ghost_mannequin"
          ? "/api/ai/ghost-mannequin"
          : "/api/ai/studio-polish";
      const res = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          imageDataUrl: sourceUrl,
          mode: mode === "ghost_mannequin" ? undefined : mode,
          itemHint: editTitle.trim() || whatIsIt.trim() || "",
        }),
      });
      const data = (await res.json()) as {
        dataUrl?: string;
        modelUsed?: string;
        error?: string;
      };
      if (!res.ok || !data.dataUrl) {
        throw new Error(data.error || "Could not generate enhanced studio photo");
      }
      setGhostModal((prev) =>
        prev && prev.photoId === photo.id && prev.mode === mode
          ? {
              ...prev,
              generatedDataUrl: data.dataUrl || null,
              modelUsed: data.modelUsed || null,
              isLoading: false,
              errorMessage: null,
            }
          : prev
      );
    } catch (err) {
      setGhostModal((prev) =>
        prev && prev.photoId === photo.id && prev.mode === mode
          ? {
              ...prev,
              isLoading: false,
              errorMessage:
                err instanceof Error
                  ? err.message
                  : "Studio photo generation failed",
            }
          : prev
      );
    }
  };

  const resetForNextItem = () => {
    setPhotos([]);
    setLoadedDraftId(null);
    setCustomSkuOverride(null);
    // Auto-increment numeric item # for fast batch listing!
    if (/^\d+$/.test(itemNum.trim())) {
      const len = itemNum.trim().length;
      const next = String(Number(itemNum.trim()) + 1).padStart(len, "0");
      setItemNum(next);
    }
    setCogsInput("");
    setWhatIsIt("");
    setTestedStatus("Doesn't apply");
    setConditionInput("decide");
    setIncluded("");
    setMissing("");
    setFlaws("");
    setMeasurementsWeight("");
    setNotes("");
    setLowestPrice("");
    setFreeShipping(false);
    setDraft(null);
    setEditCategoryId("");
    setEditCategoryPath("");
    setCategoryOptions([]);
    setCategorySearchQuery("");
    setCategorySearchNote(null);
    setPublishedResult(null);
    setErrorBanner(null);
    setStatusBanner(null);
    setRecoveryBanner(null);
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  const estNetProfit = useMemo(() => {
    const p = Number(editPrice) || 0;
    const c = Number(cogsInput) || 0;
    if (p <= 0) return 0;
    const fee = sellOn === "facebook" ? 0 : p * 0.1325 + 0.3;
    const ship = freeShipping && sellOn !== "facebook" ? 6.5 : 0;
    return p - fee - ship - c;
  }, [editPrice, cogsInput, sellOn, freeShipping]);

  // Live 6-marketplace compliance preview (flags e.g. used perfume blocked on eBay/Poshmark/Depop, allowed on Mercari/Etsy/FB)
  const marketplaceCompliance = useMemo(() => {
    const titleVal = (editTitle || whatIsIt || "").trim();
    if (!titleVal) {
      return null;
    }
    const specsObj: Record<string, string> = {};
    for (const s of editSpecs) {
      if (s.name.trim() && s.value.trim()) {
        specsObj[s.name.trim()] = s.value.trim();
      }
    }
    const condLabel =
      editCondition === "new_sealed" || editCondition === "new_with_tags"
        ? "New"
        : editCondition === "new_opened" || editCondition === "new_without_tags"
          ? "Open box"
          : "Pre-owned Used";
    const totalOz =
      (Number(editWeightLbs) || 0) * 16 + (Number(editWeightOz) || 0);
    const pseudoItem: InventoryItem = {
      id: "studio-preview",
      sku: finalSku,
      title: titleVal,
      description_html: null,
      description_plain: [editDescPlain, editCondDesc].filter(Boolean).join("\n"),
      condition: condLabel,
      brand: editBrand || null,
      category_hint: editCategoryPath || null,
      cogs: Number(cogsInput) || 0,
      prep_cost: 0,
      target_price: Number(editPrice) || 20,
      floor_price: Number(editFloorPrice) || 10,
      bin_location: finalBin || null,
      source_location: skuSource || null,
      weight_oz: totalOz > 0 ? totalOz : null,
      length_in: Number(editLen) || null,
      width_in: Number(editWid) || null,
      height_in: Number(editHgt) || null,
      item_specifics: specsObj,
      image_urls: [],
      status: "draft",
      acquired_at: new Date().toISOString(),
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    const ask = Number(editPrice) || 20;
    const channels: MarketplaceType[] = [
      "ebay",
      "poshmark",
      "mercari",
      "depop",
      "etsy",
      "facebook",
    ];
    const map = {} as Record<MarketplaceType, MarketplaceComplianceResult>;
    for (const ch of channels) {
      map[ch] = evaluateMarketplaceCompliance({
        item: pseudoItem,
        targetMarketplace: ch,
        suggestedPrice: ask,
      });
    }
    return map;
  }, [
    editTitle,
    whatIsIt,
    editSpecs,
    editCondition,
    editWeightLbs,
    editWeightOz,
    finalSku,
    editDescPlain,
    editCondDesc,
    editBrand,
    editCategoryPath,
    cogsInput,
    editPrice,
    editFloorPrice,
    finalBin,
    skuSource,
    editLen,
    editWid,
    editHgt,
  ]);

  const applyAllowedMarketplacesOnly = () => {
    if (!marketplaceCompliance) return;
    const ebayAllowed = marketplaceCompliance.ebay.allowed;
    const poshAllowed = marketplaceCompliance.poshmark.allowed;
    const mercariAllowed = marketplaceCompliance.mercari.allowed;
    const depopAllowed = marketplaceCompliance.depop.allowed;
    const etsyAllowed = marketplaceCompliance.etsy.allowed;
    const fbAllowed = marketplaceCompliance.facebook.allowed;

    setCrossListPoshmark(poshAllowed);
    setCrossListMercari(mercariAllowed);
    setCrossListDepop(depopAllowed);
    setCrossListEtsy(etsyAllowed);
    setCrossListFacebook(fbAllowed);

    if (ebayAllowed) {
      setSellOn(fbAllowed ? "both" : "ebay");
    } else if (poshAllowed || mercariAllowed || depopAllowed || etsyAllowed) {
      setSellOn("other");
    } else if (fbAllowed) {
      setSellOn("facebook");
    } else {
      setSellOn("other");
    }
  };

  return (
    <div className="space-y-4 max-w-5xl">
      {/* Header + Death Pile Loader + Instant Mode Toggle */}
      <section className="bg-white border border-[#E4E4DD] rounded-xl p-4 sm:p-5 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-start gap-3">
          <div className="w-10 h-10 rounded-xl bg-[#ECFDF5] border border-[#A7F3D0] text-[#0F766E] flex items-center justify-center shrink-0">
            <Wand2 className="w-5 h-5" />
          </div>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-base font-bold text-[#14151A]">
                Listing Studio
              </h2>
              <span className="px-2 py-0.5 rounded-full text-[10px] font-mono font-semibold bg-[#ECFDF5] text-[#0F766E] border border-[#A7F3D0]">
                {isLiveMode ? "LIVE EBAY PUBLISH" : "DEMO MODE"}
              </span>
            </div>
            <p className="text-xs text-[#5C606B] mt-0.5">
              Drop photos &amp; quick notes in → AI builds your SEO title, eBay
              category, specifics &amp; FB copy → publishes live to eBay &amp;
              queues Mac Mini Auto-Pilot.
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {/* Single vs Batch Parallel Studio Switcher */}
          <div className="inline-flex items-center p-0.5 rounded-lg bg-[#F1F1EC] border border-[#E4E4DD]">
            <button
              type="button"
              onClick={() => setStudioMode("single")}
              className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-semibold transition cursor-pointer ${
                studioMode === "single"
                  ? "bg-white text-[#14151A] shadow-xs"
                  : "text-[#5C606B] hover:text-[#14151A]"
              }`}
            >
              <Wand2 className="w-3.5 h-3.5 text-[#0F766E]" />
              <span>Single</span>
            </button>
            <button
              type="button"
              onClick={() => setStudioMode("batch")}
              className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-semibold transition cursor-pointer ${
                studioMode === "batch"
                  ? "bg-[#14151A] text-white shadow-xs"
                  : "text-[#5C606B] hover:text-[#14151A]"
              }`}
            >
              <Layers className="w-3.5 h-3.5 text-[#FDE047]" />
              <span>Batch Studio</span>
            </button>
          </div>

          <button
            type="button"
            onClick={() => setShowAiRulesModal(true)}
            title="Configure Account-Wide & Category-Specific AI Listing Rules (applied in both Single & Batch Studio)"
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-[#A7F3D0] bg-[#ECFDF5] hover:bg-[#D1FAE5] text-xs font-semibold text-[#065F46] cursor-pointer transition-colors"
          >
            <SlidersHorizontal className="w-3.5 h-3.5 text-[#0F766E]" />
            <span>
              AI Rules (
              {aiRules.categoryRules.filter((r) => r.enabled).length})
            </span>
          </button>

          {studioMode === "single" && (
            <>
              <button
                type="button"
                disabled={isLoadingEbayDrafts}
                onClick={() => handleFetchUnpublishedEbayDrafts()}
                title="Restore photos, title, price, and specifics from an unpublished eBay draft offer"
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-[#BFDBFE] bg-[#EFF6FF] hover:bg-[#DBEAFE] text-xs font-semibold text-[#1D4ED8] disabled:opacity-50 cursor-pointer transition-colors"
              >
                {isLoadingEbayDrafts ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <History className="w-3.5 h-3.5" />
                )}
                <span>Recover eBay Draft</span>
              </button>

              {draftItems.length > 0 && (
                <select
                  aria-label="Load from Death Pile"
                  value={loadedDraftId || ""}
                  onChange={(e) => loadFromDeathPile(e.target.value)}
                  className="px-2.5 py-1.5 rounded-lg border border-[#DDE2DF] bg-[#FAFBF9] text-xs font-medium text-[#14151A] max-w-[230px] cursor-pointer"
                >
                  <option value="">
                    Pull from Death Pile ({draftItems.length})…
                  </option>
                  {draftItems.map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.sku} · {d.title.slice(0, 32)}
                    </option>
                  ))}
                </select>
              )}

              <label
                title="Skip review and immediately upload photos & publish live to eBay after AI analyzes"
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-[#DDE2DF] bg-[#FAFBF9] text-xs font-medium text-[#14151A] cursor-pointer select-none"
              >
                <input
                  type="checkbox"
                  checked={instantPublish}
                  onChange={(e) => setInstantPublish(e.target.checked)}
                  className="accent-[#0F766E] rounded"
                />
                <Zap className="w-3.5 h-3.5 text-[#D97706]" />
                <span>1-Click Auto-Publish</span>
              </label>
            </>
          )}
        </div>
      </section>

      {studioMode === "batch" ? (
        <BatchListingStudio
          skuSource={skuSource}
          onChangeSkuSource={setSkuSource}
          skuDate={skuDate}
          onChangeSkuDate={setSkuDate}
          locKind={locKind}
          onChangeLocKind={setLocKind}
          locCode={locCode}
          onChangeLocCode={setLocCode}
          itemNum={itemNum}
          onChangeItemNum={setItemNum}
          isLiveMode={isLiveMode}
          aiRules={aiRules}
          onPublished={onPublished}
        />
      ) : (
        <>

      {/* Recovered Draft Confirmation Banner */}
      {recoveryBanner && (
        <div className="bg-[#ECFDF5] border border-[#A7F3D0] text-[#065F46] rounded-xl px-4 py-3 text-xs flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-[#0F766E] shrink-0" />
            <span>{recoveryBanner}</span>
          </div>
          <button
            type="button"
            onClick={() => setRecoveryBanner(null)}
            className="p-1 hover:bg-[#D1FAE5] rounded cursor-pointer shrink-0"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Unpublished eBay Draft Picker Card */}
      {showEbayDraftModal && (
        <section className="bg-white border-2 border-[#93C5FD] rounded-xl p-4 sm:p-5 space-y-3 shadow-sm">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <History className="w-4 h-4 text-[#1D4ED8]" />
              <h3 className="text-sm font-bold text-[#14151A]">
                Recover Unpublished eBay Drafts
              </h3>
              {ebayDraftPicker.length > 0 && (
                <span className="px-2 py-0.5 rounded-full text-[10px] font-mono font-semibold bg-[#EFF6FF] text-[#1D4ED8] border border-[#BFDBFE]">
                  {ebayDraftPicker.length} FOUND
                </span>
              )}
            </div>
            <button
              type="button"
              onClick={() => setShowEbayDraftModal(false)}
              className="p-1 text-[#5C606B] hover:text-[#14151A] hover:bg-[#F3F4F6] rounded cursor-pointer"
              aria-label="Close eBay draft recovery"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <input
              type="text"
              value={manualOfferIdInput}
              onChange={(e) => setManualOfferIdInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && manualOfferIdInput.trim()) {
                  handleFetchUnpublishedEbayDrafts(manualOfferIdInput);
                }
              }}
              placeholder="Or paste exact eBay Offer ID (e.g. 1197284926016)"
              className="flex-1 min-w-[220px] px-3 py-1.5 rounded-lg border border-[#DDE2DF] bg-[#FAFBF9] text-xs font-mono text-[#14151A]"
            />
            <button
              type="button"
              disabled={isLoadingEbayDrafts || !manualOfferIdInput.trim()}
              onClick={() =>
                handleFetchUnpublishedEbayDrafts(manualOfferIdInput)
              }
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#1D4ED8] text-white text-xs font-semibold hover:bg-[#1E40AF] disabled:opacity-50 cursor-pointer"
            >
              {isLoadingEbayDrafts ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Search className="w-3.5 h-3.5" />
              )}
              Pull by Offer ID
            </button>
          </div>

          {ebayDraftPicker.length === 0 ? (
            <p className="text-xs text-[#5C606B]">
              No unpublished eBay drafts were auto-detected in your recent
              inventory. Paste the Offer ID from any eBay publish error above
              (e.g. <span className="font-mono">1197284926016</span>) to pull
              all its uploaded photos and draft details directly.
            </p>
          ) : (
            <div className="divide-y divide-[#ECECE6] border border-[#E4E4DD] rounded-lg overflow-hidden">
              {ebayDraftPicker.map((d) => (
                <div
                  key={d.offerId}
                  className="p-3 bg-[#FAFBF9] hover:bg-white flex flex-wrap items-center justify-between gap-3 transition-colors"
                >
                  <div className="flex items-center gap-3 min-w-0 flex-1">
                    {d.imageUrls[0] ? (
                      <img
                        src={d.imageUrls[0]}
                        alt={d.title || d.sku}
                        className="w-12 h-12 rounded-lg object-cover border border-[#DDE2DF] shrink-0 bg-white"
                      />
                    ) : (
                      <div className="w-12 h-12 rounded-lg border border-[#DDE2DF] bg-[#F3F4F6] flex items-center justify-center text-[10px] text-[#7C858D] shrink-0">
                        No img
                      </div>
                    )}
                    <div className="min-w-0">
                      <div className="text-xs font-semibold text-[#14151A] truncate">
                        {d.title || "(Untitled Draft)"}
                      </div>
                      <div className="text-[11px] text-[#5C606B] font-mono flex flex-wrap items-center gap-x-2 gap-y-0.5 mt-0.5">
                        <span>SKU: {d.sku}</span>
                        <span>·</span>
                        <span>
                          {d.imageUrls.length} photo
                          {d.imageUrls.length === 1 ? "" : "s"}
                        </span>
                        {d.price > 0 && (
                          <>
                            <span>·</span>
                            <span>${d.price.toFixed(2)}</span>
                          </>
                        )}
                        <span>·</span>
                        <span>Offer #{d.offerId}</span>
                      </div>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => applyRecoveredEbayDraft(d)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#0F766E] hover:bg-[#115E59] text-white text-xs font-semibold cursor-pointer shrink-0"
                  >
                    <History className="w-3.5 h-3.5" />
                    Restore Photos &amp; Draft
                  </button>
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      {/* Success Banner after Live Publish */}
      {publishedResult && (
        <section className="bg-[#ECFDF5] border-2 border-[#10B981] rounded-xl p-4 sm:p-5 space-y-3">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="flex items-start gap-3">
              <CheckCircle2 className="w-6 h-6 text-[#0F766E] shrink-0 mt-0.5" />
              <div>
                <h3 className="text-sm font-bold text-[#065F46]">
                  {publishedResult.ebayUrl
                    ? `Published LIVE on eBay! (#${publishedResult.ebayListingId})`
                    : publishedResult.queuedCrossLists.length > 0
                      ? `Saved & Queued to ${publishedResult.queuedCrossLists
                          .map((c) => c.toUpperCase())
                          .join(", ")} (Skipped eBay)!`
                      : "Saved for Facebook Marketplace Local Pickup!"}
                </h3>
                <p className="text-xs text-[#047857] mt-0.5">
                  <strong className="font-mono">{publishedResult.sku}</strong> ·{" "}
                  {publishedResult.title} ·{" "}
                  <strong className="font-mono">
                    ${publishedResult.price.toFixed(2)}
                  </strong>
                  {publishedResult.queuedCrossLists.length > 0 && (
                    <>
                      {" "}
                      · Queued to Mac Mini Auto-Pilot:{" "}
                      <strong>
                        {publishedResult.queuedCrossLists
                          .map((c) => c.toUpperCase())
                          .join(", ")}
                      </strong>
                    </>
                  )}
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {publishedResult.ebayUrl && (
                <a
                  href={publishedResult.ebayUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#0F766E] text-white text-xs font-semibold hover:bg-[#0B5B55] transition"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                  View on eBay
                </a>
              )}
              <button
                type="button"
                onClick={() =>
                  printThermalSkuLabels([
                    {
                      sku: publishedResult.sku,
                      bin: publishedResult.bin,
                      title: publishedResult.title,
                      price: publishedResult.price,
                      cogs: Number(cogsInput) || 0,
                      acquiredAt: new Date().toISOString(),
                    },
                  ])
                }
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white border border-[#A7F3D0] text-[#065F46] text-xs font-semibold hover:bg-[#D1FAE5] cursor-pointer"
              >
                <Printer className="w-3.5 h-3.5" />
                Print 2×1 Label
              </button>
              <button
                type="button"
                onClick={resetForNextItem}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#14151A] text-white text-xs font-semibold hover:bg-[#2A2C34] cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                List Next Item
              </button>
            </div>
          </div>
        </section>
      )}

      {errorBanner && (
        <div className="bg-[#FEF2F2] border border-[#FECACA] text-[#B91C1C] rounded-xl px-4 py-3 text-xs flex items-center justify-between gap-2">
          <span>{errorBanner}</span>
          <button
            type="button"
            onClick={() => setErrorBanner(null)}
            className="p-1 hover:bg-[#FEE2E2] rounded cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* SECTION 1: PHOTOS */}
      <section
        onDragEnter={(e) => {
          if (Array.from(e.dataTransfer?.types || []).includes("Files")) {
            e.preventDefault();
            setIsDraggingFiles(true);
          }
        }}
        onDragOver={(e) => {
          if (Array.from(e.dataTransfer?.types || []).includes("Files")) {
            e.preventDefault();
            e.dataTransfer.dropEffect = "copy";
            if (!isDraggingFiles) setIsDraggingFiles(true);
          }
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
            setIsDraggingFiles(false);
          }
        }}
        onDrop={(e) => {
          const dt = e.dataTransfer;
          if (!dt || !Array.from(dt.types || []).includes("Files")) return;
          e.preventDefault();
          e.stopPropagation();
          setIsDraggingFiles(false);
          const droppedFiles: File[] = [];
          if (dt.files && dt.files.length > 0) {
            droppedFiles.push(...Array.from(dt.files));
          } else if (dt.items && dt.items.length > 0) {
            for (const item of Array.from(dt.items)) {
              if (item.kind === "file") {
                const f = item.getAsFile();
                if (f) droppedFiles.push(f);
              }
            }
          }
          if (droppedFiles.length > 0) {
            void handleFilesSelected(droppedFiles);
          }
        }}
        className={`bg-white border rounded-xl p-4 sm:p-5 space-y-3 transition ${
          isDraggingFiles
            ? "border-[#0F766E] ring-2 ring-[#0F766E]/20"
            : "border-[#E4E4DD]"
        }`}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[11px] font-bold uppercase tracking-[0.07em] text-[#5C606B]">
              1. Photos ({photos.length}/{MAX_STUDIO_PHOTOS})
            </span>
            {photos.length > 12 && (
              <span className="px-2 py-0.5 rounded-full text-[10px] font-medium bg-[#EFF6FF] text-[#1D4ED8] border border-[#BFDBFE]">
                {photos.length > 16
                  ? `eBay gets all ${photos.length} · AI picks best 16 for Poshmark & 12 for Mercari`
                  : `eBay & Poshmark get all ${photos.length} · AI picks best 12 for Mercari`}
              </span>
            )}
          </div>
          <span className="text-[11px] text-[#7C858D]">
            Drag to arrange · First photo is the main photo · Auto-resized &amp;
            GPS stripped
          </span>
        </div>

        <input
          ref={fileInputRef}
          type="file"
          accept="image/*"
          multiple
          className="hidden"
          onChange={(e) => {
            if (e.target.files) handleFilesSelected(e.target.files);
            e.target.value = "";
          }}
        />
        <input
          ref={cameraInputRef}
          type="file"
          accept="image/*"
          capture="environment"
          className="hidden"
          onChange={(e) => {
            if (e.target.files) handleFilesSelected(e.target.files);
            e.target.value = "";
          }}
        />

        <div
          className={`rounded-xl border-2 border-dashed p-5 text-center transition ${
            isDraggingFiles
              ? "border-[#0F766E] bg-[#ECFDF5]"
              : "border-[#D6DCD9] bg-[#FAFBF9] hover:border-[#0F766E]/60"
          }`}
        >
          <div className="flex flex-wrap items-center justify-center gap-2">
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-[#0F766E] text-white text-xs font-semibold hover:bg-[#0B5B55] transition cursor-pointer"
            >
              <Upload className="w-3.5 h-3.5" />
              Choose Photos
            </button>
            <button
              type="button"
              onClick={() => cameraInputRef.current?.click()}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-white border border-[#DDE2DF] text-[#14151A] text-xs font-semibold hover:border-[#0F766E] hover:text-[#0F766E] transition cursor-pointer"
            >
              <Camera className="w-3.5 h-3.5" />
              Take Photo
            </button>
          </div>
          <p className="text-[11px] text-[#6B7280] mt-2">
            or drag &amp; drop up to {MAX_STUDIO_PHOTOS} photos (eBay max). Click{" "}
            <strong>Enhance</strong> or AI <strong>White</strong> on any photo
            for a clean studio cutout.
          </p>
        </div>

        {photos.length > 0 && (
          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-3 pt-1">
            {photos.map((p, idx) => {
              const busy = processingPhotoId === p.id;
              return (
                <div
                  key={p.id}
                  draggable
                  onDragStart={() => setDragPhotoIdx(idx)}
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    if (dragPhotoIdx !== null) {
                      movePhoto(dragPhotoIdx, idx);
                    }
                    setDragPhotoIdx(null);
                  }}
                  className={`rounded-xl border overflow-hidden bg-white transition ${
                    idx === 0
                      ? "border-[#0F766E] ring-2 ring-[#0F766E]/15"
                      : "border-[#E4E4DD]"
                  }`}
                >
                  <div className="relative aspect-square bg-[#F7F9F8] flex items-center justify-center overflow-hidden">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      src={p.processedDataUrl}
                      alt={p.name}
                      className={`w-full h-full object-contain transition ${
                        p.excludeFromPublish ? "opacity-45 grayscale-[30%]" : ""
                      }`}
                    />
                    {busy && (
                      <div className="absolute inset-0 bg-white/85 flex flex-col items-center justify-center gap-1.5 px-2 text-center">
                        <Loader2 className="w-5 h-5 animate-spin text-[#0F766E]" />
                        {processingPhotoLabel && (
                          <span className="text-[10px] font-semibold text-[#0F766E]">
                            {processingPhotoLabel}
                          </span>
                        )}
                      </div>
                    )}
                    <div className="absolute top-1.5 left-1.5 flex items-center gap-1">
                      <span
                        className={`px-1.5 py-0.5 rounded text-[9px] font-bold uppercase ${
                          p.excludeFromPublish
                            ? "bg-[#D97706] text-white"
                            : idx === 0
                              ? "bg-[#0F766E] text-white"
                              : "bg-black/65 text-white"
                        }`}
                      >
                        {p.excludeFromPublish
                          ? p.isScalePhoto
                            ? "SCALE · HIDDEN"
                            : "HIDDEN"
                          : idx === 0
                            ? "MAIN"
                            : `#${idx + 1}`}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => removePhoto(p.id)}
                      title="Remove photo"
                      className="absolute top-1.5 right-1.5 w-6 h-6 rounded-full bg-black/65 text-white flex items-center justify-center hover:bg-[#B91C1C] cursor-pointer"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                    {p.whiteBg && !busy && (
                      <button
                        type="button"
                        onClick={() => switchPhotoBgEngine(p.id)}
                        title={
                          p.cutoutEngine === "studio_ai"
                            ? "Processed with Studio AI — click to try Local AI pixel cutout instead"
                            : "Processed with Local AI cutout — click to try Studio AI instead"
                        }
                        className="absolute bottom-1.5 left-1.5 inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-black/70 hover:bg-[#1D4ED8] text-white text-[9px] font-semibold transition cursor-pointer"
                      >
                        <RefreshCw className="w-2.5 h-2.5" />
                        {p.cutoutEngineLabel ||
                          (p.cutoutEngine === "local_isnet"
                            ? "Local AI"
                            : "Studio AI")}
                      </button>
                    )}
                  </div>

                  {/* Per-photo controls */}
                  <div className="p-1.5 bg-[#FAFBF9] border-t border-[#ECECE6] space-y-1">
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() =>
                          updatePhotoTransform(p.id, {
                            rotation: (p.rotation + 90) % 360,
                          })
                        }
                        title="Rotate 90°"
                        className="p-1 rounded border border-[#DDE2DF] bg-white text-[#444B52] hover:border-[#0F766E] hover:text-[#0F766E] cursor-pointer"
                      >
                        <RotateCw className="w-3 h-3" />
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => openCropForPhoto(p)}
                        title={p.crop ? "Edit or reset crop" : "Crop photo"}
                        className={`inline-flex items-center justify-center gap-0.5 px-1.5 py-1 rounded text-[10px] font-semibold border transition cursor-pointer ${
                          p.crop
                            ? "bg-[#ECFDF5] border-[#0F766E] text-[#0F766E]"
                            : "bg-white border-[#DDE2DF] text-[#444B52] hover:border-[#0F766E]"
                        }`}
                      >
                        <Crop className="w-2.5 h-2.5" />
                        Crop
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() =>
                          updatePhotoTransform(p.id, { enhanced: !p.enhanced })
                        }
                        className={`flex-1 inline-flex items-center justify-center gap-0.5 px-1 py-1 rounded text-[10px] font-semibold border transition cursor-pointer ${
                          p.enhanced
                            ? "bg-[#ECFDF5] border-[#0F766E] text-[#0F766E]"
                            : "bg-white border-[#DDE2DF] text-[#444B52] hover:border-[#0F766E]"
                        }`}
                      >
                        <Sparkles className="w-2.5 h-2.5" />
                        Enhance
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() =>
                          updatePhotoTransform(p.id, { whiteBg: !p.whiteBg })
                        }
                        className={`flex-1 inline-flex items-center justify-center gap-0.5 px-1 py-1 rounded text-[10px] font-semibold border transition cursor-pointer ${
                          p.whiteBg
                            ? "bg-[#EFF6FF] border-[#1D4ED8] text-[#1D4ED8]"
                            : "bg-white border-[#DDE2DF] text-[#444B52] hover:border-[#1D4ED8]"
                        }`}
                      >
                        <Square className="w-2.5 h-2.5" />
                        White
                      </button>
                    </div>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => handleRunGhostMannequin(p, "ghost_mannequin")}
                      title="Opt-in AI 3D Ghost Mannequin cover photo (clothing) — side-by-side preview before keeping; original stays as #2"
                      className="w-full inline-flex items-center justify-center gap-1 px-1.5 py-1 rounded text-[10px] font-semibold border border-[#C7D2FE] bg-[#EEF2FF] hover:bg-[#E0E7FF] text-[#4338CA] transition cursor-pointer disabled:opacity-50"
                    >
                      <Shirt className="w-2.5 h-2.5" />
                      <span>Ghost Mannequin</span>
                    </button>
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => handleRunGhostMannequin(p, "erase_clutter")}
                        title="Nano Banana 3: Erase hanger, hands, clips & background clutter — side-by-side preview before keeping"
                        className="flex-1 inline-flex items-center justify-center gap-0.5 px-1 py-1 rounded text-[10px] font-semibold border border-[#A7F3D0] bg-[#ECFDF5] hover:bg-[#D1FAE5] text-[#047857] transition cursor-pointer disabled:opacity-50"
                      >
                        <Eraser className="w-2.5 h-2.5" />
                        <span>Erase</span>
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => handleRunGhostMannequin(p, "studio_polish")}
                        title="Nano Banana 3: Daylight studio lighting, white balance & clarity polish — side-by-side preview before keeping"
                        className="flex-1 inline-flex items-center justify-center gap-0.5 px-1 py-1 rounded text-[10px] font-semibold border border-[#FDE68A] bg-[#FFFBEB] hover:bg-[#FEF3C7] text-[#92400E] transition cursor-pointer disabled:opacity-50"
                      >
                        <Wand2 className="w-2.5 h-2.5" />
                        <span>Polish</span>
                      </button>
                    </div>
                    {(p.isScalePhoto || p.excludeFromPublish) && (
                      <button
                        type="button"
                        onClick={() =>
                          setPhotos((prev) =>
                            prev.map((x) =>
                              x.id === p.id
                                ? { ...x, excludeFromPublish: !x.excludeFromPublish }
                                : x
                            )
                          )
                        }
                        title={
                          p.excludeFromPublish
                            ? "Scale weight photo is auto-skipped before publishing — click to include it in buyer listing photos"
                            : "Click to hide this scale photo so it won't be published to buyers"
                        }
                        className={`w-full inline-flex items-center justify-center gap-1 px-1.5 py-1 rounded text-[10px] font-semibold border transition cursor-pointer ${
                          p.excludeFromPublish
                            ? "bg-[#FFFBEB] border-[#F59E0B] text-[#92400E] hover:bg-[#FEF3C7]"
                            : "bg-white border-[#DDE2DF] text-[#5C606B] hover:border-[#F59E0B] hover:text-[#92400E]"
                        }`}
                      >
                        <Scale className="w-2.5 h-2.5" />
                        <span>
                          {p.excludeFromPublish
                            ? "Skipped on Publish · Click to Keep"
                            : "Scale Shot · Click to Hide"}
                        </span>
                      </button>
                    )}
                    {photos.length > 1 && (
                      <div className="flex items-center justify-between gap-1">
                        <button
                          type="button"
                          disabled={idx === 0}
                          onClick={() => movePhoto(idx, idx - 1)}
                          className="p-0.5 rounded text-[#5C606B] hover:text-[#14151A] disabled:opacity-30 cursor-pointer"
                          title="Move left"
                        >
                          <ArrowLeft className="w-3 h-3" />
                        </button>
                        {idx > 0 ? (
                          <button
                            type="button"
                            onClick={() => movePhoto(idx, 0)}
                            className="text-[10px] font-medium text-[#0F766E] hover:underline cursor-pointer"
                          >
                            Make Main
                          </button>
                        ) : (
                          <span className="text-[10px] text-[#7C858D]">
                            Cover Photo
                          </span>
                        )}
                        <button
                          type="button"
                          disabled={idx === photos.length - 1}
                          onClick={() => movePhoto(idx, idx + 1)}
                          className="p-0.5 rounded text-[#5C606B] hover:text-[#14151A] disabled:opacity-30 cursor-pointer"
                          title="Move right"
                        >
                          <ArrowRight className="w-3 h-3" />
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* SECTION 2: BASICS (Custom SKU Builder + COGS + Sell On) */}
      <section className="bg-white border border-[#E4E4DD] rounded-xl p-4 sm:p-5 space-y-4">
        <div className="text-[11px] font-bold uppercase tracking-[0.07em] text-[#5C606B]">
          2. Basics &amp; Custom SKU
        </div>

        <div className="space-y-2">
          <label className="block text-[11px] font-semibold text-[#444B52]">
            CUSTOM LABEL (SKU) *
          </label>
          <div className="grid grid-cols-2 sm:grid-cols-12 gap-2">
            <input
              type="text"
              value={skuSource}
              onChange={(e) => {
                setSkuSource(e.target.value);
                setCustomSkuOverride(null);
              }}
              placeholder="Source (e.g. SA730)"
              className="sm:col-span-3 px-3 py-2 text-xs font-mono rounded-lg border border-[#DDE2DF] bg-[#FAFBF9] focus:bg-white focus:border-[#0F766E] focus:outline-none"
            />
            <input
              type="text"
              value={skuDate}
              onChange={(e) => {
                setSkuDate(e.target.value);
                setCustomSkuOverride(null);
              }}
              placeholder="Date (e.g. 11/22/26)"
              className="sm:col-span-2 px-3 py-2 text-xs font-mono rounded-lg border border-[#DDE2DF] bg-[#FAFBF9] focus:bg-white focus:border-[#0F766E] focus:outline-none"
            />
            <select
              aria-label="Location type"
              value={locKind}
              onChange={(e) => {
                const next = e.target.value as LocationKind;
                setLocKind(next);
                if (next === "Garage" && !/^G?[1-9]$/.test(locCode)) {
                  setLocCode("G1");
                } else if (next === "Shelf" && /^G\d/.test(locCode)) {
                  setLocCode("A");
                }
                setCustomSkuOverride(null);
              }}
              className="sm:col-span-2 px-2.5 py-2 text-xs font-semibold rounded-lg border border-[#DDE2DF] bg-[#FAFBF9] focus:bg-white focus:border-[#0F766E] focus:outline-none cursor-pointer"
            >
              <option value="Shelf">Shelf</option>
              <option value="Garage">Garage (G1–G5)</option>
              <option value="Closet">Closet</option>
              <option value="Rack">Rack</option>
              <option value="Clothes">Clothes</option>
            </select>
            {(locKind === "Shelf" || locKind === "Garage") && (
              <>
                <input
                  type="text"
                  list={
                    locKind === "Garage"
                      ? "rcc-studio-garage-codes"
                      : "rcc-studio-shelf-letters"
                  }
                  value={locCode}
                  onChange={(e) => {
                    setLocCode(e.target.value);
                    setCustomSkuOverride(null);
                  }}
                  placeholder={locKind === "Garage" ? "G4" : "A–W"}
                  className="sm:col-span-2 px-3 py-2 text-xs font-mono uppercase rounded-lg border border-[#DDE2DF] bg-[#FAFBF9] focus:bg-white focus:border-[#0F766E] focus:outline-none"
                />
                <datalist id="rcc-studio-shelf-letters">
                  {[
                    "A", "B", "C", "D", "E", "F", "G", "H", "I", "J", "K", "L",
                    "M", "N", "O", "P", "Q", "R", "S", "T", "U", "V", "W",
                  ].map((letter) => (
                    <option key={letter} value={letter}>
                      Shelf {letter}
                    </option>
                  ))}
                </datalist>
                <datalist id="rcc-studio-garage-codes">
                  {["G1", "G2", "G3", "G4", "G5"].map((code) => (
                    <option key={code} value={code} />
                  ))}
                </datalist>
              </>
            )}
            <div
              className={`${
                locKind === "Shelf" || locKind === "Garage"
                  ? "sm:col-span-3"
                  : "sm:col-span-5"
              } flex items-center gap-1`}
            >
              <input
                type="text"
                value={itemNum}
                onChange={(e) => {
                  setItemNum(e.target.value);
                  setCustomSkuOverride(null);
                }}
                placeholder="Item # (e.g. 2044)"
                className="w-full px-3 py-2 text-xs font-mono rounded-lg border border-[#DDE2DF] bg-[#FAFBF9] focus:bg-white focus:border-[#0F766E] focus:outline-none"
              />
              <button
                type="button"
                title="Increment item number +1"
                onClick={() => {
                  const n = /^\d+$/.test(itemNum.trim())
                    ? String(Number(itemNum.trim()) + 1).padStart(
                        itemNum.trim().length,
                        "0"
                      )
                    : "1001";
                  setItemNum(n);
                  setCustomSkuOverride(null);
                }}
                className="px-2 py-2 rounded-lg border border-[#DDE2DF] bg-white text-[11px] font-mono font-bold text-[#0F766E] hover:border-[#0F766E] shrink-0 cursor-pointer"
              >
                +1
              </button>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 pt-1">
            <span className="text-[11px] text-[#6B7280]">Final SKU:</span>
            <input
              type="text"
              value={finalSku}
              onChange={(e) => setCustomSkuOverride(e.target.value)}
              className="flex-1 min-w-[200px] px-2.5 py-1 text-xs font-mono font-semibold text-[#14151A] bg-[#F4F6F5] border border-transparent focus:border-[#0F766E] focus:bg-white rounded-md focus:outline-none"
            />
            <span className="px-2 py-0.5 rounded bg-[#ECFDF5] text-[#0F766E] text-[10px] font-mono font-bold">
              Bin: {finalBin}
            </span>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-12 gap-3 items-end">
          <div className="md:col-span-5">
            <label className="block text-[11px] font-semibold text-[#444B52] mb-1">
              WHAT IS IT? (IF YOU KNOW)
            </label>
            <input
              type="text"
              value={whatIsIt}
              onChange={(e) => setWhatIsIt(e.target.value)}
              placeholder="e.g. Bebe mini backpack, Sony Walkman, Alo shirt…"
              className="w-full px-3 py-2 text-xs rounded-lg border border-[#DDE2DF] bg-[#FAFBF9] focus:bg-white focus:border-[#0F766E] focus:outline-none"
            />
          </div>

          <div className="md:col-span-2">
            <label className="block text-[11px] font-semibold text-[#444B52] mb-1">
              COGS / PAID ($)
            </label>
            <input
              type="number"
              step="0.01"
              min="0"
              value={cogsInput}
              onChange={(e) => setCogsInput(e.target.value)}
              placeholder="e.g. 5.00"
              className="w-full px-3 py-2 text-xs font-mono rounded-lg border border-[#DDE2DF] bg-[#FAFBF9] focus:bg-white focus:border-[#0F766E] focus:outline-none"
            />
          </div>

          <div className="md:col-span-5">
            <label className="block text-[11px] font-semibold text-[#444B52] mb-1">
              SELL ON
            </label>
            <div className="flex flex-wrap items-center gap-1.5">
              {(
                [
                  { k: "ebay", l: "eBay" },
                  { k: "other", l: "Skip eBay (Other)" },
                  { k: "facebook", l: "Facebook Only" },
                  { k: "both", l: "eBay + FB" },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.k}
                  type="button"
                  onClick={() => setSellOn(opt.k)}
                  className={`px-2.5 py-2 rounded-lg text-xs font-semibold border transition cursor-pointer ${
                    sellOn === opt.k
                      ? opt.k === "facebook"
                        ? "bg-[#EFF6FF] border-[#1877F2] text-[#1877F2]"
                        : opt.k === "other"
                          ? "bg-[#FEF3C7] border-[#D97706] text-[#92400E]"
                          : "bg-[#ECFDF5] border-[#0F766E] text-[#0F766E]"
                      : "bg-white border-[#DDE2DF] text-[#5C606B] hover:border-[#0F766E]"
                  }`}
                >
                  {opt.l}
                </button>
              ))}
            </div>
          </div>
        </div>

        {sellOn !== "facebook" && (
          <div className="flex flex-wrap items-center justify-between gap-3 pt-2.5 border-t border-[#F1F1EC]">
            <div className="flex flex-wrap items-center gap-3 text-xs">
              <span className="text-[11px] font-semibold text-[#5C606B]">
                {sellOn === "other"
                  ? "Publish / Queue ONLY on:"
                  : "Also auto-queue to Mac Mini Auto-Pilot:"}
              </span>
              <label className="inline-flex items-center gap-1.5 cursor-pointer font-medium text-[#14151A]">
                <input
                  type="checkbox"
                  checked={crossListPoshmark}
                  onChange={(e) => setCrossListPoshmark(e.target.checked)}
                  className="accent-[#0F766E]"
                />
                Poshmark
              </label>
              <label className="inline-flex items-center gap-1.5 cursor-pointer font-medium text-[#14151A]">
                <input
                  type="checkbox"
                  checked={crossListMercari}
                  onChange={(e) => setCrossListMercari(e.target.checked)}
                  className="accent-[#0F766E]"
                />
                Mercari
              </label>
              <label
                className="inline-flex items-center gap-1.5 cursor-pointer font-medium text-[#14151A]"
                title="Automatically queued for clothing, shoes, hats, bags & vintage accessories only (hardgoods auto-skipped)"
              >
                <input
                  type="checkbox"
                  checked={crossListDepop}
                  onChange={(e) => setCrossListDepop(e.target.checked)}
                  className="accent-[#FF2300]"
                />
                Depop <span className="text-[10px] text-[#7C858D]">(fashion only)</span>
              </label>
              <label className="inline-flex items-center gap-1.5 cursor-pointer font-medium text-[#14151A]">
                <input
                  type="checkbox"
                  checked={crossListEtsy}
                  onChange={(e) => setCrossListEtsy(e.target.checked)}
                  className="accent-[#EA580C]"
                />
                Etsy <span className="text-[10px] text-[#7C858D]">(vintage/handmade)</span>
              </label>
              {sellOn === "other" && (
                <label className="inline-flex items-center gap-1.5 cursor-pointer font-medium text-[#14151A]">
                  <input
                    type="checkbox"
                    checked={crossListFacebook}
                    onChange={(e) => setCrossListFacebook(e.target.checked)}
                    className="accent-[#1877F2]"
                  />
                  Facebook
                </label>
              )}
            </div>

            {sellOn !== "other" && (
              <label className="inline-flex items-center gap-1.5 text-xs text-[#444B52] cursor-pointer">
                <input
                  type="checkbox"
                  checked={freeShipping}
                  onChange={(e) => setFreeShipping(e.target.checked)}
                  className="accent-[#0F766E]"
                />
                <span>
                  Offer Free Shipping{" "}
                  <span className="text-[#7C858D]">
                    (default: Buyer Pays Calculated — Ground Advantage / UPS)
                  </span>
                </span>
              </label>
            )}
          </div>
        )}
      </section>

      {/* SECTION 3: WHAT YOU KNOW */}
      <section className="bg-white border border-[#E4E4DD] rounded-xl p-4 sm:p-5 space-y-4">
        <div className="text-[11px] font-bold uppercase tracking-[0.07em] text-[#5C606B]">
          3. What You Know
        </div>

        {/* Tested? Pills */}
        <div>
          <label className="block text-[11px] font-semibold text-[#444B52] mb-1.5">
            TESTED?
          </label>
          <div className="flex flex-wrap gap-1.5">
            {TESTED_OPTIONS.map((opt) => (
              <button
                key={opt}
                type="button"
                onClick={() => setTestedStatus(opt)}
                className={`px-3 py-1.5 rounded-lg text-xs font-semibold border transition cursor-pointer ${
                  testedStatus === opt
                    ? "bg-[#ECFDF5] border-[#0F766E] text-[#0F766E]"
                    : "bg-white border-[#DDE2DF] text-[#5C606B] hover:border-[#0F766E]"
                }`}
              >
                {opt}
              </button>
            ))}
          </div>
        </div>

        {/* Condition Pills */}
        <div className="space-y-2">
          <label className="block text-[11px] font-semibold text-[#444B52]">
            CONDITION
          </label>
          <div className="flex flex-wrap gap-1.5">
            {CONDITION_OPTIONS.map((opt) => (
              <button
                key={opt.key}
                type="button"
                onClick={() => setConditionInput(opt.key)}
                className={`px-3 py-1.5 rounded-lg text-xs font-semibold border transition cursor-pointer ${
                  conditionInput === opt.key
                    ? "bg-[#ECFDF5] border-[#0F766E] text-[#0F766E]"
                    : "bg-white border-[#DDE2DF] text-[#5C606B] hover:border-[#0F766E]"
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
          <div className="pt-0.5">
            <div className="text-[10px] font-bold uppercase tracking-[0.06em] text-[#7C858D] mb-1.5">
              Clothing &amp; Apparel (eBay Official)
            </div>
            <div className="flex flex-wrap gap-1.5">
              {CLOTHING_CONDITION_OPTIONS.map((opt) => (
                <button
                  key={opt.key}
                  type="button"
                  onClick={() => setConditionInput(opt.key)}
                  className={`px-3 py-1.5 rounded-lg text-xs font-semibold border transition cursor-pointer ${
                    conditionInput === opt.key
                      ? "bg-[#ECFDF5] border-[#0F766E] text-[#0F766E]"
                      : "bg-[#FAFBF9] border-[#DDE2DF] text-[#444B52] hover:border-[#0F766E] hover:bg-white"
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
        </div>

        {/* 2-Column Text Areas matching user's muscle memory */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          <div>
            <label className="block text-[11px] font-semibold text-[#444B52] mb-1">
              INCLUDED
            </label>
            <textarea
              rows={2}
              value={included}
              onChange={(e) => setIncluded(e.target.value)}
              placeholder="Box, manual, charger, straps…"
              className="w-full px-3 py-2 text-xs rounded-lg border border-[#DDE2DF] bg-[#FAFBF9] focus:bg-white focus:border-[#0F766E] focus:outline-none"
            />
          </div>
          <div>
            <label className="block text-[11px] font-semibold text-[#444B52] mb-1">
              MISSING / NOT INCLUDED
            </label>
            <textarea
              rows={2}
              value={missing}
              onChange={(e) => setMissing(e.target.value)}
              placeholder="Shoulder straps, remote, batteries…"
              className="w-full px-3 py-2 text-xs rounded-lg border border-[#DDE2DF] bg-[#FAFBF9] focus:bg-white focus:border-[#0F766E] focus:outline-none"
            />
          </div>
          <div>
            <label className="block text-[11px] font-semibold text-[#444B52] mb-1">
              FLAWS YOU NOTICED
            </label>
            <textarea
              rows={2}
              value={flaws}
              onChange={(e) => setFlaws(e.target.value)}
              placeholder="Scuff on left side, small tear in box corner…"
              className="w-full px-3 py-2 text-xs rounded-lg border border-[#DDE2DF] bg-[#FAFBF9] focus:bg-white focus:border-[#0F766E] focus:outline-none"
            />
          </div>
          <div>
            <div className="flex items-center justify-between gap-2 mb-1">
              <label className="text-[11px] font-semibold text-[#444B52]">
                MEASUREMENTS / WEIGHT
              </label>
              <label className="inline-flex items-center gap-1 text-[10px] font-medium text-[#0F766E] cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={includeMeasurementsInDesc}
                  onChange={(e) => setIncludeMeasurementsInDesc(e.target.checked)}
                  className="accent-[#0F766E] rounded"
                />
                <span>Include AI tape readings in desc</span>
              </label>
            </div>
            <textarea
              rows={2}
              value={measurementsWeight}
              onChange={(e) => setMeasurementsWeight(e.target.value)}
              placeholder="Optional — or snap a scale / tape-measure photo and AI reads it automatically!"
              className="w-full px-3 py-2 text-xs rounded-lg border border-[#DDE2DF] bg-[#FAFBF9] focus:bg-white focus:border-[#0F766E] focus:outline-none"
            />
          </div>
          <div>
            <label className="block text-[11px] font-semibold text-[#444B52] mb-1">
              NOTES
            </label>
            <textarea
              rows={2}
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="Anything else: size tag, model number, era…"
              className="w-full px-3 py-2 text-xs rounded-lg border border-[#DDE2DF] bg-[#FAFBF9] focus:bg-white focus:border-[#0F766E] focus:outline-none"
            />
          </div>
          <div>
            <label className="block text-[11px] font-semibold text-[#444B52] mb-1">
              LOWEST PRICE YOU&apos;D TAKE ($)
            </label>
            <input
              type="number"
              step="0.5"
              min="0"
              value={lowestPrice}
              onChange={(e) => setLowestPrice(e.target.value)}
              placeholder="optional, e.g. 30 (sets Best Offer min & COGS floor)"
              className="w-full px-3 py-2 text-xs font-mono rounded-lg border border-[#DDE2DF] bg-[#FAFBF9] focus:bg-white focus:border-[#0F766E] focus:outline-none"
            />
          </div>
        </div>

        {/* Generate CTA Footer */}
        <div className="pt-2 border-t border-[#F1F1EC] flex flex-wrap items-center justify-between gap-3">
          <div className="text-xs text-[#5C606B]">
            {statusBanner ? (
              <span className="inline-flex items-center gap-1.5 font-medium text-[#0F766E]">
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                {statusBanner}
              </span>
            ) : (
              <span>
                {photos.length} photo{photos.length === 1 ? "" : "s"} ready ·{" "}
                {freeShipping
                  ? "Free Shipping (Seller Pays)"
                  : "Buyer Pays Calculated Shipping"}
              </span>
            )}
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={isGenerating || isPublishing}
              onClick={resetForNextItem}
              className="px-3.5 py-2 rounded-lg border border-[#DDE2DF] bg-white text-xs font-semibold text-[#5C606B] hover:text-[#14151A] cursor-pointer disabled:opacity-50"
            >
              Clear
            </button>
            <button
              type="button"
              disabled={isGenerating || isPublishing}
              onClick={handleGenerate}
              className="inline-flex items-center gap-2 px-5 py-2.5 rounded-lg bg-[#0F766E] text-white text-xs font-bold hover:bg-[#0B5B55] disabled:opacity-50 shadow-xs transition cursor-pointer"
            >
              {isGenerating || isPublishing ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : instantPublish ? (
                <Rocket className="w-4 h-4" />
              ) : (
                <Sparkles className="w-4 h-4" />
              )}
              <span>
                {isGenerating
                  ? "Building AI Listing…"
                  : isPublishing
                    ? "Publishing…"
                    : instantPublish
                      ? "Generate & Publish Live"
                      : "Create AI Listing"}
              </span>
            </button>
          </div>
        </div>
      </section>

      {/* SECTION 4: AI DRAFT REVIEW & LIVE PUBLISH */}
      {draft && (
        <section
          ref={draftSectionRef}
          className="bg-white border-2 border-[#0F766E]/35 rounded-xl p-4 sm:p-5 space-y-4 shadow-[0_2px_10px_rgba(15,118,110,0.06)]"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-[#ECECE6]">
            <div>
              <div className="flex items-center gap-2">
                <span className="px-2 py-0.5 rounded-md bg-[#ECFDF5] text-[#0F766E] text-[10px] font-bold uppercase">
                  AI Draft Ready · {draft.modelUsed}
                </span>
                {draft.isLocalPickupRecommended && (
                  <span className="px-2 py-0.5 rounded-md bg-[#EFF6FF] text-[#1877F2] text-[10px] font-bold">
                    Oversized / Local Pickup Recommended
                  </span>
                )}
              </div>
              <h3 className="text-sm font-bold text-[#14151A] mt-1">
                Review &amp; Publish Live
              </h3>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <a
                href={draft.ebaySoldUrl}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-[#DDE2DF] bg-[#FAFBF9] text-[11px] font-semibold text-[#14151A] hover:border-[#0F766E] hover:text-[#0F766E]"
              >
                eBay Sold Comps
                <ExternalLink className="w-3 h-3" />
              </a>
              <a
                href={draft.facebookSoldUrl}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-[#BFDBFE] bg-[#EFF6FF] text-[11px] font-semibold text-[#1877F2] hover:bg-[#DBEAFE]"
              >
                FB Sold Comps
                <ExternalLink className="w-3 h-3" />
              </a>
            </div>
          </div>

          {/* AI Scale & Tape-Measure Readout Banner */}
          {(draft.detectedScaleReading ||
            (draft.detectedMeasurements?.length ?? 0) > 0) && (
            <div className="rounded-xl border border-[#A7F3D0] bg-[#ECFDF5] px-3.5 py-2.5 flex flex-wrap items-center gap-2 text-xs text-[#065F46]">
              <span className="font-bold inline-flex items-center gap-1">
                <Sparkles className="w-3.5 h-3.5 text-[#0F766E]" />
                AI Read from Photos:
              </span>
              {draft.detectedScaleReading && (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-white border border-[#A7F3D0] font-mono text-[11px] font-semibold">
                  <Scale className="w-3 h-3 text-[#0F766E]" />
                  {draft.detectedScaleReading}
                </span>
              )}
              {(draft.detectedMeasurements || []).map((m, idx) => (
                <span
                  key={idx}
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-white border border-[#A7F3D0] font-mono text-[11px]"
                >
                  <Ruler className="w-3 h-3 text-[#0F766E]" />
                  {m.label}: <strong>{m.value}</strong>
                </span>
              ))}
              {photos.some((p) => p.excludeFromPublish) && (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[#FFFBEB] border border-[#FDE68A] text-[#92400E] text-[11px] font-semibold">
                  {photos.filter((p) => p.excludeFromPublish).length} scale photo
                  {photos.filter((p) => p.excludeFromPublish).length === 1
                    ? ""
                    : "s"}{" "}
                  auto-hidden on publish
                </span>
              )}
            </div>
          )}

          {/* Title + Char Count */}
          <div>
            <div className="flex items-center justify-between mb-1">
              <label className="text-[11px] font-semibold text-[#444B52]">
                EBAY TITLE
              </label>
              <span
                className={`text-[11px] font-mono font-semibold ${
                  editTitle.length > 80 ? "text-[#B91C1C]" : "text-[#0F766E]"
                }`}
              >
                {editTitle.length} / 80 chars
              </span>
            </div>
            <input
              type="text"
              maxLength={80}
              value={editTitle}
              onChange={(e) => setEditTitle(e.target.value)}
              className="w-full px-3 py-2 text-sm font-semibold text-[#14151A] rounded-lg border border-[#DDE2DF] focus:border-[#0F766E] focus:outline-none"
            />
          </div>

          {/* Category + Condition + Brand Row */}
          <div className="grid grid-cols-1 md:grid-cols-12 gap-3 items-start">
            <div className="md:col-span-6 space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <label className="block text-[11px] font-semibold text-[#444B52]">
                  EBAY LEAF CATEGORY
                </label>
                {editCategoryId && /^\d+$/.test(editCategoryId.replace(/^#/, "").trim()) ? (
                  <span className="px-1.5 py-0.5 rounded bg-[#ECFDF5] text-[#0F766E] border border-[#A7F3D0] text-[10px] font-mono font-semibold">
                    #{editCategoryId.replace(/^#/, "").trim()}
                  </span>
                ) : sellOn !== "facebook" ? (
                  <span className="px-1.5 py-0.5 rounded bg-[#FFFBEB] text-[#B45309] border border-[#FDE68A] text-[10px] font-semibold">
                    Pick or enter ID
                  </span>
                ) : null}
              </div>

              {categoryOptions.length > 0 && (
                <select
                  aria-label="Suggested eBay leaf categories"
                  value={editCategoryId}
                  onChange={(e) => {
                    const id = e.target.value;
                    setEditCategoryId(id);
                    const hit = categoryOptions.find(
                      (c) => c.categoryId === id
                    );
                    setEditCategoryPath(hit ? hit.categoryPath : "");
                    setCategorySearchNote(null);
                  }}
                  className="w-full px-3 py-2 text-xs rounded-lg border border-[#DDE2DF] bg-white focus:border-[#0F766E] focus:outline-none cursor-pointer"
                >
                  {!editCategoryId && (
                    <option value="">Select a suggested eBay category…</option>
                  )}
                  {editCategoryId &&
                    !categoryOptions.some(
                      (c) => c.categoryId === editCategoryId
                    ) && (
                      <option value={editCategoryId}>
                        Custom eBay Category (#{editCategoryId.replace(/^#/, "")})
                      </option>
                    )}
                  {categoryOptions.map((c) => (
                    <option key={c.categoryId} value={c.categoryId}>
                      {c.categoryPath} (#{c.categoryId}
                      {c.percentItemFound > 0 ? ` · ${c.percentItemFound}%` : ""})
                    </option>
                  ))}
                </select>
              )}

              <div className="flex items-center gap-1.5">
                <div className="flex-1 flex items-center gap-1">
                  <input
                    type="text"
                    value={categorySearchQuery}
                    onChange={(e) => setCategorySearchQuery(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        handleSearchCategories();
                      }
                    }}
                    placeholder="Search eBay categories (e.g. Men T-Shirt)…"
                    aria-label="Search eBay categories"
                    className="w-full px-2.5 py-1.5 text-xs rounded-lg border border-[#DDE2DF] bg-[#FAFBF9] focus:bg-white focus:border-[#0F766E] focus:outline-none"
                  />
                  <button
                    type="button"
                    disabled={isSearchingCategories}
                    onClick={() => handleSearchCategories()}
                    title="Search eBay leaf categories"
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-[#DDE2DF] bg-white text-[11px] font-semibold text-[#14151A] hover:border-[#0F766E] hover:text-[#0F766E] disabled:opacity-50 shrink-0 cursor-pointer"
                  >
                    {isSearchingCategories ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin text-[#0F766E]" />
                    ) : (
                      <Search className="w-3.5 h-3.5" />
                    )}
                    <span>Find</span>
                  </button>
                </div>

                <input
                  type="text"
                  inputMode="numeric"
                  value={editCategoryId}
                  onChange={(e) => {
                    const cleaned = e.target.value.replace(/[^0-9]/g, "");
                    setEditCategoryId(cleaned);
                    const hit = categoryOptions.find(
                      (c) => c.categoryId === cleaned
                    );
                    setEditCategoryPath(hit ? hit.categoryPath : "");
                    if (cleaned) setCategorySearchNote(null);
                  }}
                  placeholder="ID #"
                  aria-label="eBay Category ID"
                  title="Enter or paste a numeric eBay Category ID directly"
                  className="w-[96px] px-2.5 py-1.5 text-xs font-mono rounded-lg border border-[#DDE2DF] bg-white focus:border-[#0F766E] focus:outline-none shrink-0"
                />
              </div>

              {categorySearchNote ? (
                <p className="text-[11px] text-[#B45309] leading-snug">
                  {categorySearchNote}
                </p>
              ) : editCategoryId &&
                !categoryOptions.some((c) => c.categoryId === editCategoryId) ? (
                <p className="text-[11px] text-[#5C606B] leading-snug">
                  Using manual eBay Category ID{" "}
                  <span className="font-mono font-semibold">
                    #{editCategoryId}
                  </span>
                </p>
              ) : null}
            </div>

            <div className="md:col-span-3">
              <label className="block text-[11px] font-semibold text-[#444B52] mb-1">
                CONDITION
              </label>
              <select
                value={editCondition}
                onChange={(e) =>
                  setEditCondition(e.target.value as StudioConditionChoice)
                }
                className="w-full px-3 py-2 text-xs font-semibold rounded-lg border border-[#DDE2DF] bg-white cursor-pointer"
              >
                <optgroup label="Clothing & Apparel (eBay Official)">
                  <option value="new_with_tags">New with tags</option>
                  <option value="new_without_tags">New without tags</option>
                  <option value="new_with_defects">New with imperfections</option>
                  <option value="pre_owned_excellent">Pre-owned – Excellent</option>
                  <option value="pre_owned_good">Pre-owned – Good</option>
                  <option value="pre_owned_fair">Pre-owned – Fair</option>
                </optgroup>
                <optgroup label="General">
                  <option value="new_sealed">New, sealed</option>
                  <option value="new_opened">New, open box</option>
                  <option value="pre_owned">Pre-owned</option>
                  <option value="for_parts">For parts / not working</option>
                </optgroup>
              </select>
            </div>

            <div className="md:col-span-3">
              <label className="block text-[11px] font-semibold text-[#444B52] mb-1">
                BRAND
              </label>
              <input
                type="text"
                value={editBrand}
                onChange={(e) => setEditBrand(e.target.value)}
                className="w-full px-3 py-2 text-xs rounded-lg border border-[#DDE2DF]"
              />
            </div>
          </div>

          {/* Pricing + Profit + Package Weight/Dims */}
          <div className="grid grid-cols-2 sm:grid-cols-6 gap-2.5 p-3 rounded-xl bg-[#FAFBF9] border border-[#ECECE6]">
            <div>
              <label className="block text-[10px] font-semibold text-[#5C606B] mb-1">
                LIST PRICE ($)
              </label>
              <input
                type="number"
                step="0.01"
                value={editPrice}
                onChange={(e) => setEditPrice(e.target.value)}
                className="w-full px-2.5 py-1.5 text-sm font-mono font-bold text-[#0F766E] rounded-lg border border-[#DDE2DF] bg-white"
              />
              <div className="text-[10px] font-mono text-[#7C858D] mt-0.5">
                Comps ${draft.lowCompPrice.toFixed(0)}–$
                {draft.highCompPrice.toFixed(0)}
              </div>
            </div>

            <div>
              <label className="block text-[10px] font-semibold text-[#5C606B] mb-1">
                FLOOR / MIN ($)
              </label>
              <input
                type="number"
                step="0.01"
                value={editFloorPrice}
                onChange={(e) => setEditFloorPrice(e.target.value)}
                className="w-full px-2.5 py-1.5 text-sm font-mono rounded-lg border border-[#DDE2DF] bg-white"
              />
              <div className="text-[10px] font-mono text-[#0F766E] mt-0.5">
                Est Net {estNetProfit >= 0 ? "+" : ""}${estNetProfit.toFixed(2)}
              </div>
            </div>

            <div>
              <label className="block text-[10px] font-semibold text-[#5C606B] mb-1">
                QTY
              </label>
              <input
                type="number"
                min="1"
                value={editQty}
                onChange={(e) => setEditQty(e.target.value)}
                className="w-full px-2.5 py-1.5 text-sm font-mono rounded-lg border border-[#DDE2DF] bg-white"
              />
            </div>

            <div>
              <label className="block text-[10px] font-semibold text-[#5C606B] mb-1">
                WEIGHT (LB / OZ)
              </label>
              <div className="flex items-center gap-1">
                <input
                  type="number"
                  min="0"
                  value={editWeightLbs}
                  onChange={(e) => setEditWeightLbs(e.target.value)}
                  className="w-1/2 px-2 py-1.5 text-xs font-mono rounded-lg border border-[#DDE2DF] bg-white"
                  title="Pounds"
                />
                <input
                  type="number"
                  min="0"
                  max="15"
                  value={editWeightOz}
                  onChange={(e) => setEditWeightOz(e.target.value)}
                  className="w-1/2 px-2 py-1.5 text-xs font-mono rounded-lg border border-[#DDE2DF] bg-white"
                  title="Ounces"
                />
              </div>
            </div>

            <div className="col-span-2">
              <label className="block text-[10px] font-semibold text-[#5C606B] mb-1">
                BOX DIMS (L × W × H IN)
              </label>
              <div className="flex items-center gap-1">
                <input
                  type="number"
                  min="1"
                  value={editLen}
                  onChange={(e) => setEditLen(e.target.value)}
                  className="w-1/3 px-2 py-1.5 text-xs font-mono rounded-lg border border-[#DDE2DF] bg-white"
                />
                <input
                  type="number"
                  min="1"
                  value={editWid}
                  onChange={(e) => setEditWid(e.target.value)}
                  className="w-1/3 px-2 py-1.5 text-xs font-mono rounded-lg border border-[#DDE2DF] bg-white"
                />
                <input
                  type="number"
                  min="1"
                  value={editHgt}
                  onChange={(e) => setEditHgt(e.target.value)}
                  className="w-1/3 px-2 py-1.5 text-xs font-mono rounded-lg border border-[#DDE2DF] bg-white"
                />
              </div>
            </div>
          </div>

          {/* Live Multi-Channel Net Profit Preview */}
          <LiveProfitPreview
            price={Number(editPrice) || 0}
            cogs={Number(cogsInput) || 0}
            freeShipping={freeShipping}
            activeChannels={
              sellOn === "facebook"
                ? ["facebook"]
                : ([
                    ...(sellOn === "ebay" || sellOn === "both"
                      ? (["ebay"] as const)
                      : []),
                    ...(crossListPoshmark ? (["poshmark"] as const) : []),
                    ...(crossListMercari ? (["mercari"] as const) : []),
                    ...(crossListDepop ? (["depop"] as const) : []),
                    ...(crossListEtsy ? (["etsy"] as const) : []),
                    ...(sellOn === "both" ||
                    (sellOn === "other" && crossListFacebook)
                      ? (["facebook"] as const)
                      : []),
                  ] as MarketplaceType[])
            }
          />

          {/* Item Specifics */}
          <div>
            <div className="flex items-center justify-between mb-1.5">
              <label className="text-[11px] font-semibold text-[#444B52]">
                EBAY ITEM SPECIFICS ({editSpecs.length})
              </label>
              <button
                type="button"
                onClick={() =>
                  setEditSpecs((prev) => [...prev, { name: "", value: "" }])
                }
                className="inline-flex items-center gap-1 text-[11px] font-semibold text-[#0F766E] hover:underline cursor-pointer"
              >
                <Plus className="w-3 h-3" />
                Add Specific
              </button>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
              {editSpecs.map((spec, idx) => {
                const isMissingVal =
                  Boolean(spec.name.trim()) && !spec.value.trim();
                return (
                <div
                  key={idx}
                  className={`flex items-center gap-1 rounded-lg p-1.5 border ${
                    isMissingVal
                      ? "bg-[#FFFBEB] border-[#F59E0B]"
                      : "bg-[#FAFBF9] border-[#E4E4DD]"
                  }`}
                >
                  <input
                    type="text"
                    value={spec.name}
                    onChange={(e) =>
                      setEditSpecs((prev) =>
                        prev.map((s, i) =>
                          i === idx ? { ...s, name: e.target.value } : s
                        )
                      )
                    }
                    placeholder="Field"
                    className={`w-[42%] px-1.5 py-1 text-[11px] font-semibold bg-white border rounded ${
                      isMissingVal
                        ? "text-[#B45309] border-[#FCD34D]"
                        : "text-[#444B52] border-[#E4E4DD]"
                    }`}
                  />
                  <input
                    type="text"
                    value={spec.value}
                    onChange={(e) =>
                      setEditSpecs((prev) =>
                        prev.map((s, i) =>
                          i === idx ? { ...s, value: e.target.value } : s
                        )
                      )
                    }
                    placeholder={
                      isMissingVal ? "Required by eBay" : "Value"
                    }
                    className={`flex-1 px-1.5 py-1 text-[11px] text-[#14151A] bg-white border rounded ${
                      isMissingVal
                        ? "border-[#F59E0B] placeholder:text-[#D97706] placeholder:font-semibold"
                        : "border-[#E4E4DD]"
                    }`}
                  />
                  <button
                    type="button"
                    onClick={() =>
                      setEditSpecs((prev) => prev.filter((_, i) => i !== idx))
                    }
                    className="p-1 text-[#9CA3AF] hover:text-[#B91C1C] cursor-pointer"
                  >
                    <Trash2 className="w-3 h-3" />
                  </button>
                </div>
                );
              })}
            </div>
          </div>

          {/* Condition Notes & Description */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div className="space-y-2.5">
              <div>
                <label className="block text-[11px] font-semibold text-[#444B52] mb-1">
                  CONDITION NOTES (SHOWN PROMINENTLY ON EBAY)
                </label>
                <textarea
                  rows={2}
                  value={editCondDesc}
                  onChange={(e) => setEditCondDesc(e.target.value)}
                  className="w-full px-3 py-2 text-xs rounded-lg border border-[#DDE2DF] resize-y"
                />
              </div>
              <div>
                <label className="block text-[11px] font-semibold text-[#444B52] mb-1">
                  EBAY DESCRIPTION
                </label>
                <textarea
                  rows={7}
                  value={editDescPlain}
                  onChange={(e) => setEditDescPlain(e.target.value)}
                  className="w-full px-3 py-2 text-xs rounded-lg border border-[#DDE2DF] leading-relaxed"
                />
              </div>
            </div>

            <div>
              <div className="flex items-center justify-between mb-1">
                <label className="text-[11px] font-semibold text-[#1877F2]">
                  FACEBOOK MARKETPLACE COPY
                </label>
                <button
                  type="button"
                  onClick={async () => {
                    await navigator.clipboard.writeText(editFbCopy);
                    setCopiedFb(true);
                    setTimeout(() => setCopiedFb(false), 1800);
                  }}
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-[#EFF6FF] text-[#1877F2] text-[11px] font-semibold hover:bg-[#DBEAFE] cursor-pointer"
                >
                  {copiedFb ? (
                    <>
                      <Check className="w-3 h-3" /> Copied!
                    </>
                  ) : (
                    <>
                      <Copy className="w-3 h-3" /> Copy FB Post
                    </>
                  )}
                </button>
              </div>
              <textarea
                rows={9}
                value={editFbCopy}
                onChange={(e) => setEditFbCopy(e.target.value)}
                className="w-full px-3 py-2 text-xs rounded-lg border border-[#BFDBFE] bg-[#F8FBFF] leading-relaxed"
              />
            </div>
          </div>

          {/* Publish Everywhere Action Bar */}
          <div className="pt-3 border-t border-[#ECECE6] space-y-3">
            {(() => {
              const publishToEbay = sellOn === "ebay" || sellOn === "both";
              const publishToFacebook =
                sellOn === "facebook" ||
                sellOn === "both" ||
                (sellOn === "other" && crossListFacebook);
              const blockedChannels = marketplaceCompliance
                ? (
                    [
                      "ebay",
                      "poshmark",
                      "mercari",
                      "depop",
                      "etsy",
                      "facebook",
                    ] as const
                  ).filter((ch) => !marketplaceCompliance[ch].allowed)
                : [];
              const allowedChannels = marketplaceCompliance
                ? (
                    [
                      "ebay",
                      "poshmark",
                      "mercari",
                      "depop",
                      "etsy",
                      "facebook",
                    ] as const
                  ).filter((ch) => marketplaceCompliance[ch].allowed)
                : [];
              const channelLabels: Record<MarketplaceType, string> = {
                ebay: "eBay",
                poshmark: "Poshmark",
                mercari: "Mercari",
                depop: "Depop",
                etsy: "Etsy",
                facebook: "Facebook",
              };

              const selectedNonEbayNames: string[] = [];
              if (sellOn === "facebook") {
                selectedNonEbayNames.push("Facebook");
              } else {
                if (crossListPoshmark) selectedNonEbayNames.push("Poshmark");
                if (crossListMercari) selectedNonEbayNames.push("Mercari");
                if (crossListDepop) selectedNonEbayNames.push("Depop");
                if (crossListEtsy) selectedNonEbayNames.push("Etsy");
                if (publishToFacebook) selectedNonEbayNames.push("Facebook");
              }

              const toggleEbay = () => {
                if (publishToEbay) {
                  if (sellOn === "both") setCrossListFacebook(true);
                  setSellOn("other");
                } else {
                  setSellOn(publishToFacebook ? "both" : "ebay");
                }
              };

              const toggleFacebook = () => {
                if (publishToEbay) {
                  setSellOn(sellOn === "both" ? "ebay" : "both");
                } else if (sellOn === "facebook") {
                  setCrossListFacebook(false);
                  setSellOn("other");
                } else {
                  setCrossListFacebook((v) => !v);
                }
              };

              return (
                <>
                  {blockedChannels.length > 0 && marketplaceCompliance && (
                    <div className="rounded-xl border border-[#FDE68A] bg-[#FFFBEB] px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
                      <div className="space-y-0.5 text-[#92400E] min-w-0 flex-1">
                        <div className="font-bold flex items-center gap-1.5">
                          <AlertTriangle className="w-3.5 h-3.5 text-[#D97706] shrink-0" />
                          <span>
                            Marketplace Policy Guard:{" "}
                            {blockedChannels
                              .map((c) => channelLabels[c])
                              .join(", ")}{" "}
                            restricted for this item
                          </span>
                        </div>
                        <div className="text-[11px] text-[#78350F]">
                          {blockedChannels.map((c) => {
                            const rule =
                              marketplaceCompliance[c].issues.find(
                                (i) => i.severity === "block"
                              )?.rule || "Policy restricted";
                            return `${channelLabels[c]} (${rule})`;
                          }).join(" · ")}
                          {allowedChannels.length > 0 && (
                            <>
                              {" "}
                              —{" "}
                              <strong className="text-[#065F46]">
                                Allowed:{" "}
                                {allowedChannels
                                  .map((c) => channelLabels[c])
                                  .join(", ")}
                              </strong>
                            </>
                          )}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={applyAllowedMarketplacesOnly}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-[#0F766E] hover:bg-[#0B5B55] text-white text-[11px] font-bold shrink-0 cursor-pointer shadow-xs"
                      >
                        <Check className="w-3 h-3" />
                        Select Allowed Only
                      </button>
                    </div>
                  )}

                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[10px] font-bold uppercase tracking-wide text-[#5C606B] mr-0.5">
                      Publish Everywhere:
                    </span>
                    {(
                      [
                        {
                          key: "ebay" as const,
                          label: "eBay (Live)",
                          active: publishToEbay,
                          toggle: toggleEbay,
                          cls: "bg-[#FEF9C3] text-[#854D0E] border-[#FDE047]",
                        },
                        {
                          key: "poshmark" as const,
                          label: "Poshmark",
                          active: sellOn !== "facebook" && crossListPoshmark,
                          toggle: () => {
                            if (sellOn === "facebook") {
                              setSellOn("other");
                              setCrossListFacebook(true);
                              setCrossListPoshmark(true);
                            } else {
                              setCrossListPoshmark((v) => !v);
                            }
                          },
                          cls: "bg-[#FEF2F2] text-[#9F1239] border-[#FECDD3]",
                        },
                        {
                          key: "mercari" as const,
                          label: "Mercari",
                          active: sellOn !== "facebook" && crossListMercari,
                          toggle: () => {
                            if (sellOn === "facebook") {
                              setSellOn("other");
                              setCrossListFacebook(true);
                              setCrossListMercari(true);
                            } else {
                              setCrossListMercari((v) => !v);
                            }
                          },
                          cls: "bg-[#EFF6FF] text-[#1D4ED8] border-[#BFDBFE]",
                        },
                        {
                          key: "depop" as const,
                          label: "Depop",
                          active: sellOn !== "facebook" && crossListDepop,
                          toggle: () => {
                            if (sellOn === "facebook") {
                              setSellOn("other");
                              setCrossListFacebook(true);
                              setCrossListDepop(true);
                            } else {
                              setCrossListDepop((v) => !v);
                            }
                          },
                          cls: "bg-[#FEF2F2] text-[#DC2626] border-[#FECACA]",
                        },
                        {
                          key: "etsy" as const,
                          label: "Etsy",
                          active: sellOn !== "facebook" && crossListEtsy,
                          toggle: () => {
                            if (sellOn === "facebook") {
                              setSellOn("other");
                              setCrossListFacebook(true);
                              setCrossListEtsy(true);
                            } else {
                              setCrossListEtsy((v) => !v);
                            }
                          },
                          cls: "bg-[#FFF7ED] text-[#9A3412] border-[#FDBA74]",
                        },
                        {
                          key: "facebook" as const,
                          label: "Facebook",
                          active: publishToFacebook,
                          toggle: toggleFacebook,
                          cls: "bg-[#ECFDF5] text-[#0F766E] border-[#A7F3D0]",
                        },
                      ]
                    ).map((ch) => {
                      const comp = marketplaceCompliance?.[ch.key];
                      const isBlocked = comp && !comp.allowed;
                      const blockReason = isBlocked
                        ? comp.issues.find((i) => i.severity === "block")?.detail
                        : comp?.issues.find((i) => i.severity === "warning")?.detail;
                      return (
                        <button
                          key={ch.key}
                          type="button"
                          onClick={ch.toggle}
                          title={
                            blockReason
                              ? `${ch.label}: ${blockReason}`
                              : `Toggle ${ch.label}`
                          }
                          className={`inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-semibold border transition cursor-pointer ${
                            ch.active
                              ? isBlocked
                                ? "bg-[#FEF2F2] text-[#B91C1C] border-[#FCA5A5]"
                                : ch.cls
                              : "bg-white text-[#8A8E99] border-[#E4E4DD] hover:border-[#CBD5E1]"
                          }`}
                        >
                          {ch.active ? (
                            isBlocked ? (
                              <AlertTriangle className="w-3 h-3 text-[#DC2626]" />
                            ) : (
                              <Check className="w-3 h-3" />
                            )
                          ) : (
                            <Plus className="w-3 h-3" />
                          )}
                          <span>{ch.label}</span>
                          {isBlocked && (
                            <span className="text-[9px] font-bold uppercase px-1 rounded bg-[#FEE2E2] text-[#B91C1C]">
                              Blocked
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="text-xs text-[#5C606B] flex items-center gap-2">
                      <ImagePlus className="w-4 h-4 text-[#0F766E]" />
                      <span>
                        {statusBanner ||
                          (() => {
                            const pubCount = photos.filter(
                              (p) => !p.excludeFromPublish
                            ).length;
                            const hiddenCount = photos.length - pubCount;
                            return `${pubCount} photo${pubCount === 1 ? "" : "s"}${
                              hiddenCount > 0
                                ? ` (${hiddenCount} scale skipped)`
                                : ""
                            } · SKU ${finalSku} · ${
                              !publishToEbay
                                ? selectedNonEbayNames.length > 0
                                  ? `Skipping eBay → ${selectedNonEbayNames.join(", ")}`
                                  : "Select at least 1 marketplace above"
                                : freeShipping
                                  ? "eBay Free Shipping"
                                  : "eBay Buyer Pays Calculated (Ground Advantage / UPS)"
                            }`;
                          })()}
                      </span>
                    </div>

                    <button
                      type="button"
                      disabled={
                        isPublishing ||
                        (!publishToEbay && selectedNonEbayNames.length === 0)
                      }
                      onClick={() => executePublish()}
                      className="inline-flex items-center gap-2 px-6 py-2.5 rounded-xl bg-[#0F766E] text-white text-sm font-bold hover:bg-[#0B5B55] disabled:opacity-50 shadow-sm transition cursor-pointer"
                    >
                      {isPublishing ? (
                        <Loader2 className="w-4 h-4 animate-spin" />
                      ) : (
                        <Rocket className="w-4 h-4" />
                      )}
                      <span>
                        {isPublishing
                          ? statusBanner || "Publishing…"
                          : !publishToEbay
                            ? sellOn === "facebook"
                              ? "Save Facebook Local Listing"
                              : selectedNonEbayNames.length === 0
                                ? "Select a Marketplace"
                                : selectedNonEbayNames.length <= 2
                                  ? `Save & Queue to ${selectedNonEbayNames.join(" + ")} (Skip eBay)`
                                  : `Save & Queue to ${selectedNonEbayNames.length} Channels (Skip eBay)`
                            : selectedNonEbayNames.length > 0
                              ? `Publish Everywhere (eBay + ${selectedNonEbayNames.length})`
                              : "Publish Live to eBay"}
                      </span>
                    </button>
                  </div>
                </>
              );
            })()}
          </div>
        </section>
      )}
      {cropModal && (
        <PhotoCropModal
          imageSrc={cropModal.previewUrl}
          initialCrop={cropModal.initialCrop}
          onCancel={() => setCropModal(null)}
          onApply={async (nextCrop) => {
            const targetId = cropModal.photoId;
            setCropModal(null);
            await updatePhotoTransform(targetId, { crop: nextCrop });
          }}
        />
      )}
      {ghostModal && (
        <GhostMannequinModal
          mode={ghostModal.mode}
          originalDataUrl={ghostModal.originalDataUrl}
          generatedDataUrl={ghostModal.generatedDataUrl}
          isLoading={ghostModal.isLoading}
          errorMessage={ghostModal.errorMessage}
          modelUsed={ghostModal.modelUsed}
          onKeepAsCover={(dataUrl) => {
            const target = photos.find((x) => x.id === ghostModal.photoId);
            const newCover: StudioPhoto = {
              id: `${ghostModal.mode}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
              name: `${ghostModal.mode}-${target?.name || "photo.jpg"}`,
              originalDataUrl: dataUrl,
              processedDataUrl: dataUrl,
              cutoutDataUrl: null,
              cutoutEngine: null,
              cutoutEngineLabel: null,
              rotation: 0,
              crop: null,
              enhanced: false,
              whiteBg: false,
              hostedUrl: null,
            };
            setPhotos((prev) => [newCover, ...prev].slice(0, MAX_STUDIO_PHOTOS));
            setGhostModal(null);
          }}
          onReplacePhoto={(dataUrl) => {
            const targetId = ghostModal.photoId;
            setPhotos((prev) =>
              prev.map((x) =>
                x.id === targetId
                  ? {
                      ...x,
                      originalDataUrl: dataUrl,
                      processedDataUrl: dataUrl,
                      cutoutDataUrl: null,
                      cutoutEngine: null,
                      cutoutEngineLabel: null,
                      rotation: 0,
                      crop: null,
                      enhanced: false,
                      whiteBg: false,
                      hostedUrl: null,
                    }
                  : x
              )
            );
            setGhostModal(null);
          }}
          onRegenerate={() => {
            const target = photos.find((x) => x.id === ghostModal.photoId);
            if (target) handleRunGhostMannequin(target, ghostModal.mode);
          }}
          onClose={() => setGhostModal(null)}
        />
      )}
        </>
      )}

      {showAiRulesModal && (
        <AiRulesModal
          initialConfig={aiRules}
          onSave={(next) => {
            setAiRules(next);
            saveStudioAiRules(next);
          }}
          onClose={() => setShowAiRulesModal(false)}
        />
      )}
    </div>
  );
}
