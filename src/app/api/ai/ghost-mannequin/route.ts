import { NextRequest, NextResponse } from "next/server";
import { generateGeminiImageEdit, getGeminiApiKey } from "@/lib/gemini-client";

export const maxDuration = 55;

const GHOST_MANNEQUIN_PROMPT = `Transform this clothing photo into a clean, professional e-commerce 3D invisible "ghost mannequin" product cover photo on a pure solid studio white (#FFFFFF) background.

STUDIO PRESENTATION RULES:
- Give the garment a natural, crisp 3D fitted form as if worn on an invisible mannequin (straightened symmetrically, clean drape, natural shoulder and waist contour, centered with balanced white padding around all edges).
- Completely remove any hanger, clips, mannequin parts, carpet, floor, bed, table, wall, or background clutter, and render the natural interior neck/collar lining where the hanger or background used to be.
- Place on pure solid #FFFFFF studio white with soft, natural studio lighting and zero harsh cast shadows.

CRITICAL RESALE FIDELITY RULES (NEVER VIOLATE):
- Preserve the EXACT garment identity 100%: exact color/wash, fabric texture, pattern, stripe/plaid alignment, graphics, logos, embroidery, brand collar label, stitching, button/snap/zipper count and placement, pocket placement, sleeve length, and neckline shape.
- Do NOT redesign, swap colors, hallucinate missing logos/tags, or hide major visible flaws (tears, stains, holes, fading) that would mislead a buyer.
- Keep the entire garment fully inside the frame — do not crop sleeves, hems, or collars.`;

export async function POST(req: NextRequest) {
  try {
    const apiKey = getGeminiApiKey();
    if (!apiKey) {
      return NextResponse.json(
        {
          error:
            "GEMINI_API_KEY is not configured — Ghost Mannequin requires Gemini image editing.",
        },
        { status: 500 }
      );
    }

    const body = (await req.json()) as {
      imageDataUrl?: string;
      itemHint?: string;
    };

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
          { error: "Could not download source photo URL for Ghost Mannequin." },
          { status: 400 }
        );
      }
      const contentType = imgRes.headers.get("content-type") || "image/jpeg";
      mimeType = contentType.split(";")[0].trim().toLowerCase();
      const buf = Buffer.from(await imgRes.arrayBuffer());
      base64 = buf.toString("base64");
    } else {
      return NextResponse.json(
        { error: "Provide a valid imageDataUrl for Ghost Mannequin." },
        { status: 400 }
      );
    }

    const hintLine = body.itemHint?.trim()
      ? `\nGarment context: ${body.itemHint.trim().slice(0, 120)}`
      : "";

    const result = await generateGeminiImageEdit({
      apiKey,
      prompt: `${GHOST_MANNEQUIN_PROMPT}${hintLine}`,
      imageBase64: base64,
      mimeType,
    });

    const outDataUrl = `data:${result.mimeType};base64,${result.base64Data}`;
    return NextResponse.json({
      dataUrl: outDataUrl,
      modelUsed: result.modelUsed,
    });
  } catch (err) {
    const message =
      err instanceof Error
        ? err.message
        : "Ghost Mannequin image generation failed.";
    console.warn("[/api/ai/ghost-mannequin] Error:", message);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
