"use client";

import { useState } from "react";
import {
  Bell,
  Check,
  CheckCircle2,
  ClipboardCopy,
  ExternalLink,
  Loader2,
  Search,
  ShieldAlert,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import type {
  CrossChannelAuditResponse,
  CrossChannelAuditRow,
} from "@/app/api/inventory/cross-channel-audit/route";

interface CrossChannelAuditPanelProps {
  onMutated?: () => Promise<void> | void;
}

function fmtChannel(mkt: string): string {
  if (mkt === "poshmark") return "Poshmark";
  if (mkt === "mercari") return "Mercari";
  if (mkt === "depop") return "Depop";
  if (mkt === "ebay") return "eBay";
  return mkt;
}

function safeChannelHref(mkt: string, url: string | null): string | null {
  if (!url) return null;
  if (mkt === "mercari" && /\/mypage\/listings\/draft/i.test(url)) {
    return "https://www.mercari.com/mypage/listings/active/";
  }
  return url;
}

export function CrossChannelAuditPanel({ onMutated }: CrossChannelAuditPanelProps) {
  const [loading, setLoading] = useState(false);
  const [audit, setAudit] = useState<CrossChannelAuditResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  // Pushover test state
  const [testingPush, setTestingPush] = useState(false);
  const [pushStatus, setPushStatus] = useState<string | null>(null);

  // 1-Click SKU Diagnostic state
  const [diagQuery, setDiagQuery] = useState("");
  const [diagBusy, setDiagBusy] = useState(false);
  const [diagCopied, setDiagCopied] = useState(false);
  const [diagStatus, setDiagStatus] = useState<string | null>(null);

  const runAudit = async () => {
    setLoading(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch("/api/inventory/cross-channel-audit", {
        cache: "no-store",
      });
      const json = await res.json();
      if (!res.ok) {
        throw new Error(json.error || `Audit failed (${res.status})`);
      }
      setAudit(json as CrossChannelAuditResponse);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Cross-Channel Audit failed.");
    } finally {
      setLoading(false);
    }
  };

  const runAction = async (
    action: "delist" | "mark_already_gone" | "whitelist_channel_only",
    rows: CrossChannelAuditRow[],
    key: string
  ) => {
    if (rows.length === 0) return;
    setBusyKey(key);
    setNotice(null);
    try {
      const res = await fetch("/api/inventory/cross-channel-audit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action,
          targets: rows.map((r) => ({
            listingId: r.listingId,
            itemId: r.itemId,
            marketplace: r.marketplace,
            sku: r.sku,
            title: r.title,
            externalListingId: r.externalListingId,
            externalUrl: r.externalUrl,
            reason: r.reason,
          })),
        }),
      });
      const json = await res.json();
      if (!res.ok) {
        throw new Error(json.error || "Action failed");
      }
      if (action === "delist" && Number(json.queuedCount || 0) > 0 && typeof window !== "undefined") {
        window.postMessage({ type: "RCC_JOBS_UPDATED" }, "*");
      }
      setNotice(json.message || "Done.");
      await runAudit();
      if (onMutated) await onMutated();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "Failed executing action.");
    } finally {
      setBusyKey(null);
    }
  };

  const handleTestPushover = async () => {
    setTestingPush(true);
    setPushStatus(null);
    try {
      const res = await fetch("/api/alerts/test-pushover", { method: "POST" });
      const json = (await res.json()) as { ok?: boolean; message?: string; error?: string };
      if (!res.ok) {
        setPushStatus(json.error || "Pushover not configured yet.");
      } else {
        setPushStatus(json.message || "Test Pushover alert sent!");
      }
    } catch (err) {
      setPushStatus(err instanceof Error ? err.message : "Pushover test failed.");
    } finally {
      setTestingPush(false);
    }
  };

  const handleCopyDiagnostic = async () => {
    const q = diagQuery.trim();
    if (q.length < 2) {
      setDiagStatus("Enter at least 2 characters of a SKU or title.");
      return;
    }
    setDiagBusy(true);
    setDiagCopied(false);
    setDiagStatus(null);
    try {
      const res = await fetch(
        `/api/inventory/diagnostic?q=${encodeURIComponent(q)}`,
        { cache: "no-store" }
      );
      const json = await res.json();
      if (!res.ok) {
        throw new Error(json.error || "Diagnostic lookup failed");
      }
      const text = JSON.stringify(json, null, 2);
      await navigator.clipboard.writeText(text);
      setDiagCopied(true);
      setDiagStatus(
        `Copied diagnostic for ${json.matchCount || 0} matching item${json.matchCount === 1 ? "" : "s"} — paste it in chat!`
      );
      window.setTimeout(() => setDiagCopied(false), 3000);
    } catch (err) {
      setDiagStatus(
        err instanceof Error ? err.message : "Failed copying diagnostic."
      );
    } finally {
      setDiagBusy(false);
    }
  };

  const zombies = audit?.confirmedZombies ?? [];
  const orphans = audit?.orphansNoEbay ?? [];

  return (
    <div className="rounded-xl border border-[#DCE1DE] bg-white p-4 shadow-xs space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 min-w-0">
          {zombies.length > 0 ? (
            <ShieldAlert className="w-5 h-5 text-[#B91C1C] shrink-0" />
          ) : (
            <ShieldCheck className="w-5 h-5 text-[#0F766E] shrink-0" />
          )}
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-sm font-bold text-[#14151A]">
                All-Time Cross-Channel Truth Audit
              </h3>
              {audit && (
                <span className="text-[11px] font-mono font-semibold px-2 py-0.5 rounded-full bg-[#F3F4F6] text-[#374151]">
                  {audit.totalActiveNonEbay} active non-eBay ·{" "}
                  {audit.multiQtyProtectedCount} multi-qty protected ·{" "}
                  {audit.whitelistedCount} whitelisted
                </span>
              )}
            </div>
            <p className="text-xs text-[#5C606B] mt-0.5">
              Compares 100% of active Poshmark, Mercari &amp; Depop listings against
              Active eBay + All-Time Sold/Ended items (no 30/60-day cutoff). Multi-qty
              items are strictly protected.
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            disabled={testingPush}
            onClick={handleTestPushover}
            title="Send a test Pushover alert to your phone (requires PUSHOVER_USER & PUSHOVER_TOKEN in Vercel)"
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-semibold border border-[#C7D2FE] bg-[#EEF2FF] text-[#4338CA] hover:bg-[#E0E7FF] disabled:opacity-50 cursor-pointer"
          >
            {testingPush ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Bell className="w-3.5 h-3.5" />
            )}
            Test Pushover
          </button>
          <button
            type="button"
            disabled={loading}
            onClick={runAudit}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold bg-[#0F766E] text-white hover:bg-[#0B5B55] disabled:opacity-50 cursor-pointer shadow-xs"
          >
            {loading ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Search className="w-3.5 h-3.5" />
            )}
            {audit ? "Re-Run Full Audit" : "Run Full Truth Audit"}
          </button>
        </div>
      </div>

      {/* 1-Click SKU Diagnostic Copy Bar */}
      <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-[#F1F1EC]">
        <span className="text-[11px] font-semibold text-[#5C606B] shrink-0">
          SKU Diagnostic:
        </span>
        <input
          type="text"
          value={diagQuery}
          onChange={(e) => setDiagQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") void handleCopyDiagnostic();
          }}
          placeholder="Search SKU or title (e.g. G4016, SE151)..."
          className="flex-1 min-w-[200px] max-w-sm px-2.5 py-1 rounded-md border border-[#DCE1DE] text-xs text-[#14151A] focus:outline-none focus:border-[#0F766E]"
        />
        <button
          type="button"
          disabled={diagBusy}
          onClick={handleCopyDiagnostic}
          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-semibold border border-[#DCE1DE] bg-[#FAF9F6] text-[#14151A] hover:border-[#0F766E] hover:text-[#0F766E] disabled:opacity-50 cursor-pointer"
        >
          {diagBusy ? (
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
          ) : diagCopied ? (
            <Check className="w-3.5 h-3.5 text-[#0F766E]" />
          ) : (
            <ClipboardCopy className="w-3.5 h-3.5" />
          )}
          {diagCopied ? "Copied!" : "Copy Diagnostic JSON"}
        </button>
        {diagStatus && (
          <span className="text-[11px] text-[#047857] font-medium">
            {diagStatus}
          </span>
        )}
      </div>

      {pushStatus && (
        <div className="px-3 py-2 rounded-lg border border-[#C7D2FE] bg-[#EEF2FF] text-xs font-medium text-[#312E81]">
          {pushStatus}
        </div>
      )}

      {notice && (
        <div className="px-3 py-2 rounded-lg border border-[#A7F3D0] bg-[#ECFDF5] text-xs font-medium text-[#065F46]">
          {notice}
        </div>
      )}

      {error && (
        <div className="px-3 py-2 rounded-lg border border-[#FECACA] bg-[#FEF2F2] text-xs font-medium text-[#991B1B]">
          {error}
        </div>
      )}

      {audit && zombies.length === 0 && orphans.length === 0 && (
        <div className="flex items-center gap-2 text-xs font-medium text-[#047857] bg-[#ECFDF5]/70 border border-[#A7F3D0] rounded-lg px-3 py-2">
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          <span>
            100% clean! Every active Poshmark, Mercari &amp; Depop listing matches an
            Active eBay listing (or is whitelisted / multi-qty protected).
          </span>
        </div>
      )}

      {/* Bucket 1: Confirmed All-Time Sold / Ended Zombies */}
      {zombies.length > 0 && (
        <div className="rounded-lg border border-[#FCA5A5] bg-[#FEF2F2]/60 overflow-hidden">
          <div className="px-3.5 py-2 bg-[#FEE2E2]/80 border-b border-[#FECACA] flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-bold text-[#991B1B]">
              🔴 Confirmed Sold / Ended Zombies ({zombies.length})
            </span>
            <button
              type="button"
              disabled={busyKey !== null}
              onClick={() => {
                if (
                  window.confirm(
                    `Queue extension delists for all ${zombies.length} confirmed sold/ended zombie listings?`
                  )
                ) {
                  void runAction("delist", zombies, "delist-all-zombies");
                }
              }}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-bold bg-[#B91C1C] text-white hover:bg-[#991B1B] disabled:opacity-50 cursor-pointer"
            >
              {busyKey === "delist-all-zombies" ? (
                <Loader2 className="w-3 h-3 animate-spin" />
              ) : (
                <Trash2 className="w-3 h-3" />
              )}
              Delist All Zombies ({zombies.length})
            </button>
          </div>
          <div className="divide-y divide-[#FECACA] max-h-80 overflow-y-auto bg-white">
            {zombies.map((r) => (
              <div
                key={r.listingId}
                className="px-3.5 py-2 flex flex-wrap items-center justify-between gap-2 text-xs"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-mono text-[11px] font-semibold bg-[#F3F4F6] text-[#14151A] px-1.5 py-0.5 rounded">
                      {r.sku}
                    </span>
                    <span className="font-semibold text-[#14151A] truncate max-w-[340px]">
                      {r.title}
                    </span>
                    {r.externalUrl ? (
                      <a
                        href={safeChannelHref(r.marketplace, r.externalUrl) || r.externalUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold bg-[#FEE2E2] text-[#991B1B] border border-[#FECACA]"
                      >
                        {fmtChannel(r.marketplace)}
                        {r.listedPrice > 0 ? ` $${r.listedPrice.toFixed(0)}` : ""}
                        <ExternalLink className="w-2.5 h-2.5" />
                      </a>
                    ) : (
                      <span className="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-[#FEE2E2] text-[#991B1B]">
                        {fmtChannel(r.marketplace)}
                      </span>
                    )}
                  </div>
                  <div className="text-[11px] text-[#B91C1C] mt-0.5">{r.reason}</div>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    disabled={busyKey !== null}
                    onClick={() => runAction("mark_already_gone", [r], `gone:${r.listingId}`)}
                    className="px-2 py-1 rounded-md text-[11px] font-semibold border border-[#A7F3D0] bg-[#ECFDF5] text-[#047857] hover:bg-[#D1FAE5] disabled:opacity-50 cursor-pointer"
                  >
                    Already Gone
                  </button>
                  <button
                    type="button"
                    disabled={busyKey !== null}
                    onClick={() => runAction("delist", [r], `delist:${r.listingId}`)}
                    className="px-2 py-1 rounded-md text-[11px] font-semibold bg-[#B91C1C] text-white hover:bg-[#991B1B] disabled:opacity-50 cursor-pointer"
                  >
                    Delist Now
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Bucket 2: Missing from eBay (Orphans) */}
      {orphans.length > 0 && (
        <div className="rounded-lg border border-[#FDE68A] bg-[#FFFBEB]/60 overflow-hidden">
          <div className="px-3.5 py-2 bg-[#FEF3C7]/80 border-b border-[#FDE68A] flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-bold text-[#92400E]">
              🟡 Active Elsewhere but Missing from eBay ({orphans.length})
            </span>
          </div>
          <div className="divide-y divide-[#FDE68A] max-h-80 overflow-y-auto bg-white">
            {orphans.map((r) => (
              <div
                key={r.listingId}
                className="px-3.5 py-2 flex flex-wrap items-center justify-between gap-2 text-xs"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-mono text-[11px] font-semibold bg-[#F3F4F6] text-[#14151A] px-1.5 py-0.5 rounded">
                      {r.sku}
                    </span>
                    <span className="font-semibold text-[#14151A] truncate max-w-[340px]">
                      {r.title}
                    </span>
                    {r.externalUrl ? (
                      <a
                        href={safeChannelHref(r.marketplace, r.externalUrl) || r.externalUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold bg-[#FEF3C7] text-[#92400E] border border-[#FDE68A]"
                      >
                        {fmtChannel(r.marketplace)}
                        {r.listedPrice > 0 ? ` $${r.listedPrice.toFixed(0)}` : ""}
                        <ExternalLink className="w-2.5 h-2.5" />
                      </a>
                    ) : (
                      <span className="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-[#FEF3C7] text-[#92400E]">
                        {fmtChannel(r.marketplace)}
                      </span>
                    )}
                  </div>
                  <div className="text-[11px] text-[#92400E] mt-0.5">{r.reason}</div>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    disabled={busyKey !== null}
                    onClick={() =>
                      runAction("whitelist_channel_only", [r], `keep:${r.listingId}`)
                    }
                    className="px-2 py-1 rounded-md text-[11px] font-semibold border border-[#DCE1DE] bg-white text-[#374151] hover:border-[#0F766E] hover:text-[#0F766E] disabled:opacity-50 cursor-pointer"
                  >
                    Keep (Channel-Only)
                  </button>
                  <button
                    type="button"
                    disabled={busyKey !== null}
                    onClick={() => runAction("mark_already_gone", [r], `gone:${r.listingId}`)}
                    className="px-2 py-1 rounded-md text-[11px] font-semibold border border-[#A7F3D0] bg-[#ECFDF5] text-[#047857] hover:bg-[#D1FAE5] disabled:opacity-50 cursor-pointer"
                  >
                    Already Gone
                  </button>
                  <button
                    type="button"
                    disabled={busyKey !== null}
                    onClick={() => runAction("delist", [r], `delist:${r.listingId}`)}
                    className="px-2 py-1 rounded-md text-[11px] font-semibold bg-[#B91C1C] text-white hover:bg-[#991B1B] disabled:opacity-50 cursor-pointer"
                  >
                    Delist Now
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
