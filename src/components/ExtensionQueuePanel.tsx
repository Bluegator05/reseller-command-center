"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Copy,
  Download,
  ExternalLink,
  History,
  Loader2,
  OctagonX,
  Play,
  Puzzle,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Terminal,
  Trash2,
} from "lucide-react";
import { CrossChannelAuditPanel } from "./CrossChannelAuditPanel";
import { DelistQcPanel } from "./DelistQcPanel";
import { resolveChannelJobUrl } from "@/lib/marketplace-links";
import type { ChannelJob, JobStatusType } from "@/lib/types";

interface ExtensionQueuePanelProps {
  jobs: ChannelJob[];
  recentJobs?: ChannelJob[];
  activeItemIds?: string[];
  isLive?: boolean;
  onUpdateJobStatus: (params: {
    jobId: string;
    status: JobStatusType;
    externalUrl?: string;
    listedPrice?: number;
  }) => Promise<void>;
  onDeleteJob?: (jobId: string) => Promise<void>;
  onRefresh?: () => Promise<void>;
}

const CHANNEL_BADGE: Record<string, string> = {
  ebay: "bg-[#FEF9C3] text-[#854D0E] border border-[#FDE047]",
  etsy: "bg-[#FFF7ED] text-[#9A3412] border border-[#FDBA74]",
  poshmark: "bg-[#FEF2F2] text-[#9F1239] border border-[#FECDD3]",
  mercari: "bg-[#EFF6FF] text-[#1D4ED8] border border-[#BFDBFE]",
  depop: "bg-[#FEF2F2] text-[#DC2626] border border-[#FECACA]",
  facebook: "bg-[#ECFDF5] text-[#0F766E] border border-[#A7F3D0]",
};

function formatTime(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function getActionLabel(job: ChannelJob): string {
  if (
    job.action === "update_price" &&
    (job.payload as Record<string, unknown> | undefined)?.operation ===
      "fix_mercari_shipping"
  ) {
    return "Fix Mercari Prepaid";
  }
  switch (job.action) {
    case "update_price":
      return "Price Drop";
    case "end_and_sell_similar":
      return "End & Sell Similar";
    case "send_offer":
      return "Send Offer";
    case "promote_listing":
      return "Promoted Listings";
    case "delist":
      return "Auto-Delist";
    case "create":
      return `Cross-List → ${job.marketplace}`;
  }
}

export function ExtensionQueuePanel({
  jobs,
  recentJobs = [],
  activeItemIds = [],
  isLive = false,
  onUpdateJobStatus,
  onDeleteJob,
  onRefresh,
}: ExtensionQueuePanelProps) {
  const [busyJobId, setBusyJobId] = useState<string | null>(null);
  const [delistLog, setDelistLog] = useState<ChannelJob[]>([]);
  const [loadingDelistLog, setLoadingDelistLog] = useState(true);
  const [cancellingDelists, setCancellingDelists] = useState(false);
  const [requeuingPoshmark, setRequeuingPoshmark] = useState(false);
  const [relistProgress, setRelistProgress] = useState<string | null>(null);
  const [relistingSingleId, setRelistingSingleId] = useState<string | null>(null);
  const [cancelNotice, setCancelNotice] = useState<string | null>(null);
  const [copiedLog, setCopiedLog] = useState(false);

  const activeItemIdSet = useMemo(
    () => new Set(activeItemIds),
    [activeItemIds]
  );

  const loadDelistLog = useCallback(async () => {
    setLoadingDelistLog(true);
    try {
      const res = await fetch("/api/extension/jobs?action=delist&limit=200", {
        cache: "no-store",
      });
      if (res.ok) {
        const data = (await res.json()) as { jobs?: ChannelJob[] };
        setDelistLog(Array.isArray(data.jobs) ? data.jobs : []);
      }
    } catch {
      // ignore
    } finally {
      setLoadingDelistLog(false);
    }
  }, []);

  useEffect(() => {
    let active = true;
    fetch("/api/extension/jobs?action=delist&limit=200", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { jobs?: ChannelJob[] } | null) => {
        if (active && data && Array.isArray(data.jobs)) {
          setDelistLog(data.jobs);
        }
      })
      .catch(() => {})
      .finally(() => {
        if (active) setLoadingDelistLog(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const handleCancelAllPendingDelists = async () => {
    setCancellingDelists(true);
    setCancelNotice(null);
    try {
      const res = await fetch("/api/extension/jobs?cancelPendingDelists=true", {
        method: "DELETE",
      });
      const data = (await res.json().catch(() => ({}))) as {
        cancelledCount?: number;
        error?: string;
      };
      if (!res.ok) {
        setCancelNotice(data.error || "Could not cancel pending delists.");
      } else {
        const count = Number(data.cancelledCount ?? 0);
        setCancelNotice(
          count > 0
            ? `Cancelled ${count} pending/in-progress delist job${count === 1 ? "" : "s"}.`
            : "No pending delist jobs were queued."
        );
        await Promise.all([loadDelistLog(), onRefresh ? onRefresh() : Promise.resolve()]);
      }
    } catch (err) {
      setCancelNotice(
        err instanceof Error ? err.message : "Could not cancel pending delists."
      );
    } finally {
      setCancellingDelists(false);
    }
  };

  // Active inventory items whose Poshmark listing was delisted in the log (automatically excludes truly sold items)
  const recoverablePoshmarkItemIds = useMemo(() => {
    const seen = new Set<string>();
    const ids: string[] = [];
    for (const j of delistLog) {
      if (j.marketplace !== "poshmark" || j.status !== "completed") continue;
      if (activeItemIdSet.size > 0 && !activeItemIdSet.has(j.item_id)) continue;
      if (seen.has(j.item_id)) continue;
      seen.add(j.item_id);
      ids.push(j.item_id);
    }
    return ids;
  }, [delistLog, activeItemIdSet]);

  const handleRequeueAllPoshmark = async () => {
    if (recoverablePoshmarkItemIds.length === 0) {
      setCancelNotice(
        "No active delisted Poshmark listings found in the log to re-queue."
      );
      return;
    }
    const ok = window.confirm(
      `Re-queue ${recoverablePoshmarkItemIds.length} currently active item${recoverablePoshmarkItemIds.length === 1 ? "" : "s"} to be re-posted on Poshmark via Auto-Pilot?\n\n(Genuinely sold items are automatically skipped, and items already active or queued on Poshmark are skipped.)`
    );
    if (!ok) return;

    setRequeuingPoshmark(true);
    setCancelNotice(null);
    let totalQueued = 0;
    let totalSkipped = 0;
    try {
      const batchSize = 8;
      for (let i = 0; i < recoverablePoshmarkItemIds.length; i += batchSize) {
        const batch = recoverablePoshmarkItemIds.slice(i, i + batchSize);
        setRelistProgress(
          `Re-queuing ${Math.min(i + batch.length, recoverablePoshmarkItemIds.length)} / ${recoverablePoshmarkItemIds.length}...`
        );
        const res = await fetch("/api/extension/jobs", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            itemIds: batch,
            marketplace: "poshmark",
            action: "create",
          }),
        });
        if (res.ok) {
          const data = (await res.json().catch(() => ({}))) as {
            jobs?: unknown[];
            skippedAlreadyListed?: number;
            skippedAlreadyQueued?: number;
            skippedPolicyBlocked?: number;
          };
          totalQueued += Array.isArray(data.jobs) ? data.jobs.length : 0;
          totalSkipped +=
            Number(data.skippedAlreadyListed || 0) +
            Number(data.skippedAlreadyQueued || 0) +
            Number(data.skippedPolicyBlocked || 0);
        }
      }
      setCancelNotice(
        `Re-queued ${totalQueued} Poshmark listing${totalQueued === 1 ? "" : "s"} for Auto-Pilot${totalSkipped > 0 ? ` (${totalSkipped} already active/queued/blocked skipped)` : ""}. Make sure Extension v1.1.14 is loaded before turning Auto-Pilot on.`
      );
      if (onRefresh) await onRefresh();
    } catch (err) {
      setCancelNotice(
        err instanceof Error ? err.message : "Failed to re-queue Poshmark items."
      );
    } finally {
      setRelistProgress(null);
      setRequeuingPoshmark(false);
    }
  };

  const handleRequeueSingle = async (job: ChannelJob) => {
    const p = (job.payload || {}) as Record<string, unknown>;
    const skuLabel = job.item_sku || String(p.sku || job.item_title || "this item");
    const reason = String(p.reason || "");
    const soldOrderId = String(p.soldOrderId || "");
    const extId = String(p.externalListingId || "");

    if (job.marketplace === "ebay") {
      if (
        !window.confirm(
          `Restore & relist ${skuLabel} live on eBay? This will create a fresh live eBay listing and remove any false sale record that triggered this delist.`
        )
      ) {
        return;
      }
      setRelistingSingleId(job.id);
      setCancelNotice(null);
      try {
        const res = await fetch("/api/ebay/restore", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            itemId: job.item_id,
            marketplace: "ebay",
            externalListingId: extId || undefined,
            soldOrderId: soldOrderId || undefined,
            reason: reason || undefined,
            removeFalseSale: true,
          }),
        });
        const data = (await res.json().catch(() => ({}))) as {
          error?: string;
          message?: string;
        };
        if (!res.ok) {
          setCancelNotice(
            data.error || `Could not restore & relist ${skuLabel} on eBay.`
          );
        } else {
          setCancelNotice(
            data.message || `Restored & relisted ${skuLabel} live on eBay!`
          );
          if (onRefresh) await onRefresh();
        }
      } catch (err) {
        setCancelNotice(
          err instanceof Error ? err.message : "Failed to restore eBay listing."
        );
      } finally {
        setRelistingSingleId(null);
      }
      return;
    }

    if (
      job.marketplace !== "poshmark" &&
      job.marketplace !== "mercari" &&
      job.marketplace !== "depop" &&
      job.marketplace !== "facebook"
    ) {
      return;
    }

    const needsReactivate =
      activeItemIdSet.size > 0 && !activeItemIdSet.has(job.item_id);
    if (
      needsReactivate &&
      !window.confirm(
        `${skuLabel} is currently marked Sold. Restore it to Active, remove any false sale record, and re-queue it on ${job.marketplace.toUpperCase()}?`
      )
    ) {
      return;
    }

    setRelistingSingleId(job.id);
    setCancelNotice(null);
    try {
      if (needsReactivate) {
        const restoreRes = await fetch("/api/ebay/restore", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            itemId: job.item_id,
            marketplace: job.marketplace,
            soldOrderId: soldOrderId || undefined,
            reason: reason || undefined,
            removeFalseSale: true,
          }),
        });
        if (!restoreRes.ok) {
          const rData = (await restoreRes.json().catch(() => ({}))) as {
            error?: string;
          };
          setCancelNotice(
            rData.error || `Could not reactivate ${skuLabel} before re-queueing.`
          );
          return;
        }
      }

      const res = await fetch("/api/extension/jobs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          itemId: job.item_id,
          marketplace: job.marketplace,
          action: "create",
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        error?: string;
        jobs?: unknown[];
      };
      if (!res.ok) {
        setCancelNotice(data.error || `Could not re-queue ${skuLabel}.`);
      } else {
        setCancelNotice(
          `Restored & re-queued ${skuLabel} to be re-listed on ${job.marketplace.toUpperCase()}.`
        );
        if (typeof window !== "undefined") {
          window.postMessage({ type: "RCC_JOBS_UPDATED" }, "*");
        }
        if (onRefresh) await onRefresh();
      }
    } catch (err) {
      setCancelNotice(
        err instanceof Error ? err.message : "Failed to re-queue listing."
      );
    } finally {
      setRelistingSingleId(null);
    }
  };

  const handleCopyDelistLog = async () => {
    const lines = delistLog.slice(0, 100).map((j) => {
      const p = (j.payload || {}) as Record<string, unknown>;
      const reason = String(p.reason || "");
      const orderId = String(p.soldOrderId || "");
      const extId = String(p.externalListingId || "");
      const sku = j.item_sku || j.item_id.slice(0, 8);
      const title = String(j.item_title || p.title || "").slice(0, 60);
      const when = formatTime(j.completed_at || j.created_at);
      return `[${when}] ${j.status.toUpperCase()} | ${j.marketplace.toUpperCase()} (${j.execution_mode}) | ${sku} | ${title} | reason=${reason} order=${orderId} listing=${extId}${j.error_message ? ` | err=${j.error_message}` : ""}`;
    });
    const text =
      lines.length > 0 ? lines.join("\n") : "No delist jobs in log.";
    try {
      await navigator.clipboard.writeText(text);
      setCopiedLog(true);
      setTimeout(() => setCopiedLog(false), 2000);
    } catch {
      // ignore
    }
  };

  const pendingDelistCount = delistLog.filter(
    (j) =>
      j.status === "pending" ||
      j.status === "processing" ||
      j.status === "needs_user_confirm"
  ).length;
  const completedDelistCount = delistLog.filter(
    (j) => j.status === "completed"
  ).length;
  const failedDelistCount = delistLog.filter(
    (j) => j.status === "failed"
  ).length;

  const needsConfirmJobs = jobs.filter(
    (j) => j.status === "needs_user_confirm"
  );
  const pendingJobs = jobs.filter(
    (j) => j.status === "pending" || j.status === "processing"
  );
  const completedJobs = jobs.filter(
    (j) => j.status === "completed" || j.status === "failed"
  );

  const handleSimulateRun = async (job: ChannelJob) => {
    setBusyJobId(job.id);
    try {
      const price = Number(job.payload?.suggestedPrice ?? 0);
      if (job.marketplace === "facebook") {
        // Respect blueprint safety gate: FB Marketplace pauses in needs_user_confirm
        await onUpdateJobStatus({
          jobId: job.id,
          status: "needs_user_confirm",
        });
      } else {
        await onUpdateJobStatus({
          jobId: job.id,
          status: "completed",
          listedPrice: price,
        });
      }
    } finally {
      setBusyJobId(null);
    }
  };

  const handleConfirmPublished = async (job: ChannelJob) => {
    setBusyJobId(job.id);
    try {
      await onUpdateJobStatus({
        jobId: job.id,
        status: "completed",
        listedPrice: Number(job.payload?.suggestedPrice ?? 0),
      });
    } finally {
      setBusyJobId(null);
    }
  };

  return (
    <div className="space-y-5">
      {/* Header + Install Banner */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
        <div className="lg:col-span-2 bg-white border border-[#E4E4DD] rounded-xl p-5 shadow-[0_1px_2px_rgba(20,21,26,0.03)]">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <div className="flex items-center gap-2">
                <Puzzle className="w-4 h-4 text-[#14151A]" />
                <h2 className="text-base font-semibold text-[#14151A]">
                  Chrome / Arc Companion Extension Queue
                </h2>
              </div>
              <p className="text-xs text-[#5C606B] mt-1 leading-relaxed">
                Listening to{" "}
                <code className="font-mono text-[#14151A] bg-[#F1F1EC] px-1.5 py-0.5 rounded">
                  channel_jobs
                </code>{" "}
                where{" "}
                <code className="font-mono text-[#14151A] bg-[#F1F1EC] px-1.5 py-0.5 rounded">
                  execution_mode = &apos;extension&apos;
                </code>
                . Handles DOM form auto-fill and CORS-safe CDN image{" "}
                <code className="font-mono">Blob</code> injection for Poshmark,
                Mercari, and Facebook Marketplace.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <button
                type="button"
                disabled={cancellingDelists}
                onClick={handleCancelAllPendingDelists}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-[#DC2626] text-white hover:bg-[#B91C1C] disabled:opacity-50 transition whitespace-nowrap shadow-xs cursor-pointer"
              >
                {cancellingDelists ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <OctagonX className="w-3.5 h-3.5" />
                )}
                Cancel All Pending Delists
                {pendingDelistCount > 0 ? ` (${pendingDelistCount})` : ""}
              </button>
              <a
                href="/rcc-companion-extension.zip?v=1.1.84"
                download="rcc-companion-extension-v1.1.84.zip"
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-[#0F766E] text-white hover:bg-[#0B5B55] transition shrink-0 whitespace-nowrap shadow-xs"
              >
                <Download className="w-3.5 h-3.5" />
                Download Extension v1.1.84 (.zip)
              </a>
            </div>
          </div>

          {cancelNotice && (
            <div className="mt-3 px-3 py-2 rounded-lg border border-[#FECACA] bg-[#FEF2F2] text-xs font-medium text-[#991B1B]">
              {cancelNotice}
            </div>
          )}

          <div className="mt-4 space-y-3">
            <DelistQcPanel onMutated={onRefresh} />
            <CrossChannelAuditPanel onMutated={onRefresh} />
          </div>

          <div className="mt-4 grid grid-cols-3 gap-3">
            <div className="rounded-lg border border-[#ECECE6] bg-[#FAF9F6] px-3.5 py-2.5">
              <div className="text-[11px] text-[#5C606B]">Pending Auto-Fill</div>
              <div className="text-xl font-semibold font-mono tabular-nums text-[#1D4ED8] mt-0.5">
                {pendingJobs.length}
              </div>
            </div>
            <div className="rounded-lg border border-[#FDE68A] bg-[#FFFBEB] px-3.5 py-2.5">
              <div className="text-[11px] text-[#B45309]">
                Needs User Confirm
              </div>
              <div className="text-xl font-semibold font-mono tabular-nums text-[#B45309] mt-0.5">
                {needsConfirmJobs.length}
              </div>
            </div>
            <div className="rounded-lg border border-[#ECECE6] bg-[#FAF9F6] px-3.5 py-2.5">
              <div className="text-[11px] text-[#5C606B]">Completed Jobs</div>
              <div className="text-xl font-semibold font-mono tabular-nums text-[#0F766E] mt-0.5">
                {completedJobs.filter((j) => j.status === "completed").length}
              </div>
            </div>
          </div>
        </div>

        {/* Load Unpacked Card */}
        <div className="bg-white border border-[#E4E4DD] rounded-xl p-5 shadow-[0_1px_2px_rgba(20,21,26,0.03)] flex flex-col justify-between">
          <div>
            <div className="flex items-center gap-2 text-sm font-semibold text-[#14151A]">
              <Terminal className="w-4 h-4" />
              <span>Load Unpacked (Chrome / Arc)</span>
            </div>
            <ol className="mt-2.5 space-y-1.5 text-xs text-[#5C606B] list-decimal list-inside">
              <li>
                Open{" "}
                <code className="font-mono text-[#14151A]">
                  chrome://extensions
                </code>{" "}
                or{" "}
                <code className="font-mono text-[#14151A]">
                  arc://extensions
                </code>
              </li>
              <li>Enable Developer Mode → click Load Unpacked</li>
              <li>
                Select{" "}
                <code className="font-mono text-[#14151A]">
                  reseller-command-center/extension
                </code>
              </li>
            </ol>
          </div>
          <div className="mt-3 pt-3 border-t border-[#ECECE6] flex items-center gap-1.5 text-[11px] text-[#0F766E] font-medium">
            <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
            <span>Zero build step · FB safety confirm gate active</span>
          </div>
        </div>
      </div>

      {/* Full Delist Activity & Audit Log (All Marketplaces: eBay API + Etsy + Poshmark + Mercari + FB) */}
      <section className="bg-white border border-[#FECACA] rounded-xl overflow-hidden shadow-[0_1px_2px_rgba(20,21,26,0.03)]">
        <div className="px-4 py-3 border-b border-[#FECACA] bg-[#FEF2F2] flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <ShieldCheck className="w-4 h-4 text-[#B91C1C]" />
            <h3 className="text-xs font-semibold uppercase tracking-wider text-[#991B1B]">
              Recent Delist Activity Log — All Channels ({delistLog.length})
            </h3>
            <span className="text-[11px] font-mono text-[#991B1B] bg-white/80 border border-[#FECACA] px-2 py-0.5 rounded-full">
              {pendingDelistCount} pending · {completedDelistCount} delisted · {failedDelistCount} failed
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {recoverablePoshmarkItemIds.length > 0 && (
              <button
                type="button"
                disabled={requeuingPoshmark}
                onClick={handleRequeueAllPoshmark}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-[11px] font-semibold bg-[#0F766E] text-white hover:bg-[#0B5B55] disabled:opacity-50 cursor-pointer"
              >
                {requeuingPoshmark ? (
                  <Loader2 className="w-3 h-3 animate-spin" />
                ) : (
                  <RotateCcw className="w-3 h-3" />
                )}
                {relistProgress ||
                  `Re-Queue Delisted Poshmark (${recoverablePoshmarkItemIds.length})`}
              </button>
            )}
            <button
              type="button"
              onClick={loadDelistLog}
              disabled={loadingDelistLog}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-[11px] font-semibold bg-white border border-[#E4E4DD] text-[#14151A] hover:bg-[#F5F5F0] disabled:opacity-50 cursor-pointer"
            >
              <RefreshCw
                className={`w-3 h-3 ${loadingDelistLog ? "animate-spin" : ""}`}
              />
              Refresh
            </button>
            <button
              type="button"
              onClick={handleCopyDelistLog}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-[11px] font-semibold bg-white border border-[#E4E4DD] text-[#14151A] hover:bg-[#F5F5F0] cursor-pointer"
            >
              <Copy className="w-3 h-3" />
              {copiedLog ? "Copied!" : "Copy Log"}
            </button>
            <button
              type="button"
              disabled={cancellingDelists}
              onClick={handleCancelAllPendingDelists}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-[11px] font-semibold bg-[#DC2626] text-white hover:bg-[#B91C1C] disabled:opacity-50 cursor-pointer"
            >
              <OctagonX className="w-3 h-3" />
              Cancel All Pending Delists
            </button>
          </div>
        </div>
        {loadingDelistLog && delistLog.length === 0 ? (
          <div className="p-6 text-center text-xs text-[#5C606B] flex items-center justify-center gap-2">
            <Loader2 className="w-4 h-4 animate-spin" />
            Loading recent delist activity across eBay, Poshmark, Mercari &amp; Etsy...
          </div>
        ) : delistLog.length === 0 ? (
          <div className="p-5 text-center text-xs text-[#5C606B]">
            No delist jobs found in the log.
          </div>
        ) : (
          <div className="max-h-96 overflow-y-auto divide-y divide-[#F1F1EC]">
            {delistLog.map((job) => {
              const p = (job.payload || {}) as Record<string, unknown>;
              const reason = String(p.reason || "");
              const soldOrderId = String(p.soldOrderId || "");
              const extId = String(p.externalListingId || "");
              const isDone = job.status === "completed";
              const isFailed = job.status === "failed";
              const isNeedsAction =
                job.status === "needs_user_confirm" || Boolean(job.error_message);
              const targetLink = resolveChannelJobUrl(job);
              const canRequeue =
                isDone &&
                (job.marketplace === "ebay" ||
                  job.marketplace === "poshmark" ||
                  job.marketplace === "mercari" ||
                  job.marketplace === "depop" ||
                  job.marketplace === "facebook");
              const isEbayRestore = job.marketplace === "ebay";
              return (
                <div
                  key={job.id}
                  className="px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs hover:bg-[#FAF9F6]"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span
                        className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                          isDone
                            ? "bg-[#ECFDF5] border border-[#A7F3D0] text-[#0F766E]"
                            : isFailed || isNeedsAction
                              ? "bg-[#FEF2F2] border border-[#FECACA] text-[#B91C1C]"
                              : "bg-[#FFFBEB] border border-[#FDE68A] text-[#92400E]"
                        }`}
                      >
                        {isDone
                          ? "✓ Delisted"
                          : isFailed
                            ? "⚠ Failed"
                            : isNeedsAction
                              ? "⚠ Needs Action"
                              : job.status}
                      </span>
                      <span
                        className={`px-2 py-0.5 rounded text-[10px] font-semibold uppercase ${CHANNEL_BADGE[job.marketplace] || "bg-[#F1F1EC] text-[#14151A]"}`}
                      >
                        {job.marketplace}
                      </span>
                      <span className="text-[10px] font-mono text-[#6B7280] uppercase">
                        via {job.execution_mode === "api" ? "API" : "Extension"}
                      </span>
                      <code className="font-mono text-[11px] font-semibold text-[#14151A] bg-[#F1F1EC] px-1.5 py-0.5 rounded">
                        {job.item_sku || String(p.sku || job.item_id.slice(0, 8))}
                      </code>
                      {reason && (
                        <span className="text-[10px] font-mono font-semibold text-[#991B1B] bg-[#FEF2F2] border border-[#FECACA] px-1.5 py-0.5 rounded">
                          {reason}
                          {soldOrderId ? ` · #${soldOrderId}` : ""}
                        </span>
                      )}
                      {extId && (
                        <span className="text-[10px] font-mono text-[#5C606B]">
                          ID: {extId}
                        </span>
                      )}
                    </div>
                    <div className="text-xs text-[#14151A] truncate mt-0.5">
                      {job.item_title || String(p.title || "Item")}
                      {job.error_message && (
                        <span className="text-[#B91C1C] ml-1.5">
                          — {job.error_message}
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    {!isDone && (
                      <a
                        href={targetLink.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-semibold bg-[#EFF6FF] border border-[#BFDBFE] text-[#1D4ED8] hover:bg-[#DBEAFE] transition"
                      >
                        <span>{targetLink.label}</span>
                        <ExternalLink className="w-3 h-3" />
                      </a>
                    )}
                    {canRequeue && (
                      <button
                        type="button"
                        disabled={relistingSingleId === job.id || requeuingPoshmark}
                        onClick={() => handleRequeueSingle(job)}
                        title={
                          isEbayRestore
                            ? "1-Click Restore & Relist live on eBay (creates fresh ItemID & removes false sale)"
                            : `Restore & re-queue this item on ${job.marketplace}`
                        }
                        className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-semibold bg-[#ECFDF5] border border-[#A7F3D0] text-[#0F766E] hover:bg-[#D1FAE5] disabled:opacity-50 cursor-pointer"
                      >
                        {relistingSingleId === job.id ? (
                          <Loader2 className="w-3 h-3 animate-spin" />
                        ) : (
                          <RotateCcw className="w-3 h-3" />
                        )}
                        {isEbayRestore ? "Restore & Relist" : "Re-List"}
                      </button>
                    )}
                    <span className="text-[11px] font-mono text-[#5C606B]">
                      {formatTime(job.completed_at || job.created_at)}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Needs User Confirm (Manual Action / Delist Recovery / FB Safety Gate) */}
      {needsConfirmJobs.length > 0 && (
        <section className="bg-white border border-[#FDE68A] rounded-xl overflow-hidden shadow-[0_1px_2px_rgba(20,21,26,0.03)]">
          <div className="px-4 py-3 border-b border-[#FDE68A] bg-[#FFFBEB] flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 text-[#B45309]" />
              <h3 className="text-xs font-semibold uppercase tracking-wider text-[#92400E]">
                Needs Manual Attention &amp; Confirmation (needs_user_confirm)
              </h3>
            </div>
            <div className="flex items-center gap-2">
              {needsConfirmJobs.length > 0 && (
                <button
                  type="button"
                  disabled={busyJobId === "__retry_all__"}
                  onClick={async () => {
                    setBusyJobId("__retry_all__");
                    try {
                      for (const pj of needsConfirmJobs) {
                        await onUpdateJobStatus({
                          jobId: pj.id,
                          status: "pending",
                        });
                      }
                      if (onRefresh) await onRefresh();
                    } finally {
                      setBusyJobId(null);
                    }
                  }}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-[#0F766E] text-white hover:bg-[#115E59] disabled:opacity-50 transition cursor-pointer"
                >
                  {busyJobId === "__retry_all__" ? (
                    <Loader2 className="w-3 h-3 animate-spin" />
                  ) : (
                    <RefreshCw className="w-3 h-3" />
                  )}
                  Retry All Paused ({needsConfirmJobs.length})
                </button>
              )}
              <span className="font-mono text-xs text-[#B45309]">
                {needsConfirmJobs.length} paused
              </span>
            </div>
          </div>
          <div className="divide-y divide-[#FEF3C7]">
            {needsConfirmJobs.map((job) => {
              const isBusy = busyJobId === job.id || busyJobId === "__retry_all__";
              const price = Number(job.payload?.suggestedPrice ?? 0);
              const isDelist = job.action === "delist";
              const isCoverPhoto = job.payload?.operation === "update_cover_photo";
              const targetLink = resolveChannelJobUrl(job);
              return (
                <div
                  key={job.id}
                  className="p-4 flex flex-wrap items-center justify-between gap-3"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className={`px-2 py-0.5 rounded text-[11px] font-semibold uppercase ${CHANNEL_BADGE[job.marketplace] || ""}`}
                      >
                        {job.marketplace}
                      </span>
                      {isDelist && (
                        <span className="px-2 py-0.5 rounded text-[10px] font-semibold uppercase bg-[#FEF2F2] text-[#B91C1C] border border-[#FECACA]">
                          DELIST ACTION
                        </span>
                      )}
                      {isCoverPhoto && (
                        <span className="px-2 py-0.5 rounded text-[10px] font-semibold uppercase bg-[#F3E8FF] text-[#7E22CE] border border-[#E9D5FF]">
                          COVER PHOTO
                        </span>
                      )}
                      <code className="font-mono text-xs font-semibold text-[#14151A] bg-[#F1F1EC] px-1.5 py-0.5 rounded">
                        {job.item_sku || job.item_id}
                      </code>
                      {price > 0 && (
                        <span className="font-mono text-xs font-semibold text-[#14151A]">
                          ${price.toFixed(2)}
                        </span>
                      )}
                    </div>
                    <p className="text-sm font-medium text-[#14151A] mt-1">
                      {String(job.payload?.mappedTitle || job.item_title || "")}
                    </p>
                    <p className="text-xs text-[#B91C1C] mt-0.5">
                      {job.error_message ||
                        "DOM form & CDN photos injected — confirm once completed on the marketplace."}
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    <a
                      href={targetLink.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-semibold bg-[#EFF6FF] border border-[#BFDBFE] text-[#1D4ED8] hover:bg-[#DBEAFE] transition"
                    >
                      <span>{targetLink.label}</span>
                      <ExternalLink className="w-3.5 h-3.5" />
                    </a>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={async () => {
                        setBusyJobId(job.id);
                        try {
                          await onUpdateJobStatus({
                            jobId: job.id,
                            status: "pending",
                          });
                        } finally {
                          setBusyJobId(null);
                        }
                      }}
                      className="inline-flex items-center gap-1 px-2.5 py-2 rounded-lg text-xs font-semibold bg-white border border-[#DCE1DE] text-[#14151A] hover:border-[#0F766E] hover:text-[#0F766E] disabled:opacity-50 transition cursor-pointer"
                    >
                      <RefreshCw className="w-3.5 h-3.5" />
                      <span>Retry</span>
                    </button>
                    {onDeleteJob && (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={async () => {
                          setBusyJobId(job.id);
                          try {
                            await onDeleteJob(job.id);
                          } finally {
                            setBusyJobId(null);
                          }
                        }}
                        className="inline-flex items-center gap-1 px-2.5 py-2 rounded-lg text-xs font-medium bg-white border border-[#FECACA] text-[#B91C1C] hover:bg-[#FEF2F2] disabled:opacity-50 transition cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                        <span>Cancel</span>
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => handleConfirmPublished(job)}
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-semibold bg-[#0F766E] text-white hover:bg-[#115E59] disabled:opacity-50 transition cursor-pointer"
                    >
                      {isBusy ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <CheckCircle2 className="w-3.5 h-3.5" />
                      )}
                      {isDelist ? "Mark Delisted" : "Confirm Published"}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* Pending Queue */}
      <section className="bg-white border border-[#E4E4DD] rounded-xl overflow-hidden shadow-[0_1px_2px_rgba(20,21,26,0.03)]">
        <div className="px-4 py-3 border-b border-[#ECECE6] bg-[#FAF9F6] flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Clock className="w-4 h-4 text-[#14151A]" />
            <h3 className="text-xs font-semibold uppercase tracking-wider text-[#14151A]">
              Pending Extension Jobs
            </h3>
          </div>
          <span className="font-mono text-xs text-[#5C606B]">
            {pendingJobs.length} queued
          </span>
        </div>

        {pendingJobs.length === 0 ? (
          <div className="p-8 text-center text-xs text-[#5C606B]">
            No pending extension jobs. Open any item&apos;s{" "}
            <strong className="text-[#14151A]">Cross-List</strong> drawer on the
            Stale-Item Radar tab to queue Poshmark, Mercari, or Facebook
            Marketplace jobs.
          </div>
        ) : (
          <div className="divide-y divide-[#F1F1EC]">
            {pendingJobs.map((job) => {
              const isBusy = busyJobId === job.id;
              const price = Number(job.payload?.suggestedPrice ?? 0);
              const targetLink = resolveChannelJobUrl(job);
              return (
                <div
                  key={job.id}
                  className="p-4 flex flex-wrap items-center justify-between gap-3"
                >
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className={`px-2 py-0.5 rounded text-[11px] font-semibold uppercase ${CHANNEL_BADGE[job.marketplace] || ""}`}
                      >
                        {job.marketplace}
                      </span>
                      {job.action === "delist" && (
                        <span className="px-2 py-0.5 rounded text-[10px] font-semibold uppercase bg-[#FEF2F2] text-[#B91C1C] border border-[#FECACA]">
                          URGENT DELIST
                        </span>
                      )}
                      <code className="font-mono text-xs font-semibold text-[#14151A] bg-[#F1F1EC] px-1.5 py-0.5 rounded">
                        {job.item_sku || job.item_id}
                      </code>
                      {price > 0 && (
                        <span className="font-mono text-xs font-semibold text-[#14151A]">
                          ${price.toFixed(2)}
                        </span>
                      )}
                      <span className="text-[11px] font-mono text-[#8A8E99]">
                        Queued {formatTime(job.created_at)}
                      </span>
                    </div>
                    <p className="text-sm font-medium text-[#14151A] mt-1">
                      {job.action === "delist"
                        ? `Sold on another channel — remove ${job.marketplace} listing immediately`
                        : String(job.payload?.mappedTitle || job.item_title || "")}
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    {job.action === "delist" && (
                      <a
                        href={targetLink.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-[#EFF6FF] border border-[#BFDBFE] text-[#1D4ED8] hover:bg-[#DBEAFE] transition"
                      >
                        <span>{targetLink.label}</span>
                        <ExternalLink className="w-3.5 h-3.5" />
                      </a>
                    )}
                    {onDeleteJob && (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={async () => {
                          setBusyJobId(job.id);
                          try {
                            await onDeleteJob(job.id);
                          } finally {
                            setBusyJobId(null);
                          }
                        }}
                        title="Cancel and remove from queue"
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-semibold border border-[#FECACA] bg-white text-[#B91C1C] hover:bg-[#FEF2F2] disabled:opacity-50 transition cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                        <span>Cancel</span>
                      </button>
                    )}
                    {isLive ? (
                      <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-[#ECFDF5] text-[#0F766E] border border-[#A7F3D0]">
                        <Puzzle className="w-3.5 h-3.5" />
                        <span>
                          Run from Chrome/Arc Extension Icon → Auto-Fill
                        </span>
                      </span>
                    ) : (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => handleSimulateRun(job)}
                        className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold text-white disabled:opacity-50 transition cursor-pointer ${
                          job.action === "delist"
                            ? "bg-[#B91C1C] hover:bg-[#991B1B]"
                            : "bg-[#14151A] hover:bg-[#272A34]"
                        }`}
                      >
                        {isBusy ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <Play className="w-3.5 h-3.5" />
                        )}
                        {job.action === "delist"
                          ? "Execute Delist Now"
                          : job.marketplace === "facebook"
                            ? "Simulate Auto-Fill (Pauses for Confirm)"
                            : "Simulate Extension Auto-Fill"}
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Completed Extension History */}
      {completedJobs.length > 0 && (
        <section className="bg-white border border-[#E4E4DD] rounded-xl overflow-hidden shadow-[0_1px_2px_rgba(20,21,26,0.03)]">
          <div className="px-4 py-3 border-b border-[#ECECE6] bg-[#FAF9F6] flex items-center justify-between">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-[#14151A]">
              Completed Extension Jobs
            </h3>
            <span className="font-mono text-xs text-[#5C606B]">
              {completedJobs.length} finished
            </span>
          </div>
          <div className="divide-y divide-[#F1F1EC]">
            {completedJobs.slice(0, 10).map((job) => (
              <div
                key={job.id}
                className="px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs"
              >
                <div className="flex items-center gap-2 min-w-0">
                  <CheckCircle2 className="w-3.5 h-3.5 text-[#0F766E] shrink-0" />
                  <span
                    className={`px-1.5 py-0.5 rounded text-[10px] font-semibold uppercase ${CHANNEL_BADGE[job.marketplace] || ""}`}
                  >
                    {job.marketplace}
                  </span>
                  <code className="font-mono text-[#14151A] bg-[#F1F1EC] px-1.5 py-0.5 rounded">
                    {job.item_sku || job.item_id.slice(0, 8)}
                  </code>
                  <span className="text-[#5C606B] truncate">
                    {String(job.payload?.mappedTitle || job.item_title || "")}
                  </span>
                </div>
                <span className="font-mono text-[11px] text-[#8A8E99]">
                  {formatTime(job.completed_at || job.created_at)}
                </span>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Recent Channel Jobs Execution Log (All API & Extension Jobs) */}
      <section className="bg-white border border-[#E5E8E6] rounded-xl shadow-[0_1px_2px_rgba(20,21,26,0.03)] overflow-hidden">
        <div className="px-4 py-3 border-b border-[#EEF1EF] bg-[#F8FAF9] flex items-center justify-between">
          <div className="flex items-center gap-2">
            <History className="w-4 h-4 text-[#0F766E]" />
            <h3 className="text-xs font-semibold uppercase tracking-[0.06em] text-[#171A1D]">
              Recent Channel Jobs Log
            </h3>
          </div>
          <span className="font-mono text-[11px] text-[#5F666D]">
            channel_jobs · {recentJobs.length} recent
          </span>
        </div>

        {recentJobs.length === 0 ? (
          <div className="px-4 py-6 text-xs text-[#5F666D]">
            No API interventions or cross-lists executed yet.
          </div>
        ) : (
          <div className="divide-y divide-[#F1F4F2]">
            {recentJobs.slice(0, 20).map((job) => {
              const payload = job.payload || {};
              const detailText =
                job.action === "update_price" &&
                typeof payload.previousPrice === "number" &&
                typeof payload.newPrice === "number"
                  ? `$${payload.previousPrice.toFixed(2)} → $${payload.newPrice.toFixed(2)}${payload.wasClamped ? " (floor clamped)" : ""}`
                  : job.action === "end_and_sell_similar" &&
                      typeof payload.newExternalListingId === "string"
                    ? `Relisted as #${payload.newExternalListingId}`
                    : job.action === "send_offer" &&
                        typeof payload.offerPrice === "number"
                      ? `Offer $${payload.offerPrice.toFixed(2)} to ${payload.watchersCount ?? "?"} watcher(s)`
                      : job.action === "promote_listing"
                        ? `Promoted to ${String(payload.adRatePct ?? 4)}% ad rate (${String(payload.daysListed ?? "30+")}d rule)`
                        : job.action === "create" &&
                            typeof payload.price === "number"
                          ? `Listed #${payload.externalListingId ?? "draft"} at $${payload.price.toFixed(2)}`
                          : job.action === "delist"
                            ? `Anti-double-sell delist (${String(payload.reason ?? "sold")})`
                            : job.error_message || "Executed";

              return (
                <div
                  key={job.id}
                  className="px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs"
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <CheckCircle2
                      className={`w-3.5 h-3.5 shrink-0 ${
                        job.status === "failed"
                          ? "text-[#B91C1C]"
                          : "text-[#0F766E]"
                      }`}
                    />
                    <code className="font-mono font-medium text-[#171A1D] bg-[#F2F4F3] px-1.5 py-0.5 rounded shrink-0">
                      {job.item_sku || job.item_id.slice(0, 8)}
                    </code>
                    <span className="font-semibold text-[#171A1D] shrink-0">
                      {getActionLabel(job)}
                    </span>
                    <span className="text-[#5F666D] truncate">{detailText}</span>
                  </div>
                  <div className="flex items-center gap-2 text-[11px] font-mono tabular-nums text-[#8A929A]">
                    <span className="uppercase">{job.marketplace}</span>
                    <span>·</span>
                    <span className="uppercase">{job.execution_mode}</span>
                    <span>·</span>
                    <span>
                      {formatTime(job.completed_at || job.created_at)}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
