const jobsContainer = document.getElementById("jobs-container");
const jobCountEl = document.getElementById("job-count");
const pollMetaEl = document.getElementById("poll-meta");
const errorBarEl = document.getElementById("error-bar");

const modeEl = document.getElementById("cfg-mode");
const apiUrlEl = document.getElementById("cfg-api-url");
const passcodeEl = document.getElementById("cfg-passcode");
const cfgDetailsEl = document.getElementById("cfg-details");
const sbUrlEl = document.getElementById("cfg-sb-url");
const sbKeyEl = document.getElementById("cfg-sb-key");
const bridgeFieldsEl = document.getElementById("bridge-fields");
const supabaseFieldsEl = document.getElementById("supabase-fields");
const autoPilotEl = document.getElementById("cfg-autopilot");
const autoPilotBadgeEl = document.getElementById("autopilot-badge");
const autoSaleWatchEl = document.getElementById("cfg-autosalewatch");
const saleWatchMetaEl = document.getElementById("salewatch-meta");
const saleWatchBadgeEl = document.getElementById("salewatch-badge");
const autoSyncEl = document.getElementById("cfg-autosync");
const autoSyncMetaEl = document.getElementById("autosync-meta");
const btnSyncAllMkts = document.getElementById("btn-sync-all-mkts");

function updateAutoPilotBadge(enabled) {
  if (!autoPilotBadgeEl) return;
  autoPilotBadgeEl.textContent = enabled
    ? "Mac Mini Auto-Pilot ON"
    : "1-Click Interactive";
  autoPilotBadgeEl.style.color = enabled ? "#b45309" : "#0f766e";
}

function toggleModeFields() {
  const isSb = modeEl.value === "supabase";
  bridgeFieldsEl.style.display = isSb ? "none" : "block";
  supabaseFieldsEl.style.display = isSb ? "block" : "none";
}

modeEl.addEventListener("change", toggleModeFields);

if (autoPilotEl) {
  autoPilotEl.addEventListener("change", async () => {
    const enabled = Boolean(autoPilotEl.checked);
    updateAutoPilotBadge(enabled);
    await chrome.runtime.sendMessage({
      type: "RCC_SAVE_CONFIG",
      config: {
        autoPilot: enabled,
        autoSaleWatch: autoSaleWatchEl ? Boolean(autoSaleWatchEl.checked) : true,
        autoPilotSaveDraft: true,
        autoSyncMarketplaces: autoSyncEl ? Boolean(autoSyncEl.checked) : true,
      },
    });
    await loadState();
  });
}

if (autoSaleWatchEl) {
  autoSaleWatchEl.addEventListener("change", async () => {
    await chrome.runtime.sendMessage({
      type: "RCC_SAVE_CONFIG",
      config: {
        autoSaleWatch: Boolean(autoSaleWatchEl.checked),
      },
    });
    await loadState();
  });
}

if (autoSyncEl) {
  autoSyncEl.addEventListener("change", async () => {
    await chrome.runtime.sendMessage({
      type: "RCC_SAVE_CONFIG",
      config: {
        autoSyncMarketplaces: Boolean(autoSyncEl.checked),
      },
    });
    await loadState();
  });
}

function resolvePopupJobUrl(job) {
  const payload = job.payload || {};
  const extUrl = typeof payload.externalUrl === "string" ? payload.externalUrl.trim() : "";
  const extId = typeof payload.externalListingId === "string" ? payload.externalListingId.trim() : "";
  const title = String(payload.mappedTitle || payload.title || job.item_title || job.item_sku || "").trim();
  const isDelist = job.action === "delist";
  const isFixShipping = payload.operation === "fix_mercari_shipping";
  const isSynth = (s) =>
    !s ||
    /^(poshmark|mercari|facebook|depop)-(?:draft-)?\d{5,}$/i.test(s) ||
    /\/(?:listing|item|products)\/(poshmark|mercari|facebook|depop)-(?:draft-)?\d{5,}/i.test(s);
  const hasRealUrl = Boolean(extUrl && /^https?:\/\//i.test(extUrl) && !isSynth(extUrl));
  const hasRealId = Boolean(extId && !isSynth(extId));

  if (job.marketplace === "poshmark") {
    const m =
      (hasRealId ? extId.match(/([0-9a-f]{24})/i) : null) ||
      (hasRealUrl ? extUrl.match(/([0-9a-f]{24})/i) : null);
    if (m?.[1]) {
      return isDelist
        ? `https://poshmark.com/edit-listing/${m[1]}`
        : `https://poshmark.com/listing/${m[1]}`;
    }
    if (hasRealUrl) return extUrl;
    return title
      ? `https://poshmark.com/search?query=${encodeURIComponent(title)}&type=listings`
      : "https://poshmark.com/closet";
  }

  if (job.marketplace === "mercari") {
    if (hasRealUrl && /\/mypage\/listings\/draft/i.test(extUrl)) return extUrl;
    const m =
      (hasRealId ? extId.match(/(?:^|[^a-z0-9])(m\d{9,13})(?:$|[^a-z0-9])/i) : null) ||
      (hasRealUrl ? extUrl.match(/(?:^|[^a-z0-9])(m\d{9,13})(?:$|[^a-z0-9])/i) : null);
    if (m?.[1]) {
      return isDelist || isFixShipping
        ? `https://www.mercari.com/sell/edit/${m[1]}/`
        : `https://www.mercari.com/us/item/${m[1]}/`;
    }
    if (hasRealUrl) return extUrl;
    return "https://www.mercari.com/mypage/listings/active/";
  }

  if (job.marketplace === "depop") {
    const m =
      (hasRealUrl ? extUrl.match(/\/products\/(?:edit\/)?([a-z0-9_-]{3,})/i) : null) ||
      (hasRealId && !/^https?:/i.test(extId) ? [extId, extId] : null);
    if (m?.[1]) {
      const slug = m[1].replace(/\/+$/, "");
      return isDelist
        ? `https://www.depop.com/products/edit/${slug}/`
        : `https://www.depop.com/products/${slug}/`;
    }
    if (hasRealUrl) return extUrl;
    return "https://www.depop.com/sellinghub/selling/";
  }

  if (hasRealUrl) return extUrl;
  return "https://www.facebook.com/marketplace/you/selling";
}

function renderJobs(jobs) {
  const activeJobs = (jobs || []).filter(
    (j) =>
      j.status === "pending" ||
      j.status === "processing" ||
      j.status === "needs_user_confirm"
  );
  jobCountEl.textContent = `${activeJobs.length} queued`;

  if (activeJobs.length === 0) {
    jobsContainer.innerHTML =
      '<div class="empty">No pending extension jobs. Queue a Poshmark, Mercari, or Facebook Marketplace cross-list from the Command Center.</div>';
    return;
  }

  jobsContainer.innerHTML = "";
  for (const job of activeJobs) {
    const row = document.createElement("div");
    row.className = "job-row";

    const pillCls =
      job.status === "needs_user_confirm"
        ? "pill-confirm"
        : job.status === "completed"
          ? "pill-done"
          : "pill-pending";

    const isDelist = job.action === "delist";
    const price = job.payload?.suggestedPrice
      ? `$${Number(job.payload.suggestedPrice).toFixed(2)}`
      : "";
    const itemTitle =
      job.payload?.mappedTitle ||
      job.payload?.title ||
      job.item_title ||
      (isDelist ? "Sold item" : "Cross-list job");
    const subtitle = isDelist
      ? `${itemTitle}${job.error_message ? ` — ${job.error_message}` : ` (${job.payload?.reason || "auto-delist"})`}`
      : job.error_message && job.status === "needs_user_confirm"
        ? `${itemTitle} — ${job.error_message}`
        : itemTitle;

    const isFixShipping = job.payload?.operation === "fix_mercari_shipping";
    row.innerHTML = `
      <div class="job-top">
        <span class="sku">${isDelist ? "⚠ DELIST · " : isFixShipping ? "📦 PREPAID FIX · " : ""}${job.item_sku || job.item_id.slice(0, 8)} · ${job.marketplace.toUpperCase()} ${price}</span>
        <span class="pill ${pillCls}">${isDelist ? (job.status === "needs_user_confirm" ? "NEEDS ACTION" : "URGENT DELIST") : isFixShipping ? (job.status === "needs_user_confirm" ? "CHECK TAB" : "FIX PREPAID") : job.status === "needs_user_confirm" ? "DRAFT / CONFIRM" : job.status.replace(/_/g, " ")}</span>
      </div>
      <div class="title"></div>
      <div class="actions"></div>
    `;
    row.querySelector(".title").textContent = subtitle;

    const actionsEl = row.querySelector(".actions");

    if (job.status === "needs_user_confirm" || isDelist || isFixShipping) {
      const openBtn = document.createElement("button");
      openBtn.className = "btn";
      openBtn.style.color = "#1d4ed8";
      openBtn.style.borderColor = "#bfdbfe";
      openBtn.style.background = "#eff6ff";
      openBtn.textContent = "Open ↗";
      openBtn.addEventListener("click", () => {
        chrome.tabs.create({ url: resolvePopupJobUrl(job), active: true });
      });
      actionsEl.appendChild(openBtn);
    }

    const cancelBtn = document.createElement("button");
    cancelBtn.className = "btn";
    cancelBtn.style.color = "#b91c1c";
    cancelBtn.style.borderColor = "#fecaca";
    cancelBtn.textContent = "Cancel";
    cancelBtn.addEventListener("click", async () => {
      cancelBtn.disabled = true;
      cancelBtn.textContent = "Removing...";
      await chrome.runtime.sendMessage({
        type: "RCC_DELETE_JOB",
        jobId: job.id,
      });
      await loadState();
    });
    actionsEl.appendChild(cancelBtn);

    if (job.status === "needs_user_confirm") {
      if (isDelist || isFixShipping) {
        const retryBtn = document.createElement("button");
        retryBtn.className = "btn";
        retryBtn.textContent = "Retry";
        retryBtn.addEventListener("click", async () => {
          retryBtn.disabled = true;
          retryBtn.textContent = "Running...";
          await chrome.runtime.sendMessage({
            type: "RCC_RUN_JOB",
            job,
            autoPilot: false,
          });
          window.close();
        });
        actionsEl.appendChild(retryBtn);
      }

      const confirmBtn = document.createElement("button");
      confirmBtn.className = "btn btn-confirm";
      confirmBtn.textContent = isDelist
        ? "Mark Delisted"
        : isFixShipping
          ? "Mark Prepaid ✓"
          : "Confirm Published";
      confirmBtn.addEventListener("click", async () => {
        confirmBtn.disabled = true;
        await chrome.runtime.sendMessage({
          type: "RCC_JOB_STATUS_UPDATE",
          jobId: job.id,
          status: "completed",
          extra: {
            marketplace: job.marketplace,
            ...(isFixShipping ? { mercariShippingStatus: "prepaid_verified" } : {}),
          },
        });
        await loadState();
      });
      actionsEl.appendChild(confirmBtn);
    } else {
      const runBtn = document.createElement("button");
      runBtn.className = "btn btn-primary";
      runBtn.textContent = isDelist
        ? `Delist ${job.marketplace}`
        : isFixShipping
          ? "Fix Prepaid"
          : job.marketplace === "facebook"
            ? "Auto-Fill & Review"
            : `Auto-Fill ${job.marketplace}`;
      runBtn.addEventListener("click", async () => {
        runBtn.disabled = true;
        runBtn.textContent = "Opening tab...";
        await chrome.runtime.sendMessage({
          type: "RCC_RUN_JOB",
          job,
          autoPilot: false,
        });
        window.close();
      });
      actionsEl.appendChild(runBtn);
    }

    jobsContainer.appendChild(row);
  }
}

async function loadState() {
  const res = await chrome.runtime.sendMessage({ type: "RCC_GET_STATE" });
  if (!res?.ok) return;

  modeEl.value = res.config.mode || "api_bridge";
  apiUrlEl.value =
    res.config.apiBaseUrl || "https://reseller-command-center-black.vercel.app";
  passcodeEl.value = res.config.ownerPasscode || "";
  sbUrlEl.value = res.config.supabaseUrl || "";
  sbKeyEl.value = res.config.supabaseAnonKey || "";
  if (autoPilotEl) {
    autoPilotEl.checked = Boolean(res.config.autoPilot);
  }
  const saleWatchActive = Boolean(
    res.config.autoPilot || res.config.autoSaleWatch !== false
  );
  if (autoSaleWatchEl) {
    autoSaleWatchEl.checked = saleWatchActive;
  }
  if (saleWatchBadgeEl) {
    saleWatchBadgeEl.textContent = saleWatchActive ? "Auto Every 10m ON" : "Manual Only";
    saleWatchBadgeEl.style.color = saleWatchActive ? "#0f766e" : "#9a3412";
  }
  if (autoSyncEl) {
    autoSyncEl.checked = res.config.autoSyncMarketplaces !== false;
  }
  updateAutoPilotBadge(Boolean(res.config.autoPilot));
  toggleModeFields();

  if (autoSyncMetaEl && res.lastMarketplaceSync?.at) {
    const t = new Date(res.lastMarketplaceSync.at).toLocaleTimeString([], {
      hour: "numeric",
      minute: "2-digit",
    });
    autoSyncMetaEl.style.display = "block";
    autoSyncMetaEl.textContent = `Last sync ${t} · ${res.lastMarketplaceSync.summary || "Done"}`;
  }

  if (saleWatchMetaEl && res.lastSaleWatch?.at) {
    const t = new Date(res.lastSaleWatch.at).toLocaleTimeString([], {
      hour: "numeric",
      minute: "2-digit",
    });
    const errs = Array.isArray(res.lastSaleWatch.errors) ? res.lastSaleWatch.errors : [];
    saleWatchMetaEl.style.display = "block";
    if (errs.length > 0) {
      saleWatchMetaEl.style.background = "#fffbeb";
      saleWatchMetaEl.style.borderColor = "#fde68a";
      saleWatchMetaEl.style.color = "#92400e";
      saleWatchMetaEl.textContent = `Last auto-check ${t} · ${res.lastSaleWatch.message} (Warnings: ${errs.join("; ")})`;
    } else {
      saleWatchMetaEl.style.background = "#f0fdf4";
      saleWatchMetaEl.style.borderColor = "#bbf7d0";
      saleWatchMetaEl.style.color = "#166534";
      saleWatchMetaEl.textContent = `Last auto-check ${t} · ${res.lastSaleWatch.message}`;
    }
  }

  if (
    cfgDetailsEl &&
    modeEl.value === "api_bridge" &&
    (!passcodeEl.value || (res.lastError && res.lastError.includes("passcode")))
  ) {
    cfgDetailsEl.open = true;
  }

  if (res.lastPollAt) {
    pollMetaEl.textContent = `Synced ${new Date(res.lastPollAt).toLocaleTimeString()}`;
  }

  if (res.lastError) {
    errorBarEl.style.display = "block";
    errorBarEl.textContent = res.lastError;
  } else {
    errorBarEl.style.display = "none";
  }

  renderJobs(res.jobs || []);
}

document.getElementById("btn-poll").addEventListener("click", async () => {
  const btn = document.getElementById("btn-poll");
  btn.textContent = "Polling...";
  await chrome.runtime.sendMessage({ type: "RCC_POLL_NOW" });
  await loadState();
  btn.textContent = "Poll Queue";
});

document.getElementById("btn-save-cfg").addEventListener("click", async () => {
  const btn = document.getElementById("btn-save-cfg");
  btn.textContent = "Connecting...";
  await chrome.runtime.sendMessage({
    type: "RCC_SAVE_CONFIG",
    config: {
      mode: modeEl.value,
      apiBaseUrl: apiUrlEl.value.trim(),
      ownerPasscode: passcodeEl.value.trim(),
      supabaseUrl: sbUrlEl.value.trim(),
      supabaseAnonKey: sbKeyEl.value.trim(),
      autoPilot: Boolean(autoPilotEl?.checked),
      autoSaleWatch: autoSaleWatchEl ? Boolean(autoSaleWatchEl.checked) : true,
      autoPilotSaveDraft: true,
      autoSyncMarketplaces: autoSyncEl ? Boolean(autoSyncEl.checked) : true,
    },
  });
  await chrome.runtime.sendMessage({ type: "RCC_POLL_NOW" });
  await loadState();
  btn.textContent = "Save & Reconnect";
  if (cfgDetailsEl && !errorBarEl.textContent) {
    cfgDetailsEl.open = false;
  }
});

const btnScanEl = document.getElementById("btn-scan-page");
const scanStatusEl = document.getElementById("scan-status");
const scanReviewEl = document.getElementById("scan-review");

if (btnSyncAllMkts) {
  btnSyncAllMkts.addEventListener("click", async () => {
    btnSyncAllMkts.disabled = true;
    btnSyncAllMkts.textContent = "Syncing eBay, Poshmark & Mercari...";
    errorBarEl.style.display = "none";
    scanStatusEl.style.display = "none";
    scanReviewEl.innerHTML = "";

    try {
      const res = await chrome.runtime.sendMessage({
        type: "RCC_SYNC_ALL_MARKETPLACES",
        includeEbay: true,
        includePoshmark: true,
        includeMercari: true,
        includeDepop: true,
      });
      await loadState();
      if (!res?.ok) {
        errorBarEl.style.display = "block";
        errorBarEl.textContent = res?.error || res?.message || "Sync failed";
        return;
      }
      scanStatusEl.style.display = "block";
      scanStatusEl.innerHTML = `<strong>All-Marketplace Sync Complete:</strong> ${res.message}`;
    } finally {
      btnSyncAllMkts.disabled = false;
      btnSyncAllMkts.textContent = "Sync eBay, Posh, Mercari & Depop Now";
    }
  });
}

const btnAuditMercariShipping = document.getElementById("btn-audit-mercari-shipping");
if (btnAuditMercariShipping) {
  btnAuditMercariShipping.addEventListener("click", async () => {
    btnAuditMercariShipping.disabled = true;
    btnAuditMercariShipping.textContent = "Auditing all Mercari listings (~20s)...";
    errorBarEl.style.display = "none";
    scanStatusEl.style.display = "none";
    scanReviewEl.innerHTML = "";
    try {
      const res = await chrome.runtime.sendMessage({
        type: "RCC_AUDIT_MERCARI_SHIPPING",
      });
      await loadState();
      if (!res?.ok) {
        errorBarEl.style.display = "block";
        errorBarEl.textContent = res?.error || "Mercari shipping audit failed";
        return;
      }
      scanStatusEl.style.display = "block";
      scanStatusEl.innerHTML =
        `<strong>Mercari Shipping Audit Complete (${res.auditedCount || 0} checked):</strong><br/>` +
        `<span style="color:#b91c1c;font-weight:700;">${res.freeOrOwnCount || 0} Free / Ship-on-Own ⚠️</span> · ` +
        `<span style="color:#0f766e;font-weight:700;">${res.prepaidCount || 0} Prepaid ✓</span>` +
        (res.unknownCount ? ` · ${res.unknownCount} unchecked` : "") +
        `<br/><span style="color:#475569;font-size:10px;">Open Command Center → click the <strong>Mercari Free/Own</strong> filter pill to batch-fix them!</span>`;
    } finally {
      btnAuditMercariShipping.disabled = false;
      btnAuditMercariShipping.textContent = "Audit Mercari Shipping (Find Free / Ship-on-Own)";
    }
  });
}

if (btnScanEl) {
  btnScanEl.addEventListener("click", async () => {
    btnScanEl.disabled = true;
    btnScanEl.textContent = "Auto-scrolling page & matching all SKUs...";
    errorBarEl.style.display = "none";
    scanStatusEl.style.display = "none";
    scanReviewEl.innerHTML = "";

    const res = await chrome.runtime.sendMessage({
      type: "RCC_SCAN_ACTIVE_TAB",
    });

    btnScanEl.disabled = false;
    btnScanEl.textContent = "Manual Scan Active Tab (FB / Any)";

    if (!res?.ok) {
      errorBarEl.style.display = "block";
      errorBarEl.textContent = res?.error || "Scan failed";
      if (cfgDetailsEl && errorBarEl.textContent.includes("passcode")) {
        cfgDetailsEl.open = true;
      }
      return;
    }

    await loadState();

    const review = Array.isArray(res.reviewMatches) ? res.reviewMatches : [];
    const unmatched = Array.isArray(res.unmatchedListings)
      ? res.unmatchedListings
      : [];
    const escapeHtml = (s) =>
      String(s || "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");

    const remainingPlaceholders = Array.isArray(res.remainingPlaceholderItems)
      ? res.remainingPlaceholderItems
      : [];
    const remainingCount = Number(res.remainingPlaceholderCount || remainingPlaceholders.length || 0);
    const zombieDelists = Array.isArray(res.zombieDelists) ? res.zombieDelists : [];
    const zombieCount = Number(res.zombieDelistsQueued || zombieDelists.length || 0);

    scanStatusEl.style.display = "block";
    scanStatusEl.innerHTML = `<strong>${escapeHtml(String(res.marketplace || "").toUpperCase())} Scan Complete:</strong> Found ${res.scannedCount} active · <strong>${res.matchedCount} auto-linked</strong>${zombieCount ? ` · <strong style="color:#b91c1c;">${zombieCount} ALREADY SOLD — queued auto-delist!</strong>` : ""}${review.length ? ` · ${review.length} need 1-click link` : ""}${remainingCount ? ` · <span style="color:#b45309;">${remainingCount} still missing direct URL</span>` : ""}${unmatched.length ? ` · ${unmatched.length} not in Inventory yet` : ""}.`;

    if (zombieDelists.length > 0) {
      const zBox = document.createElement("div");
      zBox.style.cssText =
        "margin-top:6px;padding:7px 9px;border-radius:6px;background:#fef2f2;border:1px solid #fecaca;font-size:10.5px;color:#991b1b;";
      const zHtml = zombieDelists
        .slice(0, 10)
        .map(
          (z) =>
            `<div style="margin-top:2px;">• <strong>${escapeHtml(z.sku)}</strong> (sold on ${escapeHtml(String(z.soldOn || "").toUpperCase())}) — ${escapeHtml(String(z.title || "").slice(0, 50))}</div>`
        )
        .join("");
      zBox.innerHTML = `<strong>Anti-Double-Sell Caught ${zombieCount} Already-Sold Listing${zombieCount === 1 ? "" : "s"} Still Live!</strong><div style="opacity:0.9;margin-top:1px;">Queued urgent delist job${zombieCount === 1 ? "" : "s"} in your Extension Queue:</div>${zHtml}`;
      scanReviewEl.appendChild(zBox);
    }

    if (remainingPlaceholders.length > 0) {
      const remBox = document.createElement("div");
      remBox.style.cssText =
        "margin-top:6px;padding:6px 8px;border-radius:6px;background:#fffbeb;border:1px solid #fde68a;font-size:10.5px;color:#92400e;";
      const listHtml = remainingPlaceholders
        .slice(0, 8)
        .map(
          (r) =>
            `<div style="margin-top:2px;">• <strong>${escapeHtml(r.sku)}</strong> ($${Number(r.price || 0).toFixed(0)}) — ${escapeHtml(String(r.title || "").slice(0, 52))}</div>`
        )
        .join("");
      remBox.innerHTML = `<strong>Still missing direct ${escapeHtml(String(res.marketplace || "").toUpperCase())} link (${remainingCount}):</strong><div style="opacity:0.85;margin-top:1px;">Not found on this shop page (may be sold/deleted on Depop, or click Link below):</div>${listHtml}`;
      scanReviewEl.appendChild(remBox);
    }

    if (review.length > 0) {
      for (const m of review) {
        const row = document.createElement("div");
        row.className = "job-row";
        row.style.padding = "8px 0";
        row.innerHTML = `
          <div class="job-top">
            <span class="sku">${Math.round(m.confidence * 100)}% match · ${escapeHtml(m.candidateSku)}</span>
            <button type="button" class="btn btn-confirm" style="padding:3px 8px;">Link</button>
          </div>
          <div class="title"><strong>Page:</strong> ${escapeHtml(m.scannedTitle)} ($${Number(m.scannedPrice || 0).toFixed(0)})</div>
          <div class="title" style="color:#0f766e;"><strong>eBay:</strong> ${escapeHtml(m.candidateTitle)}</div>
        `;
        const linkBtn = row.querySelector("button");
        linkBtn.addEventListener("click", async () => {
          linkBtn.disabled = true;
          linkBtn.textContent = "Linking...";
          const lr = await chrome.runtime.sendMessage({
            type: "RCC_LINK_EXISTING_MATCH",
            payload: {
              itemId: m.candidateItemId,
              marketplace: res.marketplace,
              externalUrl: m.externalUrl,
              externalListingId: m.externalListingId,
              listedPrice: m.scannedPrice,
            },
          });
          if (lr?.ok) {
            linkBtn.textContent = "Linked ✓";
          } else {
            linkBtn.disabled = false;
            linkBtn.textContent = "Retry";
          }
        });
        scanReviewEl.appendChild(row);
      }
    }

    if (unmatched.length > 0) {
      const header = document.createElement("div");
      header.style.cssText =
        "margin-top:8px;padding-top:8px;border-top:1px solid #e4e4dd;display:flex;align-items:center;justify-content:space-between;gap:6px;";
      const isFb = res.marketplace === "facebook";
      header.innerHTML = `
        <span style="font-size:10.5px;font-weight:700;color:#14151a;">
          Not in Inventory (${unmatched.length})
        </span>
        <button type="button" class="btn btn-primary" style="padding:4px 8px;font-size:10.5px;">
          ${isFb ? `Import All ${unmatched.length} as FB Local` : `Import All ${unmatched.length}`}
        </button>
      `;
      const importAllBtn = header.querySelector("button");
      const itemButtons = [];

      importAllBtn.addEventListener("click", async () => {
        importAllBtn.disabled = true;
        importAllBtn.textContent = "Importing...";
        const ir = await chrome.runtime.sendMessage({
          type: "RCC_IMPORT_STANDALONE_LISTINGS",
          payload: {
            marketplace: res.marketplace,
            listings: unmatched,
          },
        });
        if (ir?.ok) {
          importAllBtn.textContent = `Imported ${ir.importedCount} ✓`;
          for (const b of itemButtons) {
            b.disabled = true;
            b.textContent = "Imported ✓";
          }
        } else {
          importAllBtn.disabled = false;
          importAllBtn.textContent = "Retry Import All";
          errorBarEl.style.display = "block";
          errorBarEl.textContent = ir?.error || "Import failed";
        }
      });
      scanReviewEl.appendChild(header);

      for (const u of unmatched) {
        const row = document.createElement("div");
        row.className = "job-row";
        row.style.padding = "7px 0";
        row.innerHTML = `
          <div class="job-top">
            <span class="sku" style="color:#1877f2;">$${Number(u.price || 0).toFixed(0)} · ${isFb ? "FB Local Only" : escapeHtml(String(res.marketplace || "").toUpperCase())}</span>
            <button type="button" class="btn btn-confirm" style="padding:3px 8px;">+ Import</button>
          </div>
          <div class="title">${escapeHtml(u.title)}</div>
        `;
        const importBtn = row.querySelector("button");
        itemButtons.push(importBtn);
        importBtn.addEventListener("click", async () => {
          importBtn.disabled = true;
          importBtn.textContent = "Importing...";
          const ir = await chrome.runtime.sendMessage({
            type: "RCC_IMPORT_STANDALONE_LISTINGS",
            payload: {
              marketplace: res.marketplace,
              listings: [u],
            },
          });
          if (ir?.ok) {
            importBtn.textContent =
              ir.importedCount > 0 ? "Imported ✓" : "Already Added";
          } else {
            importBtn.disabled = false;
            importBtn.textContent = "Retry";
          }
        });
        scanReviewEl.appendChild(row);
      }
    }
  });
}

const btnCheckNewSales = document.getElementById("btn-check-new-sales");
const btnImportPoshSales = document.getElementById("btn-import-posh-sales");
const btnImportMercariSales = document.getElementById("btn-import-mercari-sales");
const btnImportDepopSales = document.getElementById("btn-import-depop-sales");
const btnImportEtsySales = document.getElementById("btn-import-etsy-sales");
const salesImportStatusEl = document.getElementById("sales-import-status");

if (btnCheckNewSales) {
  btnCheckNewSales.addEventListener("click", async () => {
    btnCheckNewSales.disabled = true;
    btnCheckNewSales.textContent = "Checking eBay, Posh, Mercari, Depop & Etsy...";
    errorBarEl.style.display = "none";
    if (salesImportStatusEl) salesImportStatusEl.style.display = "none";
    try {
      const res = await chrome.runtime.sendMessage({ type: "RCC_CHECK_NEW_SALES" });
      await loadState();
      if (!res?.ok) {
        errorBarEl.style.display = "block";
        errorBarEl.textContent = res?.error || "Sale check failed";
        return;
      }
      if (salesImportStatusEl) {
        salesImportStatusEl.style.display = "block";
        salesImportStatusEl.innerHTML = `<strong>Anti-Double-Sell Check:</strong> ${res.message}`;
      }
    } finally {
      btnCheckNewSales.disabled = false;
      btnCheckNewSales.textContent = "Check New Sales & Auto-Delist Now";
    }
  });
}

async function runSalesImport(marketplace, btn, defaultLabel) {
  btn.disabled = true;
  btn.textContent = "Importing...";
  errorBarEl.style.display = "none";
  if (salesImportStatusEl) salesImportStatusEl.style.display = "none";

  try {
    const res = await chrome.runtime.sendMessage({
      type: "RCC_IMPORT_SALES",
      marketplace,
      cascadeDelist: false,
    });
    if (!res?.ok) {
      errorBarEl.style.display = "block";
      errorBarEl.textContent = res?.error || `${marketplace} sales import failed`;
      if (cfgDetailsEl && errorBarEl.textContent.includes("passcode")) {
        cfgDetailsEl.open = true;
      }
      return;
    }
    if (salesImportStatusEl) {
      salesImportStatusEl.style.display = "block";
      salesImportStatusEl.innerHTML = `<strong>${marketplace.toUpperCase()}:</strong> ${res.message || `Imported ${res.importedCount} sales.`}`;
    }
  } finally {
    btn.disabled = false;
    btn.textContent = defaultLabel;
  }
}

if (btnImportPoshSales) {
  btnImportPoshSales.addEventListener("click", () =>
    runSalesImport("poshmark", btnImportPoshSales, "Poshmark Sales")
  );
}
if (btnImportMercariSales) {
  btnImportMercariSales.addEventListener("click", () =>
    runSalesImport("mercari", btnImportMercariSales, "Mercari Sales")
  );
}
if (btnImportDepopSales) {
  btnImportDepopSales.addEventListener("click", () =>
    runSalesImport("depop", btnImportDepopSales, "Depop Sales")
  );
}
if (btnImportEtsySales) {
  btnImportEtsySales.addEventListener("click", () =>
    runSalesImport("etsy", btnImportEtsySales, "Etsy Sales")
  );
}

loadState();
