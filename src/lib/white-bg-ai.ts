"use client";

/**
 * Multi-tier Studio White Background engine for Listing Studio.
 *
 * Tier 1 (Primary — Server Studio AI via `/api/ai/remove-bg`):
 *   - Uses dedicated matting APIs (PhotoRoom / Remove.bg / Bria RMBG 2.0) if configured,
 *     otherwise uses Gemini native image editing (`gemini-3.1-flash-image` fallback chain)
 *     via the project's existing `GEMINI_API_KEY`.
 *   - Handles low-contrast flat-lays (gray shirt on gray carpet, dark jeans, lace) and
 *     remote `https://` photos (e.g. recovered eBay drafts) without browser CORS crashes.
 *
 * Tier 2 (Automatic Fallback — Upgraded Client-Side Neural Cutout):
 *   - Uses `@imgly/background-removal` upgraded to full-precision `isnet` (FP32) with
 *     WebGPU acceleration (`device: "gpu"`) -> CPU WASM -> `isnet_fp16` fallback.
 *   - Runs alpha-channel sanity validation (rejects broken cutouts that erased the item
 *     or left the full background intact) and gentle alpha matte cleanup.
 */

export type BgRemovalEngineMode = "auto" | "studio_ai" | "local_isnet";

export interface BgRemovalResult {
  dataUrl: string;
  engine: "studio_ai" | "local_isnet";
  engineLabel: string;
  isTransparent: boolean;
}

const MAX_UPLOAD_DATA_URL_CHARS = 2_800_000;

function dataUrlToBlob(dataUrl: string): Blob {
  const commaIdx = dataUrl.indexOf(",");
  if (commaIdx === -1) {
    throw new Error("Invalid image data URL");
  }
  const header = dataUrl.slice(0, commaIdx);
  const b64 = dataUrl.slice(commaIdx + 1);
  const mimeMatch = header.match(/data:([^;]+);base64/i);
  const mime = mimeMatch?.[1] || "image/jpeg";
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mime });
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error("Could not read cutout image"));
    reader.readAsDataURL(blob);
  });
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    if (/^https?:\/\//i.test(src)) {
      img.crossOrigin = "anonymous";
    }
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Could not decode image"));
    img.src = src;
  });
}

/**
 * Resizes data URLs down to <= 1280px JPEG 0.85 before sending to `/api/ai/remove-bg`
 * to minimize Vercel Fast Origin Transfer while preserving full crispness for Gemini Image (~1K output).
 */
async function ensureUploadSizedDataUrl(dataUrl: string): Promise<string> {
  const img = await loadImage(dataUrl);
  const maxDim = 1280;
  let w = img.naturalWidth || img.width;
  let h = img.naturalHeight || img.height;
  if (w <= maxDim && h <= maxDim && dataUrl.length <= 350_000) {
    return dataUrl;
  }
  if (w > maxDim || h > maxDim) {
    const ratio = Math.min(maxDim / w, maxDim / h);
    w = Math.max(1, Math.round(w * ratio));
    h = Math.max(1, Math.round(h * ratio));
  }
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) return dataUrl;
  ctx.fillStyle = "#FFFFFF";
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(img, 0, 0, w, h);
  const compact = canvas.toDataURL("image/jpeg", 0.85);
  return compact.length <= MAX_UPLOAD_DATA_URL_CHARS
    ? compact
    : canvas.toDataURL("image/jpeg", 0.78);
}

/**
 * Loads either a `data:` URL or remote `https://` URL into a Blob for local IS-Net inference,
 * falling back to our server proxy when browser CORS blocks remote image downloads.
 */
async function resolveSourceToBlob(
  sourceUrl: string,
  prefetchedDataUrl?: string
): Promise<Blob> {
  const effective = prefetchedDataUrl || sourceUrl;
  if (effective.startsWith("data:")) {
    return dataUrlToBlob(effective);
  }

  if (/^https?:\/\//i.test(effective)) {
    // Try direct browser fetch first (works for CORS-enabled Supabase storage)
    try {
      const directRes = await fetch(effective, { mode: "cors" });
      if (directRes.ok) {
        const blob = await directRes.blob();
        if (blob.size > 100) return blob;
      }
    } catch {
      // Fall through to server proxy for CORS-restricted eBay/external images
    }

    const proxyRes = await fetch("/api/ai/remove-bg", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ imageUrl: effective, proxyOnly: true }),
    });
    if (!proxyRes.ok) {
      throw new Error("Could not load remote photo for background removal");
    }
    const proxyJson = (await proxyRes.json()) as { dataUrl?: string };
    if (!proxyJson.dataUrl) {
      throw new Error("Remote photo proxy returned empty data");
    }
    return dataUrlToBlob(proxyJson.dataUrl);
  }

  throw new Error("Unsupported image source format");
}

/**
 * Validates that a local neural cutout actually separated foreground vs background
 * and gently tightens alpha fringes to eliminate stray carpet haze without altering
 * true garment/product colors.
 */
async function refineAndValidateCutout(blob: Blob): Promise<string> {
  const rawDataUrl = await blobToDataUrl(blob);
  const img = await loadImage(rawDataUrl);
  const w = img.naturalWidth || img.width;
  const h = img.naturalHeight || img.height;
  if (w < 8 || h < 8) {
    throw new Error("Cutout image dimensions were invalid");
  }

  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return rawDataUrl;

  ctx.drawImage(img, 0, 0);
  const imageData = ctx.getImageData(0, 0, w, h);
  const data = imageData.data;
  const totalPixels = w * h;

  let opaqueCount = 0;
  for (let i = 3; i < data.length; i += 4) {
    const a = data[i];
    if (a < 16) {
      data[i] = 0;
    } else if (a > 240) {
      data[i] = 255;
      opaqueCount++;
    } else {
      // Gentle gamma tightening on semi-transparent fringes trims faint carpet wisps
      const norm = (a - 16) / (240 - 16);
      const refined = Math.round(Math.pow(norm, 1.15) * 255);
      data[i] = refined;
      if (refined > 40) opaqueCount++;
    }
  }

  const foregroundRatio = opaqueCount / totalPixels;
  if (foregroundRatio < 0.025) {
    throw new Error("Local AI cutout erased too much of the item");
  }
  if (foregroundRatio > 0.965) {
    throw new Error("Local AI cutout could not separate the background");
  }

  ctx.putImageData(imageData, 0, 0);
  return canvas.toDataURL("image/png");
}

/**
 * Tier 1: Calls `/api/ai/remove-bg` (Studio AI via Gemini native image editing or
 * optional PhotoRoom / Remove.bg / Bria RMBG 2.0).
 */
async function runServerStudioBgRemoval(
  sourceUrl: string,
  onProgress?: (label: string) => void
): Promise<{ result?: BgRemovalResult; error?: string; proxiedDataUrl?: string }> {
  onProgress?.("Removing background (Studio AI)…");
  const isRemote = /^https?:\/\//i.test(sourceUrl);
  const payload = isRemote
    ? { imageUrl: sourceUrl }
    : { imageDataUrl: await ensureUploadSizedDataUrl(sourceUrl) };

  const controller = new AbortController();
  const timeoutId = window.setTimeout(() => controller.abort(), 38_000);

  try {
    const res = await fetch("/api/ai/remove-bg", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    const json = (await res.json().catch(() => ({}))) as {
      dataUrl?: string;
      engine?: string;
      engineLabel?: string;
      isTransparent?: boolean;
      error?: string;
      proxiedDataUrl?: string;
    };

    if (res.ok && json.dataUrl) {
      return {
        result: {
          dataUrl: json.dataUrl,
          engine: "studio_ai",
          engineLabel: json.engineLabel || "Studio AI",
          isTransparent: Boolean(json.isTransparent),
        },
      };
    }

    return {
      error: json.error || `Studio AI returned HTTP ${res.status}`,
      proxiedDataUrl: json.proxiedDataUrl,
    };
  } catch (err) {
    const msg =
      err instanceof Error
        ? err.name === "AbortError"
          ? "Studio AI timed out"
          : err.message
        : String(err);
    return { error: msg };
  } finally {
    window.clearTimeout(timeoutId);
  }
}

/**
 * Tier 2: Upgraded local neural segmentation using `@imgly/background-removal`
 * with full-precision `isnet` (FP32) + WebGPU -> CPU -> `isnet_fp16` fallback
 * and alpha matte sanity validation.
 */
async function runLocalIsnetCutout(
  sourceUrl: string,
  onProgress?: (label: string) => void,
  prefetchedDataUrl?: string
): Promise<BgRemovalResult> {
  onProgress?.("Loading local AI model…");
  const [{ removeBackground }, inputBlob] = await Promise.all([
    import("@imgly/background-removal"),
    resolveSourceToBlob(sourceUrl, prefetchedDataUrl),
  ]);

  const hasWebGpu =
    typeof navigator !== "undefined" &&
    "gpu" in navigator &&
    Boolean((navigator as Navigator & { gpu?: unknown }).gpu);

  const attempts: Array<{
    model: "isnet" | "isnet_fp16";
    device: "gpu" | "cpu";
    label: string;
  }> = [
    ...(hasWebGpu
      ? [
          {
            model: "isnet" as const,
            device: "gpu" as const,
            label: "Local AI (WebGPU)",
          },
        ]
      : []),
    { model: "isnet", device: "cpu", label: "Local AI (HD)" },
    { model: "isnet_fp16", device: "cpu", label: "Local AI" },
  ];

  const attemptErrors: string[] = [];

  for (const attempt of attempts) {
    try {
      const resultBlob = await removeBackground(inputBlob, {
        model: attempt.model,
        device: attempt.device,
        output: {
          format: "image/png",
          quality: 1,
        },
        progress: (key: string, current: number, total: number) => {
          if (!onProgress) return;
          if (key.startsWith("fetch:")) {
            const pct =
              total > 0 ? Math.min(99, Math.round((current / total) * 100)) : 0;
            onProgress(
              pct > 0
                ? `Loading ${attempt.label}… ${pct}%`
                : `Loading ${attempt.label}…`
            );
          } else if (key.startsWith("compute:")) {
            onProgress(`Removing background (${attempt.label})…`);
          }
        },
      });

      onProgress?.("Validating edges…");
      const refinedDataUrl = await refineAndValidateCutout(resultBlob);
      return {
        dataUrl: refinedDataUrl,
        engine: "local_isnet",
        engineLabel: attempt.label,
        isTransparent: true,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      attemptErrors.push(`${attempt.model}/${attempt.device}: ${msg}`);
    }
  }

  throw new Error(
    attemptErrors[0] || "Local AI background removal could not isolate subject"
  );
}

/**
 * Smart multi-tier background removal with automatic fallback.
 *
 * - `"auto"` (default): Runs Tier 1 Studio AI first, automatically falling back to
 *   Tier 2 Local IS-Net FP32 if Studio AI is unavailable or times out.
 * - `"studio_ai"`: Forces Tier 1 Server Studio AI.
 * - `"local_isnet"`: Forces Tier 2 Local IS-Net FP32 pixel-exact cutout.
 */
export async function removeBackgroundSmart(
  sourceUrl: string,
  options?: {
    mode?: BgRemovalEngineMode;
    onProgress?: (label: string) => void;
  }
): Promise<BgRemovalResult> {
  const mode = options?.mode ?? "auto";
  const onProgress = options?.onProgress;

  if (mode === "local_isnet") {
    return runLocalIsnetCutout(sourceUrl, onProgress);
  }

  const serverRes = await runServerStudioBgRemoval(sourceUrl, onProgress);
  if (serverRes.result) {
    return serverRes.result;
  }

  if (mode === "studio_ai") {
    throw new Error(serverRes.error || "Studio AI background removal failed");
  }

  // Automatic seamless fallback to upgraded Local IS-Net FP32
  console.warn(
    "[white-bg-ai] Studio AI unavailable, falling back to Local IS-Net FP32:",
    serverRes.error
  );
  onProgress?.("Switching to local AI cutout…");
  try {
    return await runLocalIsnetCutout(
      sourceUrl,
      onProgress,
      serverRes.proxiedDataUrl
    );
  } catch (localErr) {
    const localMsg =
      localErr instanceof Error ? localErr.message : String(localErr);
    throw new Error(
      `Studio AI (${serverRes.error || "unavailable"}) & Local AI (${localMsg}) both failed`
    );
  }
}

/**
 * Backwards-compatible wrapper returning just the cutout/white-background data URL.
 */
export async function generateSubjectCutoutPng(
  sourceDataUrl: string,
  onProgress?: (label: string) => void
): Promise<string> {
  const res = await removeBackgroundSmart(sourceDataUrl, {
    mode: "auto",
    onProgress,
  });
  return res.dataUrl;
}
