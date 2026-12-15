"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Copy,
  ExternalLink,
  EyeOff,
  GitMerge,
  Loader2,
  RefreshCw,
  ShieldAlert,
  Trash2,
  X,
} from "lucide-react";
import type {
  DuplicateAuditGroup,
  DuplicateAuditItem,
} from "@/app/api/inventory/duplicates/route";

const IGNORED_GROUPS_STORAGE_KEY = "rcc_ignored_duplicate_groups_v1";

interface DuplicateAuditModalProps {
  open: boolean;
  onClose: () => void;
  onMutated: () => Promise<void> | void;
  pushToast: (
    tone: "success" | "error" | "info",
    title: string,
    detail?: string
  ) => void;
}

type FilterTab = "all" | "double_sell_risk" | "active_duplicate";

const CHANNEL_BADGE_STYLES: Record<string, string> = {
  ebay: "bg-[#FEF3C7] text-[#92400E] border-[#FDE68A]",
  poshmark: "bg-[#FCE7F3] text-[#9D174D] border-[#FBCFE8]",
  mercari: "bg-[#EDE9FE] text-[#5B21B6] border-[#DDD6FE]",
  depop: "bg-[#FEE2E2] text-[#991B1B] border-[#FECACA]",
  etsy: "bg-[#FFEDD5] text-[#9A3412] border-[#FED7AA]",
  facebook: "bg-[#DBEAFE] text-[#1E40AF] border-[#BFDBFE]",
};

function formatChannelLabel(mkt: string): string {
  if (mkt === "ebay") return "eBay";
  if (mkt === "poshmark") return "Poshmark";
  if (mkt === "mercari") return "Mercari";
  if (mkt === "depop") return "Depop";
  if (mkt === "etsy") return "Etsy";
  if (mkt === "facebook") return "Facebook";
  return mkt;
}

export function DuplicateAuditModal({
  open,
  onClose,
  onMutated,
  pushToast,
}: DuplicateAuditModalProps) {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [groups, setGroups] = useState<DuplicateAuditGroup[]>([]);
  const [scannedItems, setScannedItems] = useState(0);
  const [filter, setFilter] = useState<FilterTab>("all");
  const [showIgnored, setShowIgnored] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [ignoredIds, setIgnoredIds] = useState<string[]>(() => {
    if (typeof window === "undefined") return [];
    try {
      const raw = window.localStorage.getItem(IGNORED_GROUPS_STORAGE_KEY);
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed.map(String) : [];
    } catch {
      return [];
    }
  });

  const ignoredSet = useMemo(() => new Set(ignoredIds), [ignoredIds]);

  const persistIgnored = useCallback((next: string[]) => {
    setIgnoredIds(next);
    try {
      window.localStorage.setItem(
        IGNORED_GROUPS_STORAGE_KEY,
        JSON.stringify(next)
      );
    } catch {
      // ignore storage quota errors
    }
  }, []);

  const fetchDuplicates = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/inventory/duplicates", {
        cache: "no-store",
      });
      const json = await res.json();
      if (!res.ok) {
        throw new Error(json.error || `Scan failed (${res.status})`);
      }
      setGroups(Array.isArray(json.groups) ? json.groups : []);
      setScannedItems(Number(json.scannedItems || 0));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to scan inventory");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    fetch("/api/inventory/duplicates", { cache: "no-store" })
      .then(async (res) => {
        const json = await res.json();
        if (!res.ok) {
          throw new Error(json.error || `Scan failed (${res.status})`);
        }
        return json;
      })
      .then((json) => {
        if (cancelled) return;
        setError(null);
        setGroups(Array.isArray(json.groups) ? json.groups : []);
        setScannedItems(Number(json.scannedItems || 0));
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : "Failed to scan inventory");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open]);

  const visibleGroups = useMemo(() => {
    return groups.filter((g) => {
      if (!showIgnored && ignoredSet.has(g.groupId)) return false;
      if (filter !== "all" && g.kind !== filter) return false;
      return true;
    });
  }, [groups, showIgnored, ignoredSet, filter]);

  const counts = useMemo(() => {
    const activeGroups = groups.filter((g) => !ignoredSet.has(g.groupId));
    return {
      total: activeGroups.length,
      critical: activeGroups.filter((g) => g.kind === "double_sell_risk")
        .length,
      warning: activeGroups.filter((g) => g.kind === "active_duplicate").length,
      ignored: groups.filter((g) => ignoredSet.has(g.groupId)).length,
    };
  }, [groups, ignoredSet]);

  const handleMerge = async (
    group: DuplicateAuditGroup,
    keepItem: DuplicateAuditItem
  ) => {
    const toRemove = group.items.filter((i) => i.id !== keepItem.id);
    if (toRemove.length === 0) return;

    const key = `merge:${group.groupId}:${keepItem.id}`;
    setBusyKey(key);
    try {
      let totalEnded = 0;
      let totalQueued = 0;
      for (const rem of toRemove) {
        const res = await fetch("/api/inventory/duplicates", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "merge",
            keepItemId: keepItem.id,
            removeItemId: rem.id,
          }),
        });
        const json = await res.json();
        if (!res.ok) {
          throw new Error(json.error || "Merge failed");
        }
        totalEnded += Number(json.endedCount || 0);
        totalQueued += Number(json.queuedCount || 0);
      }
      if (totalQueued > 0 && typeof window !== "undefined") {
        window.postMessage({ type: "RCC_JOBS_UPDATED" }, "*");
      }
      pushToast(
        "success",
        "Duplicate Merged",
        totalEnded > 0 || totalQueued > 0
          ? `Kept ${keepItem.sku} — ended ${totalEnded} API listing${totalEnded === 1 ? "" : "s"} & queued ${totalQueued} extension delist${totalQueued === 1 ? "" : "s"}.`
          : `Kept ${keepItem.sku} and merged ${toRemove.length} duplicate record${toRemove.length === 1 ? "" : "s"}.`
      );
      await fetchDuplicates();
      await onMutated();
    } catch (err) {
      pushToast(
        "error",
        "Merge Failed",
        err instanceof Error ? err.message : "Could not merge records."
      );
    } finally {
      setBusyKey(null);
    }
  };

  const handleMergeSingle = async (
    group: DuplicateAuditGroup,
    removeItem: DuplicateAuditItem,
    keepItem: DuplicateAuditItem
  ) => {
    const key = `merge1:${group.groupId}:${removeItem.id}:${keepItem.id}`;
    setBusyKey(key);
    try {
      const res = await fetch("/api/inventory/duplicates", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "merge",
          keepItemId: keepItem.id,
          removeItemId: removeItem.id,
        }),
      });
      const json = await res.json();
      if (!res.ok) {
        throw new Error(json.error || "Merge failed");
      }
      const ended = Number(json.endedCount || 0);
      const queued = Number(json.queuedCount || 0);
      if (queued > 0 && typeof window !== "undefined") {
        window.postMessage({ type: "RCC_JOBS_UPDATED" }, "*");
      }
      pushToast(
        "success",
        "Merged Single Duplicate",
        ended > 0 || queued > 0
          ? `Merged ${removeItem.sku} into ${keepItem.sku} (ended ${ended} API, queued ${queued} extension delist).`
          : `Merged ${removeItem.sku} cleanly into ${keepItem.sku} (other items untouched).`
      );
      await fetchDuplicates();
      await onMutated();
    } catch (err) {
      pushToast(
        "error",
        "Merge Failed",
        err instanceof Error ? err.message : "Could not merge records."
      );
    } finally {
      setBusyKey(null);
    }
  };

  const handleDelistAndMerge = async (group: DuplicateAuditGroup) => {
    const soldItem = group.items.find((i) => i.status === "sold");
    const activeDuplicates = group.items.filter((i) => i.status === "active");
    if (!soldItem || activeDuplicates.length === 0) return;

    const latestPaidSale =
      soldItem.sales.find(
        (s) =>
          s.fulfillmentStatus !== "unpaid" &&
          s.fulfillmentStatus !== "returned"
      ) || soldItem.sales[0];

    const key = `delist:${group.groupId}`;
    setBusyKey(key);
    try {
      let totalEnded = 0;
      let totalQueued = 0;
      for (const dup of activeDuplicates) {
        const res = await fetch("/api/inventory/duplicates", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "delist_and_merge",
            activeDuplicateId: dup.id,
            soldItemId: soldItem.id,
            soldOnMarketplace: latestPaidSale?.marketplace || "poshmark",
            externalOrderId: latestPaidSale?.externalOrderId || undefined,
          }),
        });
        const json = await res.json();
        if (!res.ok) {
          throw new Error(json.error || "Auto-delist & merge failed");
        }
        totalEnded += Number(json.endedCount || 0);
        totalQueued += Number(json.queuedCount || 0);
      }
      if (totalQueued > 0 && typeof window !== "undefined") {
        window.postMessage({ type: "RCC_JOBS_UPDATED" }, "*");
      }

      pushToast(
        "success",
        "Double-Sell Risk Cleared",
        `Ended ${totalEnded} API listing${totalEnded === 1 ? "" : "s"}, queued ${totalQueued} extension delist${totalQueued === 1 ? "" : "s"}, and merged into ${soldItem.sku}.`
      );
      await fetchDuplicates();
      await onMutated();
    } catch (err) {
      pushToast(
        "error",
        "Delist & Merge Failed",
        err instanceof Error ? err.message : "Could not resolve duplicate."
      );
    } finally {
      setBusyKey(null);
    }
  };

  const handleToggleIgnore = (groupId: string) => {
    if (ignoredSet.has(groupId)) {
      persistIgnored(ignoredIds.filter((id) => id !== groupId));
    } else {
      persistIgnored([...ignoredIds, groupId]);
    }
  };

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 bg-black/50 backdrop-blur-[2px] flex items-center justify-center p-3 sm:p-6"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="bg-white rounded-xl border border-[#E4E4DD] shadow-2xl w-full max-w-5xl max-h-[88vh] flex flex-col overflow-hidden">
        {/* Header */}
        <div className="px-5 py-4 border-b border-[#E4E4DD] flex items-center justify-between gap-3 bg-[#FAFAF8]">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <Copy className="w-4 h-4 text-[#0F766E] shrink-0" />
              <h2 className="text-base font-bold text-[#14151A] truncate">
                Duplicate Inventory &amp; Double-Sell Audit
              </h2>
              {!loading && (
                <span className="text-[11px] font-mono text-[#6B7280] bg-[#F3F4F6] px-2 py-0.5 rounded-full">
                  {scannedItems.toLocaleString()} items scanned
                </span>
              )}
            </div>
            <p className="text-xs text-[#6B7280] mt-0.5">
              Finds duplicate SKUs sharing an item number, listing ID, or
              identical title — flagging any active copy of a recently sold item
              first.
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={loading}
              onClick={fetchDuplicates}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-xs font-semibold border border-[#DCE1DE] bg-white text-[#14151A] hover:border-[#0F766E] hover:text-[#0F766E] disabled:opacity-50 cursor-pointer"
            >
              <RefreshCw
                className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`}
              />
              Rescan
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close duplicate audit"
              className="p-1.5 rounded-md text-[#6B7280] hover:bg-[#F3F4F6] hover:text-[#14151A] cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Filter Bar */}
        <div className="px-5 py-2.5 border-b border-[#EFEFE9] flex flex-wrap items-center justify-between gap-2 bg-white">
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setFilter("all")}
              className={`px-2.5 py-1 rounded-md text-xs font-semibold cursor-pointer transition ${
                filter === "all"
                  ? "bg-[#14151A] text-white"
                  : "bg-[#F3F4F6] text-[#4B5563] hover:bg-[#E5E7EB]"
              }`}
            >
              All ({counts.total})
            </button>
            <button
              type="button"
              onClick={() => setFilter("double_sell_risk")}
              className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-semibold cursor-pointer transition ${
                filter === "double_sell_risk"
                  ? "bg-[#B91C1C] text-white"
                  : "bg-[#FEF2F2] text-[#B91C1C] hover:bg-[#FEE2E2]"
              }`}
            >
              <ShieldAlert className="w-3.5 h-3.5" />
              Double-Sell Risk ({counts.critical})
            </button>
            <button
              type="button"
              onClick={() => setFilter("active_duplicate")}
              className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-semibold cursor-pointer transition ${
                filter === "active_duplicate"
                  ? "bg-[#B45309] text-white"
                  : "bg-[#FFFBEB] text-[#B45309] hover:bg-[#FEF3C7]"
              }`}
            >
              <AlertTriangle className="w-3.5 h-3.5" />
              Active Duplicates ({counts.warning})
            </button>
          </div>

          {counts.ignored > 0 && (
            <button
              type="button"
              onClick={() => setShowIgnored((v) => !v)}
              className="inline-flex items-center gap-1 text-xs font-medium text-[#6B7280] hover:text-[#14151A] cursor-pointer"
            >
              <EyeOff className="w-3.5 h-3.5" />
              {showIgnored
                ? "Hide ignored"
                : `Show ${counts.ignored} ignored`}
            </button>
          )}
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-5 space-y-4 bg-[#F7F7F4]">
          {loading ? (
            <div className="py-16 flex flex-col items-center justify-center text-[#6B7280] gap-2">
              <Loader2 className="w-6 h-6 animate-spin text-[#0F766E]" />
              <p className="text-sm font-medium">
                Scanning active &amp; recently sold inventory for duplicates...
              </p>
            </div>
          ) : error ? (
            <div className="rounded-lg border border-[#FECACA] bg-[#FEF2F2] p-4 text-sm text-[#B91C1C]">
              {error}
            </div>
          ) : visibleGroups.length === 0 ? (
            <div className="py-16 flex flex-col items-center justify-center text-center gap-2">
              <CheckCircle2 className="w-10 h-10 text-[#059669]" />
              <h3 className="text-sm font-bold text-[#14151A]">
                No Duplicate Risks Found
              </h3>
              <p className="text-xs text-[#6B7280] max-w-md">
                {filter === "all"
                  ? "Your active inventory looks clean — no duplicate SKUs or active copies of recently sold items detected."
                  : "No items match this filter."}
              </p>
            </div>
          ) : (
            visibleGroups.map((group) => {
              const isCritical = group.kind === "double_sell_risk";
              const isIgnored = ignoredSet.has(group.groupId);
              const delistBusy = busyKey === `delist:${group.groupId}`;

              return (
                <div
                  key={group.groupId}
                  className={`rounded-xl border bg-white shadow-xs overflow-hidden ${
                    isCritical
                      ? "border-[#FCA5A5]"
                      : "border-[#E4E4DD]"
                  } ${isIgnored ? "opacity-65" : ""}`}
                >
                  {/* Group Banner */}
                  <div
                    className={`px-4 py-2.5 border-b flex flex-wrap items-center justify-between gap-2 ${
                      isCritical
                        ? "bg-[#FEF2F2] border-[#FECACA]"
                        : "bg-[#FFFBEB] border-[#FDE68A]"
                    }`}
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      {isCritical ? (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold bg-[#B91C1C] text-white">
                          <ShieldAlert className="w-3 h-3" />
                          DOUBLE-SELL RISK
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold bg-[#B45309] text-white">
                          <AlertTriangle className="w-3 h-3" />
                          ACTIVE DUPLICATE ({group.items.length})
                        </span>
                      )}
                      {group.reasons.map((reason) => (
                        <span
                          key={reason}
                          className="text-[11px] font-semibold px-2 py-0.5 rounded bg-white/80 text-[#374151] border border-black/10"
                        >
                          {reason}
                        </span>
                      ))}
                    </div>

                    <div className="flex items-center gap-2">
                      {isCritical && (
                        <button
                          type="button"
                          disabled={busyKey !== null}
                          onClick={() => handleDelistAndMerge(group)}
                          className="inline-flex items-center gap-1.5 px-3 py-1 rounded-md text-xs font-bold bg-[#B91C1C] text-white hover:bg-[#991B1B] disabled:opacity-50 cursor-pointer shadow-xs"
                        >
                          {delistBusy ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <Trash2 className="w-3.5 h-3.5" />
                          )}
                          End Active Listings &amp; Merge
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => handleToggleIgnore(group.groupId)}
                        className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-semibold text-[#6B7280] hover:bg-white/80 hover:text-[#14151A] cursor-pointer"
                      >
                        <EyeOff className="w-3 h-3" />
                        {isIgnored ? "Unignore" : "Ignore"}
                      </button>
                    </div>
                  </div>

                  {/* Side-by-side Items */}
                  <div className="grid grid-cols-1 md:grid-cols-2 divide-y md:divide-y-0 md:divide-x divide-[#EFEFE9]">
                    {group.items.map((item) => {
                      const isSold = item.status === "sold";
                      const isRecommended =
                        !isCritical && item.id === group.recommendedKeepId;
                      const mergeBusy =
                        busyKey === `merge:${group.groupId}:${item.id}`;

                      return (
                        <div
                          key={item.id}
                          className="p-4 flex flex-col justify-between gap-3"
                        >
                          <div className="flex gap-3 min-w-0">
                            {item.thumbUrl ? (
                              // eslint-disable-next-line @next/next/no-img-element
                              <img
                                src={item.thumbUrl}
                                alt={item.title}
                                className="w-14 h-14 rounded-lg object-cover border border-[#E4E4DD] shrink-0 bg-[#F9FAFB]"
                              />
                            ) : (
                              <div className="w-14 h-14 rounded-lg border border-[#E4E4DD] bg-[#F3F4F6] shrink-0" />
                            )}
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-1.5 mb-1">
                                <span
                                  className={`px-1.5 py-0.5 rounded text-[10px] font-bold uppercase ${
                                    isSold
                                      ? "bg-[#ECFDF5] text-[#047857] border border-[#A7F3D0]"
                                      : "bg-[#EFF6FF] text-[#1D4ED8] border border-[#BFDBFE]"
                                  }`}
                                >
                                  {item.status}
                                </span>
                                {isRecommended && (
                                  <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-[#0F766E] text-white">
                                    Recommended Keep
                                  </span>
                                )}
                                <span className="font-mono text-[11px] font-semibold text-[#374151] bg-[#F3F4F6] px-1.5 py-0.5 rounded break-all">
                                  {item.sku}
                                </span>
                              </div>
                              <p className="text-xs font-semibold text-[#14151A] line-clamp-2">
                                {item.title}
                              </p>

                              {/* Channels */}
                              <div className="flex flex-wrap gap-1.5 mt-2">
                                {item.listings.length === 0 ? (
                                  <span className="text-[11px] text-[#9CA3AF]">
                                    No marketplace listings attached
                                  </span>
                                ) : (
                                  item.listings.map((l) => {
                                    const isLive =
                                      l.status === "active" ||
                                      l.status === "draft";
                                    const cls = isLive
                                      ? CHANNEL_BADGE_STYLES[l.marketplace] ||
                                        "bg-[#F3F4F6] text-[#374151] border-[#E5E7EB]"
                                      : "bg-[#F9FAFB] text-[#9CA3AF] border-[#E5E7EB] line-through";
                                    const content = (
                                      <>
                                        <span>
                                          {formatChannelLabel(l.marketplace)}
                                        </span>
                                        {l.listedPrice > 0 && (
                                          <span className="font-mono">
                                            ${l.listedPrice.toFixed(0)}
                                          </span>
                                        )}
                                        <span className="opacity-75 text-[10px]">
                                          ({l.status})
                                        </span>
                                        {l.externalUrl && (
                                          <ExternalLink className="w-2.5 h-2.5 opacity-70" />
                                        )}
                                      </>
                                    );
                                    return l.externalUrl ? (
                                      <a
                                        key={l.id}
                                        href={l.externalUrl}
                                        target="_blank"
                                        rel="noreferrer"
                                        className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold border ${cls} hover:opacity-85`}
                                      >
                                        {content}
                                      </a>
                                    ) : (
                                      <span
                                        key={l.id}
                                        className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold border ${cls}`}
                                      >
                                        {content}
                                      </span>
                                    );
                                  })
                                )}
                              </div>

                              {/* Sales if any */}
                              {item.sales.length > 0 && (
                                <div className="mt-2 space-y-1">
                                  {item.sales.slice(0, 2).map((s) => (
                                    <div
                                      key={s.id}
                                      className="text-[11px] text-[#047857] bg-[#ECFDF5] border border-[#A7F3D0] rounded px-2 py-1 flex items-center justify-between gap-2"
                                    >
                                      <span className="font-semibold">
                                        Sold on{" "}
                                        {formatChannelLabel(s.marketplace)} · $
                                        {s.grossSalePrice.toFixed(2)}
                                      </span>
                                      <span className="font-mono text-[10px] text-[#065F46]">
                                        {s.soldAt
                                          ? new Date(
                                              s.soldAt
                                            ).toLocaleDateString()
                                          : ""}
                                      </span>
                                    </div>
                                  ))}
                                </div>
                              )}
                            </div>
                          </div>

                          {/* Merge CTA */}
                          {(() => {
                            const others = group.items.filter((o) => o.id !== item.id);
                            const baseSku = item.sku
                              .replace(/-OLD-[a-z0-9]+$/i, "")
                              .trim()
                              .toLowerCase();
                            const matchedBase =
                              group.items.length > 2
                                ? others.find(
                                    (o) =>
                                      o.sku.trim().toLowerCase() === baseSku &&
                                      o.sku.trim().toLowerCase() !==
                                        item.sku.trim().toLowerCase()
                                  ) ||
                                  (/-OLD-/i.test(item.sku)
                                    ? others.find((o) => !/-OLD-/i.test(o.sku))
                                    : null)
                                : null;
                            const singleKey = matchedBase
                              ? `merge1:${group.groupId}:${item.id}:${matchedBase.id}`
                              : "";
                            return (
                              <div className="pt-2 border-t border-[#F3F4F6] flex flex-wrap items-center justify-end gap-1.5">
                                {matchedBase && (
                                  <button
                                    type="button"
                                    disabled={busyKey !== null}
                                    onClick={() =>
                                      handleMergeSingle(group, item, matchedBase)
                                    }
                                    title={`Merge ONLY ${item.sku} into ${matchedBase.sku} without touching other items in this group`}
                                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md text-xs font-semibold bg-[#EEF2FF] border border-[#C7D2FE] text-[#4338CA] hover:bg-[#E0E7FF] cursor-pointer disabled:opacity-50 transition"
                                  >
                                    {busyKey === singleKey ? (
                                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                    ) : (
                                      <GitMerge className="w-3.5 h-3.5" />
                                    )}
                                    Merge Only Into {matchedBase.sku.split(/\s+/).at(-1) || matchedBase.sku}
                                  </button>
                                )}
                                <button
                                  type="button"
                                  disabled={busyKey !== null}
                                  onClick={() => handleMerge(group, item)}
                                  className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-semibold cursor-pointer disabled:opacity-50 transition ${
                                    isRecommended && group.items.length === 2
                                      ? "bg-[#0F766E] text-white hover:bg-[#0B5B55]"
                                      : "border border-[#DCE1DE] bg-white text-[#14151A] hover:border-[#0F766E] hover:text-[#0F766E]"
                                  }`}
                                >
                                  {mergeBusy ? (
                                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                  ) : (
                                    <GitMerge className="w-3.5 h-3.5" />
                                  )}
                                  {group.items.length > 2
                                    ? `Keep This & Merge All (${others.length})`
                                    : "Keep This & Merge Other"}
                                </button>
                              </div>
                            );
                          })()}
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
