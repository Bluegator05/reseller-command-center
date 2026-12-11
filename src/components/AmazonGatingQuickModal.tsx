"use client";

import { useState } from "react";
import { X } from "lucide-react";
import {
  parseRequiredUnits,
  type GatingBlockScope,
  type GatingTrackerEntry,
  type GatingTrackerStatus,
  type NewGatingEntryInput,
} from "@/lib/amazon-gating-tracker";

const UNIT_PRESETS = [10, 20, 50, 100, 400];

export interface GatingModalDraft {
  asin: string | null;
  upc: string | null;
  title: string;
  brand: string | null;
  reasons: string[];
  approvalUrl: string | null;
  defaultStatus?: GatingTrackerStatus;
  existing?: GatingTrackerEntry | null;
}

interface AmazonGatingQuickModalProps {
  draft: GatingModalDraft;
  onSave: (input: NewGatingEntryInput) => void;
  onClose: () => void;
}

export default function AmazonGatingQuickModal({
  draft,
  onSave,
  onClose,
}: AmazonGatingQuickModalProps) {
  const existing = draft.existing;
  const parsedFromReasons = draft.reasons
    .map(parseRequiredUnits)
    .find((n) => n !== null);

  const [status, setStatus] = useState<GatingTrackerStatus>(
    existing?.status ?? draft.defaultStatus ?? "apply"
  );
  const [scope, setScope] = useState<GatingBlockScope>(
    existing?.scope ?? (draft.brand ? "brand" : "asin")
  );
  const [brand, setBrand] = useState(existing?.brand ?? draft.brand ?? "");
  const [requiredUnits, setRequiredUnits] = useState(
    existing?.requiredUnits != null
      ? String(existing.requiredUnits)
      : parsedFromReasons != null
      ? String(parsedFromReasons)
      : "10"
  );
  const [invoicesRequired, setInvoicesRequired] = useState(
    existing?.invoicesRequired != null ? String(existing.invoicesRequired) : "1"
  );
  const [unitsPurchased, setUnitsPurchased] = useState(
    existing ? String(existing.unitsPurchased) : "0"
  );
  const [distributor, setDistributor] = useState(
    existing?.distributor || "EE Distribution"
  );
  const [invoiceDate, setInvoiceDate] = useState(existing?.invoiceDate || "");
  const [notes, setNotes] = useState(existing?.notes || "");

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const reqNum = Number(requiredUnits);
    const invNum = Number(invoicesRequired);
    const purchNum = Number(unitsPurchased);

    onSave({
      asin: draft.asin,
      upc: draft.upc,
      title: draft.title,
      brand: brand.trim() || null,
      status,
      scope: brand.trim() ? scope : "asin",
      requiredUnits:
        status === "blocked"
          ? null
          : Number.isFinite(reqNum) && reqNum > 0
          ? reqNum
          : null,
      invoicesRequired:
        status === "blocked"
          ? null
          : Number.isFinite(invNum) && invNum > 0
          ? invNum
          : null,
      unitsPurchased:
        Number.isFinite(purchNum) && purchNum >= 0 ? purchNum : 0,
      distributor: distributor.trim(),
      invoiceDate: invoiceDate || null,
      reasons: draft.reasons,
      approvalUrl: draft.approvalUrl,
      notes: notes.trim(),
    });
    onClose();
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4"
      onClick={onClose}
    >
      <form
        onSubmit={handleSubmit}
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-lg bg-white rounded-2xl border border-[#E5E8E6] shadow-xl p-5 space-y-4 text-xs"
      >
        <div className="flex items-start justify-between gap-2">
          <div>
            <h3 className="text-sm font-bold text-[#171A1D]">
              Track Gating / Block Rule
            </h3>
            <p className="text-[#5F666D] mt-0.5 line-clamp-1">{draft.title}</p>
            <div className="text-[10px] font-mono text-[#6B7280] mt-0.5">
              {draft.asin && `ASIN: ${draft.asin}`}
              {draft.asin && draft.upc && " · "}
              {draft.upc && `UPC: ${draft.upc}`}
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="p-1 rounded-lg text-[#6B7280] hover:bg-[#F2F4F3] cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {draft.reasons.length > 0 && (
          <div className="rounded-xl bg-[#FEF2F2] border border-[#FECACA] p-2.5 text-[11px] text-[#991B1B] space-y-0.5">
            <div className="font-bold">Amazon Restriction Message:</div>
            {draft.reasons.map((r, i) => (
              <div key={i}>• {r}</div>
            ))}
          </div>
        )}

        <div className="grid grid-cols-2 gap-3">
          <label className="space-y-1">
            <span className="font-semibold text-[#374151]">Status</span>
            <select
              value={status}
              onChange={(e) => setStatus(e.target.value as GatingTrackerStatus)}
              className="w-full px-2.5 py-1.5 rounded-lg border border-[#DCE1DF] bg-white"
            >
              <option value="blocked">Permanently Blocked (Hide)</option>
              <option value="apply">Can Ungate (Requires Units)</option>
              <option value="in_progress">Ungating In Progress</option>
              <option value="ungated">Ungated ✓</option>
            </select>
          </label>

          <label className="space-y-1">
            <span className="font-semibold text-[#374151]">Brand</span>
            <input
              type="text"
              value={brand}
              onChange={(e) => setBrand(e.target.value)}
              placeholder="e.g. SUPER7, Polly Pocket"
              className="w-full px-2.5 py-1.5 rounded-lg border border-[#DCE1DF] bg-white"
            />
          </label>
        </div>

        <label className="block space-y-1">
          <span className="font-semibold text-[#374151]">Applies To</span>
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              disabled={!brand.trim()}
              onClick={() => setScope("brand")}
              className={`px-3 py-1.5 rounded-lg border text-left font-semibold transition cursor-pointer disabled:opacity-40 ${
                scope === "brand" && brand.trim()
                  ? "bg-[#ECFDF5] border-[#0F766E] text-[#0F766E]"
                  : "bg-[#F8F9F8] border-[#DCE1DF] text-[#374151]"
              }`}
            >
              Entire Brand ({brand.trim() || "enter brand"})
            </button>
            <button
              type="button"
              onClick={() => setScope("asin")}
              className={`px-3 py-1.5 rounded-lg border text-left font-semibold transition cursor-pointer ${
                scope === "asin" || !brand.trim()
                  ? "bg-[#ECFDF5] border-[#0F766E] text-[#0F766E]"
                  : "bg-[#F8F9F8] border-[#DCE1DF] text-[#374151]"
              }`}
            >
              This ASIN / UPC Only
            </button>
          </div>
        </label>

        {status !== "blocked" && (
          <div className="grid grid-cols-3 gap-3">
            <div className="space-y-1">
              <span className="font-semibold text-[#374151] block">
                Required Units
              </span>
              <input
                type="number"
                min={1}
                value={requiredUnits}
                onChange={(e) => setRequiredUnits(e.target.value)}
                className="w-full px-2.5 py-1.5 rounded-lg border border-[#DCE1DF] font-mono"
              />
              <div className="flex flex-wrap gap-1 pt-0.5">
                {UNIT_PRESETS.map((n) => (
                  <button
                    key={n}
                    type="button"
                    onClick={() => setRequiredUnits(String(n))}
                    className={`px-1.5 py-0.5 rounded border text-[10px] font-mono cursor-pointer ${
                      requiredUnits === String(n)
                        ? "bg-[#0F766E] text-white border-[#0F766E]"
                        : "bg-white border-[#DCE1DF] text-[#374151]"
                    }`}
                  >
                    {n}
                  </button>
                ))}
              </div>
            </div>

            <label className="space-y-1">
              <span className="font-semibold text-[#374151]">
                Units Purchased
              </span>
              <input
                type="number"
                min={0}
                value={unitsPurchased}
                onChange={(e) => setUnitsPurchased(e.target.value)}
                className="w-full px-2.5 py-1.5 rounded-lg border border-[#DCE1DF] font-mono"
              />
            </label>

            <label className="space-y-1">
              <span className="font-semibold text-[#374151]">
                Invoices Needed
              </span>
              <input
                type="number"
                min={1}
                value={invoicesRequired}
                onChange={(e) => setInvoicesRequired(e.target.value)}
                className="w-full px-2.5 py-1.5 rounded-lg border border-[#DCE1DF] font-mono"
              />
            </label>
          </div>
        )}

        <div className="grid grid-cols-2 gap-3">
          <label className="space-y-1">
            <span className="font-semibold text-[#374151]">Distributor</span>
            <input
              type="text"
              value={distributor}
              onChange={(e) => setDistributor(e.target.value)}
              placeholder="e.g. EE Distribution"
              className="w-full px-2.5 py-1.5 rounded-lg border border-[#DCE1DF]"
            />
          </label>
          <label className="space-y-1">
            <span className="font-semibold text-[#374151]">
              Invoice Date (optional)
            </span>
            <input
              type="date"
              value={invoiceDate}
              onChange={(e) => setInvoiceDate(e.target.value)}
              className="w-full px-2.5 py-1.5 rounded-lg border border-[#DCE1DF]"
            />
          </label>
        </div>

        <label className="block space-y-1">
          <span className="font-semibold text-[#374151]">Notes</span>
          <input
            type="text"
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            placeholder="e.g. Seller Central says 'not accepting applications' or '400 units combined'"
            className="w-full px-2.5 py-1.5 rounded-lg border border-[#DCE1DF]"
          />
        </label>

        <div className="flex justify-end gap-2 pt-2 border-t border-[#F0F2F1]">
          <button
            type="button"
            onClick={onClose}
            className="px-3 py-1.5 rounded-lg border border-[#DCE1DF] bg-white text-[#374151] font-semibold cursor-pointer"
          >
            Cancel
          </button>
          <button
            type="submit"
            className="px-4 py-1.5 rounded-lg bg-[#0F766E] text-white font-semibold hover:bg-[#0D625B] cursor-pointer"
          >
            Save Rule
          </button>
        </div>
      </form>
    </div>
  );
}
