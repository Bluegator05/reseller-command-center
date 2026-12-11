"use client";

import { useCallback, useEffect, useState } from "react";

/**
 * Amazon Gating Tracker
 * ---------------------------------------------------------------------------
 * Keeps a persistent record of every gated ASIN / brand you have run into:
 *  - "blocked"     → Amazon will not approve you (e.g. "not accepting
 *                    applications"). Hidden from future scans.
 *  - "apply"       → Ungatable; requirement noted (e.g. 10 or 400 units).
 *  - "in_progress" → You are buying toward the invoice requirement.
 *  - "ungated"     → Approved. Future scans treat as clear.
 *
 * Stored in localStorage so it survives deploys/refreshes on this browser.
 */

export const GATING_TRACKER_STORAGE_KEY = "rcc_amazon_gating_tracker_v1";

export type GatingTrackerStatus =
  | "blocked"
  | "apply"
  | "in_progress"
  | "ungated";

export type GatingBlockScope = "asin" | "brand";

export interface GatingTrackerEntry {
  id: string;
  asin: string | null;
  upc: string | null;
  title: string;
  brand: string | null;
  status: GatingTrackerStatus;
  /** "brand" applies the status to every product of this brand */
  scope: GatingBlockScope;
  /** Combined units the invoice(s) must show, e.g. 10 or 400 */
  requiredUnits: number | null;
  /** Number of separate invoices Amazon requires (usually 1, sometimes 3) */
  invoicesRequired: number | null;
  unitsPurchased: number;
  distributor: string;
  /** ISO date (yyyy-mm-dd) of the oldest invoice; Amazon accepts ≤180 days */
  invoiceDate: string | null;
  reasons: string[];
  approvalUrl: string | null;
  notes: string;
  createdAt: string;
  updatedAt: string;
}

export const GATING_STATUS_META: Record<
  GatingTrackerStatus,
  { label: string; classes: string }
> = {
  blocked: {
    label: "Permanently Blocked",
    classes: "bg-[#FEF2F2] text-[#B91C1C] border-[#FECACA]",
  },
  apply: {
    label: "Can Ungate",
    classes: "bg-[#FFFBEB] text-[#B45309] border-[#FDE68A]",
  },
  in_progress: {
    label: "Ungating In Progress",
    classes: "bg-[#EFF6FF] text-[#1D4ED8] border-[#BFDBFE]",
  },
  ungated: {
    label: "Ungated ✓",
    classes: "bg-[#ECFDF5] text-[#047857] border-[#A7F3D0]",
  },
};

export const INVOICE_MAX_AGE_DAYS = 180;

function normalize(value: string | null | undefined): string {
  return (value ?? "").trim().toLowerCase();
}

function normalizeId(value: string | null | undefined): string {
  return (value ?? "").replace(/[^a-z0-9]/gi, "").toUpperCase();
}

/** Best-effort parse of a unit requirement from Amazon text. */
export function parseRequiredUnits(text: string): number | null {
  const m =
    text.match(/at\s+least\s+([\d,]+)\s+units?/i) ||
    text.match(/([\d,]+)\s+units?/i);
  if (!m) return null;
  const n = Number(m[1].replace(/,/g, ""));
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Finds the tracker entry that applies to a scanned product. ASIN/UPC
 * matches win; otherwise a brand-scope entry with the same brand applies.
 */
export function findGatingMatch(
  entries: GatingTrackerEntry[],
  product: {
    asin?: string | null;
    identifier?: string | null;
    brand?: string | null;
  }
): GatingTrackerEntry | null {
  const ids = new Set(
    [product.asin, product.identifier].map(normalizeId).filter(Boolean)
  );
  if (ids.size > 0) {
    const direct = entries.find(
      (e) =>
        (e.asin && ids.has(normalizeId(e.asin))) ||
        (e.upc && ids.has(normalizeId(e.upc)))
    );
    if (direct) return direct;
  }
  const brand = normalize(product.brand);
  if (brand) {
    const brandEntry = entries.find(
      (e) => e.scope === "brand" && normalize(e.brand) === brand
    );
    if (brandEntry) return brandEntry;
  }
  return null;
}

export function invoiceExpiryDate(entry: GatingTrackerEntry): Date | null {
  if (!entry.invoiceDate) return null;
  const d = new Date(`${entry.invoiceDate}T00:00:00`);
  if (Number.isNaN(d.getTime())) return null;
  d.setDate(d.getDate() + INVOICE_MAX_AGE_DAYS);
  return d;
}

function makeId(): string {
  return `gt_${Date.now().toString(36)}_${Math.random()
    .toString(36)
    .slice(2, 8)}`;
}

export type NewGatingEntryInput = Partial<
  Omit<GatingTrackerEntry, "id" | "createdAt" | "updatedAt">
> & { title: string; status: GatingTrackerStatus };

function loadEntries(): GatingTrackerEntry[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(GATING_TRACKER_STORAGE_KEY);
    return raw ? (JSON.parse(raw) as GatingTrackerEntry[]) : [];
  } catch {
    return [];
  }
}

export function useGatingTracker() {
  const [entries, setEntries] = useState<GatingTrackerEntry[]>(loadEntries);

  useEffect(() => {
    try {
      window.localStorage.setItem(
        GATING_TRACKER_STORAGE_KEY,
        JSON.stringify(entries)
      );
    } catch {
      /* storage full / private mode — ignore */
    }
  }, [entries]);

  /** Adds a new entry, or updates the existing one for the same ASIN/UPC/brand. */
  const upsertEntry = useCallback((input: NewGatingEntryInput) => {
    const now = new Date().toISOString();
    setEntries((prev) => {
      const scope: GatingBlockScope = input.scope ?? "asin";
      const existing =
        scope === "brand"
          ? prev.find(
              (e) =>
                e.scope === "brand" &&
                normalize(e.brand) === normalize(input.brand)
            )
          : findGatingMatch(
              prev.filter((e) => e.scope === "asin"),
              { asin: input.asin, identifier: input.upc }
            );

      if (existing) {
        return prev.map((e) =>
          e.id === existing.id
            ? {
                ...e,
                ...Object.fromEntries(
                  Object.entries(input).filter(([, v]) => v !== undefined)
                ),
                reasons:
                  input.reasons && input.reasons.length > 0
                    ? input.reasons
                    : e.reasons,
                updatedAt: now,
              }
            : e
        );
      }

      const entry: GatingTrackerEntry = {
        id: makeId(),
        asin: input.asin ?? null,
        upc: input.upc ?? null,
        title: input.title,
        brand: input.brand ?? null,
        status: input.status,
        scope,
        requiredUnits: input.requiredUnits ?? null,
        invoicesRequired: input.invoicesRequired ?? null,
        unitsPurchased: input.unitsPurchased ?? 0,
        distributor: input.distributor ?? "",
        invoiceDate: input.invoiceDate ?? null,
        reasons: input.reasons ?? [],
        approvalUrl: input.approvalUrl ?? null,
        notes: input.notes ?? "",
        createdAt: now,
        updatedAt: now,
      };
      return [entry, ...prev];
    });
  }, []);

  const updateEntry = useCallback(
    (id: string, patch: Partial<GatingTrackerEntry>) => {
      const now = new Date().toISOString();
      setEntries((prev) =>
        prev.map((e) => (e.id === id ? { ...e, ...patch, updatedAt: now } : e))
      );
    },
    []
  );

  const removeEntry = useCallback((id: string) => {
    setEntries((prev) => prev.filter((e) => e.id !== id));
  }, []);

  return { entries, upsertEntry, updateEntry, removeEntry };
}
