"use client";

import { useCallback, useEffect, useState } from "react";
import {
  CheckCircle2,
  ExternalLink,
  Loader2,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import type {
  DelistQcSummary,
  DelistQcViolation,
} from "@/app/api/inventory/delist-qc/route";

interface DelistQcPanelProps {
  onMutated?: () => Promise<void> | void;
}

function fmtChannel(mkt: string): string {
  if (mkt === "ebay") return "eBay";
  if (mkt === "poshmark") return "Poshmark";
  if (mkt === "mercari") return "Mercari";
  if (mkt === "depop") return "Depop";
  if (mkt === "etsy") return "Etsy";
  if (mkt === "facebook") return "Facebook";
  return mkt;
}

export function DelistQcPanel({ onMutated }: DelistQcPanelProps) {
  const [loading, setLoading] = useState(true);
  const [data, setData] = useState<DelistQcSummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const runCheck = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/inventory/delist-qc", { cache: "no-store" });
      const json = await res.json();
      if (!res.ok) {
        throw new Error(json.error || `QC check failed (${res.status})`);
      }
      setData(json as DelistQcSummary);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed running Delist QC");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/inventory/delist-qc", { cache: "no-store" })
      .then(async (res) => {
        const json = await res.json();
        if (!res.ok) throw new Error(json.error || `QC check failed (${res.status})`);
        return json as DelistQcSummary;
      })
      .then((json) => {
        if (!cancelled) {
          setError(null);
          setData(json);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : "Failed running Delist QC");
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const triggerFix = async (items: DelistQcViolation[], key: string) => {
    if (items.length === 0) return;
    setBusyId(key);
    setNotice(null);
    try {
      const res = await fetch("/api/inventory/delist-qc", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          items: items.map((v) => ({
            itemId: v.itemId,
            soldOnMarketplace: v.soldOnMarketplace,
            externalOrderId: v.externalOrderId,
          })),
        }),
      });
      const json = await res.json();
      if (!res.ok) {
        throw new Error(json.error || "Re-queue failed");
      }
      if (Number(json.queuedCount || 0) > 0 && typeof window !== "undefined") {
        window.postMessage({ type: "RCC_JOBS_UPDATED" }, "*");
      }
      setNotice(json.message || "Delist jobs triggered.");
      await runCheck();
      if (onMutated) await onMutated();
    } catch (err) {
      setNotice(
        err instanceof Error ? err.message : "Failed triggering delists."
      );
    } finally {
      setBusyId(null);
    }
  };

  const handleMarkAlreadyDelisted = async (v: DelistQcViolation) => {
    setBusyId(`gone:${v.itemId}`);
    setNotice(null);
    try {
      const res = await fetch("/api/inventory/delist-qc", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "mark_already_delisted",
          itemId: v.itemId,
          soldOnMarketplace: v.soldOnMarketplace,
          listingIds: v.stillActiveChannels.map((c) => c.listingId),
          marketplaces: v.stillActiveChannels.map((c) => c.marketplace),
        }),
      });
      const json = await res.json();
      if (!res.ok) {
        throw new Error(json.error || "Failed marking listing as ended");
      }
      setNotice(
        `Marked ${v.stillActiveChannels.map((c) => fmtChannel(c.marketplace)).join(", ")} as already gone for ${v.sku} (kept ${fmtChannel(v.soldOnMarketplace)} sale).`
      );
      await runCheck();
      if (onMutated) await onMutated();
    } catch (err) {
      setNotice(
        err instanceof Error ? err.message : "Failed marking listing as ended."
      );
    } finally {
      setBusyId(null);
    }
  };

  const handleDeleteFalseSale = async (v: DelistQcViolation) => {
    setBusyId(`false:${v.salesOrderId}`);
    setNotice(null);
    try {
      const res = await fetch("/api/inventory/delist-qc", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "delete_false_sale",
          salesOrderId: v.salesOrderId,
          itemId: v.itemId,
          soldOnMarketplace: v.soldOnMarketplace,
        }),
      });
      const json = await res.json();
      if (!res.ok) {
        throw new Error(json.error || "Failed removing false sale");
      }
      setNotice(`Removed false ${fmtChannel(v.soldOnMarketplace)} sale for ${v.sku} and kept listings Active.`);
      await runCheck();
      if (onMutated) await onMutated();
    } catch (err) {
      setNotice(
        err instanceof Error ? err.message : "Failed removing false sale."
      );
    } finally {
      setBusyId(null);
    }
  };

  const violations = data?.violations ?? [];
  const health = data?.health;
  const hasRisks = violations.length > 0;

  return (
    <div
      className={`rounded-xl border p-4 shadow-xs ${
        hasRisks
          ? "border-[#FCA5A5] bg-[#FEF2F2]/70"
          : "border-[#E4E4DD] bg-white"
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 min-w-0">
          {hasRisks ? (
            <ShieldAlert className="w-5 h-5 text-[#B91C1C] shrink-0" />
          ) : (
            <ShieldCheck className="w-5 h-5 text-[#0F766E] shrink-0" />
          )}
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-sm font-bold text-[#14151A]">
                Delist Quality Control (Last 30 Days)
              </h3>
              {health && (
                <span
                  className={`text-[11px] font-mono font-bold px-2 py-0.5 rounded-full ${
                    health.successRatePct >= 90
                      ? "bg-[#ECFDF5] text-[#047857]"
                      : health.successRatePct >= 70
                        ? "bg-[#FFFBEB] text-[#B45309]"
                        : "bg-[#FEE2E2] text-[#B91C1C]"
                  }`}
                >
                  {health.successRatePct}% verified ({health.completedCount} ok ·{" "}
                  {health.needsConfirmCount} confirm · {health.failedCount} fail)
                </span>
              )}
            </div>
            <p className="text-xs text-[#5C606B] mt-0.5">
              Audits recently sold single-quantity items for any cross-listings
              still marked Active. Verify each sale before delisting — or click{" "}
              <strong>Not Sold</strong> to remove a false historical sale.
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {hasRisks && (
            <button
              type="button"
              disabled={busyId !== null}
              onClick={() => {
                if (
                  window.confirm(
                    `Confirm all ${violations.length} items actually sold? This will end their live eBay listings and queue delists for other channels.`
                  )
                ) {
                  triggerFix(violations, "all");
                }
              }}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold bg-[#B91C1C] text-white hover:bg-[#991B1B] disabled:opacity-50 cursor-pointer shadow-xs"
            >
              {busyId === "all" ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Trash2 className="w-3.5 h-3.5" />
              )}
              Delist All ({violations.length})
            </button>
          )}
          <button
            type="button"
            disabled={loading}
            onClick={runCheck}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-semibold border border-[#DCE1DE] bg-white text-[#14151A] hover:border-[#0F766E] hover:text-[#0F766E] disabled:opacity-50 cursor-pointer"
          >
            <RefreshCw
              className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`}
            />
            Run Delist QC
          </button>
        </div>
      </div>

      {notice && (
        <div className="mt-3 px-3 py-2 rounded-lg border border-[#A7F3D0] bg-[#ECFDF5] text-xs font-medium text-[#065F46]">
          {notice}
        </div>
      )}

      {error && (
        <div className="mt-3 px-3 py-2 rounded-lg border border-[#FECACA] bg-[#FEF2F2] text-xs font-medium text-[#991B1B]">
          {error}
        </div>
      )}

      {!loading && !error && violations.length === 0 && (
        <div className="mt-3 flex items-center gap-2 text-xs font-medium text-[#047857] bg-[#ECFDF5]/70 border border-[#A7F3D0] rounded-lg px-3 py-2">
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          <span>
            All single-quantity items sold in the last 30 days have zero active
            cross-listings remaining.
          </span>
        </div>
      )}

      {!loading && violations.length > 0 && (
        <div className="mt-3 divide-y divide-[#FECACA] rounded-lg border border-[#FECACA] bg-white overflow-hidden">
          {violations.map((v) => (
            <div
              key={v.itemId}
              className="px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-3"
            >
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-mono text-[11px] font-semibold bg-[#F3F4F6] text-[#14151A] px-1.5 py-0.5 rounded">
                    {v.sku}
                  </span>
                  <span className="text-xs font-semibold text-[#14151A] truncate max-w-[360px]">
                    {v.title}
                  </span>
                  <span className="text-[11px] text-[#047857] font-semibold">
                    Sold on {fmtChannel(v.soldOnMarketplace)}
                    {v.grossSalePrice > 0 ? ` ($${v.grossSalePrice.toFixed(2)})` : ""} (
                    {v.soldAt ? new Date(v.soldAt).toLocaleDateString() : ""})
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-1.5 mt-1">
                  <span className="text-[11px] font-semibold text-[#B91C1C]">
                    Still active on:
                  </span>
                  {v.stillActiveChannels.map((ch) => {
                    const safeHref =
                      ch.externalUrl &&
                      ch.marketplace === "mercari" &&
                      /\/mypage\/listings\/draft/i.test(ch.externalUrl)
                        ? "https://www.mercari.com/mypage/listings/active/"
                        : ch.externalUrl;
                    return safeHref ? (
                      <a
                        key={ch.listingId}
                        href={safeHref}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold bg-[#FEE2E2] text-[#991B1B] border border-[#FECACA] hover:opacity-85"
                      >
                        {fmtChannel(ch.marketplace)}
                        {ch.listedPrice > 0 ? ` $${ch.listedPrice.toFixed(0)}` : ""}
                        <ExternalLink className="w-2.5 h-2.5" />
                      </a>
                    ) : (
                      <span
                        key={ch.listingId}
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold bg-[#FEE2E2] text-[#991B1B] border border-[#FECACA]"
                      >
                        {fmtChannel(ch.marketplace)}
                      </span>
                    );
                  })}
                  {v.failedOrStuckJobs[0]?.errorMessage && (
                    <span className="text-[11px] text-[#6B7280] truncate max-w-[320px]">
                      · Last error: {v.failedOrStuckJobs[0].errorMessage}
                    </span>
                  )}
                </div>
              </div>

              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  disabled={busyId !== null}
                  onClick={() => handleMarkAlreadyDelisted(v)}
                  title="Keep the real sale and mark these stale cross-listing(s) as already ended"
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md text-xs font-semibold border border-[#A7F3D0] bg-[#ECFDF5] text-[#047857] hover:bg-[#D1FAE5] disabled:opacity-50 cursor-pointer"
                >
                  {busyId === `gone:${v.itemId}` ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <CheckCircle2 className="w-3.5 h-3.5" />
                  )}
                  Already Gone
                </button>
                <button
                  type="button"
                  disabled={busyId !== null}
                  onClick={() => handleDeleteFalseSale(v)}
                  title="Delete this false sale record from Sales Ledger and keep all listings Active"
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md text-xs font-semibold border border-[#DCE1DE] bg-white text-[#374151] hover:border-[#0F766E] hover:text-[#0F766E] disabled:opacity-50 cursor-pointer"
                >
                  {busyId === `false:${v.salesOrderId}` ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : null}
                  Not Sold (Remove)
                </button>
                <button
                  type="button"
                  disabled={busyId !== null}
                  onClick={() => triggerFix([v], v.itemId)}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-xs font-semibold bg-[#B91C1C] text-white hover:bg-[#991B1B] disabled:opacity-50 cursor-pointer"
                >
                  {busyId === v.itemId ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Trash2 className="w-3.5 h-3.5" />
                  )}
                  Re-Queue Delist
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
