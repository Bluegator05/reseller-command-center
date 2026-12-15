/**
 * Reseller Command Center — Manifest V3 Background Service Worker
 *
 * Polls / subscribes to `channel_jobs` where `execution_mode = 'extension'`
 * via either the Command Center API bridge (`/api/extension/jobs`) or directly
 * via Supabase PostgREST (`rest/v1/channel_jobs`).
 *
 * Also proxies CDN image downloads as base64 data URLs so content scripts can
 * construct `File` objects and inject them via `DataTransfer` without page CORS issues.
 */

const POLL_ALARM_NAME = "rcc_poll_extension_jobs";
const SALE_WATCH_ALARM_NAME = "rcc_sale_watch_poll";
const EBAY_SYNC_ALARM_NAME = "rcc_auto_sync_ebay";
const MARKETPLACE_SYNC_ALARM_NAME = "rcc_auto_sync_marketplaces";
const MARKETPLACE_CREATE_URLS = {
  poshmark: "https://poshmark.com/create-listing",
  mercari: "https://www.mercari.com/sell/",
  depop: "https://www.depop.com/products/create/",
  facebook: "https://www.facebook.com/marketplace/create/item",
};

const DEFAULT_CONFIG = {
  mode: "api_bridge", // "api_bridge" | "supabase"
  apiBaseUrl: "https://reseller-command-center-black.vercel.app",
  ownerPasscode: "",
  supabaseUrl: "",
  supabaseAnonKey: "",
  autoPoll: true,
  pollIntervalMinutes: 2,
  autoPilot: false, // Turn ON on Mac Mini only; keep OFF on iMac / MacBook Air
  autoSaleWatch: true, // Runs 24/7 every 10 min (first check 1 min after reload) to catch eBay/Posh/Mercari/Depop/Etsy sales & auto-delist!
  autoPilotSaveDraft: true, // Auto-click Save Draft on Poshmark & Mercari so drafts appear on iPhone
  autoSyncMarketplaces: true, // Auto-sync eBay (2h) + Poshmark/Mercari/Depop (4h) while Auto-Pilot is ON (FB stays manual)
  poshmarkClosetUrl: "", // Auto-detected from logged-in Poshmark session on Mac Mini
  depopShopUrl: "", // Auto-detected from logged-in Depop session (e.g. https://www.depop.com/cb5starsales/)
};

let autoPilotBusy = false;
let autoPilotBusySince = 0;
let saleWatchBusy = false;
let inventorySyncBusy = false;

async function getConfig() {
  const stored = await chrome.storage.local.get(["rccConfig"]);
  return { ...DEFAULT_CONFIG, ...(stored.rccConfig || {}) };
}

async function saveConfig(partial) {
  const current = await getConfig();
  const next = { ...current, ...partial };
  await chrome.storage.local.set({ rccConfig: next });
  await configureAlarm(next);
  return next;
}

async function configureAlarm(config) {
  await chrome.alarms.clear(POLL_ALARM_NAME);
  await chrome.alarms.clear(SALE_WATCH_ALARM_NAME);
  await chrome.alarms.clear(EBAY_SYNC_ALARM_NAME);
  await chrome.alarms.clear(MARKETPLACE_SYNC_ALARM_NAME);
  if (config.autoPilot) {
    // Active Mac Mini Auto-Pilot polls every 2 min when idle (wakes instantly on RCC_JOBS_UPDATED / RCC_JOB_COMPLETED)
    chrome.alarms.create(POLL_ALARM_NAME, {
      periodInMinutes: Math.max(2, Number(config.pollIntervalMinutes) || 2),
    });
  } else if (config.autoPoll) {
    // Non-Auto-Pilot Macs only refresh badge every 10 min (popup always fetches live when opened)
    chrome.alarms.create(POLL_ALARM_NAME, {
      periodInMinutes: 10,
    });
  }
  // 24/7 Anti-Double-Sell Sale Watcher: runs 1 min after startup/reload, then every 10 min automatically!
  if (config.autoPilot || config.autoSaleWatch !== false) {
    chrome.alarms.create(SALE_WATCH_ALARM_NAME, {
      delayInMinutes: 1,
      periodInMinutes: 10,
    });
  }
  // When Mac Mini Auto-Pilot is ON:
  // - Auto-sync active eBay listings every 2 hours (API) and Poshmark/Mercari/Depop every 4 hours (background tabs)
  if (config.autoPilot) {
    if (config.autoSyncMarketplaces !== false) {
      chrome.alarms.create(EBAY_SYNC_ALARM_NAME, {
        periodInMinutes: 120,
      });
      chrome.alarms.create(MARKETPLACE_SYNC_ALARM_NAME, {
        periodInMinutes: 240,
      });
    }
  }
}

function buildBridgeHeaders(config, includeJson = false) {
  const headers = {};
  if (includeJson) headers["Content-Type"] = "application/json";
  if (config.ownerPasscode && config.ownerPasscode.trim()) {
    headers["x-owner-passcode"] = config.ownerPasscode.trim();
  }
  return headers;
}

async function fetchExtensionJobs() {
  const config = await getConfig();

  if (config.mode === "supabase" && config.supabaseUrl && config.supabaseAnonKey) {
    const base = config.supabaseUrl.replace(/\/+$/, "");
    const url = `${base}/rest/v1/channel_jobs?execution_mode=eq.extension&status=in.(pending,processing,needs_user_confirm)&order=created_at.asc&select=*,inventory_items(sku,title,brand,condition,image_urls,item_specifics)`;
    const res = await fetch(url, {
      headers: {
        apikey: config.supabaseAnonKey,
        Authorization: `Bearer ${config.supabaseAnonKey}`,
      },
    });
    if (!res.ok) throw new Error(`Supabase fetch failed (${res.status})`);
    const rows = await res.json();
    return rows.map((r) => ({
      ...r,
      item_sku: r.inventory_items?.sku || r.payload?.sku,
      item_title: r.inventory_items?.title || r.payload?.mappedTitle,
    }));
  }

  const base = (
    config.apiBaseUrl || "https://reseller-command-center-black.vercel.app"
  ).replace(/\/+$/, "");
  const res = await fetch(`${base}/api/extension/jobs?activeOnly=1`, {
    headers: buildBridgeHeaders(config),
    credentials: "include",
  });
  if (res.status === 401) {
    throw new Error(
      "Owner passcode required — open Connection Settings below and enter your Command Center passcode."
    );
  }
  if (!res.ok) throw new Error(`API bridge fetch failed (${res.status})`);
  const data = await res.json();
  return data.jobs || [];
}

async function updateJobStatus(jobId, status, extra = {}) {
  const config = await getConfig();

  if (config.mode === "supabase" && config.supabaseUrl && config.supabaseAnonKey) {
    const base = config.supabaseUrl.replace(/\/+$/, "");
    const patchBody = {
      status,
      ...(status === "processing" ? { started_at: new Date().toISOString() } : {}),
      ...(status === "completed" || status === "failed"
        ? { completed_at: new Date().toISOString() }
        : {}),
      ...(extra.errorMessage ? { error_message: extra.errorMessage } : {}),
    };
    const res = await fetch(
      `${base}/rest/v1/channel_jobs?id=eq.${encodeURIComponent(jobId)}`,
      {
        method: "PATCH",
        headers: {
          apikey: config.supabaseAnonKey,
          Authorization: `Bearer ${config.supabaseAnonKey}`,
          "Content-Type": "application/json",
          Prefer: "return=representation",
        },
        body: JSON.stringify(patchBody),
      }
    );
    if (!res.ok) throw new Error(`Supabase job update failed (${res.status})`);
    return res.json();
  }

  const base = (
    config.apiBaseUrl || "https://reseller-command-center-black.vercel.app"
  ).replace(/\/+$/, "");
  const res = await fetch(`${base}/api/extension/jobs`, {
    method: "PATCH",
    headers: buildBridgeHeaders(config, true),
    credentials: "include",
    body: JSON.stringify({ jobId, status, ...extra }),
  });
  if (res.status === 401) {
    throw new Error(
      "Owner passcode required — open Connection Settings below and enter your Command Center passcode."
    );
  }
  if (res.status === 409) {
    const conflict = await res.json().catch(() => ({}));
    return { alreadyClaimed: true, ...conflict };
  }
  if (!res.ok) throw new Error(`API bridge update failed (${res.status})`);
  return res.json();
}

async function updateBadgeCount(jobs, config) {
  const actionable = jobs.filter(
    (j) => j.status === "pending" || j.status === "needs_user_confirm"
  );
  const needsConfirm = jobs.some((j) => j.status === "needs_user_confirm");
  const badgeText =
    actionable.length > 0
      ? String(actionable.length)
      : config?.autoPilot
        ? "AP"
        : "";
  await chrome.action.setBadgeText({ text: badgeText });
  await chrome.action.setBadgeBackgroundColor({
    color: needsConfirm
      ? "#B45309"
      : actionable.length > 0
        ? "#1D4ED8"
        : "#0F766E",
  });
}

async function pruneStaleWatchedTabs() {
  const now = Date.now();
  const MAX_WATCH_AGE_MS = 150_000; // 2.5 min hard cap so a single stuck tab can never freeze Auto-Pilot!
  for (const [tabId, info] of Array.from(watchedPublishTabs.entries())) {
    const age = now - Number(info?.watchStartedAtMs || 0);
    if (age > MAX_WATCH_AGE_MS) {
      console.warn(
        `[RCC Auto-Pilot] Expiring stale publish watch on tab ${tabId} (age ${Math.round(age / 1000)}s)`
      );
      watchedPublishTabs.delete(tabId);
      continue;
    }
    try {
      await chrome.tabs.get(tabId);
    } catch {
      watchedPublishTabs.delete(tabId);
    }
  }
}

const consecutiveFailuresByMarketplace = new Map();
const pausedMarketplacesUntil = new Map();

function isMarketplaceAutoPilotPaused(marketplace) {
  const mkt = String(marketplace || "").toLowerCase();
  if (!mkt) return false;
  const until = pausedMarketplacesUntil.get(mkt) || 0;
  if (until > Date.now()) return true;
  if (until > 0) pausedMarketplacesUntil.delete(mkt);
  return false;
}

async function runAutoPilotTick() {
  return refreshJobsCache(true);
}

async function runAutoPilotCycle(jobs, config) {
  if (!config?.autoPilot) return;
  const now = Date.now();

  // Safety watchdog: never allow autoPilotBusy to stay wedged > 90s
  if (autoPilotBusy && autoPilotBusySince > 0 && now - autoPilotBusySince > 90_000) {
    console.warn("[RCC Auto-Pilot] Releasing stale autoPilotBusy lock (>90s).");
    autoPilotBusy = false;
    autoPilotBusySince = 0;
  }

  await pruneStaleWatchedTabs();

  // Never start a second Auto-Pilot job while another tab is still actively publishing
  if (autoPilotBusy || watchedPublishTabs.size > 0) return;

  // Priority 1 (URGENT — 0s delay): Auto-delist jobs run IMMEDIATELY to stop double-sells!
  const urgentDelist = [...(jobs || [])]
    .filter(
      (j) =>
        j.status === "pending" &&
        j.action === "delist" &&
        (j.marketplace === "poshmark" ||
          j.marketplace === "mercari" ||
          j.marketplace === "depop")
    )
    .sort((a, b) => Date.parse(a.created_at || 0) - Date.parse(b.created_at || 0))[0];

  // Priority 2: Give an interactive browser a brief 4-second head start on create / shipping-fix / cover-update jobs
  const createCandidate = urgentDelist
    ? null
    : [...(jobs || [])]
        .filter(
          (j) =>
            j.status === "pending" &&
            !isMarketplaceAutoPilotPaused(j.marketplace) &&
            ((j.action === "create" &&
              (j.marketplace === "poshmark" ||
                j.marketplace === "mercari" ||
                j.marketplace === "depop")) ||
              (j.marketplace === "mercari" &&
                j.action === "update_price" &&
                j.payload?.operation === "fix_mercari_shipping") ||
              (j.action === "update_price" &&
                j.payload?.operation === "update_cover_photo" &&
                (j.marketplace === "poshmark" ||
                  j.marketplace === "mercari" ||
                  j.marketplace === "depop"))) &&
            (j.payload?.operation === "update_cover_photo" ||
              now - Date.parse(j.created_at || 0) >= 4000)
        )
        .sort((a, b) => Date.parse(a.created_at || 0) - Date.parse(b.created_at || 0))[0];

  const candidate = urgentDelist || createCandidate;
  if (!candidate) return;

  autoPilotBusy = true;
  autoPilotBusySince = Date.now();
  try {
    await dispatchJobToTab(candidate, {
      autoPilot: true,
      autoPilotSaveDraft: config.autoPilotSaveDraft !== false,
    });
  } catch (err) {
    console.warn("[RCC Auto-Pilot] Job dispatch warning:", err);
  } finally {
    // Brief cooldown before picking up the next queued item
    setTimeout(() => {
      autoPilotBusy = false;
      autoPilotBusySince = 0;
    }, 6000);
  }
}

async function refreshJobsCache(allowAutoPilot = false) {
  try {
    const config = await getConfig();
    const jobs = await fetchExtensionJobs();
    await chrome.storage.local.set({
      rccJobs: jobs,
      rccLastPollAt: new Date().toISOString(),
      rccLastError: null,
    });
    await updateBadgeCount(jobs, config);
    if (allowAutoPilot && config.autoPilot) {
      runAutoPilotCycle(jobs, config);
    }
    return { ok: true, jobs };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await chrome.storage.local.set({ rccLastError: message });
    return { ok: false, error: message, jobs: [] };
  }
}

// TTL map (90s) instead of permanent Set so retried or re-queued jobs are never silently skipped
const dispatchedJobIds = new Map();

function isSyntheticFallbackUrlOrId(val) {
  const s = String(val || "").trim();
  if (!s) return false;
  return (
    /^(poshmark|mercari|facebook|depop)-(?:draft-)?\d{5,}$/i.test(s) ||
    /\/(?:listing|item|products)\/(poshmark|mercari|facebook|depop)-(?:draft-)?\d{5,}/i.test(s)
  );
}

function resolveDelistTargetUrl(job) {
  const extUrl = job?.payload?.externalUrl || "";
  const extId = job?.payload?.externalListingId || "";
  const isSynthetic =
    isSyntheticFallbackUrlOrId(extId) || isSyntheticFallbackUrlOrId(extUrl);

  if (job.marketplace === "poshmark") {
    const pmMatch =
      String(extId).match(/([0-9a-f]{24})/i) ||
      String(extUrl).match(/([0-9a-f]{24})/i);
    if (pmMatch) {
      return `https://poshmark.com/edit-listing/${pmMatch[1]}`;
    }
    if (!isSynthetic && extUrl && /poshmark\.com/i.test(extUrl)) {
      return extUrl;
    }
    // No real 24-hex listing ID — open Poshmark feed so poshmark.js can locate the live listing in the user's closet by title!
    return "https://poshmark.com/feed";
  }

  if (job.marketplace === "mercari") {
    if (extUrl && /\/mypage\/listings\/draft/i.test(extUrl)) {
      return "https://www.mercari.com/mypage/listings/draft/ready-to-list/?page=1";
    }
    const mcMatch =
      String(extId).match(/(?:^|[^a-z0-9])(m\d{9,13})(?:$|[^a-z0-9])/i) ||
      String(extUrl).match(/(?:^|[^a-z0-9])(m\d{9,13})(?:$|[^a-z0-9])/i);
    if (mcMatch) {
      return `https://www.mercari.com/sell/edit/${mcMatch[1]}/`;
    }
    // Items saved to Mercari Drafts (100-active cap) have no m... ID — open Drafts Ready-to-list directly!
    return "https://www.mercari.com/mypage/listings/draft/ready-to-list/?page=1";
  }

  if (job.marketplace === "depop") {
    const dpMatch =
      (!isSynthetic && String(extUrl).match(/\/products\/(?:edit\/)?([a-z0-9_-]{3,})/i)) ||
      (!isSynthetic && extId && !/^https?:/i.test(String(extId)) ? [extId, String(extId)] : null);
    if (dpMatch?.[1]) {
      const slug = dpMatch[1].replace(/\/+$/, "");
      if (job?.payload?.operation === "update_cover_photo") {
        return `https://www.depop.com/products/edit/${slug}/`;
      }
      return `https://www.depop.com/products/${slug}/manage/`;
    }
    if (!isSynthetic && extUrl && /depop\.com/i.test(extUrl)) {
      return extUrl;
    }
    return "https://www.depop.com/sellinghub/selling/";
  }

  return !isSynthetic && extUrl ? extUrl : null;
}

const activeWorkerTabIds = new Set();
const reusableWorkerTabIds = new Set();

chrome.tabs.onRemoved.addListener((tabId) => {
  activeWorkerTabIds.delete(tabId);
  reusableWorkerTabIds.delete(tabId);
});

/**
 * When a worker tab finishes a job (`completed`), either keep it ready to be reused
 * by the very next pending job (1 single tab instead of dozens!), or auto-close it
 * once the queue is empty so no `Done - Depop` tabs ever pile up.
 */
async function releaseOrCloseWorkerTab(tabId, marketplace = "", forceAutoClose = false) {
  if (!tabId) return;
  const isWorker = activeWorkerTabIds.has(tabId) || forceAutoClose;
  if (!isWorker) return;

  try {
    const cfg = await getConfig();
    const stored = await chrome.storage.local.get(["rccJobs"]);
    const jobs = Array.isArray(stored.rccJobs) ? stored.rccJobs : [];
    const hasMorePending = jobs.some(
      (j) =>
        j.status === "pending" &&
        (j.marketplace === "poshmark" ||
          j.marketplace === "mercari" ||
          j.marketplace === "depop")
    );

    if (cfg.autoPilot && hasMorePending) {
      // Keep this single tab alive so the next queued job reuses it in place!
      reusableWorkerTabIds.add(tabId);
      return;
    }

    // Queue is empty (or non-Auto-Pilot completed) -> auto-close this finished worker tab cleanly
    reusableWorkerTabIds.delete(tabId);
    activeWorkerTabIds.delete(tabId);
    setTimeout(() => {
      chrome.tabs.remove(tabId).catch(() => {});
    }, marketplace === "depop" ? 2000 : 2500);
  } catch {
    reusableWorkerTabIds.delete(tabId);
    activeWorkerTabIds.delete(tabId);
  }
}

/**
 * Picks an existing finished worker tab (or stray "Done - Depop" tab) to reuse in place,
 * closing any extra finished worker tabs so Chrome stays at 1 worker tab max.
 */
async function acquireReusableWorkerTab(targetUrl, marketplace) {
  const candidates = [];

  for (const tid of Array.from(reusableWorkerTabIds)) {
    try {
      const existing = await chrome.tabs.get(tid);
      if (existing && existing.id && !watchedPublishTabs.has(existing.id)) {
        candidates.push(existing);
      } else {
        reusableWorkerTabIds.delete(tid);
      }
    } catch {
      reusableWorkerTabIds.delete(tid);
    }
  }

  // Also reclaim/sweep any stray "Done - Depop" tabs left from earlier runs
  if (marketplace === "depop") {
    try {
      const depopTabs = await chrome.tabs.query({ url: ["https://www.depop.com/*", "https://depop.com/*"] });
      for (const t of depopTabs) {
        if (!t.id || watchedPublishTabs.has(t.id)) continue;
        if (candidates.some((c) => c.id === t.id)) continue;
        const isDoneTab =
          /^done\s*[-–—]\s*depop/i.test(t.title || "") ||
          /\/products\/create\/done\b/i.test(t.url || "");
        if (isDoneTab) {
          candidates.push(t);
        }
      }
    } catch {
      // ignore
    }
  }

  if (candidates.length === 0) return null;

  // Keep the first candidate to reuse and close any duplicate leftover finished tabs
  const primary = candidates[0];
  for (let i = 1; i < candidates.length; i++) {
    const extraId = candidates[i].id;
    reusableWorkerTabIds.delete(extraId);
    activeWorkerTabIds.delete(extraId);
    chrome.tabs.remove(extraId).catch(() => {});
  }

  reusableWorkerTabIds.delete(primary.id);
  activeWorkerTabIds.add(primary.id);
  return primary;
}

/**
 * Opens (or reuses) a single marketplace worker tab and dispatches the job payload
 * once the content script finishes loading (with hard timeouts + sendMessage retries).
 */
async function dispatchJobToTab(job, options = {}) {
  const now = Date.now();
  // Expire old dispatched entries (>90s) so retried jobs always run
  for (const [jid, ts] of Array.from(dispatchedJobIds.entries())) {
    if (now - ts > 90_000) dispatchedJobIds.delete(jid);
  }
  if (job?.id && dispatchedJobIds.has(job.id)) {
    return { ok: true, alreadyDispatched: true };
  }
  const targetUrl =
    job.action === "delist" ||
    job.payload?.operation === "fix_mercari_shipping" ||
    job.payload?.operation === "update_cover_photo"
      ? resolveDelistTargetUrl(job)
      : MARKETPLACE_CREATE_URLS[job.marketplace];

  if (!targetUrl) {
    throw new Error(`Unsupported or missing URL for ${job.marketplace} ${job.action} job`);
  }

  if (job?.id) dispatchedJobIds.set(job.id, now);
  const claimResult = await updateJobStatus(job.id, "processing");
  if (claimResult?.alreadyClaimed) {
    console.log(
      `[RCC] Skipping job ${job.id} — already claimed or listed:`,
      claimResult.error || ""
    );
    await refreshJobsCache(false);
    return { ok: true, alreadyClaimed: true };
  }

  // Reuse an existing completed worker tab in place instead of spawning a new tab every listing!
  let reusedTab = null;
  try {
    reusedTab = await acquireReusableWorkerTab(targetUrl, job.marketplace);
  } catch {
    reusedTab = null;
  }
  const isReused = Boolean(reusedTab?.id);
  const tab = reusedTab || (await chrome.tabs.create({ url: targetUrl, active: true }));
  if (tab?.id) activeWorkerTabIds.add(tab.id);

  // Wait for tab load with an 18s hard timeout so Auto-Pilot can never hang!
  // Attach listener BEFORE navigating a reused tab so we NEVER miss the `loading -> complete` cycle!
  await new Promise((resolve) => {
    let settled = false;
    let sawLoading = !isReused;
    const done = () => {
      if (settled) return;
      settled = true;
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      clearTimeout(timer);
      setTimeout(resolve, 1600);
    };
    const onUpdated = (tabId, changeInfo) => {
      if (tabId !== tab.id) return;
      if (changeInfo.status === "loading") {
        sawLoading = true;
      } else if (changeInfo.status === "complete" && sawLoading) {
        done();
      }
    };
    const onRemoved = (tabId) => {
      if (tabId === tab.id) done();
    };
    const timer = setTimeout(done, 18_000);
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
    if (isReused) {
      chrome.tabs.update(tab.id, { url: targetUrl, active: true }).catch(() => done());
    } else {
      chrome.tabs.get(tab.id).then((cur) => {
        if (cur?.status === "complete") done();
      }).catch(() => done());
    }
  });

  // Guard against Chrome error pages (e.g. ERR_TOO_MANY_REDIRECTS) so we pause cleanly instead of looping
  try {
    const curTab = await chrome.tabs.get(tab.id);
    if (
      !curTab ||
      /^chrome-error:\/\//i.test(curTab.url || "") ||
      /this page isn.?t working|too many redirects/i.test(curTab.title || "")
    ) {
      if (job?.id) dispatchedJobIds.delete(job.id);
      await updateJobStatus(job.id, "pending").catch(() => {});
      throw new Error(
        `Marketplace tab hit a browser error (${curTab?.title || curTab?.url || "redirect loop"}) — pausing briefly before retry.`
      );
    }
  } catch (tabCheckErr) {
    if (/browser error|redirect loop/i.test(String(tabCheckErr?.message || ""))) {
      throw tabCheckErr;
    }
  }

  // Retry sendMessage up to 4x (1.2s apart) to avoid React SPA / MV3 content-script init race conditions
  let sent = false;
  let lastSendErr = null;
  for (let tryIdx = 0; tryIdx < 4; tryIdx++) {
    try {
      await chrome.tabs.sendMessage(tab.id, {
        type: "RCC_EXECUTE_JOB",
        job,
        autoPilot: Boolean(options.autoPilot),
        autoPilotSaveDraft: Boolean(options.autoPilotSaveDraft),
      });
      sent = true;
      break;
    } catch (sendErr) {
      lastSendErr = sendErr;
      await new Promise((r) => setTimeout(r, 1200));
    }
  }

  if (!sent) {
    if (job?.id) dispatchedJobIds.delete(job.id);
    // Revert back to pending so Auto-Pilot / user can retry cleanly instead of stranding in processing
    try {
      await updateJobStatus(job.id, "pending");
    } catch {
      // ignore
    }
    throw lastSendErr || new Error("Could not reach content script in marketplace tab.");
  }

  await refreshJobsCache(false);
  return { ok: true, tabId: tab.id };
}

/**
 * Fetches an external CDN image URL inside the service worker and returns
 * a base64 payload so the marketplace tab can build a File/Blob without CORS errors.
 */
async function fetchImageAsBase64(imageUrl) {
  const res = await fetch(imageUrl);
  if (!res.ok) throw new Error(`Image fetch failed (${res.status})`);
  const blob = await res.blob();
  const buffer = await blob.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return {
    base64: btoa(binary),
    mimeType: blob.type || "image/jpeg",
  };
}

/**
 * Injected into the currently open Poshmark Closet, Mercari Selling, or Facebook
 * Marketplace tab. Automatically scrolls down to trigger infinite-scroll lazy
 * loading until every active listing card is rendered, then extracts them all.
 */
async function scrapeActiveListingsFromDom(marketplace) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const linkSelector =
    marketplace === "poshmark"
      ? 'a[href*="/listing/"]'
      : marketplace === "mercari"
        ? 'a[href*="/us/item/m"], a[href*="/item/m"]'
        : marketplace === "depop"
          ? 'a[href*="/products/"]'
          : 'a[href*="/marketplace/item/"], [role="button"], button';

  // Find scrollable container for Facebook Seller Hub (sometimes scrolls inside an inner pane)
  const scrollContainers = [];
  if (marketplace === "facebook") {
    for (const el of document.querySelectorAll('div[role="main"], div')) {
      const style = window.getComputedStyle(el);
      if (
        (style.overflowY === "auto" || style.overflowY === "scroll") &&
        el.scrollHeight > el.clientHeight + 200 &&
        el.clientHeight > 300
      ) {
        scrollContainers.push(el);
        if (scrollContainers.length >= 3) break;
      }
    }
  }

  // Helper for Depop: find the exact single-product card without EVER walking up into the parent grid!
  const getSingleDepopCard = (link) => {
    const extractSlug = (a) =>
      (a?.getAttribute("href") || "").match(/\/products\/(?:edit\/)?([a-z0-9_-]{3,})/i)?.[1] || "";
    const ownSlug = extractSlug(link);
    let card =
      link.closest('li, article, tr, [role="row"], [data-testid*="product" i], [data-testid*="listing" i]') ||
      link.parentElement;
    // Safety: if closest() already landed on a multi-product wrapper, drop back to link.parentElement
    if (card) {
      const slugsInCard = new Set(
        Array.from(card.querySelectorAll('a[href*="/products/"]'))
          .map(extractSlug)
          .filter(Boolean)
      );
      if (slugsInCard.size > 1) {
        card = link.parentElement;
      }
    }
    // Walk up ONLY while the parent still contains at most this single product card and we haven't found a $ price yet
    for (let up = 0; up < 4 && card && card.parentElement && card.parentElement !== document.body; up++) {
      if (/\$\s*[0-9,]+/.test(card.innerText || "")) break;
      const parent = card.parentElement;
      const slugsInParent = new Set(
        Array.from(parent.querySelectorAll('a[href*="/products/"]'))
          .map(extractSlug)
          .filter(Boolean)
      );
      if (slugsInParent.size > 1 || (ownSlug && slugsInParent.size === 0)) break;
      card = parent;
    }
    return card;
  };

  // Accumulate Depop product links on EVERY scroll step (protects against virtualized grids!)
  const depopScrollSnapshots = new Map();
  const captureDepopCardsSnapshot = () => {
    if (marketplace !== "depop") return;
    const links = Array.from(document.querySelectorAll('a[href*="/products/"]'));
    for (const link of links) {
      const href = link.getAttribute("href") || "";
      const slugMatch = href.match(/\/products\/(?:edit\/)?([a-z0-9_-]{3,})/i);
      const slug = slugMatch?.[1]?.replace(/\/+$/, "");
      if (!slug || /^(create|new|drafts?|edit)$/i.test(slug)) continue;

      const card = getSingleDepopCard(link);
      const cardText = (card?.innerText || link.innerText || "").trim();
      const isSoldCard =
        (/\bsold\b/i.test(cardText) && !/\bunsold\b/i.test(cardText)) ||
        Boolean(card?.querySelector('[data-testid*="sold" i], [aria-label*="sold" i]'));
      const img = card?.querySelector("img") || link.querySelector("img");
      const rawAlt = (img?.getAttribute("alt") || "").trim();
      const imgSrc = img?.currentSrc || img?.getAttribute("src") || null;

      const prev = depopScrollSnapshots.get(slug);
      depopScrollSnapshots.set(slug, {
        slug,
        cardText: cardText.length >= (prev?.cardText?.length || 0) ? cardText : prev.cardText,
        isSoldCard: Boolean(isSoldCard || prev?.isSoldCard),
        rawAlt: rawAlt.length >= (prev?.rawAlt?.length || 0) ? rawAlt : prev.rawAlt,
        imgSrc: (imgSrc && imgSrc.startsWith("http") ? imgSrc : null) || prev?.imgSrc || null,
      });
    }
  };

  captureDepopCardsSnapshot();

  // Auto-scroll to load all lazy-loaded items on Poshmark / Mercari / Depop / FB
  let lastCount =
    marketplace === "depop"
      ? depopScrollSnapshots.size
      : document.querySelectorAll(linkSelector).length;
  let lastHeight =
    document.body.scrollHeight +
    scrollContainers.reduce((s, el) => s + el.scrollHeight, 0);
  let stablePasses = 0;
  const maxSteps = marketplace === "depop" ? 55 : 40;
  const requiredStable = marketplace === "depop" ? 3 : 2;
  const stepWaitMs = marketplace === "depop" ? 1050 : 850;

  for (let step = 0; step < maxSteps; step++) {
    window.scrollTo({
      top: document.body.scrollHeight,
      behavior: "instant",
    });
    for (const el of scrollContainers) {
      el.scrollTop = el.scrollHeight;
    }

    // Click Mercari/Poshmark/Depop "Load More" / "Show more" button if present
    const loadMoreBtn = Array.from(document.querySelectorAll("button")).find(
      (b) => {
        const txt = (b.textContent || "").trim().toLowerCase();
        return txt === "load more" || txt === "show more" || txt === "see more";
      }
    );
    if (loadMoreBtn && !loadMoreBtn.disabled) {
      loadMoreBtn.click();
    }

    await sleep(stepWaitMs);
    captureDepopCardsSnapshot();

    const nextCount =
      marketplace === "depop"
        ? depopScrollSnapshots.size
        : document.querySelectorAll(linkSelector).length;
    const nextHeight =
      document.body.scrollHeight +
      scrollContainers.reduce((s, el) => s + el.scrollHeight, 0);
    if (nextCount === lastCount && nextHeight === lastHeight) {
      stablePasses += 1;
      if (stablePasses >= requiredStable) break;
    } else {
      stablePasses = 0;
      lastCount = nextCount;
      lastHeight = nextHeight;
    }
  }

  window.scrollTo({ top: 0, behavior: "instant" });
  for (const el of scrollContainers) {
    el.scrollTop = 0;
  }

  const seen = new Set();
  const results = [];

  function extractPrice(text) {
    const m = (text || "").match(/\$\s*([0-9,]+(?:\.[0-9]{1,2})?)/);
    if (!m) return 0;
    return Number(m[1].replace(/,/g, "")) || 0;
  }

  function isSoldOrInactive(containerText) {
    const cleaned = (containerText || "")
      .toLowerCase()
      // Active Facebook Seller Hub listings have a "Mark as sold" button — never treat that button text as sold!
      .replace(/\bmark\s+as\s+sold\b/g, "")
      .replace(/\bmark\s+as\s+pending\b/g, "");
    return (
      /\bsold\b/.test(cleaned) ||
      cleaned.includes("mark as available") ||
      cleaned.includes("out of stock") ||
      cleaned.includes("not for sale") ||
      cleaned.includes("deactivated") ||
      cleaned.includes("inactive")
    );
  }

  if (marketplace === "poshmark") {
    const links = Array.from(document.querySelectorAll('a[href*="/listing/"]'));
    for (const link of links) {
      const href = link.href || "";
      const idMatch = href.match(/([0-9a-f]{24})(?:[/?#]|$)/i);
      const extId = idMatch ? idMatch[1] : href;
      if (!extId || seen.has(extId)) continue;

      const card =
        link.closest('[data-et-name="listing"], .card, .tile, article, li') ||
        link.parentElement?.parentElement ||
        link;
      const cardText = card?.innerText || "";
      if (isSoldOrInactive(cardText)) continue;

      const titleEl = card?.querySelector(
        ".tile__title, [data-et-name='listing_title'], a.tile__title"
      );
      const imgAlt = card?.querySelector("img")?.getAttribute("alt") || "";
      const rawTitle =
        titleEl?.textContent?.trim() ||
        link.getAttribute("title")?.trim() ||
        imgAlt.trim() ||
        link.textContent?.trim() ||
        "";
      const cleanTitle = rawTitle.replace(/\s+/g, " ").trim();
      if (cleanTitle.length < 3) continue;

      seen.add(extId);
      results.push({
        externalListingId: extId,
        externalUrl: href.split("?")[0],
        title: cleanTitle,
        price: extractPrice(cardText),
      });
    }
  } else if (marketplace === "mercari") {
    const extractMercariId = (str) => {
      const m = String(str || "").match(/(?:^|[^a-z0-9])(m\d{9,13})(?:$|[^a-z0-9])/i);
      return m ? m[1] : null;
    };
    const parseMercariCardShipping = (txt) => {
      const s = String(txt || "").replace(/\s+/g, " ");
      if (/\bfree\s+shipping\b|\bship\s+on\s+your\s+own\b|\bseller\s+pays\b/i.test(s)) {
        return {
          shippingMode: "free_or_own",
          shippingPrice: 0,
          shippingDetail: "Free shipping / Ship on your own",
        };
      }
      const plusMatch = s.match(/\+\s*\$\s*(\d+(?:\.\d{2})?)/);
      if (plusMatch) {
        const fee = Number(plusMatch[1]);
        if (Number.isFinite(fee) && fee > 0) {
          return {
            shippingMode: "prepaid_verified",
            shippingPrice: fee,
            shippingDetail: `Buyer pays · $${fee.toFixed(2)}`,
          };
        }
      }
      if (/\bbuyer\s+pays\b|usps\s+ground|ups\s+ground|fedex\s+ground/i.test(s)) {
        return {
          shippingMode: "prepaid_verified",
          shippingPrice: 0,
          shippingDetail: "Buyer pays · Mercari prepaid label",
        };
      }
      return { shippingMode: null, shippingPrice: null, shippingDetail: null };
    };
    const links = Array.from(
      document.querySelectorAll(
        'a[href*="/us/item/m"], a[href*="/item/m"], a[href*="/sell/edit/m"], a[href*="/mypage/listings/"]'
      )
    );
    for (const link of links) {
      const href = link.href || "";
      const row =
        link.closest('tr, [role="row"], [data-testid*="Item"], [data-testid*="Listing"], li, article') ||
        link.parentElement?.parentElement ||
        link;
      const extId =
        extractMercariId(href) ||
        extractMercariId(row?.querySelector("img")?.getAttribute("src")) ||
        extractMercariId(row?.innerHTML);
      if (!extId || seen.has(extId)) continue;

      const cardText = row?.innerText || link.innerText || "";
      if (isSoldOrInactive(cardText)) continue;

      const imgAlt = row?.querySelector("img")?.getAttribute("alt") || "";
      const linkText = (link.innerText || link.textContent || "").trim();
      const lines = cardText
        .split("\n")
        .map((s) => s.trim())
        .filter((s) => s.length >= 3 && !/^\$[\d,.]+$/.test(s) && !/^promote$/i.test(s));
      const cleanTitle = (
        (linkText.length >= 4 ? linkText : "") ||
        imgAlt.trim() ||
        lines[0] ||
        ""
      )
        .replace(/\s+/g, " ")
        .trim();
      if (cleanTitle.length < 3) continue;

      seen.add(extId);
      const shipInfo = parseMercariCardShipping(cardText);
      results.push({
        externalListingId: extId,
        externalUrl: `https://www.mercari.com/us/item/${extId}/`,
        title: cleanTitle,
        price: extractPrice(cardText),
        ...shipInfo,
      });
    }
    // Fallback for Mercari seller table rows that identify items via CDN thumbnail URL (photos/mXXXXXXXXXXX_1.jpg)
    const imgs = Array.from(document.querySelectorAll("img[src]"));
    for (const img of imgs) {
      const extId = extractMercariId(img.getAttribute("src"));
      if (!extId || seen.has(extId)) continue;
      let row =
        img.closest('tr, [role="row"], [data-testid*="Item"], [data-testid*="Listing"], li, article') ||
        img.parentElement;
      for (let up = 0; up < 4 && row && (row.innerText || "").trim().length < 12; up++) {
        row = row.parentElement;
      }
      const cardText = row?.innerText || "";
      if (isSoldOrInactive(cardText)) continue;
      const lines = cardText
        .split("\n")
        .map((s) => s.trim())
        .filter((s) => s.length >= 3 && !/^\$[\d,.]+$/.test(s) && !/^promote$/i.test(s));
      const cleanTitle = ((img.getAttribute("alt") || "").trim() || lines[0] || "")
        .replace(/\s+/g, " ")
        .trim();
      if (cleanTitle.length < 3) continue;

      seen.add(extId);
      const shipInfo = parseMercariCardShipping(cardText);
      results.push({
        externalListingId: extId,
        externalUrl: `https://www.mercari.com/us/item/${extId}/`,
        title: cleanTitle,
        price: extractPrice(cardText),
        ...shipInfo,
      });
    }
  } else if (marketplace === "depop") {
    const decodeHtml = (str) => {
      if (!str) return "";
      const txt = document.createElement("textarea");
      txt.innerHTML = String(str);
      return txt.value;
    };

    const stripDepopHash = (s) => {
      const trimmed = String(s || "").trim();
      // Depop appends a 4-char random hex/alphanumeric suffix (e.g. -f4e9, -2a1b); keep 4-digit years like 1998/2024
      const m = trimmed.match(/^(.{6,}?)[-_ ]([a-f0-9]{4})$/i);
      if (m && !/^(19|20)\d{2}$/.test(m[2])) {
        return m[1].trim();
      }
      return trimmed;
    };

    const parseDepopApiPrice = (p) => {
      const candidates = [
        p?.pricing?.discounted_price?.total_price,
        p?.pricing?.discounted_price?.price_breakdown?.price?.amount,
        p?.pricing?.original_price?.price_breakdown?.price?.amount,
        p?.pricing?.original_price?.total_price,
        p?.pricing?.originalPrice?.totalPrice,
        p?.price?.priceAmount,
        p?.priceAmount,
      ];
      for (const c of candidates) {
        const n = Number(c);
        if (Number.isFinite(n) && n > 0) return n;
      }
      return 0;
    };

    const isDepopNoiseLine = (line) => {
      const t = String(line || "").trim();
      if (t.length < 3) return true;
      if (/^\$[\d,.]+(?:\s+\$[\d,.]+)?$/.test(t)) return true;
      if (/^\d+%(\s+off)?$/i.test(t)) return true;
      if (
        /^(edit|delete|boost|boosted|mark as sold|copy|share|active|sold|reserved|free shipping|shipping|bundle|discount|discounted|new with tags?|like new|good|fair|one size|os|osfa|xs|xxs|s|m|l|xl|xxl|2xl|3xl|4xl|small|medium|large)$/i.test(
          t
        )
      ) {
        return true;
      }
      if (/^(?:size\s+|us\s+|uk\s+|eu\s+|mens?\s+|womens?\s+)?(?:xx?[sl]|[sml]|[2-5]xl|\d{1,2}(?:\.\d)?(?:x\d{1,2})?|one\s*size)$/i.test(t)) {
        return true;
      }
      if (/^(?:in\s+\d+\s+bags?|\d+\s+likes?|\d+\s+views?|\d+\s+(?:mins?|hours?|days?|weeks?|months?)\s+ago)$/i.test(t)) {
        return true;
      }
      return false;
    };

    const reservedPaths = new Set([
      "login", "signin", "signup", "search", "category", "bag", "cart", "checkout",
      "messages", "settings", "help", "about", "sell", "selling", "sellinghub",
      "products", "drafts", "offers", "receipt", "api", "explore", "brands", "kids",
      "menswear", "womenswear", "sale", "gifts", "sports", "trending", "likes",
    ]);
    const pathMatch = window.location.pathname.match(/^\/([a-z0-9._-]{2,35})\/?$/i);
    let shopHandlePrefix =
      pathMatch?.[1] && !reservedPaths.has(pathMatch[1].toLowerCase())
        ? pathMatch[1].toLowerCase()
        : "";

    // Build lookup of structured product info from in-page API + Next.js/RSC payloads
    const metaBySlug = new Map();
    const recordMeta = (slugRaw, obj) => {
      const slug = String(slugRaw || "").trim().replace(/^\/+|\/+$/g, "");
      if (!slug || /^(create|new|drafts?|edit)$/i.test(slug)) return;
      const prev = metaBySlug.get(slug) || {};
      metaBySlug.set(slug, {
        description: obj.description || prev.description || "",
        title: obj.title || prev.title || "",
        price: Number(obj.price) > 0 ? Number(obj.price) : prev.price || 0,
        imageUrl: obj.imageUrl || prev.imageUrl || null,
        sold: Boolean(obj.sold || prev.sold),
      });
    };

    // 1. Try in-page Depop Shop API (carries the live tab's Cloudflare clearance + cookies!)
    if (shopHandlePrefix) {
      try {
        let shopId = null;
        const shopRes = await fetch(
          `https://webapi.depop.com/api/v1/shop/${encodeURIComponent(shopHandlePrefix)}/`,
          { credentials: "include" }
        ).catch(() => null);
        if (shopRes && shopRes.ok) {
          const shopJson = await shopRes.json().catch(() => null);
          shopId = shopJson?.id || shopJson?.userId || shopJson?.shop?.id || null;
        }
        const shopKey = shopId || shopHandlePrefix;
        let offsetId = "";
        for (let page = 0; page < 4; page++) {
          const qs = `limit=100&lang=en${offsetId ? `&offset_id=${encodeURIComponent(offsetId)}` : ""}`;
          const prodRes = await fetch(
            `https://webapi.depop.com/api/v1/shop/${encodeURIComponent(String(shopKey))}/products/?${qs}`,
            { credentials: "include" }
          ).catch(() => null);
          if (!prodRes || !prodRes.ok) break;
          const prodJson = await prodRes.json().catch(() => null);
          const rawList = Array.isArray(prodJson?.products)
            ? prodJson.products
            : Array.isArray(prodJson?.items)
              ? prodJson.items
              : [];
          if (rawList.length === 0) break;

          for (const p of rawList) {
            const st = String(p?.status || "").toUpperCase();
            const isSold = st === "SOLD" || st === "DELETED" || st === "RESERVED" || p?.isSold === true;
            const slug = String(p?.slug || "").trim();
            if (!slug) continue;
            const desc = String(p?.description || "").trim();
            const firstLine = desc
              .split(/\r?\n/)
              .map((s) => s.trim())
              .find((s) => s.length >= 3 && !isDepopNoiseLine(s));
            const pic =
              p?.preview?.["640"] ||
              p?.preview?.["480"] ||
              p?.pictures?.[0]?.["640"] ||
              p?.pictures?.[0]?.[0]?.url ||
              p?.pictures?.[0]?.url ||
              null;
            recordMeta(slug, {
              title: firstLine || "",
              description: desc,
              price: parseDepopApiPrice(p),
              imageUrl: typeof pic === "string" && pic.startsWith("http") ? pic : null,
              sold: isSold,
            });
          }

          const nextOffset = prodJson?.meta?.last_offset_id || prodJson?.meta?.cursor || "";
          if (!nextOffset || nextOffset === offsetId || prodJson?.meta?.end === true) break;
          offsetId = String(nextOffset);
        }
      } catch {
        // continue with DOM + per-item enrichment
      }
    }

    // 2. Capture any remaining DOM links + merge with scroll-step snapshots (virtualization-safe & single-card isolated!)
    captureDepopCardsSnapshot();

    // Infer shopHandlePrefix from repeated slug prefix if we're on a non-profile Depop page
    if (!shopHandlePrefix && depopScrollSnapshots.size >= 3) {
      const prefixCounts = new Map();
      for (const slug of depopScrollSnapshots.keys()) {
        const m = slug.match(/^([a-z0-9._-]+?)-/i);
        if (m?.[1]) {
          const p = m[1].toLowerCase();
          prefixCounts.set(p, (prefixCounts.get(p) || 0) + 1);
        }
      }
      for (const [prefix, cnt] of prefixCounts.entries()) {
        if (cnt >= 3 && cnt >= Math.floor(depopScrollSnapshots.size * 0.5)) {
          shopHandlePrefix = prefix;
          break;
        }
      }
    }

    const domItems = [];
    for (const snap of depopScrollSnapshots.values()) {
      const { slug, cardText, isSoldCard, rawAlt, imgSrc } = snap;
      if (!slug || seen.has(slug)) continue;
      if (isSoldCard || metaBySlug.get(slug)?.sold) continue;

      const imgAlt =
        rawAlt.length >= 8 &&
        !/^(product\s*image|image\s+of|photo\s+of|depop\s+item|listing\s+image)/i.test(rawAlt) &&
        !isDepopNoiseLine(rawAlt) &&
        (!shopHandlePrefix || rawAlt.toLowerCase() !== shopHandlePrefix)
          ? rawAlt
          : "";

      const lines = cardText
        .split("\n")
        .map((s) => s.trim())
        .filter((s) => s.length >= 6 && !isDepopNoiseLine(s));

      const strippedSlug =
        shopHandlePrefix && slug.toLowerCase().startsWith(`${shopHandlePrefix}-`)
          ? slug.slice(shopHandlePrefix.length + 1)
          : slug;
      const slugTitle = stripDepopHash(strippedSlug.replace(/[-_]+/g, " ")).trim();

      const meta = metaBySlug.get(slug);
      const bestTitle = (meta?.title || lines[0] || imgAlt || slugTitle)
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 120);
      if (bestTitle.length < 3) continue;

      seen.add(slug);
      domItems.push({
        externalListingId: slug,
        externalUrl: `https://www.depop.com/products/${slug}/`,
        title: bestTitle,
        description: meta?.description || "",
        price: meta?.price || extractPrice(cardText),
        imageUrl: meta?.imageUrl || imgSrc || null,
      });
    }

    // Add any active API items that weren't yet rendered in the DOM (e.g., paginated beyond viewport)
    for (const [slug, meta] of metaBySlug.entries()) {
      if (meta.sold || seen.has(slug)) continue;
      const strippedSlug =
        shopHandlePrefix && slug.toLowerCase().startsWith(`${shopHandlePrefix}-`)
          ? slug.slice(shopHandlePrefix.length + 1)
          : slug;
      const slugTitle = stripDepopHash(strippedSlug.replace(/[-_]+/g, " ")).trim();
      const cleanTitle = (meta.title || slugTitle).replace(/\s+/g, " ").trim().slice(0, 120);
      if (cleanTitle.length < 3) continue;
      seen.add(slug);
      domItems.push({
        externalListingId: slug,
        externalUrl: `https://www.depop.com/products/${slug}/`,
        title: cleanTitle,
        description: meta.description || "",
        price: meta.price || 0,
        imageUrl: meta.imageUrl || null,
      });
    }

    // 3. Polite same-origin JSON-LD / og:description enrichment for items missing full descriptions
    // (gives us the exact verbatim Command Center title on every Depop listing, up to 200 items!)
    const needsEnrich = domItems.filter((it) => !it.description).slice(0, 200);
    let consecutiveRateLimits = 0;
    const BATCH_SIZE = 2;
    for (let i = 0; i < needsEnrich.length && consecutiveRateLimits < 2; i += BATCH_SIZE) {
      const batch = needsEnrich.slice(i, i + BATCH_SIZE);
      let batchHitLimit = false;
      await Promise.all(
        batch.map(async (it) => {
          if (consecutiveRateLimits >= 2) return;
          try {
            let resp = await fetch(it.externalUrl, { credentials: "include" });
            if (resp.status === 429) {
              await sleep(1500);
              resp = await fetch(it.externalUrl, { credentials: "include" });
            }
            if (resp.status === 429 || resp.status === 403) {
              batchHitLimit = true;
              return;
            }
            if (!resp.ok) return;
            const html = await resp.text();
            let fullDesc = "";
            let ldPrice = 0;

            // Extract <script type="application/ld+json"> Product block
            const ldMatches = html.matchAll(
              /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi
            );
            for (const m of ldMatches) {
              try {
                const parsed = JSON.parse(m[1].trim());
                const objs = Array.isArray(parsed) ? parsed : [parsed];
                for (const o of objs) {
                  if (
                    o &&
                    (o["@type"] === "Product" ||
                      (Array.isArray(o["@type"]) && o["@type"].includes("Product")))
                  ) {
                    if (typeof o.description === "string" && o.description.trim().length > fullDesc.length) {
                      fullDesc = decodeHtml(o.description).trim();
                    }
                    const offerPrice = Number(
                      Array.isArray(o.offers) ? o.offers[0]?.price : o.offers?.price
                    );
                    if (Number.isFinite(offerPrice) && offerPrice > 0) {
                      ldPrice = offerPrice;
                    }
                  }
                }
              } catch {
                // ignore malformed JSON-LD block
              }
            }

            // Fallback: <meta property="og:description" content="...">
            if (!fullDesc) {
              const ogMatch =
                html.match(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']+)["']/i) ||
                html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:description["']/i);
              if (ogMatch?.[1]) {
                fullDesc = decodeHtml(ogMatch[1])
                  .replace(/\s*[-–—]\s*Sold by\s+@[^\s]+.*$/i, "")
                  .trim();
              }
            }

            if (fullDesc) {
              it.description = fullDesc;
              const firstLine = fullDesc
                .split(/\r?\n/)
                .map((s) => s.trim())
                .find((s) => s.length >= 4 && !isDepopNoiseLine(s));
              if (firstLine && firstLine.length >= 4) {
                it.title = firstLine.replace(/\s+/g, " ").trim().slice(0, 120);
              }
            }
            if ((!it.price || it.price <= 0) && ldPrice > 0) {
              it.price = ldPrice;
            }
          } catch {
            // keep cleaned slug title
          }
        })
      );
      if (batchHitLimit) {
        consecutiveRateLimits += 1;
      } else {
        consecutiveRateLimits = 0;
      }
      if (consecutiveRateLimits < 2 && i + BATCH_SIZE < needsEnrich.length) {
        await sleep(200);
      }
    }

    results.push(...domItems);
  } else if (marketplace === "facebook") {
    const seenTitleKeys = new Set();

    const makeStableFbId = (titleStr) => {
      const norm = (titleStr || "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, " ")
        .trim();
      let h = 2166136261;
      for (let i = 0; i < norm.length; i++) {
        h ^= norm.charCodeAt(i);
        h = Math.imul(h, 16777619);
      }
      return `fb-${(h >>> 0).toString(36)}`;
    };

    const extractBestCardImage = (root) => {
      if (!root) return null;
      const imgs = Array.from(root.querySelectorAll("img[src]"));
      let best = null;
      let bestArea = 0;
      for (const img of imgs) {
        const src = (img.getAttribute("src") || "").trim();
        if (!src.startsWith("http") || src.includes("/emoji.php")) continue;
        const rect = img.getBoundingClientRect();
        const w = rect.width || img.naturalWidth || img.width || 0;
        const h = rect.height || img.naturalHeight || img.height || 0;
        if (w < 36 || h < 36) continue;
        const area = w * h;
        if (area > bestArea) {
          bestArea = area;
          best = src;
        }
      }
      return best;
    };

    const isFbNoiseLine = (line) => {
      const t = line.trim();
      if (t.length < 3) return true;
      if (/^\$[\d,.]+$/.test(t) || /^free$/i.test(t)) return true;
      if (
        /^(active|in stock|pending|sold|draft|out of stock|renew|expired)\b/i.test(
          t
        )
      ) {
        return true;
      }
      if (
        /^listed\s+on\b/i.test(t) ||
        /\bclicks?\s+on\s+listing\b/i.test(t) ||
        /^\d+\s+(clicks?|views?|saves?)\b/i.test(t)
      ) {
        return true;
      }
      if (
        /^(mark as sold|mark as pending|mark as available|offer shipping|boost listing|share|view listing|delete|edit|drop price|more|manage|send offer|list in more places|see all help topics|learn more|your listings|search your listings|create new listing|create multiple listings)$/i.test(
          t
        )
      ) {
        return true;
      }
      if (
        /^(boost your listings|keep your listings|this is a preview|sponsored|ad\b)/i.test(
          t
        )
      ) {
        return true;
      }
      return false;
    };

    const extractCleanFbTitle = (cardText, imgAlt) => {
      const lines = (cardText || "")
        .split("\n")
        .map((s) => s.trim())
        .filter((s) => !isFbNoiseLine(s));
      const candidate = lines[0] || (imgAlt || "").trim();
      return candidate.replace(/\s+/g, " ").trim();
    };

    const pushFbListing = ({ extId, externalUrl, title, price, imageUrl }) => {
      const cleanTitle = (title || "").replace(/\s+/g, " ").trim();
      if (cleanTitle.length < 3) return;
      const titleKey = cleanTitle
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, " ")
        .trim();
      const finalId = extId || makeStableFbId(cleanTitle);
      if (seen.has(finalId) || seenTitleKeys.has(titleKey)) return;
      seen.add(finalId);
      seenTitleKeys.add(titleKey);
      results.push({
        externalListingId: finalId,
        externalUrl:
          externalUrl || "https://www.facebook.com/marketplace/you/selling",
        title: cleanTitle,
        price: Number(price) || 0,
        imageUrl: imageUrl || null,
      });
    };

    // Pass 1: Facebook Seller Hub "Your listings" cards (/marketplace/you/selling)
    // Each active listing card has a "Mark as sold" button (and/or "Active · Listed on ...")
    const sellerHubAnchors = [];
    const buttons = Array.from(
      document.querySelectorAll('[role="button"], button')
    );
    for (const btn of buttons) {
      const txt = (btn.innerText || btn.textContent || "").trim().toLowerCase();
      if (txt === "mark as sold") {
        sellerHubAnchors.push(btn);
      }
    }

    const visitedCards = new Set();
    for (const anchor of sellerHubAnchors) {
      let node = anchor.parentElement;
      let card = null;
      for (let up = 0; up < 9 && node && node !== document.body; up++) {
        const markCount = Array.from(
          node.querySelectorAll('[role="button"], button')
        ).filter(
          (b) =>
            (b.innerText || b.textContent || "").trim().toLowerCase() ===
            "mark as sold"
        ).length;
        if (markCount > 1) break;

        const txt = node.innerText || "";
        const hasImg = Boolean(node.querySelector("img[src]"));
        const hasPriceOrFree =
          /\$\s*[0-9,]+/.test(txt) || /\bfree\b/i.test(txt);
        if (hasImg && hasPriceOrFree && txt.length >= 15 && txt.length <= 1600) {
          card = node;
          // Prefer the outermost single-listing card wrapper before hitting the list container
        }
        node = node.parentElement;
      }

      if (!card || visitedCards.has(card)) continue;
      visitedCards.add(card);

      const cardText = card.innerText || "";
      if (
        cardText.includes("Boost your listings to reach more buyers") ||
        cardText.includes("This is a preview of how your ad")
      ) {
        continue;
      }
      if (isSoldOrInactive(cardText)) continue;

      const itemLink = card.querySelector('a[href*="/marketplace/item/"]');
      const href = itemLink?.href || "";
      const idMatch = href.match(/\/marketplace\/item\/(\d+)/i);
      const imageUrl = extractBestCardImage(card);
      const imgAlt = card.querySelector("img[alt]")?.getAttribute("alt") || "";
      const cleanTitle = extractCleanFbTitle(cardText, imgAlt);

      pushFbListing({
        extId: idMatch ? idMatch[1] : null,
        externalUrl: href ? href.split("?")[0] : null,
        title: cleanTitle,
        price: extractPrice(cardText),
        imageUrl,
      });
    }

    // Pass 2: Fallback / profile view using <a href="/marketplace/item/..."> links
    const links = Array.from(
      document.querySelectorAll('a[href*="/marketplace/item/"]')
    );
    for (const link of links) {
      const href = link.href || "";
      const idMatch = href.match(/\/marketplace\/item\/(\d+)/i);
      const extId = idMatch ? idMatch[1] : null;
      if (extId && seen.has(extId)) continue;

      let card = link;
      if ((link.innerText || "").trim().length < 10 && link.parentElement) {
        card = link.parentElement.parentElement || link.parentElement;
      }
      const cardText = card?.innerText || link.innerText || "";
      if (
        cardText.includes("Boost your listings to reach more buyers") ||
        cardText.includes("This is a preview of how your ad")
      ) {
        continue;
      }
      if (isSoldOrInactive(cardText)) continue;

      const imageUrl = extractBestCardImage(card);
      const imgAlt = card?.querySelector("img")?.getAttribute("alt") || "";
      const cleanTitle = extractCleanFbTitle(cardText, imgAlt);

      pushFbListing({
        extId,
        externalUrl: href.split("?")[0],
        title: cleanTitle,
        price: extractPrice(cardText),
        imageUrl,
      });
    }
  }

  return results;
}

async function scanActiveTabAndImport() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id || !tab.url) {
    throw new Error("No active browser tab found.");
  }

  let marketplace = null;
  if (tab.url.includes("poshmark.com")) marketplace = "poshmark";
  else if (tab.url.includes("mercari.com")) marketplace = "mercari";
  else if (tab.url.includes("depop.com")) marketplace = "depop";
  else if (tab.url.includes("facebook.com/marketplace")) marketplace = "facebook";

  if (!marketplace) {
    throw new Error(
      "Open your Poshmark Closet, Mercari Active Listings, Depop Selling Hub, or Facebook Marketplace Selling tab first, then click Scan Current Page."
    );
  }

  if (marketplace === "poshmark") {
    const closetMatch = tab.url.match(/https?:\/\/poshmark\.com\/closet\/([^/?#]+)/i);
    if (closetMatch?.[1]) {
      const normalizedCloset = `https://poshmark.com/closet/${closetMatch[1]}`;
      await saveConfig({ poshmarkClosetUrl: normalizedCloset });
    }
  } else if (marketplace === "depop") {
    const depopHandle = extractDepopHandleFromUrl(tab.url);
    if (depopHandle) {
      await saveConfig({ depopShopUrl: `https://www.depop.com/${depopHandle}/` });
    }
  }

  let listings = [];
  if (marketplace === "depop") {
    // 1. Run directly inside the active Depop tab first (carries Cloudflare clearance + scrolls + enriches JSON-LD!)
    const injected = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: scrapeActiveListingsFromDom,
      args: ["depop"],
    });
    listings = injected?.[0]?.result || [];

    // 2. If user clicked Scan Current Page from a non-shop Depop page (e.g. /sellinghub/ or home page),
    // automatically resolve their Depop shop handle and scan their full shop page in a quiet tab!
    if (listings.length === 0) {
      const handle = extractDepopHandleFromUrl(tab.url) || (await resolveDepopShopHandle());
      if (handle) {
        listings = await fetchDepopShopProductsViaApi(handle, 100);
        if (listings.length === 0) {
          const shopUrl = `https://www.depop.com/${handle}/`;
          const created = await chrome.tabs.create({ url: shopUrl, active: false });
          try {
            await waitForTabLoad(created.id, 2500, 20000);
            const shopInj = await chrome.scripting.executeScript({
              target: { tabId: created.id },
              func: scrapeActiveListingsFromDom,
              args: ["depop"],
            });
            listings = shopInj?.[0]?.result || [];
          } finally {
            if (created?.id) {
              chrome.tabs.remove(created.id).catch(() => {});
            }
          }
        }
      }
    }
  } else {
    const injected = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: scrapeActiveListingsFromDom,
      args: [marketplace],
    });
    listings = injected?.[0]?.result || [];
  }

  if (listings.length === 0) {
    throw new Error(
      `No active ${marketplace} listings detected on this page. Make sure you are on your Closet / Active Listings / Depop Shop page and scroll down to load items.`
    );
  }

  const config = await getConfig();
  const base = (
    config.apiBaseUrl || "https://reseller-command-center-black.vercel.app"
  ).replace(/\/+$/, "");

  const res = await fetch(`${base}/api/extension/import-listings`, {
    method: "POST",
    headers: buildBridgeHeaders(config, true),
    credentials: "include",
    body: JSON.stringify({ marketplace, listings }),
  });

  if (res.status === 401) {
    throw new Error(
      "Owner passcode required — enter your Command Center passcode in Connection Settings below."
    );
  }
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data.error || `Import failed (${res.status})`);
  }

  await refreshJobsCache(Boolean(data.zombieDelistsQueued > 0));
  if (data.matchedCount > 0 || data.zombieDelistsQueued > 0) {
    await broadcastToCommandCenterTabs({
      type: "RCC_JOB_COMPLETED",
      marketplace,
      sku: "",
    });
  }
  if (data.zombieDelistsQueued > 0 && config.autoPilot) {
    runAutoPilotTick().catch(() => {});
  }
  return { ok: true, ...data };
}

async function importStandaloneListings(payload) {
  const config = await getConfig();
  const base = (
    config.apiBaseUrl || "https://reseller-command-center-black.vercel.app"
  ).replace(/\/+$/, "");

  const res = await fetch(`${base}/api/extension/import-listings`, {
    method: "POST",
    headers: buildBridgeHeaders(config, true),
    credentials: "include",
    body: JSON.stringify({
      marketplace: payload.marketplace || "facebook",
      action: "import_standalone",
      listings: Array.isArray(payload.listings) ? payload.listings : [],
    }),
  });

  if (res.status === 401) {
    throw new Error(
      "Owner passcode required — enter your Command Center passcode in Connection Settings below."
    );
  }
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data.error || `Standalone import failed (${res.status})`);
  }
  return { ok: true, ...data };
}

async function markMarketplacePolicyBlocked({
  jobId,
  itemId,
  marketplace,
  rule,
  reason,
}) {
  const config = await getConfig();
  const base = (
    config.apiBaseUrl || "https://reseller-command-center-black.vercel.app"
  ).replace(/\/+$/, "");

  if (itemId && marketplace) {
    try {
      await fetch(`${base}/api/inventory`, {
        method: "POST",
        headers: buildBridgeHeaders(config, true),
        credentials: "include",
        body: JSON.stringify({
          action: "set_marketplace_policy_block",
          itemId,
          marketplace,
          blocked: true,
          rule: rule || `${marketplace.toUpperCase()} Policy Block`,
          reason:
            reason ||
            "Flagged as prohibited by marketplace validation during publishing.",
          source: "manual",
        }),
      });
    } catch (err) {
      console.warn("[RCC] Failed to persist policy block:", err);
    }
  }

  if (jobId) {
    try {
      await updateJobStatus(jobId, "failed", {
        errorMessage:
          reason ||
          `${marketplace || "Marketplace"} flagged this listing as a potential prohibited item — marked Policy Blocked on Inventory.`,
      });
    } catch (err) {
      console.warn("[RCC] Failed to mark blocked job failed:", err);
    }
  }

  await refreshJobsCache(false);
  return { ok: true, policyBlocked: true };
}

async function waitForTabLoad(tabId, settleMs = 2200, timeoutMs = 18000) {
  await new Promise((resolve) => {
    let finished = false;
    const done = () => {
      if (finished) return;
      finished = true;
      chrome.tabs.onUpdated.removeListener(listener);
      resolve();
    };
    const listener = (id, changeInfo) => {
      if (id === tabId && changeInfo.status === "complete") {
        setTimeout(done, settleMs);
      }
    };
    chrome.tabs.onUpdated.addListener(listener);
    setTimeout(done, timeoutMs);
  });
}

/**
 * Resolves the logged-in user's Poshmark Closet URL automatically (zero manual setup):
 * 1. Uses cached `config.poshmarkClosetUrl` if already learned.
 * 2. Scans open `poshmark.com/closet/<user>` tabs.
 * 3. Inspects any open Poshmark tab (or quietly opens `poshmark.com/feed` in a temp background tab)
 *    to read the logged-in user's own My Closet link / handle.
 */
async function resolvePoshmarkClosetUrl() {
  const config = await getConfig();
  if (
    config.poshmarkClosetUrl &&
    /^https:\/\/poshmark\.com\/closet\/[^/?#]+/i.test(config.poshmarkClosetUrl)
  ) {
    return config.poshmarkClosetUrl.replace(/\?.*$/, "");
  }

  const poshTabs = await chrome.tabs.query({ url: "https://poshmark.com/*" });
  for (const t of poshTabs) {
    const m = (t.url || "").match(/https?:\/\/poshmark\.com\/closet\/([^/?#]+)/i);
    if (m?.[1]) {
      const url = `https://poshmark.com/closet/${m[1]}`;
      await saveConfig({ poshmarkClosetUrl: url });
      return url;
    }
  }

  const extractHandleFromPage = () => {
    // 1. Check navbar "My Closet" link explicitly
    const allClosetLinks = Array.from(document.querySelectorAll('a[href*="/closet/"]'));
    for (const a of allClosetLinks) {
      const txt = (a.textContent || "").trim().toLowerCase();
      const href = a.getAttribute("href") || a.href || "";
      if (
        txt.includes("my closet") ||
        a.getAttribute("data-et-name") === "my_closet" ||
        a.closest("header, nav, .header__account-info, .dropdown__menu")
      ) {
        const m = href.match(/\/closet\/([^/?#]+)/i);
        if (m?.[1] && !/^(all|women|men|kids|home)$/i.test(m[1])) {
          return m[1];
        }
      }
    }
    // 2. Fallback: look for logged-in username in embedded JSON / page state
    try {
      const state = window.__INITIAL_STATE__;
      const u =
        state?.$_user?.user?.username ||
        state?.user?.username ||
        state?.session?.user?.username;
      if (typeof u === "string" && u.trim()) return u.trim();
    } catch {
      // ignore
    }
    // 3. Fallback: scan inline script text for logged-in username
    const scripts = Array.from(document.querySelectorAll("script"));
    for (const s of scripts) {
      const txt = s.textContent || "";
      if (txt.includes('"logged_in":true') || txt.includes("$_user")) {
        const m = txt.match(/"username"\s*:\s*"([a-zA-Z0-9_.-]{2,40})"/);
        if (m?.[1]) return m[1];
      }
    }
    return null;
  };

  let tabToInspect = poshTabs.find((t) => t.id);
  let createdTemp = false;
  if (!tabToInspect) {
    tabToInspect = await chrome.tabs.create({
      url: "https://poshmark.com/feed",
      active: false,
    });
    createdTemp = true;
    await waitForTabLoad(tabToInspect.id, 2200, 15000);
  }

  try {
    const res = await chrome.scripting.executeScript({
      target: { tabId: tabToInspect.id },
      func: extractHandleFromPage,
    });
    const handle = res?.[0]?.result;
    if (handle) {
      const url = `https://poshmark.com/closet/${handle}`;
      await saveConfig({ poshmarkClosetUrl: url });
      return url;
    }
  } finally {
    if (createdTemp && tabToInspect?.id) {
      chrome.tabs.remove(tabToInspect.id).catch(() => {});
    }
  }

  return null;
}

async function syncEbayActiveListings() {
  const config = await getConfig();
  const base = (
    config.apiBaseUrl || "https://reseller-command-center-black.vercel.app"
  ).replace(/\/+$/, "");

  const res = await fetch(`${base}/api/ebay/sync`, {
    method: "POST",
    headers: buildBridgeHeaders(config, true),
    credentials: "include",
  });

  if (res.status === 401) {
    throw new Error("Owner passcode required for eBay sync.");
  }
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data.error || `eBay sync failed (${res.status})`);
  }
  return {
    ok: true,
    syncedCount: Number(data.syncedCount || 0),
    createdCount: Number(data.createdCount || 0),
    updatedCount: Number(data.updatedCount || 0),
  };
}

const DEPOP_RESERVED_PATHS = new Set([
  "login", "signin", "signup", "search", "category", "bag", "cart", "checkout",
  "messages", "settings", "help", "about", "sell", "selling", "sellinghub",
  "products", "drafts", "offers", "receipt", "api", "explore", "brands", "kids",
  "menswear", "womenswear", "sale", "gifts", "sports", "trending", "likes",
]);

function extractDepopHandleFromUrl(urlStr) {
  try {
    const u = new URL(String(urlStr || ""));
    if (!/depop\.com$/i.test(u.hostname)) return null;
    const m = u.pathname.match(/^\/([a-z0-9._-]{2,35})\/?$/i);
    if (!m?.[1]) return null;
    const handle = m[1].toLowerCase();
    if (DEPOP_RESERVED_PATHS.has(handle)) return null;
    return handle;
  } catch {
    return null;
  }
}

async function resolveDepopShopHandle() {
  const cfg = await getConfig();
  const savedHandle = extractDepopHandleFromUrl(cfg.depopShopUrl);
  if (savedHandle) return savedHandle;

  // 1. Check any open Depop shop tab (e.g. https://www.depop.com/cb5starsales/)
  try {
    const depopTabs = await chrome.tabs.query({
      url: ["https://www.depop.com/*", "https://depop.com/*"],
    });
    for (const t of depopTabs) {
      const h = extractDepopHandleFromUrl(t.url);
      if (h) {
        await saveConfig({ depopShopUrl: `https://www.depop.com/${h}/` });
        return h;
      }
    }
    // Also inspect any open Depop tab DOM for the logged-in user's shop profile link
    for (const t of depopTabs) {
      if (!t.id) continue;
      try {
        const res = await chrome.scripting.executeScript({
          target: { tabId: t.id },
          func: () => {
            const reserved = new Set([
              "login", "signin", "signup", "search", "category", "bag", "cart", "checkout",
              "messages", "settings", "help", "about", "sell", "selling", "sellinghub",
              "products", "drafts", "offers", "receipt", "api", "explore", "brands", "kids",
              "menswear", "womenswear", "sale", "gifts", "sports", "trending", "likes",
            ]);
            // Look in header/nav for profile avatar link
            const anchors = Array.from(
              document.querySelectorAll('header a[href^="/"], nav a[href^="/"], a[data-testid*="profile" i], a[aria-label*="profile" i]')
            );
            for (const a of anchors) {
              const href = (a.getAttribute("href") || "").split("?")[0];
              const m = href.match(/^\/([a-z0-9._-]{2,35})\/?$/i);
              if (m?.[1] && !reserved.has(m[1].toLowerCase())) {
                return m[1].toLowerCase();
              }
            }
            // Check Next.js __NEXT_DATA__ for authenticated user username
            const nextEl = document.getElementById("__NEXT_DATA__");
            if (nextEl?.textContent) {
              const um = nextEl.textContent.match(/"username"\s*:\s*"([a-z0-9._-]{2,35})"/i);
              if (um?.[1] && !reserved.has(um[1].toLowerCase())) {
                return um[1].toLowerCase();
              }
            }
            return null;
          },
        });
        const handle = res?.[0]?.result;
        if (handle) {
          await saveConfig({ depopShopUrl: `https://www.depop.com/${handle}/` });
          return handle;
        }
      } catch {
        // continue
      }
    }
  } catch {
    // ignore
  }

  // 2. Try Depop authenticated user API endpoints directly with session cookies
  for (const meUrl of [
    "https://webapi.depop.com/api/v2/users/me/",
    "https://www.depop.com/api/v1/auth/me/",
  ]) {
    try {
      const r = await fetch(meUrl, { credentials: "include" });
      if (!r.ok) continue;
      const j = await r.json();
      const raw = j?.username || j?.user?.username || j?.data?.username || "";
      const clean = String(raw || "").trim().toLowerCase();
      if (clean && !DEPOP_RESERVED_PATHS.has(clean)) {
        await saveConfig({ depopShopUrl: `https://www.depop.com/${clean}/` });
        return clean;
      }
    } catch {
      // try next
    }
  }

  return null;
}

/**
 * Fetches active Depop products directly from Depop's Shop API (returns full description,
 * exact slug, direct /products/<slug>/ URL, price, and primary photo with zero background tabs!).
 */
async function fetchDepopShopProductsViaApi(handle, limit = 100) {
  if (!handle) return [];

  const stripDepopHash = (s) => {
    const trimmed = String(s || "").trim();
    const m = trimmed.match(/^(.{6,}?)[-_ ]([a-f0-9]{4})$/i);
    if (m && !/^(19|20)\d{2}$/.test(m[2])) return m[1].trim();
    return trimmed;
  };

  const parseDepopApiPrice = (p) => {
    const candidates = [
      p?.pricing?.discounted_price?.total_price,
      p?.pricing?.discounted_price?.price_breakdown?.price?.amount,
      p?.pricing?.original_price?.price_breakdown?.price?.amount,
      p?.pricing?.original_price?.total_price,
      p?.pricing?.originalPrice?.totalPrice,
      p?.price?.priceAmount,
      p?.priceAmount,
    ];
    for (const c of candidates) {
      const n = Number(c);
      if (Number.isFinite(n) && n > 0) return n;
    }
    return 0;
  };

  // Resolve numeric shopId first (Depop's Shop API requires numeric shop ID!)
  let shopId = null;
  try {
    const shopRes = await fetch(
      `https://webapi.depop.com/api/v1/shop/${encodeURIComponent(handle)}/`,
      { credentials: "include" }
    );
    if (shopRes.ok) {
      const shopData = await shopRes.json();
      shopId = shopData?.id || shopData?.userId || shopData?.shop?.id || null;
    }
  } catch {
    // fallback to handle below
  }

  const shopKeys = shopId ? [String(shopId), handle] : [handle];
  const maxPages = limit > 25 ? 4 : 1;

  for (const shopKey of shopKeys) {
    for (const version of ["v1", "v2"]) {
      try {
        const out = [];
        const seen = new Set();
        let offsetId = "";
        for (let page = 0; page < maxPages; page++) {
          const qs = `limit=${Math.min(limit, 100)}&lang=en${
            offsetId ? `&offset_id=${encodeURIComponent(offsetId)}` : ""
          }`;
          const apiUrl = `https://webapi.depop.com/api/${version}/shop/${encodeURIComponent(shopKey)}/products/?${qs}`;
          const res = await fetch(apiUrl, { credentials: "include" });
          if (!res.ok) break;
          const data = await res.json();
          const rawList = Array.isArray(data?.products)
            ? data.products
            : Array.isArray(data?.items)
              ? data.items
              : [];
          if (rawList.length === 0) break;

          for (const p of rawList) {
            const statusStr = String(p?.status || "").toUpperCase();
            if (statusStr === "SOLD" || statusStr === "DELETED" || statusStr === "RESERVED" || p?.isSold === true) continue;
            const slug = String(p?.slug || "").trim().replace(/^\/+|\/+$/g, "");
            if (!slug || seen.has(slug)) continue;
            seen.add(slug);

            const desc = String(p?.description || "").trim();
            const firstLine = desc
              .split(/\r?\n/)
              .map((s) => s.trim())
              .find((s) => s.length >= 4);
            const strippedSlug = slug.toLowerCase().startsWith(`${handle.toLowerCase()}-`)
              ? slug.slice(handle.length + 1)
              : slug;
            const slugTitle = stripDepopHash(strippedSlug.replace(/[-_]+/g, " "));
            const cleanTitle = (firstLine || slugTitle)
              .replace(/\s+/g, " ")
              .trim()
              .slice(0, 120);

            const rawPrice = parseDepopApiPrice(p);
            const pic =
              p?.preview?.["640"] ||
              p?.preview?.["480"] ||
              p?.pictures?.[0]?.["640"] ||
              p?.pictures?.[0]?.[0]?.url ||
              p?.pictures?.[0]?.url ||
              null;

            out.push({
              externalListingId: slug,
              externalUrl: `https://www.depop.com/products/${slug}/`,
              title: cleanTitle,
              description: desc,
              price: Number.isFinite(rawPrice) ? rawPrice : 0,
              imageUrl: typeof pic === "string" && pic.startsWith("http") ? pic : null,
            });
          }

          const nextOffset = data?.meta?.last_offset_id || data?.meta?.cursor || "";
          if (!nextOffset || nextOffset === offsetId || data?.meta?.end === true) break;
          offsetId = String(nextOffset);
        }
        if (out.length > 0) return out;
      } catch {
        // try next endpoint
      }
    }
  }
  return [];
}

/**
 * Resolves the exact direct `/products/<slug>/` URL of a just-published Depop item
 * by querying the seller's latest 15 shop listings and matching title/description + price.
 */
async function resolveLatestDepopProduct({ title = "", price = 0 } = {}) {
  const handle = await resolveDepopShopHandle();
  if (!handle) return { ok: false, error: "Depop shop handle not detected yet" };

  let products = await fetchDepopShopProductsViaApi(handle, 15);

  // Fallback 1: fetch the shop HTML/API from inside an open Depop browser tab (has Cloudflare cookies!)
  if (products.length === 0) {
    try {
      const depopTabs = await chrome.tabs.query({
        url: ["https://www.depop.com/*", "https://depop.com/*"],
      });
      const liveTab = depopTabs.find((t) => t.id);
      if (liveTab?.id) {
        const res = await chrome.scripting.executeScript({
          target: { tabId: liveTab.id },
          func: async (shopHandle) => {
            const out = [];
            try {
              const r = await fetch(`https://www.depop.com/${encodeURIComponent(shopHandle)}/`, {
                credentials: "include",
              });
              if (!r.ok) return out;
              const html = await r.text();
              const matches = Array.from(html.matchAll(/\/products\/([a-z0-9_-]{4,})\b/gi));
              const seen = new Set();
              for (const m of matches) {
                const slug = m[1];
                if (/^(create|new|drafts?|edit)$/i.test(slug) || seen.has(slug)) continue;
                seen.add(slug);
                const stripped = slug.toLowerCase().startsWith(`${shopHandle.toLowerCase()}-`)
                  ? slug.slice(shopHandle.length + 1)
                  : slug;
                const cleanSlug = stripped
                  .replace(/[-_]+/g, " ")
                  .replace(/\s+[a-f0-9]{4}$/i, "")
                  .trim();
                out.push({
                  externalListingId: slug,
                  externalUrl: `https://www.depop.com/products/${slug}/`,
                  title: cleanSlug,
                  description: "",
                  price: 0,
                });
                if (out.length >= 15) break;
              }
            } catch {
              // ignore
            }
            return out;
          },
          args: [handle],
        });
        products = res?.[0]?.result || [];
      }
    } catch {
      // ignore
    }
  }

  // Fallback 2: direct service-worker HTML fetch
  if (products.length === 0) {
    try {
      const res = await fetch(`https://www.depop.com/${encodeURIComponent(handle)}/`, {
        credentials: "include",
      });
      if (res.ok) {
        const html = await res.text();
        const matches = Array.from(
          html.matchAll(/\/products\/([a-z0-9_-]{4,})\b/gi)
        );
        const seen = new Set();
        for (const m of matches) {
          const slug = m[1];
          if (/^(create|new|drafts?|edit)$/i.test(slug) || seen.has(slug)) continue;
          seen.add(slug);
          const stripped = slug.toLowerCase().startsWith(`${handle.toLowerCase()}-`)
            ? slug.slice(handle.length + 1)
            : slug;
          products.push({
            externalListingId: slug,
            externalUrl: `https://www.depop.com/products/${slug}/`,
            title: stripped.replace(/[-_]+/g, " ").replace(/\s+[a-f0-9]{4}$/i, "").trim(),
            description: "",
            price: 0,
          });
          if (products.length >= 15) break;
        }
      }
    } catch {
      // ignore
    }
  }

  if (products.length === 0) {
    return { ok: false, error: "No active Depop products returned" };
  }

  const tok = (s) =>
    String(s || "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .split(/\s+/)
      .filter((w) => w.length >= 2);
  const targetTokens = new Set(tok(title));
  const targetPrice = Number(price) || 0;

  let best = products[0];
  let bestScore = -1;

  products.forEach((p, idx) => {
    const candTokens = new Set(tok(`${p.title} ${p.description || ""} ${p.externalListingId}`));
    let hit = 0;
    for (const w of targetTokens) {
      if (candTokens.has(w)) hit += 1;
    }
    const overlap = targetTokens.size > 0 ? hit / targetTokens.size : 0;
    const priceBonus =
      targetPrice > 0 && p.price > 0 && Math.abs(p.price - targetPrice) <= 0.5 ? 0.25 : 0;
    // Depop orders newest listings first (index 0)
    const recencyBonus = Math.max(0, 0.2 - idx * 0.04);
    const total = overlap + priceBonus + recencyBonus;
    if (total > bestScore) {
      bestScore = total;
      best = p;
    }
  });

  return {
    ok: true,
    slug: best.externalListingId,
    url: best.externalUrl,
    score: Number(bestScore.toFixed(2)),
  };
}

/**
 * Quietly opens a background tab to Poshmark Closet, Mercari Active Listings, or Depop Shop,
 * runs `scrapeActiveListingsFromDom` (or Depop Shop API), syncs to `/api/extension/import-listings`,
 * and closes any temporary background tab when done.
 */
async function syncMarketplaceListingsBackground(marketplace) {
  if (
    marketplace !== "poshmark" &&
    marketplace !== "mercari" &&
    marketplace !== "depop"
  ) {
    throw new Error(`Background auto-sync not enabled for ${marketplace}`);
  }

  let listings = [];

  if (marketplace === "depop") {
    const depopHandle = await resolveDepopShopHandle();
    if (!depopHandle) {
      throw new Error(
        "Could not detect your Depop shop URL — open your Depop shop page once while signed in."
      );
    }
    // Try fast API path first; only accept if it returned real descriptions, otherwise open real shop tab!
    const apiListings = await fetchDepopShopProductsViaApi(depopHandle, 100);
    if (apiListings.length > 0 && apiListings.some((it) => it.description)) {
      listings = apiListings;
    }

    // Fallback: open the real Depop shop page (https://www.depop.com/<handle>/) with live Cloudflare clearance
    // and run the upgraded DOM + in-page API + JSON-LD description extractor!
    if (listings.length === 0) {
      const shopUrl = `https://www.depop.com/${depopHandle}/`;
      const created = await chrome.tabs.create({ url: shopUrl, active: false });
      try {
        await waitForTabLoad(created.id, 2500, 20000);
        const injected = await chrome.scripting.executeScript({
          target: { tabId: created.id },
          func: scrapeActiveListingsFromDom,
          args: ["depop"],
        });
        listings = injected?.[0]?.result || apiListings;
      } finally {
        if (created?.id) {
          chrome.tabs.remove(created.id).catch(() => {});
        }
      }
    }
  } else {
    let targetUrl = "https://www.mercari.com/mypage/listings/active/";
    if (marketplace === "poshmark") {
      const closetUrl = await resolvePoshmarkClosetUrl();
      if (!closetUrl) {
        throw new Error(
          "Could not detect Poshmark closet URL — open your Poshmark Closet tab once while signed in."
        );
      }
      targetUrl = `${closetUrl}?availability=available`;
    }

    const created = await chrome.tabs.create({ url: targetUrl, active: false });
    try {
      await waitForTabLoad(created.id, 2500, 20000);
      const injected = await chrome.scripting.executeScript({
        target: { tabId: created.id },
        func: scrapeActiveListingsFromDom,
        args: [marketplace],
      });
      listings = injected?.[0]?.result || [];
    } finally {
      if (created?.id) {
        chrome.tabs.remove(created.id).catch(() => {});
      }
    }
  }

  if (listings.length === 0) {
    return {
      ok: true,
      marketplace,
      scannedCount: 0,
      matchedCount: 0,
      unmatchedCount: 0,
    };
  }

  const config = await getConfig();
  const base = (
    config.apiBaseUrl || "https://reseller-command-center-black.vercel.app"
  ).replace(/\/+$/, "");

  const res = await fetch(`${base}/api/extension/import-listings`, {
    method: "POST",
    headers: buildBridgeHeaders(config, true),
    credentials: "include",
    body: JSON.stringify({ marketplace, listings }),
  });

  if (res.status === 401) {
    throw new Error("Owner passcode required for marketplace sync.");
  }
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data.error || `${marketplace} import failed (${res.status})`);
  }

  if (data.zombieDelistsQueued > 0) {
    await refreshJobsCache(true);
    if (config.autoPilot) {
      runAutoPilotTick().catch(() => {});
    }
  }

  return {
    ok: true,
    marketplace,
    scannedCount: Number(data.scannedCount || listings.length),
    matchedCount: Number(data.matchedCount || 0),
    unmatchedCount: Number(data.unmatchedCount || 0),
    zombieDelistsQueued: Number(data.zombieDelistsQueued || 0),
    mercariAudit: data.mercariAudit || null,
  };
}

/**
 * Audits ALL active Mercari listings to detect which ones are currently on
 * "Free shipping / Ship on your own" vs "Buyer pays · Mercari prepaid label",
 * then syncs the status back to Command Center's Mercari Prepaid Audit Tracker!
 */
async function auditMercariShippingBackground() {
  const config = await getConfig();
  const base = (
    config.apiBaseUrl || "https://reseller-command-center-black.vercel.app"
  ).replace(/\/+$/, "");

  // 1. Fetch all active Mercari listings already linked in Command Center (covers all 350+ items even across pages!)
  const byId = new Map();
  try {
    const knownRes = await fetch(`${base}/api/extension/import-listings?marketplace=mercari`, {
      headers: buildBridgeHeaders(config, false),
      credentials: "include",
    });
    if (knownRes.ok) {
      const knownJson = await knownRes.json();
      for (const item of knownJson.activeListings || []) {
        const m =
          String(item.externalListingId || "").match(/(?:^|[^a-z0-9])(m\d{9,13})(?:$|[^a-z0-9])/i) ||
          String(item.externalUrl || "").match(/(?:^|[^a-z0-9])(m\d{9,13})(?:$|[^a-z0-9])/i);
        if (!m) continue;
        const extId = m[1];
        byId.set(extId, {
          externalListingId: extId,
          externalUrl: `https://www.mercari.com/us/item/${extId}/`,
          title: item.title || item.sku || extId,
          sku: item.sku || null,
          price: Number(item.listedPrice || 0) || 0,
          shippingMode: null,
          shippingPrice: null,
          shippingDetail: null,
        });
      }
    }
  } catch (err) {
    console.warn("[RCC Mercari Audit] Failed to load known Mercari listings:", err);
  }

  // 2. Open a background Mercari tab to scrape active cards AND run same-origin item shipping checks
  const created = await chrome.tabs.create({
    url: "https://www.mercari.com/mypage/listings/active/",
    active: false,
  });

  let auditedListings = [];
  try {
    await waitForTabLoad(created.id, 2500, 22000);

    // Scrape any live cards visible on /mypage/listings/active/
    const scrapedRes = await chrome.scripting.executeScript({
      target: { tabId: created.id },
      func: scrapeActiveListingsFromDom,
      args: ["mercari"],
    });
    const scraped = scrapedRes?.[0]?.result || [];
    for (const s of scraped) {
      const extId = String(s.externalListingId || "").trim();
      if (!extId) continue;
      const prev = byId.get(extId);
      byId.set(extId, {
        ...(prev || {}),
        ...s,
        title: prev?.title || s.title,
        sku: prev?.sku || s.sku || null,
      });
    }

    const combined = Array.from(byId.values());
    if (combined.length === 0) {
      return {
        ok: true,
        auditedCount: 0,
        freeOrOwnCount: 0,
        prepaidCount: 0,
        unknownCount: 0,
      };
    }

    // 3. Same-origin batched fetch of /us/item/<mID>/ for every listing whose shippingMode is still unknown
    const auditInTab = async (items) => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const parseShippingFromItemHtml = (html) => {
        if (!html || typeof html !== "string") return null;
        // 1. Structured JSON fields in Mercari SSR payload
        const payerObj = html.match(/"shippingPayer"\s*:\s*\{[^}]{0,180}\}/i)?.[0] || "";
        const payerCode = payerObj.match(/"code"\s*:\s*"([^"]+)"/i)?.[1]?.toLowerCase() || "";
        const payerId = Number(payerObj.match(/"id"\s*:\s*(\d+)/)?.[1] || 0);
        const payerFlat = html.match(/"shippingPayerId"\s*:\s*(\d+)/)?.[1];
        const feeCentsMatch = html.match(/"shippingFee"\s*:\s*(\d+(?:\.\d+)?)/i);
        const isFreeFlag = /"isFreeShipping"\s*:\s*true/i.test(html);
        const shipClassName =
          html.match(/"shippingClass"\s*:\s*\{[^}]{0,240}"name"\s*:\s*"([^"]+)"/i)?.[1] ||
          html.match(/"shippingMethod"\s*:\s*\{[^}]{0,240}"name"\s*:\s*"([^"]+)"/i)?.[1] ||
          "";

        const isSellerPayer =
          isFreeFlag ||
          payerCode === "seller" ||
          payerCode === "free" ||
          payerId === 1 ||
          payerFlat === "1" ||
          /ship on your own|seller pays/i.test(shipClassName);

        const isBuyerPayer =
          payerCode === "buyer" ||
          payerId === 2 ||
          payerFlat === "2";

        let dollarFee = 0;
        if (feeCentsMatch) {
          const rawFee = Number(feeCentsMatch[1]);
          if (Number.isFinite(rawFee) && rawFee > 0) {
            // Mercari stores shippingFee in cents (e.g. 599 -> $5.99) when >= 100
            dollarFee = rawFee >= 100 ? Math.round(rawFee) / 100 : rawFee;
          }
        }

        if (isSellerPayer) {
          return {
            shippingMode: "free_or_own",
            shippingPrice: 0,
            shippingDetail: shipClassName
              ? `${shipClassName} (Free shipping)`
              : "Free shipping / Ship on your own",
          };
        }
        if (isBuyerPayer) {
          return {
            shippingMode: "prepaid_verified",
            shippingPrice: dollarFee,
            shippingDetail:
              shipClassName && dollarFee > 0
                ? `${shipClassName} · $${dollarFee.toFixed(2)}`
                : dollarFee > 0
                  ? `Buyer pays · $${dollarFee.toFixed(2)}`
                  : shipClassName || "Buyer pays · Mercari prepaid label",
          };
        }

        // 2. Fallback: visible text patterns on SSR item page
        const plusFee = html.match(/\+\s*\$\s*(\d+(?:\.\d{2})?)\s*(?:delivery|shipping)/i);
        if (plusFee) {
          const f = Number(plusFee[1]);
          if (Number.isFinite(f) && f > 0) {
            return {
              shippingMode: "prepaid_verified",
              shippingPrice: f,
              shippingDetail: `Buyer pays · $${f.toFixed(2)}`,
            };
          }
        }
        if (/"Free shipping"|>\s*Free shipping\s*</i.test(html)) {
          return {
            shippingMode: "free_or_own",
            shippingPrice: 0,
            shippingDetail: "Free shipping / Ship on your own",
          };
        }
        return null;
      };

      const out = [];
      const CONCURRENCY = 6;
      for (let i = 0; i < items.length; i += CONCURRENCY) {
        const batch = items.slice(i, i + CONCURRENCY);
        const resBatch = await Promise.all(
          batch.map(async (entry) => {
            if (entry.shippingMode === "free_or_own" || entry.shippingMode === "prepaid_verified") {
              return entry;
            }
            try {
              const resp = await fetch(`/us/item/${entry.externalListingId}/`, {
                credentials: "include",
              });
              if (!resp.ok) return entry;
              const html = await resp.text();
              const parsed = parseShippingFromItemHtml(html);
              if (parsed) {
                return { ...entry, ...parsed };
              }
            } catch {
              // ignore transient fetch errors
            }
            return entry;
          })
        );
        out.push(...resBatch);
        if (i + CONCURRENCY < items.length) {
          await sleep(110);
        }
      }
      return out;
    };

    const enrichedRes = await chrome.scripting.executeScript({
      target: { tabId: created.id },
      func: auditInTab,
      args: [combined],
    });
    auditedListings = enrichedRes?.[0]?.result || combined;
  } finally {
    if (created?.id) {
      chrome.tabs.remove(created.id).catch(() => {});
    }
  }

  // 4. Persist audited statuses in chunks of 150 to /api/extension/import-listings
  let totalFreeOrOwn = 0;
  let totalPrepaid = 0;
  let totalUnknown = 0;
  let totalMatched = 0;

  for (let i = 0; i < auditedListings.length; i += 150) {
    const chunk = auditedListings.slice(i, i + 150);
    const res = await fetch(`${base}/api/extension/import-listings`, {
      method: "POST",
      headers: buildBridgeHeaders(config, true),
      credentials: "include",
      body: JSON.stringify({ marketplace: "mercari", listings: chunk }),
    });
    if (res.status === 401) {
      throw new Error("Owner passcode required for Mercari shipping audit.");
    }
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.error || `Mercari shipping audit failed (${res.status})`);
    }
    totalMatched += Number(data.matchedCount || 0);
    totalFreeOrOwn += Number(data.mercariAudit?.freeOrOwnCount || 0);
    totalPrepaid += Number(data.mercariAudit?.prepaidCount || 0);
    totalUnknown += Number(data.mercariAudit?.unknownCount || 0);
  }

  await broadcastToCommandCenterTabs({
    type: "RCC_JOB_COMPLETED",
    marketplace: "mercari",
    sku: "",
  });

  return {
    ok: true,
    auditedCount: auditedListings.length,
    matchedCount: totalMatched,
    freeOrOwnCount: totalFreeOrOwn,
    prepaidCount: totalPrepaid,
    unknownCount: totalUnknown,
  };
}

/**
 * Hands-free active listings sync across eBay (API), Poshmark, Mercari, and Depop
 * (Facebook stays manual). Collision-safe: skips background browser scraping
 * while an Auto-Pilot cross-list or 10-min sale check is actively running.
 */
async function runFullMarketplaceSync({
  includeEbay = true,
  includePoshmark = true,
  includeMercari = true,
  includeDepop = true,
  manual = false,
} = {}) {
  if (inventorySyncBusy) {
    return { ok: true, skipped: true, message: "Marketplace sync already running." };
  }
  if (
    !manual &&
    (includePoshmark || includeMercari || includeDepop) &&
    (autoPilotBusy || saleWatchBusy || watchedPublishTabs.size > 0)
  ) {
    return {
      ok: true,
      skipped: true,
      message: "Deferred sync — cross-list or sale watcher is currently active.",
    };
  }

  inventorySyncBusy = true;
  const result = {
    at: new Date().toISOString(),
    ebaySynced: null,
    poshScanned: null,
    poshMatched: null,
    mercariScanned: null,
    mercariMatched: null,
    depopScanned: null,
    depopMatched: null,
    errors: [],
  };

  try {
    if (includeEbay) {
      try {
        const eb = await syncEbayActiveListings();
        result.ebaySynced = eb.syncedCount;
      } catch (err) {
        result.errors.push(`eBay: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    if (includePoshmark) {
      try {
        const pm = await syncMarketplaceListingsBackground("poshmark");
        result.poshScanned = pm.scannedCount;
        result.poshMatched = pm.matchedCount;
      } catch (err) {
        result.errors.push(
          `Poshmark: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }

    if (includeMercari) {
      try {
        const mc = await syncMarketplaceListingsBackground("mercari");
        result.mercariScanned = mc.scannedCount;
        result.mercariMatched = mc.matchedCount;
      } catch (err) {
        result.errors.push(
          `Mercari: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }

    if (includeDepop) {
      try {
        const dp = await syncMarketplaceListingsBackground("depop");
        result.depopScanned = dp.scannedCount;
        result.depopMatched = dp.matchedCount;
      } catch (err) {
        result.errors.push(
          `Depop: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }

    const parts = [];
    if (result.ebaySynced !== null) parts.push(`eBay ${result.ebaySynced}`);
    if (result.poshScanned !== null) {
      parts.push(`Posh ${result.poshScanned} (${result.poshMatched} linked)`);
    }
    if (result.mercariScanned !== null) {
      parts.push(`Mercari ${result.mercariScanned} (${result.mercariMatched} linked)`);
    }
    if (result.depopScanned !== null) {
      parts.push(`Depop ${result.depopScanned} (${result.depopMatched} linked)`);
    }

    const summaryText =
      parts.length > 0
        ? parts.join(" · ")
        : result.errors.length > 0
          ? result.errors.join(" | ")
          : "Sync complete";

    const storedPrev = (await chrome.storage.local.get(["rccLastMarketplaceSync"]))
      .rccLastMarketplaceSync || {};
    const mergedRecord = {
      ...storedPrev,
      at: result.at,
      ...(result.ebaySynced !== null ? { ebaySynced: result.ebaySynced, ebayAt: result.at } : {}),
      ...(result.poshScanned !== null
        ? {
            poshScanned: result.poshScanned,
            poshMatched: result.poshMatched,
            poshAt: result.at,
          }
        : {}),
      ...(result.mercariScanned !== null
        ? {
            mercariScanned: result.mercariScanned,
            mercariMatched: result.mercariMatched,
            mercariAt: result.at,
          }
        : {}),
      ...(result.depopScanned !== null
        ? {
            depopScanned: result.depopScanned,
            depopMatched: result.depopMatched,
            depopAt: result.at,
          }
        : {}),
      summary: summaryText,
      errors: result.errors,
    };

    await chrome.storage.local.set({ rccLastMarketplaceSync: mergedRecord });
    await broadcastToCommandCenterTabs({
      type: "RCC_JOB_COMPLETED",
      marketplace: "all",
      sku: summaryText,
    });

    return {
      ok: result.errors.length === 0 || parts.length > 0,
      ...result,
      lastMarketplaceSync: mergedRecord,
      message:
        result.errors.length > 0
          ? `${summaryText} (Note: ${result.errors.join("; ")})`
          : `Synced ${summaryText}`,
    };
  } finally {
    inventorySyncBusy = false;
  }
}

/**
 * Injected into Poshmark My Sales (/order/sales) or Mercari My Listings (Sold -> Complete & In progress).
 * Auto-scrolls to load all historical sales and extracts order ID, title, gross price, fees, date, and status.
 */
async function scrapeSoldOrdersFromDom(marketplace) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const results = [];
  const seen = new Set();

  function parseDateFromText(text) {
    const raw = String(text || "");
    const now = new Date();
    // 1. "Oct 14, 2026" or "Oct 14 2026" or "October 14, 2026"
    const mFull = raw.match(
      /\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t|tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?\s+(\d{1,2}),?\s+(20\d{2})\b/i
    );
    if (mFull) {
      const ms = Date.parse(`${mFull[1]} ${mFull[2]}, ${mFull[3]}`);
      if (!Number.isNaN(ms)) return new Date(ms).toISOString();
    }
    // 2. "MM/DD/YYYY" or "MM/DD/YY"
    const mSlash = raw.match(/\b(0?[1-9]|1[0-2])\/(0?[1-9]|[12]\d|3[01])\/(20\d{2}|\d{2})\b/);
    if (mSlash) {
      const yr = mSlash[3].length === 2 ? `20${mSlash[3]}` : mSlash[3];
      const ms = Date.parse(`${yr}-${mSlash[1].padStart(2, "0")}-${mSlash[2].padStart(2, "0")}T12:00:00Z`);
      if (!Number.isNaN(ms)) return new Date(ms).toISOString();
    }
    // 3. "YYYY-MM-DD"
    const mIso = raw.match(/\b(20\d{2})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])\b/);
    if (mIso) {
      const ms = Date.parse(`${mIso[0]}T12:00:00Z`);
      if (!Number.isNaN(ms)) return new Date(ms).toISOString();
    }
    // 4. "Oct 14" (no year -> infer current or prior year)
    const mShort = raw.match(
      /\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)\.?\s+(\d{1,2})\b/i
    );
    if (mShort) {
      let yr = now.getFullYear();
      let ms = Date.parse(`${mShort[1]} ${mShort[2]}, ${yr}`);
      if (!Number.isNaN(ms)) {
        if (ms > now.getTime() + 2 * 86400000) {
          yr -= 1;
          ms = Date.parse(`${mShort[1]} ${mShort[2]}, ${yr}`);
        }
        if (!Number.isNaN(ms)) return new Date(ms).toISOString();
      }
    }
    // 5. Relative timestamps on brand-new Poshmark / Mercari / Etsy orders
    //    ("just now", "5 mins ago", "2 hours ago", "today", "yesterday")
    const mRelMin = raw.match(/\b(\d{1,3})\s*(?:min(?:ute)?s?|m)\s+ago\b/i);
    if (mRelMin) {
      return new Date(now.getTime() - Number(mRelMin[1]) * 60_000).toISOString();
    }
    const mRelHr = raw.match(/\b(\d{1,2})\s*(?:hr|hour|h)s?\s+ago\b/i);
    if (mRelHr) {
      return new Date(now.getTime() - Number(mRelHr[1]) * 3_600_000).toISOString();
    }
    if (/\b(?:an?\s+hour|1\s*h)\s+ago\b/i.test(raw)) {
      return new Date(now.getTime() - 3_600_000).toISOString();
    }
    const mRelDay = raw.match(/\b(\d{1,2})\s*(?:days?|d)\s+ago\b/i);
    if (mRelDay) {
      return new Date(now.getTime() - Number(mRelDay[1]) * 86_400_000).toISOString();
    }
    if (/\ba\s+day\s+ago\b/i.test(raw)) {
      return new Date(now.getTime() - 86_400_000).toISOString();
    }
    if (/\b(?:just\s+now|seconds?\s+ago|a\s+moment\s+ago|today)\b/i.test(raw)) {
      return now.toISOString();
    }
    if (/\byesterday\b/i.test(raw)) {
      return new Date(now.getTime() - 86_400_000).toISOString();
    }
    return null;
  }

  function extractDollars(text) {
    const matches = Array.from(String(text || "").matchAll(/\$\s*([0-9,]+(?:\.[0-9]{1,2})?)/g));
    return matches
      .map((m) => Number(m[1].replace(/,/g, "")))
      .filter((n) => Number.isFinite(n) && n >= 0);
  }

  function inferStatus(text, fallback = "shipped") {
    const rawLower = String(text || "").toLowerCase();
    // Strip UI button/action labels so buttons like Etsy's "Complete order" / "Mark complete"
    // or "Mark as shipped" never misclassify an unshipped order as shipped!
    const lower = rawLower
      .replace(
        /\b(?:mark\s+(?:as\s+)?(?:complete|completed|shipped)|complete\s+order|confirm\s+shipment|get\s+shipping\s+labels?|update\s+progress)\b/g,
        " "
      )
      .replace(/\s+/g, " ");

    if (/\bcancel(?:ed|led)\b/.test(lower)) return "unpaid";
    if (/\b(return(?:ed)?|refund(?:ed)?)\b/.test(lower)) return "returned";

    // Explicit unshipped signals (must NOT match generic "in progress" or "order placed" which also appear on shipped/completed cards!)
    const explicitlyNeedsShip =
      /\b(needs?\s+shipping|please\s+ship|ready\s+to\s+ship|pending\s+shipment|awaiting\s+shipment|not\s+shipped|ship\s+by|to\s+ship|print\s+label|create\s+label|waiting\s+for\s+(?:seller\s+to\s+)?ship(?:ment)?|prepare\s+to\s+ship|drop\s+off\s+by|overdue)\b/.test(
        lower
      );

    // Check shipped / in-transit / delivered / awaiting-rating / completed FIRST
    // (NOTE: never match bare verb "complete" — only "completed" or "order/sale/transaction complete")
    const explicitlyShippedOrDone =
      /\b(delivered|completed|order\s+complete|sale\s+complete|item\s+shipped|in\s+transit|out\s+for\s+delivery|dropped\s+off|carrier\s+picked|carrier\s+has|on\s+its\s+way|arriving|accepted|rated|rate\s+buyer|please\s+rate|waiting\s+for\s+(?:buyer|rating)|awaiting\s+rating|funds\s+released|transaction\s+complete)\b/.test(
        lower
      ) ||
      (/\bshipped\b/.test(lower) && !/\bnot\s+shipped\b/.test(lower));

    if (explicitlyShippedOrDone) {
      return "shipped";
    }
    if (explicitlyNeedsShip) {
      return "to_ship";
    }
    return fallback;
  }

  async function autoScrollAll(itemSelector) {
    let lastCount = document.querySelectorAll(itemSelector).length;
    let lastHeight = document.body.scrollHeight;
    let stable = 0;

    for (let step = 0; step < 20; step++) {
      window.scrollTo({ top: document.body.scrollHeight, behavior: "instant" });
      const moreBtn = Array.from(document.querySelectorAll("button, a")).find((b) => {
        if (b.disabled) return false;
        const r = b.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) return false;
        const t = (b.textContent || "").trim().toLowerCase();
        return t === "load more" || t === "show more" || t === "see more" || t === "view more";
      });
      if (moreBtn) moreBtn.click();
      await sleep(750);

      const nextCount = document.querySelectorAll(itemSelector).length;
      const nextHeight = document.body.scrollHeight;
      if (nextCount === lastCount && nextHeight === lastHeight) {
        stable += 1;
        if (stable >= 2) break;
      } else {
        stable = 0;
        lastCount = nextCount;
        lastHeight = nextHeight;
      }
    }
    window.scrollTo({ top: 0, behavior: "instant" });
  }

  if (marketplace === "poshmark") {
    const pmUrl = window.location.href.toLowerCase();
    const isPmSoldPage =
      pmUrl.includes("/seller-hub/sales") ||
      pmUrl.includes("/order/sales") ||
      pmUrl.includes("/orders/sales") ||
      pmUrl.includes("/my-sales") ||
      pmUrl.includes("sold_out");
    if (!isPmSoldPage) {
      return [];
    }

    // Wait up to 7s for Poshmark's Vue app (Seller Hub table or legacy /order/sales) to render rows
    const pmOrderSelector =
      'table tbody tr, [role="row"], a[href*="/order/sales/"], a[href*="/sales/"], a[href*="/order/"], a[href*="/listing/"], img[src*="/posts/"]';
    const pmWaitStart = Date.now();
    while (Date.now() - pmWaitStart < 7000) {
      const hasTableRows = Array.from(
        document.querySelectorAll('table tbody tr, [role="row"]')
      ).some((r) => /\$\s*\d/.test(r.innerText || ""));
      const hasOrders =
        hasTableRows ||
        Array.from(
          document.querySelectorAll('a[href*="/order/"], a[href*="/sales/"]')
        ).some((a) => /[0-9a-f]{24}/i.test(a.getAttribute("href") || "")) ||
        document.querySelectorAll('img[src*="/posts/"]').length > 0;
      if (hasOrders) break;
      await sleep(350);
    }

    await autoScrollAll(pmOrderSelector);

    const simpleHash = (str) => {
      let h = 2166136261;
      for (let i = 0; i < str.length; i++) {
        h ^= str.charCodeAt(i);
        h = Math.imul(h, 16777619);
      }
      return (h >>> 0).toString(36);
    };

    const parsePoshmarkOrderCard = (card, orderId, listingId, opts = {}) => {
      if (!orderId || seen.has(orderId)) return;
      const cardText = (card?.innerText || "").trim();
      const cardImg =
        card?.querySelector('img[src*="/posts/"]') || card?.querySelector("img");
      const rawAlt = (cardImg?.getAttribute("alt") || "").trim();
      const imgAlt =
        rawAlt.length >= 4 &&
        !/^(listing|product|item|photo|image|avatar|user|profile|thumbnail)$/i.test(rawAlt)
          ? rawAlt
          : "";
      const rawImgSrc =
        cardImg?.currentSrc ||
        cardImg?.getAttribute("src") ||
        cardImg?.getAttribute("data-src") ||
        "";
      const imageUrl = /^https?:\/\//i.test(rawImgSrc) ? rawImgSrc : null;
      const lines = cardText
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(
          (s) =>
            s.length >= 3 &&
            !/^\$/.test(s) &&
            !/^@/.test(s) &&
            !/^\d{1,3}$/.test(s) &&
            !/^(order|sold|shipped|delivered|cancelled|canceled|returned|pending|processing|earnings|net|total|buyer|size\s*:|qty|view|track|awaiting|needs shipping|in transit|closet|show|actions|download label)/i.test(
              s
            ) &&
            !/^(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\b/i.test(s) &&
            !/^\d{1,2}\/\d{1,2}\/\d{2,4}$/.test(s)
        );
      const preferredTitle = (opts.titleHint || "").replace(/\s+/g, " ").trim();
      const title = (preferredTitle || imgAlt || lines[0] || "").replace(/\s+/g, " ").trim();
      if (title.length < 3) return;

      const prices = extractDollars(cardText);
      const gross = prices.find((p) => p > 0) ?? 0;
      const earnMatch = cardText.match(
        /(?:earnings|you earn|net earnings)[^\n$]*\$\s*([0-9,]+(?:\.[0-9]{1,2})?)/i
      );
      let fees = null;
      if (earnMatch && gross > 0) {
        const earnings = Number(earnMatch[1].replace(/,/g, ""));
        if (Number.isFinite(earnings) && earnings >= 0 && earnings <= gross) {
          fees = Math.round((gross - earnings) * 100) / 100;
        }
      } else if (opts.secondPriceIsEarnings && prices.length >= 2 && gross > 0) {
        const earnings = prices[1];
        if (Number.isFinite(earnings) && earnings >= 0 && earnings <= gross) {
          fees = Math.round((gross - earnings) * 100) / 100;
        }
      }

      seen.add(orderId);
      results.push({
        externalOrderId: orderId,
        externalListingId: listingId || null,
        title,
        imageUrl,
        quantity: opts.quantity ?? 1,
        grossSalePrice: gross,
        marketplaceFees: fees,
        shippingCost: 0,
        fulfillmentStatus: inferStatus(cardText, "shipped"),
        soldAt: parseDateFromText(cardText),
      });
    };

    // Strategy 0: Poshmark Seller Hub My Sales table (/seller-hub/sales)
    if (pmUrl.includes("/seller-hub/sales")) {
      const tableRows = Array.from(
        document.querySelectorAll('table tbody tr, [role="row"]')
      ).filter((row) => {
        if (row.querySelector("th")) return false;
        const txt = (row.innerText || "").trim();
        return /\$\s*\d/.test(txt) && txt.length >= 12;
      });

      for (const row of tableRows) {
        const cells = Array.from(row.querySelectorAll('td, [role="cell"]'));
        const rowHtml = row.innerHTML || "";
        const rowText = (row.innerText || "").trim();
        const img = row.querySelector("img");
        const imgUrl =
          img?.currentSrc || img?.getAttribute("src") || img?.getAttribute("data-src") || "";
        const postIdMatch = imgUrl.match(/\/posts\/(?:\d{4}\/\d{2}\/\d{2}\/)?([0-9a-f]{24})/i);
        const listingLinkMatch = (
          row.querySelector('a[href*="/listing/"]')?.getAttribute("href") || ""
        ).match(/([0-9a-f]{24})/i);
        const listingId = listingLinkMatch?.[1] || postIdMatch?.[1] || null;

        const orderLinkMatch = (
          row.querySelector('a[href*="/order/"], a[href*="/sales/"]')?.getAttribute("href") || ""
        ).match(/([0-9a-f]{24})/i);
        const htmlHexMatch = rowHtml.match(
          /(?:order[_-]?id|\/order\/sales\/|\/order\/)[^0-9a-f]{0,12}([0-9a-f]{24})/i
        );

        // Extract quantity from the Item(s) numeric column
        let qty = 1;
        for (const c of cells) {
          const ct = (c.innerText || "").trim();
          if (/^\d{1,3}$/.test(ct)) {
            const n = Number(ct);
            if (n >= 1 && n <= 999) {
              qty = n;
              break;
            }
          }
        }

        // Extract full title from Order cell (prefer title attribute / img alt / first clean text line)
        const orderCell =
          cells.find((c) => c.querySelector("img") || (c.innerText || "").includes("@")) || row;
        const titledEl = orderCell.querySelector("[title]");
        const attrTitle = (titledEl?.getAttribute("title") || "").trim();
        const altTitle = (img?.getAttribute("alt") || "").trim();
        const orderCellLines = (orderCell.innerText || "")
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(
            (s) =>
              s.length >= 3 &&
              !/^@/.test(s) &&
              !/^size\s*:/i.test(s) &&
              !/^(closet|show|bundle)$/i.test(s)
          );
        const titleHint =
          (attrTitle.length >= 4 ? attrTitle : "") ||
          (altTitle.length >= 4 && !/^(listing|product|item|photo|image)$/i.test(altTitle)
            ? altTitle
            : "") ||
          orderCellLines[0] ||
          "";

        const buyerMatch = rowText.match(/@([a-z0-9_.-]+)/i);
        const dateStr = parseDateFromText(rowText) || "";
        const firstPrice = extractDollars(rowText)[0] ?? 0;
        const orderId =
          orderLinkMatch?.[1] ||
          htmlHexMatch?.[1] ||
          listingId ||
          `PM-SH-${simpleHash(`${buyerMatch?.[1] || ""}|${dateStr.slice(0, 10)}|${firstPrice}|${titleHint.slice(0, 40)}`)}`;

        parsePoshmarkOrderCard(row, orderId, listingId, {
          titleHint,
          quantity: qty,
          secondPriceIsEarnings: true,
        });
      }
    }

    // Strategy 1A: Poshmark My Sales (/order/sales) order links (24-hex OR alphanumeric order IDs)
    const orderLinks = Array.from(
      document.querySelectorAll(
        'a[href*="/order/sales/"], a[href*="/sales/"], a[href*="/order/"], a[href*="/sale/"]'
      )
    ).filter((a) => {
      const h = (a.getAttribute("href") || "").toLowerCase();
      if (
        h.includes("/order/purchases") ||
        h.includes("/purchases/") ||
        h.endsWith("/order/sales") ||
        h.endsWith("/order/sales/") ||
        h.includes("/help") ||
        h.includes("/support")
      ) {
        return false;
      }
      return (
        /[0-9a-f]{24}/i.test(h) ||
        /\/(?:order\/sales|orders\/sales|order|sales|sale)\/[a-z0-9_-]{6,}/i.test(h)
      );
    });

    for (const link of orderLinks) {
      const href = link.getAttribute("href") || "";
      const idMatch =
        href.match(/([0-9a-f]{24})/i) ||
        href.match(/\/(?:order\/sales|orders\/sales|order|sales|sale)\/([a-z0-9_-]{6,})/i);
      const orderId = idMatch ? idMatch[1] : "";
      if (!orderId || seen.has(orderId)) continue;

      let card = link.parentElement;
      for (let up = 0; up < 6 && card && card !== document.body; up++) {
        const txt = (card.innerText || "").trim();
        const rect = card.getBoundingClientRect();
        if (txt.length >= 20 && rect.height >= 40 && rect.height <= 650) {
          break;
        }
        card = card.parentElement;
      }
      if (!card || card === document.body) card = link;
      const listingLink = card.querySelector('a[href*="/listing/"]');
      const listingMatch = (listingLink?.getAttribute("href") || "").match(/([0-9a-f]{24})/i);
      const anyImg = card.querySelector("img");
      const anyImgUrl =
        anyImg?.currentSrc || anyImg?.getAttribute("src") || anyImg?.getAttribute("data-src") || "";
      const imgSrcMatch = anyImgUrl.match(/\/posts\/(?:\d{4}\/\d{2}\/\d{2}\/)?([0-9a-f]{24})/i);
      const listingId = listingMatch?.[1] || imgSrcMatch?.[1] || null;
      parsePoshmarkOrderCard(card, orderId, listingId);
    }

    // Strategy 1B: Walk up from every non-icon product thumbnail on /order/sales (works even when Vue uses click handlers & any CDN URL)
    if (results.length === 0 && !pmUrl.includes("sold_out")) {
      const simpleHash = (str) => {
        let h = 2166136261;
        for (let i = 0; i < str.length; i++) {
          h ^= str.charCodeAt(i);
          h = Math.imul(h, 16777619);
        }
        return (h >>> 0).toString(36);
      };

      const candidateImgs = Array.from(document.querySelectorAll("img")).filter((img) => {
        const src = (
          img.currentSrc ||
          img.getAttribute("src") ||
          img.getAttribute("data-src") ||
          ""
        ).toLowerCase();
        if (!src || src.startsWith("data:")) return false;
        if (/avatar|profile|logo|icon|badge|spinner|placeholder|users\//i.test(src)) return false;
        const r = img.getBoundingClientRect();
        const w = r.width || img.naturalWidth || img.width || 0;
        const h = r.height || img.naturalHeight || img.height || 0;
        return w >= 36 && h >= 36;
      });

      const seenCards = new Set();
      for (const img of candidateImgs) {
        const src =
          img.currentSrc || img.getAttribute("src") || img.getAttribute("data-src") || "";
        const postIdMatch = src.match(/\/posts\/(?:\d{4}\/\d{2}\/\d{2}\/)?([0-9a-f]{24})/i);
        const listingId = postIdMatch?.[1] || null;

        let card = img.parentElement;
        let bestCard = null;
        for (let up = 0; up < 7 && card && card !== document.body; up++) {
          const txt = (card.innerText || "").trim();
          const rect = card.getBoundingClientRect();
          if (rect.height > 700) break;
          const hasSignal =
            /\$\s*\d/.test(txt) ||
            /\b(order\s+placed|delivered|shipped|pending|earnings|sold|in\s+transit|cancelled|canceled|awaiting)\b/i.test(
              txt
            );
          if (hasSignal && txt.length >= 12 && rect.height >= 40) {
            bestCard = card;
            break;
          }
          card = card.parentElement;
        }
        if (!bestCard || seenCards.has(bestCard)) continue;
        seenCards.add(bestCard);

        const html = bestCard.innerHTML || "";
        const text = (bestCard.innerText || "").trim();
        const htmlOrderMatch =
          html.match(/(?:order[_-]?id|\/order\/sales\/|\/order\/)[^0-9a-f]{0,8}([0-9a-f]{24})/i) ||
          html.match(/([0-9a-f]{24})/i) ||
          text.match(/\border\s*#?\s*([a-z0-9-]{6,24})/i);
        const orderId =
          htmlOrderMatch?.[1] ||
          listingId ||
          `PM-${simpleHash(text.slice(0, 120))}`;
        parsePoshmarkOrderCard(bestCard, orderId, listingId);
      }
    }

    // Strategy 2: Fallback if user is on Sold Closet (?availability=sold_out)
    if (results.length === 0 && pmUrl.includes("sold_out")) {
      const listingLinks = Array.from(document.querySelectorAll('a[href*="/listing/"]'));
      for (const link of listingLinks) {
        const href = link.getAttribute("href") || "";
        const idMatch = href.match(/([0-9a-f]{24})/i);
        const extId = idMatch ? idMatch[1] : "";
        if (!extId || seen.has(extId)) continue;
        const card =
          link.closest('[data-et-name="listing"], .card, .tile, article, li') ||
          link.parentElement?.parentElement;
        const cardText = (card?.innerText || "").trim();
        if (!/\bsold\b/i.test(cardText) && !window.location.search.includes("sold_out")) {
          continue;
        }
        const titleEl = card?.querySelector(".tile__title, [data-et-name='listing_title']");
        const tileImg = card?.querySelector("img");
        const tileImgSrc =
          tileImg?.currentSrc ||
          tileImg?.getAttribute("src") ||
          tileImg?.getAttribute("data-src") ||
          "";
        const title = (
          titleEl?.textContent ||
          link.getAttribute("title") ||
          tileImg?.getAttribute("alt") ||
          ""
        )
          .replace(/\s+/g, " ")
          .trim();
        if (title.length < 3) continue;
        const prices = extractDollars(cardText);
        const gross = prices.find((p) => p > 0) ?? 0;

        seen.add(extId);
        results.push({
          externalOrderId: extId,
          externalListingId: extId,
          title,
          imageUrl: /^https?:\/\//i.test(tileImgSrc) ? tileImgSrc : null,
          grossSalePrice: gross,
          marketplaceFees: null,
          shippingCost: 0,
          fulfillmentStatus: "shipped",
          soldAt: parseDateFromText(cardText),
        });
      }
    }

    return results;
  }

  if (marketplace === "mercari") {
    const extractMercariId = (str) => {
      const m = String(str || "").match(/(?:^|[^a-z0-9])(m\d{9,13})(?:$|[^a-z0-9])/i);
      return m ? m[1] : null;
    };

    const isConfirmedMercariSoldUrl = (href) => {
      const u = String(href || window.location.href || "").toLowerCase();
      if (u.includes("/active") || u.includes("/draft") || u.includes("/inactive")) {
        return false;
      }
      return (
        u.includes("/completed") ||
        u.includes("/complete") ||
        /\/in[-_]progress/i.test(u) ||
        u.includes("/sold")
      );
    };

    const clickSoldNavItem = async (labelRegex) => {
      const navCandidates = Array.from(
        document.querySelectorAll('a, button, [role="button"], li, div')
      ).filter((el) => {
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0 || r.left > 340 || r.height > 64) return false;
        const t = (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim();
        return labelRegex.test(t) && t.length <= 32;
      });
      // Prefer innermost matching element
      navCandidates.sort(
        (a, b) =>
          a.getBoundingClientRect().width * a.getBoundingClientRect().height -
          b.getBoundingClientRect().width * b.getBoundingClientRect().height
      );
      const target = navCandidates[0];
      if (!target) return false;
      const beforeUrl = window.location.href;
      target.click();
      // Strictly wait up to 5s for the URL to actually navigate to a confirmed Sold view!
      const startWait = Date.now();
      while (Date.now() - startWait < 5000) {
        await sleep(300);
        if (isConfirmedMercariSoldUrl(window.location.href) && window.location.href !== beforeUrl) {
          await sleep(1200);
          return true;
        }
      }
      return isConfirmedMercariSoldUrl(window.location.href);
    };

    const scrapeCurrentMercariView = async (defaultStatus) => {
      // CRITICAL SAFETY GUARD: NEVER scrape Mercari /active or /draft pages as sold orders!
      if (!isConfirmedMercariSoldUrl(window.location.href)) {
        return;
      }

      // Wait up to 6s for Mercari's React Sold table to hydrate
      const mcWaitStart = Date.now();
      while (Date.now() - mcWaitStart < 6000) {
        const hasRows =
          document.querySelectorAll('a[href*="/us/item/m"], a[href*="/transaction/m"], img[src*="mercdn"]').length > 0;
        const bodyTxt = (document.body?.innerText || "").toLowerCase();
        if (hasRows || bodyTxt.includes("no listings") || bodyTxt.includes("no orders") || bodyTxt.includes("nothing here")) {
          break;
        }
        await sleep(350);
      }

      await autoScrollAll('a[href*="m"], img[src*="mercdn"]');
      if (!isConfirmedMercariSoldUrl(window.location.href)) {
        return;
      }
      const candidates = [];

      // 1. Anchors containing Mercari item/order ID
      for (const a of Array.from(document.querySelectorAll("a[href]"))) {
        const href = a.getAttribute("href") || "";
        const row =
          a.closest('tr, [role="row"], [data-testid*="Item"], [data-testid*="Listing"], [data-testid*="Order"], li, article') ||
          a.parentElement?.parentElement ||
          a;
        const id =
          extractMercariId(href) ||
          extractMercariId(row?.querySelector("img")?.getAttribute("src")) ||
          extractMercariId(row?.innerHTML);
        if (id) candidates.push({ id, row, link: a });
      }

      // 2. Mercari CDN thumbnails (photos/mXXXXXXXXXXX_1.jpg)
      for (const img of Array.from(document.querySelectorAll("img[src]"))) {
        const id = extractMercariId(img.getAttribute("src"));
        if (!id) continue;
        let row =
          img.closest('tr, [role="row"], [data-testid*="Item"], [data-testid*="Listing"], [data-testid*="Order"], li, article') ||
          img.parentElement;
        for (let up = 0; up < 4 && row && (row.innerText || "").trim().length < 12; up++) {
          row = row.parentElement;
        }
        candidates.push({ id, row, link: null, img });
      }

      for (const item of candidates) {
        if (!item.id || seen.has(item.id)) continue;
        const rowText = (item.row?.innerText || "").trim();
        // Extra active-listing row guard: skip rows with active listing controls ("Promote" / "Deactivate")
        if (
          /\b(promote|deactivate|send offer to likers|boost)\b/i.test(rowText) &&
          !/\b(sold|completed|order status|in progress|ship by|delivered)\b/i.test(rowText)
        ) {
          continue;
        }
        const linkText = (item.link?.innerText || item.link?.textContent || "").trim();
        const rowImg = item.img || item.row?.querySelector("img");
        const imgAlt = (rowImg?.getAttribute("alt") || "").trim();
        const rawImgSrc =
          rowImg?.currentSrc ||
          rowImg?.getAttribute("src") ||
          rowImg?.getAttribute("data-src") ||
          "";
        const imageUrl = /^https?:\/\//i.test(rawImgSrc) ? rawImgSrc : null;

        const lines = rowText
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(
            (s) =>
              s.length >= 4 &&
              !/^\$/.test(s) &&
              !/^(promote|relist|delete|view order|order status|completed|complete|in progress|sold|shipped|delivered|cancelled|canceled|n\/a|\d+)$/i.test(
                s
              ) &&
              !/^(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\b/i.test(s) &&
              !/^\d{1,2}\/\d{1,2}\/\d{2,4}$/.test(s)
          );

        const title = (
          (linkText.length >= 4 && !/^\$/.test(linkText) ? linkText : "") ||
          (imgAlt.length >= 4 && !/^product photo$/i.test(imgAlt) ? imgAlt : "") ||
          lines[0] ||
          ""
        )
          .replace(/\s+/g, " ")
          .trim();
        if (title.length < 3) continue;

        const prices = extractDollars(rowText);
        let gross = prices.find((p) => p > 0) ?? 0;
        if (gross === 0) {
          const inp = item.row?.querySelector("input");
          if (inp && Number(inp.value) > 0) gross = Number(inp.value);
        }

        const earnMatch = rowText.match(
          /(?:you earn|net proceeds|earnings)[^\n$]*\$\s*([0-9,]+(?:\.[0-9]{1,2})?)/i
        );
        let fees = null;
        if (earnMatch && gross > 0) {
          const earnings = Number(earnMatch[1].replace(/,/g, ""));
          if (Number.isFinite(earnings) && earnings >= 0 && earnings <= gross) {
            fees = Math.round((gross - earnings) * 100) / 100;
          }
        }

        const rawInferred = inferStatus(rowText, defaultStatus);
        const finalStatus =
          defaultStatus === "shipped" && rawInferred === "to_ship"
            ? "shipped"
            : rawInferred;

        seen.add(item.id);
        results.push({
          externalOrderId: item.id,
          externalListingId: item.id,
          title,
          imageUrl,
          grossSalePrice: gross,
          marketplaceFees: fees,
          shippingCost: 0,
          fulfillmentStatus: finalStatus,
          soldAt: parseDateFromText(rowText),
          verifiedSold: true,
        });
      }
    };

    const currentUrl = window.location.href.toLowerCase();
    const alreadyOnSoldView = isConfirmedMercariSoldUrl(currentUrl);
    const isInProgressUrl = (u) => /\/in[-_]progress/i.test(String(u || ""));

    if (alreadyOnSoldView) {
      await scrapeCurrentMercariView(
        isInProgressUrl(currentUrl) ? "to_ship" : "shipped"
      );
      if (!isInProgressUrl(currentUrl)) {
        const clickedInProgress = await clickSoldNavItem(/^in progress\b/i);
        if (clickedInProgress && isInProgressUrl(window.location.href)) {
          await scrapeCurrentMercariView("to_ship");
        }
      } else {
        const clickedComplete = await clickSoldNavItem(/^complete\b/i);
        if (clickedComplete && isConfirmedMercariSoldUrl(window.location.href) && !isInProgressUrl(window.location.href)) {
          await scrapeCurrentMercariView("shipped");
        }
      }
    } else {
      const clickedInProgress = await clickSoldNavItem(/^in progress\b/i);
      if (clickedInProgress && isConfirmedMercariSoldUrl(window.location.href)) {
        await scrapeCurrentMercariView("to_ship");
      }
      const clickedComplete = await clickSoldNavItem(/^complete\b/i);
      if (clickedComplete && isConfirmedMercariSoldUrl(window.location.href)) {
        await scrapeCurrentMercariView("shipped");
      }
    }

    return results;
  }

  if (marketplace === "etsy") {
    const extractEtsyOrderImage = (root) => {
      if (!root) return null;
      const imgs = Array.from(root.querySelectorAll("img[src]"));
      for (const img of imgs) {
        const src = (img.getAttribute("src") || "").trim();
        if (!src.startsWith("http")) continue;
        if (/avatar|profile|icon|badge|emoji/i.test(src)) continue;
        const r = img.getBoundingClientRect();
        const w = r.width || img.naturalWidth || img.width || 0;
        if (w > 0 && w < 28) continue;
        return src;
      }
      return null;
    };

    const isEtsyNoiseLine = (line) => {
      const t = line.trim();
      if (t.length < 3) return true;
      if (/^\$[\d,.]+$/.test(t) || /^free$/i.test(t)) return true;
      if (/^#\d{7,13}$/.test(t)) return true;
      if (
        /^(ordered|ship by|shipped|delivered|completed|new|open|in transit|pre-transit|tracking|quantity|qty|sku|buyer|ship to|order total|item total|subtotal|shipping|tax|discount|message|print|get shipping labels|mark complete|update progress|private note|receipt|gift|paid|not shipped|overdue|canceled|cancelled|refunded)\b/i.test(
          t
        )
      ) {
        return true;
      }
      return false;
    };

    const scrapeCurrentEtsyOrdersView = (defaultStatus) => {
      // Find individual Etsy order cards by anchoring on order # / receipt_id links or order containers
      const cardCandidates = new Set();

      const receiptAnchors = Array.from(
        document.querySelectorAll(
          'a[href*="receipt_id="], a[href*="/your/orders/sold/"], [data-test-id*="order"], .panel-body-row, [class*="order-card"]'
        )
      );

      for (const el of receiptAnchors) {
        let node = el;
        let bestCard = null;
        for (let up = 0; up < 7 && node && node !== document.body; up++) {
          const txt = node.innerText || "";
          const orderNums = Array.from(
            new Set(
              Array.from(txt.matchAll(/#(\d{8,12})\b/g)).map((m) => m[1])
            )
          );
          if (orderNums.length > 1) break;
          if (
            orderNums.length === 1 &&
            /\$\s*[0-9,]+/.test(txt) &&
            txt.length >= 20 &&
            txt.length <= 4000
          ) {
            bestCard = node;
          }
          node = node.parentElement;
        }
        if (bestCard) cardCandidates.add(bestCard);
      }

      // Fallback: walk from any element containing "#1234567890" order number text
      if (cardCandidates.size === 0) {
        const allEls = Array.from(document.querySelectorAll("a, span, div, h2, h3, p"));
        for (const el of allEls) {
          if (el.children.length > 2) continue;
          const ownTxt = (el.textContent || "").trim();
          if (!/^#?\d{8,12}$/.test(ownTxt) && !/#\d{8,12}\b/.test(ownTxt)) {
            continue;
          }
          let node = el.parentElement;
          let bestCard = null;
          for (let up = 0; up < 8 && node && node !== document.body; up++) {
            const txt = node.innerText || "";
            const orderNums = Array.from(
              new Set(
                Array.from(txt.matchAll(/#(\d{8,12})\b/g)).map((m) => m[1])
              )
            );
            if (orderNums.length > 1) break;
            if (
              orderNums.length === 1 &&
              /\$\s*[0-9,]+/.test(txt) &&
              txt.length >= 20 &&
              txt.length <= 4000
            ) {
              bestCard = node;
            }
            node = node.parentElement;
          }
          if (bestCard) cardCandidates.add(bestCard);
        }
      }

      for (const card of cardCandidates) {
        const cardText = card.innerText || "";
        const receiptLink = card.querySelector(
          'a[href*="receipt_id="], a[href*="/your/orders/sold/"]'
        );
        const receiptHref = receiptLink?.getAttribute("href") || "";
        const receiptIdMatch =
          receiptHref.match(/receipt_id=(\d{7,13})/i) ||
          receiptHref.match(/\/sold\/(\d{7,13})/i) ||
          cardText.match(/#(\d{8,12})\b/);
        const receiptId = receiptIdMatch?.[1];
        if (!receiptId) continue;

        const skuMatch = cardText.match(/\bSKU\s*:?\s*([^\n\r]+)/i);
        const sku = skuMatch ? skuMatch[1].trim().slice(0, 80) : null;

        const orderTotalMatch = cardText.match(
          /(?:order\s+total|item\s+total|total)\s*:?\s*\$\s*([0-9,]+(?:\.[0-9]{1,2})?)/i
        );
        const dollars = extractDollars(cardText);
        const cardPrice = orderTotalMatch
          ? Number(orderTotalMatch[1].replace(/,/g, "")) || 0
          : dollars.length > 0
            ? dollars[0]
            : 0;

        const soldAt = parseDateFromText(cardText);
        const inferredStatus = inferStatus(cardText, defaultStatus);
        const fulfillmentStatus =
          defaultStatus === "shipped"
            ? inferredStatus === "to_ship"
              ? "shipped"
              : inferredStatus
            : inferredStatus === "shipped" &&
                !/\b(delivered|in\s+transit|out\s+for\s+delivery)\b/i.test(cardText)
              ? "to_ship"
              : inferredStatus;
        const cardImage = extractEtsyOrderImage(card);

        const extractQtyFromText = (txt) => {
          const s = String(txt || "");
          const mLabel = s.match(/\b(?:quantity|qty)\s*:?\s*[\r\n\s]*(\d{1,3})\b/i);
          if (mLabel) {
            const n = Number(mLabel[1]);
            if (Number.isFinite(n) && n >= 1 && n <= 999) return n;
          }
          const mTimesPrice = s.match(/(?:^|\s)(\d{1,3})\s*[×x]\s*\$\s*[0-9]/i);
          if (mTimesPrice) {
            const n = Number(mTimesPrice[1]);
            if (Number.isFinite(n) && n >= 1 && n <= 999) return n;
          }
          return null;
        };

        const cardQuantity = extractQtyFromText(cardText) ?? 1;

        // Extract distinct listing links inside this order card (supports multi-item orders)
        const listingLinks = Array.from(
          card.querySelectorAll('a[href*="/listing/"]')
        );
        const seenListingIds = new Set();
        const itemsInOrder = [];

        for (const a of listingLinks) {
          const href = a.getAttribute("href") || "";
          const lidMatch = href.match(/\/listing\/(\d+)/i);
          const listingId = lidMatch?.[1] || null;
          if (listingId && seenListingIds.has(listingId)) continue;
          const linkTitle = (
            a.getAttribute("title") ||
            a.innerText ||
            a.textContent ||
            a.querySelector("img")?.getAttribute("alt") ||
            ""
          )
            .replace(/\s+/g, " ")
            .trim();
          if (linkTitle.length < 3 || isEtsyNoiseLine(linkTitle)) continue;
          if (listingId) seenListingIds.add(listingId);
          const rowEl = a.closest("div, li, tr") || a;
          const rowQty =
            extractQtyFromText(rowEl?.innerText || "") ??
            extractQtyFromText(rowEl?.parentElement?.innerText || "");
          itemsInOrder.push({
            listingId,
            title: linkTitle,
            imageUrl: extractEtsyOrderImage(rowEl) || cardImage,
            quantity: rowQty,
          });
        }

        if (itemsInOrder.length === 0) {
          const lines = cardText
            .split("\n")
            .map((s) => s.trim())
            .filter((s) => !isEtsyNoiseLine(s));
          const fallbackTitle = (
            card.querySelector("img[alt]")?.getAttribute("alt") ||
            lines[0] ||
            ""
          )
            .replace(/\s+/g, " ")
            .trim();
          if (fallbackTitle.length >= 3) {
            itemsInOrder.push({
              listingId: null,
              title: fallbackTitle,
              imageUrl: cardImage,
              quantity: cardQuantity,
            });
          }
        }

        if (itemsInOrder.length === 0) continue;

        const perItemPrice =
          itemsInOrder.length > 1 && cardPrice > 0
            ? Math.round((cardPrice / itemsInOrder.length) * 100) / 100
            : cardPrice;

        itemsInOrder.forEach((it, idx) => {
          const extOrderId =
            itemsInOrder.length === 1
              ? `ETSY-${receiptId}`
              : `ETSY-${receiptId}-${idx + 1}`;
          if (seen.has(extOrderId)) return;
          seen.add(extOrderId);
          const resolvedQty =
            it.quantity ?? (itemsInOrder.length === 1 ? cardQuantity : 1);
          results.push({
            externalOrderId: extOrderId,
            externalListingId: it.listingId,
            sku: itemsInOrder.length === 1 ? sku : null,
            title: it.title,
            imageUrl: it.imageUrl,
            quantity: resolvedQty,
            grossSalePrice: perItemPrice,
            marketplaceFees: null,
            shippingCost: 0,
            fulfillmentStatus,
            soldAt,
          });
        });
      }
    };

    // 1. Scrape currently active tab (usually "New" open orders waiting to ship)
    const isCompletedUrl = window.location.pathname.includes("/completed");
    await autoScrollAll('a[href*="/listing/"], a[href*="receipt_id="]');
    scrapeCurrentEtsyOrdersView(isCompletedUrl ? "shipped" : "to_ship");

    // 2. Also click the "Completed" (or "New") sibling tab to capture shipped + open Etsy orders
    const wantTabPrefix = isCompletedUrl ? "new" : "completed";
    const wantTabRegex = new RegExp(`^${wantTabPrefix}\\s*\\d+$`);
    const siblingTab = Array.from(
      document.querySelectorAll('button, a, [role="tab"]')
    ).find((el) => {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) return false;
      const t = (el.textContent || "").replace(/\s+/g, " ").trim().toLowerCase();
      return (
        t === wantTabPrefix ||
        t.startsWith(`${wantTabPrefix} `) ||
        t.startsWith(`${wantTabPrefix}(`) ||
        wantTabRegex.test(t)
      );
    });

    if (siblingTab) {
      siblingTab.click();
      await sleep(2400);
      await autoScrollAll('a[href*="/listing/"], a[href*="receipt_id="]');
      scrapeCurrentEtsyOrdersView(isCompletedUrl ? "to_ship" : "shipped");
    }

    return results;
  }

  if (marketplace === "depop") {
    const depopSoldSel =
      'a[href*="/sellinghub/sold-items/"], a[href*="/receipt/"], a[href*="/products/"], [data-testid*="sold" i], [data-testid*="order" i]';
    const depopWaitStart = Date.now();
    while (Date.now() - depopWaitStart < 7000) {
      if (
        document.querySelectorAll(depopSoldSel).length > 0 &&
        /\$\s*\d/.test(document.body?.innerText || "")
      ) {
        break;
      }
      await sleep(350);
    }
    await autoScrollAll(depopSoldSel);
    const seen = new Set();

    const extractDepopOrderImage = (root) => {
      if (!root) return null;
      const imgs = Array.from(root.querySelectorAll("img"));
      for (const img of imgs) {
        const src = (img.currentSrc || img.getAttribute("src") || "").trim();
        if (!src || !/^https?:\/\//i.test(src) || /avatar|icon|logo/i.test(src)) continue;
        return src;
      }
      return null;
    };

    const anchors = Array.from(
      document.querySelectorAll(
        'a[href*="/sellinghub/sold-items/"], a[href*="/receipt/"], a[href*="/products/"]'
      )
    );
    const cardSet = new Set();
    for (const a of anchors) {
      let card =
        a.closest('li, article, tr, [role="row"], [data-testid*="order" i], [data-testid*="sold" i]') ||
        a.parentElement;
      for (let up = 0; up < 4 && card && (card.innerText || "").trim().length < 20; up++) {
        card = card.parentElement;
      }
      if (card && (card.innerText || "").trim().length >= 10) {
        cardSet.add(card);
      }
    }

    let fallbackIdx = 0;
    for (const card of cardSet) {
      const cardText = card.innerText || "";
      const dollars = extractDollars(cardText);
      const grossPrice = dollars.length > 0 ? dollars[0] : 0;
      if (grossPrice <= 0 && !/sold|ship|deliver|order/i.test(cardText)) continue;

      const orderLink = card.querySelector('a[href*="/sold-items/"], a[href*="/receipt/"]');
      const prodLink = card.querySelector('a[href*="/products/"]');
      const orderHref = orderLink?.getAttribute("href") || "";
      const prodHref = prodLink?.getAttribute("href") || "";

      const orderIdMatch =
        orderHref.match(/sold-items\/([a-z0-9_-]{4,})/i) ||
        orderHref.match(/receipt\/([a-z0-9_-]{4,})/i) ||
        cardText.match(/#([A-Z0-9-]{5,18})/i);
      const prodSlugMatch = prodHref.match(/\/products\/(?:edit\/)?([a-z0-9_-]{3,})/i);
      const prodSlug = prodSlugMatch?.[1]?.replace(/\/+$/, "") || null;

      const lines = cardText
        .split("\n")
        .map((s) => s.trim())
        .filter(
          (s) =>
            s.length >= 3 &&
            !/^\$[\d,.]+$/.test(s) &&
            !/^(ship|print|label|view|receipt|sold|delivered|in transit|to ship|shipped|get shipping label|mark as shipped)$/i.test(
              s
            )
        );
      const img = card.querySelector("img");
      const title = (
        lines[0] ||
        (img?.getAttribute("alt") || "").trim() ||
        (prodSlug ? prodSlug.replace(/[-_]+/g, " ") : "")
      )
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 120);
      if (title.length < 3) continue;

      const soldAt = parseDateFromText(cardText);
      const fulfillmentStatus = inferStatus(cardText, "to_ship");
      fallbackIdx += 1;
      const extOrderId = orderIdMatch?.[1]
        ? `DEPOP-${orderIdMatch[1]}`
        : prodSlug
          ? `DEPOP-${prodSlug}`
          : `DEPOP-${title.toLowerCase().replace(/[^a-z0-9]+/g, "").slice(0, 18)}-${fallbackIdx}`;

      if (seen.has(extOrderId)) continue;
      seen.add(extOrderId);

      results.push({
        externalOrderId: extOrderId,
        externalListingId: prodSlug,
        sku: null,
        title,
        imageUrl: extractDepopOrderImage(card),
        quantity: 1,
        grossSalePrice: grossPrice,
        marketplaceFees: null,
        shippingCost: 0,
        fulfillmentStatus,
        soldAt,
        verifiedSold: true,
        _orderHref: orderHref || null,
        _rawOrderId: orderIdMatch?.[1] || null,
      });
    }

    // Enrich recent Depop Selling Hub orders whose summary card only shows "1 item sold to @buyer"
    // (no item title, product slug, or SKU on the summary list!) by fetching the order detail & product page.
    const extractSkuFromText = (rawText) => {
      const m = String(rawText || "").match(
        /\bSKU\s*[:#]\s*([A-Za-z0-9][A-Za-z0-9._\-\/\s]{2,55}?)(?=\s*(?:\r?\n|\\n|<|"|'|,|\||$))/i
      );
      return m ? m[1].replace(/\s+/g, " ").trim() : null;
    };
    const isGenericDepopSummary = (t) =>
      /^\d+\s+items?\s+sold\s+to\b|^sold\s+to\s+@/i.test(String(t || "").trim());

    const toEnrich = results
      .filter(
        (r) =>
          (isGenericDepopSummary(r.title) || !r.externalListingId || !r.sku) &&
          (r._orderHref || r._rawOrderId || r.externalListingId)
      )
      .slice(0, 12);

    for (const entry of toEnrich) {
      try {
        let slug = entry.externalListingId;
        let foundSku = entry.sku;
        let foundTitle = isGenericDepopSummary(entry.title) ? "" : entry.title;

        // 1. Fetch order detail page (same-origin) to discover product slug / title / SKU
        const detailUrl = entry._orderHref
          ? entry._orderHref.startsWith("http")
            ? entry._orderHref
            : `https://www.depop.com${entry._orderHref}`
          : entry._rawOrderId
            ? `https://www.depop.com/sellinghub/sold-items/${entry._rawOrderId}`
            : null;

        if (detailUrl && (!slug || !foundSku || !foundTitle)) {
          const ordRes = await fetch(detailUrl, { credentials: "include" }).catch(() => null);
          if (ordRes && ordRes.ok) {
            const ordHtml = await ordRes.text();
            if (!slug) {
              const slugMatches = Array.from(
                ordHtml.matchAll(/\/products\/(?:edit\/|manage\/)?([a-z0-9][a-z0-9_-]{4,120})/gi)
              )
                .map((m) => m[1].replace(/\/+$/, ""))
                .filter((s) => !/^(create|new|drafts?|edit|manage)$/i.test(s));
              if (slugMatches[0]) slug = slugMatches[0];
            }
            if (!foundSku) {
              foundSku = extractSkuFromText(ordHtml);
            }
          }
        }

        // 2. Also try Depop's sold-item JSON endpoint if slug/SKU still missing
        if (entry._rawOrderId && (!slug || !foundSku || !foundTitle)) {
          const apiRes = await fetch(
            `https://webapi.depop.com/api/v1/selling/sold-items/${encodeURIComponent(entry._rawOrderId)}/`,
            { credentials: "include" }
          ).catch(() => null);
          if (apiRes && apiRes.ok) {
            const aj = await apiRes.json().catch(() => null);
            const prod =
              aj?.products?.[0] || aj?.items?.[0]?.product || aj?.product || null;
            if (prod) {
              if (!slug && prod.slug) slug = String(prod.slug).trim();
              const desc = String(prod.description || "");
              if (!foundSku && desc) foundSku = extractSkuFromText(desc);
              if (!foundTitle && desc) {
                const firstLine = desc
                  .split(/\r?\n/)
                  .map((s) => s.trim())
                  .find((s) => s.length >= 4 && !/^sku\s*[:#]/i.test(s));
                if (firstLine) foundTitle = firstLine.slice(0, 120);
              }
            }
          }
        }

        // 3. Fetch product page JSON-LD to grab full description ("SKU: ...") & real title
        if (slug && (!foundSku || !foundTitle)) {
          const pRes = await fetch(`https://www.depop.com/products/${slug}/`, {
            credentials: "include",
          }).catch(() => null);
          if (pRes && pRes.ok) {
            const pHtml = await pRes.text();
            const ldMatches = pHtml.matchAll(
              /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi
            );
            for (const m of ldMatches) {
              try {
                const parsed = JSON.parse(m[1].trim());
                const objs = Array.isArray(parsed) ? parsed : [parsed];
                for (const o of objs) {
                  if (o && typeof o.description === "string" && o.description.trim()) {
                    if (!foundSku) foundSku = extractSkuFromText(o.description);
                    if (!foundTitle) {
                      const firstLine = o.description
                        .split(/\r?\n/)
                        .map((s) => s.trim())
                        .find((s) => s.length >= 4 && !/^sku\s*[:#]/i.test(s));
                      if (firstLine) foundTitle = firstLine.slice(0, 120);
                    }
                  }
                }
              } catch {
                // ignore malformed JSON-LD
              }
            }
            if (!foundSku) foundSku = extractSkuFromText(pHtml);
          }
        }

        if (slug) entry.externalListingId = slug;
        if (foundSku) entry.sku = foundSku;
        if (foundTitle) {
          entry.title = foundTitle.replace(/\s+/g, " ").trim().slice(0, 120);
        } else if (slug && isGenericDepopSummary(entry.title)) {
          entry.title = slug.replace(/[-_]+/g, " ").trim().slice(0, 120);
        }
      } catch {
        // best-effort enrichment
      }
    }

    for (const r of results) {
      delete r._orderHref;
      delete r._rawOrderId;
    }

    return results;
  }

  return results;
}

/**
 * Injected into the seller's Depop shop page (https://www.depop.com/<handle>/).
 * Detects every SOLD listing via BOTH Depop's in-page Shop API (status === "SOLD")
 * AND single-card DOM SOLD badges across scroll steps — works even when Depop's
 * /sellinghub/sold-items/ URL redirects or changes!
 */
async function scrapeDepopSoldFromShopDom(knownActiveListings = []) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const decodeHtml = (str) => {
    if (!str) return "";
    const txt = document.createElement("textarea");
    txt.innerHTML = String(str);
    return txt.value;
  };

  const stripDepopHash = (s) => {
    const trimmed = String(s || "").trim();
    const m = trimmed.match(
      /^(.{6,}?)[-_ ]([a-f0-9]{4}|(?=[a-z0-9]*\d)(?=[a-z0-9]*[a-z])[a-z0-9]{4})$/i
    );
    if (m && !/^(19|20)\d{2}$/.test(m[2]) && !/^[2-6]xl$/i.test(m[2])) {
      return m[1].trim();
    }
    return trimmed;
  };

  const extractPrice = (text) => {
    const m = String(text || "").match(/\$\s*([0-9,]+(?:\.[0-9]{1,2})?)/);
    return m ? Number(m[1].replace(/,/g, "")) || 0 : 0;
  };

  const parseDepopApiPrice = (p) => {
    const candidates = [
      p?.pricing?.discounted_price?.total_price,
      p?.pricing?.discounted_price?.price_breakdown?.price?.amount,
      p?.pricing?.original_price?.price_breakdown?.price?.amount,
      p?.pricing?.original_price?.total_price,
      p?.pricing?.originalPrice?.totalPrice,
      p?.price?.priceAmount,
      p?.priceAmount,
    ];
    for (const c of candidates) {
      const n = Number(c);
      if (Number.isFinite(n) && n > 0) return n;
    }
    return 0;
  };

  const reservedPaths = new Set([
    "login", "signin", "signup", "search", "category", "bag", "cart", "checkout",
    "messages", "settings", "help", "about", "sell", "selling", "sellinghub",
    "products", "drafts", "offers", "receipt", "api", "explore", "brands", "kids",
    "menswear", "womenswear", "sale", "gifts", "sports", "trending", "likes",
  ]);
  const pathMatch = window.location.pathname.match(/^\/([a-z0-9._-]{2,35})\/?$/i);
  const shopHandle =
    pathMatch?.[1] && !reservedPaths.has(pathMatch[1].toLowerCase())
      ? pathMatch[1].toLowerCase()
      : "";

  const soldBySlug = new Map();
  const activeSlugsOnShop = new Set();

  // LAYER 1: In-page Depop Shop API (tries explicit status=SOLD first AND general products!)
  if (shopHandle) {
    try {
      let shopId = null;
      const shopRes = await fetch(
        `https://webapi.depop.com/api/v1/shop/${encodeURIComponent(shopHandle)}/`,
        { credentials: "include" }
      ).catch(() => null);
      if (shopRes && shopRes.ok) {
        const sj = await shopRes.json().catch(() => null);
        shopId = sj?.id || sj?.userId || sj?.shop?.id || null;
      }
      const shopKey = shopId || shopHandle;

      const fetchShopProductEndpoint = async (extraParams, maxPages) => {
        let offsetId = "";
        for (let page = 0; page < maxPages; page++) {
          const qs = `limit=100&lang=en${extraParams}${
            offsetId ? `&offset_id=${encodeURIComponent(offsetId)}` : ""
          }`;
          const prodRes = await fetch(
            `https://webapi.depop.com/api/v1/shop/${encodeURIComponent(String(shopKey))}/products/?${qs}`,
            { credentials: "include" }
          ).catch(() => null);
          if (!prodRes || !prodRes.ok) break;
          const pj = await prodRes.json().catch(() => null);
          const rawList = Array.isArray(pj?.products)
            ? pj.products
            : Array.isArray(pj?.items)
              ? pj.items
              : [];
          if (rawList.length === 0) break;

          for (const p of rawList) {
            const st = String(p?.status || "").toUpperCase();
            const slug = String(p?.slug || "").trim().replace(/^\/+|\/+$/g, "");
            if (!slug) continue;
            const isSold = st === "SOLD" || p?.isSold === true;
            if (!isSold) {
              if (st !== "DELETED") activeSlugsOnShop.add(slug);
              continue;
            }

            const desc = String(p?.description || "").trim();
            const firstLine = desc
              .split(/\r?\n/)
              .map((s) => s.trim())
              .find((s) => s.length >= 4);
            const strippedSlug = slug.toLowerCase().startsWith(`${shopHandle}-`)
              ? slug.slice(shopHandle.length + 1)
              : slug;
            const slugTitle = stripDepopHash(strippedSlug.replace(/[-_]+/g, " ")).trim();
            const title = (firstLine || slugTitle).replace(/\s+/g, " ").trim().slice(0, 120);
            const pic =
              p?.preview?.["640"] ||
              p?.preview?.["480"] ||
              p?.pictures?.[0]?.["640"] ||
              p?.pictures?.[0]?.[0]?.url ||
              p?.pictures?.[0]?.url ||
              null;
            const dateCand = p?.dateUpdated || p?.soldAt || p?.updated_at || null;
            const parsedDate =
              dateCand && !Number.isNaN(Date.parse(String(dateCand)))
                ? new Date(String(dateCand)).toISOString()
                : null;

            soldBySlug.set(slug, {
              externalOrderId: `DEPOP-${slug}`,
              externalListingId: slug,
              sku: null,
              title: title || slug,
              imageUrl: typeof pic === "string" && pic.startsWith("http") ? pic : null,
              quantity: 1,
              grossSalePrice: parseDepopApiPrice(p),
              marketplaceFees: null,
              shippingCost: 0,
              fulfillmentStatus: "to_ship",
              soldAt: parsedDate,
              verifiedSold: true,
            });
          }

          const nextOffset = pj?.meta?.last_offset_id || pj?.meta?.cursor || "";
          if (!nextOffset || nextOffset === offsetId || pj?.meta?.end === true) break;
          offsetId = String(nextOffset);
        }
      };

      // Fetch explicit SOLD items first, then active/mixed items (up to 400)
      await fetchShopProductEndpoint("&status=SOLD", 2);
      await fetchShopProductEndpoint("", 4);
    } catch {
      // continue to DOM + direct slug verification
    }
  }

  // LAYER 2: Single-card isolated DOM scan across scroll steps (plus clicking "Sold" tab & "Show more"!)
  const getSingleDepopCard = (link) => {
    const extractSlug = (a) =>
      (a?.getAttribute("href") || "").match(/\/products\/(?:edit\/)?([a-z0-9_-]{3,})/i)?.[1] || "";
    const ownSlug = extractSlug(link);
    let card =
      link.closest('li, article, tr, [role="row"], [data-testid*="product" i], [data-testid*="listing" i]') ||
      link.parentElement;
    if (card) {
      const slugsInCard = new Set(
        Array.from(card.querySelectorAll('a[href*="/products/"]'))
          .map(extractSlug)
          .filter(Boolean)
      );
      if (slugsInCard.size > 1) card = link.parentElement;
    }
    for (let up = 0; up < 4 && card && card.parentElement && card.parentElement !== document.body; up++) {
      if (/\$\s*[0-9,]+/.test(card.innerText || "") && /\bsold\b/i.test(card.innerText || "")) break;
      const parent = card.parentElement;
      const slugsInParent = new Set(
        Array.from(parent.querySelectorAll('a[href*="/products/"]'))
          .map(extractSlug)
          .filter(Boolean)
      );
      if (slugsInParent.size > 1 || (ownSlug && slugsInParent.size === 0)) break;
      card = parent;
    }
    return card;
  };

  const captureDomCards = (forceSoldTab = false) => {
    const links = Array.from(document.querySelectorAll('a[href*="/products/"]'));
    for (const link of links) {
      const href = link.getAttribute("href") || "";
      const m = href.match(/\/products\/(?:edit\/)?([a-z0-9_-]{3,})/i);
      const slug = m?.[1]?.replace(/\/+$/, "");
      if (!slug || /^(create|new|drafts?|edit)$/i.test(slug)) continue;

      const card = getSingleDepopCard(link);
      const cardText = (card?.innerText || link.innerText || "").trim();
      const isSoldCard =
        forceSoldTab ||
        (/\bsold\b/i.test(cardText) && !/\bunsold\b/i.test(cardText)) ||
        Boolean(
          card?.querySelector(
            '[data-testid*="sold" i], [aria-label*="sold" i], [class*="sold" i]'
          )
        );

      if (!isSoldCard) {
        activeSlugsOnShop.add(slug);
        continue;
      }
      if (soldBySlug.has(slug)) continue;

      const strippedSlug =
        shopHandle && slug.toLowerCase().startsWith(`${shopHandle}-`)
          ? slug.slice(shopHandle.length + 1)
          : slug;
      const slugTitle = stripDepopHash(strippedSlug.replace(/[-_]+/g, " ")).trim();
      const img = card?.querySelector("img") || link.querySelector("img");
      const imgSrc = img?.currentSrc || img?.getAttribute("src") || null;

      soldBySlug.set(slug, {
        externalOrderId: `DEPOP-${slug}`,
        externalListingId: slug,
        sku: null,
        title: slugTitle || slug,
        imageUrl: imgSrc && imgSrc.startsWith("http") ? imgSrc : null,
        quantity: 1,
        grossSalePrice: extractPrice(cardText),
        marketplaceFees: null,
        shippingCost: 0,
        fulfillmentStatus: "to_ship",
        soldAt: null,
        verifiedSold: true,
      });
    }
  };

  const scrollAndCapture = async (forceSoldTab = false, maxSteps = 45) => {
    captureDomCards(forceSoldTab);
    let lastCount = activeSlugsOnShop.size + soldBySlug.size;
    let lastH = document.body.scrollHeight;
    let stable = 0;
    for (let step = 0; step < maxSteps; step++) {
      window.scrollTo({ top: document.body.scrollHeight, behavior: "instant" });
      const loadMoreBtn = Array.from(document.querySelectorAll("button")).find((b) => {
        if (b.disabled) return false;
        const txt = (b.textContent || "").trim().toLowerCase();
        return txt === "load more" || txt === "show more" || txt === "see more";
      });
      if (loadMoreBtn) loadMoreBtn.click();
      await sleep(900);
      captureDomCards(forceSoldTab);
      const nextCount = activeSlugsOnShop.size + soldBySlug.size;
      const nextH = document.body.scrollHeight;
      if (nextH === lastH && nextCount === lastCount) {
        stable += 1;
        if (stable >= 2) break;
      } else {
        stable = 0;
        lastH = nextH;
        lastCount = nextCount;
      }
    }
    window.scrollTo({ top: 0, behavior: "instant" });
  };

  // Scroll the main shop grid (collects activeSlugsOnShop + any bottom SOLD cards)
  await scrollAndCapture(false, 45);

  // If Depop has a dedicated "Sold" tab/pill on the shop page, click it and scan ONLY SOLD items!
  const soldTabBtn = Array.from(
    document.querySelectorAll('button, a, [role="tab"]')
  ).find((el) => {
    if (el.disabled) return false;
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0 || r.top > 700) return false;
    const txt = (el.textContent || "").replace(/\s+/g, " ").trim();
    return /^sold(?:\s*\(\d+\)|\s+\d+)?$/i.test(txt);
  });
  if (soldTabBtn) {
    try {
      soldTabBtn.click();
      await sleep(1600);
      await scrollAndCapture(true, 15);
    } catch {
      // ignore
    }
  }

  // LAYER 3 (100% FOOLPROOF DIRECT SLUG VERIFICATION):
  // Any active Depop listing in Command Center that is NO LONGER in activeSlugsOnShop
  // gets checked directly via same-origin fetch(/products/<slug>/) for JSON-LD OutOfStock/SoldOut
  // or explicit "status":"SOLD"! Zero extra requests when nothing sold; 1-3 requests when an item sells!
  const activeList = Array.isArray(knownActiveListings) ? knownActiveListings : [];
  const missingKnownActive = activeList
    .filter((k) => {
      const slug = String(k?.externalListingId || "").trim();
      return slug && !activeSlugsOnShop.has(slug) && !soldBySlug.has(slug);
    })
    .slice(0, 60);

  let consecutiveLimits = 0;
  for (let i = 0; i < missingKnownActive.length && consecutiveLimits < 2; i += 2) {
    const batch = missingKnownActive.slice(i, i + 2);
    let hitLimit = false;
    await Promise.all(
      batch.map(async (k) => {
        const slug = String(k.externalListingId).trim();
        const url = `https://www.depop.com/products/${slug}/`;
        try {
          const resp = await fetch(url, { credentials: "include" });
          if (resp.status === 429 || resp.status === 403) {
            hitLimit = true;
            return;
          }
          // 404 = manually deleted, NOT sold — skip!
          if (!resp.ok) return;
          const html = await resp.text();

          let confirmedSold = false;
          let ldPrice = 0;
          let ldDesc = "";
          let ldImage = null;

          // Check JSON-LD Product schema availability (schema.org/SoldOut or OutOfStock)
          const ldMatches = html.matchAll(
            /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi
          );
          for (const m of ldMatches) {
            try {
              const parsed = JSON.parse(m[1].trim());
              const objs = Array.isArray(parsed) ? parsed : [parsed];
              for (const o of objs) {
                if (
                  o &&
                  (o["@type"] === "Product" ||
                    (Array.isArray(o["@type"]) && o["@type"].includes("Product")))
                ) {
                  const offer = Array.isArray(o.offers) ? o.offers[0] : o.offers;
                  const avail = String(offer?.availability || "");
                  if (/OutOfStock|SoldOut/i.test(avail)) {
                    confirmedSold = true;
                  }
                  const pNum = Number(offer?.price);
                  if (Number.isFinite(pNum) && pNum > 0) ldPrice = pNum;
                  if (typeof o.description === "string" && o.description.trim()) {
                    ldDesc = decodeHtml(o.description).trim();
                  }
                  const imgVal = Array.isArray(o.image) ? o.image[0] : o.image;
                  if (typeof imgVal === "string" && imgVal.startsWith("http")) {
                    ldImage = imgVal;
                  }
                }
              }
            } catch {
              // ignore malformed JSON-LD
            }
          }

          // Secondary HTML / RSC hydration check for explicit SOLD status
          if (!confirmedSold) {
            if (
              /"status"\s*:\s*"SOLD"/i.test(html) ||
              /"isSold"\s*:\s*true/i.test(html) ||
              />[\s]*this item has sold[\s]*</i.test(html) ||
              /"availability"\s*:\s*"https?:\/\/schema\.org\/(?:OutOfStock|SoldOut)"/i.test(html)
            ) {
              confirmedSold = true;
            }
          }

          if (!confirmedSold) return;

          const firstLine = ldDesc
            .split(/\r?\n/)
            .map((s) => s.trim())
            .find((s) => s.length >= 4);
          soldBySlug.set(slug, {
            externalOrderId: `DEPOP-${slug}`,
            externalListingId: slug,
            sku: k.sku || null,
            title: (k.title || firstLine || slug).slice(0, 120),
            imageUrl: ldImage,
            quantity: 1,
            grossSalePrice: ldPrice || Number(k.listedPrice || 0) || 0,
            marketplaceFees: null,
            shippingCost: 0,
            fulfillmentStatus: "to_ship",
            soldAt: null,
            verifiedSold: true,
          });
        } catch {
          // ignore network glitch
        }
      })
    );
    consecutiveLimits = hitLimit ? consecutiveLimits + 1 : 0;
    if (consecutiveLimits < 2 && i + 2 < missingKnownActive.length) {
      await sleep(180);
    }
  }

  return Array.from(soldBySlug.values());
}

async function importMarketplaceSales(marketplace, options = {}) {
  if (
    marketplace !== "poshmark" &&
    marketplace !== "mercari" &&
    marketplace !== "depop" &&
    marketplace !== "etsy"
  ) {
    throw new Error(`Unsupported sales import marketplace: ${marketplace}`);
  }

  const cascadeDelist = Boolean(options.cascadeDelist);
  const background = Boolean(options.background);
  const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
  let targetTab = null;
  let createdTempTab = false;

  const showSalesHudOnTab = async (tabId, title, message, tone = "info") => {
    if (background || !tabId) return;
    try {
      await chrome.scripting.executeScript({
        target: { tabId },
        func: (t, msg, kind) => {
          const id = "rcc-sales-import-hud";
          let el = document.getElementById(id);
          if (!el) {
            el = document.createElement("div");
            el.id = id;
            el.style.cssText =
              "position:fixed;top:16px;right:16px;z-index:2147483647;max-width:360px;padding:12px 14px;border-radius:10px;font-family:-apple-system,BlinkMacSystemFont,sans-serif;font-size:12px;line-height:1.4;box-shadow:0 10px 28px rgba(0,0,0,0.22);border:1px solid #d1d5db;background:#111827;color:#f9fafb;";
            document.body.appendChild(el);
          }
          const colors =
            kind === "success"
              ? { bg: "#064E3B", border: "#10B981", color: "#ECFDF5" }
              : kind === "error"
                ? { bg: "#7F1D1D", border: "#EF4444", color: "#FEF2F2" }
                : { bg: "#1E3A8A", border: "#60A5FA", color: "#EFF6FF" };
          el.style.background = colors.bg;
          el.style.borderColor = colors.border;
          el.style.color = colors.color;
          el.innerHTML = `<div style="font-weight:700;margin-bottom:3px;">${t}</div><div style="opacity:0.95;">${msg}</div>`;
        },
        args: [title, message, tone],
      });
    } catch {
      // ignore if tab closed or restricted
    }
  };

  let sales = [];

  if (marketplace === "depop") {
    // Pull currently active Depop slugs from Command Center so Layer 3 can directly verify
    // any active Depop listing that disappeared from the active shop grid via JSON-LD OutOfStock!
    let knownActiveDepop = [];
    let inferredHandleFromServer = null;
    try {
      const cfg = await getConfig();
      const apiBase = (
        cfg.apiBaseUrl || "https://reseller-command-center-black.vercel.app"
      ).replace(/\/+$/, "");
      const activeRes = await fetch(
        `${apiBase}/api/extension/import-listings?marketplace=depop`,
        {
          headers: buildBridgeHeaders(cfg, false),
          credentials: "include",
        }
      );
      if (activeRes.ok) {
        const activeJson = await activeRes.json();
        if (Array.isArray(activeJson?.activeListings)) {
          knownActiveDepop = activeJson.activeListings;
        }
        if (typeof activeJson?.inferredShopHandle === "string" && activeJson.inferredShopHandle.trim()) {
          inferredHandleFromServer = activeJson.inferredShopHandle.trim().toLowerCase();
        }
      }
    } catch {
      // Layer 1 & Layer 2 still run even if active list fetch fails
    }

    const depopHandle =
      extractDepopHandleFromUrl(activeTab?.url || "") ||
      (await resolveDepopShopHandle()) ||
      inferredHandleFromServer;
    if (depopHandle && inferredHandleFromServer === depopHandle) {
      await saveConfig({ depopShopUrl: `https://www.depop.com/${depopHandle}/` }).catch(() => {});
    }

    if (
      !background &&
      activeTab?.id &&
      activeTab.url &&
      (activeTab.url.includes("depop.com/sellinghub/sold") ||
        activeTab.url.includes("depop.com/selling/sold"))
    ) {
      targetTab = activeTab;
      await showSalesHudOnTab(
        targetTab.id,
        "RCC · Scanning DEPOP Sales...",
        "Reading sold orders from this page and syncing to Command Center.",
        "info"
      );
      const injected = await chrome.scripting.executeScript({
        target: { tabId: targetTab.id },
        func: scrapeSoldOrdersFromDom,
        args: ["depop"],
      });
      sales = injected?.[0]?.result || [];
    }

    // If user is already on their Depop shop page, run 3-layer SOLD detection right on that tab!
    if (
      sales.length === 0 &&
      !background &&
      activeTab?.id &&
      activeTab.url &&
      extractDepopHandleFromUrl(activeTab.url)
    ) {
      targetTab = activeTab;
      await showSalesHudOnTab(
        targetTab.id,
        "RCC · Checking DEPOP for Sold Items...",
        `Checking Sold tab, Shop API & verifying ${knownActiveDepop.length} active Depop slugs...`,
        "info"
      );
      const injected = await chrome.scripting.executeScript({
        target: { tabId: targetTab.id },
        func: scrapeDepopSoldFromShopDom,
        args: [knownActiveDepop],
      });
      sales = injected?.[0]?.result || [];
    }

    // Helper: hydrate Depop Selling Hub order detail pages in a live tab so React renders
    // the actual /products/<slug> link, then fetch the SSR product page for the exact custom SKU & title!
    const enrichGenericDepopOrdersInTab = async (tabId, orderList) => {
      if (!tabId || !Array.isArray(orderList) || orderList.length === 0) return;
      const isGeneric = (t) =>
        /^\d+\s+items?\s+sold\s+to\b|^sold\s+to\s+@/i.test(String(t || "").trim());
      const needsHydration = orderList
        .filter((o) => (isGeneric(o.title) || (!o.sku && !o.externalListingId)) && /^DEPOP-\d{6,}$/.test(String(o.externalOrderId || "")))
        .slice(0, 6);

      for (const ord of needsHydration) {
        const rawOrderId = String(ord.externalOrderId).replace(/^DEPOP-/, "");
        const detailUrl = `https://www.depop.com/sellinghub/sold-items/${rawOrderId}`;
        try {
          await chrome.tabs.update(tabId, { url: detailUrl });
          await waitForTabLoad(tabId, 1600, 12000);
          const detailRes = await chrome.scripting.executeScript({
            target: { tabId },
            func: async () => {
              const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
              const extractSku = (txt) => {
                const m = String(txt || "").match(
                  /\bSKU\s*[:#]\s*([A-Za-z0-9][A-Za-z0-9._\-\/\s]{2,55}?)(?=\s*(?:\r?\n|\\n|<|"|'|,|\||$))/i
                );
                return m ? m[1].replace(/\s+/g, " ").trim() : null;
              };

              let slug = null;
              let sku = null;
              let title = "";

              const waitStart = Date.now();
              while (Date.now() - waitStart < 5000) {
                const prodLinks = Array.from(document.querySelectorAll('a[href*="/products/"]'));
                for (const a of prodLinks) {
                  const m = (a.getAttribute("href") || "").match(
                    /\/products\/(?:edit\/|manage\/)?([a-z0-9][a-z0-9_-]{4,120})/i
                  );
                  if (m && !/^(create|new|drafts?|edit|manage)$/i.test(m[1])) {
                    slug = m[1].replace(/\/+$/, "");
                    const linkTxt = (a.innerText || a.textContent || "").replace(/\s+/g, " ").trim();
                    if (linkTxt.length >= 4 && !/^(view|item|product|edit|manage)$/i.test(linkTxt)) {
                      title = linkTxt.slice(0, 120);
                    }
                    break;
                  }
                }
                const bodyTxt = document.body?.innerText || "";
                if (!sku) sku = extractSku(bodyTxt);
                if (slug || sku) break;
                await sleep(350);
              }

              // Fetch SSR product page JSON-LD to grab exact custom SKU & full description title
              if (slug && (!sku || !title)) {
                try {
                  const pRes = await fetch(`https://www.depop.com/products/${slug}/`, {
                    credentials: "include",
                  });
                  if (pRes.ok) {
                    const pHtml = await pRes.text();
                    const ldMatches = pHtml.matchAll(
                      /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi
                    );
                    for (const m of ldMatches) {
                      try {
                        const parsed = JSON.parse(m[1].trim());
                        const objs = Array.isArray(parsed) ? parsed : [parsed];
                        for (const o of objs) {
                          if (o && typeof o.description === "string" && o.description.trim()) {
                            if (!sku) sku = extractSku(o.description);
                            if (!title) {
                              const firstLine = o.description
                                .split(/\r?\n/)
                                .map((s) => s.trim())
                                .find((s) => s.length >= 4 && !/^sku\s*[:#]/i.test(s));
                              if (firstLine) title = firstLine.slice(0, 120);
                            }
                          }
                        }
                      } catch {
                        // ignore malformed JSON-LD
                      }
                    }
                    if (!sku) sku = extractSku(pHtml);
                  }
                } catch {
                  // ignore
                }
              }

              return { slug, sku, title };
            },
          });
          const enriched = detailRes?.[0]?.result;
          if (enriched?.slug) ord.externalListingId = enriched.slug;
          if (enriched?.sku) ord.sku = enriched.sku;
          if (enriched?.title) {
            ord.title = enriched.title;
          } else if (enriched?.slug && isGeneric(ord.title)) {
            ord.title = enriched.slug.replace(/[-_]+/g, " ").trim().slice(0, 120);
          }
        } catch {
          // continue to next order
        }
      }
    };

    // Step 1: Try Depop's actual Seller Hub Sold Items page first (sorted newest-first at top, no scrolling 180+ active items!)
    if (sales.length === 0) {
      const soldHubUrl = "https://www.depop.com/sellinghub/sold-items/";
      const createdHub = await chrome.tabs.create({ url: soldHubUrl, active: !background });
      targetTab = createdHub;
      createdTempTab = background;
      try {
        await waitForTabLoad(createdHub.id, 2600, 18000);
        await showSalesHudOnTab(
          createdHub.id,
          "RCC · Scanning DEPOP Sold Items...",
          "Reading newest sold orders & custom SKUs from Depop Selling Hub...",
          "info"
        );
        const injected = await chrome.scripting.executeScript({
          target: { tabId: createdHub.id },
          func: scrapeSoldOrdersFromDom,
          args: ["depop"],
        });
        sales = injected?.[0]?.result || [];
        await enrichGenericDepopOrdersInTab(createdHub.id, sales);
      } finally {
        if (createdTempTab && createdHub?.id) {
          chrome.tabs.remove(createdHub.id).catch(() => {});
        }
      }
    } else if (targetTab?.id) {
      await enrichGenericDepopOrdersInTab(targetTab.id, sales);
    }

    // Step 2 (Fallback): Open Depop public shop quietly and run 3-layer SOLD detection!
    if (sales.length === 0 && depopHandle) {
      const shopUrl = `https://www.depop.com/${depopHandle}/`;
      const created = await chrome.tabs.create({ url: shopUrl, active: !background });
      targetTab = created;
      createdTempTab = background;
      try {
        await waitForTabLoad(created.id, 2400, 18000);
        await showSalesHudOnTab(
          created.id,
          "RCC · Checking DEPOP for Sold Items...",
          `Checking Sold tab, Shop API & verifying ${knownActiveDepop.length} active Depop slugs...`,
          "info"
        );
        const injected = await chrome.scripting.executeScript({
          target: { tabId: created.id },
          func: scrapeDepopSoldFromShopDom,
          args: [knownActiveDepop],
        });
        sales = injected?.[0]?.result || [];
      } finally {
        if (createdTempTab && created?.id) {
          chrome.tabs.remove(created.id).catch(() => {});
        }
      }
    }
  } else {
    if (
      !background &&
      marketplace === "poshmark" &&
      activeTab?.id &&
      activeTab.url &&
      activeTab.url.includes("poshmark.com") &&
      (activeTab.url.includes("/seller-hub/sales") ||
        activeTab.url.includes("/order/sales") ||
        activeTab.url.includes("/orders/sales") ||
        activeTab.url.includes("/my-sales") ||
        activeTab.url.includes("sold_out"))
    ) {
      targetTab = activeTab;
    } else if (
      !background &&
      marketplace === "mercari" &&
      activeTab?.id &&
      activeTab.url &&
      activeTab.url.includes("mercari.com/mypage/")
    ) {
      targetTab = activeTab;
    } else if (
      !background &&
      marketplace === "etsy" &&
      activeTab?.id &&
      activeTab.url &&
      activeTab.url.includes("etsy.com/your/orders")
    ) {
      targetTab = activeTab;
    } else {
      const startUrl =
        marketplace === "poshmark"
          ? "https://poshmark.com/seller-hub/sales"
          : marketplace === "mercari"
            ? "https://www.mercari.com/mypage/listings/in_progress/"
            : "https://www.etsy.com/your/orders/sold";
      const created = await chrome.tabs.create({ url: startUrl, active: !background });
      createdTempTab = background;
      await new Promise((resolve) => {
        const listener = (tabId, changeInfo) => {
          if (tabId === created.id && changeInfo.status === "complete") {
            chrome.tabs.onUpdated.removeListener(listener);
            setTimeout(resolve, 2400);
          }
        };
        chrome.tabs.onUpdated.addListener(listener);
        setTimeout(() => {
          chrome.tabs.onUpdated.removeListener(listener);
          resolve();
        }, 16000);
      });
      targetTab = created;
    }

    await showSalesHudOnTab(
      targetTab.id,
      `RCC · Scanning ${marketplace.toUpperCase()} Sales...`,
      "Reading sold orders from this page and syncing to Command Center.",
      "info"
    );

    try {
      const injected = await chrome.scripting.executeScript({
        target: { tabId: targetTab.id },
        func: scrapeSoldOrdersFromDom,
        args: [marketplace],
      });
      sales = injected?.[0]?.result || [];
    } finally {
      if (createdTempTab && targetTab?.id) {
        chrome.tabs.remove(targetTab.id).catch(() => {});
      }
    }
  }

  if (sales.length === 0) {
    if (background) {
      return { ok: true, marketplace, scannedCount: 0, importedCount: 0, delistedCount: 0 };
    }
    let diagSuffix = "";
    try {
      if (targetTab?.id) {
        const diagRes = await chrome.scripting.executeScript({
          target: { tabId: targetTab.id },
          func: () => {
            const links = Array.from(document.querySelectorAll("a[href]"))
              .map((a) => a.getAttribute("href") || "")
              .filter((h) => /order|sale|listing|sold|product/i.test(h))
              .slice(0, 4);
            const imgs = Array.from(document.querySelectorAll("img"))
              .map((i) => i.currentSrc || i.getAttribute("src") || "")
              .filter((s) => s && !s.startsWith("data:"))
              .slice(0, 2);
            return `URL=${window.location.href} | links=${links.join(", ") || "none"} | imgs=${imgs.length}`;
          },
        });
        if (diagRes?.[0]?.result) {
          diagSuffix = ` [${diagRes[0].result}]`;
        }
      }
    } catch {
      // ignore
    }
    const emptyMsg =
      (marketplace === "poshmark"
        ? "No Poshmark sold orders detected on this page. Make sure you are signed into Poshmark on My Sales (/order/sales) and try again."
        : marketplace === "mercari"
          ? "No Mercari sold orders detected. Make sure you are signed into Mercari (My listings → Sold → Complete) and try again."
          : marketplace === "depop"
            ? "No Depop sold items detected. Make sure you are signed into Depop on your shop page (e.g. depop.com/cb5starsales/) and try again."
            : "No Etsy sold orders detected. Make sure you are signed into Etsy Shop Manager (Orders & Shipping) and try again.") +
      diagSuffix;
    await showSalesHudOnTab(
      targetTab?.id,
      `RCC · 0 ${marketplace.toUpperCase()} Sales Detected`,
      emptyMsg,
      "error"
    );
    throw new Error(emptyMsg);
  }

  const config = await getConfig();
  const base = (
    config.apiBaseUrl || "https://reseller-command-center-black.vercel.app"
  ).replace(/\/+$/, "");

  const res = await fetch(`${base}/api/extension/import-sales`, {
    method: "POST",
    headers: buildBridgeHeaders(config, true),
    credentials: "include",
    body: JSON.stringify({ marketplace, sales, cascadeDelist }),
  });

  if (res.status === 401) {
    const authErr =
      "Owner passcode required — enter your Command Center passcode in Extension Connection Settings.";
    await showSalesHudOnTab(targetTab?.id, "RCC · Passcode Required", authErr, "error");
    throw new Error(authErr);
  }
  const data = await res.json();
  if (!res.ok) {
    const apiErr = data.error || `Sales import failed (${res.status})`;
    await showSalesHudOnTab(targetTab?.id, "RCC · Sales Import Failed", apiErr, "error");
    throw new Error(apiErr);
  }

  await showSalesHudOnTab(
    targetTab?.id,
    `RCC · ${marketplace.toUpperCase()} Sales Synced (${sales.length} scanned)`,
    data.message || `Imported ${data.importedCount || 0} new sales.`,
    "success"
  );

  if ((data.importedCount || 0) > 0 || (data.delistedCount || 0) > 0) {
    await broadcastToCommandCenterTabs({
      type: "RCC_JOB_COMPLETED",
      marketplace,
      sku: `${data.importedCount || 0} new sales`,
    });
  }

  return { ok: true, scannedCount: sales.length, ...data };
}

/**
 * 24/7 Anti-Double-Sell Sale Watcher:
 * Checks eBay (API), Poshmark, Mercari, Depop, and Etsy for brand-new recent sales,
 * immediately ends eBay via API when sold elsewhere, queues urgent delist jobs for
 * Poshmark/Mercari/Depop/FB, and immediately dispatches them!
 */
async function runSaleWatchCycle({ background = true } = {}) {
  if (saleWatchBusy) {
    return { ok: true, skipped: true, message: "Sale watch already running." };
  }
  saleWatchBusy = true;
  const summary = {
    ebayNew: 0,
    poshmarkNew: 0,
    mercariNew: 0,
    depopNew: 0,
    etsyNew: 0,
    delistsTriggered: 0,
    errors: [],
  };

  try {
    const config = await getConfig();
    const base = (
      config.apiBaseUrl || "https://reseller-command-center-black.vercel.app"
    ).replace(/\/+$/, "");

    // 1. Check eBay (fast server API call — past 3 days, cascadeDelist: true)
    try {
      const res = await fetch(`${base}/api/ebay/sync-sales`, {
        method: "POST",
        headers: buildBridgeHeaders(config, true),
        credentials: "include",
        body: JSON.stringify({ daysBack: 3, cascadeDelist: true }),
      });
      if (res.ok) {
        const d = await res.json();
        summary.ebayNew = Number(d.importedCount || 0);
        summary.delistsTriggered += Number(d.delistedCount || 0);
      }
    } catch (e) {
      summary.errors.push(`eBay: ${e instanceof Error ? e.message : String(e)}`);
    }

    // 2. Check Poshmark, Mercari, Depop & Etsy quietly in background tabs (auto-closes after scraping)
    for (const mkt of ["poshmark", "mercari", "depop", "etsy"]) {
      try {
        const r = await importMarketplaceSales(mkt, {
          cascadeDelist: true,
          background,
        });
        if (mkt === "poshmark") summary.poshmarkNew = Number(r.importedCount || 0);
        if (mkt === "mercari") summary.mercariNew = Number(r.importedCount || 0);
        if (mkt === "depop") summary.depopNew = Number(r.importedCount || 0);
        if (mkt === "etsy") summary.etsyNew = Number(r.importedCount || 0);
        summary.delistsTriggered += Number(r.delistedCount || 0);
        if (r.blockedByCircuitBreaker) {
          summary.errors.push(`${mkt}: ${r.message || "Safety brake triggered"}`);
        }
      } catch (e) {
        summary.errors.push(`${mkt}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }

    // 3. Immediately poll queue & dispatch any urgent delist jobs right away!
    const refreshed = await refreshJobsCache(true);
    const pendingDelists = Array.isArray(refreshed.jobs)
      ? refreshed.jobs.filter(
          (j) =>
            j.status === "pending" &&
            j.action === "delist" &&
            (j.marketplace === "poshmark" ||
              j.marketplace === "mercari" ||
              j.marketplace === "depop" ||
              j.marketplace === "facebook")
        )
      : [];
    if (pendingDelists.length > 0) {
      if (config.autoPilot) {
        // Kick Auto-Pilot immediately instead of waiting for the next 2-min poll alarm!
        runAutoPilotTick().catch(() => {});
      } else {
        // Interactive mode: dispatch the first urgent delist job right away (chaining handles the rest)
        await dispatchJobToTab(pendingDelists[0], { autoPilot: false });
      }
    }

    const totalNew =
      summary.ebayNew +
      summary.poshmarkNew +
      summary.mercariNew +
      summary.depopNew +
      summary.etsyNew;
    const finalMessage =
      totalNew > 0 || summary.delistsTriggered > 0
        ? `Found ${totalNew} new sale${totalNew === 1 ? "" : "s"} (eBay ${summary.ebayNew}, Posh ${summary.poshmarkNew}, Mercari ${summary.mercariNew}, Depop ${summary.depopNew}, Etsy ${summary.etsyNew}) · ${summary.delistsTriggered} auto-delist${summary.delistsTriggered === 1 ? "" : "s"} triggered!`
        : `Checked eBay, Poshmark, Mercari, Depop & Etsy — no new sales to delist right now.`;

    await chrome.storage.local
      .set({
        rccLastSaleWatch: {
          at: new Date().toISOString(),
          message: finalMessage,
          errors: summary.errors.slice(0, 5),
          totalNew,
          delistsTriggered: summary.delistsTriggered,
        },
      })
      .catch(() => {});

    return {
      ok: true,
      ...summary,
      message: finalMessage,
    };
  } finally {
    saleWatchBusy = false;
  }
}

async function linkExistingMatch(payload) {
  const config = await getConfig();
  const base = (
    config.apiBaseUrl || "https://reseller-command-center-black.vercel.app"
  ).replace(/\/+$/, "");

  const res = await fetch(`${base}/api/extension/import-listings`, {
    method: "POST",
    headers: buildBridgeHeaders(config, true),
    credentials: "include",
    body: JSON.stringify(payload),
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data.error || `Link failed (${res.status})`);
  }
  await refreshJobsCache();
  return { ok: true, ...data };
}

async function deleteExtensionJob(jobId) {
  const config = await getConfig();
  const base = (
    config.apiBaseUrl || "https://reseller-command-center-black.vercel.app"
  ).replace(/\/+$/, "");

  const res = await fetch(
    `${base}/api/extension/jobs?id=${encodeURIComponent(jobId)}`,
    {
      method: "DELETE",
      headers: buildBridgeHeaders(config),
      credentials: "include",
    }
  );
  if (!res.ok) {
    throw new Error(`Cancel job failed (${res.status})`);
  }
  await refreshJobsCache();
  return { ok: true };
}

chrome.runtime.onInstalled.addListener(async () => {
  const config = await getConfig();
  await configureAlarm(config);
  await refreshJobsCache(false);
});

chrome.runtime.onStartup.addListener(async () => {
  const config = await getConfig();
  await configureAlarm(config);
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === POLL_ALARM_NAME) {
    refreshJobsCache(true);
  } else if (alarm.name === SALE_WATCH_ALARM_NAME) {
    getConfig().then((cfg) => {
      if (cfg.autoPilot || cfg.autoSaleWatch !== false) {
        runSaleWatchCycle({ background: true });
      }
    });
  } else if (alarm.name === EBAY_SYNC_ALARM_NAME) {
    getConfig().then((cfg) => {
      if (cfg.autoPilot && cfg.autoSyncMarketplaces !== false) {
        runFullMarketplaceSync({
          includeEbay: true,
          includePoshmark: false,
          includeMercari: false,
          includeDepop: false,
          manual: false,
        });
      }
    });
  } else if (alarm.name === MARKETPLACE_SYNC_ALARM_NAME) {
    getConfig().then((cfg) => {
      if (cfg.autoPilot && cfg.autoSyncMarketplaces !== false) {
        runFullMarketplaceSync({
          includeEbay: true,
          includePoshmark: true,
          includeMercari: true,
          includeDepop: true,
          manual: false,
        });
      }
    });
  }
});

const watchedPublishTabs = new Map();

async function broadcastToCommandCenterTabs(payload) {
  try {
    const tabs = await chrome.tabs.query({
      url: [
        "https://reseller-command-center-black.vercel.app/*",
        "https://*.vercel.app/*",
        "http://localhost:3000/*",
      ],
    });
    for (const t of tabs) {
      if (t.id) {
        chrome.tabs.sendMessage(t.id, payload).catch(() => {});
      }
    }
  } catch {
    // ignore
  }
}

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  const watch = watchedPublishTabs.get(tabId);
  if (!watch) return;
  const url = changeInfo.url || tab?.url || "";
  if (!url) return;

  const isPoshmarkPublished =
    watch.marketplace === "poshmark" &&
    url.includes("poshmark.com") &&
    !url.includes("/create-listing") &&
    (url.includes("/listing/") || url.includes("/closet/"));

  const isMercariConfirmation = /\/sell\/confirmation\/m\d{8,14}/i.test(url);
  const isMercariPublished =
    watch.marketplace === "mercari" &&
    url.includes("mercari.com") &&
    (isMercariConfirmation ||
      (!url.includes("/sell") &&
        (url.includes("/item/m") || url.includes("/us/item/m") || url.includes("/mypage/"))));

  const depopPath = (() => {
    try {
      return new URL(url).pathname.toLowerCase();
    } catch {
      return "";
    }
  })();
  const isDepopShopProfile =
    /^\/[a-z0-9._-]{2,}\/?$/.test(depopPath) &&
    !/^\/(login|signin|signup|search|category|bag|cart|checkout|messages|settings|help|about|sell|products|drafts)\/?$/.test(
      depopPath
    );
  const isDepopDonePage =
    depopPath.includes("/done") || /^done\s*[-–—]\s*depop/i.test(tab?.title || "");
  const isDepopPublished =
    watch.marketplace === "depop" &&
    url.includes("depop.com") &&
    !depopPath.includes("/login") &&
    (isDepopDonePage ||
      (!depopPath.includes("/products/create") &&
        !depopPath.includes("/products/edit") &&
        (depopPath.startsWith("/products/") ||
          depopPath.includes("/sellinghub") ||
          depopPath.startsWith("/selling") ||
          isDepopShopProfile)));

  if (!isPoshmarkPublished && !isMercariPublished && !isDepopPublished) return;

  // Wait for page load completion on closet / mypage / sellinghub / depop shop profile so we can grab the exact matching listing URL.
  // Mercari/Depop use SPA navigation (history.pushState), so tab.status can already be "complete" when changeInfo.url fires.
  if (
    (url.includes("/closet/") ||
      url.includes("/mypage/") ||
      url.includes("/sellinghub") ||
      (watch.marketplace === "depop" && !depopPath.startsWith("/products/"))) &&
    changeInfo.status !== "complete" &&
    tab?.status !== "complete"
  ) {
    return;
  }

  watchedPublishTabs.delete(tabId);

  let finalUrl = url.split("?")[0];
  let finalExternalId = null;

  if (watch.marketplace === "poshmark") {
    const directPm = finalUrl.match(/([0-9a-f]{24})(?:[/?#]|$)/i);
    if (directPm) {
      finalExternalId = directPm[1];
    }
  } else if (watch.marketplace === "mercari") {
    const directId = finalUrl.match(/(?:^|[^a-z0-9])(m\d{9,13})(?:$|[^a-z0-9])/i);
    if (directId) {
      finalExternalId = directId[1];
      finalUrl = `https://www.mercari.com/us/item/${directId[1]}/`;
    }
  } else if (watch.marketplace === "depop") {
    const directDepop = finalUrl.match(/\/products\/(?:edit\/)?([a-z0-9_-]{3,})/i);
    if (directDepop && !/^create$/i.test(directDepop[1])) {
      finalExternalId = directDepop[1];
      finalUrl = `https://www.depop.com/products/${directDepop[1]}/`;
    }
  }

  if (watch.marketplace === "poshmark" && url.includes("/closet/")) {
    try {
      const injected = await chrome.scripting.executeScript({
        target: { tabId },
        args: [watch.title || "", watch.watchStartedAtMs || Date.now()],
        func: async (targetTitle, watchStartedAtMs) => {
          const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
          const stop = new Set([
            "the", "and", "for", "with", "from", "new", "size", "of", "in", "on", "to", "by",
          ]);
          const tok = (s) =>
            String(s || "")
              .toLowerCase()
              .replace(/[^a-z0-9]+/g, " ")
              .split(/\s+/)
              .filter((w) => w.length >= 2 && !stop.has(w));
          const targetTokens = new Set(tok(targetTitle));

          // Every Poshmark listing URL ends with a 24-hex MongoDB ObjectId whose first 8 hex
          // digits are its exact Unix creation timestamp in seconds!
          const extractIdAndCreatedMs = (urlStr) => {
            const m = String(urlStr || "").match(/([0-9a-f]{24})(?:[/?#]|$)/i);
            if (!m) return { id: null, createdMs: null };
            const sec = parseInt(m[1].slice(0, 8), 16);
            return {
              id: m[1],
              createdMs: Number.isFinite(sec) ? sec * 1000 : null,
            };
          };

          const scoreCandidate = (textOrSlug) => {
            if (targetTokens.size === 0) return 0;
            const candTokens = new Set(tok(textOrSlug));
            if (candTokens.size === 0) return 0;
            let hit = 0;
            for (const w of targetTokens) {
              if (candTokens.has(w)) hit += 1;
            }
            const dice = (2 * hit) / (targetTokens.size + candTokens.size);
            const contain = hit / Math.min(targetTokens.size, candTokens.size);
            return dice * 0.72 + contain * 0.28;
          };

          // Reject any listing created > 3 minutes before this publish job started!
          // This makes it mathematically impossible to match an older sibling listing
          // (like an earlier Ertl figurine or duplicate brand item).
          const minFreshCreatedMs = Number(watchStartedAtMs || Date.now()) - 180_000;

          const searchDoc = (doc) => {
            const links = Array.from(doc.querySelectorAll('a[href*="/listing/"]'));
            let best = null;
            let bestScore = 0;
            let bestCreatedMs = 0;

            for (const link of links) {
              const href = link.getAttribute("href") || "";
              const full = href.startsWith("http")
                ? href.split("?")[0]
                : `https://poshmark.com${href.split("?")[0]}`;
              const { id, createdMs } = extractIdAndCreatedMs(full);
              if (!id || !createdMs || createdMs < minFreshCreatedMs) {
                continue;
              }

              const card =
                link.closest('[data-et-name="listing"], .card, .tile, article, li') ||
                link.parentElement;
              const titleText =
                card?.querySelector(".tile__title, [data-et-name='listing_title']")?.textContent ||
                link.getAttribute("title") ||
                link.querySelector("img")?.getAttribute("alt") ||
                href.replace(/\/listing\//i, "").replace(/-[0-9a-f]{24}$/i, "");
              const score = Math.max(scoreCandidate(titleText), scoreCandidate(href));

              if (
                score > bestScore ||
                (Math.abs(score - bestScore) < 0.02 && createdMs > bestCreatedMs)
              ) {
                bestScore = score;
                bestCreatedMs = createdMs;
                best = { url: full, id };
              }
            }
            return bestScore >= 0.55 ? best : null;
          };

          // Retry up to 8 times (~12s) because Poshmark's closet feed can lag several seconds after publishing
          for (let attempt = 0; attempt < 8; attempt++) {
            const fromDom = searchDoc(document);
            if (fromDom) return fromDom;

            if (attempt > 0) {
              try {
                const res = await fetch(
                  `${window.location.pathname}?availability=available&sort_by=added_desc&_t=${Date.now()}`,
                  { credentials: "include" }
                );
                if (res.ok) {
                  const html = await res.text();
                  const doc = new DOMParser().parseFromString(html, "text/html");
                  const fromFetch = searchDoc(doc);
                  if (fromFetch) return fromFetch;
                }
              } catch {
                // ignore
              }
            }
            await sleep(1500);
          }
          return null;
        },
      });
      if (injected?.[0]?.result?.url) {
        finalUrl = injected[0].result.url;
        finalExternalId = injected[0].result.id || finalExternalId;
      }
    } catch {
      // fall back to closet URL
    }
  } else if (watch.marketplace === "mercari" && url.includes("/mypage/")) {
    try {
      const injected = await chrome.scripting.executeScript({
        target: { tabId },
        args: [watch.title || ""],
        func: async (targetTitle) => {
          const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
          const stop = new Set([
            "the", "and", "for", "with", "from", "new", "size", "of", "in", "on", "to", "by",
            "promote", "active", "inactive", "views", "likes", "clicks",
          ]);
          const tok = (s) =>
            String(s || "")
              .toLowerCase()
              .replace(/[^a-z0-9]+/g, " ")
              .split(/\s+/)
              .filter((w) => w.length >= 2 && !stop.has(w));
          const targetTokens = new Set(tok(targetTitle));

          const score = (text) => {
            if (targetTokens.size === 0) return 0;
            const cand = new Set(tok(text));
            if (cand.size === 0) return 0;
            let hit = 0;
            for (const w of targetTokens) {
              if (cand.has(w)) hit += 1;
            }
            const dice = (2 * hit) / (targetTokens.size + cand.size);
            const contain = hit / Math.min(targetTokens.size, cand.size);
            return dice * 0.55 + contain * 0.45;
          };

          const extractMercariId = (str) => {
            const m = String(str || "").match(/(?:^|[^a-z0-9])(m\d{9,13})(?:$|[^a-z0-9])/i);
            return m ? m[1] : null;
          };

          // Retry up to 8 times (~10s) so Mercari's React /mypage/listings/active/ table finishes fetching
          for (let attempt = 0; attempt < 8; attempt++) {
            // If page redirected to the direct item URL while waiting, use it immediately
            const urlId = extractMercariId(window.location.href);
            if (urlId) {
              return { id: urlId, url: `https://www.mercari.com/us/item/${urlId}/` };
            }

            let bestId = null;
            let bestScore = 0;

            // Strategy 1: Scan all anchors pointing to any Mercari item/edit URL
            const anchors = Array.from(document.querySelectorAll("a[href]"));
            for (const a of anchors) {
              const href = a.getAttribute("href") || "";
              const row =
                a.closest('tr, [role="row"], li, article, [data-testid*="Listing"], [data-testid*="Item"]') ||
                a.parentElement?.parentElement ||
                a;
              const id =
                extractMercariId(href) ||
                extractMercariId(row?.querySelector("img")?.getAttribute("src")) ||
                extractMercariId(row?.innerHTML);
              if (!id) continue;

              const ownText = (
                a.innerText ||
                a.getAttribute("title") ||
                a.querySelector("img")?.getAttribute("alt") ||
                ""
              ).trim();
              const rowText = (row?.innerText || "").trim();
              const s = Math.max(score(ownText), score(rowText));
              if (s > bestScore) {
                bestScore = s;
                bestId = id;
              }
            }

            // Strategy 2: Scan all Mercari CDN thumbnails (photos/mXXXXXXXXXXX_1.jpg) and match their row
            if (bestScore < 0.55) {
              const imgs = Array.from(document.querySelectorAll("img[src]"));
              for (const img of imgs) {
                const id = extractMercariId(img.getAttribute("src"));
                if (!id) continue;
                let row =
                  img.closest('tr, [role="row"], li, article, [data-testid*="Listing"], [data-testid*="Item"]') ||
                  img.parentElement;
                for (let up = 0; up < 4 && row && (row.innerText || "").trim().length < 12; up++) {
                  row = row.parentElement;
                }
                const s = Math.max(
                  score(img.getAttribute("alt") || ""),
                  score(row?.innerText || "")
                );
                if (s > bestScore) {
                  bestScore = s;
                  bestId = id;
                }
              }
            }

            if (bestScore >= 0.50 && bestId) {
              return { id: bestId, url: `https://www.mercari.com/us/item/${bestId}/` };
            }
            await sleep(1200);
          }
          return null;
        },
      });
      if (injected?.[0]?.result?.url) {
        finalUrl = injected[0].result.url;
        finalExternalId = injected[0].result.id || null;
      }
    } catch {
      // fall back to mypage URL
    }
  } else if (watch.marketplace === "depop" && !finalExternalId) {
    try {
      const injected = await chrome.scripting.executeScript({
        target: { tabId },
        args: [watch.title || ""],
        func: async (targetTitle) => {
          const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
          const tok = (s) =>
            String(s || "")
              .toLowerCase()
              .replace(/[^a-z0-9]+/g, " ")
              .split(/\s+/)
              .filter((w) => w.length >= 2);
          const targetTokens = new Set(tok(targetTitle));
          const score = (text) => {
            if (targetTokens.size === 0) return 0;
            const cand = new Set(tok(text));
            if (cand.size === 0) return 0;
            let hit = 0;
            for (const w of targetTokens) {
              if (cand.has(w)) hit += 1;
            }
            return (2 * hit) / (targetTokens.size + cand.size);
          };

          for (let attempt = 0; attempt < 6; attempt++) {
            const direct = window.location.pathname.match(/\/products\/(?:edit\/)?([a-z0-9_-]{3,})/i);
            if (direct && !/^(create|new)$/i.test(direct[1])) {
              return { id: direct[1], url: `https://www.depop.com/products/${direct[1]}/` };
            }
            const links = Array.from(document.querySelectorAll('a[href*="/products/"]'));
            let best = null;
            let bestScore = -1;
            for (let i = 0; i < links.length; i++) {
              const a = links[i];
              const href = a.getAttribute("href") || "";
              const m = href.match(/\/products\/(?:edit\/)?([a-z0-9_-]{3,})/i);
              if (!m || /^(create|new|drafts?)$/i.test(m[1])) continue;
              const slug = m[1];
              const card = a.closest("li, article, div") || a;
              const txt = `${slug.replace(/[-_]+/g, " ")} ${a.getAttribute("aria-label") || ""} ${a.querySelector("img")?.getAttribute("alt") || ""} ${card?.innerText || ""}`;
              // Newly posted Depop items appear at the very top of the shop grid (index 0)
              const s = score(txt) + (i === 0 ? 0.15 : 0);
              if (s > bestScore) {
                bestScore = s;
                best = { id: slug, url: `https://www.depop.com/products/${slug}/` };
              }
            }
            if (best && (bestScore >= 0.25 || links.length > 0)) {
              return best;
            }
            await sleep(900);
          }
          return null;
        },
      });
      if (injected?.[0]?.result?.url) {
        finalUrl = injected[0].result.url;
        finalExternalId = injected[0].result.id || null;
      }
    } catch {
      // fall through to API resolver
    }
    if (!finalExternalId) {
      try {
        const resolved = await resolveLatestDepopProduct({
          title: watch.title || "",
          price: watch.listedPrice || 0,
        });
        if (resolved?.ok && resolved.slug && resolved.url) {
          finalUrl = resolved.url;
          finalExternalId = resolved.slug;
        }
      } catch {
        // keep fallback URL
      }
    }
  }

  try {
    await updateJobStatus(watch.jobId, "completed", {
      externalUrl: finalUrl,
      externalListingId: finalExternalId || undefined,
      listedPrice: watch.listedPrice,
    });
    await refreshJobsCache(false);
    await broadcastToCommandCenterTabs({
      type: "RCC_JOB_COMPLETED",
      jobId: watch.jobId,
      marketplace: watch.marketplace,
      sku: watch.sku,
      externalUrl: finalUrl,
      listedPrice: watch.listedPrice,
    });
    await releaseOrCloseWorkerTab(tabId, watch.marketplace, Boolean(watch.autoPilot));
    if (watch.autoPilot) {
      // Polite pacing: 9s between Depop listings avoids Depop WAF/redirect-loop throttling; 4.5s for Poshmark/Mercari
      const nextDelayMs = watch.marketplace === "depop" ? 9000 : 4500;
      setTimeout(() => {
        refreshJobsCache(true);
      }, nextDelayMs);
    }
  } catch (err) {
    console.warn("[RCC] Auto-complete publish sync error:", err);
  }
});

const watchedDelistTabs = new Map();

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  const delistWatch = watchedDelistTabs.get(tabId);
  if (!delistWatch) return;
  const url = changeInfo.url || tab?.url || "";
  if (!url) return;

  // Never treat a redirect to login as a successful delist!
  if (/\/login\b|\/signin\b|\/sign-in\b/i.test(url)) {
    watchedDelistTabs.delete(tabId);
    return;
  }

  let confirmedNavigatedAway = false;
  if (delistWatch.marketplace === "poshmark") {
    const leftEditPage =
      url.includes("poshmark.com") &&
      !url.includes("/edit-listing") &&
      (!delistWatch.listingId || !url.includes(delistWatch.listingId)) &&
      (url.includes("/closet/") ||
        url.includes("/feed") ||
        url.includes("/seller-hub") ||
        url.includes("/my-listings") ||
        url.includes("/shop") ||
        /poshmark\.com\/?(\?|$)/i.test(url));
    confirmedNavigatedAway = leftEditPage;
  } else if (delistWatch.marketplace === "mercari") {
    const leftEditPage =
      url.includes("mercari.com") &&
      !url.includes("/sell/edit") &&
      (url.includes("/mypage/listings") || url.includes("/us/item/"));
    confirmedNavigatedAway = leftEditPage;
  } else if (delistWatch.marketplace === "depop") {
    const leftEditPage =
      url.includes("depop.com") &&
      !url.includes("/products/edit") &&
      (!delistWatch.listingId || !url.includes(delistWatch.listingId)) &&
      (url.includes("/sellinghub") || /depop\.com\/[^/]+\/?(\?|$)/i.test(url));
    confirmedNavigatedAway = leftEditPage;
  }

  if (!confirmedNavigatedAway) return;
  watchedDelistTabs.delete(tabId);

  try {
    await updateJobStatus(delistWatch.jobId, "completed", {
      marketplace: delistWatch.marketplace,
    });
    await refreshJobsCache(false);
    await broadcastToCommandCenterTabs({
      type: "RCC_JOB_COMPLETED",
      jobId: delistWatch.jobId,
      marketplace: delistWatch.marketplace,
    });
    if (delistWatch.autoPilot) {
      setTimeout(() => {
        chrome.tabs.remove(tabId).catch(() => {});
      }, 1800);
    }
  } catch (err) {
    console.warn("[RCC] Auto-complete delist navigation sync error:", err);
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  watchedPublishTabs.delete(tabId);
  watchedDelistTabs.delete(tabId);
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    try {
      switch (message.type) {
        case "RCC_GET_STATE": {
          const config = await getConfig();
          const stored = await chrome.storage.local.get([
            "rccJobs",
            "rccLastPollAt",
            "rccLastError",
            "rccLastMarketplaceSync",
            "rccLastSaleWatch",
          ]);
          sendResponse({
            ok: true,
            config,
            jobs: stored.rccJobs || [],
            lastPollAt: stored.rccLastPollAt || null,
            lastError: stored.rccLastError || null,
            lastMarketplaceSync: stored.rccLastMarketplaceSync || null,
            lastSaleWatch: stored.rccLastSaleWatch || null,
          });
          break;
        }
        case "RCC_SAVE_CONFIG": {
          const config = await saveConfig(message.config || {});
          const refreshed = await refreshJobsCache(Boolean(config.autoPilot));
          sendResponse({ ok: true, config, ...refreshed });
          break;
        }
        case "RCC_POLL_NOW": {
          const result = await refreshJobsCache(true);
          sendResponse(result);
          break;
        }
        case "RCC_RUN_JOB": {
          const config = await getConfig();
          const result = await dispatchJobToTab(message.job, {
            autoPilot: Boolean(message.autoPilot),
            autoPilotSaveDraft:
              message.autoPilotSaveDraft !== undefined
                ? Boolean(message.autoPilotSaveDraft)
                : config.autoPilotSaveDraft !== false,
          });
          sendResponse(result);
          break;
        }
        case "RCC_WATCH_PUBLISH_SUCCESS": {
          if (sender?.tab?.id && message.jobId) {
            watchedPublishTabs.set(sender.tab.id, {
              jobId: message.jobId,
              marketplace: message.marketplace,
              sku: message.sku || "",
              title: message.title || "",
              listedPrice: message.listedPrice,
              autoPilot: Boolean(message.autoPilot),
              watchStartedAtMs: Date.now(),
            });
          }
          sendResponse({ ok: true });
          break;
        }
        case "RCC_WATCH_DELIST_SUCCESS": {
          if (sender?.tab?.id && message.jobId) {
            watchedDelistTabs.set(sender.tab.id, {
              jobId: message.jobId,
              marketplace: message.marketplace,
              listingId: message.listingId || "",
              autoPilot: Boolean(message.autoPilot),
              watchStartedAtMs: Date.now(),
            });
          }
          sendResponse({ ok: true });
          break;
        }
        case "RCC_CLEAR_DELIST_WATCH": {
          if (sender?.tab?.id) {
            watchedDelistTabs.delete(sender.tab.id);
          }
          sendResponse({ ok: true });
          break;
        }
        case "RCC_REDIRECT_DELIST_TAB": {
          const tabId = sender?.tab?.id;
          const targetUrl = String(message.url || "").trim();
          const nextJob = message.job;
          const attempt = Number(nextJob?._redirectAttempt || 0);
          if (!tabId || !targetUrl || !nextJob || attempt >= 10) {
            sendResponse({ ok: false, error: "Cannot redirect delist tab" });
            break;
          }
          watchedDelistTabs.delete(tabId);
          const updatedJob = {
            ...nextJob,
            _redirectAttempt: attempt + 1,
          };
          await chrome.tabs.update(tabId, { url: targetUrl });
          await new Promise((resolve) => {
            let done = false;
            const finish = () => {
              if (done) return;
              done = true;
              chrome.tabs.onUpdated.removeListener(listener);
              setTimeout(resolve, 1400);
            };
            const listener = (id, changeInfo) => {
              if (id === tabId && changeInfo.status === "complete") {
                finish();
              }
            };
            chrome.tabs.onUpdated.addListener(listener);
            setTimeout(finish, 12000);
          });
          await chrome.tabs.sendMessage(tabId, {
            type: "RCC_EXECUTE_JOB",
            job: updatedJob,
            autoPilot: Boolean(message.autoPilot),
            autoPilotSaveDraft: false,
          });
          sendResponse({ ok: true });
          break;
        }
        case "RCC_CLOSE_SENDER_TAB": {
          if (sender?.tab?.id) {
            await chrome.tabs.remove(sender.tab.id);
          }
          sendResponse({ ok: true });
          break;
        }
        case "RCC_JOB_STATUS_UPDATE": {
          if (sender?.tab?.id) {
            // Keep watching the tab during `needs_user_confirm` so the moment the user clicks
            // Post listing on Depop/Poshmark/Mercari, the redirect auto-completes the job!
            if (message.status === "completed" || message.status === "failed") {
              watchedPublishTabs.delete(sender.tab.id);
            }
            watchedDelistTabs.delete(sender.tab.id);
          }
          if (message.jobId && message.status !== "processing") {
            dispatchedJobIds.delete(message.jobId);
          }
          await updateJobStatus(message.jobId, message.status, message.extra || {});
          await refreshJobsCache(false);
          const tabUrlLower = (sender?.tab?.url || "").toLowerCase();
          const inferredMkt = String(
            message.extra?.marketplace ||
              (tabUrlLower.includes("depop.com")
                ? "depop"
                : tabUrlLower.includes("mercari.com")
                  ? "mercari"
                  : tabUrlLower.includes("poshmark.com")
                    ? "poshmark"
                    : "")
          ).toLowerCase();

          let circuitTripped = false;
          if (message.status === "completed") {
            if (inferredMkt) {
              consecutiveFailuresByMarketplace.set(inferredMkt, 0);
              pausedMarketplacesUntil.delete(inferredMkt);
            }
            await broadcastToCommandCenterTabs({
              type: "RCC_JOB_COMPLETED",
              jobId: message.jobId,
              marketplace: message.extra?.marketplace || "",
              externalUrl: message.extra?.externalUrl || "",
              listedPrice: message.extra?.listedPrice,
            });
            if (sender?.tab?.id) {
              await releaseOrCloseWorkerTab(
                sender.tab.id,
                message.extra?.marketplace || "",
                true
              );
            }
          } else if (message.status === "failed" && inferredMkt) {
            const nextFailCount =
              (consecutiveFailuresByMarketplace.get(inferredMkt) || 0) + 1;
            consecutiveFailuresByMarketplace.set(inferredMkt, nextFailCount);
            if (nextFailCount >= 3) {
              circuitTripped = true;
              pausedMarketplacesUntil.set(inferredMkt, Date.now() + 15 * 60 * 1000);
              const errNote = `Auto-Pilot paused for ${inferredMkt} after ${nextFailCount} consecutive errors: ${message.extra?.errorMessage || "unknown error"}`;
              await chrome.storage.local.set({ rccLastError: errNote });
              await chrome.action.setBadgeText({ text: "ERR" }).catch(() => {});
              await chrome.action
                .setBadgeBackgroundColor({ color: "#B91C1C" })
                .catch(() => {});
            }
          }
          // Keep Auto-Pilot moving smoothly through the queue when a job finishes, saves draft, or pauses for review!
          if (message.status !== "processing" && !circuitTripped) {
            const cfg = await getConfig();
            if (cfg.autoPilot) {
              const isDepopTab = inferredMkt === "depop";
              const nextDelayMs = isDepopTab ? 9000 : 4500;
              setTimeout(() => {
                refreshJobsCache(true);
              }, nextDelayMs);
            }
          }
          sendResponse({ ok: true });
          break;
        }
        case "RCC_DELETE_JOB": {
          const delResult = await deleteExtensionJob(message.jobId);
          sendResponse(delResult);
          break;
        }
        case "RCC_FETCH_IMAGE_BLOB": {
          const img = await fetchImageAsBase64(message.url);
          sendResponse({ ok: true, ...img });
          break;
        }
        case "RCC_SCAN_ACTIVE_TAB": {
          const scanResult = await scanActiveTabAndImport();
          sendResponse(scanResult);
          break;
        }
        case "RCC_AUDIT_MERCARI_SHIPPING": {
          const auditResult = await auditMercariShippingBackground();
          sendResponse(auditResult);
          break;
        }
        case "RCC_LINK_EXISTING_MATCH": {
          const linkResult = await linkExistingMatch(message.payload || {});
          await broadcastToCommandCenterTabs({
            type: "RCC_JOB_COMPLETED",
            marketplace: message.payload?.marketplace || "",
            sku: message.payload?.sku || "",
            externalUrl: message.payload?.externalUrl || "",
            listedPrice: message.payload?.listedPrice,
          });
          sendResponse(linkResult);
          break;
        }
        case "RCC_IMPORT_STANDALONE_LISTINGS": {
          const importResult = await importStandaloneListings(
            message.payload || {}
          );
          await broadcastToCommandCenterTabs({
            type: "RCC_JOB_COMPLETED",
            marketplace: message.payload?.marketplace || "facebook",
            sku: "",
          });
          sendResponse(importResult);
          break;
        }
        case "RCC_MARK_POLICY_BLOCKED": {
          const blockResult = await markMarketplacePolicyBlocked({
            jobId: message.jobId,
            itemId: message.itemId,
            marketplace: message.marketplace,
            rule: message.rule,
            reason: message.reason,
          });
          await broadcastToCommandCenterTabs({
            type: "RCC_JOB_COMPLETED",
            marketplace: message.marketplace || "poshmark",
            sku: "",
          });
          sendResponse(blockResult);
          break;
        }
        case "RCC_IMPORT_SALES": {
          const salesRes = await importMarketplaceSales(message.marketplace, {
            cascadeDelist: Boolean(message.cascadeDelist),
            background: false,
          });
          sendResponse(salesRes);
          break;
        }
        case "RCC_CHECK_NEW_SALES": {
          const watchRes = await runSaleWatchCycle({ background: true });
          sendResponse(watchRes);
          break;
        }
        case "RCC_RESOLVE_LATEST_DEPOP_PRODUCT": {
          const resolved = await resolveLatestDepopProduct({
            title: message.title || "",
            price: message.price || 0,
          });
          sendResponse(resolved);
          break;
        }
        case "RCC_SYNC_ALL_MARKETPLACES": {
          const syncRes = await runFullMarketplaceSync({
            includeEbay: message.includeEbay !== false,
            includePoshmark: message.includePoshmark !== false,
            includeMercari: message.includeMercari !== false,
            includeDepop: message.includeDepop !== false,
            manual: true,
          });
          sendResponse(syncRes);
          break;
        }
        default:
          sendResponse({ ok: false, error: "Unknown message type" });
      }
    } catch (err) {
      sendResponse({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  })();

  return true;
});
