import { NextResponse } from "next/server";
import { getAmazonSpApiConfigStatus } from "@/lib/amazon-sp-api";

export async function GET(request: Request) {
  // Touch request URL so Next.js 16 Cache Components evaluates env vars dynamically
  void new URL(request.url);
  const status = getAmazonSpApiConfigStatus();
  return NextResponse.json(status, {
    headers: { "Cache-Control": "no-store" },
  });
}
