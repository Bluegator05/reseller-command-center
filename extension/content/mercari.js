/**
 * Mercari DOM Auto-Filler Content Script (v0.9.8)
 * Targets https://www.mercari.com/sell/
 * Fills up to 12 photos, Title (<=80), Description (<=1000), Brand (or "No brand / Not sure"),
 * multi-line Condition card (New / Like new / Good / Fair / Poor), Price (whole dollars),
 * disables Mercari Smart pricing (prevents the "$9 floor price" validation error),
 * and auto-clicks the purple "List" button + syncs live URL back to Command Center!
 */
(function initMercariAgent() {
  function norm(s) {
    return String(s || "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .trim();
  }

  function mapToMercariCondition(raw) {
    const c = norm(raw);
    if (/\b(new with tags|nwt|brand new|sealed|unopened)\b/.test(c) || c === "new") {
      return "new";
    }
    if (/\b(like new|nwot|new without tags|mint|excellent)\b/.test(c)) {
      return "like new";
    }
    if (/\b(poor|parts|broken|damaged)\b/.test(c)) {
      return "poor";
    }
    if (/\b(fair|acceptable|worn)\b/.test(c)) {
      return "fair";
    }
    return "good";
  }

  /**
   * Selects a Brand on Mercari, or clicks Mercari's "No brand / Not sure" pill
   * (unbranded) whenever no brand is provided or Mercari doesn't recognize the brand.
   */
  async function selectMercariBrand(rawBrand, helpers, debugLog, forceUnbranded = false) {
    const { waitForSelector, setNativeValue, sleep, clickMatchingOption } = helpers;

    const findBrandInput = () =>
      document.querySelector(
        'input[data-testid="Brand"], input[placeholder*="brand" i], input[aria-label*="brand" i], input[name="brand"]'
      );

    const clickBrandPill = async (patterns) => {
      const candidates = Array.from(
        document.querySelectorAll('button, [role="button"], [role="option"], li')
      );
      for (const pat of patterns) {
        const hit = candidates.find((el) => {
          if (el.closest("#rcc-companion-hud") || el.disabled) return false;
          const r = el.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) return false;
          const txt = (el.textContent || "").trim();
          return pat.test(txt);
        });
        if (hit) {
          hit.scrollIntoView({ block: "center" });
          await sleep(150);
          hit.click();
          await sleep(350);
          return (hit.textContent || "").trim();
        }
      }
      return null;
    };

    const brandInput =
      findBrandInput() ||
      (await waitForSelector(
        [
          'input[data-testid="Brand"]',
          'input[placeholder*="brand" i]',
          'input[aria-label*="brand" i]',
          'input[name="brand"]',
        ],
        1500
      ));

    // Already has a non-empty brand value and we're not forcing unbranded
    if (!forceUnbranded && brandInput && brandInput.value && brandInput.value.trim().length > 0) {
      debugLog.push(`Brand: already filled ("${brandInput.value.trim()}")`);
      return true;
    }

    const cleaned = String(rawBrand || "").trim();
    const isUnbrandedLike =
      forceUnbranded ||
      !cleaned ||
      /^(unbranded|none|n\/a|na|unknown|does not apply|generic|no brand|not sure|other)$/i.test(
        cleaned
      );

    // 1. Try matching real brand first (via Suggested brands pill or autocomplete input)
    if (!isUnbrandedLike && brandInput) {
      const escaped = cleaned.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const pillHit = await clickBrandPill([new RegExp(`^${escaped}$`, "i")]);
      if (pillHit) {
        debugLog.push(`Brand: clicked suggested pill "${pillHit}"`);
        return true;
      }

      brandInput.scrollIntoView({ block: "center" });
      brandInput.focus();
      brandInput.click();
      setNativeValue(brandInput, cleaned);
      await sleep(550);
      const picked = await clickMatchingOption(cleaned, 1400);
      await sleep(300);
      if (picked) {
        debugLog.push(`Brand: selected "${cleaned}" from dropdown`);
        return true;
      }
      // Clear unrecognized text so Mercari shows "No brand / Not sure" cleanly
      setNativeValue(brandInput, "");
      await sleep(250);
    }

    // 2. Fall back to Mercari's official "No brand / Not sure" pill (unbranded)
    const noBrandPill = await clickBrandPill([
      /^no brand\s*\/\s*not sure$/i,
      /^no brand$/i,
      /^unbranded$/i,
    ]);
    if (noBrandPill) {
      debugLog.push(`Brand: selected "${noBrandPill}"`);
      return true;
    }

    // 3. If the pill wasn't visible, open the Brand input and pick "No brand / Not sure" or "Unbranded"
    const input2 = findBrandInput();
    if (input2) {
      input2.scrollIntoView({ block: "center" });
      input2.focus();
      input2.click();
      await sleep(350);
      const fromOpen = await clickBrandPill([
        /^no brand\s*\/\s*not sure$/i,
        /^no brand$/i,
        /^unbranded$/i,
      ]);
      if (fromOpen) {
        debugLog.push(`Brand: selected "${fromOpen}" from dropdown`);
        return true;
      }
      setNativeValue(input2, "Unbranded");
      await sleep(450);
      const pickedUnbranded =
        (await clickBrandPill([/^no brand\s*\/\s*not sure$/i, /^unbranded$/i])) ||
        (await clickMatchingOption("Unbranded", 1200));
      if (pickedUnbranded) {
        debugLog.push("Brand: selected Unbranded via search");
        return true;
      }
    }

    debugLog.push("Brand: unable to select brand/unbranded");
    return false;
  }

  /**
   * Turns OFF Mercari's "Smart pricing" ("Adjusts price automatically" -> ON button)
   * so Mercari never throws "The floor price needs to be more than $9." on items <= $12
   * and doesn't silently slash prices out of sync with Command Center.
   */
  async function disableMercariSmartPricing(sleep, debugLog) {
    // 1. Direct testid / input selectors if present
    const directSelectors = [
      'button[data-testid="SmartPricingToggle"]',
      'button[data-testid="SmartPricingButton"]',
      '[data-testid="SmartPricing"] button',
      '[data-testid*="SmartPricing"] button',
      'input[name="smartPricing"]',
      'input[name="autoDrop"]',
    ];
    for (const sel of directSelectors) {
      const el = document.querySelector(sel);
      if (!el) continue;
      const txt = (el.textContent || "").trim();
      const isOn =
        (el.tagName === "INPUT" && el.checked) ||
        el.getAttribute("aria-pressed") === "true" ||
        el.getAttribute("aria-checked") === "true" ||
        /^on$/i.test(txt);
      if (isOn) {
        el.scrollIntoView({ block: "center" });
        await sleep(150);
        el.click();
        await sleep(350);
        debugLog.push(`SmartPricing: turned OFF via ${sel}`);
        return true;
      }
      if (/^off$/i.test(txt) || (el.tagName === "INPUT" && !el.checked)) {
        debugLog.push("SmartPricing: already OFF");
        return true;
      }
    }

    // 2. Locate "Adjusts price automatically" row and click its "ON" button
    const anchor = Array.from(
      document.querySelectorAll("div, section, p, span, h3, h4, label")
    ).find((el) => {
      if (el.closest("#rcc-companion-hud")) return false;
      const txt = (el.textContent || "").trim();
      return /^adjusts price automatically$/i.test(txt);
    });

    if (anchor) {
      let container = anchor.parentElement;
      for (let depth = 0; depth < 6 && container; depth++) {
        const toggleBtn = Array.from(
          container.querySelectorAll(
            'button, [role="switch"], [role="button"], input[type="checkbox"]'
          )
        ).find((b) => {
          const r = b.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) return false;
          const t = (b.textContent || "").trim();
          return (
            /^on$/i.test(t) ||
            (b.tagName === "INPUT" && b.checked) ||
            b.getAttribute("aria-checked") === "true" ||
            b.getAttribute("aria-pressed") === "true"
          );
        });
        if (toggleBtn) {
          toggleBtn.scrollIntoView({ block: "center" });
          await sleep(150);
          toggleBtn.click();
          await sleep(350);
          debugLog.push(`SmartPricing: clicked "${(toggleBtn.textContent || "ON").trim()}" -> OFF`);
          return true;
        }
        const offBtn = Array.from(container.querySelectorAll("button")).find((b) =>
          /^off$/i.test((b.textContent || "").trim())
        );
        if (offBtn) {
          debugLog.push("SmartPricing: already OFF");
          return true;
        }
        container = container.parentElement;
      }
    }

    // 3. Fallback: any visible button with exact text "ON" inside a Smart pricing section
    const onBtns = Array.from(document.querySelectorAll("button")).filter((b) => {
      if (b.closest("#rcc-companion-hud")) return false;
      const r = b.getBoundingClientRect();
      return r.width > 20 && r.height > 20 && /^on$/i.test((b.textContent || "").trim());
    });
    for (const btn of onBtns) {
      let p = btn.parentElement;
      for (let d = 0; d < 6 && p; d++) {
        if (/smart pricing|adjusts price automatically/i.test(p.textContent || "")) {
          btn.scrollIntoView({ block: "center" });
          await sleep(150);
          btn.click();
          await sleep(350);
          debugLog.push("SmartPricing: clicked ON via section scan -> OFF");
          return true;
        }
        p = p.parentElement;
      }
    }

    debugLog.push("SmartPricing: toggle not found");
    return false;
  }

  /**
   * Ensures a valid non-Priority Mercari prepaid shipping carrier is selected
   * AND strictly enforces "Buyer pays" ("Offer buyers free shipping?" = No) +
   * "Mercari prepaid label" (NEVER "Ship on your own" and NEVER free/seller-paid shipping).
   *
   * Zero-false-positive guarantee:
   * - Never treats document.body as a valid Delivery section.
   * - Never lets the item's own listing Price input masquerade as a shipping rate.
   * - Blocks auto-publish if Buyer pays + non-Priority prepaid carrier cannot be positively verified.
   */
  async function ensureMercariShippingSelected(payload, helpers, debugLog, forceSelect = false) {
    const { setNativeValue, sleep, selectNativeOption } = helpers;

    const hasCarrierError = () =>
      /please select a shipping carrier|select a shipping|choose a shipping|select a delivery/i.test(
        document.body?.innerText || ""
      );

    const containsNonDeliveryFormField = (el) => {
      if (!el || el === document.body || el === document.documentElement) return true;
      return Boolean(
        el.querySelector(
          'input[data-testid="Title"], input[name="name"], textarea[data-testid="Description"], input[data-testid="Price"], input[name="price"], button[data-testid="ListButton"]'
        )
      );
    };

    const isVisibleEl = (el) => {
      if (!el || el.closest?.("#rcc-companion-hud")) return false;
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) return false;
      const cs = window.getComputedStyle(el);
      return cs.display !== "none" && cs.visibility !== "hidden" && cs.opacity !== "0";
    };

    const SHIPPING_SECTION_RE =
      /offer buyers free shipping|buyer pays|i['’]ll pay|seller pays|free shipping|prepaid label|ship on your own|select (?:a )?(?:shipping|carrier|delivery)|choose (?:a )?(?:shipping|carrier|delivery)|delivery method|shipping method|package weight|ship(?:s|ping)?\s+from|usps|ups|fedex/i;

    const isAddressModalEl = (el) => {
      if (!el) return false;
      const txt = (el.innerText || "").replace(/\s+/g, " ");
      return (
        /\bmy addresses\b/i.test(txt) ||
        (/\bdefault address\b/i.test(txt) && /\badd address\b/i.test(txt))
      );
    };

    const dismissMyAddressesModal = async () => {
      const dialogs = Array.from(
        document.querySelectorAll('[role="dialog"], [aria-modal="true"], div')
      ).filter((d) => {
        if (!isVisibleEl(d) || containsNonDeliveryFormField(d)) return false;
        const r = d.getBoundingClientRect();
        if (r.width < 220 || r.height < 160 || r.height > window.innerHeight + 40) return false;
        const isDialog =
          d.getAttribute("role") === "dialog" ||
          d.getAttribute("aria-modal") === "true" ||
          window.getComputedStyle(d).position === "fixed";
        return isDialog && isAddressModalEl(d);
      });
      if (dialogs.length === 0) return false;
      dialogs.sort((a, b) => {
        const ra = a.getBoundingClientRect();
        const rb = b.getBoundingClientRect();
        return ra.width * ra.height - rb.width * rb.height;
      });
      const modal = dialogs[0];
      const closeBtn =
        modal.querySelector(
          'button[aria-label*="close" i], button[data-testid*="Close" i], [role="button"][aria-label*="close" i]'
        ) ||
        Array.from(modal.querySelectorAll('button, [role="button"]')).find((b) => {
          if (!isVisibleEl(b)) return false;
          const t = (b.textContent || "").trim();
          const r = b.getBoundingClientRect();
          return (
            /^[×x✕✖]$/i.test(t) ||
            (t === "" && r.width <= 48 && r.height <= 48 && Boolean(b.querySelector("svg")))
          );
        });
      if (closeBtn) {
        closeBtn.click();
        await sleep(350);
        debugLog.push("Shipping: closed accidental My addresses modal");
        return true;
      }
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true })
      );
      await sleep(300);
      return true;
    };

    // Reads visible text inside scope while replacing native <select> contents with ONLY
    // their currently selected option (so unselected <option>s like "Priority Mail" or
    // "Free shipping" never trigger false positives).
    const getCleanScopeText = (scope) => {
      if (!scope) return "";
      const visibleInputVals = Array.from(
        scope.querySelectorAll('input:not([type="hidden"]):not([type="radio"]):not([type="checkbox"])')
      )
        .filter((inp) => isVisibleEl(inp) && String(inp.value || "").trim())
        .map((inp) => String(inp.value || "").trim())
        .join(" ");
      const selects = Array.from(scope.querySelectorAll("select")).filter((s) => isVisibleEl(s));
      if (selects.length === 0) {
        return `${(scope.innerText || "").replace(/\s+/g, " ").trim()} ${visibleInputVals}`.trim();
      }
      const clone = scope.cloneNode(true);
      const origSelects = Array.from(scope.querySelectorAll("select"));
      const cloneSelects = Array.from(clone.querySelectorAll("select"));
      for (let i = 0; i < cloneSelects.length; i++) {
        const orig = origSelects[i];
        const selText = orig?.selectedOptions?.[0]?.textContent || orig?.value || "";
        const span = document.createElement("span");
        span.textContent = ` ${selText} `;
        cloneSelects[i].replaceWith(span);
      }
      return `${(clone.textContent || "").replace(/\s+/g, " ").trim()} ${visibleInputVals}`.trim();
    };

    const findDeliveryScope = () => {
      // 1. Check any open Delivery / Shipping modal or drawer first (NEVER match "My addresses"!)
      const modalCandidates = Array.from(
        document.querySelectorAll('[role="dialog"], [aria-modal="true"], [data-testid="EditShippingClassModal"], div')
      ).filter((d) => {
        if (!isVisibleEl(d)) return false;
        if (containsNonDeliveryFormField(d)) return false;
        if (isAddressModalEl(d)) return false;
        const r = d.getBoundingClientRect();
        if (r.width < 220 || r.height < 160 || r.height > window.innerHeight + 40) return false;
        const isEditModalTid =
          d.getAttribute("data-testid") === "EditShippingClassModal" ||
          Boolean(d.querySelector?.('[data-testid="EditShippingClassModal"]'));
        const isRoleDialog =
          d.getAttribute("role") === "dialog" ||
          d.getAttribute("aria-modal") === "true" ||
          isEditModalTid;
        if (!isRoleDialog) {
          const cs = window.getComputedStyle(d);
          if (cs.position !== "fixed") return false;
          const z = Number(cs.zIndex || 0);
          if (!Number.isFinite(z) || z < 20) return false;
        }
        const txt = (d.innerText || "").replace(/\s+/g, " ");
        return (
          isEditModalTid ||
          /how heavy will the package be|fit in a shoebox|check out all our shipping rates|offer buyers free shipping|prepaid label|ship on your own|shipping method|delivery method|select (?:a )?(?:shipping|carrier|delivery)|choose (?:a )?(?:shipping|carrier|delivery)|package weight|usps ground|ups ground|fedex ground/i.test(
            txt
          )
        );
      });
      if (modalCandidates.length > 0) {
        modalCandidates.sort((a, b) => {
          const ra = a.getBoundingClientRect();
          const rb = b.getBoundingClientRect();
          return ra.width * ra.height - rb.width * rb.height;
        });
        return { scope: modalCandidates[0], isModal: true, found: true };
      }

      const climbToDeliveryContainer = (anchor) => {
        let best = null;
        let box = anchor;
        for (let up = 0; up < 8 && box && box !== document.body; up++) {
          if (containsNonDeliveryFormField(box)) break;
          const r = box.getBoundingClientRect();
          const txt = (box.innerText || "").replace(/\s+/g, " ");
          if (r.height >= 45 && r.height < 1250 && SHIPPING_SECTION_RE.test(txt)) {
            best = box;
          }
          box = box.parentElement;
        }
        return best;
      };

      // 2. Direct data-testid Delivery/Shipping container
      const testIdEl = Array.from(
        document.querySelectorAll('[data-testid*="Delivery" i], [data-testid*="Shipping" i]')
      ).find((el) => isVisibleEl(el) && !containsNonDeliveryFormField(el));
      if (testIdEl) {
        const container = climbToDeliveryContainer(testIdEl) || testIdEl;
        if (!containsNonDeliveryFormField(container)) {
          return { scope: container, isModal: false, found: true };
        }
      }

      // 3. Heading anchor ("Delivery", "Shipping", "Delivery method", "Shipping method", etc.)
      //    Allow up to 4 children so headings with required "*" spans or info icons still match!
      const heading = Array.from(
        document.querySelectorAll("h1, h2, h3, h4, h5, label, p, span, div")
      ).find((el) => {
        if (!isVisibleEl(el) || el.children.length > 4) return false;
        const r = el.getBoundingClientRect();
        if (r.height > 80) return false;
        const txt = (el.textContent || "").replace(/\s+/g, " ").trim();
        if (!txt || txt.length > 45) return false;
        return /^(?:delivery|shipping)(?:\s*(?:method|options?|& delivery|details|info|information|\*))?$/i.test(
          txt
        );
      });
      if (heading) {
        const container = climbToDeliveryContainer(heading.parentElement || heading);
        if (container) return { scope: container, isModal: false, found: true };
      }

      // 4. Direct content phrase anchor (handles renamed headings)
      const phraseEl = Array.from(
        document.querySelectorAll("label, p, span, div, button, h2, h3, h4")
      ).find((el) => {
        if (!isVisibleEl(el) || el.children.length > 3) return false;
        const txt = (el.textContent || "").replace(/\s+/g, " ").trim();
        if (!txt || txt.length > 130) return false;
        return /offer buyers free shipping|\bship on your own\b|\b(?:mercari\s+)?prepaid\s+label\b|\bdelivery\s+method\b|\bshipping\s+method\b|\bselect\s+(?:a\s+)?(?:shipping|delivery|carrier)\b|\bbuyer\s+pays\b/i.test(
          txt
        );
      });
      if (phraseEl) {
        const container = climbToDeliveryContainer(phraseEl);
        if (container) return { scope: container, isModal: false, found: true };
      }

      return { scope: document.body, isModal: false, found: false };
    };

    const findAssociatedInput = (el) => {
      if (!el) return null;
      if (el.matches?.('input[type="radio"], input[type="checkbox"]')) return el;
      const nested = el.querySelectorAll?.('input[type="radio"], input[type="checkbox"]');
      if (nested && nested.length === 1) return nested[0];
      if (el.tagName === "LABEL" && el.htmlFor) {
        const byFor = document.getElementById(el.htmlFor);
        if (byFor?.matches?.('input[type="radio"], input[type="checkbox"]')) return byFor;
      }
      const closestLabel = el.closest?.("label");
      if (closestLabel) {
        const inLabel = closestLabel.querySelectorAll('input[type="radio"], input[type="checkbox"]');
        if (inLabel.length === 1) return inLabel[0];
      }
      // Walk up to 3 wrapper levels (handles Mercari card layouts where radio input sits in a sibling div)
      let cur = el.parentElement;
      for (let d = 0; d < 3 && cur && cur !== document.body; d++, cur = cur.parentElement) {
        const inputs = cur.querySelectorAll('input[type="radio"], input[type="checkbox"]');
        if (inputs.length === 1) return inputs[0];
        if (inputs.length > 1) break;
      }
      return null;
    };

    const isControlSelected = (el) => {
      if (!el) return false;
      const inp = findAssociatedInput(el);
      if (inp) return Boolean(inp.checked);
      if (
        el.getAttribute?.("aria-checked") === "true" ||
        el.getAttribute?.("aria-pressed") === "true" ||
        el.getAttribute?.("aria-selected") === "true" ||
        el.getAttribute?.("data-selected") === "true" ||
        el.getAttribute?.("data-checked") === "true" ||
        el.getAttribute?.("data-state") === "checked"
      ) {
        return true;
      }
      const nestedChecked = el.querySelector?.(
        '[aria-checked="true"], [aria-pressed="true"], [aria-selected="true"], [data-selected="true"], [data-checked="true"], [data-state="checked"]'
      );
      if (nestedChecked) return true;
      // Check up to 2 ancestor card wrappers if they represent a single radio/option
      let cur = el.parentElement;
      for (let d = 0; d < 2 && cur && cur !== document.body; d++, cur = cur.parentElement) {
        if (
          cur.getAttribute?.("aria-checked") === "true" ||
          cur.getAttribute?.("data-selected") === "true" ||
          cur.getAttribute?.("data-state") === "checked"
        ) {
          return true;
        }
      }
      return false;
    };

    const clickControl = async (el) => {
      if (!el) return;
      const inp = findAssociatedInput(el);
      // If el is a hidden/styled <input>, prefer scrolling & clicking its visible <label> or parent card first
      let visualTarget = el;
      if (el.matches?.('input[type="radio"], input[type="checkbox"]')) {
        const byFor = el.id ? document.querySelector(`label[for="${CSS.escape(el.id)}"]`) : null;
        visualTarget =
          (byFor && isVisibleEl(byFor) ? byFor : null) ||
          el.closest("label") ||
          el.parentElement ||
          el;
      }
      visualTarget.scrollIntoView({ block: "center" });
      await sleep(140);
      visualTarget.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
      visualTarget.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true }));
      visualTarget.click();
      await sleep(160);
      if (inp && !inp.checked) {
        inp.click();
        await sleep(120);
      }
      if (inp && !inp.checked) {
        const proto = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "checked");
        if (proto?.set) proto.set.call(inp, true);
        inp.dispatchEvent(new Event("input", { bubbles: true }));
        inp.dispatchEvent(new Event("change", { bubbles: true }));
      }
      await sleep(550);
    };

    const findSmallestOption = (patterns, scope, rejectRe, minWidth = 36) => {
      const nodes = Array.from(
        (scope || document).querySelectorAll(
          'label, button, [role="radio"], [role="button"], [role="option"], div[tabindex], div, span, p, h2, h3, h4'
        )
      );
      let best = null;
      let bestArea = Infinity;
      for (const el of nodes) {
        if (!isVisibleEl(el) || el.disabled) continue;
        const r = el.getBoundingClientRect();
        if (r.width < minWidth || r.width > 1200 || r.height < 14 || r.height > 260) continue;
        const t = (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim();
        if (!t || t.length > 260) continue;
        if (rejectRe && rejectRe.test(t)) continue;
        if (!patterns.some((p) => p.test(t))) continue;
        const area = r.width * r.height;
        if (area < bestArea) {
          bestArea = area;
          best = el;
        }
      }
      return best;
    };

    const isInsideAddressRow = (el) => {
      let cur = el;
      for (let i = 0; i < 3 && cur && cur !== document.body; i++, cur = cur.parentElement) {
        const t = (cur.innerText || "").replace(/\s+/g, " ").trim();
        if (t.length > 160) break;
        if (/\bships?\s+from\b|\bmy addresses\b|\breturn address\b|\bzip\s*code\b/i.test(t)) {
          return true;
        }
      }
      return false;
    };

    const clickScopedActionButton = async (scope, patterns, rejectRe = /draft|\blist\b/i) => {
      const root = scope && scope !== document.body ? scope : null;
      if (!root) return null;
      const btns = Array.from(root.querySelectorAll('button, [role="button"], a'));
      for (const pat of patterns) {
        const hit = btns.find((el) => {
          if (!isVisibleEl(el) || el.disabled) return false;
          if (isInsideAddressRow(el)) return false;
          const txt = (el.textContent || "").replace(/\s+/g, " ").trim();
          if (!txt || txt.length > 60) return false;
          if (rejectRe && rejectRe.test(txt)) return false;
          return pat.test(txt);
        });
        if (hit) {
          hit.scrollIntoView({ block: "center" });
          await sleep(140);
          hit.click();
          await sleep(550);
          return (hit.textContent || "").replace(/\s+/g, " ").trim();
        }
      }
      return null;
    };

    const captureDeliverySnapshot = (scopeInfo) => {
      const target = scopeInfo?.scope || document.body;
      const rawTxt = getCleanScopeText(target).slice(0, 360);
      const controls = Array.from(
        target.querySelectorAll(
          'button, [role="button"], [role="combobox"], [aria-haspopup], [tabindex="0"], [role="radio"], [role="switch"], input:not([type="hidden"]), select'
        )
      )
        .filter((el) => !el.closest("#rcc-companion-hud"))
        .slice(0, 18)
        .map((el) => {
          const val =
            el.tagName === "SELECT"
              ? el.selectedOptions?.[0]?.textContent || el.value || ""
              : el.tagName === "INPUT" && el.type !== "radio" && el.type !== "checkbox"
                ? el.value || ""
                : "";
          const ph = el.getAttribute?.("placeholder") || "";
          const base = (
            el.textContent ||
            el.getAttribute("aria-label") ||
            el.closest("label")?.textContent ||
            el.getAttribute("name") ||
            el.getAttribute("data-testid") ||
            el.tagName
          )
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, 38);
          const sel = isControlSelected(el) ? "*" : "";
          const extra = val ? `=${String(val).trim().slice(0, 24)}` : ph ? `[ph=${ph.slice(0, 20)}]` : "";
          return `${base || el.tagName}${extra}${sel}`;
        })
        .filter(Boolean);
      return `DeliveryDOM[found=${Boolean(scopeInfo?.found)},modal=${Boolean(scopeInfo?.isModal)},tid=${
        target.getAttribute?.("data-testid") || target.tagName
      }]: "${rawTxt}" | controls=[${controls.join(", ")}]`;
    };

    const findOfferFreeShippingGroup = (scope) => {
      if (!scope) return null;
      const candidates = Array.from(scope.querySelectorAll("div, section, fieldset")).filter((el) => {
        if (!isVisibleEl(el) || containsNonDeliveryFormField(el)) return false;
        const r = el.getBoundingClientRect();
        if (r.height < 36 || r.height > 340) return false;
        const t = (el.innerText || "").replace(/\s+/g, " ");
        return /offer\s+buyers\s+free\s+shipping|who\s+pays\s+(?:for\s+)?shipping/i.test(t);
      });
      if (candidates.length === 0) return null;
      candidates.sort((a, b) => {
        const ra = a.getBoundingClientRect();
        const rb = b.getBoundingClientRect();
        return ra.width * ra.height - rb.width * rb.height;
      });
      return candidates[0];
    };

    const disableFreeShippingControls = async (scope) => {
      let changed = false;
      if (!scope) return false;

      // A. Free Shipping checkbox / switch
      const switches = Array.from(
        scope.querySelectorAll('input[type="checkbox"], [role="switch"]')
      );
      for (const sw of switches) {
        if (sw.closest("#rcc-companion-hud") || sw.disabled) continue;
        const parentText = (
          sw.closest("label, div, section")?.innerText ||
          sw.getAttribute("aria-label") ||
          ""
        )
          .replace(/\s+/g, " ")
          .trim();
        if (!/free\s*shipping|i['’]ll\s*pay|seller\s*pays/i.test(parentText)) continue;
        if (isControlSelected(sw)) {
          await clickControl(sw);
          debugLog.push("Shipping: turned OFF Free Shipping toggle");
          changed = true;
        }
      }

      // B. Mercari's "Offer buyers free shipping?" -> Yes / No radio OR closed dropdown ("Yes (Recommended)")
      const freeGroup = findOfferFreeShippingGroup(scope);
      if (freeGroup) {
        const noOpt = findSmallestOption(
          [/^no\b/i, /\bbuyer\s+pays\b/i],
          freeGroup,
          /\byes\b|i['’]ll pay|seller pays|offer buyers free shipping/i,
          20
        );
        if (noOpt && !isControlSelected(noOpt)) {
          await clickControl(noOpt);
          debugLog.push(
            `Shipping: clicked "${(noOpt.textContent || "No").replace(/\s+/g, " ").trim().slice(0, 30)}" for Offer buyers free shipping`
          );
          changed = true;
        } else if (!noOpt) {
          // Closed custom dropdown (e.g. "Yes (Recommended)" div/combobox/select inside Offer buyers free shipping?)
          const freeSelect = freeGroup.querySelector("select");
          if (freeSelect && isVisibleEl(freeSelect) && !freeSelect.disabled) {
            const cur = (freeSelect.selectedOptions?.[0]?.textContent || "").trim();
            if (/^yes\b|free|seller|i['’]ll pay/i.test(cur)) {
              const noSelOpt = Array.from(freeSelect.options || []).find((o) =>
                /^no\b|buyer pays/i.test((o.textContent || "").trim())
              );
              if (noSelOpt && typeof selectNativeOption === "function") {
                selectNativeOption(freeSelect, noSelOpt.textContent.trim());
                await sleep(450);
                debugLog.push(`Shipping: switched Offer Free Shipping select -> "${noSelOpt.textContent.trim()}"`);
                changed = true;
              }
            }
          } else {
            const comboTrigger = freeGroup.querySelector(
              '[role="combobox"], [aria-haspopup], [role="button"], button'
            );
            const inputTrigger = freeGroup.querySelector(
              'input:not([type="hidden"]):not([type="radio"]):not([type="checkbox"])'
            );
            const yesTrigger = findSmallestOption(
              [/^yes(?:\s*\(recommended\))?$/i, /^yes\b/i],
              freeGroup,
              /offer buyers free shipping|\bno\b/i,
              24
            );

            const findOpenNoOption = (anchorEl) => {
              const anchorRect = anchorEl.getBoundingClientRect();
              const isGoodNoText = (t) => {
                if (!t || t.length > 90) return false;
                if (/brand|not\s+sure|shoebox|offer buyers free shipping|\byes\b/i.test(t)) {
                  return false;
                }
                return /^no(?:\b|$)/i.test(t) || /\bbuyer\s+pays\b/i.test(t);
              };

              // 1. Prefer explicit popup listbox / menu options (MUI / Radix / ARIA portals anywhere in document.body!)
              const portalOptions = Array.from(
                document.querySelectorAll(
                  '[role="listbox"] [role="option"], [role="menu"] [role="menuitem"], [role="option"], [role="menuitem"], ul[role="listbox"] li, [data-testid*="option" i]'
                )
              ).filter((el) => {
                if (!isVisibleEl(el) || el.closest("#rcc-companion-hud")) return false;
                if (el === anchorEl || el.contains(anchorEl)) return false;
                const t = (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim();
                return isGoodNoText(t);
              });
              if (portalOptions.length > 0) {
                portalOptions.sort((a, b) => {
                  const ra = a.getBoundingClientRect();
                  const rb = b.getBoundingClientRect();
                  return ra.width * ra.height - rb.width * rb.height;
                });
                return portalOptions[0];
              }

              // 2. Fallback: visible nearby dropdown item (within 360px vertically of the combobox, never up in Brand!)
              return (
                Array.from(document.querySelectorAll("li, button, div, span, p"))
                  .filter((el) => {
                    if (!isVisibleEl(el) || el.closest("#rcc-companion-hud")) return false;
                    if (el === anchorEl || el.contains(anchorEl) || anchorEl.contains(el)) return false;
                    if (el.closest('[data-testid="EditShippingClassModal"]')) return false;
                    const r = el.getBoundingClientRect();
                    if (r.width < 24 || r.width > 700 || r.height < 16 || r.height > 110) return false;
                    const dy = Math.abs(r.top - anchorRect.bottom);
                    const dyTop = Math.abs(r.bottom - anchorRect.top);
                    if (Math.min(dy, dyTop) > 360) return false;
                    const t = (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim();
                    return isGoodNoText(t);
                  })
                  .sort((a, b) => {
                    const ra = a.getBoundingClientRect();
                    const rb = b.getBoundingClientRect();
                    return ra.width * ra.height - rb.width * rb.height;
                  })[0] || null
              );
            };

            const triggersToTry = [];
            for (const cand of [
              comboTrigger,
              inputTrigger,
              yesTrigger,
              yesTrigger?.parentElement !== freeGroup ? yesTrigger?.parentElement : null,
            ]) {
              if (cand && isVisibleEl(cand) && !triggersToTry.includes(cand)) {
                triggersToTry.push(cand);
              }
            }

            if (triggersToTry.length > 0) {
              let pickedMenuNo = null;
              for (const trig of triggersToTry) {
                trig.scrollIntoView({ block: "center" });
                await sleep(120);
                if (typeof trig.focus === "function") trig.focus();
                trig.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true }));
                trig.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
                trig.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true }));
                trig.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true }));
                trig.click();
                await sleep(450);
                pickedMenuNo = findOpenNoOption(trig);
                if (pickedMenuNo) break;

                // Some MUI/Radix comboboxes open reliably via Space / ArrowDown when focused
                trig.dispatchEvent(
                  new KeyboardEvent("keydown", { key: "ArrowDown", code: "ArrowDown", bubbles: true, cancelable: true })
                );
                await sleep(350);
                pickedMenuNo = findOpenNoOption(trig);
                if (pickedMenuNo) break;
              }

              if (pickedMenuNo) {
                pickedMenuNo.dispatchEvent(
                  new PointerEvent("pointerdown", { bubbles: true, cancelable: true })
                );
                pickedMenuNo.dispatchEvent(
                  new MouseEvent("mousedown", { bubbles: true, cancelable: true })
                );
                pickedMenuNo.dispatchEvent(
                  new PointerEvent("pointerup", { bubbles: true, cancelable: true })
                );
                pickedMenuNo.dispatchEvent(
                  new MouseEvent("mouseup", { bubbles: true, cancelable: true })
                );
                pickedMenuNo.click();
                await sleep(500);
                debugLog.push(
                  `Shipping: switched Offer Free Shipping dropdown -> "${(pickedMenuNo.innerText || pickedMenuNo.textContent || "No").replace(/\s+/g, " ").trim()}"`
                );
                changed = true;
              } else {
                const openOpts = Array.from(
                  document.querySelectorAll('[role="option"], [role="menuitem"], [role="listbox"] li')
                )
                  .filter((el) => isVisibleEl(el))
                  .map((el) => (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim())
                  .filter(Boolean)
                  .slice(0, 8);
                debugLog.push(
                  `Shipping: clicked Yes (Recommended) trigger but no No option matched (visibleOptions=[${openOpts.join(" | ")}])`
                );
              }
            }
          }
        }
      }

      // C. Explicit "Buyer pays" radio/card
      const buyerOpt = findSmallestOption(
        [/^buyer pays\b/i, /\bbuyer pays\b/i],
        scope,
        /i['’]ll pay|seller pays|ship on your own|offer buyers free shipping/i,
        48
      );
      if (buyerOpt && !isControlSelected(buyerOpt)) {
        await clickControl(buyerOpt);
        debugLog.push("Shipping: selected Buyer pays");
        changed = true;
      }

      // D. Native <select> if Mercari renders one inside Delivery
      const selects = Array.from(scope.querySelectorAll("select"));
      for (const sel of selects) {
        if (!isVisibleEl(sel) || sel.disabled) continue;
        const opts = Array.from(sel.options || []);
        const curText = sel.selectedOptions?.[0]?.textContent || "";
        if (/ship on your own|free shipping|i['’]ll pay|seller pays|^yes\b/i.test(curText.trim())) {
          const goodOpt = opts.find((o) =>
            /prepaid|buyer pays|^no\b/i.test((o.textContent || "").trim())
          );
          if (goodOpt && typeof selectNativeOption === "function") {
            selectNativeOption(sel, goodOpt.textContent.trim());
            await sleep(400);
            debugLog.push(`Shipping: switched select -> "${goodOpt.textContent.trim()}"`);
            changed = true;
          }
        }
      }

      // E. Custom combobox / dropdown showing "Seller pays" / "I'll pay" / "Free shipping"
      const customDropdowns = Array.from(
        scope.querySelectorAll('[role="combobox"], [aria-haspopup="listbox"], button')
      ).filter((el) => {
        if (!isVisibleEl(el) || el.disabled || isInsideAddressRow(el)) return false;
        const t = (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim();
        return (
          t.length > 0 &&
          t.length <= 60 &&
          /\b(?:i['’]ll pay|seller pays|free shipping)\b/i.test(t) &&
          !/\bbuyer pays\b/i.test(t)
        );
      });
      for (const dd of customDropdowns) {
        dd.scrollIntoView({ block: "center" });
        await sleep(120);
        dd.click();
        await sleep(450);
        const menuChoice = Array.from(
          document.querySelectorAll('[role="option"], [role="menuitem"], li, button, div')
        ).find((el) => {
          if (!isVisibleEl(el) || el.contains(dd) || el === dd) return false;
          const t = (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim();
          return /^(?:buyer pays|no(?:\s*,?\s*buyer pays)?)\b/i.test(t) && t.length <= 45;
        });
        if (menuChoice) {
          menuChoice.click();
          await sleep(450);
          debugLog.push(
            `Shipping: switched dropdown -> "${(menuChoice.innerText || "").replace(/\s+/g, " ").trim()}"`
          );
          changed = true;
        }
      }

      return changed;
    };

    const findPrepaidLabelOption = (scope) => {
      if (!scope) return null;
      const directInput = scope.querySelector(
        'input[type="radio"][data-testid*="mercariShipping" i], input[type="radio"][name*="mercariShipping" i], input[type="radio"][id*="mercariShipping" i], input[type="radio"][value*="mercariShipping" i]'
      );
      if (directInput) return directInput;
      return findSmallestOption(
        [
          /^(?:mercari\s+)?prepaid\s+label\b/i,
          /\b(?:mercari\s+)?prepaid\s+label\b/i,
          /^mercari\s+shipping\b/i,
          /\bmercari\s+shipping\s+label\b/i,
        ],
        scope,
        /ship on your own|local|pick\s*up/i,
        40
      );
    };

    const enforcePrepaidLabelOption = async (scope) => {
      if (!scope) return false;
      const prepaidOpt = findPrepaidLabelOption(scope);
      if (!prepaidOpt) {
        debugLog.push("Shipping: Prepaid label radio option not found");
        return false;
      }
      if (isControlSelected(prepaidOpt)) return false;
      await clickControl(prepaidOpt);
      // If clicking the input didn't flip React state, also click the visible Prepaid label card text directly
      if (!isControlSelected(prepaidOpt)) {
        const labelCard = findSmallestOption(
          [/^(?:mercari\s+)?prepaid\s+label\b/i, /\b(?:mercari\s+)?prepaid\s+label\b/i],
          scope,
          /ship on your own|local|pick\s*up/i,
          40
        );
        if (labelCard && labelCard !== prepaidOpt) {
          await clickControl(labelCard);
        }
      }
      debugLog.push(
        `Shipping: clicked Mercari prepaid label (selected=${isControlSelected(prepaidOpt)})`
      );
      return true;
    };

    const checkSellerPaidOrOwnLabel = (scope) => {
      if (!scope) return { active: true, reason: "no scope" };

      const directOwnInput = scope.querySelector(
        'input[type="radio"][data-testid*="shipOnYourOwn" i], input[type="radio"][name*="shipOnYourOwn" i], input[type="radio"][id*="shipOnYourOwn" i], input[type="radio"][value*="shipOnYourOwn" i]'
      );
      if (directOwnInput && directOwnInput.checked) {
        return { active: true, reason: "Ship on your own radio selected" };
      }

      const ownOpt = findSmallestOption(
        [/^ship on your own\b/i, /\bship on your own\b/i],
        scope,
        /prepaid|buyer pays/i,
        40
      );
      if (ownOpt && isControlSelected(ownOpt)) {
        return { active: true, reason: "Ship on your own radio selected" };
      }

      const sellerPaysOpt = findSmallestOption(
        [/^i['’]ll pay\b/i, /\bi['’]ll pay\b/i, /^seller pays\b/i, /^free shipping\b/i],
        scope,
        /buyer pays|offer buyers free shipping/i,
        48
      );
      if (sellerPaysOpt && isControlSelected(sellerPaysOpt)) {
        return { active: true, reason: "Seller pays / Free shipping selected" };
      }

      // Check "Offer buyers free shipping?" -> Yes selected (radio OR closed dropdown showing "Yes (Recommended)")
      const freeGroup = findOfferFreeShippingGroup(scope);
      if (freeGroup) {
        const yesOpt = findSmallestOption([/^yes\b/i], freeGroup, /\bno\b|buyer pays|offer buyers/i, 20);
        const noOpt = findSmallestOption([/^no\b/i, /\bbuyer\s+pays\b/i], freeGroup, /\byes\b|offer buyers/i, 20);
        if (yesOpt && isControlSelected(yesOpt)) {
          return { active: true, reason: "Offer buyers free shipping = Yes" };
        }
        // Closed dropdown displaying "Yes (Recommended)" with no "No" option visible
        const freeGroupTxt = getCleanScopeText(freeGroup);
        if (!noOpt && /\byes(?:\s*\(recommended\))?\b/i.test(freeGroupTxt)) {
          return { active: true, reason: "Offer buyers free shipping dropdown is set to Yes" };
        }
      }

      // Check any Free Shipping switch explicitly turned ON
      const switches = Array.from(
        scope.querySelectorAll('input[type="checkbox"], [role="switch"]')
      );
      for (const sw of switches) {
        if (sw.closest("#rcc-companion-hud")) continue;
        const txt = (
          sw.closest("label, div, section")?.innerText ||
          sw.getAttribute("aria-label") ||
          ""
        ).replace(/\s+/g, " ");
        if (/free\s*shipping|i['’]ll\s*pay|seller\s*pays/i.test(txt) && isControlSelected(sw)) {
          return { active: true, reason: "Free shipping switch ON" };
        }
      }

      // Check native <select> currently selected option (ignores unselected <option>s!)
      const selects = Array.from(scope.querySelectorAll("select")).filter((s) => isVisibleEl(s));
      for (const sel of selects) {
        const curText = (sel.selectedOptions?.[0]?.textContent || "").replace(/\s+/g, " ").trim();
        if (/\b(?:ship on your own|free shipping|i['’]ll pay|seller pays)\b|^yes\b/i.test(curText)) {
          return { active: true, reason: `Select currently set to "${curText}"` };
        }
      }

      // Check custom combobox / dropdown buttons showing Seller pays / Free shipping
      const comboDropdowns = Array.from(
        scope.querySelectorAll('[role="combobox"], [aria-haspopup="listbox"], button')
      ).filter((el) => isVisibleEl(el) && !isInsideAddressRow(el));
      for (const dd of comboDropdowns) {
        const t = (dd.innerText || dd.textContent || "").replace(/\s+/g, " ").trim();
        if (
          t.length > 0 &&
          t.length <= 60 &&
          /\b(?:i['’]ll pay|seller pays|free shipping)\b/i.test(t) &&
          !/\bbuyer pays\b/i.test(t)
        ) {
          return { active: true, reason: `Dropdown currently set to "${t}"` };
        }
      }

      // Collapsed summary row check (ONLY valid when scope is a bounded Delivery container!)
      if (scope !== document.body && !containsNonDeliveryFormField(scope)) {
        const scopeText = getCleanScopeText(scope);
        const cleanedNoPrompt = scopeText.replace(/offer\s+buyers\s+free\s+shipping\??/gi, " ");
        const hasBothModeRadios =
          /\bship on your own\b/i.test(scopeText) &&
          /\b(?:mercari\s+)?prepaid\s+label\b/i.test(scopeText);
        if (!hasBothModeRadios) {
          if (/\bship on your own\b/i.test(scopeText)) {
            return { active: true, reason: "Delivery summary shows Ship on your own" };
          }
          if (/provide\s+your\s+own\s+label|buy\s+your\s+own\s+label|ship\s+it\s+yourself/i.test(scopeText)) {
            return { active: true, reason: "Delivery summary requires seller's own label" };
          }
        }
        if (
          /\b(?:i['’]ll pay|seller pays|free shipping|you pay)\b/i.test(cleanedNoPrompt) &&
          !/\bbuyer pays\b/i.test(cleanedNoPrompt)
        ) {
          return { active: true, reason: "Delivery summary shows Free shipping / Seller pays" };
        }
      }

      return { active: false, reason: "" };
    };

    const verifyBuyerPaysPrepaid = (scopeInfo) => {
      if (!scopeInfo || !scopeInfo.found || !scopeInfo.scope || scopeInfo.scope === document.body) {
        return { ok: false, reason: "Delivery section not isolated" };
      }
      if (scopeInfo.isModal) {
        return { ok: false, reason: "Delivery modal is still open" };
      }
      if (containsNonDeliveryFormField(scopeInfo.scope)) {
        return { ok: false, reason: "Delivery scope leaked into Price/Title form" };
      }
      if (hasCarrierError()) {
        return { ok: false, reason: "Mercari shows carrier validation error" };
      }

      const sellerCheck = checkSellerPaidOrOwnLabel(scopeInfo.scope);
      if (sellerCheck.active) {
        return { ok: false, reason: sellerCheck.reason };
      }

      const txt = getCleanScopeText(scopeInfo.scope);
      const hasBothModeRadios =
        /\bship on your own\b/i.test(txt) && /\b(?:mercari\s+)?prepaid\s+label\b/i.test(txt);
      const prepaidOpt = findPrepaidLabelOption(scopeInfo.scope);
      const prepaidSelected = Boolean(prepaidOpt && isControlSelected(prepaidOpt));

      // When both "Prepaid label" and "Ship on your own" radios are shown inline, Prepaid MUST be selected!
      if (hasBothModeRadios && prepaidOpt && !prepaidSelected) {
        return { ok: false, reason: "Prepaid label radio is not selected" };
      }

      // Reject Priority Mail if it is the selected carrier (clean text ignores unselected <option>s)
      if (/\bpriority\s*mail\b/i.test(txt) && !/usps\s*ground\s*advantage/i.test(txt)) {
        return { ok: false, reason: "Priority Mail selected instead of Ground/Economy" };
      }

      const hasNonPriorityCarrier =
        /(?:usps\s*ground\s*advantage|ups\s*(?:ground\s*saver|surepost|ground)|fedex\s*(?:ground\s*economy|smartpost|home\s*delivery|ground))/i.test(
          txt
        ) ||
        (/\b(?:usps|ups|fedex)\b/i.test(txt) && !/priority\s*mail|\bpriority\b/i.test(txt));

      const hasNonZeroDollarRate = /\$\s*[1-9]\d*(?:\.\d{2})?/.test(txt);

      // When Prepaid label radio is explicitly checked AND a non-Priority carrier is displayed
      // (e.g. Mercari's inline edit card showing "Prepaid label (●) + Shipping carrier: USPS Ground Advantage + Up to 2 lb"),
      // the carrier dropdown itself may omit "$" — still require a concrete non-Priority carrier!
      if (prepaidSelected) {
        if (!hasNonPriorityCarrier) {
          return { ok: false, reason: "Prepaid label selected but missing verified non-Priority carrier" };
        }
      } else if (!hasNonPriorityCarrier || !hasNonZeroDollarRate) {
        return {
          ok: false,
          reason: `Missing verified non-Priority carrier/rate (carrier=${hasNonPriorityCarrier}, rate=${hasNonZeroDollarRate})`,
        };
      }

      // If "Offer buyers free shipping?" is visible inline, ensure "Yes" is NOT selected and "No" IS selected (if radio exists)
      const freeGroup = findOfferFreeShippingGroup(scopeInfo.scope);
      if (freeGroup) {
        const noOpt = findSmallestOption([/^no\b/i, /\bbuyer\s+pays\b/i], freeGroup, /\byes\b/i, 24);
        const noInput = findAssociatedInput(noOpt);
        if (noInput && !noInput.checked) {
          return { ok: false, reason: "Offer buyers free shipping radio is not set to No" };
        }
      }

      return { ok: true, reason: "verified" };
    };

    const openDeliveryEditor = async (scopeInfo) => {
      if (!scopeInfo?.found || scopeInfo.isModal) return false;
      const scope = scopeInfo.scope;

      // 1. Explicit shipping/delivery/carrier editor button (NEVER bare "Edit" which hits "Ships from: 76028 Edit"!)
      const clickedBtn = await clickScopedActionButton(
        scope,
        [
          /^(?:select|choose|add)\s+(?:a\s+)?(?:shipping\s+)?(?:carrier|shipping|delivery|method|option)$/i,
          /^(?:edit|change)\s+(?:shipping|delivery|method|carrier)$/i,
        ],
        /draft|\blist\b|address|ship from|zip/i
      );
      if (clickedBtn) {
        debugLog.push(`Shipping: clicked "${clickedBtn}" to open Delivery editor`);
        return true;
      }

      // 2. Clickable collapsed Delivery summary row/card (e.g. "Ship on your own >" or "Delivery method >")
      const row = Array.from(
        scope.querySelectorAll('button, [role="button"], a, div[tabindex], div')
      )
        .filter((el) => {
          if (!isVisibleEl(el) || el.disabled || containsNonDeliveryFormField(el) || isInsideAddressRow(el)) {
            return false;
          }
          const r = el.getBoundingClientRect();
          if (r.width < 110 || r.width > 760 || r.height < 30 || r.height > 150) return false;
          const t = (el.innerText || "").replace(/\s+/g, " ").trim();
          if (!t || t.length > 180) return false;
          if (/ships?\s+from|zip\s*code|address/i.test(t) && !/ship on your own|free shipping|select/i.test(t)) {
            return false;
          }
          const isInteractive =
            el.matches('button, [role="button"], a, [tabindex]') ||
            window.getComputedStyle(el).cursor === "pointer";
          if (!isInteractive) return false;
          return /ship on your own|free shipping|select (?:a )?(?:shipping|delivery|carrier)|choose (?:a )?(?:shipping|delivery|carrier)|delivery method|shipping method|buyer pays|prepaid/i.test(
            t
          );
        })
        .sort((a, b) => {
          const ra = a.getBoundingClientRect();
          const rb = b.getBoundingClientRect();
          return ra.width * ra.height - rb.width * rb.height;
        })[0];

      if (row) {
        row.scrollIntoView({ block: "center" });
        await sleep(140);
        row.click();
        await sleep(600);
        debugLog.push(
          `Shipping: clicked Delivery row "${(row.innerText || "").replace(/\s+/g, " ").trim().slice(0, 45)}"`
        );
        return true;
      }

      return false;
    };

    const isShippingWeightStep = (scope) => {
      if (!scope) return false;
      const hasWt = Boolean(
        scope.querySelector(
          'input[name*="weight" i], input[data-testid*="Pound" i], input[data-testid*="Ounce" i]'
        )
      );
      if (hasWt) return true;
      const t = (scope.innerText || "").replace(/\s+/g, " ");
      return /how heavy will the package be|fit in a shoebox/i.test(t);
    };

    const fillPackageWeightIfVisible = async (scope) => {
      if (!scope) return false;
      const findWeightInput = (unitRe, testIdPart) => {
        const direct = scope.querySelector(
          `input[data-testid*="${testIdPart}" i], input[name*="${testIdPart}" i], input[placeholder*="${testIdPart}" i], input[aria-label*="${testIdPart}" i]`
        );
        if (direct && isVisibleEl(direct)) return direct;
        return (
          Array.from(scope.querySelectorAll('input[type="text"], input[type="number"], input:not([type])')).find(
            (inp) => {
              if (!isVisibleEl(inp) || inp.disabled) return false;
              const meta = `${inp.getAttribute("name") || ""} ${inp.getAttribute("placeholder") || ""} ${inp.getAttribute("aria-label") || ""} ${inp.getAttribute("data-testid") || ""} ${inp.closest("label, div")?.innerText || ""}`;
              return unitRe.test(meta);
            }
          ) || null
        );
      };

      const lbInput = findWeightInput(/\b(?:lb|lbs|pound|pounds)\b/i, "Pound");
      const ozInput = findWeightInput(/\b(?:oz|ounce|ounces)\b/i, "Ounce");
      if (!lbInput && !ozInput) return false;

      const curLb = Number(lbInput?.value || 0);
      const curOz = Number(ozInput?.value || 0);
      const curTotalOz = (Number.isFinite(curLb) ? curLb : 0) * 16 + (Number.isFinite(curOz) ? curOz : 0);
      const hasExplicitWeight = Number(payload.weightOz) > 0;
      const targetTotalOz = hasExplicitWeight
        ? Math.max(4, Math.ceil(Number(payload.weightOz)))
        : 12;

      // Fast-path: If Mercari's Recommended banner is ALREADY USPS Ground Advantage AND covers targetTotalOz, click "Use label"!
      const scopeTxt = (scope.innerText || "").replace(/\s+/g, " ");
      const recMatch = scopeTxt.match(
        /recommended\s+usps\s+ground\s+advantage\s*\|\s*up\s+to\s+(\d+(?:\.\d+)?)\s*(lb|lbs|oz)/i
      );
      if (recMatch) {
        const recNum = Number(recMatch[1]);
        const recMaxOz = /lb/i.test(recMatch[2]) ? Math.round(recNum * 16) : Math.round(recNum);
        if (Number.isFinite(recMaxOz) && recMaxOz >= targetTotalOz) {
          const usedRec = await clickScopedActionButton(scope, [/^use\s+label$/i]);
          if (usedRec) {
            debugLog.push(
              `Shipping: clicked Recommended "${usedRec}" (USPS Ground Advantage up to ${recMatch[1]} ${recMatch[2]} >= ${targetTotalOz}oz)`
            );
            await sleep(500);
            return true;
          }
        }
      }

      if (curTotalOz === 0 || (hasExplicitWeight && Math.abs(curTotalOz - targetTotalOz) >= 1)) {
        const lbs = Math.floor(targetTotalOz / 16);
        const oz = lbs > 0 ? targetTotalOz % 16 : targetTotalOz;
        if (lbInput) setNativeValue(lbInput, String(lbs));
        if (ozInput) setNativeValue(ozInput, String(oz));
        await sleep(350);
        debugLog.push(`Shipping: set weight ${lbs}lb ${oz}oz`);
      }

      // Answer "Will your item fit in a shoebox? (14" x 10" x 5")" so Next becomes enabled!
      if (/fit\s+in\s+a\s+shoebox/i.test(scopeTxt)) {
        const lenIn = Number(payload.lengthIn || 0);
        const widIn = Number(payload.widthIn || 0);
        const hgtIn = Number(payload.heightIn || 0);
        const dims = [lenIn, widIn, hgtIn].filter((n) => Number.isFinite(n) && n > 0).sort((a, b) => b - a);
        const exceedsShoebox =
          (dims.length === 3 && (dims[0] > 14 || dims[1] > 10 || dims[2] > 5)) ||
          targetTotalOz > 160;
        const shoeboxAnswer = exceedsShoebox ? /^no$/i : /^yes$/i;
        const shoeboxBtn = Array.from(scope.querySelectorAll('button, [role="button"], label')).find((el) => {
          if (!isVisibleEl(el) || el.disabled) return false;
          const t = (el.textContent || "").replace(/\s+/g, " ").trim();
          return shoeboxAnswer.test(t);
        });
        if (shoeboxBtn) {
          shoeboxBtn.scrollIntoView({ block: "center" });
          await sleep(100);
          shoeboxBtn.click();
          await sleep(350);
          debugLog.push(`Shipping: answered shoebox -> "${(shoeboxBtn.textContent || "").trim()}"`);
          // If No (oversized) revealed Length/Width/Height inputs, fill them so Next enables
          if (exceedsShoebox) {
            const fillDim = (re, val) => {
              const inp = Array.from(
                scope.querySelectorAll('input[type="text"], input[type="number"], input:not([type])')
              ).find((el) => {
                if (!isVisibleEl(el) || el.disabled) return false;
                const m = `${el.getAttribute("name") || ""} ${el.getAttribute("placeholder") || ""} ${el.getAttribute("aria-label") || ""} ${el.closest("label, div")?.innerText || ""}`;
                return re.test(m);
              });
              if (inp && !String(inp.value || "").trim()) {
                setNativeValue(inp, String(Math.max(1, Math.ceil(val))));
              }
            };
            fillDim(/\blength\b/i, lenIn || 15);
            fillDim(/\bwidth\b/i, widIn || 12);
            fillDim(/\bheight\b/i, hgtIn || 6);
            await sleep(300);
          }
        }
      }

      const nextClicked = await clickScopedActionButton(scope, [
        /^next$/i,
        /^calculate$/i,
        /^continue$/i,
        /^view\s+shipping/i,
        /^select\s+carrier$/i,
        /^choose\s+carrier$/i,
      ]);
      if (nextClicked) {
        debugLog.push(`Shipping: clicked "${nextClicked}" after weight/shoebox`);
        await sleep(600);
        return true;
      }
      return true;
    };

    const pickNonPriorityCarrier = async (scope) => {
      if (!scope) return false;
      // Never click static "Recommended USPS Ground Advantage..." banner text while still on Step 1 (Weight/Shoebox)!
      if (isShippingWeightStep(scope)) {
        return false;
      }
      // Preferred carrier order: USPS Ground Advantage strictly #1 (never Priority Mail!)
      const carrierPatterns = [
        /usps\s*ground\s*advantage/i,
        /ups\s*(?:ground\s*saver|surepost)/i,
        /fedex\s*(?:ground\s*economy|smartpost)/i,
        /ups\s*ground/i,
        /fedex\s*(?:home\s*delivery|ground)/i,
        /\b(?:usps|ups|fedex)\b.*\$\s*[1-9]/i,
      ];

      // 1. Native <select> carrier dropdown (e.g. Mercari inline "Shipping carrier" select)
      const selects = Array.from(scope.querySelectorAll("select")).filter(
        (s) => isVisibleEl(s) && !s.disabled
      );
      for (const sel of selects) {
        const opts = Array.from(sel.options || []);
        const looksLikeCarrierSelect = opts.some((o) =>
          /\b(?:usps|ups|fedex)\b/i.test(o.textContent || "")
        );
        if (!looksLikeCarrierSelect) continue;

        const curText = (sel.selectedOptions?.[0]?.textContent || "").replace(/\s+/g, " ").trim();
        const curIsValidNonPriority =
          /\b(?:usps|ups|fedex)\b/i.test(curText) &&
          !/priority\s*mail|\bpriority\b|select|choose|own/i.test(curText);
        if (curIsValidNonPriority) {
          debugLog.push(`Shipping: carrier select already set to "${curText}"`);
          return false;
        }

        for (const pat of carrierPatterns) {
          const goodOpt = opts.find((o) => {
            const t = (o.textContent || "").replace(/\s+/g, " ").trim();
            if (!t || /priority\s*mail|\bpriority\b|ship on your own|free|local/i.test(t)) return false;
            return pat.test(t);
          });
          if (goodOpt && typeof selectNativeOption === "function") {
            selectNativeOption(sel, goodOpt.textContent.trim());
            await sleep(450);
            debugLog.push(`Shipping: picked carrier select -> "${goodOpt.textContent.trim()}"`);
            return true;
          }
        }
      }

      // 2. Custom combobox / "Shipping label" / "Shipping carrier" field trigger
      const parseOptionMaxOz = (text) => {
        const lbM = text.match(/(?:up\s+to\s+|under\s+|<=?\s*)?(\d+(?:\.\d+)?)\s*(?:lb|lbs|pound|pounds)\b/i);
        if (lbM) return Math.round(Number(lbM[1]) * 16);
        const ozM = text.match(/(?:up\s+to\s+|under\s+|<=?\s*)?(\d+(?:\.\d+)?)\s*(?:oz|ounce|ounces)\b/i);
        if (ozM) return Math.round(Number(ozM[1]));
        return null;
      };
      const targetWeightOz =
        Number(payload.weightOz) > 0 ? Math.max(4, Math.ceil(Number(payload.weightOz))) : 12;

      const findShippingLabelTrigger = () => {
        // A. Direct combobox/button showing "Select..." or "Priority Mail"
        const directCombo = Array.from(
          scope.querySelectorAll('[role="combobox"], [aria-haspopup="listbox"], button')
        ).find((el) => {
          if (!isVisibleEl(el) || el.disabled || isInsideAddressRow(el)) return false;
          const t = (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim();
          const parentTxt = (el.parentElement?.innerText || "").replace(/\s+/g, " ");
          if (/\bpriority\s*mail\b/i.test(t)) return true;
          return /shipping\s+(?:carrier|label)/i.test(parentTxt) && /^(?:select|choose)\b/i.test(t);
        });
        if (directCombo) return directCombo;

        // B. Find the "Shipping label" / "Shipping carrier" label and locate its clickable field box
        const labelEl = Array.from(
          scope.querySelectorAll("label, p, span, div, h3, h4, h5")
        ).find((el) => {
          if (!isVisibleEl(el) || el.children.length > 2) return false;
          const t = (el.textContent || "").replace(/\s+/g, " ").trim();
          return /^shipping\s+(?:label|carrier|option)$/i.test(t);
        });
        if (!labelEl) return null;

        let fieldBox = labelEl.parentElement;
        for (let up = 0; up < 3 && fieldBox && fieldBox !== scope; up++) {
          const r = fieldBox.getBoundingClientRect();
          const t = (fieldBox.innerText || "").replace(/\s+/g, " ");
          if (
            r.height >= 42 &&
            r.height <= 165 &&
            !/offer\s+buyers\s+free\s+shipping|ship\s+on\s+your\s+own/i.test(t)
          ) {
            break;
          }
          fieldBox = fieldBox.parentElement;
        }
        if (!fieldBox || fieldBox === scope) return null;
        const boxTxt = getCleanScopeText(fieldBox);
        if (
          /\b(?:usps\s*ground\s*advantage|ups\s*(?:ground\s*saver|surepost|ground)|fedex\s*(?:ground\s*economy|smartpost|home\s*delivery|ground))\b/i.test(
            boxTxt
          ) &&
          !/\bpriority\s*mail\b/i.test(boxTxt)
        ) {
          return null;
        }

        // Prefer an input, combobox, button, or clickable div/chevron box inside the Shipping label field
        const explicitControl = fieldBox.querySelector(
          'input:not([type="hidden"]):not([type="radio"]):not([type="checkbox"]), [role="combobox"], [aria-haspopup], button, [role="button"], [tabindex="0"]'
        );
        if (explicitControl && isVisibleEl(explicitControl) && !isInsideAddressRow(explicitControl)) {
          return explicitControl;
        }
        const siblingBox = Array.from(fieldBox.querySelectorAll("div, a, span")).find((el) => {
          if (!isVisibleEl(el) || el === labelEl || el.contains(labelEl) || isInsideAddressRow(el)) {
            return false;
          }
          const r = el.getBoundingClientRect();
          if (r.width < 90 || r.height < 26 || r.height > 78) return false;
          const cs = window.getComputedStyle(el);
          return (
            cs.cursor === "pointer" ||
            Boolean(el.querySelector("svg")) ||
            (cs.borderWidth && cs.borderWidth !== "0px")
          );
        });
        return siblingBox || fieldBox;
      };

      const carrierCombo = findShippingLabelTrigger();
      if (carrierCombo) {
        carrierCombo.scrollIntoView({ block: "center" });
        await sleep(140);
        carrierCombo.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
        carrierCombo.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true }));
        carrierCombo.click();
        await sleep(600);

        // If clicking "Shipping label" opened Mercari's Weight/Carrier modal, let the next pass complete it!
        if (findDeliveryScope().isModal) {
          debugLog.push("Shipping: opened Shipping label modal");
          return true;
        }

        const menuCandidates = Array.from(
          document.querySelectorAll('[role="option"], [role="menuitem"], li, button, div')
        ).filter((el) => {
          if (!isVisibleEl(el) || el === carrierCombo || el.contains(carrierCombo)) return false;
          if (el.closest("#rcc-companion-hud")) return false;
          const r = el.getBoundingClientRect();
          if (r.width < 90 || r.width > 760 || r.height < 22 || r.height > 140) return false;
          const t = (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim();
          if (!t || t.length > 160) return false;
          if (/priority\s*mail|\bpriority\b|ship on your own|free shipping|local|pick\s*up/i.test(t)) {
            return false;
          }
          return carrierPatterns.some((pat) => pat.test(t));
        });

        if (menuCandidates.length > 0) {
          // Deduplicate nested wrappers (keep smallest area per option) and prefer weight tier >= targetWeightOz
          menuCandidates.sort((a, b) => {
            const ta = (a.innerText || "").replace(/\s+/g, " ").trim();
            const tb = (b.innerText || "").replace(/\s+/g, " ").trim();
            const wa = parseOptionMaxOz(ta);
            const wb = parseOptionMaxOz(tb);
            const aFits = wa !== null && wa >= targetWeightOz ? 0 : 1;
            const bFits = wb !== null && wb >= targetWeightOz ? 0 : 1;
            if (aFits !== bFits) return aFits - bFits;
            if (aFits === 0 && wa !== wb) return (wa || 999) - (wb || 999);
            const ra = a.getBoundingClientRect();
            const rb = b.getBoundingClientRect();
            return ra.width * ra.height - rb.width * rb.height;
          });
          const bestMenu = menuCandidates[0];
          bestMenu.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
          bestMenu.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true }));
          bestMenu.click();
          await sleep(500);
          debugLog.push(
            `Shipping: picked carrier menu -> "${(bestMenu.innerText || "").replace(/\s+/g, " ").trim().slice(0, 55)}"`
          );
          return true;
        }
        debugLog.push(
          `Shipping: clicked Shipping label trigger (${carrierCombo.tagName}) but no carrier menu/modal opened yet`
        );
      }

      // 3. Radio / card carrier list (modal or expanded carrier list)
      const nodes = Array.from(
        scope.querySelectorAll('label, [role="radio"], [role="option"], button, div[tabindex], div')
      );
      for (const pat of carrierPatterns) {
        let best = null;
        let bestArea = Infinity;
        for (const el of nodes) {
          if (!isVisibleEl(el) || el.disabled || containsNonDeliveryFormField(el) || isInsideAddressRow(el)) {
            continue;
          }
          if (el.tagName === "SELECT" || el.querySelector?.("select")) continue;
          const r = el.getBoundingClientRect();
          if (r.width < 110 || r.width > 760 || r.height < 30 || r.height > 190) continue;
          const txt = (el.innerText || "").replace(/\s+/g, " ").trim();
          if (!txt || txt.length > 240) continue;
          if (
            /priority\s*mail|\bpriority\b|ship on your own|i['’]ll pay|seller pays|free shipping|local|pick\s*up|\$0(?:\.00)?\b/i.test(
              txt
            )
          ) {
            continue;
          }
          if (!pat.test(txt)) continue;
          const area = r.width * r.height;
          if (area < bestArea) {
            bestArea = area;
            best = el;
          }
        }
        if (best) {
          if (isControlSelected(best)) return false;
          await clickControl(best);
          debugLog.push(
            `Shipping: selected carrier "${(best.innerText || "").replace(/\s+/g, " ").trim().slice(0, 55)}"`
          );
          return true;
        }
      }
      return false;
    };

    await dismissMyAddressesModal();

    // Fast-path: ONLY skip if Delivery is ALREADY strictly verified as Buyer pays + Prepaid non-Priority carrier!
    let scopeInfo = findDeliveryScope();
    if (!forceSelect) {
      const initialCheck = verifyBuyerPaysPrepaid(scopeInfo);
      if (initialCheck.ok) {
        debugLog.push("Shipping: Buyer pays + Prepaid carrier already verified ✓");
        return true;
      }
    }

    // Multi-pass convergence loop (handles collapsed card -> modal -> Step 1 Free Shipping/Prepaid/Weight -> Step 2 Carrier -> Save)
    for (let pass = 0; pass < 5; pass++) {
      await dismissMyAddressesModal();
      scopeInfo = findDeliveryScope();

      // If Delivery section is not isolated yet, scroll down toward Delivery/Price area and re-check
      if (!scopeInfo.found) {
        const priceEl = document.querySelector('input[data-testid="Price"], input[name="price"]');
        if (priceEl) {
          priceEl.scrollIntoView({ block: "center" });
          await sleep(350);
          scopeInfo = findDeliveryScope();
        }
      }

      if (!scopeInfo.found) {
        debugLog.push(`Shipping: pass ${pass + 1} could not isolate Delivery section`);
        break;
      }

      const scope = scopeInfo.scope;
      const isEditShippingModal =
        scopeInfo.isModal &&
        (scope.getAttribute?.("data-testid") === "EditShippingClassModal" ||
          Boolean(scope.closest?.('[data-testid="EditShippingClassModal"]')) ||
          isShippingWeightStep(scope));

      const hasInlineControls = Boolean(
        findOfferFreeShippingGroup(scope) ||
          findPrepaidLabelOption(scope) ||
          scope.querySelector('input[type="radio"]') ||
          scope.querySelector("select")
      );

      // Step 1: ONLY open a collapsed Delivery card/modal when inline controls are NOT already rendered!
      if (!scopeInfo.isModal && !hasInlineControls) {
        const opened = await openDeliveryEditor(scopeInfo);
        if (opened) {
          await dismissMyAddressesModal();
          scopeInfo = findDeliveryScope();
        }
      }

      const activeScope = scopeInfo.scope;
      let clickedPrepaid = false;

      if (!isEditShippingModal) {
        // Step 2: Select "Mercari prepaid label" / "Prepaid label" FIRST (NEVER Ship on your own)
        clickedPrepaid = await enforcePrepaidLabelOption(activeScope);
        if (clickedPrepaid) {
          await sleep(500);
          scopeInfo = findDeliveryScope();
        }

        // Step 3: Turn OFF Free Shipping / select "No" on "Offer buyers free shipping?" / click "Buyer pays"
        await disableFreeShippingControls(scopeInfo.scope);
      }

      // Step 4: Fill weight (lb / oz) + shoebox Yes/No & click Next if shown
      await fillPackageWeightIfVisible(scopeInfo.scope);
      scopeInfo = findDeliveryScope();

      // If there's a "Select carrier" / "Select shipping" / "Next" / "Continue" button inside the Delivery scope, click it
      const stepBtn = await clickScopedActionButton(scopeInfo.scope, [
        /^(?:select|choose)\s+(?:a\s+)?(?:shipping\s+)?carrier$/i,
        /^view\s+shipping\s+options$/i,
        /^next$/i,
        /^continue$/i,
      ]);
      if (stepBtn) {
        debugLog.push(`Shipping: advanced via "${stepBtn}"`);
        scopeInfo = findDeliveryScope();
      }

      // Step 5: Pick USPS Ground Advantage (or non-Priority Mercari prepaid carrier)
      const pickedCarrier = await pickNonPriorityCarrier(scopeInfo.scope);

      // Step 6: Re-enforce "No" / "Buyer pays" on the main Shipping card (never inside EditShippingClassModal)
      const postPickScope = findDeliveryScope();
      if (!postPickScope.isModal) {
        await disableFreeShippingControls(postPickScope.scope);
      }

      // Step 7: Save / Confirm ONLY when inside a Delivery modal (and NOT on Step 1 Weight/Shoebox)
      scopeInfo = findDeliveryScope();
      if (scopeInfo.isModal && !isShippingWeightStep(scopeInfo.scope)) {
        const savedLabel = await clickScopedActionButton(scopeInfo.scope, [
          /^save$/i,
          /^save\s+(?:shipping|delivery)$/i,
          /^use\s+label$/i,
          /^confirm$/i,
          /^done$/i,
          /^apply$/i,
          /^update$/i,
          /^select$/i,
        ]);
        if (savedLabel) {
          debugLog.push(`Shipping: clicked "${savedLabel}"`);
          await sleep(600);
        }
      } else if (!scopeInfo.isModal && (pickedCarrier || clickedPrepaid)) {
        const savedInline = await clickScopedActionButton(scopeInfo.scope, [
          /^save\s+(?:shipping|delivery)$/i,
          /^apply\s+(?:shipping|delivery)$/i,
        ]);
        if (savedInline) {
          debugLog.push(`Shipping: clicked "${savedInline}"`);
          await sleep(500);
        }
      }

      // Step 8: Strict verification after this pass
      await dismissMyAddressesModal();
      const postScope = findDeliveryScope();
      const verified = verifyBuyerPaysPrepaid(postScope);
      if (verified.ok) {
        debugLog.push("Shipping: Verified Buyer pays + Mercari prepaid label ✓");
        return true;
      }
      debugLog.push(`Shipping: pass ${pass + 1} not verified yet (${verified.reason})`);
    }

    // Final strict check + DOM snapshot so if Mercari changed a button label we see it immediately
    await dismissMyAddressesModal();
    const finalScope = findDeliveryScope();
    const finalCheck = verifyBuyerPaysPrepaid(finalScope);
    if (finalCheck.ok) {
      debugLog.push("Shipping: Verified Buyer pays + Mercari prepaid label ✓");
      return true;
    }

    debugLog.push(`Shipping: BLOCKED (${finalCheck.reason})`);
    debugLog.push(captureDeliverySnapshot(finalScope));
    return false;
  }

  /**
   * Closes Mercari's "Templates" popup modal ("Use a listing template" / "Search for template" /
   * "Create a template") if it opens on /sell/ so it never blocks form fields or List submission.
   */
  async function dismissMercariTemplatesModal(sleep, debugLog) {
    const isTemplatesOpen = () => {
      const txt = document.body?.innerText || "";
      if (!/create a template/i.test(txt) && !/search for template/i.test(txt)) {
        return null;
      }
      const header = Array.from(
        document.querySelectorAll("h1, h2, h3, h4, div, p, span")
      ).find((el) => {
        if (el.closest("#rcc-companion-hud") || el.children.length > 0) return false;
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) return false;
        return /^templates$/i.test((el.textContent || "").trim());
      });
      if (!header) return null;
      let dialog =
        header.closest('[role="dialog"], [aria-modal="true"]') ||
        header.parentElement;
      for (let up = 0; up < 6 && dialog && dialog.getBoundingClientRect().height < 260; up++) {
        dialog = dialog.parentElement;
      }
      return dialog || document.body;
    };

    const modal = isTemplatesOpen();
    if (!modal) return false;

    // Find the top-right X close button inside the Templates modal (never "Use template" / "Create a template")
    const btns = Array.from(modal.querySelectorAll('button, [role="button"]')).filter((b) => {
      if (b.closest("#rcc-companion-hud") || b.disabled) return false;
      const r = b.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) return false;
      const t = (b.textContent || "").trim();
      if (/use template|create a template|edit/i.test(t)) return false;
      const aria = (b.getAttribute("aria-label") || "").toLowerCase();
      return (
        aria.includes("close") ||
        aria.includes("dismiss") ||
        (r.width <= 56 && r.height <= 56 && (t === "" || t === "×" || t === "✕" || t.toLowerCase() === "x"))
      );
    });

    // Prefer the highest-up, rightmost small button (the X icon)
    btns.sort((a, b) => {
      const ra = a.getBoundingClientRect();
      const rb = b.getBoundingClientRect();
      return ra.top - rb.top || rb.right - ra.right;
    });

    if (btns[0]) {
      btns[0].click();
      await sleep(350);
    }
    if (isTemplatesOpen()) {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true }));
      await sleep(300);
    }
    debugLog.push("Dismissed Mercari Templates modal");
    return true;
  }

  function extractSizeFallback(rawSize, titleText, itemSpecifics) {
    const direct = String(rawSize || "").trim();
    if (direct) return direct;

    if (itemSpecifics && typeof itemSpecifics === "object") {
      for (const [k, v] of Object.entries(itemSpecifics)) {
        if (/^(us\s*shoe\s*size|shoe\s*size|size)$/i.test(k.trim())) {
          const val = Array.isArray(v) ? v[0] : v;
          if (val && String(val).trim()) return String(val).trim();
        }
      }
    }

    const t = String(titleText || "");
    const patterns = [
      /\b(\d{1,2}(?:\.\d)?\s*[cy])\b/i, // 11C, 5Y, 10.5C
      /\b([2-5]t)\b/i, // 4T, 5T
      /\b(size|sz)\.?\s*([0-9]{1,2}(?:\.\d)?[a-z]?|xxs|xs|s|m|l|xl|xxl|2xl|3xl|small|medium|large)\b/i,
      /\b(xxs|xs|xxl|2xl|3xl|small|medium|large)\b/i,
      /\bw\s*(\d{2})\b/i, // W27
    ];
    for (const pat of patterns) {
      const m = t.match(pat);
      if (m) return (m[2] || m[1] || "").trim();
    }
    return "";
  }

  function buildMercariSizeCandidates(rawSize) {
    const clean = String(rawSize || "").trim();
    if (!clean) return [];
    const list = [clean];
    const upper = clean.toUpperCase();

    const apparelMap = {
      XS: ["XS (0-2)", "XS", "Extra Small"],
      "EXTRA SMALL": ["XS (0-2)", "XS"],
      S: ["S (4-6)", "S", "Small", "S (34-36)"],
      SMALL: ["S (4-6)", "S", "Small"],
      M: ["M (8-10)", "M", "Medium", "M (38-40)"],
      MEDIUM: ["M (8-10)", "M", "Medium"],
      L: ["L (12-14)", "L", "Large", "L (42-44)"],
      LARGE: ["L (12-14)", "L", "Large"],
      XL: ["XL (16-18)", "XL", "Extra Large", "XL (46-48)"],
      XXL: ["XXL (20-22)", "XXL", "2XL"],
      "2XL": ["XXL (20-22)", "2XL", "XXL"],
      "3XL": ["3XL", "XXXL"],
      OS: ["One Size", "OS", "One size"],
    };
    if (apparelMap[upper]) {
      list.push(...apparelMap[upper]);
    }

    // Numeric kids/adult shoe & waist sizes: "11C" -> 11, 11 (Little Kid), 11c; "5Y" -> 5, 5 (Big Kid), 5Y
    const m = clean.match(/^(\d+(?:\.\d+)?)\s*([cytwmder]|big\s*kid|little\s*kid|toddler|youth)?\b/i);
    if (m) {
      const num = m[1];
      const suf = (m[2] || "").toLowerCase();
      if (suf === "c") {
        list.push(`${num} (Little Kid)`, `${num} (Toddler)`, `${num}c`, num);
      } else if (suf === "y" || suf.includes("youth") || suf.includes("big")) {
        list.push(`${num} (Big Kid)`, `${num} (Youth)`, `${num}Y`, num);
      } else if (suf === "t" || suf.includes("toddler")) {
        list.push(`${num}T`, `${num} (Toddler)`, num);
      } else {
        list.push(num, `${num} in.`, `${num} (${num})`);
      }
    }

    return Array.from(new Set(list.filter(Boolean)));
  }

  /**
   * Selects Mercari's Size dropdown ("Select size") when required by the category
   * (Shoes, Clothing, Kids, etc.). Strictly avoids clicking "Use a listing template".
   */
  function findMercariSizeControl() {
    const direct = document.querySelector(
      '[data-testid="SizeDropdown"], select[data-testid="Size"], select[name="size"], input[data-testid="Size"], input[placeholder*="Select size" i], button[aria-label*="Size" i], [data-testid="Size"]'
    );
    if (direct && !/template/i.test(direct.textContent || direct.value || "")) {
      const r = direct.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        // If direct is a wrapper DIV containing an actual <select> or <input>, return the inner interactive control
        if (direct.tagName === "DIV") {
          const inner = direct.querySelector('select, input, button, [role="combobox"], [role="button"]');
          if (inner) return inner;
        }
        return direct;
      }
    }

    // Find the exact "Size" field label and look inside its immediate field container
    const sizeLabel = Array.from(
      document.querySelectorAll("label, p, span, div, h3, h4")
    ).find((el) => {
      if (el.closest("#rcc-companion-hud") || el.children.length > 0) return false;
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) return false;
      return /^size$/i.test((el.textContent || "").trim());
    });
    if (sizeLabel) {
      let box = sizeLabel.parentElement;
      for (let d = 0; d < 4 && box; d++) {
        const ctrl = Array.from(
          box.querySelectorAll('select, input, button, [role="button"], [role="combobox"], div[tabindex]')
        ).find((c) => {
          if (c === sizeLabel || c.contains(sizeLabel) || c.closest("#rcc-companion-hud")) return false;
          const r = c.getBoundingClientRect();
          if (r.width < 90 || r.height < 26 || r.height > 84) return false;
          const t = (c.value || c.textContent || c.getAttribute("placeholder") || "")
            .replace(/\s+/g, " ")
            .trim();
          if (/template/i.test(t)) return false;
          return (
            /^select(?:\s+a)?\s+size$/i.test(t) ||
            c.tagName === "SELECT" ||
            c.tagName === "INPUT" ||
            (t.length > 0 && t.length < 40)
          );
        });
        if (ctrl) return ctrl;
        box = box.parentElement;
      }
    }

    // Fallback: visible control whose exact text or placeholder is "Select size"
    return (
      Array.from(
        document.querySelectorAll('input, button, [role="button"], [role="combobox"], div')
      ).find((el) => {
        if (el.closest("#rcc-companion-hud") || el.children.length > 3) return false;
        const r = el.getBoundingClientRect();
        if (r.width < 110 || r.height < 26 || r.height > 84) return false;
        const txt = (el.value || el.getAttribute("placeholder") || el.textContent || "")
          .replace(/\s+/g, " ")
          .trim();
        return /^select(?:\s+a)?\s+size$/i.test(txt);
      }) || null
    );
  }

  function readCurrentMercariSizeText() {
    const ctrl = findMercariSizeControl();
    if (!ctrl) return "";
    let txt = "";
    if (ctrl.tagName === "SELECT") {
      const opt = ctrl.options?.[ctrl.selectedIndex];
      txt = (opt?.textContent || ctrl.value || "").replace(/\s+/g, " ").trim();
    } else if (ctrl.tagName === "INPUT") {
      txt = String(ctrl.value || "").replace(/\s+/g, " ").trim();
    } else {
      txt = (ctrl.textContent || "").replace(/\s+/g, " ").trim();
    }
    if (
      !txt ||
      /^(?:select(?:\s+a)?\s+size|choose(?:\s+a)?\s+size|size)$/i.test(txt) ||
      /can\s*not\s+be\s+empty/i.test(txt)
    ) {
      return "";
    }
    return txt;
  }

  async function selectMercariSize(rawSize, titleText, itemSpecifics, helpers, debugLog) {
    const { sleep, selectNativeOption } = helpers;

    const ctrl = findMercariSizeControl();
    if (!ctrl) {
      return true; // Size field not shown for this category
    }

    const currentTxt = readCurrentMercariSizeText();
    if (currentTxt) {
      debugLog.push(`Size: already "${currentTxt}"`);
      return true;
    }

    const resolvedSize = extractSizeFallback(rawSize, titleText, itemSpecifics);
    const candidates = buildMercariSizeCandidates(resolvedSize);
    if (candidates.length === 0) {
      debugLog.push("Size: no size value available to pick");
      return false;
    }

    const normDec = (s) =>
      String(s || "")
        .toLowerCase()
        .replace(/(?<=\d)\.(?=\d)/g, "__dot__")
        .replace(/[^a-z0-9_]+/g, " ")
        .replace(/__dot__/g, ".")
        .trim();

    const scoreSizeOption = (optText) => {
      const a = normDec(optText);
      if (!a || /select size|template/i.test(a)) return 0;
      let best = 0;
      for (let idx = 0; idx < candidates.length; idx++) {
        const b = normDec(candidates[idx]);
        if (!b) continue;
        const prioBonus = Math.max(0, 0.04 - idx * 0.008);
        if (a === b) return 1.0 + prioBonus;
        const aTokens = a.split(" ");
        if (b.length <= 4) {
          if (aTokens.includes(b)) best = Math.max(best, 0.92 + prioBonus);
        } else if (a.startsWith(b) || b.startsWith(a)) {
          best = Math.max(best, 0.88 + prioBonus);
        } else if (a.includes(b)) {
          best = Math.max(best, 0.82 + prioBonus);
        }
      }
      return best;
    };

    if (ctrl.tagName === "SELECT") {
      let bestOpt = null;
      let bestScore = 0;
      for (const opt of Array.from(ctrl.options)) {
        const s = scoreSizeOption(opt.textContent || opt.label || opt.value);
        if (s > bestScore) {
          bestScore = s;
          bestOpt = opt;
        }
      }
      if (bestOpt && bestScore >= 0.82) {
        ctrl.value = bestOpt.value;
        ctrl.dispatchEvent(new Event("input", { bubbles: true }));
        ctrl.dispatchEvent(new Event("change", { bubbles: true }));
        await sleep(300);
        debugLog.push(`Size: OK <select> ("${bestOpt.textContent.trim()}")`);
        return true;
      }
      if (selectNativeOption && selectNativeOption(ctrl, candidates)) {
        await sleep(300);
        debugLog.push(`Size: OK <select> fallback`);
        return true;
      }
      debugLog.push(`Size: <select> missed ${JSON.stringify(candidates)}`);
      return false;
    }

    // Custom Mercari dropdown / modal (use pointer/mouse/keyboard events for MUI/ARIA comboboxes)
    const beforeSet = new Set(Array.from(document.querySelectorAll("li, button, [role='option'], div")));
    ctrl.scrollIntoView({ block: "center" });
    await sleep(150);
    if (typeof ctrl.focus === "function") ctrl.focus();
    ctrl.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true }));
    ctrl.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    ctrl.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true }));
    ctrl.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true }));
    ctrl.click();
    await sleep(450);
    if (!document.querySelector('[role="listbox"] [role="option"], [role="option"]')) {
      ctrl.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", code: "ArrowDown", bubbles: true, cancelable: true })
      );
      await sleep(350);
    }

    // If Mercari somehow opened Templates instead of Size, dismiss it and abort cleanly
    if (await dismissMercariTemplatesModal(sleep, debugLog)) {
      return false;
    }

    const start = Date.now();
    const isYouth = /\b(\d+(?:\.\d+)?\s*y|big\s*kid|youth)\b/i.test(resolvedSize);
    while (Date.now() - start < 2400) {
      const allNodes = Array.from(
        document.querySelectorAll('[role="option"], [role="listbox"] li, [role="dialog"] button, [role="dialog"] li, li, button, div')
      ).filter((el) => {
        if (el === ctrl || ctrl.contains(el) || el.closest("#rcc-companion-hud")) return false;
        if (el.children.length > 3) return false;
        const r = el.getBoundingClientRect();
        if (r.width < 32 || r.height < 20 || r.height > 84) return false;
        const cs = window.getComputedStyle(el);
        if (cs.display === "none" || cs.visibility === "hidden" || cs.opacity === "0") return false;
        const txt = (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim();
        if (!txt || txt.length > 48 || /template/i.test(txt)) return false;
        return !beforeSet.has(el) || el.getAttribute("role") === "option" || Boolean(el.closest('[role="listbox"], [role="dialog"]'));
      });

      const scored = [];
      for (const el of allNodes) {
        const txt = (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim();
        const s = scoreSizeOption(txt);
        if (s >= 0.85) {
          scored.push({ el, s, txt });
        }
      }

      if (scored.length > 0) {
        const bestScore = Math.max(...scored.map((x) => x.s));
        const top = scored.filter((x) => x.s >= bestScore - 0.02);
        const chosen = isYouth ? top[top.length - 1] : top[0];
        chosen.el.scrollIntoView({ block: "nearest" });
        chosen.el.click();
        await sleep(350);
        debugLog.push(`Size: OK ("${chosen.txt}")`);
        return true;
      }
      await sleep(220);
    }

    // Close open size popover if nothing matched
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true }));
    await sleep(200);
    debugLog.push(`Size: missed ${JSON.stringify(candidates)}`);
    return false;
  }

  /**
   * Detects visible red inline validation messages on Mercari /sell/
   */
  function detectMercariValidationError() {
    const knownErrorRe =
      /can not be empty|cannot be empty|floor price needs to be|please select|please enter|is required|must be at least|select a condition|select a size|add at least one photo|select a category|enter a valid/i;
    const nodes = Array.from(document.querySelectorAll("p, span, div"));
    for (const el of nodes) {
      if (el.closest("#rcc-companion-hud") || el.children.length > 1) continue;
      const txt = (el.textContent || "").trim();
      if (!txt || txt.length > 140) continue;
      if (!knownErrorRe.test(txt)) continue;
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      const cs = window.getComputedStyle(el);
      if (cs.display === "none" || cs.visibility === "hidden" || cs.opacity === "0") {
        continue;
      }
      return txt;
    }
    return null;
  }

  /**
   * Selects Mercari's multi-line Condition card ("New", "Like new", "Good", "Fair", "Poor").
   * Matches the first line of each card so the subtitle ("New with tags (NWT)...") doesn't break matching.
   */
  async function selectMercariConditionCard(targetCond, sleep, debugLog) {
    const normalizedTarget = mapToMercariCondition(targetCond);
    const start = Date.now();

    while (Date.now() - start < 3500) {
      // 1. Direct data-testid / input[value] check first
      const directMap = {
        new: ['[data-testid="Condition-1"]', 'input[name="itemCondition"][value="1"]'],
        "like new": ['[data-testid="Condition-2"]', 'input[name="itemCondition"][value="2"]'],
        good: ['[data-testid="Condition-3"]', 'input[name="itemCondition"][value="3"]'],
        fair: ['[data-testid="Condition-4"]', 'input[name="itemCondition"][value="4"]'],
        poor: ['[data-testid="Condition-5"]', 'input[name="itemCondition"][value="5"]'],
      };
      for (const sel of directMap[normalizedTarget] || []) {
        const direct = document.querySelector(sel);
        if (direct) {
          direct.scrollIntoView({ block: "center" });
          direct.click();
          const parent = direct.closest("label, button, div[role='button'], div[tabindex]");
          if (parent && parent !== direct) parent.click();
          await sleep(300);
          debugLog.push(`Condition: OK via ${sel} ("${normalizedTarget}")`);
          return true;
        }
      }

      // 2. Scan visible Condition cards by their first-line title ("New", "Like new", "Good", "Fair", "Poor")
      const all = Array.from(
        document.querySelectorAll('label, button, [role="radio"], [role="button"], div[tabindex], div')
      );
      let bestCard = null;
      let bestArea = Infinity;

      for (const el of all) {
        if (el.closest("#rcc-companion-hud")) continue;
        const rect = el.getBoundingClientRect();
        // Condition cards on Mercari are roughly 140-260px wide x 55-150px tall
        if (rect.width < 70 || rect.width > 340 || rect.height < 42 || rect.height > 175) {
          continue;
        }
        const cs = window.getComputedStyle(el);
        if (cs.display === "none" || cs.visibility === "hidden" || cs.opacity === "0") {
          continue;
        }

        const inner = (el.innerText || "").trim();
        if (!inner) continue;
        const lines = inner
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean);
        if (lines.length < 2) continue; // Mercari condition cards have Title + description lines!

        const firstLine = norm(lines[0]);
        if (firstLine !== normalizedTarget) continue;

        // Confirm the subtitle looks like Mercari's condition copy so we never hit an unrelated card
        const body = inner.toLowerCase();
        const isConditionCopy =
          /nwt|nwot|unopened|unused|signs of wear|gently used|minor flaws|functional|defects|major flaws|for parts/.test(
            body
          );
        if (!isConditionCopy) continue;

        const area = rect.width * rect.height;
        if (area < bestArea) {
          bestArea = area;
          bestCard = el;
        }
      }

      if (bestCard) {
        bestCard.scrollIntoView({ block: "center" });
        await sleep(150);
        const radio = bestCard.querySelector('input[type="radio"]');
        if (radio) radio.click();
        bestCard.click();
        const outerBtn = bestCard.closest('label, button, [role="radio"], [role="button"]');
        if (outerBtn && outerBtn !== bestCard) outerBtn.click();
        await sleep(350);
        debugLog.push(`Condition: OK card ("${normalizedTarget}")`);
        return true;
      }

      await sleep(250);
    }

    debugLog.push(`Condition: missed "${normalizedTarget}"`);
    return false;
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message.type !== "RCC_EXECUTE_JOB" || message.job?.marketplace !== "mercari") {
      return;
    }

    (async () => {
      const {
        waitForSelector,
        setNativeValue,
        injectImageBlobs,
        sleep,
        clickButtonByText,
        clickMatchingOption,
        selectNativeOption,
        selectDropdownSequence,
        showRccHud,
      } = window.__rccHelpers;
      const job = message.job;
      const payload = job.payload || {};
      const sc = payload.structuredCategory || {};
      const isAutoPilot = Boolean(message.autoPilot);
      const shouldSaveDraft = Boolean(message.autoPilot && message.autoPilotSaveDraft);

      try {
        // NON-DESTRUCTIVE IN-PLACE COVER PHOTO UPDATE (NEVER TOUCHES DELIST)
        if (payload.operation === "update_cover_photo") {
          const heroUrl = String(payload.newHeroImageUrl || "").trim();
          if (!heroUrl) {
            throw new Error("Missing newHeroImageUrl in Mercari cover photo update job.");
          }
          showRccHud({
            title: `Updating Mercari Cover Photo (${payload.sku || "SKU"})`,
            message: "Uploading Ghost Mannequin photo to Mercari edit form (no delist)...",
            tone: "info",
          });

          let fileInput = await waitForSelector(
            ['input[type="file"][accept*="image" i]', 'input[type="file"]'],
            4000
          );

          // Mercari hides <input type="file"> when all 12/12 photo slots are full — free 1 slot if needed
          if (!fileInput) {
            const removeBtn = Array.from(
              document.querySelectorAll('button, [role="button"]')
            ).find((btn) => {
              const r = btn.getBoundingClientRect();
              if (r.width === 0 || r.height === 0 || r.width > 48 || r.height > 48) {
                return false;
              }
              const aria = `${btn.getAttribute("aria-label") || ""} ${btn.getAttribute("data-testid") || ""}`.toLowerCase();
              return /remove|delete/.test(aria) && Boolean(btn.closest("div, li")?.querySelector("img"));
            });
            if (removeBtn) {
              removeBtn.click();
              await sleep(900);
              fileInput = await waitForSelector(
                ['input[type="file"][accept*="image" i]', 'input[type="file"]'],
                6000
              );
            }
          }

          if (!fileInput) {
            throw new Error(
              "Could not find Mercari photo upload input (if 12/12 photos are full, remove 1 photo and retry)."
            );
          }

          const uploaded = await injectImageBlobs(fileInput, [heroUrl], 1, {
            squarePad: true,
          });
          if (uploaded < 1) {
            throw new Error("Failed to inject Ghost Mannequin photo into Mercari.");
          }
          await sleep(1500);

          const promoted = window.__rccHelpers.promoteLastPhotoToCover
            ? await window.__rccHelpers.promoteLastPhotoToCover(() =>
                Array.from(document.querySelectorAll("img")).filter((img) => {
                  const src = (img.currentSrc || img.getAttribute("src") || "").toLowerCase();
                  if (!src || /avatar|logo|icon|badge/i.test(src)) return false;
                  const r = img.getBoundingClientRect();
                  return r.top >= 60 && r.top <= 900 && r.width >= 55 && r.height >= 55;
                })
              )
            : false;

          let savedInPlace = false;
          if (promoted) {
            window.scrollTo(0, document.body.scrollHeight);
            await sleep(400);
            const updateBtn = await clickButtonByText([/^update$/i, /^save$/i], 6000);
            if (updateBtn) {
              const waitStart = Date.now();
              while (Date.now() - waitStart < 12000) {
                await sleep(500);
                if (!window.location.pathname.includes("/sell/edit")) {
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
              extra: { marketplace: "mercari" },
            });
            showRccHud({
              title: `Mercari Cover Updated (${payload.sku || "SKU"})`,
              message: "Ghost Mannequin cover photo moved to Slot #1 and saved!",
              tone: "success",
            });
            sendResponse({ ok: true, uploadedCover: true, savedInPlace: true });
            return;
          }

          // Fallback: let user drag to slot #1 & click Update (auto-completes on save)
          await chrome.runtime.sendMessage({
            type: "RCC_JOB_STATUS_UPDATE",
            jobId: job.id,
            status: "needs_user_confirm",
            extra: {
              errorMessage:
                "Ghost Mannequin photo uploaded to Mercari — drag it to Slot #1 and click Update.",
            },
          });
          showRccHud({
            title: `Mercari Cover Ready (${payload.sku || "SKU"})`,
            message:
              "Ghost Mannequin photo uploaded! Drag it to Slot #1 & click Update (auto-completes on save).",
            tone: "confirm",
            actionLabel: "Mark Updated",
            onAction: async () => {
              await chrome.runtime.sendMessage({
                type: "RCC_JOB_STATUS_UPDATE",
                jobId: job.id,
                status: "completed",
                extra: { marketplace: "mercari" },
              });
              showRccHud({
                title: "Mercari Cover Synced",
                message: "Marked completed in Command Center.",
                tone: "success",
              });
            },
          });

          // Auto-detect when user clicks Update and navigates off /sell/edit/
          const savePoll = window.setInterval(async () => {
            if (!window.location.pathname.includes("/sell/edit")) {
              window.clearInterval(savePoll);
              try {
                await chrome.runtime.sendMessage({
                  type: "RCC_JOB_STATUS_UPDATE",
                  jobId: job.id,
                  status: "completed",
                  extra: { marketplace: "mercari" },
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

        // ANTI-DOUBLE-SELL AUTO-DELIST HANDLER (SUPPORTS ACTIVE LISTINGS + MERCARI DRAFTS!)
        if (job.action === "delist") {
          const failMercariManualConfirm = async (reasonMsg, hintMsg) => {
            try {
              await chrome.runtime.sendMessage({ type: "RCC_CLEAR_DELIST_WATCH" });
            } catch {
              // ignore
            }
            await chrome.runtime.sendMessage({
              type: "RCC_JOB_STATUS_UPDATE",
              jobId: job.id,
              status: "needs_user_confirm",
              extra: { errorMessage: reasonMsg },
            });
            const itemTitleLabel = String(
              payload.title || payload.mappedTitle || job.item_title || ""
            ).trim();
            const baseMsg =
              hintMsg || `${reasonMsg} Tap Mark Delisted once removed.`;
            showRccHud({
              title: `Confirm Mercari Delist${itemTitleLabel ? `: ${itemTitleLabel.slice(0, 48)}` : ` (${payload.sku || "SKU"})`}`,
              message: `${itemTitleLabel ? `Item: "${itemTitleLabel}" (SKU: ${payload.sku || "—"}) — ` : ""}${baseMsg}`,
              tone: "confirm",
              actionLabel: "Mark Delisted",
              onAction: async () => {
                await chrome.runtime.sendMessage({
                  type: "RCC_JOB_STATUS_UPDATE",
                  jobId: job.id,
                  status: "completed",
                  extra: { marketplace: "mercari" },
                });
                showRccHud({
                  title: "Mercari Delist Synced",
                  message: "Marked ended in Command Center.",
                  tone: "success",
                });
              },
            });
            sendResponse({ ok: true, delisted: false });
          };

          const isVisibleEl = (el) => {
            if (!el || el.closest("#rcc-companion-hud")) return false;
            const cs = window.getComputedStyle(el);
            if (cs.display === "none" || cs.visibility === "hidden" || cs.opacity === "0") {
              return false;
            }
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          };

          const clickMercariConfirmModal = async (timeoutMs = 3000) => {
            const start = Date.now();
            while (Date.now() - start < timeoutMs) {
              const modals = Array.from(
                document.querySelectorAll(
                  '[role="dialog"], [role="alertdialog"], .modal, [class*="Modal"], [class*="Dialog"]'
                )
              ).filter((m) => isVisibleEl(m));
              for (const modal of modals) {
                const btns = Array.from(modal.querySelectorAll('button, [role="button"]')).filter(
                  (b) => !b.disabled && isVisibleEl(b)
                );
                const confirmBtn = btns.find((b) => {
                  const t = (b.textContent || "").replace(/\s+/g, " ").trim();
                  if (/^(cancel|no|keep|close|back)$/i.test(t)) return false;
                  return /^(deactivate|delete|yes|confirm|ok|remove|yes,?\s*delete|delete draft)$/i.test(t);
                });
                if (confirmBtn) {
                  confirmBtn.click();
                  return true;
                }
              }
              await sleep(220);
            }
            return false;
          };

          const scoreMercariTitleMatch = (candTitle, targets) => {
            const clean = (s) =>
              String(s || "")
                .replace(/\(\s*edit\s*\)\s*$/i, "")
                .toLowerCase()
                .replace(/[^a-z0-9]+/g, " ")
                .trim();
            const stop = new Set([
              "the", "and", "for", "with", "from", "new", "of", "in", "on", "to", "by", "draft", "edit", "ready", "off", "list",
            ]);
            const tok = (s) =>
              clean(s)
                .split(/\s+/)
                .filter((w) => w.length >= 2 && !stop.has(w));

            const candNorm = clean(candTitle);
            const candTokens = new Set(tok(candTitle));
            if (!candNorm || candTokens.size === 0) return 0;

            let best = 0;
            for (const rawTarget of targets) {
              const tNorm = clean(rawTarget);
              if (!tNorm) continue;
              if (candNorm === tNorm) return 1.0;
              // Mercari truncates titles to 80 chars, so check strong prefix match!
              if (
                candNorm.length >= 16 &&
                tNorm.length >= 16 &&
                (tNorm.startsWith(candNorm.slice(0, 32)) || candNorm.startsWith(tNorm.slice(0, 32)))
              ) {
                best = Math.max(best, 0.94);
              }
              const tTokens = new Set(tok(rawTarget));
              if (tTokens.size === 0) continue;
              let hit = 0;
              for (const w of tTokens) {
                if (candTokens.has(w)) hit += 1;
              }
              const dice = (2 * hit) / (tTokens.size + candTokens.size);
              const contain = hit / Math.min(tTokens.size, candTokens.size);
              best = Math.max(best, dice * 0.6 + contain * 0.4);
            }
            return best;
          };

          const targetTitles = [
            payload.mappedTitle,
            payload.title,
            job.item_title,
          ]
            .map((t) => String(t || "").trim())
            .filter((t) => t.length >= 3);

          showRccHud({
            title: `${isAutoPilot ? "Auto-Pilot · " : ""}Auto-Delisting Mercari (${payload.sku || "SKU"})`,
            message: `Sold on another marketplace (${payload.reason || "anti-double-sell"}) — checking Mercari listing/drafts now...`,
            tone: "info",
          });

          if (/\/login\b|\/signin\b/i.test(window.location.pathname)) {
            await failMercariManualConfirm("Mercari requires sign-in before delisting.");
            return;
          }

          // =========================================================================
          // PATH A: MERCARI DRAFTS PAGE (/mypage/listings/draft/ready-to-list/ or action-required)
          // =========================================================================
          if (/\/mypage\/listings\/draft/i.test(window.location.pathname)) {
            const getVisibleDraftRows = () => {
              const listBtns = Array.from(document.querySelectorAll('button, [role="button"]')).filter(
                (b) => {
                  if (!isVisibleEl(b)) return false;
                  const txt = (b.textContent || "").trim();
                  if (!/^list$/i.test(txt)) return false;
                  // Exclude the disabled/enabled top bulk-action "List" button next to "Select all"
                  const r = b.getBoundingClientRect();
                  return r.left > window.innerWidth * 0.5;
                }
              );

              const rows = [];
              const seenRows = new Set();
              for (const listBtn of listBtns) {
                let row = listBtn.parentElement;
                for (let up = 0; up < 7 && row && row !== document.body; up++) {
                  const hasCb = Boolean(row.querySelector('input[type="checkbox"]'));
                  const hasPrice = /\$\s*\d/.test(row.innerText || "");
                  const r = row.getBoundingClientRect();
                  if ((hasCb || hasPrice) && r.height >= 45 && r.height <= 320) {
                    break;
                  }
                  row = row.parentElement;
                }
                if (!row || row === document.body || seenRows.has(row)) continue;
                seenRows.add(row);

                // Extract row title (prefer link text / underlined title, stripping trailing "(Edit)")
                const links = Array.from(row.querySelectorAll("a")).filter((a) => {
                  const t = (a.innerText || a.textContent || "").trim();
                  return t.length >= 6 && !/^\$[\d,.]+$/.test(t);
                });
                const imgAlt = (row.querySelector("img[alt]")?.getAttribute("alt") || "").trim();
                const rawTitle =
                  (links[0]?.innerText || links[0]?.textContent || "").trim() ||
                  imgAlt ||
                  (row.innerText || "")
                    .split(/\r?\n/)
                    .map((l) => l.trim())
                    .find((l) => l.length >= 8 && !/^(draft|ready|off|list|edit|delete|\$|\d{1,2}\/\d{1,2}\/\d{2})/i.test(l)) ||
                  "";

                rows.push({
                  row,
                  listBtn,
                  titleText: rawTitle.replace(/\s+/g, " ").trim(),
                });
              }
              return rows;
            };

            const findMatchOnCurrentDraftPage = () => {
              const rows = getVisibleDraftRows();
              let best = null;
              for (const entry of rows) {
                const score = scoreMercariTitleMatch(entry.titleText, targetTitles);
                if (!best || score > best.score) {
                  best = { ...entry, score };
                }
              }
              return best && best.score >= 0.58 ? best : null;
            };

            const deleteMatchedDraftRow = async (match) => {
              const { row, listBtn, titleText } = match;
              row.scrollIntoView({ block: "center" });
              await sleep(300);

              let clickedDelete = false;

              // Strategy 1 (Matches exact Mercari Drafts UI): click the chevron dropdown next to "List" -> click "Delete"
              const listRect = listBtn.getBoundingClientRect();
              const chevronCandidates = Array.from(
                row.querySelectorAll('button, [role="button"]')
              ).filter((b) => {
                if (b === listBtn || b.disabled || !isVisibleEl(b)) return false;
                const r = b.getBoundingClientRect();
                // Right next to the "List" button (same vertical band, to the right of List)
                return (
                  r.left >= listRect.right - 8 &&
                  Math.abs(r.top - listRect.top) < 28 &&
                  r.width <= 72
                );
              });
              const chevronBtn =
                chevronCandidates[0] ||
                (listBtn.nextElementSibling &&
                isVisibleEl(listBtn.nextElementSibling) &&
                listBtn.nextElementSibling.tagName === "BUTTON"
                  ? listBtn.nextElementSibling
                  : null);

              if (chevronBtn) {
                chevronBtn.click();
                const menuStart = Date.now();
                let deleteMenuItem = null;
                while (Date.now() - menuStart < 2500 && !deleteMenuItem) {
                  await sleep(200);
                  const chevRect = chevronBtn.getBoundingClientRect();
                  const menuEls = Array.from(
                    document.querySelectorAll('button, a, li, [role="menuitem"], div, span')
                  ).filter((el) => {
                    if (!isVisibleEl(el) || el.children.length > 2) return false;
                    const txt = (el.textContent || "").trim();
                    if (!/^delete$/i.test(txt)) return false;
                    // Must be positioned in the dropdown popover near the chevron (NOT the top toolbar's bulk Delete button!)
                    const r = el.getBoundingClientRect();
                    return (
                      r.left > window.innerWidth * 0.45 &&
                      Math.abs(r.left - chevRect.left) < 220 &&
                      r.top >= chevRect.top - 120 &&
                      r.top <= chevRect.bottom + 220
                    );
                  });
                  if (menuEls.length > 0) {
                    // Pick deepest matching element
                    deleteMenuItem = menuEls[menuEls.length - 1];
                  }
                }
                if (deleteMenuItem) {
                  deleteMenuItem.click();
                  clickedDelete = true;
                }
              }

              // Strategy 2 (Backup): Check the row's checkbox -> click the top bulk toolbar "Delete" button
              if (!clickedDelete) {
                const cb = row.querySelector('input[type="checkbox"], [role="checkbox"]');
                if (cb) {
                  cb.click();
                  await sleep(500);
                  const bulkDeleteBtn = Array.from(
                    document.querySelectorAll('button, [role="button"]')
                  ).find((b) => {
                    if (b.disabled || !isVisibleEl(b)) return false;
                    const txt = (b.textContent || "").trim();
                    const r = b.getBoundingClientRect();
                    return /^delete$/i.test(txt) && r.left < window.innerWidth * 0.6 && r.top < 260;
                  });
                  if (bulkDeleteBtn) {
                    bulkDeleteBtn.click();
                    clickedDelete = true;
                  }
                }
              }

              if (!clickedDelete) return false;

              // Confirm any Mercari delete confirmation dialog if shown
              await sleep(500);
              await clickMercariConfirmModal(2800);

              // MANDATORY VERIFICATION: confirm the matched draft row actually disappeared!
              const verifyStart = Date.now();
              while (Date.now() - verifyStart < 6000) {
                await sleep(400);
                if (!document.body.contains(row)) {
                  return true;
                }
                const remaining = getVisibleDraftRows();
                const stillThere = remaining.some(
                  (r) => scoreMercariTitleMatch(r.titleText, [titleText]) >= 0.9
                );
                if (!stillThere) {
                  return true;
                }
              }
              return false;
            };

            // Wait up to 6s for React drafts table to render
            const waitTableStart = Date.now();
            while (Date.now() - waitTableStart < 6000) {
              if (getVisibleDraftRows().length > 0) break;
              const txt = (document.body?.innerText || "").toLowerCase();
              if (txt.includes("no drafts") || txt.includes("0 drafts")) break;
              await sleep(350);
            }

            // Scan up to 6 SPA pages on the current Drafts tab
            const currentUrlObj = new URL(window.location.href);
            const startPage = Math.max(1, Number(currentUrlObj.searchParams.get("page") || 1));

            for (let spaHop = 0; spaHop < 6; spaHop++) {
              const matched = findMatchOnCurrentDraftPage();
              if (matched) {
                showRccHud({
                  title: `${isAutoPilot ? "Auto-Pilot · " : ""}Deleting Mercari Draft (${payload.sku || "SKU"})`,
                  message: `Found draft "${matched.titleText.slice(0, 60)}" — clicking ▾ → Delete...`,
                  tone: "info",
                });
                const deletedOk = await deleteMatchedDraftRow(matched);
                if (deletedOk) {
                  await chrome.runtime.sendMessage({
                    type: "RCC_JOB_STATUS_UPDATE",
                    jobId: job.id,
                    status: "completed",
                    extra: { marketplace: "mercari" },
                  });
                  showRccHud({
                    title: `Deleted Mercari Draft! (${payload.sku || "SKU"})`,
                    message: "Verified removed from Mercari Drafts & synced to Command Center.",
                    tone: "success",
                  });
                  if (isAutoPilot) {
                    await sleep(1800);
                    chrome.runtime.sendMessage({ type: "RCC_CLOSE_SENDER_TAB" });
                  }
                  sendResponse({ ok: true, delisted: true });
                  return;
                }
                await failMercariManualConfirm(
                  `Found draft "${matched.titleText.slice(0, 50)}" but could not verify deletion.`,
                  "Click the ▾ arrow next to List → Delete on the highlighted draft, then tap Mark Delisted below."
                );
                return;
              }

              // Not on this page — check for next page button/link!
              const nextPageNum = startPage + spaHop + 1;
              if (nextPageNum > 8) break;

              const nextPageLink =
                document.querySelector(`a[href*="page=${nextPageNum}"]`) ||
                Array.from(document.querySelectorAll('a, button')).find((el) => {
                  if (el.disabled || !isVisibleEl(el)) return false;
                  const aria = (el.getAttribute("aria-label") || "").toLowerCase();
                  const txt = (el.textContent || "").trim();
                  return (
                    aria.includes("next") ||
                    txt === String(nextPageNum) ||
                    txt === ">" ||
                    txt === "›"
                  );
                });

              if (!nextPageLink) break;

              const nextHref = nextPageLink.getAttribute?.("href") || "";
              if (nextHref && nextHref.includes("page=")) {
                const absNextUrl = nextHref.startsWith("http")
                  ? nextHref
                  : `https://www.mercari.com${nextHref}`;
                await chrome.runtime.sendMessage({
                  type: "RCC_REDIRECT_DELIST_TAB",
                  url: absNextUrl,
                  job,
                  autoPilot: isAutoPilot,
                });
                sendResponse({ ok: true, redirected: true });
                return;
              }

              // SPA pagination click
              const beforeFirstTitle = getVisibleDraftRows()[0]?.titleText || "";
              nextPageLink.click();
              const pageWaitStart = Date.now();
              while (Date.now() - pageWaitStart < 3500) {
                await sleep(350);
                const nowFirst = getVisibleDraftRows()[0]?.titleText || "";
                if (nowFirst && nowFirst !== beforeFirstTitle) break;
              }
            }

            // If we were on Ready to list and didn't find it, also check "Action required" if it has drafts!
            if (
              window.location.pathname.includes("ready-to-list") &&
              !job._checkedActionRequired &&
              Number(job._redirectAttempt || 0) < 8
            ) {
              const actionReqEl = Array.from(document.querySelectorAll("a, button, li, div")).find(
                (el) => {
                  if (!isVisibleEl(el)) return false;
                  const t = (el.innerText || "").replace(/\s+/g, " ").trim();
                  return /^action required\s+[1-9]\d*$/i.test(t);
                }
              );
              if (actionReqEl) {
                const actionHref = actionReqEl.closest("a")?.getAttribute("href");
                await chrome.runtime.sendMessage({
                  type: "RCC_REDIRECT_DELIST_TAB",
                  url: actionHref
                    ? actionHref.startsWith("http")
                      ? actionHref
                      : `https://www.mercari.com${actionHref}`
                    : "https://www.mercari.com/mypage/listings/draft/action-required/?page=1",
                  job: { ...job, _checkedActionRequired: true },
                  autoPilot: isAutoPilot,
                });
                sendResponse({ ok: true, redirected: true });
                return;
              }
            }

            // Not found in Drafts — check Mercari Active Listings too before giving up!
            if (!job._checkedActive && Number(job._redirectAttempt || 0) < 10) {
              await chrome.runtime.sendMessage({
                type: "RCC_REDIRECT_DELIST_TAB",
                url: "https://www.mercari.com/mypage/listings/active/",
                job: { ...job, _checkedDrafts: true, _checkedActive: true },
                autoPilot: isAutoPilot,
              });
              sendResponse({ ok: true, redirected: true });
              return;
            }

            await failMercariManualConfirm(
              `Could not find "${(targetTitles[0] || payload.sku || "item").slice(0, 50)}" in Mercari Drafts or Active Listings.`,
              "Locate this item in Active or Drafts, Deactivate/Delete it, then tap Mark Delisted below."
            );
            return;
          }

          // =========================================================================
          // PATH A2: MERCARI ACTIVE & INACTIVE LISTINGS (/mypage/listings/active|inactive)
          // =========================================================================
          const isMercariActivePage = /\/mypage\/listings\/active/i.test(window.location.pathname);
          const isMercariInactivePage = /\/mypage\/listings\/inactive/i.test(window.location.pathname);

          if (isMercariActivePage || isMercariInactivePage) {
            const folderLabel = isMercariInactivePage ? "Inactive" : "Active";
            showRccHud({
              title: `${isAutoPilot ? "Auto-Pilot · " : ""}Searching Mercari ${folderLabel} (${payload.sku || "SKU"})`,
              message: isMercariInactivePage
                ? `Verifying "${(targetTitles[0] || payload.sku || "item").slice(0, 46)}" is in Inactive folder...`
                : `Looking for "${(targetTitles[0] || payload.sku || "item").slice(0, 48)}" in Active Listings...`,
              tone: "info",
            });

            // Wait up to 7s for Mercari's React Listings table/cards to hydrate
            const actWaitStart = Date.now();
            while (Date.now() - actWaitStart < 7000) {
              const hasItemLinks =
                document.querySelectorAll('a[href*="/us/item/m"], a[href*="/sell/edit/m"]').length > 0;
              const txt = (document.body?.innerText || "").toLowerCase();
              if (
                hasItemLinks ||
                txt.includes("no active listings") ||
                txt.includes("no inactive listings") ||
                txt.includes("0 listings")
              ) {
                break;
              }
              await sleep(350);
            }
            await sleep(500);

            const targetExtId =
              String(payload.externalListingId || "")
                .trim()
                .match(/(m\d{9,13})/i)?.[1]
                ?.toLowerCase() || null;

            const collectActiveMatches = () => {
              const links = Array.from(
                document.querySelectorAll('a[href*="/us/item/m"], a[href*="/sell/edit/m"]')
              );
              const byId = new Map();
              for (const link of links) {
                const href = link.getAttribute("href") || "";
                const idMatch = href.match(/(?:\/us\/item\/|\/sell\/edit\/)(m\d{9,13})/i);
                if (!idMatch) continue;
                const itemId = idMatch[1];
                // Exact externalListingId match is 100% certain!
                if (targetExtId && itemId.toLowerCase() === targetExtId) {
                  return { itemId, title: targetTitles[0] || itemId, score: 1.0 };
                }
                const card =
                  link.closest('li, article, tr, [role="row"], [data-testid*="Listing" i], [data-testid*="Item" i]') ||
                  link.parentElement;
                const imgAlt = (card?.querySelector("img[alt]")?.getAttribute("alt") || "").trim();
                const linkTxt = (link.innerText || link.textContent || "").trim();
                const cardLines = (card?.innerText || "")
                  .split(/\r?\n/)
                  .map((s) => s.trim())
                  .filter(
                    (s) =>
                      s.length >= 4 &&
                      !/^\$[\d,.]+$/.test(s) &&
                      !/^(edit|promote|offer|deactivate|activate|relist|delete|active|inactive|listed|views?|likes?|\d+)$/i.test(s)
                  );
                const candTitle = (
                  (linkTxt.length >= 6 && !/^(edit|view)$/i.test(linkTxt) ? linkTxt : "") ||
                  imgAlt ||
                  cardLines[0] ||
                  ""
                )
                  .replace(/\s+/g, " ")
                  .trim();
                if (!candTitle) continue;
                const score = scoreMercariTitleMatch(candTitle, targetTitles);
                const prev = byId.get(itemId);
                if (!prev || score > prev.score) {
                  byId.set(itemId, { itemId, title: candTitle, score });
                }
              }
              let best = null;
              for (const entry of byId.values()) {
                if (!best || entry.score > best.score) best = entry;
              }
              return best && best.score >= 0.55 ? best : null;
            };

            const setNativeInputValue = (el, val) => {
              const proto =
                el instanceof HTMLInputElement
                  ? window.HTMLInputElement.prototype
                  : window.HTMLTextAreaElement.prototype;
              const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
              if (setter) setter.call(el, val);
              else el.value = val;
              el.dispatchEvent(new Event("input", { bubbles: true }));
              el.dispatchEvent(new Event("change", { bubbles: true }));
            };

            let matchedActive = collectActiveMatches();

            // Try Mercari's My Listings table search box (NEVER the top global header search bar!)
            if (!matchedActive && targetTitles[0]) {
              const searchInput = Array.from(
                document.querySelectorAll(
                  'input[type="search"], input[type="text"], input[placeholder*="search" i], input[aria-label*="search" i]'
                )
              ).find((el) => {
                if (!isVisibleEl(el) || el.closest("#rcc-companion-hud, header, nav")) return false;
                const r = el.getBoundingClientRect();
                return r.top > 75 && r.left > window.innerWidth * 0.35 && r.width >= 120;
              });

              if (searchInput) {
                const rawWords = targetTitles[0]
                  .replace(/[^a-zA-Z0-9\s'-]+/g, " ")
                  .split(/\s+/)
                  .filter((w) => w.length >= 2);
                const queries = [
                  rawWords.slice(0, 4).join(" "),
                  rawWords.slice(0, 2).join(" "),
                ].filter((q, idx, arr) => q.length >= 3 && arr.indexOf(q) === idx);

                for (const q of queries) {
                  searchInput.focus();
                  setNativeInputValue(searchInput, q);
                  searchInput.dispatchEvent(
                    new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true })
                  );
                  searchInput.dispatchEvent(
                    new KeyboardEvent("keyup", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true })
                  );
                  await sleep(2000);
                  matchedActive = collectActiveMatches();
                  if (matchedActive) break;
                }

                // Clear search filter before scroll fallback if search didn't find it
                if (!matchedActive) {
                  setNativeInputValue(searchInput, "");
                  searchInput.dispatchEvent(
                    new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true })
                  );
                  await sleep(1200);
                }
              }
            }

            // Scroll / Load More fallback across listings
            if (!matchedActive) {
              for (let step = 0; step < 8 && !matchedActive; step++) {
                window.scrollTo({ top: document.body.scrollHeight, behavior: "instant" });
                const moreBtn = Array.from(document.querySelectorAll('button, a, [role="button"]')).find((b) => {
                  if (b.disabled || !isVisibleEl(b)) return false;
                  const t = (b.textContent || "").trim().toLowerCase();
                  return t === "load more" || t === "show more" || t === "see more" || t === "next";
                });
                if (moreBtn) moreBtn.click();
                await sleep(1000);
                matchedActive = collectActiveMatches();
              }
            }

            if (isMercariInactivePage) {
              if (matchedActive?.itemId) {
                // 100% positive proof: item is sitting in Mercari's Inactive folder!
                await chrome.runtime.sendMessage({
                  type: "RCC_JOB_STATUS_UPDATE",
                  jobId: job.id,
                  status: "completed",
                  extra: { marketplace: "mercari" },
                });
                showRccHud({
                  title: `Mercari Verified Inactive (${payload.sku || "SKU"})`,
                  message: `Confirmed "${(targetTitles[0] || matchedActive.title || "item").slice(0, 44)}" is in Mercari's Inactive folder — marked delisted!`,
                  tone: "success",
                });
                if (isAutoPilot) {
                  await sleep(1500);
                  chrome.runtime.sendMessage({ type: "RCC_CLOSE_SENDER_TAB" });
                }
                sendResponse({ ok: true, delisted: true });
                return;
              }

              await failMercariManualConfirm(
                `Could not find "${(targetTitles[0] || payload.sku || "item").slice(0, 50)}" in Mercari Active or Inactive Listings.`,
                "Confirm this item is already deleted from Mercari Active Listings, then tap Mark Delisted below."
              );
              return;
            }

            // On Active Listings: if found, open /sell/edit/<itemId>/ to deactivate it!
            if (matchedActive?.itemId) {
              await chrome.runtime.sendMessage({
                type: "RCC_REDIRECT_DELIST_TAB",
                url: `https://www.mercari.com/sell/edit/${matchedActive.itemId}/`,
                job: {
                  ...job,
                  _checkedActive: true,
                  payload: {
                    ...payload,
                    externalListingId: matchedActive.itemId,
                    externalUrl: `https://www.mercari.com/us/item/${matchedActive.itemId}/`,
                  },
                },
                autoPilot: isAutoPilot,
              });
              sendResponse({ ok: true, redirected: true });
              return;
            }

            // Not found in Active Listings — check Mercari's Inactive folder to positively verify it's already delisted!
            if (!job._checkedInactive && Number(job._redirectAttempt || 0) < 10) {
              await chrome.runtime.sendMessage({
                type: "RCC_REDIRECT_DELIST_TAB",
                url: "https://www.mercari.com/mypage/listings/inactive/",
                job: { ...job, _checkedActive: true, _checkedInactive: true },
                autoPilot: isAutoPilot,
              });
              sendResponse({ ok: true, redirected: true });
              return;
            }

            await failMercariManualConfirm(
              `Could not find "${(targetTitles[0] || payload.sku || "item").slice(0, 50)}" in Mercari Active Listings.`,
              "Confirm this item is already deleted from Mercari Active Listings, then tap Mark Delisted below."
            );
            return;
          }

          // =========================================================================
          // PATH B: ACTIVE MERCARI LISTING (/sell/edit/m... or /us/item/m...)
          // =========================================================================
          const findActivateBtn = () =>
            Array.from(document.querySelectorAll('button, [role="button"]')).find(
              (b) =>
                isVisibleEl(b) &&
                /^(?:activate|reactivate|relist)(?:\s+listing|\s+item)?$/i.test(
                  (b.textContent || "").replace(/\s+/g, " ").trim()
                )
            );
          const findDeactivateBtn = () =>
            document.querySelector('button[data-testid="DeactivateButton"]') ||
            Array.from(document.querySelectorAll('button, [role="button"]')).find((b) => {
              if (b.disabled || !isVisibleEl(b)) return false;
              const r = b.getBoundingClientRect();
              return r.width > 40 && r.height > 20 && /^deactivate$/i.test((b.textContent || "").trim());
            });

          const isMercari404Page = (textLower) => {
            const t = (document.title || "").toLowerCase();
            return (
              t.includes("404") ||
              t.includes("not found") ||
              textLower.includes("page not found") ||
              textLower.includes("item is no longer available") ||
              textLower.includes("can't seem to find") ||
              textLower.includes("couldn't find") ||
              textLower.includes("cannot find") ||
              textLower.includes("doesn't exist") ||
              textLower.includes("does not exist") ||
              textLower.includes("page you're looking for") ||
              textLower.includes("something went wrong") ||
              /\b404\b/.test(textLower)
            );
          };

          // Wait up to 4.5s for Mercari's React edit/item page to render
          const mcLoadStart = Date.now();
          while (Date.now() - mcLoadStart < 4500) {
            if (/\/mypage\/listings\/draft/i.test(window.location.pathname)) {
              // Redirected straight into Drafts — re-run handler on Drafts!
              await chrome.runtime.sendMessage({
                type: "RCC_REDIRECT_DELIST_TAB",
                url: window.location.href,
                job,
                autoPilot: isAutoPilot,
              });
              sendResponse({ ok: true, redirected: true });
              return;
            }
            const bodyLowerNow = (document.body?.innerText || "").toLowerCase();
            if (
              findActivateBtn() ||
              findDeactivateBtn() ||
              document.querySelector('a[href*="/sell/edit/"]') ||
              bodyLowerNow.includes("this item has sold") ||
              bodyLowerNow.includes("listing was deleted") ||
              isMercari404Page(bodyLowerNow)
            ) {
              break;
            }
            await sleep(300);
          }

          const bodyLower = (document.body?.innerText || "").toLowerCase();
          const hasExplicitSoldOrInactive =
            Boolean(findActivateBtn()) ||
            bodyLower.includes("this item has sold") ||
            bodyLower.includes("listing was deleted");

          if (hasExplicitSoldOrInactive) {
            await chrome.runtime.sendMessage({
              type: "RCC_JOB_STATUS_UPDATE",
              jobId: job.id,
              status: "completed",
              extra: { marketplace: "mercari" },
            });
            showRccHud({
              title: `Mercari Already Inactive (${payload.sku || "SKU"})`,
              message: "Verified listing is already deactivated or sold — synced back to Command Center.",
              tone: "success",
            });
            if (isAutoPilot) {
              await sleep(1500);
              chrome.runtime.sendMessage({ type: "RCC_CLOSE_SENDER_TAB" });
            }
            sendResponse({ ok: true, delisted: true });
            return;
          }

          // If this URL showed a Mercari 404 / "no longer available" page,
          // search Mercari Active Listings (and Drafts) by title before giving up!
          if (
            isMercari404Page(bodyLower) &&
            !job._checkedActive &&
            Number(job._redirectAttempt || 0) < 4
          ) {
            await chrome.runtime.sendMessage({
              type: "RCC_REDIRECT_DELIST_TAB",
              url: "https://www.mercari.com/mypage/listings/active/",
              job: { ...job, _checkedActive: true },
              autoPilot: isAutoPilot,
            });
            sendResponse({ ok: true, redirected: true });
            return;
          }

          // If on public item page (/us/item/m...), click Edit to open /sell/edit/m...
          if (!window.location.pathname.includes("/sell/edit")) {
            const editLink = document.querySelector('a[href*="/sell/edit/"]');
            if (editLink) {
              editLink.click();
              await sleep(2200);
            } else {
              await clickButtonByText([/^edit$/i, /^edit listing$/i], 2500);
              await sleep(2200);
            }
          }

          window.scrollTo({ top: document.body.scrollHeight, behavior: "smooth" });
          await sleep(700);

          const deactivateBtn = findDeactivateBtn();
          let clickedEnd = false;
          if (deactivateBtn) {
            deactivateBtn.scrollIntoView({ block: "center" });
            await sleep(200);
            deactivateBtn.click();
            clickedEnd = true;
          } else {
            clickedEnd = await clickButtonByText([/^deactivate$/i, /^delete listing$/i], 3000);
          }

          if (clickedEnd) {
            try {
              await chrome.runtime.sendMessage({
                type: "RCC_WATCH_DELIST_SUCCESS",
                jobId: job.id,
                marketplace: "mercari",
                autoPilot: isAutoPilot,
              });
            } catch {
              // ignore
            }
            await sleep(500);
            await clickMercariConfirmModal(3000);

            // MANDATORY VERIFICATION: verify Activate button appears, inactive toast, or navigation off /sell/edit
            let verifiedInactive = false;
            const verifyStart = Date.now();
            while (Date.now() - verifyStart < 6500) {
              await sleep(400);
              if (findActivateBtn()) {
                verifiedInactive = true;
                break;
              }
              if (!window.location.pathname.includes("/sell/edit")) {
                verifiedInactive = true;
                break;
              }
              const txtNow = (document.body?.innerText || "").toLowerCase();
              if (
                txtNow.includes("item deactivated") ||
                txtNow.includes("listing deactivated") ||
                txtNow.includes("listing is inactive") ||
                txtNow.includes("item is inactive") ||
                txtNow.includes("listing was deleted")
              ) {
                verifiedInactive = true;
                break;
              }
            }

            if (verifiedInactive) {
              await chrome.runtime.sendMessage({
                type: "RCC_JOB_STATUS_UPDATE",
                jobId: job.id,
                status: "completed",
                extra: { marketplace: "mercari" },
              });
              showRccHud({
                title: `Deactivated on Mercari! (${payload.sku || "SKU"})`,
                message: "Verified hidden from buyers & synced to Command Center.",
                tone: "success",
              });
              if (isAutoPilot) {
                await sleep(1800);
                chrome.runtime.sendMessage({ type: "RCC_CLOSE_SENDER_TAB" });
              }
              sendResponse({ ok: true, delisted: true });
              return;
            }
          }

          await failMercariManualConfirm(
            "Could not verify Mercari deactivation on this page.",
            "Click Deactivate (or Delete in Drafts) on this page, then tap Mark Delisted below."
          );
          return;
        }

        // Dedicated Mercari Prepaid Shipping Updater (/sell/edit/m.../)
        if (payload.operation === "fix_mercari_shipping") {
          const debugLog = [];
          const mercariHelpers = {
            waitForSelector,
            setNativeValue,
            sleep,
            clickMatchingOption,
            clickButtonByText,
            selectNativeOption,
          };

          showRccHud({
            title: `${isAutoPilot ? "Auto-Pilot · " : ""}Mercari Prepaid Fix (${payload.sku || "SKU"})`,
            message: "Checking Delivery settings & switching to Buyer pays + Mercari prepaid label...",
            tone: "info",
          });

          // Wait up to 25s for Mercari's /sell/edit/ SPA to finish hydrating (early exit on 404 or login wall)
          let editFormReady = false;
          let hit404 = false;
          let hitLogin = false;
          const loadStart = Date.now();
          for (let waitTick = 0; waitTick < 50; waitTick++) {
            const hasForm = Boolean(
              document.querySelector(
                'input[data-testid="Title"], input[data-testid="Price"], [data-testid="SelectShipping"], button[data-testid="UpdateButton"], button[data-testid="ListButton"], input[name="price"]'
              )
            );
            if (hasForm) {
              editFormReady = true;
              break;
            }
            const txtNow = (document.body?.innerText || "").toLowerCase();
            if (
              /sign in to mercari|log in to mercari/i.test(txtNow) ||
              window.location.pathname.includes("/login")
            ) {
              hitLogin = true;
              break;
            }
            if (/404 error|sorry this page couldn.?t be found/i.test(txtNow)) {
              hit404 = true;
              break;
            }
            if (waitTick === 10) {
              showRccHud({
                title: `${isAutoPilot ? "Auto-Pilot · " : ""}Mercari Prepaid Fix (${payload.sku || "SKU"})`,
                message: "Waiting for Mercari edit page to finish loading...",
                tone: "info",
              });
            }
            await sleep(500);
          }

          if (editFormReady) {
            debugLog.push(`EditForm: hydrated in ${Math.round((Date.now() - loadStart) / 100) / 10}s`);
            // Wait up to 6s more for Delivery/Shipping section to render inside the edit form
            for (let shipWait = 0; shipWait < 12; shipWait++) {
              const hasShipDom =
                Boolean(document.querySelector('[data-testid="SelectShipping"], [data-testid*="Shipping" i], [data-testid*="Delivery" i]')) ||
                /shipping method|prepaid label|ship on your own|offer buyers free shipping/i.test(
                  document.body?.innerText || ""
                );
              if (hasShipDom) break;
              await sleep(500);
            }
            await sleep(800);
          } else {
            debugLog.push(`EditForm: not ready after ${Math.round((Date.now() - loadStart) / 100) / 10}s (404=${hit404}, login=${hitLogin})`);
          }
          await dismissMercariTemplatesModal(sleep, debugLog);

          const bodyLower = (document.body?.innerText || "").toLowerCase();
          if (
            hitLogin ||
            /sign in to mercari|log in to mercari/i.test(bodyLower) ||
            window.location.pathname.includes("/login")
          ) {
            await chrome.runtime.sendMessage({
              type: "RCC_JOB_STATUS_UPDATE",
              jobId: job.id,
              status: "needs_user_confirm",
              extra: { errorMessage: "Mercari session signed out — log in and retry." },
            });
            showRccHud({
              title: "Mercari Login Required",
              message: "Sign in to Mercari, then retry the Prepaid Label fix.",
              tone: "error",
            });
            sendResponse({ ok: false, error: "Mercari login required" });
            return;
          }

          if (hit404 || /404 error|sorry this page couldn.?t be found/i.test(bodyLower)) {
            const msg404 =
              "Mercari returned 404 Not Found for this listing ID — it may have been deleted or relisted under a new Mercari ID.";
            await chrome.runtime.sendMessage({
              type: "RCC_JOB_STATUS_UPDATE",
              jobId: job.id,
              status: "needs_user_confirm",
              extra: { errorMessage: msg404 },
            });
            showRccHud({
              title: `Mercari 404 (${payload.sku || "SKU"})`,
              message: msg404,
              tone: "error",
            });
            sendResponse({ ok: false, error: msg404 });
            return;
          }

          // Snapshot existing Size BEFORE touching Category or Shipping (Mercari wipes Size on edit!)
          const initialPageSize = readCurrentMercariSizeText();
          if (initialPageSize) {
            debugLog.push(`Size: snapshotted initial "${initialPageSize}"`);
          }

          // Unlock SelectShipping ONLY when Mercari actually disabled it or cleared Category
          const getEditCategoryText = () => {
            const direct = document.querySelector(
              '[data-testid="CategoryDropdown"], select[data-testid="CategoryId"], div[data-testid="Category"], input[data-testid="Category"], button[aria-label*="Category" i], input[placeholder*="category" i]'
            );
            if (direct) {
              const t = (direct.value || direct.textContent || "").replace(/\s+/g, " ").trim();
              if (t && !/^select(?:\s+a)?\s+category$/i.test(t) && !/^category$/i.test(t)) return t;
            }
            const catLabel = Array.from(document.querySelectorAll("label, p, span, div, h3, h4")).find((el) => {
              if (el.closest("#rcc-companion-hud") || el.children.length > 0) return false;
              return /^category$/i.test((el.textContent || "").trim());
            });
            if (catLabel) {
              let box = catLabel.parentElement;
              for (let d = 0; d < 3 && box; d++) {
                const ctrl = Array.from(
                  box.querySelectorAll('button, input, [role="button"], [role="combobox"], div')
                ).find((c) => {
                  if (c === catLabel || c.contains(catLabel) || c.closest("#rcc-companion-hud")) return false;
                  const r = c.getBoundingClientRect();
                  if (r.width < 120 || r.height < 26 || r.height > 76) return false;
                  const t = (c.value || c.textContent || "").replace(/\s+/g, " ").trim();
                  return t.includes(">") && t.length < 140;
                });
                if (ctrl) return (ctrl.value || ctrl.textContent || "").replace(/\s+/g, " ").trim();
                box = box.parentElement;
              }
            }
            return "";
          };

          const getEditSelectShipping = () => document.querySelector('[data-testid="SelectShipping"]');
          const isEditSelectShippingLocked = () => {
            // Never treat as locked if Shipping weight/carrier modal is already open
            if (/how heavy will the package be|fit in a shoebox/i.test(document.body?.innerText || "")) {
              return false;
            }
            const el = getEditSelectShipping();
            if (!el) return false;
            if (el.disabled || el.getAttribute("aria-disabled") === "true") return true;
            // Mercari sometimes keeps "Add title and category..." as placeholder even when clickable — only treat as locked if Category is actually blank
            const txt = `${el.value || ""} ${el.getAttribute("placeholder") || ""} ${el.textContent || ""}`
              .replace(/\s+/g, " ")
              .trim();
            return /add title and category/i.test(txt) && !getEditCategoryText();
          };

          const finishEditCategoryModal = async () => {
            for (let guard = 0; guard < 4; guard++) {
              const modalHeader = Array.from(document.querySelectorAll("h1, h2, h3, h4, div, p, span")).find((el) => {
                if (el.closest("#rcc-companion-hud") || el.children.length > 0) return false;
                const r = el.getBoundingClientRect();
                if (r.width === 0 || r.height === 0) return false;
                return /^category$/i.test((el.textContent || "").trim()) && r.left > 200;
              });
              if (!modalHeader) break;
              let modal = modalHeader.parentElement;
              for (let up = 0; up < 5 && modal && modal.getBoundingClientRect().height < 260; up++) {
                modal = modal.parentElement;
              }
              if (!modal) break;
              const rows = Array.from(
                modal.querySelectorAll('button, li, [role="option"], [role="button"], div')
              ).filter((el) => {
                if (el.closest("#rcc-companion-hud") || el.children.length > 3) return false;
                const r = el.getBoundingClientRect();
                if (r.width < 100 || r.height < 24 || r.height > 72) return false;
                const t = (el.textContent || "").replace(/\s+/g, " ").trim();
                return t.length > 0 && t.length < 60 && !/^category$/i.test(t) && !/^back$/i.test(t);
              });
              const fallbackRow =
                rows.find((el) => {
                  const t = (el.textContent || "").replace(/\s+/g, " ").trim();
                  return /^other$/i.test(t) || /^all\s+[a-z]/i.test(t);
                }) || rows[rows.length - 1];
              if (fallbackRow) {
                fallbackRow.click();
                debugLog.push(`CategoryCheck: finished modal via "${(fallbackRow.textContent || "").trim()}"`);
                await sleep(500);
              } else {
                const closeBtn = modal.querySelector('button[aria-label*="close" i], button');
                if (closeBtn) closeBtn.click();
                await sleep(400);
                break;
              }
            }
          };

          const ensureMercariTitleAndCategoryReady = async () => {
            if (!isEditSelectShippingLocked()) return true;

            // 1. Wait up to 2.5s in case Mercari is still hydrating Category/Title from its API
            for (let i = 0; i < 5; i++) {
              await sleep(500);
              if (!isEditSelectShippingLocked()) {
                debugLog.push("CategoryCheck: SelectShipping unlocked after hydration wait");
                return true;
              }
            }

            // 2. Verify Title is populated (fill if blank; nudge input event to wake suggested categories)
            const titleEl = document.querySelector('input[data-testid="Title"], input[name="name"]');
            const currentTitle = (titleEl?.value || "").trim();
            if (titleEl && !currentTitle && payload.mappedTitle) {
              setNativeValue(titleEl, String(payload.mappedTitle).slice(0, 80));
              debugLog.push("CategoryCheck: restored empty Title");
              await sleep(600);
            } else if (titleEl && currentTitle) {
              titleEl.dispatchEvent(new Event("input", { bubbles: true }));
              await sleep(500);
            }

            if (!isEditSelectShippingLocked()) {
              debugLog.push("CategoryCheck: SelectShipping unlocked after Title refresh");
              return true;
            }

            const existingCat = getEditCategoryText();
            debugLog.push(
              `CategoryCheck: SelectShipping locked (titleLen=${(titleEl?.value || "").trim().length}, cat="${existingCat.slice(0, 50)}")`
            );

            // 3. Click a Mercari suggested category chip (e.g. "Men > Shoes > Boots") if shown
            const suggestedChip = Array.from(
              document.querySelectorAll('button, [role="button"], [role="option"], li, div')
            ).find((el) => {
              if (el.closest("#rcc-companion-hud") || el.children.length > 3) return false;
              const r = el.getBoundingClientRect();
              if (r.width < 90 || r.height < 22 || r.height > 72) return false;
              const t = (el.textContent || "").replace(/\s+/g, " ").trim();
              if (t.length < 6 || t.length > 120) return false;
              if (/shipping|delivery|prepaid|template/i.test(t)) return false;
              if (existingCat && t === existingCat) return false;
              return /[a-z0-9]\s*(?:>|›)\s*[a-z0-9]/i.test(t);
            });
            if (suggestedChip) {
              suggestedChip.scrollIntoView({ block: "center" });
              await sleep(150);
              suggestedChip.click();
              debugLog.push(
                `CategoryCheck: clicked suggested chip "${(suggestedChip.textContent || "").replace(/\s+/g, " ").trim().slice(0, 60)}"`
              );
              await sleep(900);
              if (!isEditSelectShippingLocked()) return true;
            }

            // 4. Open Category dropdown and select matching department/levels (fallback "Other")
            const liveTitleStr = `${titleEl?.value || ""} ${payload.mappedTitle || ""} ${payload.categoryHint || ""}`.toLowerCase();
            const hintParts = String(payload.categoryHint || "")
              .split(/\s*(?:>|›|\/)\s*/)
              .map((s) => s.trim())
              .filter(Boolean);

            const inferredTop = [];
            if (/\b(women|woman|womens|ladies|bra|dress|blouse|skirt|heels|handbag|purse)\b/i.test(liveTitleStr)) {
              inferredTop.push("Women");
            }
            if (/\b(men|mens|man's|necktie|boxers)\b/i.test(liveTitleStr)) {
              inferredTop.push("Men");
            }
            if (/\b(kids|kid|youth|toddler|baby|infant|boys|girls|onesie)\b/i.test(liveTitleStr)) {
              inferredTop.push("Kids");
            }
            if (/\b(perfume|parfum|cologne|makeup|skincare|cosmetic|beauty|fragrance|shampoo|lotion)\b/i.test(liveTitleStr)) {
              inferredTop.push("Beauty");
            }
            if (/\b(electronics|camera|gps|garmin|console|nintendo|playstation|xbox|audio|headphone|speaker|laptop|tablet|phone|router|tv|dvd|vcr|remote)\b/i.test(liveTitleStr)) {
              inferredTop.push("Electronics");
            }
            if (/\b(toy|plush|lego|doll|action figure|funko|pokemon|collectible|board game|puzzle|barbie)\b/i.test(liveTitleStr)) {
              inferredTop.push("Toys & collectibles");
            }
            if (/\b(home|kitchen|mug|cup|glass|bowl|plate|decor|bedding|blanket|towel|candle|lamp|vase|pillow|cookware)\b/i.test(liveTitleStr)) {
              inferredTop.push("Home");
            }
            if (/\b(sport|golf|baseball|basketball|football|camping|hiking|fishing|bike|cycling|fitness|gym|outdoor)\b/i.test(liveTitleStr)) {
              inferredTop.push("Sports & outdoors");
            }
            if (/\b(book|novel|comic|magazine|textbook)\b/i.test(liveTitleStr)) {
              inferredTop.push("Books");
            }
            if (/\b(vintage|antique)\b/i.test(liveTitleStr)) {
              inferredTop.push("Vintage & collectibles");
            }

            const topLevelCandidates = Array.from(new Set([...hintParts.slice(0, 2), ...inferredTop, "Other"]));
            const catSequence = [topLevelCandidates];
            if (hintParts.length > 1) {
              for (const seg of hintParts.slice(1, 3)) {
                catSequence.push([seg, "Other"]);
              }
            } else {
              catSequence.push(["Other"]);
            }

            await selectDropdownSequence(
              [
                '[data-testid="CategoryDropdown"]',
                'select[data-testid="CategoryId"]',
                'button[aria-label*="Category" i]',
                'div[data-testid="Category"]',
                'input[data-testid="Category"]',
                'input[placeholder*="category" i]',
              ],
              catSequence,
              [/^select(?:\s+a)?\s+category/i],
              debugLog
            );
            await sleep(450);
            await finishEditCategoryModal();

            for (let w = 0; w < 5; w++) {
              await sleep(500);
              if (!isEditSelectShippingLocked()) {
                debugLog.push(`CategoryCheck: unlocked SelectShipping (cat="${getEditCategoryText().slice(0, 60)}")`);
                return true;
              }
            }
            debugLog.push(`CategoryCheck: SelectShipping still locked (cat="${getEditCategoryText().slice(0, 60)}")`);
            return !isEditSelectShippingLocked();
          };

          await ensureMercariTitleAndCategoryReady();

          let shippingVerified = await ensureMercariShippingSelected(
            payload,
            mercariHelpers,
            debugLog,
            false
          );
          if (!shippingVerified) {
            await ensureMercariTitleAndCategoryReady();
            shippingVerified = await ensureMercariShippingSelected(
              payload,
              mercariHelpers,
              debugLog,
              true
            );
          }

          await disableMercariSmartPricing(sleep, debugLog);
          await dismissMercariTemplatesModal(sleep, debugLog);

          // Mercari automatically resets Size whenever a listing is edited — proactively restore/fill Size BEFORE clicking Update!
          const sizeCtrlBeforeUpdate = findMercariSizeControl();
          if (sizeCtrlBeforeUpdate) {
            const currentSizeNow = readCurrentMercariSizeText();
            if (!currentSizeNow) {
              const liveTitleForSize =
                document.querySelector('input[data-testid="Title"], input[name="name"]')?.value ||
                payload.mappedTitle ||
                "";
              const preferredSize = initialPageSize || payload.size || "";
              debugLog.push(
                `Size: blank before Update — restoring "${preferredSize || "(from title/specifics)"}"`
              );
              let restoredSize = await selectMercariSize(
                preferredSize,
                liveTitleForSize,
                payload.itemSpecifics || {},
                mercariHelpers,
                debugLog
              );
              if (!restoredSize && initialPageSize && payload.size && initialPageSize !== payload.size) {
                restoredSize = await selectMercariSize(
                  payload.size,
                  liveTitleForSize,
                  payload.itemSpecifics || {},
                  mercariHelpers,
                  debugLog
                );
              }
              if (!restoredSize) {
                restoredSize = await selectMercariSize(
                  "One Size",
                  liveTitleForSize,
                  payload.itemSpecifics || {},
                  mercariHelpers,
                  debugLog
                );
              }
              if (restoredSize) {
                await sleep(400);
              }
            } else {
              debugLog.push(`Size: verified "${currentSizeNow}" before Update`);
            }
          }

          const isEnabledBtn = (b) =>
            Boolean(b) &&
            !b.disabled &&
            b.getAttribute("aria-disabled") !== "true" &&
            !b.closest("#rcc-companion-hud");

          const findUpdateBtn = () => {
            const byTestId =
              document.querySelector('button[data-testid="UpdateButton"]') ||
              document.querySelector('button[data-testid="SaveButton"]') ||
              document.querySelector('button[data-testid="ListButton"]');
            if (isEnabledBtn(byTestId)) return byTestId;

            const allBtns = Array.from(document.querySelectorAll('button, [role="button"]')).filter(
              (b) => !b.closest("#rcc-companion-hud")
            );
            const matchByText = allBtns.find((b) => {
              if (!isEnabledBtn(b)) return false;
              const r = b.getBoundingClientRect();
              if (r.width < 60 || r.height < 26) return false;
              const t = (b.textContent || "").replace(/\s+/g, " ").trim();
              if (/draft|deactivate|delete|cancel|remove|close/i.test(t)) return false;
              return /^(?:update(?:\s+(?:item|listing|changes))?|save(?:\s+(?:changes|item|listing|&\s*update))?|list(?:\s+item)?)$/i.test(
                t
              );
            });
            if (matchByText) return matchByText;

            const submitBtn = allBtns.find((b) => {
              if (!isEnabledBtn(b) || b.getAttribute("type") !== "submit") return false;
              const t = (b.textContent || "").replace(/\s+/g, " ").trim();
              return !/draft|deactivate|delete|cancel|remove|close/i.test(t);
            });
            return submitBtn || null;
          };

          const wasAlreadyPrepaid = debugLog.some((l) => /already verified/i.test(l));
          let updateErr = "";
          if (shippingVerified) {
            // Scroll toward bottom & wait up to 2.5s for Mercari to enable Update after shipping modal closes
            window.scrollTo({ top: document.body.scrollHeight, behavior: "instant" });
            let updateBtn = null;
            for (let tries = 0; tries < 6; tries++) {
              await sleep(400);
              updateBtn = findUpdateBtn();
              if (updateBtn) break;
            }

            if (updateBtn) {
              let confirmedSaved = false;
              for (let submitAttempt = 0; submitAttempt < 2; submitAttempt++) {
                updateErr = "";
                const btnToClick = submitAttempt === 0 ? updateBtn : findUpdateBtn();
                if (!btnToClick) break;
                btnToClick.scrollIntoView({ block: "center" });
                await sleep(250);
                btnToClick.click();
                debugLog.push(
                  `Clicked "${(btnToClick.textContent || "Update").replace(/\s+/g, " ").trim()}" (tid=${btnToClick.getAttribute("data-testid") || "none"})`
                );
                await sleep(1200);
                await dismissMercariTemplatesModal(sleep, debugLog);
                await clickButtonByText([/^update anyway$/i, /^confirm$/i, /^save$/i], 1400);

                // Wait up to 9s for Mercari to save & navigate off /sell/edit/, show confirmation, or disable Update
                for (let w = 0; w < 18; w++) {
                  await sleep(500);
                  if (!window.location.pathname.includes("/sell/edit")) {
                    confirmedSaved = true;
                    break;
                  }
                  const txtNow = (document.body?.innerText || "").toLowerCase();
                  if (
                    txtNow.includes("listing updated") ||
                    txtNow.includes("item updated") ||
                    txtNow.includes("changes saved")
                  ) {
                    confirmedSaved = true;
                    break;
                  }
                  const err = detectMercariValidationError();
                  if (err) {
                    updateErr = err;
                    break;
                  }
                  if (w >= 4 && !findUpdateBtn()) {
                    confirmedSaved = true;
                    break;
                  }
                }

                if (confirmedSaved) break;

                // Auto-heal missing Size or Brand on older Mercari listings when Mercari now requires them on edit!
                if (submitAttempt === 0 && updateErr) {
                  let healed = false;
                  if (/size/i.test(updateErr)) {
                    const liveTitle =
                      document.querySelector('input[data-testid="Title"], input[name="name"]')?.value ||
                      payload.mappedTitle ||
                      "";
                    const pickedSize = await selectMercariSize(
                      initialPageSize || payload.size || "",
                      liveTitle,
                      payload.itemSpecifics || {},
                      mercariHelpers,
                      debugLog
                    );
                    if (!pickedSize) {
                      // Fallback to "One Size" for hats/accessories/items without an explicit size token
                      await selectMercariSize(
                        "One Size",
                        liveTitle,
                        payload.itemSpecifics || {},
                        mercariHelpers,
                        debugLog
                      );
                    }
                    healed = true;
                  }
                  if (/brand/i.test(updateErr)) {
                    const noBrandBtn = Array.from(
                      document.querySelectorAll('button, [role="button"]')
                    ).find((el) =>
                      /^no brand\s*\/\s*not sure$/i.test((el.textContent || "").replace(/\s+/g, " ").trim())
                    );
                    if (noBrandBtn) {
                      noBrandBtn.scrollIntoView({ block: "center" });
                      await sleep(150);
                      noBrandBtn.click();
                      await sleep(450);
                      debugLog.push('Auto-healed missing Brand -> "No brand / Not sure"');
                      healed = true;
                    }
                  }
                  if (healed) {
                    await sleep(400);
                    continue;
                  }
                }
                break;
              }

              if (!confirmedSaved && !updateErr) {
                const lateErr = detectMercariValidationError();
                if (lateErr) {
                  updateErr = lateErr;
                } else if (wasAlreadyPrepaid) {
                  confirmedSaved = true;
                } else {
                  updateErr =
                    "Mercari did not confirm the Update save — check for any highlighted required field and click Update.";
                }
              }

              if (confirmedSaved && !updateErr) {
                await chrome.runtime.sendMessage({
                  type: "RCC_JOB_STATUS_UPDATE",
                  jobId: job.id,
                  status: "completed",
                  extra: {
                    marketplace: "mercari",
                    mercariShippingStatus: "prepaid_verified",
                    mercariShippingDetail: "Buyer pays · Mercari prepaid label",
                  },
                });
                showRccHud({
                  title: `Mercari Prepaid Verified! (${payload.sku || "SKU"})`,
                  message: "Updated to Buyer pays + Mercari prepaid label & synced to Command Center.",
                  tone: "success",
                });
                if (isAutoPilot) {
                  await sleep(1600);
                  chrome.runtime.sendMessage({ type: "RCC_CLOSE_SENDER_TAB" });
                }
                sendResponse({ ok: true, mercariShippingStatus: "prepaid_verified" });
                return;
              }
            } else if (wasAlreadyPrepaid) {
              // Already on Prepaid label with no changes needed -> Update button disabled
              await chrome.runtime.sendMessage({
                type: "RCC_JOB_STATUS_UPDATE",
                jobId: job.id,
                status: "completed",
                extra: {
                  marketplace: "mercari",
                  mercariShippingStatus: "prepaid_verified",
                  mercariShippingDetail: "Already on Buyer pays · Mercari prepaid label",
                },
              });
              showRccHud({
                title: `Already Mercari Prepaid ✓ (${payload.sku || "SKU"})`,
                message: "Verified Buyer pays + Mercari prepaid label (no edit needed).",
                tone: "success",
              });
              if (isAutoPilot) {
                await sleep(1400);
                chrome.runtime.sendMessage({ type: "RCC_CLOSE_SENDER_TAB" });
              }
              sendResponse({ ok: true, mercariShippingStatus: "prepaid_verified" });
              return;
            } else {
              const pageBtns = Array.from(document.querySelectorAll('button, [role="button"]'))
                .filter((b) => !b.closest("#rcc-companion-hud"))
                .map((b) => {
                  const t = (b.textContent || "").replace(/\s+/g, " ").trim().slice(0, 30);
                  const tid = b.getAttribute("data-testid") || "";
                  const dis = b.disabled || b.getAttribute("aria-disabled") === "true" ? ":DISABLED" : "";
                  return `${t || tid || "btn"}${tid ? `(${tid})` : ""}${dis}`;
                })
                .filter(Boolean)
                .slice(-10);
              debugLog.push(`PageButtons=[${pageBtns.join(", ")}]`);
              updateErr =
                detectMercariValidationError() ||
                "Mercari Update button stayed disabled after changing shipping — check any required field and click Update.";
            }
          }

          const pauseReason =
            updateErr ||
            "Could not verify Buyer pays + Mercari prepaid label on this edit page.";
          await chrome.runtime.sendMessage({
            type: "RCC_JOB_STATUS_UPDATE",
            jobId: job.id,
            status: "needs_user_confirm",
            extra: { errorMessage: pauseReason },
          });
          showRccHud({
            title: `Check Mercari Shipping (${payload.sku || "SKU"})`,
            message: `${pauseReason} Pick Prepaid label → Offer buyers free shipping: No → click Update, then tap Mark Prepaid below.`,
            tone: "confirm",
            actionLabel: "Mark Prepaid Manually",
            onAction: async () => {
              await chrome.runtime.sendMessage({
                type: "RCC_JOB_STATUS_UPDATE",
                jobId: job.id,
                status: "completed",
                extra: {
                  marketplace: "mercari",
                  mercariShippingStatus: "prepaid_verified",
                  mercariShippingDetail: "Manually updated to Mercari prepaid label",
                },
              });
              showRccHud({
                title: "Marked Prepaid ✓",
                message: "Synced back to Command Center.",
                tone: "success",
              });
            },
            secondaryLabel: "Copy Mercari Debug Info",
            onSecondaryAction: async () => {
              const txt = `Mercari v1.1.84 Shipping Fix Debug:\n${debugLog.join("\n")}\nReason: ${pauseReason}`;
              try {
                await navigator.clipboard.writeText(txt);
                const btn = document.getElementById("rcc-hud-secondary");
                if (btn) btn.textContent = "Copied! Paste into chat";
              } catch {
                alert(txt);
              }
            },
          });
          sendResponse({ ok: true, needsConfirm: true });
          return;
        }

        // Tell background worker right away to watch this tab for live publish redirect!
        chrome.runtime.sendMessage({
          type: "RCC_WATCH_PUBLISH_SUCCESS",
          jobId: job.id,
          marketplace: "mercari",
          sku: payload.sku || job.item_sku || "",
          title: payload.mappedTitle || job.item_title || "",
          listedPrice: Math.max(5, Math.round(Number(payload.suggestedPrice || 0))),
          autoPilot: isAutoPilot,
        });

        showRccHud({
          title: `${isAutoPilot ? "Auto-Pilot · " : ""}Mercari (${payload.sku || "SKU"})`,
          message: `Uploading ${(payload.imageUrls || []).length} eBay photos & filling title, description, condition, and price...`,
          tone: "info",
        });

        // 1. Inject up to 12 full-res photos
        const fileInput = await waitForSelector(
          ['input[type="file"][multiple]', 'input[type="file"]'],
          4000
        );
        const uploadedCount = await injectImageBlobs(
          fileInput,
          payload.imageUrls || [],
          12,
          { squarePad: true }
        );

        // 2. Fill Title (<=80) & Description (<=1000)
        const titleInput = await waitForSelector([
          'input[data-testid="Title"]',
          'input[name="name"]',
          'input[placeholder*="What are you selling"]',
        ]);
        if (titleInput && payload.mappedTitle) {
          setNativeValue(titleInput, String(payload.mappedTitle).slice(0, 80));
        }

        const descInput = await waitForSelector(
          [
            'textarea[data-testid="Description"]',
            'textarea[name="description"]',
            'textarea[placeholder*="Describe your item"]',
          ],
          4000
        );
        if (descInput && payload.descriptionPlain) {
          setNativeValue(descInput, String(payload.descriptionPlain).slice(0, 1000));
        }

        // Wait for Mercari's smart auto-category & shipping recommendation to settle
        await sleep(1800);

        const debugLog = [];

        // Helper: detect if Mercari already auto-populated Category (e.g. "Home > Seasonal decor > ...")
        const getMercariCategoryText = () => {
          const direct = document.querySelector(
            '[data-testid="CategoryDropdown"], select[data-testid="CategoryId"], div[data-testid="Category"], button[aria-label*="Category"]'
          );
          if (direct) {
            const t = (direct.value || direct.textContent || "").replace(/\s+/g, " ").trim();
            if (t && !/^select category$/i.test(t) && !/^category$/i.test(t)) return t;
          }
          // Locate the "Category" label and inspect the dropdown box right next to / below it
          const catLabel = Array.from(
            document.querySelectorAll("label, p, span, div, h3, h4")
          ).find((el) => {
            if (el.closest("#rcc-companion-hud") || el.children.length > 0) return false;
            return /^category$/i.test((el.textContent || "").trim());
          });
          if (catLabel) {
            let box = catLabel.parentElement;
            for (let d = 0; d < 3 && box; d++) {
              const ctrl = Array.from(
                box.querySelectorAll('button, input, [role="button"], [role="combobox"], div')
              ).find((c) => {
                if (c === catLabel || c.contains(catLabel)) return false;
                const r = c.getBoundingClientRect();
                if (r.width < 120 || r.height < 28 || r.height > 76) return false;
                const t = (c.value || c.textContent || "").replace(/\s+/g, " ").trim();
                return t.includes(">") && t.length < 140;
              });
              if (ctrl) {
                return (ctrl.value || ctrl.textContent || "").replace(/\s+/g, " ").trim();
              }
              box = box.parentElement;
            }
          }
          return "";
        };

        // Helper: if Mercari's Category modal was left open mid-tree, click "Other" (or "All ...") to finish & unlock Shipping
        const finishOpenCategoryModal = async () => {
          for (let guard = 0; guard < 3; guard++) {
            const modalHeader = Array.from(
              document.querySelectorAll("h1, h2, h3, h4, div, p, span")
            ).find((el) => {
              if (el.closest("#rcc-companion-hud") || el.children.length > 0) return false;
              const r = el.getBoundingClientRect();
              if (r.width === 0 || r.height === 0) return false;
              // Modal header "Category" is centered near top of the modal dialog
              return /^category$/i.test((el.textContent || "").trim()) && r.left > 200;
            });
            if (!modalHeader) break;
            let modal = modalHeader.parentElement;
            for (let up = 0; up < 5 && modal && modal.getBoundingClientRect().height < 260; up++) {
              modal = modal.parentElement;
            }
            if (!modal) break;
            const fallbackRow = Array.from(
              modal.querySelectorAll('button, li, [role="option"], [role="button"], div')
            ).find((el) => {
              const r = el.getBoundingClientRect();
              if (r.width < 100 || r.height < 24 || r.height > 72) return false;
              const t = (el.textContent || "").replace(/\s+/g, " ").trim();
              return /^other$/i.test(t) || /^all\s+[a-z]/i.test(t);
            });
            if (fallbackRow) {
              fallbackRow.click();
              debugLog.push(`Category modal: finished via "${(fallbackRow.textContent || "").trim()}"`);
              await sleep(500);
            } else {
              // Close button fallback if nothing selectable
              const closeBtn = modal.querySelector('button[aria-label*="close" i], button');
              if (closeBtn) closeBtn.click();
              await sleep(400);
              break;
            }
          }
        };

        // 3. Category — NEVER clobber Mercari's smart auto-filled category ("A > B > C")!
        const catLevels = [sc.department, sc.category, sc.subcategory].filter(Boolean);
        let autoCatTxt = getMercariCategoryText();
        if (!autoCatTxt) {
          // Give Mercari's smart category one more beat if still loading
          await sleep(800);
          autoCatTxt = getMercariCategoryText();
        }
        if (autoCatTxt) {
          debugLog.push(`Category: Mercari auto-filled ("${autoCatTxt.slice(0, 50)}")`);
        } else if (catLevels.length > 0) {
          await selectDropdownSequence(
            [
              '[data-testid="CategoryDropdown"]',
              'select[data-testid="CategoryId"]',
              'button[aria-label*="Category"]',
              'div[data-testid="Category"]',
            ],
            catLevels,
            [/^select category/i],
            debugLog
          );
          await sleep(400);
          await finishOpenCategoryModal();
          await sleep(600);
        }

        // Dismiss Mercari "Templates" popup if it opened
        await dismissMercariTemplatesModal(sleep, debugLog);

        // 4. Brand (select real brand or Mercari's "No brand / Not sure" unbranded pill)
        const mercariHelpers = {
          waitForSelector,
          setNativeValue,
          sleep,
          clickMatchingOption,
          clickButtonByText,
          selectNativeOption,
        };
        await selectMercariBrand(payload.brand || "", mercariHelpers, debugLog, false);

        // 5. Condition card ("New", "Like new", "Good", "Fair", "Poor")
        const targetCond = sc.conditionLabel || payload.condition || "Good";
        const conditionMatched = await selectMercariConditionCard(
          targetCond,
          sleep,
          debugLog
        );

        // 5.2 Size (required for Shoes, Clothing, Kids, etc. — skips automatically if not shown)
        await dismissMercariTemplatesModal(sleep, debugLog);
        const sizeMatched = await selectMercariSize(
          sc.sizeLabel || "",
          payload.mappedTitle || "",
          payload.itemSpecifics || {},
          mercariHelpers,
          debugLog
        );

        // 5.5 Shipping Carrier (ensure non-Priority Buyer-Pays prepaid carrier is selected)
        await dismissMercariTemplatesModal(sleep, debugLog);
        let shippingVerified = await ensureMercariShippingSelected(
          payload,
          mercariHelpers,
          debugLog,
          false
        );

        // 6. Whole-dollar Price ($5+) + Disable Mercari Smart Pricing
        const priceInput = await waitForSelector(
          [
            'input[data-testid="Price"]',
            'input[name="price"]',
            'input[placeholder*="0.00"]',
          ],
          3000
        );
        if (priceInput && payload.suggestedPrice) {
          priceInput.scrollIntoView({ block: "center" });
          setNativeValue(priceInput, Math.max(5, Math.round(Number(payload.suggestedPrice))));
          // Wait for Mercari's Smart pricing box to react to the entered price, then turn it OFF
          await sleep(500);
          await disableMercariSmartPricing(sleep, debugLog);
        }

        const fieldSummary = [
          `${uploadedCount} photos`,
          conditionMatched ? `Condition ✓ (${targetCond})` : `Condition: pick "${targetCond}"`,
          sizeMatched ? null : `Size: pick size`,
          shippingVerified ? "Shipping ✓ (Buyer pays · Prepaid)" : "Shipping: verify Prepaid + Buyer pays",
          `$${Math.max(5, Math.round(Number(payload.suggestedPrice || 0)))}`,
        ]
          .filter(Boolean)
          .join(" · ");

        if (debugLog.length > 0) {
          console.log("[RCC Mercari v1.1.42]", debugLog.join(" | "));
        }

        // 7. Auto-Publish: If Condition was selected, wait for photos to settle & click the purple "List" button!
        let validationError = null;
        if (conditionMatched) {
          showRccHud({
            title: `Publishing to Mercari (${payload.sku || "SKU"})`,
            message: `${fieldSummary}. Waiting for photos to finish uploading, then verifying shipping & clicking List...`,
            tone: "info",
          });

          await sleep(Math.min(6000, Math.max(1800, uploadedCount * 350)));

          // Double-check Templates modal, Brand, Size, Shipping & Smart pricing right before submitting
          await dismissMercariTemplatesModal(sleep, debugLog);
          const brandCheck = document.querySelector(
            'input[data-testid="Brand"], input[placeholder*="brand" i], input[aria-label*="brand" i], input[name="brand"]'
          );
          if (brandCheck && !brandCheck.value.trim()) {
            await selectMercariBrand("", mercariHelpers, debugLog, true);
          }
          if (!sizeMatched) {
            await selectMercariSize(
              sc.sizeLabel || "",
              payload.mappedTitle || "",
              payload.itemSpecifics || {},
              mercariHelpers,
              debugLog
            );
          }
          shippingVerified = await ensureMercariShippingSelected(
            payload,
            mercariHelpers,
            debugLog,
            false
          );
          if (!shippingVerified) {
            shippingVerified = await ensureMercariShippingSelected(
              payload,
              mercariHelpers,
              debugLog,
              true
            );
          }
          await disableMercariSmartPricing(sleep, debugLog);
          await dismissMercariTemplatesModal(sleep, debugLog);

          const findListBtn = () =>
            document.querySelector('button[data-testid="ListButton"]') ||
            Array.from(document.querySelectorAll('button, [role="button"]')).find((b) => {
              if (b.disabled || b.closest("#rcc-companion-hud")) return false;
              const r = b.getBoundingClientRect();
              return r.width > 80 && r.height > 28 && /^list$/i.test((b.textContent || "").trim());
            });

          const listBtn = shippingVerified ? findListBtn() : null;
          if (!shippingVerified) {
            validationError =
              "Blocked auto-publish: could not verify Buyer pays + Mercari prepaid label (prevented free/ship-on-your-own shipping loss).";
          }
          if (listBtn) {
            listBtn.scrollIntoView({ block: "center" });
            await sleep(250);
            listBtn.click();

            // Handle any optional confirmation modal ("List anyway" / "Confirm" / "List item")
            await sleep(1200);
            await dismissMercariTemplatesModal(sleep, debugLog);
            await clickButtonByText([/^list anyway$/i, /^confirm$/i, /^list item$/i], 1500);

            const isOnMercariConfirmationOrItem = () =>
              /\/sell\/confirmation\/m\d{8,14}/i.test(window.location.pathname) ||
              !window.location.pathname.includes("/sell");

            // Verify Mercari didn't block submission with an inline validation error (up to 3 auto-fixes)
            for (let retry = 0; retry < 3; retry++) {
              await sleep(900);
              if (isOnMercariConfirmationOrItem()) {
                validationError = null;
                break;
              }
              await dismissMercariTemplatesModal(sleep, debugLog);
              validationError = detectMercariValidationError();
              if (!validationError) break;

              let fixedSomething = false;
              if (/size/i.test(validationError)) {
                debugLog.push(`Auto-fix size after error: ${validationError}`);
                const fixedSize = await selectMercariSize(
                  sc.sizeLabel || "",
                  payload.mappedTitle || "",
                  payload.itemSpecifics || {},
                  mercariHelpers,
                  debugLog
                );
                if (fixedSize) fixedSomething = true;
              }
              if (/brand/i.test(validationError)) {
                debugLog.push(`Auto-fix brand after error: ${validationError}`);
                await selectMercariBrand("", mercariHelpers, debugLog, true);
                fixedSomething = true;
              }
              if (/shipping|carrier|delivery/i.test(validationError)) {
                debugLog.push(`Auto-fix shipping after error: ${validationError}`);
                shippingVerified = await ensureMercariShippingSelected(
                  payload,
                  mercariHelpers,
                  debugLog,
                  true
                );
                if (shippingVerified) fixedSomething = true;
              }
              if (/floor price/i.test(validationError)) {
                debugLog.push(`Auto-fix smart pricing after error: ${validationError}`);
                await disableMercariSmartPricing(sleep, debugLog);
                fixedSomething = true;
              }
              if (!fixedSomething || !shippingVerified) break;

              await sleep(400);
              await dismissMercariTemplatesModal(sleep, debugLog);
              const retryBtn = findListBtn();
              if (!retryBtn) break;
              retryBtn.scrollIntoView({ block: "center" });
              retryBtn.click();
              await sleep(1200);
              await clickButtonByText([/^list anyway$/i, /^confirm$/i, /^list item$/i], 1500);
            }

            if (!isOnMercariConfirmationOrItem() && !validationError) {
              validationError = detectMercariValidationError();
            }

            if (!validationError) {
              // Wait briefly for SPA redirect to /sell/confirmation/m... or /us/item/m... so we can verify publish!
              let confirmedId = null;
              for (let w = 0; w < 10; w++) {
                const m = window.location.href.match(/(?:^|[^a-z0-9])(m\d{8,14})(?:$|[^a-z0-9])/i);
                if (m) {
                  confirmedId = m[1];
                  break;
                }
                if (isOnMercariConfirmationOrItem()) break;
                const lateErr = detectMercariValidationError();
                if (lateErr) {
                  validationError = lateErr;
                  break;
                }
                await sleep(500);
              }

              if (confirmedId) {
                const liveUrl = `https://www.mercari.com/us/item/${confirmedId}/`;
                try {
                  await chrome.runtime.sendMessage({
                    type: "RCC_JOB_STATUS_UPDATE",
                    jobId: job.id,
                    status: "completed",
                    extra: {
                      marketplace: "mercari",
                      externalListingId: confirmedId,
                      externalUrl: liveUrl,
                      listedPrice: payload.suggestedPrice,
                    },
                  });
                } catch {
                  // background tab watcher will also sync it
                }
                showRccHud({
                  title: `Listed on Mercari! (${payload.sku || "SKU"})`,
                  message: `Live link (${confirmedId}) synced back to Command Center!`,
                  tone: "success",
                });
                if (isAutoPilot) {
                  await sleep(1800);
                  chrome.runtime.sendMessage({ type: "RCC_CLOSE_SENDER_TAB" });
                }
                sendResponse({ ok: true, autoPublished: true, externalListingId: confirmedId });
                return;
              }

              if (isOnMercariConfirmationOrItem() && !validationError) {
                showRccHud({
                  title: `Listed on Mercari! (${payload.sku || "SKU"})`,
                  message: `Submitted to Mercari — automatically syncing live link back to Command Center...`,
                  tone: "success",
                });
                sendResponse({ ok: true, autoPublished: true });
                return;
              }

              // Still on /sell/ with no redirect — fall through to Draft / Quick Fix HUD instead of falsely saying Listed!
              if (!validationError) {
                validationError =
                  detectMercariValidationError() ||
                  "Mercari stayed on /sell/ — check highlighted field (e.g. Size or Shipping) & click List";
              }
            }
          }
        }

        // 8. Mac Mini Auto-Pilot fallback: Save draft ONLY when shipping IS verified
        //    (never silently save/close a tab stuck on Ship on your own / Free shipping!)
        if (shouldSaveDraft && shippingVerified) {
          showRccHud({
            title: `Auto-Pilot · Saving Mercari Draft (${payload.sku || "SKU"})`,
            message: `${fieldSummary}. Saving as Draft for quick review...`,
            tone: "info",
          });

          await sleep(2000);
          const saved = await clickButtonByText(
            [/^save draft$/i, /^save as draft$/i, /save.*draft/i],
            4000
          );

          if (saved) {
            await sleep(2500);
            await chrome.runtime.sendMessage({
              type: "RCC_JOB_STATUS_UPDATE",
              jobId: job.id,
              status: "needs_user_confirm",
              extra: {
                listedPrice: payload.suggestedPrice,
                errorMessage: `Saved Mercari Draft (${fieldSummary}) — open Mercari app → Drafts to verify & tap List!`,
              },
            });
            showRccHud({
              title: `Mercari Draft Saved (${payload.sku || "SKU"})`,
              message: `Ready in your Mercari Drafts on iPhone & Mac (${fieldSummary}). Closing worker tab...`,
              tone: "success",
            });
            await sleep(2000);
            chrome.runtime.sendMessage({ type: "RCC_CLOSE_SENDER_TAB" });
            sendResponse({ ok: true, savedDraft: true });
            return;
          }
        }

        // 9. Interactive fallback HUD (auto-links as soon as user clicks List!)
        if (isAutoPilot || !shippingVerified) {
          await chrome.runtime.sendMessage({
            type: "RCC_JOB_STATUS_UPDATE",
            jobId: job.id,
            status: "needs_user_confirm",
            extra: {
              listedPrice: payload.suggestedPrice,
              errorMessage: validationError
                ? `Mercari needs fix: ${validationError}`
                : `Mercari needs manual check (${fieldSummary}) — review open tab & click List.`,
            },
          });
        }
        showRccHud({
          title: !shippingVerified
            ? `Shipping Blocked · Verify Prepaid Label (${payload.sku || "SKU"})`
            : validationError
              ? `Mercari Needs Quick Fix (${payload.sku || "SKU"})`
              : `Mercari Almost Ready (${payload.sku || "SKU"})`,
          message: !shippingVerified
            ? `Auto-publish paused so this item won't list as Ship on your own / Free shipping. Pick Prepaid label → Offer buyers free shipping: No → Ground carrier, then click List (or tap Copy Mercari Debug Info).`
            : validationError
              ? `Mercari flagged: "${validationError}". Fix that field & click List — Command Center will auto-sync once posted!`
              : `Auto-filled · ${fieldSummary}. Pick any missing field & click List — Command Center will auto-sync once posted!`,
          tone: "confirm",
          actionLabel: "Mark Listed Manually",
          onAction: async () => {
            await chrome.runtime.sendMessage({
              type: "RCC_JOB_STATUS_UPDATE",
              jobId: job.id,
              status: "completed",
              extra: {
                externalUrl: window.location.href,
                listedPrice: payload.suggestedPrice,
              },
            });
            showRccHud({
              title: "Mercari Synced",
              message: "Listing recorded in Reseller Command Center.",
              tone: "success",
            });
          },
          secondaryLabel:
            !shippingVerified || !conditionMatched || validationError
              ? "Copy Mercari Debug Info"
              : null,
          onSecondaryAction:
            !shippingVerified || !conditionMatched || validationError
              ? async () => {
                  const txt = `Mercari v1.1.42 Debug (${targetCond}):\n${debugLog.join("\n")}${
                    validationError ? `\nValidation: ${validationError}` : ""
                  }`;
                  try {
                    await navigator.clipboard.writeText(txt);
                    const btn = document.getElementById("rcc-hud-secondary");
                    if (btn) btn.textContent = "Copied! Paste into chat";
                  } catch {
                    alert(txt);
                  }
                }
              : null,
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
          title: "Mercari Auto-Fill Error",
          message: errMsg,
          tone: "error",
        });
        sendResponse({ ok: false, error: errMsg });
      }
    })();

    return true;
  });
})();
