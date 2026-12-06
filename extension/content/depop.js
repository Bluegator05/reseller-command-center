/**
 * Depop DOM Auto-Filler & Auto-Delister Content Script (v1.1.26)
 * Targets https://www.depop.com/products/create/, /products/edit/*, /products/*
 *
 * - Create: Uploads up to 8 photos, fills Description (headline + details + hashtags <= 1000 chars),
 *   Department/Category/Subcategory, Brand (with "Other" fallback), Condition, Size, Price,
 *   and US Depop Shipping parcel tier from weight_oz, then publishes & syncs live URL back to RCC.
 * - Delist: Deletes the live listing (with "Mark as sold" fallback) to prevent double-selling.
 */
(function initDepopAgent() {
  function norm(s) {
    return String(s || "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .trim();
  }

  function isVisible(el) {
    if (!el || el.closest("#rcc-companion-hud")) return false;
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
      return false;
    }
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  function mapDepopCondition(raw) {
    const c = norm(raw);
    if (/\b(brand new|new with tags|nwt|nib|sealed)\b/.test(c) || c === "new") {
      return ["brand new", "new"];
    }
    if (/\b(like new|nwot|new without tags|mint)\b/.test(c)) {
      return ["like new", "used - excellent", "excellent"];
    }
    if (/\b(excellent)\b/.test(c)) {
      return ["used - excellent", "like new", "used - good"];
    }
    if (/\b(fair|acceptable|worn|poor)\b/.test(c)) {
      return ["used - fair", "fair"];
    }
    return ["used - good", "good", "used - excellent"];
  }

  function inferDepopParcelTier(weightOz, titleAndCat) {
    const oz = Number(weightOz || 0);
    if (Number.isFinite(oz) && oz > 0) {
      if (oz <= 4) return ["xxs", "under 4 oz", "4 oz"];
      if (oz <= 8) return ["xs", "under 8 oz", "8 oz"];
      if (oz <= 12) return ["s", "small", "under 12 oz", "12 oz"];
      if (oz <= 16) return ["m", "medium", "under 1 lb", "1 lb"];
      if (oz <= 32) return ["l", "large", "under 2 lb", "2 lb"];
      return ["xl", "extra large", "under 10 lb", "10 lb"];
    }
    const hay = norm(titleAndCat);
    if (/\b(boot|boots|coat|parka|jacket|sneaker|shoe|shoes|jeans|denim|hoodie|sweatshirt|backpack)\b/.test(hay)) {
      return ["l", "large", "under 2 lb", "m", "medium", "under 1 lb"];
    }
    if (/\b(hat|cap|snapback|trucker|beanie|t shirt|tshirt|tee|shirt|tank|shorts|skirt|scarf|belt|wallet|sunglasses)\b/.test(hay)) {
      return ["xs", "under 8 oz", "s", "small", "under 12 oz"];
    }
    return ["m", "medium", "under 1 lb", "s", "small", "under 12 oz"];
  }

  function buildDepopDescription(payload) {
    const title = String(payload.mappedTitle || payload.title || "").trim();
    const rawDesc = String(payload.descriptionPlain || "").trim();
    const tags = Array.isArray(payload.tags) ? payload.tags : [];

    const parts = [];
    if (title) {
      const startsWithTitle =
        rawDesc.toLowerCase().startsWith(title.slice(0, 28).toLowerCase());
      if (!startsWithTitle) {
        parts.push(title);
      }
    }
    if (rawDesc) {
      parts.push(rawDesc);
    }

    let body = parts.join("\n\n").replace(/\n{3,}/g, "\n\n").trim();

    // Append up to 5 clean hashtags if not already present
    if (!/#[a-z0-9]{2,}/i.test(body) && tags.length > 0) {
      const hashLine = tags
        .map((t) =>
          String(t || "")
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, "")
            .trim()
        )
        .filter((t) => t.length >= 2 && t.length <= 20)
        .slice(0, 5)
        .map((t) => `#${t}`)
        .join(" ");
      if (hashLine && body.length + hashLine.length + 2 <= 1000) {
        body = `${body}\n\n${hashLine}`;
      }
    }

    if (body.length > 1000) {
      body = `${body.slice(0, 997).trim()}...`;
    }
    return body;
  }

  async function selectFromDropdownOrCombobox(triggers, desiredCandidates, helpers, debugLog, fieldLabel) {
    const { sleep, setNativeValue } = helpers;
    const candidates = (Array.isArray(desiredCandidates) ? desiredCandidates : [desiredCandidates])
      .map((s) => String(s || "").trim())
      .filter(Boolean);
    if (candidates.length === 0) return false;

    let triggerEl = null;
    for (const sel of triggers) {
      const found = Array.from(document.querySelectorAll(sel)).find(isVisible);
      if (found) {
        triggerEl = found;
        break;
      }
    }
    if (!triggerEl) {
      debugLog.push(`${fieldLabel}: trigger not found`);
      return false;
    }

    // Native <select>
    if (triggerEl.tagName === "SELECT") {
      const options = Array.from(triggerEl.options);
      for (const want of candidates) {
        const wantNorm = norm(want);
        const opt =
          options.find((o) => norm(o.textContent) === wantNorm) ||
          options.find((o) => norm(o.textContent).includes(wantNorm));
        if (opt) {
          triggerEl.value = opt.value;
          triggerEl.dispatchEvent(new Event("change", { bubbles: true }));
          await sleep(300);
          debugLog.push(`${fieldLabel}: selected <select> "${opt.textContent?.trim()}"`);
          return true;
        }
      }
      return false;
    }

    triggerEl.scrollIntoView({ block: "center" });
    await sleep(150);
    triggerEl.click();
    await sleep(350);

    // If combobox input, type primary candidate to filter options
    if (triggerEl.tagName === "INPUT" && !triggerEl.readOnly) {
      setNativeValue(triggerEl, candidates[0]);
      await sleep(500);
    }

    const pickOption = () => {
      const opts = Array.from(
        document.querySelectorAll(
          '[role="option"], [role="menuitem"], [role="listbox"] li, [data-testid*="option" i], [data-testid*="menu" i] button, ul[role="menu"] li, div[role="dialog"] button'
        )
      ).filter(isVisible);

      for (const want of candidates) {
        const wantNorm = norm(want);
        if (!wantNorm) continue;
        const exact = opts.find((o) => norm(o.textContent) === wantNorm);
        if (exact) return exact;
        const starts = opts.find((o) => norm(o.textContent).startsWith(wantNorm));
        if (starts) return starts;
        const contains = opts.find((o) => norm(o.textContent).includes(wantNorm));
        if (contains) return contains;
      }
      return null;
    };

    const hit = pickOption();
    if (hit) {
      hit.scrollIntoView({ block: "center" });
      await sleep(120);
      hit.click();
      await sleep(400);
      debugLog.push(`${fieldLabel}: clicked "${(hit.textContent || "").trim().slice(0, 40)}"`);
      return true;
    }

    // Close open popover cleanly if no match
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await sleep(150);
    debugLog.push(`${fieldLabel}: no option matched [${candidates.join(", ")}]`);
    return false;
  }

  async function clickButtonByText(patterns, helpers) {
    const { sleep } = helpers;
    const btns = Array.from(
      document.querySelectorAll('button, [role="button"], a[role="button"]')
    ).filter((el) => isVisible(el) && !el.disabled);

    for (const pat of patterns) {
      const hit = btns.find((el) => pat.test((el.textContent || "").replace(/\s+/g, " ").trim()));
      if (hit) {
        hit.scrollIntoView({ block: "center" });
        await sleep(180);
        hit.click();
        await sleep(500);
        return (hit.textContent || "").replace(/\s+/g, " ").trim();
      }
    }
    return null;
  }

  function extractDepopSlugFromUrl(url) {
    const m = String(url || "").match(/\/products\/(?:edit\/)?([a-z0-9_-]{3,})/i);
    if (!m?.[1]) return null;
    const slug = m[1].replace(/\/+$/, "");
    if (/^(create|new|drafts?)$/i.test(slug)) return null;
    return slug;
  }

  async function runDepopDelist(job, helpers) {
    const { sleep, showRccHud } = helpers;
    const payload = job.payload || {};
    const title = payload.mappedTitle || payload.title || job.item_title || job.item_sku || "Item";

    showRccHud({
      title: `Depop Auto-Delist (${job.item_sku || ""})`,
      message: `Removing "${title.slice(0, 50)}" from Depop...`,
      tone: "info",
    });

    await sleep(1500);
    const bodyText = (document.body?.innerText || "").toLowerCase();

    if (/log in|sign in to depop|create an account/i.test(bodyText) && window.location.pathname.includes("/login")) {
      const msg = "Depop session signed out — log in on Depop, then click Retry.";
      await chrome.runtime.sendMessage({
        type: "RCC_JOB_STATUS_UPDATE",
        jobId: job.id,
        status: "needs_user_confirm",
        extra: { errorMessage: msg },
      });
      showRccHud({ title: "Depop Login Required", message: msg, tone: "warning" });
      return;
    }

    // Already sold / deleted / 404 -> done!
    if (
      /this item has sold|item is sold|product not found|page not found|404|listing has been deleted/i.test(
        bodyText
      )
    ) {
      await chrome.runtime.sendMessage({
        type: "RCC_JOB_STATUS_UPDATE",
        jobId: job.id,
        status: "completed",
        extra: { note: "Already sold or removed on Depop" },
      });
      showRccHud({
        title: "Depop Already Delisted",
        message: "This Depop listing is already sold or deleted — synced to Command Center.",
        tone: "success",
      });
      return;
    }

    // If on the public product page (/products/<slug>), click Edit or navigate to /products/edit/<slug>/
    const slug = extractDepopSlugFromUrl(window.location.href);
    if (slug && !window.location.pathname.includes("/edit/")) {
      const editClicked = await clickButtonByText([/^edit(?:\s+listing|\s+item)?$/i], helpers);
      if (!editClicked) {
        // Try Delete or Mark as sold right from the product page menu first
        const directSold = await clickButtonByText([/^mark as sold$/i, /^delete(?:\s+listing|\s+item)?$/i], helpers);
        if (!directSold) {
          window.location.href = `https://www.depop.com/products/edit/${slug}/`;
          await sleep(2500);
        }
      } else {
        await sleep(1500);
      }
    }

    // Scroll to bottom where Depop places Delete / Mark as sold controls
    window.scrollTo(0, document.body.scrollHeight);
    await sleep(600);

    // 1. Try Delete button + modal confirm
    const deleteClicked = await clickButtonByText(
      [/^delete(?:\s+listing|\s+item)?$/i, /delete product/i],
      helpers
    );
    if (deleteClicked) {
      await sleep(700);
      await clickButtonByText([/^delete$/i, /^yes,?\s*delete/i, /^confirm$/i], helpers);
      await sleep(1500);
      await chrome.runtime.sendMessage({
        type: "RCC_JOB_STATUS_UPDATE",
        jobId: job.id,
        status: "completed",
        extra: { note: "Deleted on Depop" },
      });
      showRccHud({
        title: "Depop Listing Deleted",
        message: `"${title.slice(0, 48)}" removed from Depop.`,
        tone: "success",
      });
      return;
    }

    // 2. Fallback: Mark as sold
    const soldClicked = await clickButtonByText([/^mark as sold$/i], helpers);
    if (soldClicked) {
      await sleep(700);
      await clickButtonByText([/^mark as sold$/i, /^confirm$/i, /^yes$/i], helpers);
      await sleep(1200);
      await chrome.runtime.sendMessage({
        type: "RCC_JOB_STATUS_UPDATE",
        jobId: job.id,
        status: "completed",
        extra: { note: "Marked as sold on Depop" },
      });
      showRccHud({
        title: "Depop Marked As Sold",
        message: `"${title.slice(0, 48)}" marked sold on Depop.`,
        tone: "success",
      });
      return;
    }

    const pauseMsg =
      "Could not auto-click Delete or Mark as sold on Depop — delete it on this tab, then click Mark Delisted.";
    await chrome.runtime.sendMessage({
      type: "RCC_JOB_STATUS_UPDATE",
      jobId: job.id,
      status: "needs_user_confirm",
      extra: { errorMessage: pauseMsg },
    });
    showRccHud({
      title: "Depop Delist Needs 1 Click",
      message: pauseMsg,
      tone: "warning",
      actionLabel: "Mark Delisted in RCC",
      onAction: async () => {
        await chrome.runtime.sendMessage({
          type: "RCC_JOB_STATUS_UPDATE",
          jobId: job.id,
          status: "completed",
        });
        showRccHud({
          title: "Depop Delist Confirmed",
          message: "Recorded as delisted in Command Center.",
          tone: "success",
        });
      },
    });
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type !== "RCC_EXECUTE_JOB") return;
    const job = message.job;
    if (!job || job.marketplace !== "depop") return;

    const helpers = window.__rccHelpers;
    if (!helpers) {
      sendResponse({ ok: false, error: "RCC DOM helpers not loaded on Depop" });
      return;
    }

    (async () => {
      const { waitForSelector, setNativeValue, injectImageBlobs, showRccHud, sleep } = helpers;
      const payload = job.payload || {};
      const debugLog = [];

      try {
        if (job.action === "delist") {
          await runDepopDelist(job, helpers);
          sendResponse({ ok: true });
          return;
        }

        // Check if redirected to Depop login
        if (window.location.pathname.includes("/login")) {
          const msg = "Not signed into Depop — log in on this browser, then retry.";
          await chrome.runtime.sendMessage({
            type: "RCC_JOB_STATUS_UPDATE",
            jobId: job.id,
            status: "needs_user_confirm",
            extra: { errorMessage: msg },
          });
          showRccHud({ title: "Depop Login Required", message: msg, tone: "warning" });
          sendResponse({ ok: false, error: msg });
          return;
        }

        showRccHud({
          title: `Depop Auto-Fill (${job.item_sku || ""})`,
          message: "Uploading photos & populating Depop listing fields...",
          tone: "info",
        });

        // 1. Upload up to 8 photos
        const fileInput = await waitForSelector(
          ['input[type="file"][accept*="image" i]', 'input[type="file"]'],
          10000
        );
        let photoCount = 0;
        if (fileInput && Array.isArray(payload.imageUrls) && payload.imageUrls.length > 0) {
          photoCount = await injectImageBlobs(fileInput, payload.imageUrls, 8);
          debugLog.push(`Photos uploaded: ${photoCount}/${Math.min(payload.imageUrls.length, 8)}`);
          await sleep(1800);
        } else {
          debugLog.push("Photos: file input not found or 0 imageUrls");
        }

        // 2. Description (Depop has no separate title field — headline is first line of description)
        const descText = buildDepopDescription(payload);
        const descEl = await waitForSelector(
          [
            'textarea[name="description"]',
            'textarea[data-testid*="description" i]',
            'textarea[placeholder*="describe" i]',
            'textarea[aria-label*="description" i]',
            "textarea",
          ],
          8000
        );
        if (descEl) {
          setNativeValue(descEl, descText);
          debugLog.push(`Description filled (${descText.length} chars)`);
          await sleep(300);
        } else {
          debugLog.push("Description textarea not found");
        }

        // 3. Category (Department -> Category -> Subcategory)
        const sc = payload.structuredCategory || {};
        const dept = sc.department || "";
        const cat = sc.category || "";
        const subcat = sc.subcategory || "";

        if (cat || dept) {
          await selectFromDropdownOrCombobox(
            [
              '[data-testid*="category" i] input',
              '[data-testid*="category" i] button',
              'input[name*="category" i]',
              'select[name*="category" i]',
              'button[aria-label*="category" i]',
              'input[placeholder*="category" i]',
            ],
            [subcat, cat, dept].filter(Boolean),
            helpers,
            debugLog,
            "Category"
          );
          // Cascading subcategory/group dropdown if Depop splits them
          if (subcat) {
            await selectFromDropdownOrCombobox(
              [
                '[data-testid*="subcategory" i] input',
                '[data-testid*="subcategory" i] button',
                'select[name*="subcategory" i]',
                'input[placeholder*="subcategory" i]',
              ],
              [subcat, cat],
              helpers,
              debugLog,
              "Subcategory"
            );
          }
        }

        // 4. Brand (fallback to "Other" if unrecognized)
        const brandVal = String(payload.brand || "").trim();
        const brandMatched = await selectFromDropdownOrCombobox(
          [
            '[data-testid*="brand" i] input',
            '[data-testid*="brand" i] button',
            'input[name*="brand" i]',
            'select[name*="brand" i]',
            'input[placeholder*="brand" i]',
            'button[aria-label*="brand" i]',
          ],
          brandVal ? [brandVal, "Other"] : ["Other", "Unbranded"],
          helpers,
          debugLog,
          "Brand"
        );
        if (!brandMatched) {
          debugLog.push(`Brand fallback skipped (${brandVal || "none"})`);
        }

        // 5. Condition
        const condCandidates = mapDepopCondition(sc.conditionLabel || payload.condition);
        await selectFromDropdownOrCombobox(
          [
            '[data-testid*="condition" i] input',
            '[data-testid*="condition" i] button',
            'select[name*="condition" i]',
            'input[name*="condition" i]',
            'button[aria-label*="condition" i]',
            'input[placeholder*="condition" i]',
          ],
          condCandidates,
          helpers,
          debugLog,
          "Condition"
        );

        // 6. Size (if dropdown is visible for this category)
        const sizeVal = String(sc.sizeLabel || payload.sizeLabel || "").trim();
        await selectFromDropdownOrCombobox(
          [
            '[data-testid*="size" i] input',
            '[data-testid*="size" i] button',
            'select[name*="size" i]',
            'input[name*="size" i]',
            'button[aria-label*="size" i]',
            'input[placeholder*="size" i]',
          ],
          sizeVal ? [sizeVal, "One Size", "OS", "Free size"] : ["One Size", "OS"],
          helpers,
          debugLog,
          "Size"
        );

        // 7. Shipping parcel size (US Depop Shipping prepaid USPS tier)
        const parcelCandidates = inferDepopParcelTier(
          payload.weightOz,
          `${payload.mappedTitle || ""} ${cat} ${subcat}`
        );
        // Ensure "Depop Shipping" radio/tab is selected if present
        await clickButtonByText([/^depop shipping$/i, /ship with depop/i], helpers);
        await selectFromDropdownOrCombobox(
          [
            '[data-testid*="parcel" i] button',
            '[data-testid*="shipping" i] select',
            'select[name*="parcel" i]',
            'select[name*="shipping" i]',
            'button[aria-label*="parcel" i]',
            'button[aria-label*="package size" i]',
          ],
          parcelCandidates,
          helpers,
          debugLog,
          "Parcel Size"
        );
        // Also try clicking parcel size radio cards if Depop renders radio buttons instead of a select
        const parcelRadios = Array.from(
          document.querySelectorAll('label, [role="radio"], button')
        ).filter(isVisible);
        for (const cand of parcelCandidates) {
          const hit = parcelRadios.find((el) => {
            const txt = norm(el.textContent);
            return txt.length <= 45 && (txt === cand || txt.includes(cand));
          });
          if (hit) {
            hit.scrollIntoView({ block: "center" });
            hit.click();
            debugLog.push(`Parcel radio clicked: "${(hit.textContent || "").trim().slice(0, 32)}"`);
            await sleep(300);
            break;
          }
        }

        // 8. Price
        const priceNum = Number(payload.suggestedPrice || payload.listedPrice || 0);
        if (priceNum > 0) {
          const priceInput = await waitForSelector(
            [
              'input[name="priceAmount"]',
              'input[name="price"]',
              'input[data-testid*="price" i]',
              'input[placeholder*="price" i]',
              'input[aria-label*="price" i]',
              'input[type="number"]',
            ],
            5000
          );
          if (priceInput) {
            setNativeValue(priceInput, priceNum.toFixed(2));
            debugLog.push(`Price set: $${priceNum.toFixed(2)}`);
            await sleep(300);
          }
        }

        // 9. Register URL publish watcher & attempt Post Listing
        await chrome.runtime.sendMessage({
          type: "RCC_WATCH_PUBLISH",
          jobId: job.id,
          marketplace: "depop",
          sku: job.item_sku,
          title: payload.mappedTitle || payload.title || "",
          listedPrice: priceNum,
          autoPilot: Boolean(message.autoPilot),
        });

        await sleep(600);
        const postedLabel = await clickButtonByText(
          [/^post listing$/i, /^list item$/i, /^post$/i, /^publish$/i],
          helpers
        );

        if (postedLabel) {
          debugLog.push(`Clicked "${postedLabel}"`);
          // Wait up to 9s to see if Depop navigates to the live product page
          const startHref = window.location.href;
          for (let wait = 0; wait < 18; wait++) {
            await sleep(500);
            if (window.location.href !== startHref && !window.location.pathname.includes("/create")) {
              const liveSlug = extractDepopSlugFromUrl(window.location.href);
              await chrome.runtime.sendMessage({
                type: "RCC_JOB_STATUS_UPDATE",
                jobId: job.id,
                status: "completed",
                extra: {
                  externalUrl: window.location.href.split("?")[0],
                  externalListingId: liveSlug || undefined,
                  listedPrice: priceNum,
                },
              });
              showRccHud({
                title: "Depop Published!",
                message: "Live Depop listing synced back to Command Center.",
                tone: "success",
              });
              sendResponse({ ok: true });
              return;
            }
          }
        }

        // Check for visible validation errors if still on /products/create
        const errEl = Array.from(
          document.querySelectorAll('[role="alert"], [data-testid*="error" i], p[class*="error" i], span[class*="error" i]')
        ).find((el) => isVisible(el) && (el.textContent || "").trim().length >= 4);
        const validationError = errEl ? (errEl.textContent || "").trim().slice(0, 140) : "";

        const confirmMsg = validationError
          ? `Depop needs a quick check before posting: ${validationError}`
          : "Depop form filled — verify Category/Size/Shipping, then click Post listing.";

        await chrome.runtime.sendMessage({
          type: "RCC_JOB_STATUS_UPDATE",
          jobId: job.id,
          status: "needs_user_confirm",
          extra: { errorMessage: confirmMsg },
        });

        showRccHud({
          title: "Depop Ready to Post",
          message: confirmMsg,
          tone: "warning",
          actionLabel: "I Posted It — Sync to RCC",
          onAction: async () => {
            const liveSlug = extractDepopSlugFromUrl(window.location.href);
            await chrome.runtime.sendMessage({
              type: "RCC_JOB_STATUS_UPDATE",
              jobId: job.id,
              status: "completed",
              extra: {
                externalUrl: window.location.href.split("?")[0],
                externalListingId: liveSlug || undefined,
                listedPrice: priceNum,
              },
            });
            showRccHud({
              title: "Depop Synced",
              message: "Listing recorded in Command Center.",
              tone: "success",
            });
          },
          secondaryLabel: "Copy Depop Debug",
          onSecondaryAction: async () => {
            const txt = `Depop v1.1.26 Debug:\n${debugLog.join("\n")}${
              validationError ? `\nValidation: ${validationError}` : ""
            }`;
            try {
              await navigator.clipboard.writeText(txt);
              const btn = document.getElementById("rcc-hud-secondary");
              if (btn) btn.textContent = "Copied!";
            } catch {
              alert(txt);
            }
          },
        });

        sendResponse({ ok: true });
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        await chrome.runtime.sendMessage({
          type: "RCC_JOB_STATUS_UPDATE",
          jobId: job.id,
          status: "failed",
          extra: { errorMessage: errMsg },
        });
        showRccHud({
          title: "Depop Auto-Fill Error",
          message: errMsg,
          tone: "error",
        });
        sendResponse({ ok: false, error: errMsg });
      }
    })();

    return true;
  });
})();
