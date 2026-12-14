"use client";

import { useCallback, useEffect, useState } from "react";
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  RefreshCw,
  ShieldCheck,
  TrendingUp,
  X,
} from "lucide-react";
import type { DailyDigestPayload } from "@/app/api/digest/route";

interface DailyDigestBannerProps {
  onOpenQueue: () => void;
  onOpenSales: () => void;
}

const POLL_INTERVAL_MS = 30 * 60 * 1000; // Auto-scheduled check every 30 min while tab is open

export function DailyDigestBanner({
  onOpenQueue,
  onOpenSales,
}: DailyDigestBannerProps) {
  const [digest, setDigest] = useState<DailyDigestPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [dismissed, setDismissed] = useState(false);

  const fetchDigest = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/digest", { cache: "no-store" });
      if (!res.ok) return;
      const json = (await res.json()) as DailyDigestPayload;
      setDigest(json);
    } catch {
      // ignore transient network errors
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    const run = async () => {
      try {
        const res = await fetch("/api/digest", { cache: "no-store" });
        if (!res.ok || cancelled) return;
        const json = (await res.json()) as DailyDigestPayload;
        if (!cancelled) setDigest(json);
      } catch {
        // ignore
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    void run();
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") {
        void run();
      }
    }, POLL_INTERVAL_MS);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, []);

  if (dismissed || (!digest && loading)) return null;
  if (!digest || digest.mode === "demo") return null;

  const hasRisk =
    digest.delistQc.riskCount > 0 ||
    digest.delists24h.needsConfirm > 0 ||
    digest.delists24h.failed > 0;

  const checkedTime = digest.checkedAt
    ? new Date(digest.checkedAt).toLocaleTimeString([], {
        hour: "numeric",
        minute: "2-digit",
      })
    : "";

  const channelSummary = Object.entries(digest.sales24h.byChannel)
    .filter(([, cnt]) => Number(cnt) > 0)
    .map(([ch, cnt]) => `${ch.charAt(0).toUpperCase() + ch.slice(1)} ${cnt}`)
    .join(" · ");

  return (
    <div
      className={`mb-4 rounded-xl border px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2.5 text-xs shadow-2xs ${
        hasRisk
          ? "border-[#FCA5A5] bg-[#FEF2F2]/80"
          : "border-[#DCE1DE] bg-white"
      }`}
    >
      <div className="flex flex-wrap items-center gap-3 min-w-0">
        {/* Daily Digest Badge */}
        <div className="flex items-center gap-1.5 font-bold text-[#14151A] shrink-0">
          {hasRisk ? (
            <AlertTriangle className="w-4 h-4 text-[#B91C1C]" />
          ) : (
            <ShieldCheck className="w-4 h-4 text-[#0F766E]" />
          )}
          <span>Daily Digest</span>
        </div>

        {/* 24h Sales */}
        <button
          type="button"
          onClick={onOpenSales}
          title="View Sales Ledger"
          className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-[#ECFDF5] border border-[#A7F3D0] text-[#065F46] font-semibold hover:bg-[#D1FAE5] transition cursor-pointer"
        >
          <TrendingUp className="w-3.5 h-3.5" />
          <span>
            24h Sales: {digest.sales24h.count} ($
            {digest.sales24h.grossRevenue.toFixed(2)})
          </span>
          {channelSummary && (
            <span className="text-[10px] font-normal text-[#047857] hidden sm:inline">
              ({channelSummary})
            </span>
          )}
        </button>

        {/* 24h Auto-Delists */}
        <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-[#F8FAFC] border border-[#E2E8F0] text-[#334155] font-medium">
          <CheckCircle2 className="w-3.5 h-3.5 text-[#0F766E]" />
          <span>
            24h Delists: <strong>{digest.delists24h.completed}</strong> ok
            {digest.delists24h.needsConfirm > 0 && (
              <span className="text-[#B45309] font-bold">
                {" "}
                · {digest.delists24h.needsConfirm} confirm
              </span>
            )}
            {digest.delists24h.failed > 0 && (
              <span className="text-[#B91C1C] font-bold">
                {" "}
                · {digest.delists24h.failed} fail
              </span>
            )}
          </span>
        </span>

        {/* Scheduled Delist QC Status */}
        {digest.delistQc.riskCount > 0 ? (
          <button
            type="button"
            onClick={onOpenQueue}
            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-[#B91C1C] text-white font-bold hover:bg-[#991B1B] transition cursor-pointer shadow-2xs"
          >
            <AlertTriangle className="w-3.5 h-3.5" />
            <span>
              QC Alert: {digest.delistQc.riskCount} Sold Item
              {digest.delistQc.riskCount === 1 ? "" : "s"} Still Active Elsewhere
            </span>
            <ArrowRight className="w-3.5 h-3.5" />
          </button>
        ) : (
          <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-[#ECFDF5] border border-[#A7F3D0] text-[#047857] font-semibold">
            <ShieldCheck className="w-3.5 h-3.5" />
            <span>
              Delist QC Clear · {digest.delistQc.healthRate14dPct}% 14d Health
            </span>
          </span>
        )}
      </div>

      <div className="flex items-center gap-2 shrink-0">
        {hasRisk && digest.delistQc.riskCount === 0 && (
          <button
            type="button"
            onClick={onOpenQueue}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-[#FFFBEB] border border-[#FCD34D] text-[#92400E] font-semibold hover:bg-[#FEF3C7] cursor-pointer"
          >
            <span>Review Queue</span>
            <ArrowRight className="w-3 h-3" />
          </button>
        )}
        {checkedTime && (
          <span className="text-[10px] text-[#6B7280] font-mono hidden md:inline">
            Auto-checked {checkedTime}
          </span>
        )}
        <button
          type="button"
          disabled={loading}
          onClick={fetchDigest}
          title="Refresh Daily Digest & Delist QC"
          className="p-1 rounded-md border border-[#DCE1DE] bg-white text-[#5C606B] hover:text-[#0F766E] hover:border-[#0F766E] disabled:opacity-50 cursor-pointer"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} />
        </button>
        {!hasRisk && (
          <button
            type="button"
            onClick={() => setDismissed(true)}
            title="Dismiss digest banner for this session"
            className="p-1 rounded-md text-[#6B7280] hover:bg-[#F1F5F9] cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        )}
      </div>
    </div>
  );
}
