"use client";

import { useMemo, useState } from "react";
import {
  Ban,
  CheckCircle2,
  Clock,
  ExternalLink,
  Plus,
  Search,
  ShieldAlert,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import {
  GATING_STATUS_META,
  invoiceExpiryDate,
  type GatingBlockScope,
  type GatingTrackerEntry,
  type GatingTrackerStatus,
  type NewGatingEntryInput,
} from "@/lib/amazon-gating-tracker";

const UNIT_PRESETS = [10, 20, 50, 100, 400];

interface AmazonGatingTrackerTabProps {
  entries: GatingTrackerEntry[];
  onUpsert: (input: NewGatingEntryInput) => void;
  onUpdate: (id: string, patch: Partial<GatingTrackerEntry>) => void;
  onRemove: (id: string) => void;
}

export default function AmazonGatingTrackerTab({
  entries,
  onUpsert,
  onUpdate,
  onRemove,
}: AmazonGatingTrackerTabProps) {
  const [statusFilter, setStatusFilter] = useState<
    "all" | "blocked" | "ungating" | "ungated"
  >("all");
  const [search, setSearch] = useState("");
  const [showAddForm, setShowAddForm] = useState(false);
  const [nowMs] = useState(() => Date.now());

  // Manual quick-add state
  const [newBrand, setNewBrand] = useState("");
  const [newTitle, setNewTitle] = useState("");
  const [newAsin, setNewAsin] = useState("");
  const [newUpc, setNewUpc] = useState("");
  const [newStatus, setNewStatus] = useState<GatingTrackerStatus>("apply");
  const [newScope, setNewScope] = useState<GatingBlockScope>("brand");
  const [newReqUnits, setNewReqUnits] = useState("10");
  const [newReqInvoices, setNewReqInvoices] = useState("1");
  const [newPurchased, setNewPurchased] = useState("0");
  const [newDistributor, setNewDistributor] = useState("EE Distribution");
  const [newInvoiceDate, setNewInvoiceDate] = useState("");
  const [newNotes, setNewNotes] = useState("");

  const counts = useMemo(() => {
    const blocked = entries.filter((e) => e.status === "blocked").length;
    const ungating = entries.filter(
      (e) => e.status === "apply" || e.status === "in_progress"
    ).length;
    const ungated = entries.filter((e) => e.status === "ungated").length;
    return { total: entries.length, blocked, ungating, ungated };
  }, [entries]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return entries.filter((e) => {
      if (statusFilter === "blocked" && e.status !== "blocked") return false;
      if (
        statusFilter === "ungating" &&
        e.status !== "apply" &&
        e.status !== "in_progress"
      ) {
        return false;
      }
      if (statusFilter === "ungated" && e.status !== "ungated") return false;
      if (!q) return true;
      return (
        e.title.toLowerCase().includes(q) ||
        (e.brand || "").toLowerCase().includes(q) ||
        (e.asin || "").toLowerCase().includes(q) ||
        (e.upc || "").toLowerCase().includes(q) ||
        e.distributor.toLowerCase().includes(q) ||
        e.notes.toLowerCase().includes(q)
      );
    });
  }, [entries, statusFilter, search]);

  const handleAdd = (e: React.FormEvent) => {
    e.preventDefault();
    const cleanBrand = newBrand.trim();
    const cleanTitle =
      newTitle.trim() ||
      (cleanBrand ? `${cleanBrand} (Brand Gate)` : newAsin.trim() || "Gated Item");
    const reqUnits = Number(newReqUnits);
    const reqInv = Number(newReqInvoices);
    const purchased = Number(newPurchased);

    onUpsert({
      title: cleanTitle,
      brand: cleanBrand || null,
      asin: newAsin.trim().toUpperCase() || null,
      upc: newUpc.trim() || null,
      status: newStatus,
      scope: newScope,
      requiredUnits:
        newStatus === "blocked"
          ? null
          : Number.isFinite(reqUnits) && reqUnits > 0
          ? reqUnits
          : null,
      invoicesRequired:
        newStatus === "blocked"
          ? null
          : Number.isFinite(reqInv) && reqInv > 0
          ? reqInv
          : null,
      unitsPurchased:
        Number.isFinite(purchased) && purchased >= 0 ? purchased : 0,
      distributor: newDistributor.trim(),
      invoiceDate: newInvoiceDate || null,
      notes: newNotes.trim(),
    });

    setNewBrand("");
    setNewTitle("");
    setNewAsin("");
    setNewUpc("");
    setNewReqUnits("10");
    setNewReqInvoices("1");
    setNewPurchased("0");
    setNewInvoiceDate("");
    setNewNotes("");
    setShowAddForm(false);
  };

  return (
    <div className="space-y-4">
      {/* KPI Summary Bar */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        <div className="bg-white border border-[#E5E8E6] rounded-xl p-3.5">
          <div className="text-[11px] font-semibold uppercase tracking-wider text-[#5F666D]">
            Total Tracked
          </div>
          <div className="text-2xl font-extrabold font-mono tabular-nums text-[#171A1D] mt-1">
            {counts.total}
          </div>
          <div className="text-[11px] text-[#5F666D]">
            Saved locally on this browser
          </div>
        </div>
        <div className="bg-white border border-[#FECACA] rounded-xl p-3.5">
          <div className="text-[11px] font-semibold uppercase tracking-wider text-[#B91C1C]">
            Permanently Blocked
          </div>
          <div className="text-2xl font-extrabold font-mono tabular-nums text-[#B91C1C] mt-1">
            {counts.blocked}
          </div>
          <div className="text-[11px] text-[#5F666D]">
            Auto-hidden from bulk scans
          </div>
        </div>
        <div className="bg-white border border-[#FDE68A] rounded-xl p-3.5">
          <div className="text-[11px] font-semibold uppercase tracking-wider text-[#B45309]">
            Ungating Queue
          </div>
          <div className="text-2xl font-extrabold font-mono tabular-nums text-[#B45309] mt-1">
            {counts.ungating}
          </div>
          <div className="text-[11px] text-[#5F666D]">
            Tracking unit/invoice minimums
          </div>
        </div>
        <div className="bg-white border border-[#A7F3D0] rounded-xl p-3.5">
          <div className="text-[11px] font-semibold uppercase tracking-wider text-[#047857]">
            Ungated ✓
          </div>
          <div className="text-2xl font-extrabold font-mono tabular-nums text-[#047857] mt-1">
            {counts.ungated}
          </div>
          <div className="text-[11px] text-[#5F666D]">
            Approved to sell on Amazon
          </div>
        </div>
      </div>

      {/* Playbook callout for Blocked vs Quantity-Gated */}
      <div className="bg-[#F8FAFC] border border-[#CBD5E1] rounded-2xl p-4 text-xs text-[#334155] grid grid-cols-1 md:grid-cols-2 gap-3">
        <div className="space-y-1">
          <div className="font-bold text-[#B91C1C] flex items-center gap-1.5">
            <Ban className="w-3.5 h-3.5" />
            When Amazon says &ldquo;Not accepting applications&rdquo; (e.g., Polly Pocket / Mattel):
          </div>
          <p className="leading-relaxed">
            <strong>Nothing to update in Seller Central</strong> if you haven&rsquo;t bought it yet — just click{" "}
            <strong>Block</strong> here (at the ASIN or Brand level) so future scans hide it automatically.
            If you already own units, sell them on <strong>eBay</strong> via Listing Studio or ask your distributor about a return.
          </p>
        </div>
        <div className="space-y-1">
          <div className="font-bold text-[#B45309] flex items-center gap-1.5">
            <ShieldAlert className="w-3.5 h-3.5" />
            When Amazon asks for a unit minimum (e.g., 10 or 400 units for SUPER7):
          </div>
          <p className="leading-relaxed">
            Log the brand &amp; required quantity below. Invoices must be from an authorized distributor,
            dated within <strong>180 days</strong>, and show your Seller Central legal name &amp; billing address verbatim.
            High minimums (e.g., 400 units) usually aren&rsquo;t worth it early on — track them here so you don&rsquo;t waste time re-checking.
          </p>
        </div>
      </div>

      {/* Controls & Quick-Add */}
      <div className="bg-white border border-[#E5E8E6] rounded-2xl p-4 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            {(
              [
                ["all", `All (${counts.total})`],
                ["blocked", `Blocked (${counts.blocked})`],
                ["ungating", `Ungating (${counts.ungating})`],
                ["ungated", `Ungated (${counts.ungated})`],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => setStatusFilter(key)}
                className={`px-2.5 py-1 rounded-lg text-xs font-semibold transition cursor-pointer ${
                  statusFilter === key
                    ? "bg-[#0F766E] text-white"
                    : "bg-[#F2F4F3] text-[#4B5563] hover:text-[#171A1D]"
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-[#6B7280] absolute left-2.5 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search brand, ASIN, notes..."
                className="pl-8 pr-2.5 py-1.5 rounded-lg border border-[#DCE1DF] bg-[#F8F9F8] text-xs w-52 focus:bg-white focus:border-[#0F766E] focus:outline-none"
              />
            </div>
            <button
              type="button"
              onClick={() => setShowAddForm((v) => !v)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#0F766E] text-white text-xs font-semibold hover:bg-[#0D625B] transition cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              {showAddForm ? "Close Form" : "Add Brand / ASIN"}
            </button>
          </div>
        </div>

        {/* Manual Add Form */}
        {showAddForm && (
          <form
            onSubmit={handleAdd}
            className="rounded-xl border border-[#DCE1DF] bg-[#F8F9F8] p-4 space-y-3 text-xs"
          >
            <div className="font-bold text-[#171A1D] text-sm">
              Log Brand or ASIN Gating Rule
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
              <label className="space-y-1">
                <span className="font-semibold text-[#374151]">Brand</span>
                <input
                  type="text"
                  value={newBrand}
                  onChange={(e) => setNewBrand(e.target.value)}
                  placeholder="e.g. SUPER7, Polly Pocket, Mattel"
                  className="w-full px-2.5 py-1.5 rounded-lg border border-[#DCE1DF] bg-white"
                />
              </label>
              <label className="space-y-1">
                <span className="font-semibold text-[#374151]">Product Title (optional)</span>
                <input
                  type="text"
                  value={newTitle}
                  onChange={(e) => setNewTitle(e.target.value)}
                  placeholder="Leave blank for Brand-level rule"
                  className="w-full px-2.5 py-1.5 rounded-lg border border-[#DCE1DF] bg-white"
                />
              </label>
              <label className="space-y-1">
                <span className="font-semibold text-[#374151]">ASIN (optional)</span>
                <input
                  type="text"
                  value={newAsin}
                  onChange={(e) => setNewAsin(e.target.value)}
                  placeholder="e.g. B0FDH2Z9HV"
                  className="w-full px-2.5 py-1.5 rounded-lg border border-[#DCE1DF] bg-white font-mono"
                />
              </label>
              <label className="space-y-1">
                <span className="font-semibold text-[#374151]">UPC (optional)</span>
                <input
                  type="text"
                  value={newUpc}
                  onChange={(e) => setNewUpc(e.target.value)}
                  placeholder="e.g. 194735346813"
                  className="w-full px-2.5 py-1.5 rounded-lg border border-[#DCE1DF] bg-white font-mono"
                />
              </label>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
              <label className="space-y-1">
                <span className="font-semibold text-[#374151]">Status</span>
                <select
                  value={newStatus}
                  onChange={(e) =>
                    setNewStatus(e.target.value as GatingTrackerStatus)
                  }
                  className="w-full px-2.5 py-1.5 rounded-lg border border-[#DCE1DF] bg-white"
                >
                  <option value="blocked">Permanently Blocked</option>
                  <option value="apply">Can Ungate (Requires Units)</option>
                  <option value="in_progress">Ungating In Progress</option>
                  <option value="ungated">Ungated ✓</option>
                </select>
              </label>

              <label className="space-y-1">
                <span className="font-semibold text-[#374151]">Applies To</span>
                <select
                  value={newScope}
                  onChange={(e) =>
                    setNewScope(e.target.value as GatingBlockScope)
                  }
                  className="w-full px-2.5 py-1.5 rounded-lg border border-[#DCE1DF] bg-white"
                >
                  <option value="brand">Entire Brand</option>
                  <option value="asin">This ASIN / UPC Only</option>
                </select>
              </label>

              {newStatus !== "blocked" && (
                <>
                  <div className="space-y-1">
                    <span className="font-semibold text-[#374151] block">
                      Required Units
                    </span>
                    <input
                      type="number"
                      min={1}
                      value={newReqUnits}
                      onChange={(e) => setNewReqUnits(e.target.value)}
                      className="w-full px-2.5 py-1.5 rounded-lg border border-[#DCE1DF] bg-white font-mono"
                    />
                    <div className="flex flex-wrap gap-1 pt-0.5">
                      {UNIT_PRESETS.map((n) => (
                        <button
                          key={n}
                          type="button"
                          onClick={() => setNewReqUnits(String(n))}
                          className="px-1.5 py-0.5 rounded bg-white border border-[#DCE1DF] text-[10px] font-mono hover:border-[#0F766E] cursor-pointer"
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
                      value={newPurchased}
                      onChange={(e) => setNewPurchased(e.target.value)}
                      className="w-full px-2.5 py-1.5 rounded-lg border border-[#DCE1DF] bg-white font-mono"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="font-semibold text-[#374151]">
                      Invoices Needed
                    </span>
                    <input
                      type="number"
                      min={1}
                      value={newReqInvoices}
                      onChange={(e) => setNewReqInvoices(e.target.value)}
                      className="w-full px-2.5 py-1.5 rounded-lg border border-[#DCE1DF] bg-white font-mono"
                    />
                  </label>
                </>
              )}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <label className="space-y-1">
                <span className="font-semibold text-[#374151]">Distributor</span>
                <input
                  type="text"
                  value={newDistributor}
                  onChange={(e) => setNewDistributor(e.target.value)}
                  placeholder="e.g. EE Distribution"
                  className="w-full px-2.5 py-1.5 rounded-lg border border-[#DCE1DF] bg-white"
                />
              </label>
              <label className="space-y-1">
                <span className="font-semibold text-[#374151]">
                  Invoice Date (180-day window)
                </span>
                <input
                  type="date"
                  value={newInvoiceDate}
                  onChange={(e) => setNewInvoiceDate(e.target.value)}
                  className="w-full px-2.5 py-1.5 rounded-lg border border-[#DCE1DF] bg-white"
                />
              </label>
              <label className="space-y-1">
                <span className="font-semibold text-[#374151]">Notes</span>
                <input
                  type="text"
                  value={newNotes}
                  onChange={(e) => setNewNotes(e.target.value)}
                  placeholder="e.g. Insurance required, or 400u too high for now"
                  className="w-full px-2.5 py-1.5 rounded-lg border border-[#DCE1DF] bg-white"
                />
              </label>
            </div>

            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setShowAddForm(false)}
                className="px-3 py-1.5 rounded-lg border border-[#DCE1DF] bg-white text-[#374151] font-semibold cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="px-4 py-1.5 rounded-lg bg-[#0F766E] text-white font-semibold hover:bg-[#0D625B] cursor-pointer"
              >
                Save to Gating Tracker
              </button>
            </div>
          </form>
        )}

        {/* Entries List */}
        {filtered.length === 0 ? (
          <div className="text-center py-10 px-4 text-xs text-[#5F666D] border border-dashed border-[#DCE1DF] rounded-xl">
            {entries.length === 0 ? (
              <div className="space-y-1.5">
                <ShieldCheck className="w-6 h-6 mx-auto text-[#9CA3AF]" />
                <div className="font-semibold text-[#171A1D]">
                  No gated brands or ASINs logged yet
                </div>
                <p>
                  Click <strong>Block</strong> or <strong>Track</strong> on any
                  row in the Bulk Scanner or Single-Item Analyzer — or click{" "}
                  <strong>Add Brand / ASIN</strong> above to log rules like{" "}
                  <span className="font-mono">SUPER7 (400 units)</span> or{" "}
                  <span className="font-mono">Polly Pocket (Blocked)</span>.
                </p>
              </div>
            ) : (
              <div>No entries match your current filter/search.</div>
            )}
          </div>
        ) : (
          <div className="space-y-3">
            {filtered.map((entry) => {
              const meta = GATING_STATUS_META[entry.status];
              const pct =
                entry.requiredUnits && entry.requiredUnits > 0
                  ? Math.min(
                      100,
                      Math.round(
                        (entry.unitsPurchased / entry.requiredUnits) * 100
                      )
                    )
                  : null;
              const remaining =
                entry.requiredUnits && entry.requiredUnits > 0
                  ? Math.max(0, entry.requiredUnits - entry.unitsPurchased)
                  : null;
              const expiry = invoiceExpiryDate(entry);
              const daysLeft = expiry
                ? Math.ceil((expiry.getTime() - nowMs) / (1000 * 60 * 60 * 24))
                : null;
              const gateUrl =
                entry.approvalUrl ||
                (entry.asin || entry.upc
                  ? `https://sellercentral.amazon.com/product-search/search?q=${encodeURIComponent(
                      entry.asin || entry.upc || ""
                    )}`
                  : null);

              return (
                <div
                  key={entry.id}
                  className="rounded-xl border border-[#E5E8E6] bg-[#FCFDFC] p-3.5 space-y-2.5 text-xs"
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="space-y-1 min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span
                          className={`inline-block px-2 py-0.5 rounded-full text-[10px] font-bold border ${meta.classes}`}
                        >
                          {meta.label}
                        </span>
                        <span className="inline-block px-2 py-0.5 rounded-full text-[10px] font-semibold bg-[#F3F4F6] text-[#374151] border border-[#E5E7EB]">
                          {entry.scope === "brand"
                            ? "Entire Brand"
                            : "This ASIN"}
                        </span>
                        {entry.brand && (
                          <span className="font-bold text-[#0F766E]">
                            {entry.brand}
                          </span>
                        )}
                      </div>
                      <div className="font-semibold text-[#171A1D] text-sm">
                        {entry.title}
                      </div>
                      <div className="text-[11px] font-mono text-[#5F666D] flex flex-wrap gap-x-3 gap-y-0.5">
                        {entry.asin && <span>ASIN: {entry.asin}</span>}
                        {entry.upc && <span>UPC: {entry.upc}</span>}
                        {entry.distributor && (
                          <span className="font-sans">
                            Distributor: <strong>{entry.distributor}</strong>
                          </span>
                        )}
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      <select
                        value={entry.status}
                        onChange={(e) =>
                          onUpdate(entry.id, {
                            status: e.target.value as GatingTrackerStatus,
                          })
                        }
                        aria-label="Gating status"
                        className="px-2 py-1 rounded-lg border border-[#DCE1DF] bg-white text-[11px] font-semibold"
                      >
                        <option value="blocked">Permanently Blocked</option>
                        <option value="apply">Can Ungate</option>
                        <option value="in_progress">Ungating In Progress</option>
                        <option value="ungated">Ungated ✓</option>
                      </select>

                      {entry.brand && (
                        <button
                          type="button"
                          onClick={() =>
                            onUpdate(entry.id, {
                              scope:
                                entry.scope === "brand" ? "asin" : "brand",
                            })
                          }
                          title="Toggle whether this rule applies to the entire brand or just this ASIN"
                          className="px-2 py-1 rounded-lg border border-[#DCE1DF] bg-white text-[11px] font-semibold text-[#374151] hover:border-[#0F766E] cursor-pointer"
                        >
                          {entry.scope === "brand"
                            ? "Switch to ASIN Only"
                            : "Apply to Entire Brand"}
                        </button>
                      )}

                      {gateUrl && (
                        <a
                          href={gateUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-[#FFFBEB] text-[#92400E] border border-[#FDE68A] text-[11px] font-semibold hover:bg-[#FEF3C7]"
                        >
                          Seller Central
                          <ExternalLink className="w-3 h-3" />
                        </a>
                      )}

                      <button
                        type="button"
                        onClick={() => onRemove(entry.id)}
                        aria-label="Delete gating entry"
                        className="p-1.5 rounded-lg text-[#9CA3AF] hover:text-[#B91C1C] hover:bg-[#FEF2F2] cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>

                  {/* Unit Purchase Progress (when not permanently blocked) */}
                  {entry.status !== "blocked" && (
                    <div className="rounded-lg bg-white border border-[#E5E8E6] p-2.5 space-y-2">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-semibold text-[#374151]">
                            Invoice Qty Progress:
                          </span>
                          <input
                            type="number"
                            min={0}
                            value={entry.unitsPurchased}
                            onChange={(e) => {
                              const v = Math.max(0, Number(e.target.value) || 0);
                              onUpdate(entry.id, {
                                unitsPurchased: v,
                                status:
                                  entry.status === "apply" && v > 0
                                    ? "in_progress"
                                    : entry.status,
                              });
                            }}
                            aria-label="Units purchased"
                            className="w-16 px-2 py-0.5 rounded border border-[#DCE1DF] font-mono text-right"
                          />
                          <span className="text-[#5F666D]">/</span>
                          <input
                            type="number"
                            min={1}
                            value={entry.requiredUnits ?? ""}
                            placeholder="min"
                            onChange={(e) => {
                              const raw = e.target.value;
                              const v = Number(raw);
                              onUpdate(entry.id, {
                                requiredUnits:
                                  raw === "" || !Number.isFinite(v) || v <= 0
                                    ? null
                                    : v,
                              });
                            }}
                            aria-label="Required units"
                            className="w-16 px-2 py-0.5 rounded border border-[#DCE1DF] font-mono text-right"
                          />
                          <span className="text-[#5F666D]">units</span>
                          <button
                            type="button"
                            onClick={() =>
                              onUpdate(entry.id, {
                                unitsPurchased: entry.unitsPurchased + 10,
                                status:
                                  entry.status === "apply"
                                    ? "in_progress"
                                    : entry.status,
                              })
                            }
                            className="px-2 py-0.5 rounded bg-[#ECFDF5] text-[#047857] border border-[#A7F3D0] text-[10px] font-bold hover:bg-[#D1FAE5] cursor-pointer"
                          >
                            +10u
                          </button>
                          {entry.invoicesRequired && (
                            <span className="text-[11px] text-[#5F666D]">
                              · ≥{entry.invoicesRequired} invoice
                              {entry.invoicesRequired > 1 ? "s" : ""}
                            </span>
                          )}
                        </div>

                        <div className="flex items-center gap-2 text-[11px]">
                          {remaining !== null && remaining === 0 && (
                            <span className="inline-flex items-center gap-1 font-bold text-[#047857]">
                              <CheckCircle2 className="w-3.5 h-3.5" />
                              Ready to submit invoice!
                            </span>
                          )}
                          {remaining !== null && remaining > 0 && (
                            <span className="font-mono text-[#5F666D]">
                              {remaining} more needed ({pct}%)
                            </span>
                          )}
                          {daysLeft !== null && (
                            <span
                              className={`inline-flex items-center gap-1 font-semibold ${
                                daysLeft <= 30
                                  ? "text-[#B91C1C]"
                                  : "text-[#5F666D]"
                              }`}
                            >
                              <Clock className="w-3 h-3" />
                              {daysLeft > 0
                                ? `Invoice expires in ${daysLeft}d`
                                : "Invoice >180d expired"}
                            </span>
                          )}
                        </div>
                      </div>

                      {pct !== null && (
                        <div className="h-1.5 w-full rounded-full bg-[#E5E8E6] overflow-hidden">
                          <div
                            className={`h-full transition-all ${
                              pct >= 100 ? "bg-[#059669]" : "bg-[#0F766E]"
                            }`}
                            style={{ width: `${pct}%` }}
                          />
                        </div>
                      )}
                    </div>
                  )}

                  {/* Amazon Restriction Reasons (from SP-API) */}
                  {entry.reasons.length > 0 && (
                    <ul className="list-disc pl-4 text-[11px] text-[#B91C1C] space-y-0.5">
                      {entry.reasons.map((reason, idx) => (
                        <li key={idx}>{reason}</li>
                      ))}
                    </ul>
                  )}

                  {/* Inline Notes */}
                  <input
                    type="text"
                    value={entry.notes}
                    onChange={(e) =>
                      onUpdate(entry.id, { notes: e.target.value })
                    }
                    placeholder="Add note (e.g., 'Polly Pocket closed to applications' or 'SUPER7 requires 400 units — skip for now')..."
                    className="w-full px-2.5 py-1 rounded-lg border border-transparent hover:border-[#DCE1DF] focus:border-[#0F766E] bg-transparent focus:bg-white text-[11px] text-[#374151] focus:outline-none"
                  />
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
