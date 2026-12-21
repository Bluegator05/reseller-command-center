"use client";

import { useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  ExternalLink,
  ImagePlus,
  Layers,
  Loader2,
  Plus,
  RefreshCw,
  Rocket,
  Ruler,
  Scale,
  Search,
  Shirt,
  Sparkles,
  Trash2,
  Upload,
  X,
  Zap,
} from "lucide-react";
import type { ListingStudioDraftResponse } from "@/app/api/ai/listing-studio/route";
import type { StudioAiRulesConfig } from "@/lib/ai-rules";
import type {
  StudioConditionChoice,
  SuggestedEbayCategory,
} from "@/lib/ebay";
import type { MarketplaceType } from "@/lib/types";
import { GhostMannequinModal } from "./GhostMannequinModal";
import { LiveProfitPreview } from "./LiveProfitPreview";

export type BatchLocationKind = "Shelf" | "Garage" | "Closet" | "Rack" | "Clothes";

interface BatchPhoto {
  id: string;
  name: string;
  dataUrl: string;
  hostedUrl?: string | null;
  isScalePhoto?: boolean;
  excludeFromPublish?: boolean;
}

type BatchItemStatus =
  | "pending"
  | "generating"
  | "ready"
  | "publishing"
  | "published"
  | "error";

interface BatchDraftItem {
  id: string;
  sku: string;
  binLocation: string;
  photos: BatchPhoto[];
  hint: string;
  cogs: string;
  flaws: string;
  status: BatchItemStatus;
  errorMessage?: string | null;
  draft: ListingStudioDraftResponse | null;
  // Editable fields populated once AI finishes
  title: string;
  brand: string;
  categoryId: string;
  categoryPath: string;
  categoryOptions: SuggestedEbayCategory[];
  conditionChoice: StudioConditionChoice;
  conditionDescription: string;
  descriptionPlain: string;
  facebookCopy: string;
  price: string;
  floorPrice: string;
  qty: string;
  weightLbs: string;
  weightOz: string;
  lengthIn: string;
  widthIn: string;
  heightIn: string;
  itemSpecifics: Array<{ name: string; value: string }>;
  // Publish result
  ebayListingId?: string | null;
  ebayUrl?: string | null;
  queuedCrossLists?: string[];
}

interface BatchListingStudioProps {
  skuSource: string;
  onChangeSkuSource: (val: string) => void;
  skuDate: string;
  onChangeSkuDate: (val: string) => void;
  locKind: BatchLocationKind;
  onChangeLocKind: (val: BatchLocationKind) => void;
  locCode: string;
  onChangeLocCode: (val: string) => void;
  itemNum: string;
  onChangeItemNum: (val: string) => void;
  isLiveMode?: boolean;
  aiRules?: StudioAiRulesConfig;
  onPublished: (result: {
    sku: string;
    ebayUrl?: string | null;
    message: string;
  }) => Promise<void>;
}

const MAX_PHOTOS_PER_ITEM = 24;

function buildBatchSku(parts: {
  source: string;
  dateStr: string;
  locKind: BatchLocationKind;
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
    locChunk = code ? (code.startsWith("G") ? code : `G${code}`) : "G1";
  } else if (parts.locKind === "Closet") {
    locChunk = "Closet";
  } else if (parts.locKind === "Rack") {
    locChunk = "Rack";
  }

  const base = [src, dt, locChunk].filter(Boolean).join(". ");
  if (num) return base ? `${base} - ${num}` : num;
  return base || `BATCH-${Date.now().toString(36).slice(-4).toUpperCase()}`;
}

function buildBatchBin(locKind: BatchLocationKind, locCode: string): string {
  const code = locCode.trim().toUpperCase();
  if (locKind === "Shelf") return code ? `Shelf ${code}` : "Shelf";
  if (locKind === "Garage") {
    return code ? (code.startsWith("G") ? code : `G${code}`) : "G1";
  }
  return locKind;
}

function incrementNumericSku(raw: string, step = 1): string {
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) {
    return String(Number(trimmed) + step).padStart(trimmed.length, "0");
  }
  return trimmed;
}

async function normalizeFileToJpeg(file: File): Promise<string> {
  const decodeBlob = async (blob: Blob) => {
    const dataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ""));
      reader.onerror = () => reject(new Error("Could not read photo"));
      reader.readAsDataURL(blob);
    });
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("Could not decode photo"));
      el.src = dataUrl;
    });
    return { img, dataUrl };
  };

  let decoded: { img: HTMLImageElement; dataUrl: string };
  try {
    decoded = await decodeBlob(file);
  } catch {
    const heic2any = (await import("heic2any")).default;
    const converted = await heic2any({
      blob: file,
      toType: "image/jpeg",
      quality: 0.88,
    });
    const jpegBlob = Array.isArray(converted) ? converted[0] : converted;
    decoded = await decodeBlob(jpegBlob);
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

async function shrinkForVision(dataUrl: string): Promise<string> {
  if (!dataUrl.startsWith("data:")) return dataUrl;
  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error("Failed loading image for vision"));
    el.src = dataUrl;
  });
  const maxDim = 960;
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
  return canvas.toDataURL("image/jpeg", 0.78);
}

function sampleRepresentativePhotos<T>(list: T[], limit = 10): T[] {
  if (list.length <= limit) return list;
  const indices = new Set<number>();
  indices.add(0);
  indices.add(list.length - 1);
  if (list.length >= 2) indices.add(list.length - 2);
  for (let i = 1; i < limit - 2; i++) {
    const idx = Math.round((i * (list.length - 1)) / (limit - 1));
    indices.add(idx);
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
    const lines = b
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    if (
      lines.every(
        (l) =>
          l.startsWith("•") ||
          l.startsWith("-") ||
          /^(Condition|Testing|Included|Not Included|Flaws|Measurements):/i.test(
            l
          )
      )
    ) {
      return `<ul style="margin:0 0 12px 0;padding-left:20px;font-size:14px;">${lines
        .map((l) => `<li>${esc(l.replace(/^[•\-]\s*/, ""))}</li>`)
        .join("")}</ul>`;
    }
    return `<p style="margin:0 0 12px 0;font-size:15px;">${lines
      .map(esc)
      .join("<br/>")}</p>`;
  });
  return `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#1f2937;line-height:1.55;max-width:720px;">${htmlBlocks.join("")}</div>`;
}

export function BatchListingStudio({
  skuSource,
  onChangeSkuSource,
  skuDate,
  onChangeSkuDate,
  locKind,
  onChangeLocKind,
  locCode,
  onChangeLocCode,
  itemNum,
  onChangeItemNum,
  isLiveMode = false,
  aiRules,
  onPublished,
}: BatchListingStudioProps) {
  const trayInputRef = useRef<HTMLInputElement | null>(null);

  // Unassigned bulk photo tray
  const [trayPhotos, setTrayPhotos] = useState<BatchPhoto[]>([]);
  const [selectedTrayIds, setSelectedTrayIds] = useState<string[]>([]);
  const [isDraggingTray, setIsDraggingTray] = useState(false);
  const [loadingTrayCount, setLoadingTrayCount] = useState<string | null>(null);
  const [autoSplitSize, setAutoSplitSize] = useState("5");

  // Batch defaults & Publish Everywhere channel toggles
  const [defaultCogs, setDefaultCogs] = useState("");
  const [includeMeasurementsInDesc, setIncludeMeasurementsInDesc] =
    useState(true);
  const [freeShipping, setFreeShipping] = useState(false);
  const [targetEbay, setTargetEbay] = useState(true);
  const [targetPoshmark, setTargetPoshmark] = useState(true);
  const [targetMercari, setTargetMercari] = useState(true);
  const [targetDepop, setTargetDepop] = useState(true);
  const [targetEtsy, setTargetEtsy] = useState(false);
  const [targetFacebook, setTargetFacebook] = useState(false);

  // Batch items & review state
  const [items, setItems] = useState<BatchDraftItem[]>([]);
  const [reviewItemId, setReviewItemId] = useState<string | null>(null);
  const [isRunningBatchAi, setIsRunningBatchAi] = useState(false);
  const [ghostModal, setGhostModal] = useState<{
    itemId: string;
    originalDataUrl: string;
    generatedDataUrl: string | null;
    isLoading: boolean;
    errorMessage: string | null;
    modelUsed: string | null;
  } | null>(null);
  const [isBulkPublishing, setIsBulkPublishing] = useState(false);
  const [batchBanner, setBatchBanner] = useState<string | null>(null);
  const [batchError, setBatchError] = useState<string | null>(null);

  // Category search inside Review Queue
  const [reviewCatQuery, setReviewCatQuery] = useState("");
  const [isSearchingReviewCat, setIsSearchingReviewCat] = useState(false);

  const activeCrossListTargets = useMemo(() => {
    const list: Array<Exclude<MarketplaceType, "ebay">> = [];
    if (targetPoshmark) list.push("poshmark");
    if (targetMercari) list.push("mercari");
    if (targetDepop) list.push("depop");
    if (targetEtsy) list.push("etsy");
    if (targetFacebook) list.push("facebook");
    return list;
  }, [
    targetPoshmark,
    targetMercari,
    targetDepop,
    targetEtsy,
    targetFacebook,
  ]);

  const activeAllChannels: MarketplaceType[] = useMemo(
    () => [
      ...(targetEbay ? (["ebay"] as const) : []),
      ...activeCrossListTargets,
    ],
    [targetEbay, activeCrossListTargets]
  );

  // Add raw files into the unassigned bulk tray
  const handleAddTrayFiles = async (fileList: FileList | File[]) => {
    const files = Array.from(fileList).filter(
      (f) => f.type.startsWith("image/") || /\.(jpe?g|png|webp|heic|heif)$/i.test(f.name)
    );
    if (files.length === 0) return;

    setBatchError(null);
    const decoded: BatchPhoto[] = [];
    for (let i = 0; i < files.length; i += 4) {
      setLoadingTrayCount(
        `Preparing photos (${Math.min(i + 4, files.length)}/${files.length})…`
      );
      const chunk = files.slice(i, i + 4);
      const res = await Promise.all(
        chunk.map(async (file, idx) => {
          try {
            const dataUrl = await normalizeFileToJpeg(file);
            return {
              id: `bp-${Date.now()}-${i + idx}-${Math.random().toString(36).slice(2, 6)}`,
              name: file.name,
              dataUrl,
            } as BatchPhoto;
          } catch {
            return null;
          }
        })
      );
      for (const p of res) {
        if (p) decoded.push(p);
      }
    }
    setLoadingTrayCount(null);
    if (decoded.length > 0) {
      setTrayPhotos((prev) => [...prev, ...decoded]);
    }
  };

  // Add photos directly onto an existing batch item card
  const handleAddPhotosToItem = async (
    itemId: string,
    fileList: FileList | File[]
  ) => {
    const files = Array.from(fileList).filter((f) => f.type.startsWith("image/"));
    if (files.length === 0) return;
    const decoded: BatchPhoto[] = [];
    for (const file of files.slice(0, MAX_PHOTOS_PER_ITEM)) {
      try {
        const dataUrl = await normalizeFileToJpeg(file);
        decoded.push({
          id: `bp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          name: file.name,
          dataUrl,
        });
      } catch {
        // skip unreadable file
      }
    }
    if (decoded.length === 0) return;
    setItems((prev) =>
      prev.map((it) =>
        it.id === itemId
          ? {
              ...it,
              photos: [...it.photos, ...decoded].slice(0, MAX_PHOTOS_PER_ITEM),
            }
          : it
      )
    );
  };

  const toggleSelectTrayPhoto = (photoId: string) => {
    setSelectedTrayIds((prev) =>
      prev.includes(photoId)
        ? prev.filter((id) => id !== photoId)
        : [...prev, photoId]
    );
  };

  const createBatchCard = (
    cardPhotos: BatchPhoto[],
    explicitNum: string
  ): BatchDraftItem => {
    const sku = buildBatchSku({
      source: skuSource,
      dateStr: skuDate,
      locKind,
      locCode,
      itemNum: explicitNum,
    });
    return {
      id: `bi-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      sku,
      binLocation: buildBatchBin(locKind, locCode),
      photos: cardPhotos.slice(0, MAX_PHOTOS_PER_ITEM),
      hint: "",
      cogs: defaultCogs,
      flaws: "",
      status: "pending",
      errorMessage: null,
      draft: null,
      title: "",
      brand: "",
      categoryId: "",
      categoryPath: "",
      categoryOptions: [],
      conditionChoice: "pre_owned",
      conditionDescription: "",
      descriptionPlain: "",
      facebookCopy: "",
      price: "",
      floorPrice: "",
      qty: "1",
      weightLbs: "0",
      weightOz: "14",
      lengthIn: "10",
      widthIn: "8",
      heightIn: "4",
      itemSpecifics: [],
    };
  };

  const groupPhotosIntoNextSku = (photoIds: string[]) => {
    const idSet = new Set(photoIds);
    // Preserve click order when user hand-selected, otherwise tray order
    const picked = photoIds
      .map((id) => trayPhotos.find((p) => p.id === id))
      .filter((p): p is BatchPhoto => Boolean(p));
    if (picked.length === 0) return;

    const newCard = createBatchCard(picked, itemNum);
    setItems((prev) => [...prev, newCard]);
    setTrayPhotos((prev) => prev.filter((p) => !idSet.has(p.id)));
    setSelectedTrayIds((prev) => prev.filter((id) => !idSet.has(id)));
    if (/^\d+$/.test(itemNum.trim())) {
      onChangeItemNum(incrementNumericSku(itemNum, 1));
    }
  };

  const handleAutoSplitTray = () => {
    const perItem = Math.max(1, Math.min(24, Math.floor(Number(autoSplitSize) || 5)));
    if (trayPhotos.length === 0) return;
    const created: BatchDraftItem[] = [];
    let curNum = itemNum;
    for (let i = 0; i < trayPhotos.length; i += perItem) {
      const slice = trayPhotos.slice(i, i + perItem);
      created.push(createBatchCard(slice, curNum));
      if (/^\d+$/.test(curNum.trim())) {
        curNum = incrementNumericSku(curNum, 1);
      }
    }
    setItems((prev) => [...prev, ...created]);
    setTrayPhotos([]);
    setSelectedTrayIds([]);
    if (curNum !== itemNum) {
      onChangeItemNum(curNum);
    }
  };

  const handleAddEmptyItem = () => {
    const newCard = createBatchCard([], itemNum);
    setItems((prev) => [...prev, newCard]);
    if (/^\d+$/.test(itemNum.trim())) {
      onChangeItemNum(incrementNumericSku(itemNum, 1));
    }
  };

  const updateItem = (
    itemId: string,
    updater: (item: BatchDraftItem) => BatchDraftItem
  ) => {
    setItems((prev) => prev.map((it) => (it.id === itemId ? updater(it) : it)));
  };

  // Run AI generation for a single batch item
  const generateSingleItem = async (item: BatchDraftItem): Promise<boolean> => {
    if (item.photos.length === 0 && !item.hint.trim()) {
      updateItem(item.id, (cur) => ({
        ...cur,
        status: "error",
        errorMessage: "Add at least 1 photo or item hint.",
      }));
      return false;
    }

    updateItem(item.id, (cur) => ({
      ...cur,
      status: "generating",
      errorMessage: null,
    }));

    try {
      const sampled = sampleRepresentativePhotos(item.photos, 10);
      const visionImages = await Promise.all(
        sampled.map(async (p) => ({
          base64: await shrinkForVision(p.dataUrl),
          mimeType: "image/jpeg",
        }))
      );

      const res = await fetch("/api/ai/listing-studio", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          images: visionImages,
          sku: item.sku,
          whatIsIt: item.hint,
          flaws: item.flaws,
          cogs: Number(item.cogs) || null,
          includeMeasurementsInDescription: includeMeasurementsInDesc,
          aiRules: aiRules || null,
        }),
      });
      const data = (await res.json()) as ListingStudioDraftResponse & {
        error?: string;
      };
      if (!res.ok) {
        throw new Error(data.error || "AI generation failed");
      }

      const lbs = Math.floor(data.weightOz / 16);
      const oz = data.weightOz % 16;

      const detectedScaleIds = new Set<string>();
      if (Array.isArray(data.scalePhotoIndices) && item.photos.length > 1) {
        for (const sIdx of data.scalePhotoIndices) {
          const hit = sampled[sIdx];
          if (hit?.id) detectedScaleIds.add(hit.id);
        }
      }

      updateItem(item.id, (cur) => ({
        ...cur,
        photos:
          detectedScaleIds.size > 0 && detectedScaleIds.size < cur.photos.length
            ? cur.photos.map((p) =>
                detectedScaleIds.has(p.id)
                  ? { ...p, isScalePhoto: true, excludeFromPublish: true }
                  : { ...p, isScalePhoto: false }
              )
            : cur.photos,
        status: "ready",
        errorMessage: null,
        draft: data,
        title: data.title,
        brand: data.brand,
        categoryId: data.selectedCategoryId,
        categoryPath: data.selectedCategoryPath,
        categoryOptions: data.suggestedCategories || [],
        conditionChoice: data.conditionChoice,
        conditionDescription: data.conditionDescription,
        descriptionPlain: data.descriptionPlain,
        facebookCopy: data.facebookCopy,
        price: data.suggestedPrice.toFixed(2),
        floorPrice: data.floorPrice.toFixed(2),
        weightLbs: String(lbs),
        weightOz: String(oz),
        lengthIn: String(data.lengthIn),
        widthIn: String(data.widthIn),
        heightIn: String(data.heightIn),
        itemSpecifics: data.itemSpecifics || [],
      }));
      return true;
    } catch (err) {
      updateItem(item.id, (cur) => ({
        ...cur,
        status: "error",
        errorMessage:
          err instanceof Error ? err.message : "AI generation failed",
      }));
      return false;
    }
  };

  // Run AI Ghost Mannequin studio cover generation on the active Cover #1 photo
  const handleRunBatchGhostMannequin = async (item: BatchDraftItem) => {
    const cover = item.photos[0];
    if (!cover) return;
    setGhostModal({
      itemId: item.id,
      originalDataUrl: cover.dataUrl,
      generatedDataUrl: null,
      isLoading: true,
      errorMessage: null,
      modelUsed: null,
    });
    try {
      const res = await fetch("/api/ai/ghost-mannequin", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          imageDataUrl: cover.dataUrl,
          itemHint: item.title || item.hint || "",
        }),
      });
      const data = (await res.json()) as {
        dataUrl?: string;
        modelUsed?: string;
        error?: string;
      };
      if (!res.ok || !data.dataUrl) {
        throw new Error(data.error || "Could not generate Ghost Mannequin photo");
      }
      setGhostModal((prev) =>
        prev && prev.itemId === item.id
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
        prev && prev.itemId === item.id
          ? {
              ...prev,
              isLoading: false,
              errorMessage:
                err instanceof Error
                  ? err.message
                  : "Ghost Mannequin generation failed",
            }
          : prev
      );
    }
  };

  // Run parallel AI generation across all pending/errored batch items (3 concurrent workers!)
  const handleGenerateAllParallel = async () => {
    const queue = items.filter(
      (it) =>
        (it.status === "pending" || it.status === "error") &&
        (it.photos.length > 0 || it.hint.trim().length > 0)
    );
    if (queue.length === 0) return;

    setIsRunningBatchAi(true);
    setBatchError(null);
    let done = 0;
    let succeeded = 0;
    setBatchBanner(`Generating ${queue.length} listings in parallel (3x speed)…`);

    const CONCURRENCY = 3;
    let cursor = 0;
    const worker = async () => {
      while (cursor < queue.length) {
        const idx = cursor;
        cursor += 1;
        const ok = await generateSingleItem(queue[idx]);
        done += 1;
        if (ok) succeeded += 1;
        setBatchBanner(
          `AI Draft Progress: ${done}/${queue.length} finished (${succeeded} ready)…`
        );
      }
    };

    await Promise.all(
      Array.from({ length: Math.min(CONCURRENCY, queue.length) }, () => worker())
    );

    setIsRunningBatchAi(false);
    setBatchBanner(
      `Done! Generated ${succeeded} of ${queue.length} listing${queue.length === 1 ? "" : "s"} — ready for rapid review & 1-click Publish Everywhere.`
    );
  };

  // Publish a single batch item live to eBay + queue all selected cross-list channels
  const publishSingleItem = async (item: BatchDraftItem): Promise<boolean> => {
    const cleanTitle = item.title.trim();
    if (!cleanTitle) {
      updateItem(item.id, (cur) => ({
        ...cur,
        status: "error",
        errorMessage: "Title is required before publishing.",
      }));
      return false;
    }
    const publishableEntries = item.photos
      .map((photo, originalIdx) => ({ photo, originalIdx }))
      .filter(({ photo }) => !photo.excludeFromPublish);

    if (publishableEntries.length === 0) {
      updateItem(item.id, (cur) => ({
        ...cur,
        status: "error",
        errorMessage:
          "At least 1 non-hidden photo is required before publishing.",
      }));
      return false;
    }

    updateItem(item.id, (cur) => ({
      ...cur,
      status: "publishing",
      errorMessage: null,
    }));

    try {
      // 1. Upload ONLY included (non-scale) photos to eBay Commerce Media (3 at a time)
      const updatedPhotos = [...item.photos];
      const uploadedUrls: string[] = new Array(publishableEntries.length).fill(
        ""
      );
      const uploadOne = async (pubIdx: number) => {
        const { photo: p, originalIdx } = publishableEntries[pubIdx];
        if (p.hostedUrl && /^https?:\/\//i.test(p.hostedUrl)) {
          uploadedUrls[pubIdx] = p.hostedUrl;
          return;
        }
        const blob = await (await fetch(p.dataUrl)).blob();
        const form = new FormData();
        form.append("file", blob, p.name || `photo-${pubIdx + 1}.jpg`);
        form.append("fileName", p.name || `photo-${pubIdx + 1}.jpg`);
        const upRes = await fetch("/api/ebay/upload-photo", {
          method: "POST",
          body: form,
        });
        const upData = (await upRes.json()) as { url?: string; error?: string };
        if (!upRes.ok || !upData.url) {
          throw new Error(
            upData.error || `Failed uploading photo #${pubIdx + 1}`
          );
        }
        uploadedUrls[pubIdx] = upData.url;
        updatedPhotos[originalIdx] = { ...p, hostedUrl: upData.url };
      };

      for (let s = 0; s < publishableEntries.length; s += 3) {
        const chunkIdx: number[] = [];
        for (let k = s; k < Math.min(s + 3, publishableEntries.length); k++) {
          chunkIdx.push(k);
        }
        await Promise.all(chunkIdx.map((k) => uploadOne(k)));
      }

      // 2. Publish live to eBay + queue selected cross-list channels
      const totalWeightOz = Math.max(
        2,
        (Number(item.weightLbs) || 0) * 16 + (Number(item.weightOz) || 0)
      );
      const pubRes = await fetch("/api/ebay/publish", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sku: item.sku,
          binLocation: item.binLocation,
          sourceLocation: skuSource.trim() || null,
          cogs: Number(item.cogs) || 0,
          title: cleanTitle,
          brand: item.brand,
          categoryId: item.categoryId.replace(/^#/, "").trim(),
          categoryPath: item.categoryPath.trim(),
          categorySearchQuery: item.draft?.categorySearchQuery || null,
          conditionChoice: item.conditionChoice,
          conditionDescription: item.conditionDescription,
          descriptionPlain: item.descriptionPlain,
          descriptionHtml: buildHtmlFromPlain(item.descriptionPlain),
          facebookCopy: item.facebookCopy,
          itemSpecifics: item.itemSpecifics,
          price: Number(item.price) || 19.99,
          floorPrice: Number(item.floorPrice) || null,
          quantity: Math.max(1, Number(item.qty) || 1),
          weightOz: totalWeightOz,
          lengthIn: Number(item.lengthIn) || 10,
          widthIn: Number(item.widthIn) || 8,
          heightIn: Number(item.heightIn) || 4,
          freeShipping,
          imageUrls: uploadedUrls,
          sellOn: targetEbay ? (targetFacebook ? "both" : "ebay") : "other",
          crossListTargets: activeCrossListTargets,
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

      updateItem(item.id, (cur) => ({
        ...cur,
        photos: updatedPhotos,
        status: "published",
        errorMessage: null,
        ebayListingId: pubData.ebayListingId || null,
        ebayUrl: pubData.ebayUrl || null,
        queuedCrossLists: pubData.queuedCrossLists || [],
      }));

      await onPublished({
        sku: pubData.sku || item.sku,
        ebayUrl: pubData.ebayUrl,
        message: pubData.message || `Published ${item.sku}!`,
      });
      return true;
    } catch (err) {
      updateItem(item.id, (cur) => ({
        ...cur,
        status: "error",
        errorMessage:
          err instanceof Error ? err.message : "Could not publish item",
      }));
      return false;
    }
  };

  const handleBulkPublishReady = async () => {
    const readyList = items.filter((it) => it.status === "ready");
    if (readyList.length === 0) return;

    setIsBulkPublishing(true);
    setBatchError(null);
    let okCount = 0;
    for (let i = 0; i < readyList.length; i++) {
      setBatchBanner(
        `Publishing ${i + 1}/${readyList.length}: ${readyList[i].sku} (eBay${
          activeCrossListTargets.length > 0
            ? ` + ${activeCrossListTargets.map((c) => c.toUpperCase()).join(", ")}`
            : ""
        })…`
      );
      const ok = await publishSingleItem(readyList[i]);
      if (ok) okCount += 1;
    }
    setIsBulkPublishing(false);
    setBatchBanner(
      `Batch publish finished: ${okCount}/${readyList.length} published live${
        activeCrossListTargets.length > 0
          ? ` & cross-lists queued (${activeCrossListTargets.map((c) => c.toUpperCase()).join(", ")})`
          : ""
      }!`
    );
  };

  const handleSearchReviewCategory = async (item: BatchDraftItem) => {
    const q = reviewCatQuery.trim() || item.title.trim();
    if (!q) return;
    setIsSearchingReviewCat(true);
    try {
      const res = await fetch(
        `/api/ebay/categories?q=${encodeURIComponent(q)}`
      );
      const data = (await res.json()) as {
        categories?: SuggestedEbayCategory[];
      };
      const found = Array.isArray(data.categories) ? data.categories : [];
      if (found.length > 0) {
        updateItem(item.id, (cur) => ({
          ...cur,
          categoryOptions: found,
          categoryId: found[0].categoryId,
          categoryPath: found[0].categoryPath,
        }));
      }
    } finally {
      setIsSearchingReviewCat(false);
    }
  };

  // Batch summary stats (like Spadeberry's Review Page Totals!)
  const batchStats = useMemo(() => {
    const pending = items.filter(
      (i) => i.status === "pending" || i.status === "error"
    ).length;
    const generating = items.filter((i) => i.status === "generating").length;
    const ready = items.filter((i) => i.status === "ready").length;
    const published = items.filter((i) => i.status === "published").length;
    const pricedItems = items.filter((i) => (Number(i.price) || 0) > 0);
    const totalValue = pricedItems.reduce(
      (sum, i) => sum + (Number(i.price) || 0),
      0
    );
    const avgValue =
      pricedItems.length > 0 ? totalValue / pricedItems.length : 0;
    return {
      total: items.length,
      pending,
      generating,
      ready,
      published,
      totalValue,
      avgValue,
    };
  }, [items]);

  const reviewableItems = useMemo(
    () =>
      items.filter(
        (i) =>
          i.status === "ready" ||
          i.status === "error" ||
          i.status === "publishing" ||
          i.status === "published"
      ),
    [items]
  );

  const activeReviewItem = useMemo(
    () =>
      reviewItemId
        ? items.find((i) => i.id === reviewItemId) || null
        : null,
    [items, reviewItemId]
  );

  const activeReviewIndex = activeReviewItem
    ? reviewableItems.findIndex((i) => i.id === activeReviewItem.id)
    : -1;

  const publishChannelsBar = (
    <div className="flex flex-wrap items-center gap-1.5">
      <span className="text-[10px] font-bold uppercase tracking-wide text-[#5C606B] mr-0.5">
        Publish Everywhere:
      </span>
      <button
        type="button"
        onClick={() => setTargetEbay((v) => !v)}
        title="Click to toggle eBay ON/OFF (turn OFF for items restricted on eBay such as used perfume/cosmetics)"
        className={`inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-bold border transition cursor-pointer ${
          targetEbay
            ? "bg-[#FEF9C3] text-[#854D0E] border-[#FDE047]"
            : "bg-white text-[#8A8E99] border-[#E4E4DD] hover:border-[#CBD5E1]"
        }`}
      >
        {targetEbay ? <Check className="w-3 h-3" /> : <Plus className="w-3 h-3" />}
        <span>eBay (Live)</span>
      </button>
      {(
        [
          {
            key: "poshmark",
            label: "Poshmark",
            active: targetPoshmark,
            toggle: () => setTargetPoshmark((v) => !v),
            cls: "bg-[#FEF2F2] text-[#9F1239] border-[#FECDD3]",
          },
          {
            key: "mercari",
            label: "Mercari",
            active: targetMercari,
            toggle: () => setTargetMercari((v) => !v),
            cls: "bg-[#EFF6FF] text-[#1D4ED8] border-[#BFDBFE]",
          },
          {
            key: "depop",
            label: "Depop",
            active: targetDepop,
            toggle: () => setTargetDepop((v) => !v),
            cls: "bg-[#FEF2F2] text-[#DC2626] border-[#FECACA]",
          },
          {
            key: "etsy",
            label: "Etsy",
            active: targetEtsy,
            toggle: () => setTargetEtsy((v) => !v),
            cls: "bg-[#FFF7ED] text-[#9A3412] border-[#FDBA74]",
          },
          {
            key: "facebook",
            label: "Facebook",
            active: targetFacebook,
            toggle: () => setTargetFacebook((v) => !v),
            cls: "bg-[#ECFDF5] text-[#0F766E] border-[#A7F3D0]",
          },
        ] as const
      ).map((ch) => (
        <button
          key={ch.key}
          type="button"
          onClick={ch.toggle}
          className={`inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-semibold border transition cursor-pointer ${
            ch.active
              ? ch.cls
              : "bg-white text-[#8A8E99] border-[#E4E4DD] hover:border-[#CBD5E1]"
          }`}
        >
          {ch.active ? <Check className="w-3 h-3" /> : <Plus className="w-3 h-3" />}
          <span>{ch.label}</span>
        </button>
      ))}
    </div>
  );

  // ───────────────────────────────────────────────────────────────────────────
  // RAPID REVIEW QUEUE VIEW (Prev / Skip / Publish Everywhere & Next)
  // ───────────────────────────────────────────────────────────────────────────
  if (activeReviewItem) {
    const item = activeReviewItem;
    const goToOffset = (delta: number) => {
      if (reviewableItems.length === 0) return;
      const nextIdx =
        (activeReviewIndex + delta + reviewableItems.length) %
        reviewableItems.length;
      setReviewItemId(reviewableItems[nextIdx].id);
      setReviewCatQuery("");
    };

    const handlePublishAndNext = async () => {
      const ok = await publishSingleItem(item);
      if (ok) {
        const nextReady = reviewableItems.find(
          (r) => r.id !== item.id && r.status === "ready"
        );
        if (nextReady) {
          setReviewItemId(nextReady.id);
          setReviewCatQuery("");
        } else {
          setReviewItemId(null);
        }
      }
    };

    const publishCtaLabel = !targetEbay
      ? activeCrossListTargets.length > 0
        ? `Save & Queue (${activeCrossListTargets.length} Channels, Skip eBay) & Next`
        : "Save Only (Select a Channel) & Next"
      : activeCrossListTargets.length > 0
        ? `Publish Everywhere (eBay + ${activeCrossListTargets.length}) & Next`
        : "Publish Live to eBay & Next";

    return (
      <div className="space-y-4">
        {/* Rapid Review Top Navigation Bar */}
        <section className="bg-white border-2 border-[#0F766E] rounded-xl p-3.5 sm:p-4 flex flex-wrap items-center justify-between gap-3 shadow-xs">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setReviewItemId(null)}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-[#DDE2DF] bg-[#FAFBF9] hover:bg-white text-xs font-semibold text-[#14151A] cursor-pointer"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              Back to Batch ({items.length})
            </button>
            <span className="px-2.5 py-1 rounded-full text-xs font-mono font-bold bg-[#ECFDF5] text-[#0F766E] border border-[#A7F3D0]">
              Review {activeReviewIndex + 1} of {reviewableItems.length}
            </span>
            <span className="text-xs font-mono font-semibold text-[#14151A]">
              {item.sku}
            </span>
            {item.status === "published" && (
              <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-[#0F766E] text-white">
                PUBLISHED ✓
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={reviewableItems.length <= 1}
              onClick={() => goToOffset(-1)}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-[#DDE2DF] bg-white hover:bg-[#FAFBF9] text-xs font-semibold text-[#444B52] disabled:opacity-40 cursor-pointer"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              Prev
            </button>
            <button
              type="button"
              disabled={reviewableItems.length <= 1}
              onClick={() => goToOffset(1)}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-[#DDE2DF] bg-white hover:bg-[#FAFBF9] text-xs font-semibold text-[#444B52] disabled:opacity-40 cursor-pointer"
            >
              Skip
              <ArrowRight className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              disabled={
                item.status === "publishing" || item.status === "published"
              }
              onClick={handlePublishAndNext}
              className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg bg-[#0F766E] hover:bg-[#0B5B55] text-white text-xs font-bold disabled:opacity-50 cursor-pointer shadow-xs"
            >
              {item.status === "publishing" ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Rocket className="w-3.5 h-3.5" />
              )}
              <span>
                {item.status === "publishing"
                  ? "Publishing…"
                  : item.status === "published"
                    ? "Published ✓"
                    : publishCtaLabel}
              </span>
            </button>
          </div>
        </section>

        {item.errorMessage && (
          <div className="bg-[#FEF2F2] border border-[#FECACA] text-[#991B1B] rounded-xl px-4 py-2.5 text-xs">
            {item.errorMessage}
          </div>
        )}

        {/* Active Item Review Editor */}
        <section className="bg-white border border-[#E4E4DD] rounded-xl p-4 sm:p-5 space-y-4">
          {/* Photos strip */}
          <div>
            <div className="flex flex-wrap items-center justify-between gap-2 mb-1.5">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[11px] font-bold uppercase tracking-wide text-[#444B52]">
                  Photos ({item.photos.length}) — Click any photo to set as Cover #1
                </span>
                {item.photos.length > 0 && (
                  <button
                    type="button"
                    onClick={() => handleRunBatchGhostMannequin(item)}
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md border border-[#C7D2FE] bg-[#EEF2FF] hover:bg-[#E0E7FF] text-[11px] font-semibold text-[#4338CA] transition cursor-pointer"
                    title="Generate an opt-in 3D Ghost Mannequin studio cover from Cover #1 (side-by-side preview; original kept as #2)"
                  >
                    <Shirt className="w-3 h-3" />
                    <span>Ghost Mannequin Cover</span>
                  </button>
                )}
              </div>
              <span className="text-[11px] font-mono text-[#5C606B]">
                Bin: {item.binLocation}
              </span>
            </div>
            <div className="flex flex-wrap gap-2">
              {item.photos.map((p, idx) => (
                <div
                  key={p.id}
                  className={`relative w-20 h-20 rounded-lg overflow-hidden border-2 group ${
                    p.excludeFromPublish
                      ? "border-[#F59E0B] bg-[#FFFBEB]"
                      : idx === 0
                        ? "border-[#0F766E]"
                        : "border-[#E4E4DD]"
                  }`}
                >
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={p.dataUrl}
                    alt={p.name}
                    onClick={() => {
                      if (p.excludeFromPublish) {
                        updateItem(item.id, (cur) => ({
                          ...cur,
                          photos: cur.photos.map((x) =>
                            x.id === p.id
                              ? { ...x, excludeFromPublish: false }
                              : x
                          ),
                        }));
                        return;
                      }
                      if (idx === 0) return;
                      updateItem(item.id, (cur) => {
                        const next = [...cur.photos];
                        const [picked] = next.splice(idx, 1);
                        next.unshift({ ...picked, excludeFromPublish: false });
                        return { ...cur, photos: next };
                      });
                    }}
                    title={
                      p.excludeFromPublish
                        ? "Scale photo auto-hidden on publish — click to include in listing"
                        : "Click to set as Cover #1"
                    }
                    className={`w-full h-full object-cover cursor-pointer transition ${
                      p.excludeFromPublish ? "opacity-45 grayscale-[30%]" : ""
                    }`}
                  />
                  {p.excludeFromPublish ? (
                    <span className="absolute top-1 left-1 px-1 py-0.2 rounded bg-[#D97706] text-white text-[8px] font-bold">
                      SCALE·SKIP
                    </span>
                  ) : idx === 0 ? (
                    <span className="absolute top-1 left-1 px-1 py-0.2 rounded bg-[#0F766E] text-white text-[9px] font-bold">
                      COVER
                    </span>
                  ) : null}
                  {p.isScalePhoto && !p.excludeFromPublish && (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        updateItem(item.id, (cur) => ({
                          ...cur,
                          photos: cur.photos.map((x) =>
                            x.id === p.id
                              ? { ...x, excludeFromPublish: true }
                              : x
                          ),
                        }));
                      }}
                      className="absolute bottom-1 left-1 px-1 py-0.2 rounded bg-black/70 text-white text-[8px] font-semibold hover:bg-[#D97706] cursor-pointer"
                      title="Hide scale photo before publishing"
                    >
                      Hide Scale
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() =>
                      updateItem(item.id, (cur) => ({
                        ...cur,
                        photos: cur.photos.filter((x) => x.id !== p.id),
                      }))
                    }
                    className="absolute top-1 right-1 p-0.5 rounded bg-black/65 text-white opacity-0 group-hover:opacity-100 transition cursor-pointer"
                    title="Remove photo"
                  >
                    <X className="w-3 h-3" />
                  </button>
                </div>
              ))}
            </div>
          </div>

          {/* AI Scale & Tape-Measure Readout Banner */}
          {(item.draft?.detectedScaleReading ||
            (item.draft?.detectedMeasurements?.length ?? 0) > 0) && (
            <div className="rounded-xl border border-[#A7F3D0] bg-[#ECFDF5] px-3.5 py-2.5 flex flex-wrap items-center gap-2 text-xs text-[#065F46]">
              <span className="font-bold inline-flex items-center gap-1">
                <Sparkles className="w-3.5 h-3.5 text-[#0F766E]" />
                AI Read from Photos:
              </span>
              {item.draft?.detectedScaleReading && (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-white border border-[#A7F3D0] font-mono text-[11px] font-semibold">
                  <Scale className="w-3 h-3 text-[#0F766E]" />
                  {item.draft.detectedScaleReading}
                </span>
              )}
              {(item.draft?.detectedMeasurements || []).map((m, idx) => (
                <span
                  key={idx}
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-white border border-[#A7F3D0] font-mono text-[11px]"
                >
                  <Ruler className="w-3 h-3 text-[#0F766E]" />
                  {m.label}: <strong>{m.value}</strong>
                </span>
              ))}
              {item.photos.some((p) => p.excludeFromPublish) && (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[#FFFBEB] border border-[#FDE68A] text-[#92400E] text-[11px] font-semibold">
                  {item.photos.filter((p) => p.excludeFromPublish).length} scale
                  photo auto-hidden on publish
                </span>
              )}
            </div>
          )}

          {/* Title + SKU */}
          <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
            <div className="md:col-span-3">
              <div className="flex items-center justify-between mb-1">
                <label className="text-[11px] font-semibold text-[#444B52]">
                  EBAY SEO TITLE (≤ 80 CHARS)
                </label>
                <span
                  className={`text-[11px] font-mono font-bold ${
                    item.title.length > 80 ? "text-[#B91C1C]" : "text-[#0F766E]"
                  }`}
                >
                  {item.title.length}/80
                </span>
              </div>
              <input
                type="text"
                maxLength={80}
                value={item.title}
                onChange={(e) =>
                  updateItem(item.id, (cur) => ({
                    ...cur,
                    title: e.target.value,
                  }))
                }
                className="w-full px-3 py-2 text-sm font-semibold rounded-lg border border-[#DDE2DF] focus:border-[#0F766E] focus:outline-none"
              />
            </div>
            <div>
              <label className="block text-[11px] font-semibold text-[#444B52] mb-1">
                CUSTOM SKU
              </label>
              <input
                type="text"
                value={item.sku}
                onChange={(e) =>
                  updateItem(item.id, (cur) => ({
                    ...cur,
                    sku: e.target.value,
                  }))
                }
                className="w-full px-3 py-2 text-xs font-mono font-semibold rounded-lg border border-[#DDE2DF] bg-[#FAFBF9]"
              />
            </div>
          </div>

          {/* Category + Condition + Brand */}
          <div className="grid grid-cols-1 md:grid-cols-12 gap-3">
            <div className="md:col-span-6 space-y-1.5">
              <label className="block text-[11px] font-semibold text-[#444B52]">
                EBAY LEAF CATEGORY
              </label>
              {item.categoryOptions.length > 0 && (
                <select
                  value={item.categoryId}
                  onChange={(e) => {
                    const hit = item.categoryOptions.find(
                      (c) => c.categoryId === e.target.value
                    );
                    updateItem(item.id, (cur) => ({
                      ...cur,
                      categoryId: e.target.value,
                      categoryPath: hit?.categoryPath || cur.categoryPath,
                    }));
                  }}
                  className="w-full px-2.5 py-2 text-xs rounded-lg border border-[#DDE2DF] bg-white cursor-pointer"
                >
                  {item.categoryOptions.map((c) => (
                    <option key={c.categoryId} value={c.categoryId}>
                      {c.categoryPath} (#{c.categoryId})
                    </option>
                  ))}
                </select>
              )}
              <div className="flex items-center gap-1.5">
                <input
                  type="text"
                  value={reviewCatQuery}
                  onChange={(e) => setReviewCatQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      handleSearchReviewCategory(item);
                    }
                  }}
                  placeholder="Search eBay category…"
                  className="flex-1 px-2.5 py-1.5 text-xs rounded-lg border border-[#DDE2DF] bg-[#FAFBF9]"
                />
                <button
                  type="button"
                  disabled={isSearchingReviewCat}
                  onClick={() => handleSearchReviewCategory(item)}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-[#DDE2DF] bg-white text-[11px] font-semibold hover:border-[#0F766E] cursor-pointer"
                >
                  {isSearchingReviewCat ? (
                    <Loader2 className="w-3 h-3 animate-spin" />
                  ) : (
                    <Search className="w-3 h-3" />
                  )}
                  Find
                </button>
              </div>
            </div>

            <div className="md:col-span-3">
              <label className="block text-[11px] font-semibold text-[#444B52] mb-1">
                CONDITION
              </label>
              <select
                value={item.conditionChoice}
                onChange={(e) =>
                  updateItem(item.id, (cur) => ({
                    ...cur,
                    conditionChoice: e.target.value as StudioConditionChoice,
                  }))
                }
                className="w-full px-2.5 py-2 text-xs font-semibold rounded-lg border border-[#DDE2DF] bg-white cursor-pointer"
              >
                <optgroup label="Clothing & Apparel">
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
                value={item.brand}
                onChange={(e) =>
                  updateItem(item.id, (cur) => ({
                    ...cur,
                    brand: e.target.value,
                  }))
                }
                className="w-full px-3 py-2 text-xs rounded-lg border border-[#DDE2DF]"
              />
            </div>
          </div>

          {/* Pricing + COGS + Weight + Box Dims */}
          <div className="grid grid-cols-2 sm:grid-cols-6 gap-2.5 p-3 rounded-xl bg-[#FAFBF9] border border-[#ECECE6]">
            <div>
              <label className="block text-[10px] font-semibold text-[#5C606B] mb-1">
                LIST PRICE ($)
              </label>
              <input
                type="number"
                step="0.01"
                value={item.price}
                onChange={(e) =>
                  updateItem(item.id, (cur) => ({
                    ...cur,
                    price: e.target.value,
                  }))
                }
                className="w-full px-2.5 py-1.5 text-sm font-mono font-bold text-[#0F766E] rounded-lg border border-[#DDE2DF] bg-white"
              />
              {item.draft && (
                <div className="text-[10px] font-mono text-[#7C858D] mt-0.5">
                  Comps ${item.draft.lowCompPrice.toFixed(0)}–$
                  {item.draft.highCompPrice.toFixed(0)}
                </div>
              )}
            </div>
            <div>
              <label className="block text-[10px] font-semibold text-[#5C606B] mb-1">
                COST / COGS ($)
              </label>
              <input
                type="number"
                step="0.01"
                value={item.cogs}
                onChange={(e) =>
                  updateItem(item.id, (cur) => ({
                    ...cur,
                    cogs: e.target.value,
                  }))
                }
                placeholder="0.00"
                className="w-full px-2.5 py-1.5 text-sm font-mono rounded-lg border border-[#DDE2DF] bg-white"
              />
            </div>
            <div>
              <label className="block text-[10px] font-semibold text-[#5C606B] mb-1">
                FLOOR ($)
              </label>
              <input
                type="number"
                step="0.01"
                value={item.floorPrice}
                onChange={(e) =>
                  updateItem(item.id, (cur) => ({
                    ...cur,
                    floorPrice: e.target.value,
                  }))
                }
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
                  value={item.weightLbs}
                  onChange={(e) =>
                    updateItem(item.id, (cur) => ({
                      ...cur,
                      weightLbs: e.target.value,
                    }))
                  }
                  title="Pounds"
                  className="w-1/2 px-2 py-1.5 text-xs font-mono rounded-lg border border-[#DDE2DF] bg-white"
                />
                <input
                  type="number"
                  min="0"
                  max="15"
                  value={item.weightOz}
                  onChange={(e) =>
                    updateItem(item.id, (cur) => ({
                      ...cur,
                      weightOz: e.target.value,
                    }))
                  }
                  title="Ounces"
                  className="w-1/2 px-2 py-1.5 text-xs font-mono rounded-lg border border-[#DDE2DF] bg-white"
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
                  value={item.lengthIn}
                  onChange={(e) =>
                    updateItem(item.id, (cur) => ({
                      ...cur,
                      lengthIn: e.target.value,
                    }))
                  }
                  className="w-1/3 px-2 py-1.5 text-xs font-mono rounded-lg border border-[#DDE2DF] bg-white"
                />
                <input
                  type="number"
                  min="1"
                  value={item.widthIn}
                  onChange={(e) =>
                    updateItem(item.id, (cur) => ({
                      ...cur,
                      widthIn: e.target.value,
                    }))
                  }
                  className="w-1/3 px-2 py-1.5 text-xs font-mono rounded-lg border border-[#DDE2DF] bg-white"
                />
                <input
                  type="number"
                  min="1"
                  value={item.heightIn}
                  onChange={(e) =>
                    updateItem(item.id, (cur) => ({
                      ...cur,
                      heightIn: e.target.value,
                    }))
                  }
                  className="w-1/3 px-2 py-1.5 text-xs font-mono rounded-lg border border-[#DDE2DF] bg-white"
                />
              </div>
            </div>
          </div>

          {/* Live Multi-Channel Net Profit Preview */}
          <LiveProfitPreview
            price={Number(item.price) || 0}
            cogs={Number(item.cogs) || 0}
            freeShipping={freeShipping}
            activeChannels={activeAllChannels}
            compact
          />

          {/* Item Specifics */}
          <div>
            <div className="flex items-center justify-between mb-1.5">
              <label className="text-[11px] font-semibold text-[#444B52]">
                EBAY ITEM SPECIFICS ({item.itemSpecifics.length})
              </label>
              <button
                type="button"
                onClick={() =>
                  updateItem(item.id, (cur) => ({
                    ...cur,
                    itemSpecifics: [...cur.itemSpecifics, { name: "", value: "" }],
                  }))
                }
                className="inline-flex items-center gap-1 text-[11px] font-semibold text-[#0F766E] hover:underline cursor-pointer"
              >
                <Plus className="w-3 h-3" />
                Add Specific
              </button>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
              {item.itemSpecifics.map((spec, idx) => {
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
                        updateItem(item.id, (cur) => ({
                          ...cur,
                          itemSpecifics: cur.itemSpecifics.map((s, i) =>
                            i === idx ? { ...s, name: e.target.value } : s
                          ),
                        }))
                      }
                      placeholder="Field"
                      className="w-[42%] px-1.5 py-1 text-[11px] font-semibold bg-white border border-[#E4E4DD] rounded"
                    />
                    <input
                      type="text"
                      value={spec.value}
                      onChange={(e) =>
                        updateItem(item.id, (cur) => ({
                          ...cur,
                          itemSpecifics: cur.itemSpecifics.map((s, i) =>
                            i === idx ? { ...s, value: e.target.value } : s
                          ),
                        }))
                      }
                      placeholder={isMissingVal ? "Required" : "Value"}
                      className={`flex-1 px-1.5 py-1 text-[11px] bg-white border rounded ${
                        isMissingVal
                          ? "border-[#F59E0B] placeholder:text-[#D97706]"
                          : "border-[#E4E4DD]"
                      }`}
                    />
                    <button
                      type="button"
                      onClick={() =>
                        updateItem(item.id, (cur) => ({
                          ...cur,
                          itemSpecifics: cur.itemSpecifics.filter(
                            (_, i) => i !== idx
                          ),
                        }))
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

          {/* Description */}
          <div>
            <label className="block text-[11px] font-semibold text-[#444B52] mb-1">
              DESCRIPTION
            </label>
            <textarea
              rows={5}
              value={item.descriptionPlain}
              onChange={(e) =>
                updateItem(item.id, (cur) => ({
                  ...cur,
                  descriptionPlain: e.target.value,
                }))
              }
              className="w-full px-3 py-2 text-xs rounded-lg border border-[#DDE2DF] leading-relaxed"
            />
          </div>

          {/* Bottom Publish Everywhere Bar */}
          <div className="pt-3 border-t border-[#ECECE6] flex flex-wrap items-center justify-between gap-3">
            {publishChannelsBar}
            <button
              type="button"
              disabled={
                item.status === "publishing" || item.status === "published"
              }
              onClick={handlePublishAndNext}
              className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-[#0F766E] hover:bg-[#0B5B55] text-white text-sm font-bold disabled:opacity-50 shadow-sm cursor-pointer"
            >
              {item.status === "publishing" ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <Rocket className="w-4 h-4" />
              )}
              <span>
                {item.status === "publishing"
                  ? "Publishing…"
                  : item.status === "published"
                    ? "Published ✓"
                    : publishCtaLabel}
              </span>
            </button>
          </div>
        </section>

        {ghostModal && ghostModal.itemId === item.id && (
          <GhostMannequinModal
            originalDataUrl={ghostModal.originalDataUrl}
            generatedDataUrl={ghostModal.generatedDataUrl}
            isLoading={ghostModal.isLoading}
            errorMessage={ghostModal.errorMessage}
            modelUsed={ghostModal.modelUsed}
            onKeepAsCover={(dataUrl) => {
              updateItem(item.id, (cur) => ({
                ...cur,
                photos: [
                  {
                    id: `ghost-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                    name: `ghost-cover-${cur.photos[0]?.name || "photo.jpg"}`,
                    dataUrl,
                    hostedUrl: null,
                  },
                  ...cur.photos,
                ].slice(0, MAX_PHOTOS_PER_ITEM),
              }));
              setGhostModal(null);
            }}
            onReplacePhoto={(dataUrl) => {
              updateItem(item.id, (cur) => ({
                ...cur,
                photos: cur.photos.map((p, idx) =>
                  idx === 0 ? { ...p, dataUrl, hostedUrl: null } : p
                ),
              }));
              setGhostModal(null);
            }}
            onRegenerate={() => handleRunBatchGhostMannequin(item)}
            onClose={() => setGhostModal(null)}
          />
        )}
      </div>
    );
  }

  // ───────────────────────────────────────────────────────────────────────────
  // MAIN BATCH OVERVIEW (Step 1 Bulk Drop + Step 2 Parallel AI + Step 3 Queue)
  // ───────────────────────────────────────────────────────────────────────────
  return (
    <div className="space-y-4">
      {/* Batch SKU Defaults & Publish Everywhere Channels */}
      <section className="bg-white border border-[#E4E4DD] rounded-xl p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Layers className="w-4 h-4 text-[#0F766E]" />
            <h3 className="text-sm font-bold text-[#14151A]">
              Batch Parallel Studio
            </h3>
            <span className="px-2 py-0.5 rounded-full text-[10px] font-mono font-semibold bg-[#ECFDF5] text-[#0F766E] border border-[#A7F3D0]">
              {isLiveMode ? "3X PARALLEL AI · LIVE PUBLISH" : "DEMO MODE"}
            </span>
          </div>
          <label className="inline-flex items-center gap-1.5 text-xs text-[#444B52] cursor-pointer select-none">
            <input
              type="checkbox"
              checked={includeMeasurementsInDesc}
              onChange={(e) => setIncludeMeasurementsInDesc(e.target.checked)}
              className="accent-[#0F766E] rounded"
            />
            <Ruler className="w-3.5 h-3.5 text-[#0F766E]" />
            <span>Auto-read scales &amp; include tape measurements in description</span>
          </label>
        </div>

        {/* SKU Sequence Prefix */}
        <div className="grid grid-cols-2 sm:grid-cols-6 gap-2">
          <div>
            <label className="block text-[10px] font-semibold text-[#5C606B] mb-1">
              SOURCE / LOT
            </label>
            <input
              type="text"
              value={skuSource}
              onChange={(e) => onChangeSkuSource(e.target.value)}
              placeholder="SA730"
              className="w-full px-2.5 py-1.5 text-xs font-mono rounded-lg border border-[#DDE2DF] bg-[#FAFBF9]"
            />
          </div>
          <div>
            <label className="block text-[10px] font-semibold text-[#5C606B] mb-1">
              DATE
            </label>
            <input
              type="text"
              value={skuDate}
              onChange={(e) => onChangeSkuDate(e.target.value)}
              className="w-full px-2.5 py-1.5 text-xs font-mono rounded-lg border border-[#DDE2DF] bg-[#FAFBF9]"
            />
          </div>
          <div>
            <label className="block text-[10px] font-semibold text-[#5C606B] mb-1">
              LOCATION
            </label>
            <select
              value={locKind}
              onChange={(e) => onChangeLocKind(e.target.value as BatchLocationKind)}
              className="w-full px-2 py-1.5 text-xs rounded-lg border border-[#DDE2DF] bg-white"
            >
              <option value="Shelf">Shelf</option>
              <option value="Garage">Garage</option>
              <option value="Closet">Closet</option>
              <option value="Rack">Rack</option>
              <option value="Clothes">Clothes</option>
            </select>
          </div>
          <div>
            <label className="block text-[10px] font-semibold text-[#5C606B] mb-1">
              BIN / CODE
            </label>
            <input
              type="text"
              value={locCode}
              onChange={(e) => onChangeLocCode(e.target.value)}
              placeholder="N"
              className="w-full px-2.5 py-1.5 text-xs font-mono uppercase rounded-lg border border-[#DDE2DF] bg-[#FAFBF9]"
            />
          </div>
          <div>
            <label className="block text-[10px] font-semibold text-[#5C606B] mb-1">
              NEXT ITEM #
            </label>
            <input
              type="text"
              value={itemNum}
              onChange={(e) => onChangeItemNum(e.target.value)}
              placeholder="19201"
              className="w-full px-2.5 py-1.5 text-xs font-mono font-bold text-[#0F766E] rounded-lg border border-[#A7F3D0] bg-[#ECFDF5]"
            />
          </div>
          <div>
            <label className="block text-[10px] font-semibold text-[#5C606B] mb-1">
              DEFAULT COGS ($)
            </label>
            <input
              type="number"
              step="0.01"
              value={defaultCogs}
              onChange={(e) => setDefaultCogs(e.target.value)}
              placeholder="0.00"
              className="w-full px-2.5 py-1.5 text-xs font-mono rounded-lg border border-[#DDE2DF] bg-[#FAFBF9]"
            />
          </div>
        </div>

        {/* Publish Everywhere toggles + Shipping default */}
        <div className="pt-2 border-t border-[#F1F1EC] flex flex-wrap items-center justify-between gap-2">
          {publishChannelsBar}
          <label className="inline-flex items-center gap-1.5 text-[11px] font-medium text-[#5C606B] cursor-pointer">
            <input
              type="checkbox"
              checked={freeShipping}
              onChange={(e) => setFreeShipping(e.target.checked)}
              className="accent-[#0F766E] rounded"
            />
            <span>eBay Free Shipping</span>
          </label>
        </div>
      </section>

      {/* Banners */}
      {batchBanner && (
        <div className="bg-[#ECFDF5] border border-[#A7F3D0] text-[#065F46] rounded-xl px-4 py-2.5 text-xs flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            {isRunningBatchAi || isBulkPublishing ? (
              <Loader2 className="w-4 h-4 animate-spin text-[#0F766E] shrink-0" />
            ) : (
              <CheckCircle2 className="w-4 h-4 text-[#0F766E] shrink-0" />
            )}
            <span>{batchBanner}</span>
          </div>
          <button
            type="button"
            onClick={() => setBatchBanner(null)}
            className="p-1 hover:bg-[#D1FAE5] rounded cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}
      {batchError && (
        <div className="bg-[#FEF2F2] border border-[#FECACA] text-[#991B1B] rounded-xl px-4 py-2.5 text-xs">
          {batchError}
        </div>
      )}

      {/* STEP 1: Bulk Photo Drop & Rapid SKU Grouping Tray */}
      <section className="bg-white border border-[#E4E4DD] rounded-xl p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h4 className="text-xs font-bold uppercase tracking-wide text-[#14151A]">
              1. Bulk Photo Drop &amp; Rapid SKU Assignment
            </h4>
            <p className="text-[11px] text-[#5C606B]">
              Drop photos for 5–50 items at once (include scale &amp; tape-measure shots!), then click photos to group into SKUs or auto-split every N photos.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <input
              ref={trayInputRef}
              type="file"
              accept="image/*"
              multiple
              className="hidden"
              onChange={(e) => {
                if (e.target.files) void handleAddTrayFiles(e.target.files);
                e.target.value = "";
              }}
            />
            <button
              type="button"
              onClick={() => trayInputRef.current?.click()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#14151A] hover:bg-[#2A2C36] text-white text-xs font-semibold cursor-pointer"
            >
              <Upload className="w-3.5 h-3.5" />
              Drop / Select Bulk Photos
            </button>
            <button
              type="button"
              onClick={handleAddEmptyItem}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-[#DDE2DF] bg-white hover:bg-[#FAFBF9] text-xs font-semibold text-[#14151A] cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              Empty SKU Card
            </button>
          </div>
        </div>

        <div
          onDragOver={(e) => {
            e.preventDefault();
            setIsDraggingTray(true);
          }}
          onDragLeave={() => setIsDraggingTray(false)}
          onDrop={(e) => {
            e.preventDefault();
            setIsDraggingTray(false);
            if (e.dataTransfer.files?.length) {
              void handleAddTrayFiles(e.dataTransfer.files);
            }
          }}
          className={`rounded-xl border-2 border-dashed p-3.5 transition ${
            isDraggingTray
              ? "border-[#0F766E] bg-[#ECFDF5]"
              : "border-[#DCE1DE] bg-[#FAFBF9]"
          }`}
        >
          {loadingTrayCount ? (
            <div className="py-6 flex items-center justify-center gap-2 text-xs font-semibold text-[#0F766E]">
              <Loader2 className="w-4 h-4 animate-spin" />
              <span>{loadingTrayCount}</span>
            </div>
          ) : trayPhotos.length === 0 ? (
            <button
              type="button"
              onClick={() => trayInputRef.current?.click()}
              className="w-full py-5 flex flex-col items-center justify-center gap-1.5 text-xs text-[#5C606B] hover:text-[#0F766E] cursor-pointer"
            >
              <ImagePlus className="w-6 h-6 text-[#0F766E]" />
              <span className="font-semibold text-[#14151A]">
                Drag &amp; drop photos for multiple items here (or click to browse)
              </span>
              <span className="text-[11px] text-[#7C858D]">
                Next auto-SKU:{" "}
                <code className="font-mono font-bold text-[#0F766E]">
                  {buildBatchSku({
                    source: skuSource,
                    dateStr: skuDate,
                    locKind,
                    locCode,
                    itemNum,
                  })}
                </code>
              </span>
            </button>
          ) : (
            <div className="space-y-3">
              {/* Rapid SKU Grouping Toolbar */}
              <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-[#E8ECEA]">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-xs font-bold text-[#14151A]">
                    Unassigned Tray ({trayPhotos.length})
                  </span>
                  <button
                    type="button"
                    disabled={selectedTrayIds.length === 0}
                    onClick={() => groupPhotosIntoNextSku(selectedTrayIds)}
                    className="inline-flex items-center gap-1 px-3 py-1 rounded-lg bg-[#0F766E] hover:bg-[#0B5B55] text-white text-xs font-bold disabled:opacity-40 cursor-pointer"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    Group Selected ({selectedTrayIds.length}) → Next SKU
                  </button>
                  {[4, 6].map((n) => (
                    <button
                      key={n}
                      type="button"
                      onClick={() =>
                        groupPhotosIntoNextSku(
                          trayPhotos.slice(0, n).map((p) => p.id)
                        )
                      }
                      className="px-2 py-1 rounded-lg border border-[#A7F3D0] bg-[#ECFDF5] hover:bg-[#D1FAE5] text-[11px] font-semibold text-[#0F766E] cursor-pointer"
                    >
                      First {Math.min(n, trayPhotos.length)} → SKU
                    </button>
                  ))}
                  {selectedTrayIds.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setSelectedTrayIds([])}
                      className="px-2 py-1 rounded-lg text-[11px] font-medium text-[#5C606B] hover:text-[#14151A] cursor-pointer"
                    >
                      Clear selection
                    </button>
                  )}
                </div>

                <div className="flex items-center gap-1.5">
                  <span className="text-[11px] text-[#5C606B]">Auto-split every</span>
                  <input
                    type="number"
                    min="1"
                    max="24"
                    value={autoSplitSize}
                    onChange={(e) => setAutoSplitSize(e.target.value)}
                    className="w-12 px-1.5 py-1 text-xs font-mono text-center rounded border border-[#DDE2DF] bg-white"
                  />
                  <button
                    type="button"
                    onClick={handleAutoSplitTray}
                    className="px-2.5 py-1 rounded-lg border border-[#BFDBFE] bg-[#EFF6FF] hover:bg-[#DBEAFE] text-[11px] font-semibold text-[#1D4ED8] cursor-pointer"
                  >
                    Split All ({Math.ceil(trayPhotos.length / Math.max(1, Number(autoSplitSize) || 5))} SKUs)
                  </button>
                </div>
              </div>

              {/* Clickable photo grid */}
              <div className="flex flex-wrap gap-2">
                {trayPhotos.map((p) => {
                  const selOrder = selectedTrayIds.indexOf(p.id);
                  const isSelected = selOrder !== -1;
                  return (
                    <div
                      key={p.id}
                      onClick={() => toggleSelectTrayPhoto(p.id)}
                      className={`relative w-20 h-20 rounded-lg overflow-hidden border-2 cursor-pointer transition group ${
                        isSelected
                          ? "border-[#0F766E] ring-2 ring-[#0F766E]/30 scale-[0.98]"
                          : "border-[#DCE1DE] hover:border-[#0F766E]/60"
                      }`}
                    >
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img
                        src={p.dataUrl}
                        alt={p.name}
                        className="w-full h-full object-cover"
                      />
                      {isSelected && (
                        <span className="absolute top-1 left-1 w-5 h-5 rounded-full bg-[#0F766E] text-white text-[10px] font-mono font-bold flex items-center justify-center shadow">
                          {selOrder + 1}
                        </span>
                      )}
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setTrayPhotos((prev) =>
                            prev.filter((x) => x.id !== p.id)
                          );
                          setSelectedTrayIds((prev) =>
                            prev.filter((id) => id !== p.id)
                          );
                        }}
                        className="absolute top-1 right-1 p-0.5 rounded bg-black/65 text-white opacity-0 group-hover:opacity-100 transition cursor-pointer"
                        title="Remove from tray"
                      >
                        <X className="w-3 h-3" />
                      </button>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      </section>

      {/* STEP 2 & 3: Batch Queue, Parallel AI Generation & Batch Totals */}
      {items.length > 0 && (
        <section className="bg-white border border-[#E4E4DD] rounded-xl p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-[#ECECE6]">
            <div>
              <h4 className="text-xs font-bold uppercase tracking-wide text-[#14151A]">
                2. Parallel AI Drafts &amp; Publish Queue ({batchStats.total} items)
              </h4>
              <div className="flex flex-wrap items-center gap-2 mt-1 text-[11px] font-mono text-[#5C606B]">
                <span>Pending: {batchStats.pending}</span>
                <span>·</span>
                <span className="text-[#0F766E] font-semibold">
                  Ready: {batchStats.ready}
                </span>
                <span>·</span>
                <span className="text-[#1D4ED8] font-semibold">
                  Published: {batchStats.published}
                </span>
                {batchStats.totalValue > 0 && (
                  <>
                    <span>·</span>
                    <span className="font-bold text-[#14151A]">
                      Batch Value: ${batchStats.totalValue.toFixed(2)} (Avg $
                      {batchStats.avgValue.toFixed(2)})
                    </span>
                  </>
                )}
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {batchStats.pending > 0 && (
                <button
                  type="button"
                  disabled={isRunningBatchAi || isBulkPublishing}
                  onClick={handleGenerateAllParallel}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-[#14151A] hover:bg-[#2A2C36] text-white text-xs font-bold disabled:opacity-50 cursor-pointer shadow-xs"
                >
                  {isRunningBatchAi ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Sparkles className="w-3.5 h-3.5 text-[#FDE047]" />
                  )}
                  <span>
                    {isRunningBatchAi
                      ? "Generating in Parallel…"
                      : `Generate All Pending (${batchStats.pending})`}
                  </span>
                </button>
              )}

              {batchStats.ready > 0 && (
                <>
                  <button
                    type="button"
                    disabled={isBulkPublishing}
                    onClick={() => {
                      const firstReady = items.find((i) => i.status === "ready");
                      if (firstReady) setReviewItemId(firstReady.id);
                    }}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg border border-[#0F766E] bg-[#ECFDF5] hover:bg-[#D1FAE5] text-[#0F766E] text-xs font-bold cursor-pointer"
                  >
                    <Zap className="w-3.5 h-3.5" />
                    <span>Review Queue ({batchStats.ready})</span>
                  </button>

                  <button
                    type="button"
                    disabled={isBulkPublishing || isRunningBatchAi}
                    onClick={handleBulkPublishReady}
                    className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-[#0F766E] hover:bg-[#0B5B55] text-white text-xs font-bold disabled:opacity-50 cursor-pointer shadow-xs"
                  >
                    {isBulkPublishing ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Rocket className="w-3.5 h-3.5" />
                    )}
                    <span>
                      Publish All Ready Everywhere ({batchStats.ready})
                    </span>
                  </button>
                </>
              )}
            </div>
          </div>

          {/* Batch Item Cards */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {items.map((item) => {
              const hasScale = Boolean(item.draft?.detectedScaleReading);
              const measureCount = item.draft?.detectedMeasurements?.length ?? 0;
              return (
                <div
                  key={item.id}
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={(e) => {
                    e.preventDefault();
                    if (e.dataTransfer.files?.length) {
                      void handleAddPhotosToItem(item.id, e.dataTransfer.files);
                    }
                  }}
                  className={`rounded-xl border p-3 flex gap-3 transition ${
                    item.status === "published"
                      ? "bg-[#F0FDF9] border-[#A7F3D0]"
                      : item.status === "error"
                        ? "bg-[#FEF2F2] border-[#FECACA]"
                        : item.status === "ready"
                          ? "bg-white border-[#0F766E]/40"
                          : "bg-[#FAFBF9] border-[#E4E4DD]"
                  }`}
                >
                  {/* Thumbnail */}
                  <div className="relative w-20 h-20 rounded-lg overflow-hidden border border-[#DCE1DE] bg-white shrink-0 flex items-center justify-center">
                    {item.photos[0] ? (
                      <>
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img
                          src={item.photos[0].dataUrl}
                          alt={item.sku}
                          className="w-full h-full object-cover"
                        />
                        <span className="absolute bottom-1 right-1 px-1 py-0.2 rounded bg-black/70 text-white text-[9px] font-mono">
                          {item.photos.length} 📷
                        </span>
                      </>
                    ) : (
                      <label className="w-full h-full flex flex-col items-center justify-center text-[10px] text-[#7C858D] hover:text-[#0F766E] cursor-pointer">
                        <ImagePlus className="w-5 h-5 mb-0.5" />
                        <span>Add</span>
                        <input
                          type="file"
                          accept="image/*"
                          multiple
                          className="hidden"
                          onChange={(e) => {
                            if (e.target.files) {
                              void handleAddPhotosToItem(item.id, e.target.files);
                            }
                            e.target.value = "";
                          }}
                        />
                      </label>
                    )}
                  </div>

                  {/* Card Body */}
                  <div className="min-w-0 flex-1 space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <code className="text-[11px] font-mono font-bold text-[#14151A] truncate">
                          {item.sku}
                        </code>
                        <span
                          className={`px-1.5 py-0.5 rounded-full text-[9px] font-bold uppercase shrink-0 ${
                            item.status === "published"
                              ? "bg-[#0F766E] text-white"
                              : item.status === "ready"
                                ? "bg-[#ECFDF5] text-[#0F766E] border border-[#A7F3D0]"
                                : item.status === "generating" ||
                                    item.status === "publishing"
                                  ? "bg-[#EFF6FF] text-[#1D4ED8] border border-[#BFDBFE]"
                                  : item.status === "error"
                                    ? "bg-[#FEE2E2] text-[#B91C1C]"
                                    : "bg-[#F1F1EC] text-[#5C606B]"
                          }`}
                        >
                          {item.status === "generating"
                            ? "AI Working…"
                            : item.status === "publishing"
                              ? "Publishing…"
                              : item.status}
                        </span>
                      </div>

                      <button
                        type="button"
                        onClick={() =>
                          setItems((prev) => prev.filter((x) => x.id !== item.id))
                        }
                        className="p-0.5 text-[#9CA3AF] hover:text-[#B91C1C] cursor-pointer shrink-0"
                        title="Remove from batch"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>

                    {item.status === "pending" || item.status === "generating" ? (
                      <div className="grid grid-cols-3 gap-1.5">
                        <input
                          type="text"
                          value={item.hint}
                          onChange={(e) =>
                            updateItem(item.id, (cur) => ({
                              ...cur,
                              hint: e.target.value,
                            }))
                          }
                          placeholder="Optional hint (brand/flaws)"
                          className="col-span-2 px-2 py-1 text-[11px] rounded border border-[#DDE2DF] bg-white"
                        />
                        <input
                          type="number"
                          step="0.01"
                          value={item.cogs}
                          onChange={(e) =>
                            updateItem(item.id, (cur) => ({
                              ...cur,
                              cogs: e.target.value,
                            }))
                          }
                          placeholder="COGS $"
                          className="px-2 py-1 text-[11px] font-mono rounded border border-[#DDE2DF] bg-white"
                        />
                      </div>
                    ) : (
                      <>
                        <div className="text-xs font-semibold text-[#14151A] line-clamp-1">
                          {item.title || item.hint || "Untitled item"}
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5 text-[11px] font-mono">
                          {Number(item.price) > 0 && (
                            <span className="font-bold text-[#0F766E]">
                              ${Number(item.price).toFixed(2)}
                            </span>
                          )}
                          <span className="text-[#5C606B]">
                            {item.weightLbs}lb {item.weightOz}oz
                          </span>
                          {hasScale && (
                            <span
                              title={item.draft?.detectedScaleReading || ""}
                              className="inline-flex items-center gap-0.5 px-1.5 py-0.2 rounded bg-[#ECFDF5] text-[#047857] border border-[#A7F3D0] text-[10px]"
                            >
                              <Scale className="w-2.5 h-2.5" />
                              Scale
                            </span>
                          )}
                          {measureCount > 0 && (
                            <span className="inline-flex items-center gap-0.5 px-1.5 py-0.2 rounded bg-[#EFF6FF] text-[#1D4ED8] border border-[#BFDBFE] text-[10px]">
                              <Ruler className="w-2.5 h-2.5" />
                              {measureCount} meas.
                            </span>
                          )}
                        </div>
                      </>
                    )}

                    {item.errorMessage && (
                      <div className="text-[11px] text-[#B91C1C] line-clamp-2">
                        {item.errorMessage}
                      </div>
                    )}

                    {/* Per-card actions */}
                    <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                      {(item.status === "pending" || item.status === "error") && (
                        <button
                          type="button"
                          disabled={isRunningBatchAi}
                          onClick={() => void generateSingleItem(item)}
                          className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-[#14151A] text-white text-[10px] font-semibold hover:bg-[#2A2C36] disabled:opacity-50 cursor-pointer"
                        >
                          <RefreshCw className="w-2.5 h-2.5" />
                          {item.status === "error" ? "Retry AI" : "Draft AI"}
                        </button>
                      )}
                      {(item.status === "ready" || item.status === "error") &&
                        item.draft && (
                          <>
                            <button
                              type="button"
                              onClick={() => setReviewItemId(item.id)}
                              className="px-2 py-1 rounded-md border border-[#DDE2DF] bg-white hover:border-[#0F766E] text-[10px] font-semibold text-[#14151A] cursor-pointer"
                            >
                              Review &amp; Edit
                            </button>
                            <button
                              type="button"
                              disabled={isBulkPublishing}
                              onClick={() => void publishSingleItem(item)}
                              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-[#0F766E] hover:bg-[#0B5B55] text-white text-[10px] font-bold cursor-pointer"
                            >
                              <Rocket className="w-2.5 h-2.5" />
                              Publish Everywhere
                            </button>
                          </>
                        )}
                      {item.status === "published" && (
                        <div className="flex flex-wrap items-center gap-1.5 text-[10px] font-semibold text-[#0F766E]">
                          {item.ebayUrl && (
                            <a
                              href={item.ebayUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center gap-0.5 underline"
                            >
                              Live on eBay
                              <ExternalLink className="w-2.5 h-2.5" />
                            </a>
                          )}
                          {(item.queuedCrossLists || []).length > 0 && (
                            <span className="text-[#5C606B] font-mono">
                              + {item.queuedCrossLists!.map((c) => c.toUpperCase()).join(", ")}
                            </span>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}
    </div>
  );
}
