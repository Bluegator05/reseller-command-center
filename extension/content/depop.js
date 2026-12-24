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

  function buildDepopDescription(payload, fallbackSku = "") {
    const title = String(payload.mappedTitle || payload.title || "").trim();
    const rawDesc = String(payload.descriptionPlain || "").trim();
    const tags = Array.isArray(payload.tags) ? payload.tags : [];
    const customSku = String(payload.sku || fallbackSku || "").trim();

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

    const needsSkuLine =
      Boolean(customSku) &&
      !body.toLowerCase().includes(customSku.toLowerCase());
    const skuLine = needsSkuLine ? `SKU: ${customSku}` : "";

    let hashLine = "";
    if (!/#[a-z0-9]{2,}/i.test(body) && tags.length > 0) {
      hashLine = tags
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
    }

    // Reserve room for SKU line (and hashtags if they fit) BEFORE truncating body so SKU is never clipped
    const footerParts = [skuLine, hashLine].filter(Boolean);
    const fullFooter = footerParts.join("\n\n");
    const skuOnlyFooter = skuLine;

    if (fullFooter && body.length + fullFooter.length + 2 <= 1000) {
      return `${body}\n\n${fullFooter}`.trim();
    }

    if (skuOnlyFooter) {
      const maxBodyLen = Math.max(0, 1000 - skuOnlyFooter.length - 2);
      if (body.length > maxBodyLen) {
        body = maxBodyLen > 6 ? `${body.slice(0, maxBodyLen - 3).trim()}...` : "";
      }
      let out = body ? `${body}\n\n${skuOnlyFooter}` : skuOnlyFooter;
      if (hashLine && out.length + hashLine.length + 2 <= 1000) {
        out = `${out}\n\n${hashLine}`;
      }
      return out.slice(0, 1000).trim();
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
          '[role="option"], [role="menuitem"], [role="listbox"] li, [role="listbox"] button, [role="listbox"] > div, [role="menu"] li, [role="menu"] button, ul[id*="menu" i] li, ul[id*="listbox" i] li, [data-testid*="option" i], [data-testid*="dropdown" i] li, [data-testid*="select" i] li, [data-testid*="category" i] li'
        )
        .forEach(pushIfValid);
    }

    return results;
  }

  function matchOptionElement(opts, candidates, rejectOption = null) {
    const allowed = typeof rejectOption === "function"
      ? opts.filter((o) => !rejectOption(o))
      : opts;
    for (const want of candidates) {
      const wantNorm = norm(want);
      if (!wantNorm) continue;
      // Prefer exact match, then startsWith (handles Depop condition options with subtitle like "Used - Good Minor signs of wear"), then contains
      const exact = allowed.find((o) => norm(o.textContent) === wantNorm);
      if (exact) return exact;
      const starts = allowed.find((o) => norm(o.textContent).startsWith(wantNorm));
      if (starts) return starts;
      const contains = allowed.find((o) => norm(o.textContent).includes(wantNorm));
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
      rejectOption = null,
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
      const options = Array.from(triggerEl.options).filter((o) =>
        typeof rejectOption === "function" ? !rejectOption(o) : true
      );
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
    let hit = matchOptionElement(menuOpts, candidates, rejectOption);

    // 3. Only if nothing matched AND field supports search filtering (Brand / Category), type to filter
    if (!hit && allowTypeFilter && triggerEl.tagName === "INPUT" && !triggerEl.readOnly) {
      for (const query of candidates.slice(0, 4)) {
        setNativeValue(triggerEl, query);
        await sleep(550);
        menuOpts = collectOpenMenuOptions(triggerEl);
        hit = matchOptionElement(menuOpts, [query, ...candidates], rejectOption);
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
   * Deterministically classifies target Depop gender ("women" | "men" | "kids" | "")
   * so Women's clothes can NEVER be placed into Men / Menswear.
   */
  function detectTargetDepopGender(payload) {
    const sc = payload.structuredCategory || {};
    const deptNorm = norm(sc.department || "");
    const catPathNorm = norm(payload.categoryPath || "");
    const titleNorm = norm(payload.mappedTitle || payload.title || "");
    const descHeadNorm = norm(String(payload.descriptionPlain || "").slice(0, 220));
    const primaryHay = `${deptNorm} ${catPathNorm} ${titleNorm}`;
    const fullHay = `${primaryHay} ${descHeadNorm}`;

    const isWomenSignal = (txt) =>
      /\b(women|womens|woman|womenswear|ladies|lady|female|wmns|wmn|misses|juniors|maternity|petite|dress|blouse|skirt|tunic|cardigan|leggings|romper|jumpsuit|bodysuit|camisole|bralette|bra|bikini|peplum|bell sleeve|wrap top|handbag|purse|tote|crossbody|clutch|heels|wedges|pumps)\b/.test(
        txt
      );
    const isKidsSignal = (txt) =>
      /\b(kid|kids|youth|toddler|baby|boys|girls|infant)\b/.test(txt);
    const isMenSignal = (txt) =>
      /\b(men|mens|menswear|male)\b/.test(txt);

    // Explicit Women's signals always win over ambiguous AI guesses
    if (isWomenSignal(primaryHay) || isWomenSignal(descHeadNorm)) return "women";
    if (isKidsSignal(primaryHay)) return "kids";
    if (isMenSignal(primaryHay)) return "men";
    if (isKidsSignal(fullHay)) return "kids";
    if (isMenSignal(fullHay)) return "men";
    return "";
  }

  function isTextGenderMatch(rawText, gender) {
    const t = norm(rawText || "");
    const hasWomen = /\b(women|womens|womenswear)\b/.test(t);
    const hasKids = /\b(kids|youth)\b/.test(t);
    const hasMen = /\b(men|mens|menswear)\b/.test(t) && !hasWomen;
    if (gender === "women") return hasWomen;
    if (gender === "men") return hasMen;
    if (gender === "kids") return hasKids;
    return true;
  }

  function isOptionWrongGender(rawText, targetGender) {
    if (!targetGender) return false;
    const t = norm(rawText || "");
    const hasWomen = /\b(women|womens|womenswear)\b/.test(t);
    const hasKids = /\b(kids|youth)\b/.test(t);
    const hasMen = /\b(men|mens|menswear)\b/.test(t) && !hasWomen;
    if (targetGender === "women") return hasMen || hasKids;
    if (targetGender === "men") return hasWomen || hasKids;
    if (targetGender === "kids") return hasWomen || hasMen;
    return false;
  }

  /**
   * Depop's AI generates "Suggested" category pills (e.g. "+ Men / T-shirts", "+ Women / T-shirts")
   * right below the Category input once photos & description are entered. Clicking the best-scoring
   * Suggested pill sets Depop's exact internal Category ID in 1 click — BUT ONLY if its gender
   * strictly matches the item (never click a "+ Men / ..." pill for a Women's item!).
   */
  async function tryClickSuggestedCategoryPill(payload, helpers, debugLog) {
    const { sleep } = helpers;
    const sc = payload.structuredCategory || {};
    const catNorm = norm(sc.category || "");
    const subcatNorm = norm(sc.subcategory || "");
    const titleNorm = norm(payload.mappedTitle || payload.title || "");
    const targetGender = detectTargetDepopGender(payload);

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
        return /^\+?\s*(?:men'?s?|women'?s?|kids'?|menswear|womenswear|home|art|beauty|other)\s*(?:\/|›|>|-|–)\s*.+/i.test(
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

    // HARD GENDER FILTER: never allow clicking a Men pill for a Women's item (or vice versa)!
    const eligiblePills = targetGender
      ? pills.filter((pill) => {
          const txt = (pill.textContent || "").replace(/\s+/g, " ").trim();
          return isTextGenderMatch(txt, targetGender) && !isOptionWrongGender(txt, targetGender);
        })
      : pills;

    if (eligiblePills.length === 0) {
      const seenLabels = pills
        .map((p) => (p.textContent || "").replace(/\s+/g, " ").trim())
        .slice(0, 4)
        .join(" | ");
      debugLog.push(
        `Category: skipped Suggested pills (wanted ${targetGender}, saw [${seenLabels}])`
      );
      return false;
    }

    let bestPill = null;
    let bestScore = -999;

    eligiblePills.forEach((pill, idx) => {
      const txt = (pill.textContent || "").replace(/\s+/g, " ").trim();
      const pNorm = norm(txt);
      // Slight tie-breaker favoring Depop's #1 eligible AI suggestion
      let score = (eligiblePills.length - idx) * 0.25 + 5;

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
        if (
          (tok === "jumpers" || tok === "sweaters" || tok === "cardigans" || tok === "knitwear") &&
          /\b(sweater|cardigan|knit|pullover|jumper|tunic)\b/.test(titleNorm)
        ) {
          score += 3;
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

  /**
   * Selects Depop Category via Suggested pill first (strict gender match), then falls back
   * to Depop's Category dropdown — supporting BOTH cascading (Women -> Tops -> Sweaters)
   * AND flat searchable comboboxes ("Women / Tops / Sweaters") while strictly blocking wrong gender!
   */
  async function selectDepopCategory(payload, helpers, debugLog) {
    const { sleep, setNativeValue } = helpers;
    const sc = payload.structuredCategory || {};
    const targetGender = detectTargetDepopGender(payload);
    const depopDept =
      targetGender === "women"
        ? "Women"
        : targetGender === "kids"
          ? "Kids"
          : targetGender === "men"
            ? "Men"
            : /women/i.test(sc.department || "")
              ? "Women"
              : /kid/i.test(sc.department || "")
                ? "Kids"
                : /men/i.test(sc.department || "")
                  ? "Men"
                  : "";
    const altDept =
      depopDept === "Women"
        ? "Womenswear"
        : depopDept === "Men"
          ? "Menswear"
          : depopDept;

    const cat = String(sc.category || "").trim();
    const subcat = String(sc.subcategory || "").trim();
    const titleNorm = norm(payload.mappedTitle || payload.title || "");

    // 1. Try Depop's AI Suggested pills (ONLY matching targetGender!)
    const pillClicked = await tryClickSuggestedCategoryPill(payload, helpers, debugLog);
    if (pillClicked) return true;

    // 2. Build Depop-friendly category/subcategory synonyms
    const step2Candidates = [];
    const step3Candidates = [];
    const pushUnique = (arr, ...vals) => {
      for (const v of vals) {
        const clean = String(v || "").trim();
        if (clean && !arr.some((x) => norm(x) === norm(clean))) arr.push(clean);
      }
    };

    if (/\b(dress|dresses|gown|sundress|maxi|midi)\b/.test(`${titleNorm} ${norm(cat)} ${norm(subcat)}`)) {
      pushUnique(step2Candidates, "Dresses", "One-piece");
      pushUnique(step3Candidates, "Midi", "Mini", "Maxi", "Casual", "Other");
    }
    if (/\b(sweater|cardigan|knit|jumper|pullover|turtleneck)\b/.test(`${titleNorm} ${norm(cat)} ${norm(subcat)}`)) {
      const isCardigan = /\bcardigan\b/.test(`${titleNorm} ${norm(cat)} ${norm(subcat)}`);
      if (isCardigan) {
        pushUnique(step2Candidates, "Cardigans", "Sweaters", "Jumpers & sweaters", "Jumpers", "Knitwear", "Tops");
        pushUnique(step3Candidates, "Cardigans", "Sweaters", "Jumpers", "Knitwear", "Long sleeve tops", "Other");
      } else {
        pushUnique(step2Candidates, "Sweaters", "Jumpers & sweaters", "Cardigans", "Jumpers", "Knitwear", "Tops");
        pushUnique(step3Candidates, "Sweaters", "Cardigans", "Jumpers", "Knitwear", "Long sleeve tops", "Other");
      }
    }
    if (/\b(blouse|tunic|tank|camisole|crop top|bodysuit|shirt|tee|t shirt|polo|top)\b/.test(`${titleNorm} ${norm(cat)} ${norm(subcat)}`)) {
      pushUnique(step2Candidates, "Tops", "Shirts", "T-shirts");
      pushUnique(step3Candidates, "Blouses", "T-shirts", "Shirts", "Long sleeve tops", "Tank tops", "Other");
    }
    if (/\b(skirt)\b/.test(`${titleNorm} ${norm(cat)} ${norm(subcat)}`)) {
      pushUnique(step2Candidates, "Bottoms", "Skirts");
      pushUnique(step3Candidates, "Skirts", "Midi skirts", "Mini skirts", "Other");
    }
    if (/\b(jeans|denim)\b/.test(`${titleNorm} ${norm(cat)} ${norm(subcat)}`)) {
      pushUnique(step2Candidates, "Bottoms", "Jeans");
      pushUnique(step3Candidates, "Jeans", "Other");
    }
    if (/\b(pants|trousers|leggings|shorts|joggers)\b/.test(`${titleNorm} ${norm(cat)} ${norm(subcat)}`)) {
      pushUnique(step2Candidates, "Bottoms", "Pants", "Trousers", "Shorts");
      pushUnique(step3Candidates, "Pants", "Trousers", "Leggings", "Shorts", "Other");
    }
    if (/\b(jacket|coat|blazer|parka|vest|hoodie|sweatshirt|fleece)\b/.test(`${titleNorm} ${norm(cat)} ${norm(subcat)}`)) {
      pushUnique(step2Candidates, "Outerwear", "Coats & jackets", "Tops");
      pushUnique(step3Candidates, "Jackets", "Coats", "Blazers", "Hoodies", "Sweatshirts", "Other");
    }
    if (/\b(shoe|sneaker|boot|sandal|heel|loafer|flat|mule|clog|wedge)\b/.test(`${titleNorm} ${norm(cat)} ${norm(subcat)}`)) {
      pushUnique(step2Candidates, "Shoes", "Footwear");
      pushUnique(step3Candidates, subcat, "Sneakers", "Boots", "Heels", "Sandals", "Flats", "Other");
    }
    if (/\b(bag|handbag|purse|tote|crossbody|clutch|backpack|wallet)\b/.test(`${titleNorm} ${norm(cat)} ${norm(subcat)}`)) {
      pushUnique(step2Candidates, "Bags", "Accessories");
      pushUnique(step3Candidates, subcat, "Shoulder bags", "Tote bags", "Crossbody bags", "Backpacks", "Other");
    }
    pushUnique(step2Candidates, cat, subcat, "Tops", "Other");
    pushUnique(step3Candidates, subcat, cat, "Other");

    // Inspect both the option's own text AND any enclosing group / preceding section header ("Men" / "Women" / "Kids")
    const getOptionContextText = (el) => {
      if (!el) return "";
      const own = (el.textContent || "").replace(/\s+/g, " ").trim();
      const group = el.closest?.('[role="group"], optgroup');
      let groupLabel = group?.getAttribute?.("aria-label") || group?.getAttribute?.("label") || "";
      if (!groupLabel && group) {
        const lblId = group.getAttribute("aria-labelledby");
        if (lblId) {
          groupLabel = (document.getElementById(lblId)?.textContent || "").trim();
        } else {
          const firstHeading = group.querySelector("h1, h2, h3, h4, p, span, div");
          const ht = (firstHeading?.textContent || "").replace(/\s+/g, " ").trim();
          if (/^(?:men(?:'s)?|menswear|women(?:'s)?|womenswear|kids'?)$/i.test(ht)) {
            groupLabel = ht;
          }
        }
      }
      if (!groupLabel) {
        // Walk previous siblings (and parent's previous siblings) to detect flat list section headers like "Men" / "Women"
        let node = el;
        for (let up = 0; up < 2 && node && !groupLabel; up++) {
          let prev = node.previousElementSibling;
          let steps = 0;
          while (prev && steps < 40) {
            const pt = (prev.textContent || "").replace(/\s+/g, " ").trim();
            if (/^(?:men(?:'s)?|menswear|women(?:'s)?|womenswear|kids'?)$/i.test(pt)) {
              groupLabel = pt;
              break;
            }
            prev = prev.previousElementSibling;
            steps++;
          }
          node = node.parentElement;
        }
      }
      return `${groupLabel} ${own}`.trim();
    };

    const rejectWrongGender = (el) =>
      isOptionWrongGender(getOptionContextText(el), targetGender);

    // 2b. If Depop renders a separate Department / Gender dropdown before Category, fill it first!
    if (depopDept) {
      const deptCtrl = findControlByLabel([/^(?:department|gender)$/i], []);
      if (deptCtrl?.triggerEl) {
        const curDept = getControlCurrentValue(deptCtrl.triggerEl);
        if (!curDept || /^(select|choose|search)/i.test(curDept)) {
          await selectFromDropdownOrCombobox(
            {
              labelPatterns: [/^(?:department|gender)$/i],
              candidates: [depopDept, `${depopDept}'s`, altDept],
              allowTypeFilter: false,
              rejectOption: rejectWrongGender,
              fieldLabel: "Department",
            },
            helpers,
            debugLog
          );
          await sleep(400);
        }
      }
    }

    const catControl = findControlByLabel(
      [/^category$/i, /^sub[\s-]?category$/i],
      [
        '[data-testid*="category" i] input',
        '[data-testid*="category" i] button',
        'input[name*="category" i]',
        'select[name*="category" i]',
        'button[aria-label*="category" i]',
        'input[placeholder*="category" i]',
      ]
    );
    if (!catControl?.triggerEl) {
      debugLog.push("Category: control not found");
      return false;
    }

    const { triggerEl, toggleBtn, container: catContainer } = catControl;

    const clearCategoryControl = async () => {
      const clearBtn = catContainer
        ? Array.from(catContainer.querySelectorAll('button, [role="button"]')).find(
            (b) => isVisible(b) && b !== triggerEl && isClearButton(b)
          )
        : null;
      if (clearBtn) {
        clickElementRobust(clearBtn);
        await sleep(300);
      }
      if (triggerEl.tagName === "INPUT" && !triggerEl.readOnly && getControlCurrentValue(triggerEl)) {
        setNativeValue(triggerEl, "");
        await sleep(250);
      }
    };

    // If Depop already auto-filled a valid Category matching targetGender, keep it; if wrong gender, clear it!
    const existingCatVal = getControlCurrentValue(triggerEl);
    if (existingCatVal && !/^(?:select|choose|search)/i.test(existingCatVal)) {
      if (!targetGender || !isOptionWrongGender(existingCatVal, targetGender)) {
        debugLog.push(`Category: kept Depop auto-fill "${existingCatVal.slice(0, 56)}"`);
        return true;
      }
      debugLog.push(`Category: clearing wrong-gender auto-fill "${existingCatVal.slice(0, 56)}"`);
      await clearCategoryControl();
    }

    const openCategoryMenu = async () => {
      triggerEl.scrollIntoView({ block: "center" });
      await sleep(160);
      clickElementRobust(triggerEl);
      await sleep(400);
      let opts = collectOpenMenuOptions(triggerEl);
      if (opts.length === 0 && toggleBtn) {
        clickElementRobust(toggleBtn);
        await sleep(400);
        opts = collectOpenMenuOptions(triggerEl);
      }
      if (opts.length === 0) {
        triggerEl.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
        await sleep(400);
        opts = collectOpenMenuOptions(triggerEl);
      }
      return opts;
    };

    const finishCategoryCascade = async (stepLabel) => {
      for (let depth = 0; depth < 3; depth++) {
        await sleep(450);
        const subOpts = collectOpenMenuOptions(triggerEl);
        if (subOpts.length === 0) break;
        const stillTopGender =
          subOpts.some((o) => /^(?:women(?:'s)?|womenswear)\b/i.test((o.textContent || "").trim())) &&
          subOpts.some((o) => /^(?:men(?:'s)?|menswear)\b/i.test((o.textContent || "").trim()));
        if (stillTopGender) break;

        const cands = depth === 0 ? [...step2Candidates, ...step3Candidates] : [...step3Candidates, ...step2Candidates];
        const subHit =
          matchOptionElement(subOpts, cands, rejectWrongGender) ||
          subOpts.find((o) => !rejectWrongGender(o) && /^other$/i.test((o.textContent || "").trim())) ||
          subOpts.find((o) => !rejectWrongGender(o));
        if (!subHit) break;
        subHit.scrollIntoView({ block: "center" });
        await sleep(120);
        clickElementRobust(subHit);
        debugLog.push(`Category ${stepLabel} step ${depth + 2}: "${(subHit.textContent || "").replace(/\s+/g, " ").trim()}"`);
      }
    };

    const trySelectCategoryOnce = async (requireExplicitGenderPrefix = false) => {
      let menuOpts = await openCategoryMenu();

      // If open dropdown has a clickable Women/Men/Kids tab or section button, click target gender tab first!
      if (depopDept && menuOpts.length > 0) {
        const menuContainer =
          menuOpts[0].closest?.('[role="listbox"], [role="dialog"], [role="menu"], ul')
            ?.parentElement || menuOpts[0].parentElement;
        if (menuContainer) {
          const genderTab = Array.from(
            menuContainer.querySelectorAll('button, [role="tab"], [role="menuitem"], [role="option"], li')
          ).find((el) => {
            if (!isVisible(el) || el.disabled) return false;
            const t = (el.textContent || "").replace(/\s+/g, " ").trim();
            return (
              new RegExp(`^(?:${depopDept}(?:'s)?|${altDept})$`, "i").test(t) &&
              !isOptionWrongGender(t, targetGender)
            );
          });
          if (genderTab && !menuOpts.includes(genderTab)) {
            clickElementRobust(genderTab);
            await sleep(450);
            debugLog.push(`Category: switched gender tab -> "${(genderTab.textContent || "").trim()}"`);
            menuOpts = collectOpenMenuOptions(triggerEl);
          }
        }
      }

      // 3. Cascading Category Menu check (Step 1 has top-level "Women" / "Women's" / "Men" / "Men's" / "Kids" options)
      const hasTopLevelGenderOpts =
        depopDept &&
        menuOpts.some((o) => /^(?:women(?:'s)?|womenswear)\b/i.test((o.textContent || "").trim())) &&
        menuOpts.some((o) => /^(?:men(?:'s)?|menswear)\b/i.test((o.textContent || "").trim()));

      if (hasTopLevelGenderOpts) {
        const deptOpt = matchOptionElement(
          menuOpts,
          [depopDept, `${depopDept}'s`, `${depopDept}s`, altDept],
          rejectWrongGender
        );
        if (deptOpt) {
          deptOpt.scrollIntoView({ block: "center" });
          await sleep(120);
          clickElementRobust(deptOpt);
          debugLog.push(`Category cascade step 1: "${(deptOpt.textContent || "").replace(/\s+/g, " ").trim()}"`);
          await finishCategoryCascade("cascade");
          return true;
        }
      }

      // 3b. Direct category menu (only when option context isn't wrong gender, and not forcing explicit prefix retry)
      if (!requireExplicitGenderPrefix) {
        const directReject = (o) => {
          if (rejectWrongGender(o)) return true;
          const ctx = getOptionContextText(o);
          if (targetGender && /[\/›>-]/.test(ctx) && !isTextGenderMatch(ctx, targetGender)) {
            return true;
          }
          return false;
        };
        const directCatHit = matchOptionElement(
          menuOpts,
          [...step2Candidates, ...step3Candidates],
          directReject
        );
        if (directCatHit) {
          directCatHit.scrollIntoView({ block: "center" });
          await sleep(120);
          clickElementRobust(directCatHit);
          debugLog.push(
            `Category: selected direct "${getOptionContextText(directCatHit).slice(0, 56)}"`
          );
          await finishCategoryCascade("sub");
          return true;
        }
      }

      // 4. Flat / searchable Category combobox — use clean queries (no literal "/" which breaks Depop search!)
      const flatCandidates = [];
      if (depopDept) {
        for (const s of [...step2Candidates.slice(0, 3), ...step3Candidates.slice(0, 2)]) {
          pushUnique(flatCandidates, `${depopDept} > ${s}`, `${depopDept} ${s}`, `${depopDept} / ${s}`);
        }
        pushUnique(flatCandidates, depopDept, `${depopDept}'s`, altDept);
      }
      if (!requireExplicitGenderPrefix) {
        pushUnique(flatCandidates, ...step2Candidates.slice(0, 2), ...step3Candidates.slice(0, 2));
      }

      const genderStrictReject = (o) => {
        const ctx = getOptionContextText(o);
        if (rejectWrongGender(o)) return true;
        if (targetGender && (requireExplicitGenderPrefix || /[\/›>-]/.test(ctx))) {
          if (!isTextGenderMatch(ctx, targetGender)) return true;
        }
        return false;
      };

      let hit = matchOptionElement(menuOpts, flatCandidates, genderStrictReject);
      if (!hit && triggerEl.tagName === "INPUT" && !triggerEl.readOnly) {
        const searchQueries = [];
        if (depopDept) {
          pushUnique(
            searchQueries,
            `${depopDept} ${step2Candidates[0] || ""}`.trim(),
            `${depopDept} ${step3Candidates[0] || ""}`.trim(),
            `${depopDept} > ${step2Candidates[0] || ""}`.trim(),
            depopDept,
            step2Candidates[0],
            step3Candidates[0]
          );
        } else {
          pushUnique(searchQueries, step2Candidates[0], step3Candidates[0], "Other");
        }

        for (const query of searchQueries.slice(0, 6)) {
          setNativeValue(triggerEl, query);
          await sleep(600);
          menuOpts = collectOpenMenuOptions(triggerEl);
          hit =
            matchOptionElement(menuOpts, [query, ...flatCandidates], genderStrictReject) ||
            menuOpts.find((o) => !genderStrictReject(o));
          if (hit) break;
        }
      }

      if (hit) {
        hit.scrollIntoView({ block: "center" });
        await sleep(120);
        clickElementRobust(hit);
        debugLog.push(
          `Category: selected "${getOptionContextText(hit).slice(0, 56)}"`
        );
        await finishCategoryCascade("post-search");
        return true;
      }

      const seenSample = menuOpts
        .slice(0, 8)
        .map((o) => getOptionContextText(o).slice(0, 28))
        .filter(Boolean);
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      await sleep(150);
      debugLog.push(
        `Category: no ${depopDept || "matching"} option found (ctrl=${triggerEl.tagName}${triggerEl.readOnly ? ":ro" : ""}, opts=${menuOpts.length}, saw=[${seenSample.join(" | ")}])`
      );
      return false;
    };

    // Attempt 1 (normal) + hard post-selection gender guard with auto-clear & strict Women/Men retry!
    let selected = await trySelectCategoryOnce(false);
    await sleep(350);
    let chosenVal = getControlCurrentValue(triggerEl);
    if (selected && targetGender && chosenVal && isOptionWrongGender(chosenVal, targetGender)) {
      debugLog.push(
        `Category: REJECTED wrong-gender "${chosenVal}" (wanted ${depopDept}) — clearing & retrying strictly`
      );
      await clearCategoryControl();
      selected = await trySelectCategoryOnce(true);
      await sleep(350);
      chosenVal = getControlCurrentValue(triggerEl);
      if (selected && chosenVal && isOptionWrongGender(chosenVal, targetGender)) {
        debugLog.push(
          `Category: still wrong-gender "${chosenVal}" after retry — clearing so user can pick ${depopDept}`
        );
        await clearCategoryControl();
        return false;
      }
    }
    return selected;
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
      /this item has sold|item is sold|product not found|page not found|error\s*404|404\s*(?:not found|error|page)|listing has been deleted/i.test(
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

    const findDepopDeleteButton = () => {
      const allBtns = Array.from(
        document.querySelectorAll('button, [role="button"], a[role="button"]')
      ).filter((el) => isVisible(el) && !el.disabled && !el.closest("#rcc-companion-hud"));

      // 1. Direct aria-label / title / data-testid match (Depop's trash-can icon button on /manage/)
      const byAttr = allBtns.find((el) => {
        const meta = `${el.getAttribute("aria-label") || ""} ${el.getAttribute("title") || ""} ${el.getAttribute("data-testid") || ""} ${el.getAttribute("name") || ""}`.toLowerCase();
        if (!meta.trim() || /copy|cancel|close|like|save|favorite|heart/i.test(meta)) return false;
        return /\b(?:delete|remove|trash)\b/i.test(meta);
      });
      if (byAttr) return byAttr;

      // 2. Sibling icon button right next to "Copy listing" on /products/<slug>/manage/
      const copyBtn = allBtns.find((el) =>
        /^copy\s+listing$/i.test((el.textContent || "").replace(/\s+/g, " ").trim())
      );
      if (copyBtn) {
        const copyRect = copyBtn.getBoundingClientRect();
        let container = copyBtn.parentElement;
        for (let up = 0; up < 3 && container; up++) {
          const siblingIconBtn = Array.from(
            container.querySelectorAll('button, [role="button"]')
          ).find((el) => {
            if (el === copyBtn || el.contains(copyBtn) || copyBtn.contains(el)) return false;
            if (!isVisible(el) || el.disabled || el.closest("#rcc-companion-hud")) return false;
            const t = (el.textContent || "").replace(/\s+/g, " ").trim();
            if (/edit|copy|sell|share|like|save/i.test(t)) return false;
            const r = el.getBoundingClientRect();
            const sameRow = Math.abs((r.top + r.height / 2) - (copyRect.top + copyRect.height / 2)) <= 24;
            const toTheRight = r.left >= copyRect.right - 8;
            return sameRow && toTheRight && (Boolean(el.querySelector("svg")) || /^delete/i.test(t));
          });
          if (siblingIconBtn) return siblingIconBtn;
          container = container.parentElement;
        }
      }

      // 3. Icon-only button positioned directly below the "Edit" button in the right action column
      const editBtn = allBtns.find((el) =>
        /^edit(?:\s+listing|\s+item)?$/i.test((el.textContent || "").replace(/\s+/g, " ").trim())
      );
      if (editBtn) {
        const editRect = editBtn.getBoundingClientRect();
        const belowEditTrash = allBtns.find((el) => {
          if (el === editBtn || el.contains(editBtn)) return false;
          const t = (el.textContent || "").replace(/\s+/g, " ").trim();
          if (t.length > 0 && !/^delete(?:\s+listing|\s+item)?$/i.test(t)) return false;
          if (!el.querySelector("svg") && !/^delete/i.test(t)) return false;
          const r = el.getBoundingClientRect();
          return (
            r.top >= editRect.bottom - 4 &&
            r.top <= editRect.bottom + 90 &&
            r.left >= editRect.left - 12 &&
            r.right <= editRect.right + 12
          );
        });
        if (belowEditTrash) return belowEditTrash;
      }

      // 4. Text button fallback ("Delete", "Delete listing", "Delete product")
      return (
        allBtns.find((el) =>
          /^(?:delete(?:\s+listing|\s+item|\s+product)?|remove\s+listing)$/i.test(
            (el.textContent || "").replace(/\s+/g, " ").trim()
          )
        ) || null
      );
    };

    const isCancelOrDismissButton = (el) => {
      const t = (el.textContent || "").replace(/\s+/g, " ").trim();
      const meta = `${el.getAttribute("aria-label") || ""} ${el.getAttribute("data-testid") || ""}`.toLowerCase();
      return (
        /^(?:cancel|keep(?:\s+listing|\s+item)?|back|close|no|go back|never\s*mind|dismiss)$/i.test(t) ||
        /\b(?:cancel|close|dismiss)\b/i.test(meta)
      );
    };

    const isConfirmDeleteButton = (el) => {
      const t = (el.textContent || "").replace(/\s+/g, " ").trim();
      const meta = `${el.getAttribute("aria-label") || ""} ${el.getAttribute("data-testid") || ""}`.toLowerCase();
      if (isCancelOrDismissButton(el)) return false;
      if (
        /^(?:yes,?\s*)?(?:delete|remove)(?:\s+(?:this\s+)?(?:listing|item|product|it|permanently|forever))?$|^confirm(?:\s+(?:delete|deletion|removal))?$|^yes(?:,?\s*i(?:'|’)?m\s*sure)?$/i.test(
          t
        )
      ) {
        return true;
      }
      if (/\b(?:confirm[-_]?delete|delete[-_]?confirm|confirm[-_]?remove|delete[-_]?product[-_]?confirm)\b/i.test(meta)) {
        return true;
      }
      return false;
    };

    const findDepopConfirmButton = (delBtn, beforeVisibleButtons) => {
      // 1. Search ALL visible modal/dialog/portal containers (never stop at a hidden first [role="dialog"]!)
      const visibleModals = Array.from(
        document.querySelectorAll(
          '[role="dialog"], [role="alertdialog"], [aria-modal="true"], [data-testid*="modal" i], [data-testid*="dialog" i], [class*="Modal" i], [class*="Dialog" i]'
        )
      ).filter((m) => isVisible(m) && !m.closest("#rcc-companion-hud"));

      const modalMatches = [];
      for (const modal of visibleModals) {
        const modalBtns = Array.from(modal.querySelectorAll('button, [role="button"]')).filter(
          (el) => el !== delBtn && isVisible(el) && !el.disabled && !el.closest("#rcc-companion-hud")
        );
        const directHits = modalBtns.filter((el) => isConfirmDeleteButton(el));
        if (directHits.length > 0) {
          modalMatches.push(...directHits);
          continue;
        }
        // Context fallback: if this visible modal explicitly asks to confirm deleting/removing the listing,
        // pick the non-cancel action button (e.g. a 2-button Cancel / Destructive dialog with custom wording)
        const modalText = (modal.innerText || "").replace(/\s+/g, " ").trim();
        if (/(?:delete|remove).*(?:listing|item|product|permanently|sure)|are you sure/i.test(modalText)) {
          const actionBtns = modalBtns.filter((el) => {
            if (isCancelOrDismissButton(el)) return false;
            const t = (el.textContent || "").replace(/\s+/g, " ").trim();
            // Skip icon-only top-right X close buttons
            return t.length > 0 && !/^[×x✕✖]$/i.test(t);
          });
          if (actionBtns.length === 1) {
            modalMatches.push(actionBtns[0]);
          }
        }
      }
      if (modalMatches.length > 0) {
        // React portals append active modals to the end of document.body — prefer the last match
        return modalMatches[modalMatches.length - 1];
      }

      // 2. Fallback: any NEWLY visible confirm button anywhere in document (catches portals without role="dialog")
      const newlyVisibleConfirm = Array.from(
        document.querySelectorAll('button, [role="button"]')
      ).filter((el) => {
        if (el === delBtn || !isVisible(el) || el.disabled || el.closest("#rcc-companion-hud")) {
          return false;
        }
        if (beforeVisibleButtons.has(el)) return false;
        return isConfirmDeleteButton(el);
      });
      if (newlyVisibleConfirm.length > 0) {
        return newlyVisibleConfirm[newlyVisibleConfirm.length - 1];
      }

      return null;
    };

    const robustClick = async (el) => {
      el.scrollIntoView({ block: "center" });
      await sleep(160);
      try {
        el.focus({ preventScroll: true });
      } catch {
        // ignore
      }
      const rect = el.getBoundingClientRect();
      const cx = Math.round(rect.left + rect.width / 2);
      const cy = Math.round(rect.top + rect.height / 2);
      const mouseOpts = { bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy };
      try {
        el.dispatchEvent(new PointerEvent("pointerdown", { ...mouseOpts, pointerId: 1, isPrimary: true }));
        el.dispatchEvent(new MouseEvent("mousedown", mouseOpts));
        el.dispatchEvent(new PointerEvent("pointerup", { ...mouseOpts, pointerId: 1, isPrimary: true }));
        el.dispatchEvent(new MouseEvent("mouseup", mouseOpts));
      } catch {
        // ignore
      }
      el.click();
    };

    const clickDeleteAndConfirm = async () => {
      const delBtn = findDepopDeleteButton();
      if (!delBtn) return false;

      const beforeUrl = window.location.href;
      const slugNow = extractDepopSlugFromUrl(beforeUrl);
      // Only snapshot buttons that were ALREADY VISIBLE before clicking Delete
      // (pre-mounted hidden modals become visible on click and MUST be detected as new!)
      const beforeVisibleButtons = new Set(
        Array.from(document.querySelectorAll('button, [role="button"]')).filter((el) => isVisible(el))
      );

      // Register background navigation watcher BEFORE clicking delete/confirm in case Depop does a full redirect
      try {
        await chrome.runtime.sendMessage({
          type: "RCC_WATCH_DELIST_SUCCESS",
          jobId: job.id,
          marketplace: "depop",
          listingId: slugNow || "",
          autoPilot: Boolean(job.autoPilot),
        });
      } catch {
        // ignore
      }

      await robustClick(delBtn);
      await sleep(700);

      // Wait up to 5s for Depop's confirmation modal ("Delete" / "Delete listing" / "Yes, delete" / "Confirm")
      let clickedConfirm = false;
      for (let tick = 0; tick < 10; tick++) {
        const confirmBtn = findDepopConfirmButton(delBtn, beforeVisibleButtons);
        if (confirmBtn) {
          await robustClick(confirmBtn);
          clickedConfirm = true;
          await sleep(1600);
          break;
        }
        if (window.location.href !== beforeUrl) break;
        await sleep(450);
      }

      // STRICT POST-DELETE VERIFICATION (up to 7s) — NEVER return true without real proof!
      let verifiedGone = false;
      for (let w = 0; w < 14; w++) {
        const curUrl = window.location.href;
        const nowText = (document.body?.innerText || "").toLowerCase();
        const leftListingUrl =
          curUrl !== beforeUrl && (!slugNow || !curUrl.includes(slugNow));
        const hasDeletedBanner =
          /listing.*deleted|product.*deleted|item.*deleted|product not found|page not found|error\s*404|404\s*(?:not found|error|page)/i.test(
            nowText
          ) && !findDepopDeleteButton();
        if (leftListingUrl || hasDeletedBanner) {
          verifiedGone = true;
          break;
        }

        // Only check via same-origin fetch(/products/<slug>/) if we actually clicked confirm,
        // and ONLY trust HTTP 404/410 (never a 200-OK HTML regex that can match related sold items!)
        if (clickedConfirm && slugNow && (w === 4 || w === 9 || w === 13)) {
          try {
            const checkRes = await fetch(`https://www.depop.com/products/${slugNow}/`, {
              credentials: "include",
              cache: "no-store",
            });
            if (checkRes.status === 404 || checkRes.status === 410) {
              verifiedGone = true;
              break;
            }
          } catch {
            // keep waiting
          }
        }
        await sleep(500);
      }

      if (verifiedGone) {
        try {
          await chrome.runtime.sendMessage({ type: "RCC_CLEAR_DELIST_WATCH" });
        } catch {
          // ignore
        }
        return true;
      }

      // Unverified: clear watch so it never falsely auto-completes later, and escalate to manual confirm!
      try {
        await chrome.runtime.sendMessage({ type: "RCC_CLEAR_DELIST_WATCH" });
      } catch {
        // ignore
      }
      if (!clickedConfirm) {
        console.warn("[RCC Depop] Delete button clicked but confirmation modal was not found/confirmed.");
      } else {
        console.warn("[RCC Depop] Confirmation clicked but listing could not be verified deleted.");
      }
      return false;
    };

    // Wait up to 4s for Depop's /manage/ buttons (Edit / Copy listing / Trash icon) to render
    const slug = extractDepopSlugFromUrl(window.location.href);
    for (let w = 0; w < 8; w++) {
      if (findDepopDeleteButton()) break;
      await sleep(500);
    }

    // 1. Try clicking the Delete (trash can) button RIGHT HERE on /products/<slug>/manage/ FIRST!
    if (await clickDeleteAndConfirm()) {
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

    // 2. If we're on a non-manage public product URL (/products/<slug>/), go to /manage/ (NOT /edit/)
    if (slug && !window.location.pathname.includes("/manage") && !window.location.pathname.includes("/edit/")) {
      window.location.href = `https://www.depop.com/products/${slug}/manage/`;
      await sleep(2500);
      if (await clickDeleteAndConfirm()) {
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
    }

    // 3. Fallback: scroll to bottom and try Delete text or Mark as sold
    window.scrollTo(0, document.body.scrollHeight);
    await sleep(600);
    if (await clickDeleteAndConfirm()) {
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

    const soldClicked = await clickButtonByText([/^mark as sold$/i], helpers);
    if (soldClicked) {
      await sleep(700);
      await clickButtonByText([/^confirm$/i, /^yes(?:,?\s*mark as sold)?$/i, /^mark as sold$/i], helpers);
      let verifiedSold = false;
      for (let w = 0; w < 8; w++) {
        await sleep(500);
        const nowText = (document.body?.innerText || "").toLowerCase();
        const stillHasMarkAsSold = Array.from(
          document.querySelectorAll('button, [role="button"]')
        ).some(
          (el) =>
            isVisible(el) &&
            !el.disabled &&
            !el.closest("#rcc-companion-hud") &&
            /^mark as sold$/i.test((el.textContent || "").replace(/\s+/g, " ").trim())
        );
        if (
          !stillHasMarkAsSold &&
          /mark as unsold|this item has sold|item is sold|marked as sold|\bsold\b/i.test(nowText)
        ) {
          verifiedSold = true;
          break;
        }
      }
      if (verifiedSold) {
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
    }

    const pauseMsg =
      "Could not auto-click Delete or Mark as sold on Depop — delete it on this tab, then click Mark Delisted.";
    await chrome.runtime.sendMessage({
      type: "RCC_JOB_STATUS_UPDATE",
      jobId: job.id,
      status: "needs_user_confirm",
      extra: { errorMessage: pauseMsg },
    });
    const itemTitleLabel = String(
      payload.title || payload.mappedTitle || job.item_title || ""
    ).trim();
    showRccHud({
      title: `Confirm Depop Delist${itemTitleLabel ? `: ${itemTitleLabel.slice(0, 48)}` : ` (${payload.sku || job.item_sku || "SKU"})`}`,
      message: `${itemTitleLabel ? `Item: "${itemTitleLabel}" (SKU: ${payload.sku || job.item_sku || "—"}) — ` : ""}${pauseMsg}`,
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
        // NON-DESTRUCTIVE IN-PLACE COVER PHOTO UPDATE (NEVER TOUCHES DELIST)
        if (payload.operation === "update_cover_photo") {
          const heroUrl = String(payload.newHeroImageUrl || "").trim();
          if (!heroUrl) {
            throw new Error("Missing newHeroImageUrl in Depop cover photo update job.");
          }
          showRccHud({
            title: `Updating Depop Cover Photo (${payload.sku || job.item_sku || "SKU"})`,
            message: "Uploading Ghost Mannequin photo to Depop edit form (no delist)...",
            tone: "info",
          });

          const getDepopPhotoImgs = () =>
            Array.from(document.querySelectorAll("img")).filter((img) => {
              const src = (img.currentSrc || img.getAttribute("src") || "").toLowerCase();
              if (!src || /avatar|logo|icon|badge/i.test(src)) return false;
              const r = img.getBoundingClientRect();
              return r.top >= 100 && r.top <= 850 && r.width >= 55 && r.height >= 55;
            });

          let fileInput = await waitForSelector(
            ['input[type="file"][accept*="image" i]', 'input[type="file"]'],
            4000
          );

          // Depop hides <input type="file"> when all 8/8 photo slots are already full!
          // Click the exact TOP-RIGHT X button on the old Cover photo (#1) (avoiding the bottom-right crop button!)
          // so Depop frees 1 slot and mounts <input type="file">.
          if (!fileInput) {
            const imgs = getDepopPhotoImgs();
            const firstPhotoRect = imgs[0]?.getBoundingClientRect() || null;
            const allBtns = Array.from(
              document.querySelectorAll('button, [role="button"]')
            ).filter((btn) => {
              const r = btn.getBoundingClientRect();
              return r.width > 0 && r.height > 0 && r.width <= 44 && r.height <= 44;
            });

            let deleteBtn = null;
            if (firstPhotoRect) {
              // Top-right X button sits near (firstPhotoRect.right, firstPhotoRect.top), NOT bottom-right (crop)!
              deleteBtn =
                allBtns.find((btn) => {
                  const r = btn.getBoundingClientRect();
                  const cx = r.left + r.width / 2;
                  const cy = r.top + r.height / 2;
                  const nearRight = Math.abs(cx - firstPhotoRect.right) <= 32;
                  const nearTop = Math.abs(cy - firstPhotoRect.top) <= 32;
                  return nearRight && nearTop;
                }) || null;
            }
            if (!deleteBtn) {
              deleteBtn = allBtns.find((btn) => {
                const aria = `${btn.getAttribute("aria-label") || ""} ${btn.getAttribute("data-testid") || ""}`.toLowerCase();
                return /remove|delete|close/i.test(aria) && !/crop|edit|rotate/i.test(aria);
              });
            }

            if (deleteBtn) {
              deleteBtn.click();
              await sleep(1000);
              fileInput = await waitForSelector(
                ['input[type="file"][accept*="image" i]', 'input[type="file"]'],
                7000
              );
            }
          }

          if (!fileInput) {
            throw new Error(
              "Could not find Depop photo upload input (if 8/8 photos are full, remove 1 photo and retry)."
            );
          }

          const imgCountBeforeUpload = getDepopPhotoImgs().length;
          const uploaded = await injectImageBlobs(fileInput, [heroUrl], 1, {
            squarePad: true,
          });
          if (uploaded < 1) {
            throw new Error("Failed to inject Ghost Mannequin photo into Depop.");
          }

          // Wait up to 8s for Depop to finish uploading & rendering the new photo thumbnail in the grid
          const uploadWaitStart = Date.now();
          while (Date.now() - uploadWaitStart < 8000) {
            if (getDepopPhotoImgs().length > imgCountBeforeUpload) {
              await sleep(800);
              break;
            }
            await sleep(400);
          }

          const promoted = window.__rccHelpers.promoteLastPhotoToCover
            ? await window.__rccHelpers.promoteLastPhotoToCover(getDepopPhotoImgs)
            : false;

          let savedInPlace = false;
          if (promoted) {
            window.scrollTo(0, document.body.scrollHeight);
            await sleep(400);
            const saveBtn =
              Array.from(document.querySelectorAll("button")).find(
                (b) =>
                  /^(save|save changes|update|post)$/i.test(
                    (b.innerText || b.textContent || "").trim()
                  ) && b.offsetParent !== null
              ) || document.querySelector('button[type="submit"]');
            if (saveBtn) {
              saveBtn.scrollIntoView({ block: "center" });
              await sleep(200);
              saveBtn.click();
              const waitStart = Date.now();
              while (Date.now() - waitStart < 12000) {
                await sleep(500);
                if (!window.location.pathname.includes("/products/edit")) {
                  savedInPlace = true;
                  break;
                }
              }
            }
          }

          if (savedInPlace) {
            await chrome.runtime.sendMessage({
              type: "RCC_JOB_STATUS_UPDATE",
              jobId: job.id,
              status: "completed",
              extra: { marketplace: "depop" },
            });
            showRccHud({
              title: `Depop Cover Updated (${payload.sku || job.item_sku || "SKU"})`,
              message: "Ghost Mannequin cover photo moved to Slot #1 and saved!",
              tone: "success",
            });
            sendResponse({ ok: true, uploadedCover: true, savedInPlace: true });
            return;
          }

          await chrome.runtime.sendMessage({
            type: "RCC_JOB_STATUS_UPDATE",
            jobId: job.id,
            status: "needs_user_confirm",
            extra: {
              errorMessage:
                "Ghost Mannequin photo uploaded to Depop — drag it to Slot #1 and click Save.",
            },
          });
          showRccHud({
            title: `Depop Cover Ready (${payload.sku || job.item_sku || "SKU"})`,
            message:
              "Ghost Mannequin photo uploaded! Drag it to Slot #1 & click Save (auto-completes on save).",
            tone: "confirm",
            actionLabel: "Mark Updated",
            onAction: async () => {
              await chrome.runtime.sendMessage({
                type: "RCC_JOB_STATUS_UPDATE",
                jobId: job.id,
                status: "completed",
                extra: { marketplace: "depop" },
              });
              showRccHud({
                title: "Depop Cover Synced",
                message: "Marked completed in Command Center.",
                tone: "success",
              });
            },
          });

          const savePoll = window.setInterval(async () => {
            if (!window.location.pathname.includes("/products/edit")) {
              window.clearInterval(savePoll);
              try {
                await chrome.runtime.sendMessage({
                  type: "RCC_JOB_STATUS_UPDATE",
                  jobId: job.id,
                  status: "completed",
                  extra: { marketplace: "depop" },
                });
              } catch {
                // ignore
              }
            }
          }, 1200);
          window.setTimeout(() => window.clearInterval(savePoll), 180000);

          sendResponse({ ok: true, uploadedCover: true });
          return;
        }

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

        // 2. Description (Depop has no separate title field — headline is first line of description, Custom SKU appended cleanly)
        const customSku = String(payload.sku || job.item_sku || "").trim();
        const descText = buildDepopDescription(payload, customSku);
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
          debugLog.push(`Description filled (${descText.length} chars${customSku ? `, SKU: ${customSku}` : ""})`);
          await sleep(300);
        } else {
          debugLog.push("Description textarea not found");
        }

        // 2.5 Native Depop SKU field (if present on /products/create — Depop supports up to 50 chars)
        let depopNativeSkuInput = null;
        if (customSku) {
          const skuFound = findControlByLabel(
            [/^(?:custom\s+|item\s+)?sku(?:\s*\(optional\))?$/i],
            [
              'input[name*="sku" i]',
              'input[id*="sku" i]',
              'input[data-testid*="sku" i]',
              'input[placeholder*="sku" i]',
              'input[aria-label*="sku" i]',
            ]
          );
          if (skuFound?.triggerEl && skuFound.triggerEl.tagName === "INPUT" && !skuFound.triggerEl.disabled) {
            depopNativeSkuInput = skuFound.triggerEl;
            const depopSafeSku = customSku
              .replace(/\//g, "-")
              .replace(/\s+/g, " ")
              .trim()
              .slice(0, 50);
            depopNativeSkuInput.scrollIntoView({ block: "center" });
            await sleep(120);
            setNativeValue(depopNativeSkuInput, depopSafeSku);
            debugLog.push(`Native Depop SKU filled: "${depopSafeSku}"`);
            await sleep(250);
          }
        }

        // 3. Category: strict gender-enforced selection (never puts Women's items into Men/Menswear!)
        const sc = payload.structuredCategory || {};
        const targetGender = detectTargetDepopGender(payload);
        let categorySelected = await selectDepopCategory(payload, helpers, debugLog);
        if (categorySelected) {
          await sleep(700);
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
          `${payload.mappedTitle || ""} ${sc.category || ""} ${sc.subcategory || ""}`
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

        // 8.5 Quantity (for multi-quantity items: fill Depop's Quantity field instead of leaving at 1)
        const targetQty = Math.min(
          999,
          Math.max(1, Math.floor(Number(payload.quantity || payload.quantityAvailable || 1) || 1))
        );
        if (targetQty > 1) {
          const qtyFound = findControlByLabel([/^quantity$/i, /^qty$/i], [
            'input[name="quantity"]',
            'input[name="qty"]',
            'input[data-testid*="quantity" i]',
            'input[aria-label*="quantity" i]',
            'input[placeholder*="quantity" i]',
            'select[name="quantity"]',
            'select[data-testid*="quantity" i]',
            'button[aria-label*="quantity" i]',
          ]);
          const qtyEl = qtyFound?.triggerEl || null;
          if (qtyEl) {
            qtyEl.scrollIntoView({ block: "center" });
            await sleep(150);
            const tag = qtyEl.tagName.toLowerCase();
            if (tag === "input") {
              setNativeValue(qtyEl, String(targetQty));
              debugLog.push(`Quantity set: ${targetQty}`);
              await sleep(250);
            } else if (tag === "select") {
              const opts = Array.from(qtyEl.options || []);
              const exact = opts.find((o) => String(o.value).trim() === String(targetQty) || String(o.textContent).trim() === String(targetQty));
              if (exact) {
                qtyEl.value = exact.value;
                qtyEl.dispatchEvent(new Event("change", { bubbles: true }));
                debugLog.push(`Quantity selected: ${targetQty}`);
              } else {
                debugLog.push(`Quantity select missing option ${targetQty}`);
              }
              await sleep(250);
            } else {
              // Custom dropdown
              const okQty = await selectDepopDropdown(
                {
                  labelPatterns: [/^quantity$/i, /^qty$/i],
                  directSelectors: [
                    'button[aria-label*="quantity" i]',
                    '[data-testid*="quantity" i] button',
                  ],
                  candidates: [String(targetQty)],
                  allowTypeFilter: true,
                  fieldLabel: "Quantity",
                },
                helpers,
                debugLog
              );
              if (!okQty) {
                debugLog.push(`Quantity dropdown could not select ${targetQty}`);
              }
            }
          } else {
            // Fallback: check if Depop rendered a + / - quantity stepper button
            const plusBtn = Array.from(document.querySelectorAll('button, [role="button"]')).find(
              (b) =>
                isVisible(b) &&
                /increase\s*quantity|add\s*quantity|\bquantity\b.*\+/i.test(
                  `${b.getAttribute("aria-label") || ""} ${b.getAttribute("data-testid") || ""}`
                )
            );
            if (plusBtn) {
              plusBtn.scrollIntoView({ block: "center" });
              await sleep(150);
              const clicks = Math.min(targetQty - 1, 50);
              for (let c = 0; c < clicks; c++) {
                clickElementRobust(plusBtn);
                await sleep(60);
              }
              debugLog.push(`Quantity stepper clicked +${clicks} (target ${targetQty})`);
            } else {
              debugLog.push(`Quantity (${targetQty}): control not found`);
            }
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

        // 8.9 Pre-publish Category Gender Guard: never post a Women's item under Men/Menswear (or vice versa)
        let genderMismatchError = "";
        if (targetGender) {
          const readCategoryText = () => {
            const c = findControlByLabel(
              [/^category$/i],
              [
                '[data-testid*="category" i] input',
                '[data-testid*="category" i] button',
                'input[name*="category" i]',
                'select[name*="category" i]',
                'button[aria-label*="category" i]',
                'input[placeholder*="category" i]',
              ]
            );
            return c?.triggerEl ? getControlCurrentValue(c.triggerEl) : "";
          };
          let curCatText = readCategoryText();
          if (curCatText && isOptionWrongGender(curCatText, targetGender)) {
            debugLog.push(
              `Category gender mismatch detected ("${curCatText}" vs expected ${targetGender}) — retrying Category`
            );
            await selectDepopCategory(payload, helpers, debugLog);
            await sleep(500);
            curCatText = readCategoryText();
          }
          if (curCatText && isOptionWrongGender(curCatText, targetGender)) {
            genderMismatchError = `Blocked auto-post: Category "${curCatText}" does not match expected ${targetGender.toUpperCase()} department.`;
            debugLog.push(genderMismatchError);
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

        window.scrollTo(0, document.body.scrollHeight);
        await sleep(700);
        const postBtn = !genderMismatchError
          ? Array.from(
              document.querySelectorAll('button, [role="button"]')
            ).find((el) => {
              if (!isVisible(el) || el.disabled) return false;
              const txt = (el.textContent || "").replace(/\s+/g, " ").trim();
              return /^(?:post listing|post item|list item|post|publish)$/i.test(txt);
            })
          : null;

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
          debugLog.push(
            genderMismatchError || "Post listing button not found or disabled"
          );
        }

        // Check for visible validation errors if still on /products/create
        let errEl = Array.from(
          document.querySelectorAll('[role="alert"], [data-testid*="error" i], p[class*="error" i], span[class*="error" i]')
        ).find((el) => isVisible(el) && (el.textContent || "").trim().length >= 4);
        let validationError =
          genderMismatchError ||
          (errEl ? (errEl.textContent || "").trim().slice(0, 140) : "");

        // If Depop's native SKU field rejected special characters or a duplicate SKU, sanitize & retry once
        // (the full exact Custom SKU is already preserved in the listing Description)
        if (!genderMismatchError && depopNativeSkuInput && /\bsku\b/i.test(validationError)) {
          const isDupSku = /already|unique|exist|used|duplicate/i.test(validationError);
          let fallbackNativeSku = customSku
            .replace(/[^a-zA-Z0-9-]+/g, "-")
            .replace(/-+/g, "-")
            .replace(/^-|-$/g, "");
          if (isDupSku) {
            const suf = `-${Date.now().toString(36).slice(-3).toUpperCase()}`;
            fallbackNativeSku = `${fallbackNativeSku.slice(0, 50 - suf.length)}${suf}`;
          } else {
            fallbackNativeSku = fallbackNativeSku.slice(0, 50);
          }
          depopNativeSkuInput.scrollIntoView({ block: "center" });
          await sleep(140);
          setNativeValue(depopNativeSkuInput, fallbackNativeSku);
          debugLog.push(`Native SKU retry with sanitized "${fallbackNativeSku}"`);
          await sleep(400);
          const retryPostBtn = Array.from(
            document.querySelectorAll('button, [role="button"]')
          ).find((el) => {
            if (!isVisible(el) || el.disabled) return false;
            const txt = (el.textContent || "").replace(/\s+/g, " ").trim();
            return /^(?:post listing|post item|list item|post|publish)$/i.test(txt);
          });
          if (retryPostBtn) {
            retryPostBtn.scrollIntoView({ block: "center" });
            await sleep(160);
            retryPostBtn.click();
            for (let wait = 0; wait < 20; wait++) {
              await sleep(500);
              const pub = detectDepopPublished();
              if (pub) {
                await markPublishedNow(pub);
                sendResponse({ ok: true });
                return;
              }
            }
          }
          errEl = Array.from(
            document.querySelectorAll('[role="alert"], [data-testid*="error" i], p[class*="error" i], span[class*="error" i]')
          ).find((el) => isVisible(el) && (el.textContent || "").trim().length >= 4);
          validationError = errEl ? (errEl.textContent || "").trim().slice(0, 140) : "";
        }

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
            const txt = `Depop v1.1.83 Debug:\n${debugLog.join("\n")}${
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
