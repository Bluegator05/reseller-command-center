import { NextResponse } from "next/server";
import { isEbayConfigured, uploadEbayHostedPicture } from "@/lib/ebay";

export const maxDuration = 30;

/**
 * POST /api/ebay/upload-photo
 * Uploads a single resized, EXIF-stripped JPEG/PNG photo directly to eBay Picture
 * Services (EPS) via Commerce Media API (`createImageFromFile`) and returns its
 * permanent `i.ebayimg.com` HTTPS URL.
 */
export async function POST(request: Request) {
  try {
    const contentType = (request.headers.get("content-type") || "").toLowerCase();
    let buffer: Buffer | null = null;
    let fileName = "listing-photo.jpg";
    let passthroughUrl: string | null = null;
    let demoDataUrl: string | null = null;

    if (contentType.includes("multipart/form-data")) {
      const form = await request.formData();
      const file = form.get("file");
      const nameField = form.get("fileName");
      if (typeof nameField === "string" && nameField.trim()) {
        fileName = nameField.trim();
      }
      if (file instanceof File) {
        if (!fileName || fileName === "listing-photo.jpg") {
          fileName = file.name || fileName;
        }
        const ab = await file.arrayBuffer();
        buffer = Buffer.from(ab);
        if (!isEbayConfigured()) {
          const mime = file.type || "image/jpeg";
          demoDataUrl = `data:${mime};base64,${buffer.toString("base64")}`;
        }
      } else {
        return NextResponse.json(
          { error: "Missing file field in multipart upload" },
          { status: 400 }
        );
      }
    } else {
      const body = (await request.json()) as {
        imageBase64?: string;
        fileName?: string;
      };
      if (body.fileName?.trim()) fileName = body.fileName.trim();
      const raw = (body.imageBase64 || "").trim();
      if (!raw) {
        return NextResponse.json(
          { error: "Missing imageBase64 payload" },
          { status: 400 }
        );
      }

      // If it's already an HTTPS URL (e.g. from an existing Death Pile draft), pass straight through
      if (/^https?:\/\//i.test(raw)) {
        passthroughUrl = raw;
      } else if (!isEbayConfigured()) {
        demoDataUrl = raw.startsWith("data:")
          ? raw
          : `data:image/jpeg;base64,${raw}`;
      } else {
        const match = raw.match(/^data:([^;]+);base64,(.+)$/);
        const cleanB64 = match ? match[2] : raw;
        buffer = Buffer.from(cleanB64, "base64");
      }
    }

    if (passthroughUrl) {
      return NextResponse.json({ mode: "passthrough", url: passthroughUrl });
    }

    if (!isEbayConfigured()) {
      return NextResponse.json({ mode: "demo", url: demoDataUrl || "" });
    }

    if (!buffer || buffer.byteLength < 64) {
      return NextResponse.json(
        { error: "Uploaded image buffer is empty or invalid" },
        { status: 400 }
      );
    }

    const url = await uploadEbayHostedPicture(buffer, fileName);

    return NextResponse.json({ mode: "live", url });
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Failed to upload photo to eBay";
    console.error("[/api/ebay/upload-photo] Error:", err);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
