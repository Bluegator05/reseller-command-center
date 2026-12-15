import { connection, NextResponse } from "next/server";
import { getPushoverCredentials, sendPushoverAlert } from "@/lib/pushover";

export async function GET() {
  await connection();
  const { configured } = getPushoverCredentials();
  return NextResponse.json({ configured });
}

export async function POST() {
  const { configured } = getPushoverCredentials();
  if (!configured) {
    return NextResponse.json(
      {
        ok: false,
        configured: false,
        error:
          "Pushover is not configured yet. Add PUSHOVER_USER and PUSHOVER_TOKEN in Vercel → Project Settings → Environment Variables and redeploy.",
      },
      { status: 400 }
    );
  }

  const res = await sendPushoverAlert({
    title: "Reseller Command Center — Alerts Connected",
    message:
      "Pushover is live! You will get instant iPhone alerts if any auto-delist fails, needs confirmation, or catches a zombie listing.",
    priority: 0,
  });

  if (!res.sent) {
    return NextResponse.json(
      {
        ok: false,
        configured: true,
        error: res.error || "Pushover test failed.",
      },
      { status: 500 }
    );
  }

  return NextResponse.json({
    ok: true,
    configured: true,
    message: "Test Pushover alert sent to your phone!",
  });
}
