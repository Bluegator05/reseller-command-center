/**
 * Depop DOM Auto-Filler & Auto-Delister Content Script (v1.1.28)
 * Targets https://www.depop.com/products/create/, /products/edit/*, /products/*
 *
 * - Create: Uploads up to 8 photos, fills Description (headline + details + hashtags <= 1000 chars),
 *   clicks Depop AI Suggested Category pill (or selects Category combobox), respects Depop AI
 *   auto-filled Brand (with fallback), selects Condition via real listbox click, selects Size &
 *   Package size, fills Price, then publishes & syncs live URL back to RCC.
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

  function clickElementRobust(el) {
    if (!el) return;
    try {
      el.focus?.();
    } catch {
      // ignore
    }
    const opts = { bubbles: true, cancelable: true, view: window };
    // Never dispatch a synthetic "click" AND call el.click() — that double-fires React submit handlers!
    for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup"]) {
      try {
        if (type.startsWith("pointer") && typeof PointerEvent !== "undefined") {
          el.dispatchEvent(new PointerEvent(type, { ...opts, pointerId: 1, isPrimary: true }));
        } else {
          el.dispatchEvent(new MouseEvent(type, opts));
        }
      } catch {
        // ignore
      }
    }
    try {
      if (typeof el.click === "function") {
        el.click();
      } else {
        el.dispatchEvent(new MouseEvent("click", opts));
      }
    } catch {
      // ignore
    }
  }

  function mapDepopCondition(raw) {
    const c = norm(raw);
    if (/\b(brand new|new with tags|nwt|nib|sealed)\b/.test(c) || c === "new") {
      return ["brand new", "new"];
    }
    if (/\b(like new|nwot|new without tags|mint)\b/.test(c)) {
      return ["like new", "used excellent", "used - excellent", "excellent"];
    }
    if (/\b(excellent)\b/.test(c)) {
      return ["used excellent", "used - excellent", "like new", "used good", "used - good"];
    }
    if (/\b(fair|acceptable|worn|poor)\b/.test(c)) {
      return ["used fair", "used - fair", "fair"];
    }
    return ["used good", "used - good", "used excellent", "used - excellent", "good"];
  }

  function expandSizeCandidates(rawSize) {
    const s = String(rawSize || "").trim();
    if (!s) return [];
    const n = norm(s);
    const out = [s];
    const map = {
      xxs: ["XXS", "Extra Extra Small"],
      xs: ["XS", "Extra Small"],
      s: ["S", "Small"],
      small: ["S", "Small"],
      m: ["M", "Medium"],
      medium: ["M", "Medium"],
      l: ["L", "Large"],
      large: ["L", "Large"],
      xl: ["XL", "Extra Large"],
      "extra large": ["XL", "Extra Large"],
      xxl: ["XXL", "2XL", "XX-Large"],
      "2xl": ["XXL", "2XL"],
      "3xl": ["XXXL", "3XL"],
      xxxl: ["XXXL", "3XL"],
      os: ["One size", "One Size", "OS"],
      "one size": ["One size", "One Size", "OS"],
    };
    if (map[n]) out.push(...map[n]);
    // Shoe / numeric size like "US 10.5" or "10.5 D" -> also try "10.5" and "US 10.5"
    const numMatch = s.match(/\b(\d{1,2}(?:\.5)?)\b/);
    if (numMatch) {
      out.push(`US ${numMatch[1]}`, numMatch[1]);
    }
    return Array.from(new Set(out));
  }

  function inferDepopParcelTier(weightOz, titleAndCat) {
    const oz = Number(weightOz || 0);
    if (Number.isFinite(oz) && oz > 0) {
      if (oz <= 4) return ["xxs", "extra extra small", "under 4 oz"];
      if (oz <= 8) return ["xs", "extra small", "under 8 oz"];
      if (oz <= 12) return ["small", "s", "under 12 oz"];
      if (oz <= 16) return ["medium", "m", "under 1 lb"];
      if (oz <= 32) return ["large", "l", "under 2 lb"];
      return ["extra large", "xl", "under 10 lb"];
    }
    const hay = norm(titleAndCat);
    if (/\b(boot|boots|coat|parka|jacket|sneaker|shoe|shoes|jeans|denim|hoodie|sweatshirt|backpack)\b/.test(hay)) {
      return ["large", "medium", "under 2 lb", "under 1 lb"];
    }
    if (/\b(hat|cap|snapback|trucker|beanie|t shirt|tshirt|tee|shirt|tank|shorts|skirt|scarf|belt|wallet|sunglasses)\b/.test(hay)) {
      return ["small", "extra small", "xs", "under 12 oz", "under 8 oz"];
    }
    return ["medium", "small", "under 1 lb", "under 12 oz"];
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

  function isClearButton(btn) {
    if (!btn) return false;
    const aria = `${btn.getAttribute("aria-label") || ""} ${btn.getAttribute("title") || ""} ${btn.getAttribute("data-testid") || ""}`.toLowerCase();
    return /\b(clear|remove|reset|delete|close)\b/.test(aria);
  }

  /**
   * Locates a Depop form control (combobox input, select, or dropdown trigger) by its visible
   * label text (e.g. "Category", "Condition", "Brand", "Size", "Package size") with selector fallbacks.
   */
  function findControlByLabel(labelPatterns, fallbackSelectors = []) {
    const labels = Array.from(document.querySelectorAll("label, span, p, div")).filter((el) => {
      if (!isVisible(el)) return false;
      if (el.children.length > 1) return false;
      const txt = (el.textContent || "").replace(/\s+/g, " ").trim();
      if (!txt || txt.length > 35) return false;
      return labelPatterns.some((re) => re.test(txt));
    });

    for (const lbl of labels) {
      // 1. Direct <label for="...">
      if (lbl.tagName === "LABEL" && lbl.htmlFor) {
        const linked = document.getElementById(lbl.htmlFor);
        if (linked && isVisible(linked)) {
          const container = linked.closest('[role="combobox"], div') || linked.parentElement;
          const toggleBtn = container
            ? Array.from(container.querySelectorAll("button")).find(
                (b) => isVisible(b) && b !== linked && !isClearButton(b)
              )
            : null;
          return { triggerEl: linked, toggleBtn, container };
        }
      }

      // 2. Walk up 1..3 parent wrappers looking for the field's single input/select/combobox
      let parent = lbl.parentElement;
      for (let depth = 0; depth < 3 && parent; depth++) {
        const controls = Array.from(
          parent.querySelectorAll('select, input:not([type="hidden"]):not([type="file"]), [role="combobox"]')
        ).filter(isVisible);
        if (controls.length === 1) {
          const triggerEl = controls[0];
          const toggleBtn = Array.from(parent.querySelectorAll("button")).find(
            (b) => isVisible(b) && b !== triggerEl && !isClearButton(b)
          );
          return { triggerEl, toggleBtn, container: parent };
        }
        parent = parent.parentElement;
      }
    }

    // 3. Fallback explicit CSS selectors
    for (const sel of fallbackSelectors) {
      const found = Array.from(document.querySelectorAll(sel)).find(isVisible);
      if (found) {
        const container = found.closest('[role="combobox"], div') || found.parentElement;
        const toggleBtn = container
          ? Array.from(container.querySelectorAll("button")).find(
              (b) => isVisible(b) && b !== found && !isClearButton(b)
            )
          : null;
        return { triggerEl: found, toggleBtn, container };
      }
    }

    return null;
  }

  function getControlCurrentValue(triggerEl) {
    if (!triggerEl) return "";
    if (triggerEl.tagName === "INPUT" || triggerEl.tagName === "TEXTAREA") {
      return String(triggerEl.value || "").trim();
    }
    if (triggerEl.tagName === "SELECT") {
      const opt = triggerEl.options?.[triggerEl.selectedIndex];
      return String(opt?.textContent || triggerEl.value || "").trim();
    }
    return String(triggerEl.textContent || "").trim();
  }

  function collectOpenMenuOptions(triggerEl) {
    const results = [];
    const seen = new Set();
    const pushIfValid = (el) => {
      if (!el || seen.has(el) || !isVisible(el)) return;
      if (el.closest("#rcc-companion-hud")) return;
      const txt = (el.textContent || "").replace(/\s+/g, " ").trim();
      if (!txt || txt.length > 140) return;
      seen.add(el);
      results.push(el);
    };

    // 1. Exact aria-controls / aria-owns listbox attached to this combobox
    const combo = triggerEl?.closest?.('[role="combobox"]') || triggerEl;
    const controlledIds = [
      triggerEl?.getAttribute?.("aria-controls"),
      triggerEl?.getAttribute?.("aria-owns"),
      combo?.getAttribute?.("aria-controls"),
      combo?.getAttribute?.("aria-owns"),
    ].filter(Boolean);

    for (const idList of controlledIds) {
      for (const id of String(idList).split(/\s+/)) {
        const menu = document.getElementById(id);
        if (!menu || !isVisible(menu)) continue;
        menu
          .querySelectorAll('[role="option"], li, button, [data-testid*="option" i]')
          .forEach(pushIfValid);
      }
    }

    // 2. Document-wide open listbox / floating dropdown options
    if (results.length === 0) {
      document
        .querySelectorAll(
          '[role="option"], [role="menuitem"], [role="listbox"] li, [role="listbox"] button, [role="listbox"] > div, ul[id*="menu" i] li, ul[id*="listbox" i] li, [data-testid*="option" i], [data-testid*="dropdown" i] li, [data-testid*="select" i] li'
        )
        .forEach(pushIfValid);
    }

    return results;
  }

  function matchOptionElement(opts, candidates) {
    for (const want of candidates) {
      const wantNorm = norm(want);
      if (!wantNorm) continue;
      // Prefer exact match, then startsWith (handles Depop condition options with subtitle like "Used - Good Minor signs of wear"), then contains
      const exact = opts.find((o) => norm(o.textContent) === wantNorm);
      if (exact) return exact;
      const starts = opts.find((o) => norm(o.textContent).startsWith(wantNorm));
      if (starts) return starts;
      const contains = opts.find((o) => norm(o.textContent).includes(wantNorm));
      if (contains) return contains;
    }
    return null;
  }

  async function selectFromDropdownOrCombobox(opts, helpers, debugLog) {
    const {
      labelPatterns = [],
      fallbackSelectors = [],
      candidates: rawCandidates = [],
      allowTypeFilter = false,
      skipIfFilled = false,
      fieldLabel = "Field",
    } = opts;
    const { sleep, setNativeValue } = helpers;
    const candidates = (Array.isArray(rawCandidates) ? rawCandidates : [rawCandidates])
      .map((s) => String(s || "").trim())
      .filter(Boolean);
    if (candidates.length === 0) return false;

    const found = findControlByLabel(labelPatterns, fallbackSelectors);
    if (!found || !found.triggerEl) {
      debugLog.push(`${fieldLabel}: control not found`);
      return false;
    }
    const { triggerEl, toggleBtn } = found;

    // Skip overwriting fields that Depop's AI already populated (e.g. Brand)
    if (skipIfFilled) {
      const currentVal = getControlCurrentValue(triggerEl);
      if (currentVal && !/^(select|choose|search)/i.test(currentVal)) {
        debugLog.push(`${fieldLabel}: kept Depop auto-fill "${currentVal}"`);
        return true;
      }
    }

    // Native <select>
    if (triggerEl.tagName === "SELECT") {
      const options = Array.from(triggerEl.options);
      for (const want of candidates) {
        const wantNorm = norm(want);
        const opt =
          options.find((o) => norm(o.textContent) === wantNorm) ||
          options.find((o) => norm(o.textContent).startsWith(wantNorm)) ||
          options.find((o) => norm(o.textContent).includes(wantNorm));
        if (opt) {
          triggerEl.value = opt.value;
          triggerEl.dispatchEvent(new Event("change", { bubbles: true }));
          await sleep(300);
          debugLog.push(`${fieldLabel}: selected <select> "${opt.textContent?.trim()}"`);
          return true;
        }
      }
      debugLog.push(`${fieldLabel}: <select> had no match for [${candidates.join(", ")}]`);
      return false;
    }

    triggerEl.scrollIntoView({ block: "center" });
    await sleep(160);

    // 1. Open dropdown WITHOUT typing raw text first (typing into non-searchable selects like Condition breaks validation!)
    clickElementRobust(triggerEl);
    await sleep(350);

    let menuOpts = collectOpenMenuOptions(triggerEl);
    if (menuOpts.length === 0 && toggleBtn) {
      clickElementRobust(toggleBtn);
      await sleep(350);
      menuOpts = collectOpenMenuOptions(triggerEl);
    }
    if (menuOpts.length === 0) {
      triggerEl.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
      await sleep(350);
      menuOpts = collectOpenMenuOptions(triggerEl);
    }

    // 2. Try matching from already-open menu options
    let hit = matchOptionElement(menuOpts, candidates);

    // 3. Only if nothing matched AND field supports search filtering (Brand / Category), type to filter
    if (!hit && allowTypeFilter && triggerEl.tagName === "INPUT" && !triggerEl.readOnly) {
      for (const query of candidates.slice(0, 3)) {
        setNativeValue(triggerEl, query);
        await sleep(550);
        menuOpts = collectOpenMenuOptions(triggerEl);
        hit = matchOptionElement(menuOpts, [query, ...candidates]);
        if (hit) break;
      }
    }

    if (hit) {
      hit.scrollIntoView({ block: "center" });
      await sleep(120);
      clickElementRobust(hit);
      await sleep(450);
      debugLog.push(
        `${fieldLabel}: selected "${(hit.textContent || "").replace(/\s+/g, " ").trim().slice(0, 48)}"`
      );
      return true;
    }

    // Close open popover cleanly & clear any unmatched filter text so we don't leave invalid input
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await sleep(150);
    debugLog.push(
      `${fieldLabel}: no match among ${menuOpts.length} opts for [${candidates.slice(0, 4).join(", ")}]`
    );
    return false;
  }

  /**
   * Depop's AI generates "Suggested" category pills (e.g. "+ Men / T-shirts", "+ Women / T-shirts")
   * right below the Category input once photos & description are entered. Clicking the best-scoring
   * Suggested pill sets Depop's exact internal Category ID in 1 click!
   */
  async function tryClickSuggestedCategoryPill(payload, helpers, debugLog) {
    const { sleep } = helpers;
    const sc = payload.structuredCategory || {};
    const deptNorm = norm(sc.department || "");
    const catNorm = norm(sc.category || "");
    const subcatNorm = norm(sc.subcategory || "");
    const titleNorm = norm(payload.mappedTitle || payload.title || "");

    const wantMen = /\b(men|mens|menswear|male)\b/.test(`${deptNorm} ${titleNorm}`);
    const wantWomen = /\b(women|womens|womenswear|ladies|female)\b/.test(`${deptNorm} ${titleNorm}`);
    const wantKids = /\b(kid|kids|youth|boys|girls|toddler|baby)\b/.test(`${deptNorm} ${titleNorm}`);

    const targetTokens = new Set(
      `${catNorm} ${subcatNorm} ${titleNorm}`
        .split(/\s+/)
        .filter((w) => w.length >= 3)
    );

    // Poll up to ~3.2s for Depop's AI "Suggested" pills to render after Description is entered
    let pills = [];
    for (let attempt = 0; attempt < 8; attempt++) {
      pills = Array.from(document.querySelectorAll('button, [role="button"]')).filter((btn) => {
        if (!isVisible(btn) || btn.disabled) return false;
        const txt = (btn.textContent || "").replace(/\s+/g, " ").trim();
        return /^\+?\s*(?:men|women|kids|menswear|womenswear|home|art|beauty|other)\s*\/\s*.+/i.test(
          txt
        );
      });
      if (pills.length > 0) break;
      await sleep(400);
    }

    if (pills.length === 0) {
      debugLog.push("Category: no Depop AI Suggested pills appeared");
      return false;
    }

    let bestPill = null;
    let bestScore = -999;

    pills.forEach((pill, idx) => {
      const txt = (pill.textContent || "").replace(/\s+/g, " ").trim();
      const pNorm = norm(txt);
      // Slight tie-breaker favoring Depop's #1 AI suggestion
      let score = (pills.length - idx) * 0.25;

      const isPillMen = /\b(men|menswear)\b/.test(pNorm) && !/\b(women|womenswear)\b/.test(pNorm);
      const isPillWomen = /\b(women|womenswear)\b/.test(pNorm);
      const isPillKids = /\b(kids|youth)\b/.test(pNorm);

      if (wantMen && isPillMen) score += 6;
      if (wantMen && isPillWomen) score -= 5;
      if (wantWomen && isPillWomen) score += 6;
      if (wantWomen && isPillMen) score -= 5;
      if (wantKids && isPillKids) score += 6;

      for (const tok of pNorm.split(/\s+/)) {
        if (tok.length < 3) continue;
        if (targetTokens.has(tok) || targetTokens.has(tok.replace(/s$/, ""))) {
          score += 3;
        }
        // Handle "t shirts" / "tshirts" vs "t-shirt" / "tee"
        if (
          (tok === "shirts" || tok === "shirt") &&
          /\b(t shirt|tshirt|tee|shirt|polo)\b/.test(titleNorm)
        ) {
          score += 2;
        }
      }

      if (score > bestScore) {
        bestScore = score;
        bestPill = pill;
      }
    });

    if (bestPill) {
      const label = (bestPill.textContent || "").replace(/\s+/g, " ").trim();
      bestPill.scrollIntoView({ block: "center" });
      await sleep(150);
      clickElementRobust(bestPill);
      await sleep(750);
      debugLog.push(`Category: clicked Suggested pill "${label}" (score=${bestScore.toFixed(1)})`);
      return true;
    }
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

  const handledDepopJobIds = new Set();

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type !== "RCC_EXECUTE_JOB") return;
    const job = message.job;
    if (!job || job.marketplace !== "depop") return;
    if (job.id && handledDepopJobIds.has(job.id)) {
      sendResponse({ ok: true, duplicateIgnored: true });
      return;
    }
    if (job.id) handledDepopJobIds.add(job.id);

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
          photoCount = await injectImageBlobs(fileInput, payload.imageUrls, 8, {
            squarePad: true,
          });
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

        // 3. Category: prefer Depop's AI "Suggested" pills first (e.g. "+ Men / T-shirts"),
        //    then fall back to the Category combobox if no Suggested pills appeared.
        const sc = payload.structuredCategory || {};
        const dept = sc.department || "";
        const cat = sc.category || "";
        const subcat = sc.subcategory || "";

        const depopDept = /women/i.test(dept)
          ? "Women"
          : /kid/i.test(dept)
            ? "Kids"
            : /men/i.test(dept)
              ? "Men"
              : "";

        let categorySelected = await tryClickSuggestedCategoryPill(payload, helpers, debugLog);

        if (!categorySelected && (cat || dept || subcat)) {
          const comboCandidates = [
            depopDept && subcat ? `${depopDept} / ${subcat}` : "",
            depopDept && cat ? `${depopDept} / ${cat}` : "",
            subcat,
            cat,
            depopDept,
            dept,
          ].filter(Boolean);

          categorySelected = await selectFromDropdownOrCombobox(
            {
              labelPatterns: [/^category$/i],
              fallbackSelectors: [
                '[data-testid*="category" i] input',
                '[data-testid*="category" i] button',
                'input[name*="category" i]',
                'select[name*="category" i]',
                'button[aria-label*="category" i]',
                'input[placeholder*="category" i]',
              ],
              candidates: comboCandidates,
              allowTypeFilter: true,
              fieldLabel: "Category",
            },
            helpers,
            debugLog
          );
          if (categorySelected) {
            await sleep(700);
          }
        }

        // 4. Brand (keep Depop's AI auto-filled brand if already populated, otherwise select Brand or "Other")
        const brandVal = String(payload.brand || "").trim();
        const brandMatched = await selectFromDropdownOrCombobox(
          {
            labelPatterns: [/^brand$/i],
            fallbackSelectors: [
              '[data-testid*="brand" i] input',
              '[data-testid*="brand" i] button',
              'input[name*="brand" i]',
              'select[name*="brand" i]',
              'input[placeholder*="brand" i]',
              'button[aria-label*="brand" i]',
            ],
            candidates: brandVal ? [brandVal, "Other"] : ["Other", "Unbranded"],
            allowTypeFilter: true,
            skipIfFilled: true,
            fieldLabel: "Brand",
          },
          helpers,
          debugLog
        );
        if (!brandMatched) {
          debugLog.push(`Brand fallback skipped (${brandVal || "none"})`);
        }

        // 5. Condition (NEVER type raw text — open listbox cleanly & click real option)
        const condCandidates = mapDepopCondition(sc.conditionLabel || payload.condition);
        await selectFromDropdownOrCombobox(
          {
            labelPatterns: [/^condition$/i],
            fallbackSelectors: [
              '[data-testid*="condition" i] input',
              '[data-testid*="condition" i] button',
              'select[name*="condition" i]',
              'input[name*="condition" i]',
              'button[aria-label*="condition" i]',
              'input[placeholder*="condition" i]',
            ],
            candidates: condCandidates,
            allowTypeFilter: false,
            fieldLabel: "Condition",
          },
          helpers,
          debugLog
        );

        // 6. Size (mounts dynamically right after Category is chosen)
        const rawSize = String(sc.sizeLabel || payload.sizeLabel || "").trim();
        const sizeCandidates = rawSize
          ? [...expandSizeCandidates(rawSize), "One Size", "OS"]
          : ["One Size", "OS", "One size"];
        await selectFromDropdownOrCombobox(
          {
            labelPatterns: [/^size$/i],
            fallbackSelectors: [
              '[data-testid*="size" i] input',
              '[data-testid*="size" i] button',
              'select[name*="size" i]',
              'input[name*="size" i]',
              'button[aria-label*="size" i]',
              'input[placeholder*="size" i]',
            ],
            candidates: sizeCandidates,
            allowTypeFilter: false,
            skipIfFilled: true,
            fieldLabel: "Size",
          },
          helpers,
          debugLog
        );

        // 7. Shipping package size (US Depop Shipping prepaid USPS tier)
        const parcelCandidates = inferDepopParcelTier(
          payload.weightOz,
          `${payload.mappedTitle || ""} ${cat} ${subcat}`
        );
        // Ensure "Depop Shipping" radio/tab is selected if present
        await clickButtonByText([/^depop shipping$/i, /ship with depop/i], helpers);
        const parcelSelected = await selectFromDropdownOrCombobox(
          {
            labelPatterns: [/^package size$/i, /^parcel size$/i, /^shipping size$/i],
            fallbackSelectors: [
              '[data-testid*="parcel" i] button',
              '[data-testid*="parcel" i] select',
              '[data-testid*="shipping" i] select',
              'select[name*="parcel" i]',
              'select[name*="shipping" i]',
              'button[aria-label*="parcel" i]',
              'button[aria-label*="package size" i]',
            ],
            candidates: parcelCandidates,
            allowTypeFilter: false,
            fieldLabel: "Package Size",
          },
          helpers,
          debugLog
        );
        if (!parcelSelected) {
          // Fallback: click parcel size radio cards if Depop renders radio buttons instead of a select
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
              clickElementRobust(hit);
              debugLog.push(`Parcel radio clicked: "${(hit.textContent || "").trim().slice(0, 32)}"`);
              await sleep(300);
              break;
            }
          }
        }

        // 8. Price
        const priceNum = Number(payload.suggestedPrice || payload.listedPrice || 0);
        if (priceNum > 0) {
          const priceFound = findControlByLabel([/^item price$/i, /^price$/i], [
            'input[name="priceAmount"]',
            'input[name="price"]',
            'input[data-testid*="price" i]',
            'input[placeholder*="price" i]',
            'input[aria-label*="price" i]',
            'input[type="number"]',
          ]);
          const priceInput =
            priceFound?.triggerEl ||
            (await waitForSelector(
              [
                'input[name="priceAmount"]',
                'input[name="price"]',
                'input[data-testid*="price" i]',
                'input[placeholder*="price" i]',
                'input[aria-label*="price" i]',
                'input[type="number"]',
              ],
              4000
            ));
          if (priceInput) {
            priceInput.scrollIntoView({ block: "center" });
            await sleep(120);
            setNativeValue(priceInput, priceNum.toFixed(2));
            debugLog.push(`Price set: $${priceNum.toFixed(2)}`);
            await sleep(350);
          } else {
            debugLog.push("Price input not found");
          }
        }

        // Helper: detect if Depop published (either navigated off /create OR rendered "Done - Depop" / confirmation)
        const detectDepopPublished = () => {
          const href = window.location.href;
          const path = window.location.pathname.toLowerCase();
          const isDoneTitle = /^done\s*[-–—]\s*depop/i.test(document.title || "");
          const isDonePath = path.includes("/done");

          if (isDoneTitle || isDonePath || (!path.includes("/products/create") && !path.includes("/login"))) {
            const directSlug = extractDepopSlugFromUrl(href);
            const liveLink = !directSlug
              ? Array.from(document.querySelectorAll('a[href*="/products/"]')).find((a) =>
                  Boolean(extractDepopSlugFromUrl(a.getAttribute("href") || ""))
                )
              : null;
            const slug =
              directSlug ||
              (liveLink ? extractDepopSlugFromUrl(liveLink.getAttribute("href") || "") : null);
            return {
              url: slug
                ? `https://www.depop.com/products/${slug}/`
                : isDoneTitle || isDonePath
                  ? "https://www.depop.com/sellinghub/"
                  : href.split("?")[0],
              slug,
            };
          }
          // Check for Depop "Your listing is live" / "View listing" success overlay while still on /create
          const bodyTxt = (document.body?.innerText || "").toLowerCase();
          if (
            /your listing is live|your item is listed|listing posted|successfully listed/i.test(
              bodyTxt
            )
          ) {
            const liveLink = Array.from(document.querySelectorAll('a[href*="/products/"]')).find(
              (a) => {
                const s = extractDepopSlugFromUrl(a.getAttribute("href") || "");
                return Boolean(s);
              }
            );
            const liveSlug = liveLink
              ? extractDepopSlugFromUrl(liveLink.getAttribute("href") || "")
              : null;
            return {
              url: liveSlug
                ? `https://www.depop.com/products/${liveSlug}/`
                : "https://www.depop.com/sellinghub/",
              slug: liveSlug,
            };
          }
          return null;
        };

        let syncedCompletion = false;
        const markPublishedNow = async (pub) => {
          if (syncedCompletion) return;
          syncedCompletion = true;

          let finalUrl = pub.url;
          let finalSlug = pub.slug || extractDepopSlugFromUrl(finalUrl);

          // If Depop landed on "Done - Depop" without an inline /products/<slug> anchor yet,
          // wait briefly & query the seller's shop feed so Command Center always gets the DIRECT item link!
          if (!finalSlug) {
            for (let tryResolve = 0; tryResolve < 2 && !finalSlug; tryResolve++) {
              await sleep(tryResolve === 0 ? 1100 : 1600);
              const domLink = Array.from(document.querySelectorAll('a[href*="/products/"]')).find(
                (a) => Boolean(extractDepopSlugFromUrl(a.getAttribute("href") || ""))
              );
              const domSlug = domLink
                ? extractDepopSlugFromUrl(domLink.getAttribute("href") || "")
                : null;
              if (domSlug) {
                finalSlug = domSlug;
                finalUrl = `https://www.depop.com/products/${domSlug}/`;
                break;
              }
              try {
                const resolved = await chrome.runtime.sendMessage({
                  type: "RCC_RESOLVE_LATEST_DEPOP_PRODUCT",
                  title: payload.mappedTitle || payload.title || "",
                  price: priceNum,
                });
                if (resolved?.ok && resolved.slug && resolved.url) {
                  finalSlug = resolved.slug;
                  finalUrl = resolved.url;
                  break;
                }
              } catch {
                // retry once
              }
            }
          }

          await chrome.runtime.sendMessage({
            type: "RCC_JOB_STATUS_UPDATE",
            jobId: job.id,
            status: "completed",
            extra: {
              marketplace: "depop",
              externalUrl: finalUrl,
              externalListingId: finalSlug || undefined,
              listedPrice: priceNum,
            },
          });
          showRccHud({
            title: "Depop Published!",
            message: finalSlug
              ? `Synced direct Depop link (/products/${finalSlug.slice(0, 26)}…) to Command Center.`
              : "Live Depop listing synced back to Command Center.",
            tone: "success",
          });
        };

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

        window.scrollTo(0, document.body.scrollHeight);
        await sleep(700);
        const postBtn = Array.from(
          document.querySelectorAll('button, [role="button"]')
        ).find((el) => {
          if (!isVisible(el) || el.disabled) return false;
          const txt = (el.textContent || "").replace(/\s+/g, " ").trim();
          return /^(?:post listing|post item|list item|post|publish)$/i.test(txt);
        });

        if (postBtn) {
          const postedLabel = (postBtn.textContent || "").replace(/\s+/g, " ").trim();
          postBtn.scrollIntoView({ block: "center" });
          await sleep(180);
          // Single clean native click on submit button (never synthetic double-click!)
          postBtn.click();
          debugLog.push(`Clicked "${postedLabel}" (single click)`);
          // Wait up to 12s to see if Depop navigates or shows live confirmation
          for (let wait = 0; wait < 24; wait++) {
            await sleep(500);
            const pub = detectDepopPublished();
            if (pub) {
              await markPublishedNow(pub);
              sendResponse({ ok: true });
              return;
            }
          }
        } else {
          debugLog.push("Post listing button not found or disabled");
        }

        // Check for visible validation errors if still on /products/create
        const errEl = Array.from(
          document.querySelectorAll('[role="alert"], [data-testid*="error" i], p[class*="error" i], span[class*="error" i]')
        ).find((el) => isVisible(el) && (el.textContent || "").trim().length >= 4);
        const validationError = errEl ? (errEl.textContent || "").trim().slice(0, 140) : "";

        const confirmMsg = validationError
          ? `Depop needs a quick check before posting: ${validationError}`
          : "Depop form filled — verify fields, then click Post listing (auto-syncs once posted).";

        await chrome.runtime.sendMessage({
          type: "RCC_JOB_STATUS_UPDATE",
          jobId: job.id,
          status: "needs_user_confirm",
          extra: { errorMessage: confirmMsg },
        });

        // Keep watching in-page too so the instant the user clicks Post listing, it auto-completes without clicking the HUD!
        const publishPoll = window.setInterval(async () => {
          if (syncedCompletion) {
            window.clearInterval(publishPoll);
            return;
          }
          const pub = detectDepopPublished();
          if (pub) {
            window.clearInterval(publishPoll);
            await markPublishedNow(pub);
          }
        }, 1200);
        window.setTimeout(() => window.clearInterval(publishPoll), 10 * 60 * 1000);

        showRccHud({
          title: "Depop Ready to Post",
          message: confirmMsg,
          tone: "warning",
          actionLabel: "I Posted It — Sync to RCC",
          onAction: async () => {
            window.clearInterval(publishPoll);
            const liveSlug = extractDepopSlugFromUrl(window.location.href);
            await markPublishedNow({
              url: liveSlug
                ? `https://www.depop.com/products/${liveSlug}/`
                : window.location.href.split("?")[0],
              slug: liveSlug,
            });
          },
          secondaryLabel: "Copy Depop Debug",
          onSecondaryAction: async () => {
            const txt = `Depop v1.1.30 Debug:\n${debugLog.join("\n")}${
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
