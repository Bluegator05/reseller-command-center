import { NextRequest, NextResponse } from "next/server";
import { generateGeminiImageEdit, getGeminiApiKey } from "@/lib/gemini-client";

export const maxDuration = 55;

type StudioPolishMode = "erase_clutter" | "studio_polish";

const ERASE_CLUTTER_PROMPT = `Clean up this reseller product photo by removing distracting clutter, hangers, clips, and background mess while keeping the item 100% authentic.

CLEANUP RULES:
- Completely remove any clothing hanger, hanger hook, clips, pins, hands, fingers, stray cords, price stickers/store tags on the background, carpet/bed/table mess, or unrelated items around the product.
- If a hanger was removed from a garment's neckline, naturally reconstruct only the small hidden interior collar/neck area behind the hook — keep the garment's exact drape, shape, and fold.
- Replace cluttered or messy surroundings with a clean, bright, neutral light-studio backdrop (soft clean off-white / light neutral studio surface with gentle natural contact shadow so it looks real, not pasted).
- Center the product nicely with balanced breathing room around all edges; never crop off parts of the item.

CRITICAL RESALE FIDELITY RULES (NEVER VIOLATE):
- Preserve the EXACT item 100%: exact color, material, texture, logos, text, labels, model numbers, stitching, buttons, ports, and proportions.
- NEVER hide, airbrush out, or disguise genuine flaws (stains, scuffs, scratches, tears, fading, dents, pilling) that a buyer should see.`;

const STUDIO_POLISH_PROMPT = `Enhance this reseller product photo to crisp, bright, color-accurate daylight studio photography quality while keeping the exact item and composition authentic.

LIGHTING & CLARITY RULES:
- Fix dim, yellow, or uneven indoor lighting into clean, balanced natural daylight studio lighting with accurate neutral white balance.
- Gently lift harsh shadows, reduce camera noise/grain, and sharpen natural product textures, labels, and details so the listing looks professional and trustworthy on eBay, Poshmark, Mercari, and Depop.
- Keep the framing, camera angle, and clean background composition natural and realistic — do NOT over-saturate colors or make the item look CGI/plastic.

CRITICAL RESALE FIDELITY RULES (NEVER VIOLATE):
- Preserve the EXACT item 100%: exact true-to-life color, pattern, logos, text, labels, stitching, and proportions.
- NEVER erase or conceal genuine wear, scratches, scuffs, stains, holes, or defects — buyers must see the honest condition.`;

export async function POST(req: NextRequest) {
  try {
    const apiKey = getGeminiApiKey();
    if (!apiKey) {
      return NextResponse.json(
        {
          error:
            "GEMINI_API_KEY is not configured — Nano Banana 3 studio tools require Gemini image editing.",
        },
        { status: 500 }
      );
    }

    const body = (await req.json()) as {
      imageDataUrl?: string;
      mode?: StudioPolishMode;
      itemHint?: string;
    };

    const mode: StudioPolishMode =
      body.mode === "studio_polish" ? "studio_polish" : "erase_clutter";

    const rawDataUrl = (body.imageDataUrl || "").trim();
    let mimeType = "image/jpeg";
    let base64 = "";

    if (rawDataUrl.startsWith("data:image/")) {
      const commaIdx = rawDataUrl.indexOf(",");
      if (commaIdx === -1) {
        return NextResponse.json(
          { error: "Malformed imageDataUrl." },
          { status: 400 }
        );
      }
      const header = rawDataUrl.slice(0, commaIdx);
      const mimeMatch = header.match(/data:(image\/[a-z0-9.+-]+);base64/i);
      mimeType = (mimeMatch?.[1] || "image/jpeg").toLowerCase();
      base64 = rawDataUrl.slice(commaIdx + 1).replace(/\s+/g, "");
    } else if (/^https?:\/\//i.test(rawDataUrl)) {
      const imgRes = await fetch(rawDataUrl);
      if (!imgRes.ok) {
        return NextResponse.json(
          { error: "Could not download source photo URL." },
          { status: 400 }
        );
      }
      const contentType = imgRes.headers.get("content-type") || "image/jpeg";
      mimeType = contentType.split(";")[0].trim().toLowerCase();
      const buf = Buffer.from(await imgRes.arrayBuffer());
      base64 = buf.toString("base64");
    } else {
      return NextResponse.json(
        { error: "Provide a valid imageDataUrl." },
        { status: 400 }
      );
    }

    const basePrompt =
      mode === "studio_polish" ? STUDIO_POLISH_PROMPT : ERASE_CLUTTER_PROMPT;
    const hintLine = body.itemHint?.trim()
      ? `\nProduct context: ${body.itemHint.trim().slice(0, 120)}`
      : "";

    const result = await generateGeminiImageEdit({
      apiKey,
      prompt: `${basePrompt}${hintLine}`,
      imageBase64: base64,
      mimeType,
    });

    const outDataUrl = `data:${result.mimeType};base64,${result.base64Data}`;
    return NextResponse.json({
      dataUrl: outDataUrl,
      modelUsed: result.modelUsed,
      mode,
    });
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Studio photo enhancement failed.";
    console.warn("[/api/ai/studio-polish] Error:", message);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
