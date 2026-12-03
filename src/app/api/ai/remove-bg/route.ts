import { NextRequest, NextResponse } from "next/server";
import { generateGeminiImageEdit, getGeminiApiKey } from "@/lib/gemini-client";

export const maxDuration = 45;

const MAX_REMOTE_IMAGE_BYTES = 12 * 1024 * 1024;

const STUDIO_WHITE_BG_PROMPT = `Remove ONLY the background from this product photo (including any carpet, rug, floor, wood, table, bed, sheet, wall, hanger background, shadows, or surrounding clutter) and place the exact product on a pure solid studio white (#FFFFFF) background with no cast shadows or gray gradient on the background.

CRITICAL RESALE FIDELITY RULES:
- Keep the product 100% identical to the original photo: exact shape, proportions, silhouette, colors, fabric texture, pattern, stitching, buttons, zippers, hardware, logos, brand labels, tags, wrinkles, and any visible wear or flaws.
- Do NOT redesign, beautify, replace, smooth away flaws, invent missing parts, or alter any text/branding on the item.
- Keep the exact original orientation and framing of the product, with crisp, clean edges against pure #FFFFFF studio white.`;

interface ResolvedInputImage {
  buffer: Buffer;
  base64: string;
  mimeType: string;
  dataUrl: string;
}

function isSafeRemoteImageUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    if (
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "0.0.0.0" ||
      host === "::1" ||
      host.endsWith(".local") ||
      host.endsWith(".internal") ||
      /^10\./.test(host) ||
      /^192\.168\./.test(host) ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(host) ||
      /^169\.254\./.test(host)
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function resolveInputImage(params: {
  imageDataUrl?: string;
  imageUrl?: string;
}): Promise<ResolvedInputImage> {
  const rawDataUrl = (params.imageDataUrl || "").trim();
  if (rawDataUrl.startsWith("data:image/")) {
    const commaIdx = rawDataUrl.indexOf(",");
    if (commaIdx === -1) {
      throw new Error("Invalid image data URL");
    }
    const header = rawDataUrl.slice(0, commaIdx);
    const mimeMatch = header.match(/data:(image\/[a-z0-9.+-]+);base64/i);
    const mimeType = (mimeMatch?.[1] || "image/jpeg").toLowerCase();
    const base64 = rawDataUrl.slice(commaIdx + 1).replace(/\s+/g, "");
    const buffer = Buffer.from(base64, "base64");
    if (buffer.length < 100) {
      throw new Error("Image payload is empty or corrupted");
    }
    return {
      buffer,
      base64,
      mimeType,
      dataUrl: `data:${mimeType};base64,${base64}`,
    };
  }

  const rawUrl = (params.imageUrl || "").trim();
  if (!rawUrl || !isSafeRemoteImageUrl(rawUrl)) {
    throw new Error("Provide a valid imageDataUrl or HTTPS imageUrl");
  }

  const res = await fetch(rawUrl, {
    headers: {
      Accept: "image/*,*/*;q=0.8",
      "User-Agent": "ResellerCommandCenter/1.0",
    },
    cache: "no-store",
  });
  if (!res.ok) {
    throw new Error(`Could not fetch remote photo (HTTP ${res.status})`);
  }

  const contentType = (res.headers.get("content-type") || "image/jpeg")
    .split(";")[0]
    .trim()
    .toLowerCase();
  const mimeType = contentType.startsWith("image/")
    ? contentType
    : "image/jpeg";

  const arrayBuf = await res.arrayBuffer();
  if (arrayBuf.byteLength > MAX_REMOTE_IMAGE_BYTES) {
    throw new Error("Remote image exceeds 12MB size limit");
  }
  const buffer = Buffer.from(arrayBuf);
  if (buffer.length < 100) {
    throw new Error("Remote image was empty");
  }
  const base64 = buffer.toString("base64");
  return {
    buffer,
    base64,
    mimeType,
    dataUrl: `data:${mimeType};base64,${base64}`,
  };
}

async function tryPhotoRoom(
  img: ResolvedInputImage,
  apiKey: string
): Promise<{ dataUrl: string; engine: string; engineLabel: string; isTransparent: boolean }> {
  const form = new FormData();
  form.append(
    "image_file",
    new Blob([new Uint8Array(img.buffer)], { type: img.mimeType }),
    "photo.jpg"
  );

  const res = await fetch("https://sdk.photoroom.com/v1/segment", {
    method: "POST",
    headers: { "x-api-key": apiKey },
    body: form,
    cache: "no-store",
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`PhotoRoom HTTP ${res.status}: ${errText.slice(0, 140)}`);
  }
  const outBuf = Buffer.from(await res.arrayBuffer());
  if (outBuf.length < 100) {
    throw new Error("PhotoRoom returned an empty image");
  }
  return {
    dataUrl: `data:image/png;base64,${outBuf.toString("base64")}`,
    engine: "photoroom",
    engineLabel: "PhotoRoom Studio",
    isTransparent: true,
  };
}

async function tryRemoveBg(
  img: ResolvedInputImage,
  apiKey: string
): Promise<{ dataUrl: string; engine: string; engineLabel: string; isTransparent: boolean }> {
  const form = new FormData();
  form.append(
    "image_file",
    new Blob([new Uint8Array(img.buffer)], { type: img.mimeType }),
    "photo.jpg"
  );
  form.append("size", "auto");

  const res = await fetch("https://api.remove.bg/v1.0/removebg", {
    method: "POST",
    headers: { "X-Api-Key": apiKey },
    body: form,
    cache: "no-store",
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`remove.bg HTTP ${res.status}: ${errText.slice(0, 140)}`);
  }
  const outBuf = Buffer.from(await res.arrayBuffer());
  if (outBuf.length < 100) {
    throw new Error("remove.bg returned an empty image");
  }
  return {
    dataUrl: `data:image/png;base64,${outBuf.toString("base64")}`,
    engine: "removebg",
    engineLabel: "Remove.bg Studio",
    isTransparent: true,
  };
}

async function tryFalBria(
  img: ResolvedInputImage,
  falKey: string
): Promise<{ dataUrl: string; engine: string; engineLabel: string; isTransparent: boolean }> {
  const res = await fetch("https://fal.run/fal-ai/bria/background/remove", {
    method: "POST",
    headers: {
      Authorization: `Key ${falKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ image_url: img.dataUrl }),
    cache: "no-store",
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`fal Bria HTTP ${res.status}: ${errText.slice(0, 140)}`);
  }
  const json = (await res.json()) as {
    image?: { url?: string; content_type?: string };
  };
  const outUrl = json.image?.url;
  if (!outUrl || !isSafeRemoteImageUrl(outUrl)) {
    throw new Error("fal Bria returned no output URL");
  }
  const outRes = await fetch(outUrl, { cache: "no-store" });
  if (!outRes.ok) {
    throw new Error(`Could not download fal Bria result (HTTP ${outRes.status})`);
  }
  const outBuf = Buffer.from(await outRes.arrayBuffer());
  if (outBuf.length < 100) {
    throw new Error("fal Bria image was empty");
  }
  return {
    dataUrl: `data:image/png;base64,${outBuf.toString("base64")}`,
    engine: "bria_rmbg",
    engineLabel: "Bria RMBG 2.0",
    isTransparent: true,
  };
}

export async function POST(req: NextRequest) {
  let proxiedDataUrl: string | undefined;

  try {
    const body = (await req.json()) as {
      imageDataUrl?: string;
      imageUrl?: string;
      proxyOnly?: boolean;
    };

    const resolved = await resolveInputImage({
      imageDataUrl: body.imageDataUrl,
      imageUrl: body.imageUrl,
    });

    if (body.imageUrl && !body.imageDataUrl) {
      proxiedDataUrl = resolved.dataUrl;
    }

    // Allow the client-side local IS-Net engine to load remote HTTPS photos without CORS errors
    if (body.proxyOnly) {
      return NextResponse.json({
        dataUrl: resolved.dataUrl,
        proxied: true,
      });
    }

    const providerErrors: string[] = [];

    // Tier 1a: Optional dedicated pixel-exact matting APIs (if configured in env)
    const photoRoomKey = process.env.PHOTOROOM_API_KEY?.trim();
    if (photoRoomKey) {
      try {
        const result = await tryPhotoRoom(resolved, photoRoomKey);
        return NextResponse.json(result);
      } catch (err) {
        providerErrors.push(err instanceof Error ? err.message : String(err));
      }
    }

    const removeBgKey = process.env.REMOVE_BG_API_KEY?.trim();
    if (removeBgKey) {
      try {
        const result = await tryRemoveBg(resolved, removeBgKey);
        return NextResponse.json(result);
      } catch (err) {
        providerErrors.push(err instanceof Error ? err.message : String(err));
      }
    }

    const falKey = process.env.FAL_KEY?.trim();
    if (falKey) {
      try {
        const result = await tryFalBria(resolved, falKey);
        return NextResponse.json(result);
      } catch (err) {
        providerErrors.push(err instanceof Error ? err.message : String(err));
      }
    }

    // Tier 1b: Built-in Studio White AI using existing GEMINI_API_KEY
    const geminiKey = getGeminiApiKey();
    if (geminiKey) {
      try {
        const edited = await generateGeminiImageEdit({
          imageBase64: resolved.base64,
          mimeType: resolved.mimeType,
          prompt: STUDIO_WHITE_BG_PROMPT,
          apiKey: geminiKey,
        });
        return NextResponse.json({
          dataUrl: `data:${edited.mimeType};base64,${edited.base64Data}`,
          engine: `gemini:${edited.modelUsed}`,
          engineLabel: "Studio AI",
          isTransparent: false,
        });
      } catch (err) {
        providerErrors.push(err instanceof Error ? err.message : String(err));
      }
    } else {
      providerErrors.push("GEMINI_API_KEY not configured");
    }

    return NextResponse.json(
      {
        error:
          providerErrors.join(" | ") ||
          "Server background removal unavailable",
        fallbackToLocal: true,
        ...(proxiedDataUrl ? { proxiedDataUrl } : {}),
      },
      { status: 502 }
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : "Invalid request";
    return NextResponse.json(
      {
        error: message,
        fallbackToLocal: true,
        ...(proxiedDataUrl ? { proxiedDataUrl } : {}),
      },
      { status: 400 }
    );
  }
}
