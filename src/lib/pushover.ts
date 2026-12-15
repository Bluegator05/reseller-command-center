/**
 * Lightweight, event-driven Pushover iPhone/Android alert sender.
 * Reads PUSHOVER_USER_KEY (or PUSHOVER_USER) and PUSHOVER_API_TOKEN (or PUSHOVER_TOKEN)
 * from Vercel Environment Variables. Zero background polling, ~100ms per alert.
 */

export interface PushoverAlertParams {
  title: string;
  message: string;
  url?: string | null;
  urlTitle?: string | null;
  /** -1 = quiet, 0 = normal, 1 = high priority (bypasses quiet hours) */
  priority?: -1 | 0 | 1;
  /** Optional dedupe key to prevent duplicate buzzes within 10 minutes */
  dedupeKey?: string;
}

const recentAlertTimestamps = new Map<string, number>();
const DEDUPE_WINDOW_MS = 10 * 60 * 1000;

export function getPushoverCredentials(): {
  userKey: string;
  apiToken: string;
  configured: boolean;
} {
  const userKey = (
    process.env.PUSHOVER_USER_KEY ||
    process.env.PUSHOVER_USER ||
    ""
  ).trim();
  const apiToken = (
    process.env.PUSHOVER_API_TOKEN ||
    process.env.PUSHOVER_TOKEN ||
    ""
  ).trim();
  return {
    userKey,
    apiToken,
    configured: Boolean(userKey && apiToken),
  };
}

export async function sendPushoverAlert(
  params: PushoverAlertParams
): Promise<{ sent: boolean; skipped?: string; error?: string }> {
  const { userKey, apiToken, configured } = getPushoverCredentials();
  if (!configured) {
    return { sent: false, skipped: "not_configured" };
  }

  if (params.dedupeKey) {
    const now = Date.now();
    const prev = recentAlertTimestamps.get(params.dedupeKey);
    if (prev && now - prev < DEDUPE_WINDOW_MS) {
      return { sent: false, skipped: "deduped" };
    }
    recentAlertTimestamps.set(params.dedupeKey, now);
    if (recentAlertTimestamps.size > 200) {
      for (const [k, ts] of recentAlertTimestamps.entries()) {
        if (now - ts > DEDUPE_WINDOW_MS) recentAlertTimestamps.delete(k);
      }
    }
  }

  try {
    const form = new URLSearchParams();
    form.set("token", apiToken);
    form.set("user", userKey);
    form.set("title", params.title.slice(0, 250));
    form.set("message", params.message.slice(0, 1024));
    if (params.priority !== undefined) {
      form.set("priority", String(params.priority));
    }
    if (params.url && /^https?:\/\//i.test(params.url)) {
      form.set("url", params.url.slice(0, 512));
      if (params.urlTitle) {
        form.set("url_title", params.urlTitle.slice(0, 100));
      }
    }

    const res = await fetch("https://api.pushover.net/1/messages.json", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: form.toString(),
      signal: AbortSignal.timeout(5000),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      console.warn(`[Pushover] HTTP ${res.status}: ${errText.slice(0, 200)}`);
      return { sent: false, error: `Pushover HTTP ${res.status}` };
    }

    return { sent: true };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn("[Pushover] Send failed:", msg);
    return { sent: false, error: msg };
  }
}
