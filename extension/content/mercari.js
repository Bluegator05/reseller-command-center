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
   * AND strictly enforces "Buyer pays" + "Mercari prepaid label" (NEVER
   * "Ship on your own" and NEVER "I'll pay" / seller-paid free shipping).
   */
  async function ensureMercariShippingSelected(payload, helpers, debugLog, forceSelect = false) {
    const { setNativeValue, sleep, clickButtonByText } = helpers;

    const hasCarrierError = () =>
      /please select a shipping carrier|select a shipping|choose a shipping/i.test(
        document.body?.innerText || ""
      );

    const findDeliveryScope = () => {
      const dialog = Array.from(
        document.querySelectorAll('[role="dialog"], [aria-modal="true"]')
      ).find((d) => {
        if (d.closest("#rcc-companion-hud")) return false;
        const r = d.getBoundingClientRect();
        if (r.width < 150 || r.height < 150) return false;
        return /shipping|delivery|carrier|buyer pays|prepaid label|ship on your own/i.test(
          d.innerText || ""
        );
      });
      if (dialog) return dialog;

      const heading = Array.from(
        document.querySelectorAll("h1, h2, h3, h4, label, p, span, div")
      ).find((el) => {
        if (el.closest("#rcc-companion-hud") || el.children.length > 0) return false;
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) return false;
        const txt = (el.textContent || "").replace(/\s+/g, " ").trim();
        return /^(?:delivery|shipping)(?:\s*(?:method|options?|& delivery|details|\*))?$/i.test(txt);
      });
      if (heading) {
        let box = heading.parentElement;
        for (let up = 0; up < 6 && box && box !== document.body; up++) {
          const txt = box.innerText || "";
          if (
            /buyer pays|i['’]ll pay|free shipping|prepaid label|ship on your own|select (?:a )?(?:shipping|carrier|delivery)|usps|ups|fedex/i.test(
              txt
            ) &&
            box.getBoundingClientRect().height < 950
          ) {
            return box;
          }
          box = box.parentElement;
        }
      }
      return document.body;
    };

    const isControlSelected = (el) => {
      if (!el) return false;
      const radio =
        el.matches?.('input[type="radio"], input[type="checkbox"]')
          ? el
          : el.querySelector?.('input[type="radio"], input[type="checkbox"]');
      if (radio) return Boolean(radio.checked);
      if (
        el.getAttribute?.("aria-checked") === "true" ||
        el.getAttribute?.("aria-pressed") === "true" ||
        el.getAttribute?.("aria-selected") === "true" ||
        el.getAttribute?.("data-selected") === "true" ||
        el.getAttribute?.("data-state") === "checked"
      ) {
        return true;
      }
      const nestedChecked = el.querySelector?.(
        '[aria-checked="true"], [aria-pressed="true"], [data-state="checked"]'
      );
      return Boolean(nestedChecked);
    };

    const disableFreeShippingSwitch = async (scope) => {
      const switches = Array.from(
        (scope || document).querySelectorAll('input[type="checkbox"], [role="switch"]')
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
          sw.scrollIntoView({ block: "center" });
          await sleep(120);
          sw.click();
          await sleep(350);
          debugLog.push("Shipping: turned OFF Free Shipping toggle");
          return true;
        }
      }
      return false;
    };

    const findSmallestOption = (patterns, scope, rejectRe) => {
      const nodes = Array.from(
        (scope || document).querySelectorAll(
          'label, button, [role="radio"], [role="button"], [role="option"], div[tabindex], div'
        )
      );
      let best = null;
      let bestArea = Infinity;
      for (const el of nodes) {
        if (el.closest("#rcc-companion-hud") || el.disabled) continue;
        const r = el.getBoundingClientRect();
        if (r.width < 55 || r.width > 760 || r.height < 24 || r.height > 170) continue;
        const cs = window.getComputedStyle(el);
        if (cs.display === "none" || cs.visibility === "hidden" || cs.opacity === "0") continue;
        const t = (el.innerText || "").replace(/\s+/g, " ").trim();
        if (!t || t.length > 200) continue;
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

    const clickOptionIfUnselected = async (patterns, label, scope, rejectRe) => {
      const opt = findSmallestOption(patterns, scope, rejectRe);
      if (!opt) return "missing";
      if (isControlSelected(opt)) return "already";
      opt.scrollIntoView({ block: "center" });
      await sleep(120);
      const radio = opt.querySelector?.('input[type="radio"]');
      if (radio) {
        radio.click();
      } else {
        opt.click();
      }
      await sleep(400);
      debugLog.push(`Shipping: selected ${label}`);
      return "clicked";
    };

    const isSellerPaidOrOwnLabelActive = (scope) => {
      const ownOpt = findSmallestOption(
        [/^ship on your own\b/i, /\bship on your own\b/i],
        scope,
        /prepaid|buyer pays/i
      );
      if (ownOpt && isControlSelected(ownOpt)) return true;

      const sellerPaysOpt = findSmallestOption(
        [/^i['’]ll pay\b/i, /\bi['’]ll pay\b/i, /^seller pays\b/i, /^free shipping\b/i],
        scope,
        /buyer pays/i
      );
      if (sellerPaysOpt && isControlSelected(sellerPaysOpt)) return true;

      // Check any Free Shipping switch explicitly turned ON
      const switches = Array.from(
        (scope || document).querySelectorAll('input[type="checkbox"], [role="switch"]')
      );
      for (const sw of switches) {
        if (sw.closest("#rcc-companion-hud")) continue;
        const txt = (
          sw.closest("label, div, section")?.innerText ||
          sw.getAttribute("aria-label") ||
          ""
        ).replace(/\s+/g, " ");
        if (/free\s*shipping|i['’]ll\s*pay|seller\s*pays/i.test(txt) && isControlSelected(sw)) {
          return true;
        }
      }

      // Collapsed summary row check (e.g. "Delivery: Ship on your own · Free shipping")
      const scopeText = (scope?.innerText || "").replace(/\s+/g, " ");
      const hasCollapsedOwnOrFree =
        /\bship on your own\b/i.test(scopeText) &&
        !/\b(?:mercari\s+)?prepaid\s+label\b/i.test(scopeText);
      const hasCollapsedSellerPays =
        /\b(?:i['’]ll pay|seller pays|free shipping)\b/i.test(scopeText) &&
        !/\bbuyer pays\b/i.test(scopeText);
      return hasCollapsedOwnOrFree || hasCollapsedSellerPays;
    };

    const findOpenOrEditTrigger = (scope, allowEditButton) =>
      Array.from(
        (scope || document).querySelectorAll('button, [role="button"], a')
      ).find((el) => {
        if (el.disabled || el.closest("#rcc-companion-hud")) return false;
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) return false;
        const t = (el.textContent || "").replace(/\s+/g, " ").trim();
        if (
          /^(?:select|choose|add)\s+(?:a\s+)?(?:shipping\s+)?(?:carrier|shipping|delivery|method)$/i.test(
            t
          )
        ) {
          return true;
        }
        if (allowEditButton && /^(?:edit|change)(?:\s+(?:shipping|delivery))?$/i.test(t)) {
          return true;
        }
        return false;
      });

    let scope = findDeliveryScope();
    await disableFreeShippingSwitch(scope);
    let sellerOwnActive = isSellerPaidOrOwnLabelActive(scope);

    // 1. If Mercari defaulted to "Ship on your own" or "I'll pay" in a collapsed card,
    //    click Edit/Change inside the Delivery section so we can switch it back!
    if (sellerOwnActive || forceSelect) {
      const editTrigger = findOpenOrEditTrigger(scope, scope !== document.body);
      if (editTrigger) {
        editTrigger.scrollIntoView({ block: "center" });
        await sleep(150);
        editTrigger.click();
        await sleep(550);
        debugLog.push(
          `Shipping: opened "${(editTrigger.textContent || "").trim()}" to enforce Buyer pays + Prepaid`
        );
        scope = findDeliveryScope();
      }
    }

    // 2. ALWAYS enforce "Buyer pays" + "Mercari prepaid label" (NEVER Ship on your own / I'll pay)
    await disableFreeShippingSwitch(scope);

    const buyerRes = await clickOptionIfUnselected(
      [/^buyer pays\b/i, /\bbuyer pays\b/i],
      "Buyer pays",
      scope,
      /i['’]ll pay|seller pays|ship on your own/i
    );
    if (buyerRes === "clicked") {
      scope = findDeliveryScope();
    }

    const prepaidRes = await clickOptionIfUnselected(
      [/^(?:mercari\s+)?prepaid\s+label\b/i, /\b(?:mercari\s+)?prepaid\s+label\b/i, /^mercari\s+shipping\b/i],
      "Mercari prepaid label",
      scope,
      /ship on your own|local/i
    );
    if (prepaidRes === "clicked") {
      scope = findDeliveryScope();
    }

    // Re-check "Buyer pays" in case switching to Prepaid Label revealed the Who Pays toggle
    if (buyerRes === "missing") {
      await clickOptionIfUnselected(
        [/^buyer pays\b/i, /\bbuyer pays\b/i],
        "Buyer pays",
        scope,
        /i['’]ll pay|seller pays|ship on your own/i
      );
      scope = findDeliveryScope();
    }

    sellerOwnActive = isSellerPaidOrOwnLabelActive(scope);

    // 3. Check if Mercari ALREADY has a valid non-Priority Buyer-Pays prepaid carrier selected
    const scopeText = (scope?.innerText || "").replace(/\s+/g, " ");
    const openTrigger = findOpenOrEditTrigger(scope, false);
    const hasPrepaidCarrierText =
      /(?:usps\s*ground\s*advantage|ups\s*(?:ground\s*saver|surepost|ground)|fedex\s*(?:ground\s*economy|home\s*delivery|ground))/i.test(
        scopeText
      );
    const hasDollarShippingPrice = /\$\s*[1-9]\d*(?:\.\d{2})?/.test(scopeText);
    const alreadyHasCarrier =
      !sellerOwnActive &&
      buyerRes !== "clicked" &&
      prepaidRes !== "clicked" &&
      hasPrepaidCarrierText &&
      hasDollarShippingPrice &&
      !hasCarrierError();

    if (!forceSelect && alreadyHasCarrier && !openTrigger) {
      debugLog.push("Shipping: Buyer pays + Prepaid carrier ✓");
      return true;
    }

    // 4. Click "Select carrier" / "Select shipping" trigger if present
    if (openTrigger) {
      openTrigger.scrollIntoView({ block: "center" });
      await sleep(150);
      openTrigger.click();
      await sleep(600);
      debugLog.push(`Shipping: opened "${(openTrigger.textContent || "").trim()}"`);
      scope = findDeliveryScope();
    }

    // 5. Fill package weight (lb / oz) if inputs are visible and blank/zero
    const lbInput =
      scope.querySelector(
        'input[data-testid*="Pound"], input[name*="pound" i], input[placeholder*="lb" i], input[aria-label*="pound" i]'
      ) ||
      document.querySelector(
        'input[data-testid*="Pound"], input[name*="pound" i], input[placeholder*="lb" i], input[aria-label*="pound" i]'
      );
    const ozInput =
      scope.querySelector(
        'input[data-testid*="Ounce"], input[name*="ounce" i], input[placeholder*="oz" i], input[aria-label*="ounce" i]'
      ) ||
      document.querySelector(
        'input[data-testid*="Ounce"], input[name*="ounce" i], input[placeholder*="oz" i], input[aria-label*="ounce" i]'
      );
    if (lbInput || ozInput) {
      const curLb = Number(lbInput?.value || 0);
      const curOz = Number(ozInput?.value || 0);
      if (curLb === 0 && curOz === 0) {
        const totalOz = Math.max(4, Math.round(Number(payload.weightOz) || 12));
        const lbs = Math.floor(totalOz / 16);
        const oz = lbs > 0 ? totalOz % 16 : totalOz;
        if (lbInput) setNativeValue(lbInput, String(lbs));
        if (ozInput) setNativeValue(ozInput, String(oz));
        await sleep(450);
        debugLog.push(`Shipping: set weight ${lbs}lb ${oz}oz`);
        await clickButtonByText([/^calculate$/i, /^next$/i, /^continue$/i], 1200);
        await sleep(500);
        scope = findDeliveryScope();
      }
    }

    // 6. Pick the best non-Priority prepaid carrier card/radio (NO Priority Mail, NO Ship on your own)
    const carrierPatterns = [
      /usps\s*ground\s*advantage/i,
      /ups\s*(?:ground\s*saver|surepost)/i,
      /fedex\s*ground\s*economy/i,
      /ups\s*ground/i,
      /fedex\s*(?:home|ground)/i,
      /\b(?:usps|ups|fedex)\b.*\$\s*\d/i,
    ];

    const pickCarrier = async () => {
      const nodes = Array.from(
        (scope || document).querySelectorAll(
          'label, [role="radio"], [role="option"], button, div[tabindex], div'
        )
      );
      for (const pat of carrierPatterns) {
        let best = null;
        let bestArea = Infinity;
        for (const el of nodes) {
          if (el.closest("#rcc-companion-hud") || el.disabled) continue;
          const r = el.getBoundingClientRect();
          if (r.width < 120 || r.width > 760 || r.height < 34 || r.height > 180) continue;
          const cs = window.getComputedStyle(el);
          if (cs.display === "none" || cs.visibility === "hidden" || cs.opacity === "0") continue;
          const txt = (el.innerText || "").replace(/\s+/g, " ").trim();
          if (!txt || txt.length > 220) continue;
          // Strictly forbid USPS Priority Mail, Ship on your own, and Free/Seller-paid shipping!
          if (
            /priority\s*mail|\bpriority\b|ship on your own|i['’]ll pay|seller pays/i.test(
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
          best.scrollIntoView({ block: "center" });
          await sleep(150);
          const radio = best.querySelector('input[type="radio"]');
          if (radio) {
            radio.click();
          } else {
            best.click();
          }
          await sleep(350);
          debugLog.push(
            `Shipping: selected carrier "${(best.innerText || "").replace(/\s+/g, " ").trim().slice(0, 50)}"`
          );
          return true;
        }
      }
      return false;
    };

    const picked = await pickCarrier();

    // 7. Final check on "Buyer pays" & Free Shipping toggle in case they appeared after selecting weight/carrier
    await disableFreeShippingSwitch(findDeliveryScope());
    await clickOptionIfUnselected(
      [/^buyer pays\b/i, /\bbuyer pays\b/i],
      "Buyer pays",
      findDeliveryScope(),
      /i['’]ll pay|seller pays|ship on your own/i
    );

    // 8. Save modal if a shipping carrier modal is open
    if (picked || buyerRes === "clicked" || prepaidRes === "clicked") {
      await clickButtonByText([/^save$/i, /^confirm$/i, /^done$/i, /^select$/i], 1500);
      await sleep(450);
    }

    // 9. STRICT FINAL VERIFICATION: Never return true if Ship on your own / Free shipping is STILL active!
    const finalScope = findDeliveryScope();
    const stillSellerOwn = isSellerPaidOrOwnLabelActive(finalScope);
    const finalText = (finalScope?.innerText || "").replace(/\s+/g, " ");
    const finalHasPrepaidCarrier =
      /(?:usps\s*ground\s*advantage|ups\s*(?:ground\s*saver|surepost|ground)|fedex\s*(?:ground\s*economy|home\s*delivery|ground)|\b(?:usps|ups|fedex)\b.*\$\s*\d)/i.test(
        finalText
      );
    if (stillSellerOwn) {
      debugLog.push("Shipping: BLOCKED — still on Ship on your own / Seller pays!");
      return false;
    }
    if (picked || finalHasPrepaidCarrier) {
      debugLog.push("Shipping: Verified Buyer pays + Mercari prepaid label ✓");
      return true;
    }

    debugLog.push("Shipping: could not verify Buyer pays + Mercari prepaid carrier");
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
  async function selectMercariSize(rawSize, titleText, itemSpecifics, helpers, debugLog) {
    const { sleep, selectNativeOption } = helpers;

    const findSizeControl = () => {
      const direct = document.querySelector(
        '[data-testid="SizeDropdown"], select[data-testid="Size"], select[name="size"], button[aria-label*="Size" i], [data-testid="Size"]'
      );
      if (direct && !/template/i.test(direct.textContent || "")) {
        const r = direct.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) return direct;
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
        for (let d = 0; d < 3 && box; d++) {
          const ctrl = Array.from(
            box.querySelectorAll('select, button, input, [role="button"], [role="combobox"], div[tabindex]')
          ).find((c) => {
            if (c === sizeLabel || c.contains(sizeLabel) || c.closest("#rcc-companion-hud")) return false;
            const r = c.getBoundingClientRect();
            if (r.width < 100 || r.height < 28 || r.height > 80) return false;
            const t = (c.textContent || c.value || "").replace(/\s+/g, " ").trim();
            if (/template/i.test(t)) return false;
            return /^select size$/i.test(t) || c.tagName === "SELECT" || (t.length > 0 && t.length < 40);
          });
          if (ctrl) return ctrl;
          box = box.parentElement;
        }
      }

      // Fallback: visible control whose exact text is "Select size"
      return (
        Array.from(document.querySelectorAll('button, [role="button"], [role="combobox"], div')).find((el) => {
          if (el.closest("#rcc-companion-hud") || el.children.length > 3) return false;
          const r = el.getBoundingClientRect();
          if (r.width < 120 || r.height < 28 || r.height > 80) return false;
          return /^select size$/i.test((el.textContent || "").replace(/\s+/g, " ").trim());
        }) || null
      );
    };

    const ctrl = findSizeControl();
    if (!ctrl) {
      return true; // Size field not shown for this category
    }

    const currentTxt = (ctrl.value || ctrl.textContent || "").replace(/\s+/g, " ").trim();
    if (currentTxt && !/^select size$/i.test(currentTxt)) {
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

    // Custom Mercari dropdown / modal
    const beforeSet = new Set(Array.from(document.querySelectorAll("li, button, [role='option'], div")));
    ctrl.scrollIntoView({ block: "center" });
    await sleep(150);
    ctrl.click();
    await sleep(500);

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
            showRccHud({
              title: `Confirm Mercari Delist (${payload.sku || "SKU"})`,
              message: hintMsg || `${reasonMsg} Tap Mark Delisted once removed.`,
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

            await failMercariManualConfirm(
              `Could not find "${(targetTitles[0] || payload.sku || "item").slice(0, 50)}" in Mercari Drafts.`,
              "Locate this item in Drafts (or Active), click ▾ → Delete (or Deactivate), then tap Mark Delisted below."
            );
            return;
          }

          // =========================================================================
          // PATH B: ACTIVE MERCARI LISTING (/sell/edit/m... or /us/item/m...)
          // =========================================================================
          const findActivateBtn = () =>
            Array.from(document.querySelectorAll('button, [role="button"]')).find(
              (b) => isVisibleEl(b) && /^activate$/i.test((b.textContent || "").trim())
            );
          const findDeactivateBtn = () =>
            document.querySelector('button[data-testid="DeactivateButton"]') ||
            Array.from(document.querySelectorAll('button, [role="button"]')).find((b) => {
              if (b.disabled || !isVisibleEl(b)) return false;
              const r = b.getBoundingClientRect();
              return r.width > 40 && r.height > 20 && /^deactivate$/i.test((b.textContent || "").trim());
            });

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
              bodyLowerNow.includes("item is no longer available") ||
              bodyLowerNow.includes("page not found") ||
              bodyLowerNow.includes("listing was deleted")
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

          // If this URL showed "page not found" / "no longer available" OR landed on /mypage/listings/active/,
          // check Mercari Drafts before assuming it's gone!
          if (
            (bodyLower.includes("page not found") ||
              bodyLower.includes("item is no longer available") ||
              window.location.pathname.includes("/mypage/listings/active")) &&
            !job._checkedDrafts &&
            Number(job._redirectAttempt || 0) < 3
          ) {
            await chrome.runtime.sendMessage({
              type: "RCC_REDIRECT_DELIST_TAB",
              url: "https://www.mercari.com/mypage/listings/draft/ready-to-list/?page=1",
              job: { ...job, _checkedDrafts: true },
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
        await ensureMercariShippingSelected(payload, mercariHelpers, debugLog, false);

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
          `$${Math.max(5, Math.round(Number(payload.suggestedPrice || 0)))}`,
        ]
          .filter(Boolean)
          .join(" · ");

        if (debugLog.length > 0) {
          console.log("[RCC Mercari v1.1.8]", debugLog.join(" | "));
        }

        // 7. Auto-Publish: If Condition was selected, wait for photos to settle & click the purple "List" button!
        let validationError = null;
        if (conditionMatched) {
          showRccHud({
            title: `Publishing to Mercari (${payload.sku || "SKU"})`,
            message: `${fieldSummary}. Waiting for photos to finish uploading, then clicking List...`,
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
          let shippingVerified = await ensureMercariShippingSelected(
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
                await ensureMercariShippingSelected(payload, mercariHelpers, debugLog, true);
                fixedSomething = true;
              }
              if (/floor price/i.test(validationError)) {
                debugLog.push(`Auto-fix smart pricing after error: ${validationError}`);
                await disableMercariSmartPricing(sleep, debugLog);
                fixedSomething = true;
              }
              if (!fixedSomething) break;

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

        // 8. Mac Mini Auto-Pilot fallback: Save draft if Condition/List couldn't auto-submit
        if (shouldSaveDraft) {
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
        if (isAutoPilot) {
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
          title: validationError
            ? `Mercari Needs Quick Fix (${payload.sku || "SKU"})`
            : `Mercari Almost Ready (${payload.sku || "SKU"})`,
          message: validationError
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
            !conditionMatched || validationError ? "Copy Mercari Debug Info" : null,
          onSecondaryAction:
            !conditionMatched || validationError
              ? async () => {
                  const txt = `Mercari v1.1.1 Debug (${targetCond}):\n${debugLog.join("\n")}${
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
