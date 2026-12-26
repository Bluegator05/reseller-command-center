"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import {
  Activity,
  AlertCircle,
  Archive,
  BarChart3,
  Boxes,
  CheckCircle2,
  CircleDollarSign,
  ClipboardList,
  Compass,
  Copy,
  Info,
  Lock,
  Plus,
  Puzzle,
  RefreshCw,
  PackageCheck,
  Send,
  Smartphone,
  Sparkles,
  Trophy,
  Wand2,
  X,
} from "lucide-react";
import { AmazonSourcingPanel } from "./AmazonSourcingPanel";
import { AnalyticsTaxPanel } from "./AnalyticsTaxPanel";
import { BinAuditPanel } from "./BinAuditPanel";
import { BoloListPanel } from "./BoloListPanel";
import { BuildRoadmapPanel } from "./BuildRoadmapPanel";
import { BulkBuysPanel } from "./BulkBuysPanel";
import { ChannelStatusStrip } from "./ChannelStatusStrip";
import { CrossListDrawer } from "./CrossListDrawer";
import { DuplicateAuditModal } from "./DuplicateAuditModal";
import { ExtensionQueuePanel } from "./ExtensionQueuePanel";
import { ItemDetailModal } from "./ItemDetailModal";
import { ListingStudioPanel } from "./ListingStudioPanel";
import { QuickAddItemModal } from "./QuickAddItemModal";
import { SalesLedgerPanel } from "./SalesLedgerPanel";
import { SalesOrderDetailModal } from "./SalesOrderDetailModal";
import { SourcingCompsPanel } from "./SourcingCompsPanel";
import { StaleRadarTable } from "./StaleRadarTable";
import { WatcherOffersPanel } from "./WatcherOffersPanel";
import { applyBinLocationToSku } from "@/lib/sku-bin";
import type {
  AutoDelistCascadeResult,
  ChannelJob,
  CommandCenterPayload,
  EbayActionRequest,
  EbayActionResponse,
  EbaySyncResponse,
  EtsyCrossListResult,
  EtsySyncResponse,
  ExpenseCategoryType,
  ItemDetailUpdateRequest,
  JobStatusType,
  MarketplaceType,
  QuickAddItemRequest,
  RecordLocalFacebookSaleRequest,
  RecordLocalFacebookSaleResponse,
  SalesOrderUpdateRequest,
  StaleRadarRow,
} from "@/lib/types";
import { DailyDigestBanner } from "./DailyDigestBanner";

interface CommandCenterShellProps {
  initialData: CommandCenterPayload;
}

interface ToastMessage {
  id: string;
  tone: "success" | "info" | "error";
  title: string;
  detail?: string;
}

export function CommandCenterShell({ initialData }: CommandCenterShellProps) {
  const router = useRouter();
  const [data, setData] = useState<CommandCenterPayload>(initialData);
  const [activeTab, setActiveTab] = useState<
    | "radar"
    | "listing"
    | "offers"
    | "sourcing"
    | "bolo"
    | "amazon_sourcing"
    | "bins"
    | "bulk_buys"
    | "extension"
    | "sales"
    | "analytics"
    | "roadmap"
  >("radar");
  const [selectedOrderIdForDetail, setSelectedOrderIdForDetail] = useState<
    string | null
  >(null);
  const [lockEnabled, setLockEnabled] = useState(false);
  const [mountNow] = useState(() => Date.now());
  const [sentOfferIds, setSentOfferIds] = useState<Set<string>>(new Set());
  const [passedOfferIds, setPassedOfferIds] = useState<string[]>(() => {
    if (typeof window === "undefined") return [];
    try {
      const raw = window.localStorage.getItem("rcc_passed_offer_ids_v1");
      const parsed = raw ? (JSON.parse(raw) as unknown) : [];
      return Array.isArray(parsed)
        ? parsed.filter((id): id is string => typeof id === "string")
        : [];
    } catch {
      return [];
    }
  });
  const [eligibleOfferExternalIds, setEligibleOfferExternalIds] =
    useState<Set<string> | null>(null);
  const [isCheckingEligible, setIsCheckingEligible] = useState(false);
  const [eligibleChecked, setEligibleChecked] = useState(false);

  const isLiveMode = data.mode === "live";

  const refreshEligibleOffers = useCallback(async () => {
    if (!isLiveMode) return;
    setIsCheckingEligible(true);
    try {
      const res = await fetch("/api/ebay/eligible-offers", {
        cache: "no-store",
      });
      if (!res.ok) return;
      const payload = (await res.json()) as {
        mode?: string;
        listingIds?: string[] | null;
      };
      if (payload.mode === "live" && Array.isArray(payload.listingIds)) {
        setEligibleOfferExternalIds(new Set(payload.listingIds));
        setEligibleChecked(true);
      }
    } catch {
      // ignore transient network errors
    } finally {
      setIsCheckingEligible(false);
    }
  }, [isLiveMode]);

  useEffect(() => {
    fetch("/api/auth/status")
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { lockEnabled?: boolean } | null) => {
        if (d?.lockEnabled) setLockEnabled(true);
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (!isLiveMode) return;
    let cancelled = false;
    fetch("/api/ebay/eligible-offers", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((payload: { mode?: string; listingIds?: string[] | null } | null) => {
        if (cancelled || !payload) return;
        if (payload.mode === "live" && Array.isArray(payload.listingIds)) {
          setEligibleOfferExternalIds(new Set(payload.listingIds));
          setEligibleChecked(true);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [isLiveMode]);
  const [isSyncingEbay, setIsSyncingEbay] = useState(false);
  const [isSyncingEbaySales, setIsSyncingEbaySales] = useState(false);
  const [isSyncingEtsy, setIsSyncingEtsy] = useState(false);
  const [busyListingIds, setBusyListingIds] = useState<Set<string>>(new Set());
  const [isBulkBusy, setIsBulkBusy] = useState(false);
  const [crossListState, setCrossListState] = useState<{
    row: StaleRadarRow;
    target: Exclude<MarketplaceType, "ebay">;
  } | null>(null);
  const [detailModalItemId, setDetailModalItemId] = useState<string | null>(
    null
  );
  const [quickAddOpen, setQuickAddOpen] = useState(false);
  const [duplicateAuditOpen, setDuplicateAuditOpen] = useState(false);
  const [toasts, setToasts] = useState<ToastMessage[]>([]);

  const pushToast = useCallback(
    (tone: ToastMessage["tone"], title: string, detail?: string) => {
      const id = `toast-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      setToasts((prev) => [{ id, tone, title, detail }, ...prev].slice(0, 4));
      setTimeout(() => {
        setToasts((prev) => prev.filter((t) => t.id !== id));
      }, 6000);
    },
    []
  );

  const dismissToast = (id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  };

  const refreshInventory = useCallback(async () => {
    const res = await fetch("/api/inventory", { cache: "no-store" });
    if (!res.ok) {
      throw new Error("Failed to refresh inventory");
    }
    const fresh = (await res.json()) as CommandCenterPayload;
    let blockedDemoOverwrite = false;
    setData((prev) => {
      if (prev.mode === "live" && fresh.mode === "demo") {
        blockedDemoOverwrite = true;
        return prev;
      }
      return fresh;
    });
    if (blockedDemoOverwrite) {
      pushToast(
        "error",
        "Temporary Database Hiccup",
        fresh.supabaseError
          ? `Kept your live data on screen (${fresh.supabaseError}). Try refreshing again in a moment.`
          : "Kept your live data on screen instead of switching to demo mode."
      );
    }
  }, [pushToast]);

  const refreshExtensionJobsOnly = useCallback(async () => {
    try {
      const res = await fetch("/api/extension/jobs", { cache: "no-store" });
      if (!res.ok) return;
      const body = (await res.json()) as { jobs?: ChannelJob[] };
      if (!Array.isArray(body.jobs)) return;
      setData((prev) => ({
        ...prev,
        extensionJobs: body.jobs!,
      }));
    } catch {
      // ignore transient network errors
    }
  }, []);

  // Auto-sync live status the instant the Companion Extension finishes publishing on Poshmark / Mercari
  // Uses lightweight job refresh immediately + debounces full inventory reload to avoid 15× back-to-back Supabase egress during batches
  useEffect(() => {
    if (typeof window === "undefined") return;
    let invDebounceTimer: number | null = null;
    const handleExtensionMsg = (event: MessageEvent) => {
      if (event.source !== window) return;
      if (event.data?.type === "RCC_JOB_COMPLETED") {
        const ch = String(event.data.marketplace || "marketplace").toUpperCase();
        const sku = event.data.sku ? `${event.data.sku} · ` : "";
        const price = event.data.listedPrice
          ? ` at $${Number(event.data.listedPrice).toFixed(0)}`
          : "";
        void refreshExtensionJobsOnly();
        pushToast(
          "success",
          `Listed Live on ${ch}!`,
          `${sku}Linked to your Command Center${price}.`
        );
        if (invDebounceTimer !== null) window.clearTimeout(invDebounceTimer);
        invDebounceTimer = window.setTimeout(() => {
          invDebounceTimer = null;
          void refreshInventory().catch(() => {});
        }, 12_000);
      }
    };
    window.addEventListener("message", handleExtensionMsg);
    return () => {
      window.removeEventListener("message", handleExtensionMsg);
      if (invDebounceTimer !== null) window.clearTimeout(invDebounceTimer);
    };
  }, [pushToast, refreshInventory, refreshExtensionJobsOnly]);

  // Poll lightweight (~1 KB) job-status summary every 30s while Auto-Pilot jobs are in-flight.
  // While batch is still running (activeCount > 0), only refresh lightweight /api/extension/jobs (~10 KB);
  // run full /api/inventory reload ONCE when the batch finishes (activeCount === 0) — cuts batch egress ~95%!
  const hasInFlightExtensionJobs = useMemo(
    () =>
      data.extensionJobs.some(
        (j) => j.status === "pending" || j.status === "processing"
      ),
    [data.extensionJobs]
  );

  useEffect(() => {
    if (!hasInFlightExtensionJobs) return;
    let lastSig: string | null = null;
    let cancelled = false;

    const checkSummary = async () => {
      if (cancelled || document.visibilityState === "hidden") return;
      try {
        const res = await fetch("/api/extension/jobs?summary=1", {
          cache: "no-store",
        });
        if (!res.ok) return;
        const body = (await res.json()) as {
          sig?: string;
          activeCount?: number;
        };
        if (typeof body.sig !== "string") return;
        if (lastSig === null) {
          lastSig = body.sig;
          return;
        }
        if (body.sig !== lastSig) {
          lastSig = body.sig;
          if ((body.activeCount ?? 0) > 0) {
            await refreshExtensionJobsOnly();
          } else {
            await refreshInventory();
          }
        }
      } catch {
        // ignore transient network glitches
      }
    };

    void checkSummary();
    const timer = window.setInterval(() => {
      void checkSummary();
    }, 30_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [hasInFlightExtensionJobs, refreshInventory, refreshExtensionJobsOnly]);

  const handleSyncEbay = useCallback(async () => {
    setIsSyncingEbay(true);
    try {
      const res = await fetch("/api/ebay/sync", { method: "POST" });
      const payload = (await res.json()) as EbaySyncResponse & {
        error?: string;
      };
      if (!res.ok) throw new Error(payload.error || "eBay sync failed");
      await refreshInventory();
      pushToast(
        "success",
        payload.mode === "live"
          ? `Synced ${payload.syncedCount} live eBay listings`
          : `Demo Sync: ${payload.syncedCount} active eBay listings`,
        payload.message
      );
      if (
        payload.crossListedSoldWarnings &&
        payload.crossListedSoldWarnings.length > 0
      ) {
        const preview = payload.crossListedSoldWarnings
          .slice(0, 3)
          .map(
            (w) =>
              `${w.sku} (${w.marketplaces.map((m) => m.toUpperCase()).join(", ")})`
          )
          .join(" • ");
        const extra =
          payload.crossListedSoldWarnings.length > 3
            ? ` +${payload.crossListedSoldWarnings.length - 3} more`
            : "";
        pushToast(
          "error",
          `${payload.crossListedSoldWarnings.length} Sold eBay Item${payload.crossListedSoldWarnings.length === 1 ? "" : "s"} Still Listed Elsewhere`,
          `Double-check & delist on other channels: ${preview}${extra}`
        );
      }
    } catch (error) {
      pushToast(
        "error",
        "eBay Sync Failed",
        error instanceof Error ? error.message : "Unknown error"
      );
    } finally {
      setIsSyncingEbay(false);
    }
  }, [pushToast, refreshInventory]);

  const handleSyncEbaySales = useCallback(
    async (daysBack = 365) => {
      setIsSyncingEbaySales(true);
      try {
        const res = await fetch("/api/ebay/sync-sales", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ daysBack, cascadeDelist: true }),
        });
        const payload = (await res.json()) as {
          importedCount?: number;
          updatedCount?: number;
          totalFetched?: number;
          message?: string;
          error?: string;
        };
        if (!res.ok) throw new Error(payload.error || "eBay sales import failed");
        await refreshInventory();
        pushToast(
          "success",
          `eBay Sales Synced (${payload.totalFetched ?? 0} orders checked)`,
          payload.message || "Sales ledger updated."
        );
      } catch (error) {
        pushToast(
          "error",
          "eBay Sales Import Failed",
          error instanceof Error ? error.message : "Unknown error"
        );
      } finally {
        setIsSyncingEbaySales(false);
      }
    },
    [pushToast, refreshInventory]
  );

  const handleSyncEtsy = useCallback(async () => {
    setIsSyncingEtsy(true);
    try {
      const res = await fetch("/api/etsy/sync", { method: "POST" });
      const payload = (await res.json()) as EtsySyncResponse & {
        error?: string;
      };
      if (!res.ok) throw new Error(payload.error || "Etsy sync failed");
      await refreshInventory();
      pushToast(
        "success",
        `Etsy Sync: ${payload.syncedCount} cross-listed SKU${payload.syncedCount === 1 ? "" : "s"}`,
        payload.message
      );
    } catch (error) {
      pushToast(
        "error",
        "Etsy Sync Failed",
        error instanceof Error ? error.message : "Unknown error"
      );
    } finally {
      setIsSyncingEtsy(false);
    }
  }, [pushToast, refreshInventory]);

  const handleExecuteAction = useCallback(
    async (request: EbayActionRequest) => {
      const isBulk = request.listingIds.length > 1;
      if (isBulk) {
        setIsBulkBusy(true);
      } else {
        setBusyListingIds((prev) => {
          const next = new Set(prev);
          for (const id of request.listingIds) next.add(id);
          return next;
        });
      }

      try {
        const res = await fetch("/api/ebay/action", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(request),
        });
        const payload = (await res.json()) as EbayActionResponse & {
          error?: string;
        };
        if (!res.ok) throw new Error(payload.error || "Failed to execute action");

        const hasCoverUpdates = payload.results.some(
          (r) => Number(r.queuedCoverUpdatesCount || 0) > 0
        );
        if (hasCoverUpdates && typeof window !== "undefined") {
          window.postMessage({ type: "RCC_JOBS_UPDATED" }, "*");
        }

        await refreshInventory();

        if (payload.results.length === 1) {
          const r = payload.results[0];
          pushToast(
            r.status === "failed"
              ? "error"
              : r.status === "skipped"
                ? "info"
                : "success",
            `${r.sku} — ${r.status === "completed" ? "Action Complete" : r.status === "skipped" ? "Protected / Skipped" : "Failed"}`,
            r.message
          );
        } else {
          pushToast(
            payload.failedCount > 0 ? "error" : "success",
            `Bulk Action: ${payload.completedCount} completed${payload.skippedCount > 0 ? `, ${payload.skippedCount} protected/skipped` : ""}`,
            payload.results
              .slice(0, 2)
              .map((r) => `${r.sku}: ${r.message}`)
              .join(" • ")
          );
        }
      } catch (error) {
        pushToast(
          "error",
          "Intervention Failed",
          error instanceof Error ? error.message : "Unknown error"
        );
      } finally {
        if (isBulk) {
          setIsBulkBusy(false);
        } else {
          setBusyListingIds((prev) => {
            const next = new Set(prev);
            for (const id of request.listingIds) next.delete(id);
            return next;
          });
        }
      }
    },
    [pushToast, refreshInventory]
  );

  const handleBulkCrossListEtsy = useCallback(
    async (itemIds: string[]) => {
      if (itemIds.length === 0) return;
      setIsBulkBusy(true);
      try {
        const res = await fetch("/api/etsy/crosslist", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ itemIds, publishImmediately: true }),
        });
        const payload = (await res.json()) as {
          completedCount?: number;
          results?: EtsyCrossListResult[];
          error?: string;
        };
        if (!res.ok) throw new Error(payload.error || "Bulk Etsy cross-list failed");

        await refreshInventory();
        pushToast(
          "success",
          `Cross-Listed ${payload.completedCount ?? 0} SKU${payload.completedCount === 1 ? "" : "s"} to Etsy`,
          payload.results
            ?.slice(0, 2)
            .map((r) => `${r.sku} ($${r.listedPrice.toFixed(2)})`)
            .join(" • ")
        );
      } catch (error) {
        pushToast(
          "error",
          "Bulk Etsy Cross-List Failed",
          error instanceof Error ? error.message : "Unknown error"
        );
      } finally {
        setIsBulkBusy(false);
      }
    },
    [pushToast, refreshInventory]
  );

  const handleBulkCrossListMarketplace = useCallback(
    async ({
      marketplace,
      itemIds,
      onProgress,
    }: {
      marketplace: Exclude<MarketplaceType, "ebay">;
      itemIds: string[];
      onProgress?: (processed: number, total: number) => void;
    }) => {
      if (itemIds.length === 0) return;
      const chLabel =
        marketplace === "facebook"
          ? "FB Marketplace"
          : marketplace.charAt(0).toUpperCase() + marketplace.slice(1);

      setIsBulkBusy(true);
      onProgress?.(0, itemIds.length);
      try {
        const CHUNK_SIZE = 4;
        let successCount = 0;
        let policyBlockedCount = 0;
        let skippedCount = 0;
        const errors: string[] = [];

        for (let i = 0; i < itemIds.length; i += CHUNK_SIZE) {
          const chunk = itemIds.slice(i, i + CHUNK_SIZE);
          if (marketplace === "etsy") {
            const res = await fetch("/api/etsy/crosslist", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                itemIds: chunk,
                publishImmediately: true,
              }),
            });
            const payload = (await res.json()) as {
              completedCount?: number;
              errors?: Array<{ error?: string }>;
              error?: string;
            };
            if (!res.ok) {
              errors.push(payload.error || `Etsy batch failed (${res.status})`);
            } else {
              successCount += payload.completedCount ?? 0;
              for (const errRow of payload.errors ?? []) {
                if (/policy/i.test(errRow.error || "")) {
                  policyBlockedCount += 1;
                } else {
                  skippedCount += 1;
                }
              }
            }
          } else {
            const res = await fetch("/api/extension/jobs", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                itemIds: chunk,
                marketplace,
                action: "create",
              }),
            });
            const payload = (await res.json()) as {
              queuedCount?: number;
              skippedAlreadyListed?: number;
              skippedAlreadyQueued?: number;
              skippedPolicyBlocked?: number;
              alreadyListed?: boolean;
              alreadyQueued?: boolean;
              error?: string;
            };
            if (res.status === 422) {
              policyBlockedCount += chunk.length;
            } else if (res.status === 409) {
              skippedCount += chunk.length;
            } else if (!res.ok) {
              errors.push(
                payload.error || `${chLabel} batch failed (${res.status})`
              );
            } else {
              successCount += payload.queuedCount ?? 0;
              policyBlockedCount += payload.skippedPolicyBlocked ?? 0;
              skippedCount +=
                (payload.skippedAlreadyListed ?? 0) +
                (payload.skippedAlreadyQueued ?? 0);
            }
          }

          onProgress?.(Math.min(i + chunk.length, itemIds.length), itemIds.length);
        }

        await refreshInventory();

        const notes: string[] = [];
        if (marketplace !== "etsy" && successCount > 0) {
          notes.push("Mac Mini Auto-Pilot / Companion Extension will post them automatically");
        }
        if (policyBlockedCount > 0) {
          notes.push(
            `${policyBlockedCount} policy-blocked (marked Red X on Inventory)`
          );
        }
        if (skippedCount > 0) {
          notes.push(`${skippedCount} already listed/queued`);
        }
        if (errors.length > 0) {
          notes.push(errors[0]);
        }

        if (successCount > 0) {
          pushToast(
            "success",
            marketplace === "etsy"
              ? `Cross-Listed ${successCount} Item${successCount === 1 ? "" : "s"} to Etsy`
              : `Queued ${successCount} Item${successCount === 1 ? "" : "s"} to ${chLabel}`,
            notes.join(" · ") || undefined
          );
        } else {
          pushToast(
            errors.length > 0 ? "error" : "info",
            `No New Items Sent to ${chLabel}`,
            notes.join(" · ") || "Selected items were already listed, queued, or policy blocked."
          );
        }
      } catch (error) {
        pushToast(
          "error",
          `Bulk ${chLabel} Cross-List Failed`,
          error instanceof Error ? error.message : "Unknown error"
        );
      } finally {
        setIsBulkBusy(false);
      }
    },
    [pushToast, refreshInventory]
  );

  const handleDrawerPublishedEtsy = useCallback(
    async (result: EtsyCrossListResult) => {
      await refreshInventory();
      pushToast(
        "success",
        `${result.sku} Cross-Listed to Etsy`,
        result.message
      );
    },
    [pushToast, refreshInventory]
  );

  const handleDrawerQueuedExtension = useCallback(
    async (params: {
      marketplace: Exclude<MarketplaceType, "ebay">;
      sku: string;
      price: number;
      launchedLocally?: boolean;
    }) => {
      await refreshInventory();
      pushToast(
        "success",
        params.launchedLocally
          ? `Opening ${params.marketplace.toUpperCase()} & Auto-Filling`
          : `${params.sku} Sent to Mac Mini Auto-Pilot`,
        params.launchedLocally
          ? `Uploading all eBay photos & filling ${params.sku} at $${params.price.toFixed(2)} in a new tab.`
          : `Mac Mini Auto-Pilot will upload all eBay photos and save a ${params.marketplace} Draft at $${params.price.toFixed(2)} within ~30s.`
      );
    },
    [pushToast, refreshInventory]
  );

  const handleUpdateExtensionJob = useCallback(
    async (params: {
      jobId: string;
      status: JobStatusType;
      externalUrl?: string;
      listedPrice?: number;
    }) => {
      try {
        const res = await fetch("/api/extension/jobs", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(params),
        });
        if (!res.ok) throw new Error("Failed to update extension job");
        await refreshInventory();
        pushToast(
          params.status === "needs_user_confirm" ? "info" : "success",
          params.status === "needs_user_confirm"
            ? "Paused for Manual Publish Confirmation"
            : "Extension Job Completed",
          params.status === "needs_user_confirm"
            ? "FB Marketplace form filled — confirm once published."
            : "Active marketplace_listings updated."
        );
      } catch (error) {
        pushToast(
          "error",
          "Extension Update Failed",
          error instanceof Error ? error.message : "Unknown error"
        );
      }
    },
    [pushToast, refreshInventory]
  );

  const handleTriggerWebhookSale = useCallback(
    async (params: {
      itemId: string;
      marketplace: "ebay" | "etsy";
      grossSalePrice: number;
    }): Promise<AutoDelistCascadeResult | null> => {
      try {
        const endpoint =
          params.marketplace === "etsy"
            ? "/api/webhooks/etsy"
            : "/api/webhooks/ebay";
        const res = await fetch(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            itemId: params.itemId,
            grossSalePrice: params.grossSalePrice,
          }),
        });
        const payload = (await res.json()) as AutoDelistCascadeResult & {
          error?: string;
        };
        if (!res.ok) throw new Error(payload.error || "Webhook processing failed");
        await refreshInventory();
        pushToast("success", "Sale Recorded & Auto-Delist Triggered", payload.message);
        return payload;
      } catch (error) {
        pushToast(
          "error",
          "Webhook Sale Failed",
          error instanceof Error ? error.message : "Unknown error"
        );
        return null;
      }
    },
    [pushToast, refreshInventory]
  );

  const handleTriggerInboundEmail = useCallback(
    async (email: {
      from: string;
      subject: string;
      text: string;
    }): Promise<AutoDelistCascadeResult | null> => {
      try {
        const res = await fetch("/api/inbound/order-email", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(email),
        });
        const payload = (await res.json()) as AutoDelistCascadeResult & {
          error?: string;
        };
        if (!res.ok) throw new Error(payload.error || "Order email parse failed");
        await refreshInventory();
        pushToast("success", "Order Email Parsed & Auto-Delisted", payload.message);
        return payload;
      } catch (error) {
        pushToast(
          "error",
          "Order Email Parse Failed",
          error instanceof Error ? error.message : "Unknown error"
        );
        return null;
      }
    },
    [pushToast, refreshInventory]
  );

  const handleAssignItemsToBulkBuy = useCallback(
    async ({ bulkBuyId, itemIds }: { bulkBuyId: string; itemIds: string[] }) => {
      if (!bulkBuyId || itemIds.length === 0) return;
      const res = await fetch("/api/bulk-buys", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "add_items",
          id: bulkBuyId,
          itemIds,
        }),
      });
      const payload = (await res.json()) as {
        message?: string;
        error?: string;
      };
      if (!res.ok) {
        pushToast(
          "error",
          "Could Not Assign to Bulk Buy",
          payload.error || "Unknown error"
        );
        throw new Error(payload.error || "Could not assign to Bulk Buy");
      }
      await refreshInventory();
      pushToast(
        "success",
        "Assigned to Bulk Buy",
        payload.message ||
          `Linked ${itemIds.length} item${itemIds.length === 1 ? "" : "s"} and re-split COGS.`
      );
    },
    [pushToast, refreshInventory]
  );

  const handleSetNotBulkBuy = useCallback(
    async ({
      itemIds,
      notBulkBuy,
    }: {
      itemIds: string[];
      notBulkBuy: boolean;
    }) => {
      if (itemIds.length === 0) return;
      const res = await fetch("/api/inventory", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "set_not_bulk_buy",
          itemIds,
          notBulkBuy,
        }),
      });
      const payload = (await res.json()) as {
        updatedCount?: number;
        error?: string;
      };
      if (!res.ok) {
        pushToast(
          "error",
          "Could Not Update Standalone Status",
          payload.error || "Unknown error"
        );
        throw new Error(payload.error || "Could not update standalone status");
      }
      await refreshInventory();
      pushToast(
        "success",
        notBulkBuy
          ? `Marked ${itemIds.length} Item${itemIds.length === 1 ? "" : "s"} Standalone`
          : "Restored to No Bulk Buy Review",
        notBulkBuy
          ? "Removed from the No Bulk Buy queue (can still be assigned to a Bulk Buy anytime)."
          : "Item will appear under No Bulk Buy again until assigned."
      );
    },
    [pushToast, refreshInventory]
  );

  const handleSetMarketplacePolicyBlock = useCallback(
    async ({
      itemId,
      marketplace,
      blocked,
      rule,
      reason,
    }: {
      itemId: string;
      marketplace: Exclude<MarketplaceType, "ebay">;
      blocked: boolean;
      rule?: string;
      reason?: string;
    }) => {
      const res = await fetch("/api/inventory", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "set_marketplace_policy_block",
          itemId,
          marketplace,
          blocked,
          rule,
          reason,
        }),
      });
      const payload = (await res.json()) as { error?: string };
      if (!res.ok) {
        pushToast(
          "error",
          "Could Not Update Policy Block",
          payload.error || "Unknown error"
        );
        throw new Error(payload.error || "Could not update policy block");
      }
      await refreshInventory();
      const chLabel =
        marketplace.charAt(0).toUpperCase() + marketplace.slice(1);
      pushToast(
        blocked ? "info" : "success",
        blocked
          ? `${chLabel} Marked Policy Blocked`
          : `${chLabel} Policy Block Cleared`,
        blocked
          ? `Greyed out with a red X on Inventory so you won't try to cross-list to ${chLabel}.`
          : `Restored the List on ${chLabel} block on Inventory.`
      );
    },
    [pushToast, refreshInventory]
  );

  const staleCount = data.items.filter(
    (i) => i.is_stale || i.price_watcher_due
  ).length;

  useEffect(() => {
    try {
      window.localStorage.setItem(
        "rcc_passed_offer_ids_v1",
        JSON.stringify(passedOfferIds)
      );
    } catch {
      // ignore
    }
  }, [passedOfferIds]);

  const passedOfferSet = useMemo(
    () => new Set(passedOfferIds),
    [passedOfferIds]
  );

  const eligibleOfferRows = useMemo(() => {
    const cutoff = mountNow - 96 * 60 * 60 * 1000;
    const recentlySent = new Set<string>(sentOfferIds);
    for (const job of data.recentJobs) {
      if (job.action !== "send_offer" || job.status !== "completed") continue;
      if (!job.listing_id) continue;
      const ts = Date.parse(job.completed_at || job.created_at || "");
      if (!Number.isNaN(ts) && ts >= cutoff) {
        recentlySent.add(job.listing_id);
      }
    }
    return data.items
      .filter((row) => {
        if (row.is_at_floor) return false;
        if (recentlySent.has(row.listing_id)) return false;
        if (passedOfferSet.has(row.listing_id)) return false;
        if (eligibleOfferExternalIds !== null) {
          return Boolean(
            row.external_listing_id &&
              eligibleOfferExternalIds.has(row.external_listing_id)
          );
        }
        return row.watchers_count > 0;
      })
      .sort((a, b) => b.watchers_count - a.watchers_count);
  }, [
    data.items,
    data.recentJobs,
    eligibleOfferExternalIds,
    mountNow,
    passedOfferSet,
    sentOfferIds,
  ]);

  const extensionActionableCount = data.extensionJobs.filter(
    (j) =>
      j.status === "pending" ||
      j.status === "processing" ||
      j.status === "needs_user_confirm"
  ).length;

  const toShipOrders = data.salesOrders.filter(
    (o) =>
      o.fulfillment_status === "to_ship" || o.fulfillment_status === "picked"
  );
  const toShipCount = toShipOrders.length;
  const toShipGross = toShipOrders.reduce(
    (sum, o) => sum + Number(o.gross_sale_price || 0),
    0
  );
  const recent24hSales = data.salesOrders.filter((o) => {
    if (
      o.fulfillment_status === "unpaid" ||
      o.fulfillment_status === "returned"
    ) {
      return false;
    }
    const ms = Date.parse(o.sold_at);
    return !Number.isNaN(ms) && mountNow - ms <= 24 * 60 * 60 * 1000;
  });
  const recent24hGross = recent24hSales.reduce(
    (sum, o) => sum + Number(o.gross_sale_price || 0),
    0
  );

  return (
    <div className="min-h-screen flex bg-[#F7F9F8]">
      {/* Persistent Left Icon Navigation Rail (Single Source of Navigation) */}
      <aside className="flex flex-col items-center w-[72px] shrink-0 bg-white border-r border-[#E4E4DD] py-3 px-1.5 sticky top-0 h-screen overflow-y-auto overflow-x-hidden z-40">
        <button
          type="button"
          onClick={() => setActiveTab("radar")}
          title="Reseller Command Center"
          className="w-10 h-10 rounded-xl bg-[#0F766E] text-white flex items-center justify-center shrink-0 mb-3 cursor-pointer"
        >
          <Compass className="w-5 h-5" />
        </button>

        <nav
          aria-label="Command Center Views"
          className="flex flex-col gap-1 w-full"
        >
          <button
            id="tab-stale-radar"
            type="button"
            onClick={() => setActiveTab("radar")}
            className={`relative w-full py-2 px-1 rounded-xl flex flex-col items-center gap-1 text-[10px] font-semibold transition cursor-pointer ${
              activeTab === "radar"
                ? "bg-[#ECFDF5] text-[#0F766E]"
                : "text-[#5C606B] hover:bg-[#F2F6F4] hover:text-[#14151A]"
            }`}
          >
            <Activity className="w-4 h-4" />
            <span>Inventory</span>
            {staleCount > 0 && (
              <span className="absolute top-1 right-1.5 min-w-[16px] h-4 px-1 rounded-full font-mono tabular-nums text-[9px] font-bold bg-[#B45309] text-white inline-flex items-center justify-center">
                {staleCount}
              </span>
            )}
          </button>

          <button
            id="tab-listing-studio"
            type="button"
            onClick={() => setActiveTab("listing")}
            className={`relative w-full py-2 px-1 rounded-xl flex flex-col items-center gap-1 text-[10px] font-semibold transition cursor-pointer ${
              activeTab === "listing"
                ? "bg-[#ECFDF5] text-[#0F766E]"
                : "text-[#5C606B] hover:bg-[#F2F6F4] hover:text-[#14151A]"
            }`}
          >
            <Wand2 className="w-4 h-4" />
            <span>List</span>
            {data.draftItems.length > 0 && (
              <span className="absolute top-1 right-1.5 min-w-[16px] h-4 px-1 rounded-full font-mono tabular-nums text-[9px] font-bold bg-[#0F766E] text-white inline-flex items-center justify-center">
                {data.draftItems.length}
              </span>
            )}
          </button>

          <button
            id="tab-watcher-offers"
            type="button"
            onClick={() => setActiveTab("offers")}
            className={`relative w-full py-2 px-1 rounded-xl flex flex-col items-center gap-1 text-[10px] font-semibold transition cursor-pointer ${
              activeTab === "offers"
                ? "bg-[#ECFDF5] text-[#0F766E]"
                : "text-[#5C606B] hover:bg-[#F2F6F4] hover:text-[#14151A]"
            }`}
          >
            <Send className="w-4 h-4" />
            <span>Offers</span>
            {eligibleOfferRows.length > 0 && (
              <span className="absolute top-1 right-1.5 min-w-[16px] h-4 px-1 rounded-full font-mono tabular-nums text-[9px] font-bold bg-[#0F766E] text-white inline-flex items-center justify-center">
                {eligibleOfferRows.length}
              </span>
            )}
          </button>

          <button
            id="tab-sales-ledger"
            type="button"
            onClick={() => setActiveTab("sales")}
            title={
              toShipCount > 0
                ? `${toShipCount} new sale${toShipCount === 1 ? "" : "s"} ($${toShipGross.toFixed(2)}) ready to ship!`
                : "Sales Ledger & Pick List"
            }
            className={`relative w-full py-2 px-1 rounded-xl flex flex-col items-center gap-1 text-[10px] font-bold transition cursor-pointer ${
              toShipCount > 0
                ? activeTab === "sales"
                  ? "bg-gradient-to-b from-[#059669] to-[#047857] text-white shadow-[0_2px_10px_rgba(5,150,105,0.35)]"
                  : "bg-gradient-to-b from-[#ECFDF5] to-[#D1FAE5] text-[#047857] border border-[#34D399] shadow-[0_0_12px_rgba(16,185,129,0.22)] hover:from-[#D1FAE5] hover:to-[#A7F3D0]"
                : activeTab === "sales"
                  ? "bg-[#ECFDF5] text-[#0F766E]"
                  : "text-[#5C606B] hover:bg-[#F2F6F4] hover:text-[#14151A]"
            }`}
          >
            <CircleDollarSign
              className={`w-4 h-4 ${
                toShipCount > 0 && activeTab !== "sales"
                  ? "text-[#059669]"
                  : ""
              }`}
            />
            <span>Sales</span>
            {toShipCount > 0 && (
              <span className="pointer-events-none absolute top-0.5 right-0.5 flex h-5 min-w-[20px] items-center justify-center">
                <span className="absolute inline-flex h-4 w-4 rounded-full bg-[#10B981] opacity-65 animate-ping" />
                <span className="relative inline-flex min-w-[20px] h-5 px-1.5 rounded-full font-mono tabular-nums text-[10px] font-extrabold bg-[#059669] text-white ring-2 ring-white shadow-xs items-center justify-center">
                  {toShipCount}
                </span>
              </span>
            )}
          </button>

          <button
            id="tab-sourcing-comps"
            type="button"
            onClick={() => setActiveTab("sourcing")}
            className={`w-full py-2 px-1 rounded-xl flex flex-col items-center gap-1 text-[10px] font-semibold transition cursor-pointer ${
              activeTab === "sourcing"
                ? "bg-[#ECFDF5] text-[#0F766E]"
                : "text-[#5C606B] hover:bg-[#F2F6F4] hover:text-[#14151A]"
            }`}
          >
            <Smartphone className="w-4 h-4" />
            <span>Sourcing</span>
          </button>

          <button
            id="tab-bolo-list"
            type="button"
            onClick={() => setActiveTab("bolo")}
            className={`w-full py-2 px-1 rounded-xl flex flex-col items-center gap-1 text-[10px] font-semibold transition cursor-pointer ${
              activeTab === "bolo"
                ? "bg-[#ECFDF5] text-[#0F766E]"
                : "text-[#5C606B] hover:bg-[#F2F6F4] hover:text-[#14151A]"
            }`}
          >
            <Trophy className="w-4 h-4" />
            <span>BOLO List</span>
          </button>

          <button
            id="tab-amazon-sourcing"
            type="button"
            onClick={() => setActiveTab("amazon_sourcing")}
            className={`w-full py-2 px-1 rounded-xl flex flex-col items-center gap-1 text-[10px] font-semibold transition cursor-pointer ${
              activeTab === "amazon_sourcing"
                ? "bg-[#FFF7ED] text-[#C2410C]"
                : "text-[#5C606B] hover:bg-[#F2F6F4] hover:text-[#14151A]"
            }`}
          >
            <PackageCheck className="w-4 h-4" />
            <span>Amazon</span>
          </button>

          <button
            id="tab-bin-audit"
            type="button"
            onClick={() => setActiveTab("bins")}
            className={`w-full py-2 px-1 rounded-xl flex flex-col items-center gap-1 text-[10px] font-semibold transition cursor-pointer ${
              activeTab === "bins"
                ? "bg-[#ECFDF5] text-[#0F766E]"
                : "text-[#5C606B] hover:bg-[#F2F6F4] hover:text-[#14151A]"
            }`}
          >
            <Archive className="w-4 h-4" />
            <span>Bins</span>
          </button>

          <button
            id="tab-bulk-buys"
            type="button"
            onClick={() => setActiveTab("bulk_buys")}
            className={`relative w-full py-2 px-1 rounded-xl flex flex-col items-center gap-1 text-[10px] font-semibold transition cursor-pointer ${
              activeTab === "bulk_buys"
                ? "bg-[#ECFDF5] text-[#0F766E]"
                : "text-[#5C606B] hover:bg-[#F2F6F4] hover:text-[#14151A]"
            }`}
          >
            <Boxes className="w-4 h-4" />
            <span>Bulk Buys</span>
            {(data.bulkBuys?.length ?? 0) > 0 && (
              <span className="absolute top-1 right-1 px-1 rounded-full bg-[#0F766E] text-white font-mono text-[9px] leading-tight">
                {data.bulkBuys!.length}
              </span>
            )}
          </button>

          <button
            id="tab-analytics-tax"
            type="button"
            onClick={() => setActiveTab("analytics")}
            className={`w-full py-2 px-1 rounded-xl flex flex-col items-center gap-1 text-[10px] font-semibold transition cursor-pointer ${
              activeTab === "analytics"
                ? "bg-[#ECFDF5] text-[#0F766E]"
                : "text-[#5C606B] hover:bg-[#F2F6F4] hover:text-[#14151A]"
            }`}
          >
            <BarChart3 className="w-4 h-4" />
            <span>Taxes</span>
          </button>

          <button
            id="tab-extension-queue"
            type="button"
            onClick={() => setActiveTab("extension")}
            className={`relative w-full py-2 px-1 rounded-xl flex flex-col items-center gap-1 text-[10px] font-semibold transition cursor-pointer ${
              activeTab === "extension"
                ? "bg-[#ECFDF5] text-[#0F766E]"
                : "text-[#5C606B] hover:bg-[#F2F6F4] hover:text-[#14151A]"
            }`}
          >
            <Puzzle className="w-4 h-4" />
            <span>Queue</span>
            {extensionActionableCount > 0 && (
              <span className="absolute top-1 right-1.5 min-w-[16px] h-4 px-1 rounded-full font-mono tabular-nums text-[9px] font-bold bg-[#1D4ED8] text-white inline-flex items-center justify-center">
                {extensionActionableCount}
              </span>
            )}
          </button>

          <button
            id="tab-build-roadmap"
            type="button"
            onClick={() => setActiveTab("roadmap")}
            className={`w-full py-2 px-1 rounded-xl flex flex-col items-center gap-1 text-[10px] font-semibold transition cursor-pointer ${
              activeTab === "roadmap"
                ? "bg-[#ECFDF5] text-[#0F766E]"
                : "text-[#5C606B] hover:bg-[#F2F6F4] hover:text-[#14151A]"
            }`}
          >
            <ClipboardList className="w-4 h-4" />
            <span>Phases</span>
          </button>
        </nav>

        <div className="mt-auto pt-3 w-full">
          <button
            type="button"
            onClick={async () => {
              if (!lockEnabled) {
                pushToast(
                  "info",
                  "Owner Lock Ready for Vercel",
                  "Set COMMAND_CENTER_PASSCODE in Vercel Environment Variables to require passcode login."
                );
                return;
              }
              await fetch("/api/auth/logout", { method: "POST" });
              router.push("/login");
              router.refresh();
            }}
            title={
              lockEnabled
                ? "Lock Command Center (Sign Out)"
                : "Owner Lock inactive locally — set COMMAND_CENTER_PASSCODE in Vercel"
            }
            className={`w-full py-2 px-1 rounded-xl flex flex-col items-center gap-1 text-[10px] font-semibold transition cursor-pointer ${
              lockEnabled
                ? "text-[#0F766E] hover:bg-[#ECFDF5]"
                : "text-[#8E969D] hover:bg-[#F2F6F4]"
            }`}
          >
            <Lock className="w-4 h-4" />
            <span>{lockEnabled ? "Lock" : "Unlocked"}</span>
          </button>
        </div>
      </aside>

      <div className="flex-1 min-w-0 flex flex-col">
        {/* Slim Top Action Bar (No Duplicate Tabs) */}
        <header className="sticky top-0 z-30 bg-white/95 backdrop-blur border-b border-[#E4E4DD]">
          <div className="max-w-[1380px] mx-auto px-4 sm:px-6 h-13 flex items-center justify-between gap-4">
            <div className="flex items-center gap-2 min-w-0">
              <h1 className="text-sm sm:text-base font-semibold tracking-[-0.01em] text-[#14151A] truncate">
                Reseller Command Center
              </h1>
              <span
                className={`inline-flex items-center px-2 py-0.5 rounded text-[10px] font-semibold uppercase tracking-wider ${
                  data.mode === "live"
                    ? "bg-[#ECFDF5] text-[#0F766E]"
                    : data.envReadiness.isSupabaseReady
                      ? "bg-[#FEF2F2] text-[#B91C1C] border border-[#FECACA]"
                      : "bg-[#EFF6FF] text-[#1D4ED8]"
                }`}
              >
                {data.mode === "live"
                  ? `Live · ${data.envReadiness.ebayEnv}`
                  : data.envReadiness.isSupabaseReady
                    ? "DB Reconnecting"
                    : "All 4 Phases Built"}
              </span>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              {(toShipCount > 0 || recent24hSales.length > 0) && (
                <button
                  type="button"
                  onClick={() => setActiveTab("sales")}
                  title="Jump to Sales Ledger & Pick List"
                  className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-bold transition cursor-pointer whitespace-nowrap ${
                    toShipCount > 0
                      ? "bg-gradient-to-r from-[#059669] to-[#10B981] text-white shadow-[0_2px_10px_rgba(5,150,105,0.3)] hover:from-[#047857] hover:to-[#059669]"
                      : "bg-[#ECFDF5] text-[#047857] border border-[#6EE7B7] hover:bg-[#D1FAE5]"
                  }`}
                >
                  <span className="relative flex h-2 w-2">
                    <span
                      className={`animate-ping absolute inline-flex h-full w-full rounded-full opacity-75 ${
                        toShipCount > 0 ? "bg-[#FDE047]" : "bg-[#10B981]"
                      }`}
                    />
                    <span
                      className={`relative inline-flex rounded-full h-2 w-2 ${
                        toShipCount > 0 ? "bg-[#FEF08A]" : "bg-[#059669]"
                      }`}
                    />
                  </span>
                  <Sparkles className="w-3.5 h-3.5 shrink-0" />
                  <span>
                    {toShipCount > 0
                      ? `${toShipCount} New Sale${toShipCount === 1 ? "" : "s"}`
                      : `${recent24hSales.length} Sold (24h)`}
                  </span>
                  <span
                    className={`font-mono tabular-nums px-1.5 py-0.5 rounded-full text-[11px] ${
                      toShipCount > 0
                        ? "bg-white/20 text-white"
                        : "bg-white text-[#047857]"
                    }`}
                  >
                    ${(toShipCount > 0 ? toShipGross : recent24hGross).toFixed(2)}
                  </span>
                </button>
              )}

              {(activeTab === "radar" || activeTab === "bins") && (
                <button
                  id="btn-header-find-duplicates"
                  type="button"
                  onClick={() => setDuplicateAuditOpen(true)}
                  title="Scan inventory for duplicate SKUs and active copies of recently sold items"
                  className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-xs font-semibold border border-[#DCE1DE] bg-white text-[#14151A] hover:border-[#B45309] hover:text-[#B45309] transition cursor-pointer whitespace-nowrap"
                >
                  <Copy className="w-3.5 h-3.5" />
                  <span>Find Duplicates</span>
                </button>
              )}

              {activeTab === "radar" && (
                <button
                  id="btn-header-sync-ebay"
                  type="button"
                  disabled={isSyncingEbay}
                  onClick={handleSyncEbay}
                  title="Sync live eBay listings & reconcile sold/ended items"
                  className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-xs font-semibold border border-[#DCE1DE] bg-white text-[#14151A] hover:border-[#0F766E] hover:text-[#0F766E] disabled:opacity-55 transition cursor-pointer whitespace-nowrap"
                >
                  <RefreshCw
                    className={`w-3.5 h-3.5 ${isSyncingEbay ? "animate-spin text-[#0F766E]" : ""}`}
                  />
                  <span>{isSyncingEbay ? "Syncing..." : "Sync eBay"}</span>
                </button>
              )}

              <button
                id="btn-quick-add-item"
                type="button"
                onClick={() => setQuickAddOpen(true)}
                className="inline-flex items-center gap-1 px-3 py-1.5 rounded-md text-xs font-semibold bg-[#0F766E] text-white hover:bg-[#0B5B55] transition cursor-pointer whitespace-nowrap shadow-xs"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Add Item</span>
              </button>
            </div>
          </div>
        </header>

        <main className="flex-1 max-w-[1380px] w-full mx-auto px-4 sm:px-6 py-5 space-y-5">
        <DailyDigestBanner
          onOpenQueue={() => setActiveTab("extension")}
          onOpenSales={() => setActiveTab("sales")}
        />
        {data.mode === "demo" && data.envReadiness.isSupabaseReady && (
          <div className="bg-[#FEF2F2] border border-[#FECACA] rounded-xl px-4 py-3 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-start gap-2.5 min-w-0">
              <AlertCircle className="w-4 h-4 text-[#B91C1C] shrink-0 mt-0.5" />
              <div className="text-xs text-[#7F1D1D] space-y-0.5">
                <p className="font-semibold">
                  Database connection error — temporarily displaying example data (your live Supabase data is safe).
                </p>
                {data.supabaseError && (
                  <p className="font-mono text-[11px] text-[#991B1B] break-all">
                    Error: {data.supabaseError}
                  </p>
                )}
              </div>
            </div>
            <button
              type="button"
              onClick={() => {
                refreshInventory()
                  .then(() =>
                    pushToast("info", "Checked Database Connection")
                  )
                  .catch(() =>
                    pushToast(
                      "error",
                      "Database Still Unreachable",
                      "Check Supabase dashboard or try again in a few seconds."
                    )
                  );
              }}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-[#B91C1C] text-white hover:bg-[#991B1B] transition cursor-pointer shrink-0"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              Retry Database
            </button>
          </div>
        )}
        {activeTab === "roadmap" && (
          <ChannelStatusStrip
            mode={data.mode}
            accounts={data.accounts}
            channelCounts={data.channelCounts}
            extensionPendingCount={extensionActionableCount}
            lastSyncedAt={data.lastSyncedAt}
            isSyncingEbay={isSyncingEbay}
            isSyncingEtsy={isSyncingEtsy}
            onSyncEbay={handleSyncEbay}
            onSyncEtsy={handleSyncEtsy}
            onOpenExtensionQueue={() => setActiveTab("extension")}
          />
        )}

        {activeTab === "listing" ? (
          <ListingStudioPanel
            draftItems={data.draftItems}
            isLiveMode={isLiveMode}
            onPublished={async ({ sku, message }) => {
              await refreshInventory();
              pushToast("success", `${sku} Published!`, message);
            }}
          />
        ) : activeTab === "sourcing" ? (
          <SourcingCompsPanel
            onSaveToInventory={async (payload: QuickAddItemRequest) => {
              const res = await fetch("/api/inventory", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(payload),
              });
              const result = (await res.json()) as {
                item?: { sku?: string };
                error?: string;
              };
              if (!res.ok) {
                const errMsg = result.error || "Unknown error";
                pushToast("error", "Failed to Save Item", errMsg);
                throw new Error(errMsg);
              }
              await refreshInventory();
              pushToast(
                "success",
                `${result.item?.sku || "Item"} Captured`,
                payload.initialStatus === "draft"
                  ? "Saved to Death Pile Backlog with COGS & shipping estimate."
                  : "Listed live in Active Inventory."
              );
            }}
          />
        ) : activeTab === "bolo" ? (
          <BoloListPanel
            salesOrders={data.salesOrders}
            onSelectOrder={(order) => setSelectedOrderIdForDetail(order.id)}
          />
        ) : activeTab === "amazon_sourcing" ? (
          <AmazonSourcingPanel
            onSaveToInventory={async (payload: QuickAddItemRequest) => {
              const res = await fetch("/api/inventory", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(payload),
              });
              const result = (await res.json()) as {
                item?: { sku?: string };
                error?: string;
              };
              if (!res.ok) {
                const errMsg = result.error || "Unknown error";
                pushToast("error", "Failed to Save Item", errMsg);
                throw new Error(errMsg);
              }
              await refreshInventory();
              pushToast(
                "success",
                `${result.item?.sku || "Item"} Saved from Amazon Analyzer`,
                "Saved to Draft Backlog with Amazon COGS, BSR, and profit breakdown."
              );
            }}
          />
        ) : activeTab === "bins" ? (
          <BinAuditPanel
            activeItems={data.items}
            draftItems={data.draftItems}
            auditHistory={data.auditHistory ?? []}
            onOpenItemDetail={(row) => setDetailModalItemId(row.item_id)}
            onSetBinLocation={async (itemId, nextBin) => {
              const existingActive = data.items.find((it) => it.item_id === itemId);
              const existingDraft = data.draftItems.find((d) => d.id === itemId);
              const prevSku = existingActive?.sku || existingDraft?.sku || "";
              const optimisticSku = prevSku
                ? applyBinLocationToSku(prevSku, nextBin)
                : prevSku;
              setData((prev) => ({
                ...prev,
                items: prev.items.map((it) =>
                  it.item_id === itemId
                    ? {
                        ...it,
                        bin_location: nextBin,
                        sku: optimisticSku || it.sku,
                      }
                    : it
                ),
                draftItems: prev.draftItems.map((d) =>
                  d.id === itemId
                    ? {
                        ...d,
                        bin_location: nextBin,
                        sku: optimisticSku || d.sku,
                      }
                    : d
                ),
                salesOrders: prev.salesOrders.map((o) =>
                  o.item_id === itemId
                    ? {
                        ...o,
                        bin_location: nextBin,
                        sku: optimisticSku || o.sku,
                      }
                    : o
                ),
              }));
              try {
                const res = await fetch("/api/inventory", {
                  method: "PATCH",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({
                    itemId,
                    bin_location: nextBin,
                    syncSkuToBin: true,
                  }),
                });
                const payload = (await res.json()) as {
                  item?: { sku?: string; bin_location?: string | null };
                  ebaySkuSync?: {
                    attempted?: boolean;
                    synced?: boolean;
                    method?: string;
                    warning?: string;
                  };
                  error?: string;
                };
                if (!res.ok) {
                  throw new Error(
                    payload.error || "Could not update bin location"
                  );
                }
                const savedSku = payload.item?.sku || optimisticSku;
                if (savedSku && savedSku !== optimisticSku) {
                  setData((prev) => ({
                    ...prev,
                    items: prev.items.map((it) =>
                      it.item_id === itemId ? { ...it, sku: savedSku } : it
                    ),
                    draftItems: prev.draftItems.map((d) =>
                      d.id === itemId ? { ...d, sku: savedSku } : d
                    ),
                    salesOrders: prev.salesOrders.map((o) =>
                      o.item_id === itemId ? { ...o, sku: savedSku } : o
                    ),
                  }));
                }
                if (savedSku && savedSku !== prevSku) {
                  if (payload.ebaySkuSync?.synced) {
                    pushToast(
                      "success",
                      `Updated SKU → ${savedSku}`,
                      `Saved ${nextBin} in Command Center & synced new SKU to eBay.`
                    );
                  } else if (payload.ebaySkuSync?.attempted) {
                    pushToast(
                      "info",
                      `Updated Command Center SKU → ${savedSku}`,
                      `Saved ${nextBin} in Command Center (eBay locked this SKU from editing, so your Command Center & Pick List will still show it).`
                    );
                  }
                }
              } catch (err) {
                pushToast(
                  "error",
                  "Bin Update Failed",
                  err instanceof Error ? err.message : "Could not save bin"
                );
                await refreshInventory();
              }
            }}
            onCompleteInventoryAudit={async (summary) => {
              const res = await fetch("/api/inventory", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  action: "complete_inventory_audit",
                  ...summary,
                }),
              });
              const payload = (await res.json()) as {
                auditHistory?: typeof data.auditHistory;
                error?: string;
              };
              if (!res.ok) {
                throw new Error(
                  payload.error || "Could not record completed inventory"
                );
              }
              setData((prev) => ({
                ...prev,
                auditHistory: payload.auditHistory ?? prev.auditHistory,
              }));
              pushToast(
                "success",
                "Inventory Audit Completed",
                `Logged ${summary.verifiedCount}/${summary.totalItems} verified on ${new Date().toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })}.`
              );
            }}
            onSetBinAudit={async (itemIds, auditStatus) => {
              const idSet = new Set(itemIds);
              const nowIso = auditStatus ? new Date().toISOString() : null;
              setData((prev) => ({
                ...prev,
                items: prev.items.map((it) =>
                  idSet.has(it.item_id)
                    ? {
                        ...it,
                        audit_status: auditStatus,
                        audit_verified_at: nowIso,
                      }
                    : it
                ),
                draftItems: prev.draftItems.map((d) => {
                  if (!idSet.has(d.id)) return d;
                  const nextSpecs = { ...(d.item_specifics || {}) };
                  if (auditStatus && nowIso) {
                    nextSpecs.audit_status = auditStatus;
                    nextSpecs.audit_verified_at = nowIso;
                  } else {
                    delete nextSpecs.audit_status;
                    delete nextSpecs.audit_verified_at;
                  }
                  return { ...d, item_specifics: nextSpecs };
                }),
              }));
              try {
                const res = await fetch("/api/inventory", {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({
                    action: "set_bin_audit",
                    itemIds,
                    auditStatus,
                  }),
                });
                if (!res.ok) {
                  throw new Error("Could not save inventory audit status");
                }
              } catch (err) {
                pushToast(
                  "error",
                  "Audit Sync Failed",
                  err instanceof Error ? err.message : "Could not save audit status"
                );
                await refreshInventory();
              }
            }}
          />
        ) : activeTab === "offers" ? (
          <WatcherOffersPanel
            eligibleRows={eligibleOfferRows}
            passedCount={
              data.items.filter((i) => passedOfferSet.has(i.listing_id)).length
            }
            isLive={isLiveMode}
            isCheckingEligible={isCheckingEligible}
            eligibleChecked={eligibleChecked}
            isBusy={isBulkBusy}
            onRefreshEligible={refreshEligibleOffers}
            onSendOffer={handleExecuteAction}
            onMarkSent={(rows) => {
              setSentOfferIds((prev) => {
                const next = new Set(prev);
                for (const r of rows) next.add(r.listing_id);
                return next;
              });
              setEligibleOfferExternalIds((prev) => {
                if (!prev) return prev;
                const next = new Set(prev);
                for (const r of rows) {
                  if (r.external_listing_id) next.delete(r.external_listing_id);
                }
                return next;
              });
            }}
            onPassOffer={(row) => {
              setPassedOfferIds((prev) =>
                prev.includes(row.listing_id)
                  ? prev
                  : [...prev, row.listing_id]
              );
              pushToast(
                "info",
                `Passed Offer · ${row.sku}`,
                "Removed from your Offers queue. Click 'Restore passed' anytime to bring it back."
              );
            }}
            onRestorePassedOffers={() => {
              setPassedOfferIds([]);
              pushToast(
                "info",
                "Passed Offers Restored",
                "Previously skipped items are back in your Offers queue."
              );
            }}
          />
        ) : activeTab === "radar" ? (
          <div className="space-y-4">
            <StaleRadarTable
            items={data.items}
            draftItems={data.draftItems}
            bulkBuys={data.bulkBuys ?? []}
            extensionJobs={data.extensionJobs}
            channelCounts={data.channelCounts}
            busyListingIds={busyListingIds}
            isBulkBusy={isBulkBusy}
            isLive={isLiveMode}
            onAssignToBulkBuy={handleAssignItemsToBulkBuy}
            onSetNotBulkBuy={handleSetNotBulkBuy}
            onReconcileEbay={handleSyncEbay}
            isSyncingEbay={isSyncingEbay}
            onResolveSoldConflict={async ({ itemId, mode }) => {
              const res = await fetch("/api/inventory", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  action:
                    mode === "end_everywhere"
                      ? "resolve_sold_end_everywhere"
                      : "dismiss_sold_conflict",
                  itemId,
                }),
              });
              const payload = (await res.json()) as {
                message?: string;
                errors?: string[];
                error?: string;
              };
              if (!res.ok) {
                pushToast(
                  "error",
                  "Action Failed",
                  payload.error || "Could not update item."
                );
                return;
              }
              await refreshInventory();
              pushToast(
                payload.errors && payload.errors.length > 0 ? "info" : "success",
                mode === "end_everywhere"
                  ? "Ended & Delisted Everywhere"
                  : "Kept Active",
                payload.message || "Updated item status."
              );
            }}
            onExecuteAction={handleExecuteAction}
            onOpenCrossList={(row, target = "etsy") =>
              setCrossListState({ row, target })
            }
            onBulkCrossListEtsy={handleBulkCrossListEtsy}
            onBulkCrossListMarketplace={handleBulkCrossListMarketplace}
            onListEverywhere={async (row) => {
              const missing = (
                ["poshmark", "mercari", "depop"] as Array<
                  Exclude<MarketplaceType, "ebay">
                >
              ).filter(
                (ch) =>
                  !row.cross_listings.some((c) => c.marketplace === ch) &&
                  !row.policy_blocked_marketplaces?.[ch]
              );
              const dispatchedChannels: string[] = [];
              const blockedChannels: string[] = [];
              for (const ch of missing) {
                const res = await fetch("/api/extension/jobs", {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({
                    itemId: row.item_id,
                    marketplace: ch,
                    action: "create",
                  }),
                });
                if (res.ok) {
                  dispatchedChannels.push(
                    ch.charAt(0).toUpperCase() + ch.slice(1)
                  );
                } else if (res.status === 422) {
                  blockedChannels.push(
                    `${ch.charAt(0).toUpperCase() + ch.slice(1)} (policy blocked)`
                  );
                }
              }
              await refreshInventory();
              pushToast(
                dispatchedChannels.length > 0 ? "success" : "error",
                dispatchedChannels.length > 0
                  ? `${row.sku} Dispatched (${dispatchedChannels.join(", ")})`
                  : `${row.sku} Blocked on Remaining Channels`,
                blockedChannels.length > 0
                  ? `Policy Guardrail skipped: ${blockedChannels.join(" · ")}.`
                  : `Queued across ${dispatchedChannels.length} marketplace${dispatchedChannels.length === 1 ? "" : "s"} (Poshmark / Mercari / Depop).`
              );
            }}
            onUpdateExtensionJob={handleUpdateExtensionJob}
            onDeleteExtensionJob={async (jobId: string) => {
              const res = await fetch(
                `/api/extension/jobs?id=${encodeURIComponent(jobId)}`,
                { method: "DELETE" }
              );
              if (!res.ok) {
                pushToast(
                  "error",
                  "Failed to Cancel Job",
                  "Could not remove queued job."
                );
                return;
              }
              await refreshInventory();
              pushToast(
                "info",
                "Extension Job Canceled",
                "Removed from queue."
              );
            }}
            onUnlinkMarketplace={async (itemId, marketplace) => {
              const res = await fetch(
                `/api/extension/import-listings?itemId=${encodeURIComponent(itemId)}&marketplace=${encodeURIComponent(marketplace)}`,
                { method: "DELETE" }
              );
              const payload = (await res.json()) as { error?: string };
              if (!res.ok) {
                pushToast(
                  "error",
                  "Failed to Unlink Listing",
                  payload.error || "Unknown error"
                );
                return;
              }
              await refreshInventory();
              pushToast(
                "info",
                `Unlinked from ${marketplace.charAt(0).toUpperCase() + marketplace.slice(1)}`,
                "You can now cross-list this item fresh from the Inventory tab."
              );
            }}
            onRunAutoPromote={async (params) => {
              const res = await fetch("/api/automations/promote", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(params || { minDaysListed: 30, adRatePct: 4 }),
              });
              const payload = (await res.json()) as {
                promotedCount?: number;
                message?: string;
                error?: string;
              };
              if (!res.ok) {
                pushToast(
                  "error",
                  "Auto-Promote Failed",
                  payload.error || "Unknown error"
                );
                return;
              }
              await refreshInventory();
              pushToast(
                "success",
                `Promoted ${payload.promotedCount ?? 0} Listing${payload.promotedCount === 1 ? "" : "s"} to 4%`,
                payload.message
              );
            }}
            onOpenItemDetail={(row) => setDetailModalItemId(row.item_id)}
            onPromoteDraft={async (itemId) => {
              const res = await fetch("/api/inventory", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ action: "promote_draft", itemId }),
              });
              const payload = (await res.json()) as {
                item?: { sku?: string };
                error?: string;
              };
              if (!res.ok) {
                pushToast(
                  "error",
                  "Failed to Move Draft",
                  payload.error || "Unknown error"
                );
                return;
              }
              await refreshInventory();
              pushToast(
                "success",
                `${payload.item?.sku || "Item"} Moved to Active Listed`,
                "Promoted out of Death Pile and listed as Newly Listed (0d) on eBay."
              );
            }}
            onDeleteDraft={async (itemId) => {
              const res = await fetch(
                `/api/inventory?id=${encodeURIComponent(itemId)}`,
                { method: "DELETE" }
              );
              const payload = (await res.json()) as { error?: string };
              if (!res.ok) {
                pushToast(
                  "error",
                  "Failed to Delete Item",
                  payload.error || "Unknown error"
                );
                return;
              }
              await refreshInventory();
              pushToast(
                "info",
                "Removed from Death Pile",
                "Item permanently deleted from your unlisted backlog."
              );
            }}
            onDisposeItem={async ({ itemId, disposition, note }) => {
              const res = await fetch("/api/inventory", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  action: "dispose",
                  itemId,
                  disposition,
                  note,
                }),
              });
              const payload = (await res.json()) as {
                message?: string;
                error?: string;
              };
              if (!res.ok) {
                pushToast(
                  "error",
                  "Failed to Archive Item",
                  payload.error || "Unknown error"
                );
                return;
              }
              await refreshInventory();
              pushToast(
                "success",
                disposition === "donated"
                  ? "Marked Donated & Delisted"
                  : "Marked Discarded & Delisted",
                payload.message || "Archived and removed from active channels."
              );
            }}
            onSetRelistCount={async ({ itemId, relistCount }) => {
              const res = await fetch("/api/inventory", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  action: "set_relist_count",
                  itemId,
                  relistCount,
                }),
              });
              const payload = (await res.json()) as { error?: string };
              if (!res.ok) {
                pushToast(
                  "error",
                  "Could Not Update Relist Counter",
                  payload.error || "Unknown error"
                );
                return;
              }
              await refreshInventory();
              pushToast(
                "info",
                `Relist Counter Updated (${relistCount}×)`,
                "Saved to item history."
              );
            }}
            onToggleStaleExempt={async ({ itemId, exempt }) => {
              const res = await fetch("/api/inventory", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  action: "set_stale_exempt",
                  itemId,
                  exempt,
                }),
              });
              const payload = (await res.json()) as { error?: string };
              if (!res.ok) {
                pushToast(
                  "error",
                  "Could Not Update Stale Radar Protection",
                  payload.error || "Unknown error"
                );
                return;
              }
              await refreshInventory();
              pushToast(
                "success",
                exempt
                  ? "Protected from Stale Radar"
                  : "Restored to Stale Radar",
                exempt
                  ? "Removed from Stale Radar Flagged and locked against accidental End & Sell Similar."
                  : "This listing will be evaluated by Stale Radar again."
              );
            }}
            onPriceWatcherAction={async ({ itemId, sku, mode, stage }) => {
              const res = await fetch("/api/inventory", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  action: "price_watcher_action",
                  itemId,
                  mode,
                  stage,
                }),
              });
              const payload = (await res.json()) as { error?: string };
              if (!res.ok) {
                pushToast(
                  "error",
                  "Price Watcher Update Failed",
                  payload.error || "Unknown error"
                );
                return;
              }
              await refreshInventory();
              if (mode === "keep") {
                pushToast(
                  "success",
                  `Keeping ${sku}`,
                  "Cleared from 90-day Delist & Donate review. View under 'Kept 90d+' anytime."
                );
              } else if (mode === "reopen") {
                pushToast(
                  "info",
                  `Re-opened 90d Decision · ${sku}`,
                  "Moved back into the 90-day Price Watcher review queue."
                );
              } else {
                pushToast(
                  "info",
                  `Skipped ${stage}d Drop · ${sku}`,
                  "Price kept as-is until the next age milestone."
                );
              }
            }}
            />
          </div>
        ) : activeTab === "extension" ? (
          <ExtensionQueuePanel
            jobs={data.extensionJobs}
            recentJobs={data.recentJobs}
            activeItemIds={data.items.map((i) => i.item_id)}
            isLive={isLiveMode}
            onUpdateJobStatus={handleUpdateExtensionJob}
            onRefresh={refreshInventory}
            onDeleteJob={async (jobId: string) => {
              const res = await fetch(
                `/api/extension/jobs?id=${encodeURIComponent(jobId)}`,
                { method: "DELETE" }
              );
              if (!res.ok) {
                pushToast(
                  "error",
                  "Failed to Cancel Job",
                  "Could not remove queued job."
                );
                return;
              }
              await refreshInventory();
              pushToast(
                "info",
                "Extension Job Canceled",
                "Removed from queue."
              );
            }}
          />
        ) : activeTab === "bulk_buys" ? (
          <BulkBuysPanel
            bulkBuys={data.bulkBuys ?? []}
            activeItems={data.items}
            draftItems={data.draftItems}
            salesOrders={data.salesOrders}
            disposedItems={data.disposedItems ?? []}
            onRefresh={refreshInventory}
            onToast={(msg) => pushToast("info", "Bulk Buys", msg)}
            onSelectActiveItem={(row) => setDetailModalItemId(row.item_id)}
            onSelectOrder={(order) => setSelectedOrderIdForDetail(order.id)}
          />
        ) : activeTab === "sales" ? (
          <SalesLedgerPanel
            activeItems={data.items}
            draftItems={data.draftItems}
            bulkBuys={data.bulkBuys ?? []}
            salesOrders={data.salesOrders}
            recentJobs={data.recentJobs}
            isLiveMode={isLiveMode}
            isSyncingEbaySales={isSyncingEbaySales}
            onSyncEbaySales={handleSyncEbaySales}
            onRecordLocalFacebookSale={async (
              req: RecordLocalFacebookSaleRequest
            ) => {
              const res = await fetch("/api/sales", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(req),
              });
              const payload = (await res.json()) as RecordLocalFacebookSaleResponse & {
                error?: string;
              };
              if (!res.ok) {
                throw new Error(
                  payload.error || "Could not record local Facebook sale"
                );
              }
              await refreshInventory();
              pushToast(
                "success",
                payload.bulkBuyName
                  ? `Local FB Sale Logged · Synced to ${payload.bulkBuyName}`
                  : "Local FB Sale Logged & Synced",
                payload.message
              );
            }}
            onTriggerWebhookSale={handleTriggerWebhookSale}
            onTriggerInboundEmail={handleTriggerInboundEmail}
            onSelectOrder={(order) => setSelectedOrderIdForDetail(order.id)}
            onUpdateSalesOrder={async (req: SalesOrderUpdateRequest) => {
              const res = await fetch("/api/sales", {
                method: "PATCH",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(req),
              });
              const payload = (await res.json()) as {
                restocked?: boolean;
                error?: string;
              };
              if (!res.ok) {
                pushToast(
                  "error",
                  "Order Update Failed",
                  payload.error || "Unknown error"
                );
                return;
              }
              await refreshInventory();
              pushToast(
                "success",
                payload.restocked
                  ? "Return Logged & SKU Restocked"
                  : req.fulfillment_status === "shipped"
                    ? "Order Marked Shipped"
                    : "Order Status Updated",
                payload.restocked
                  ? "SKU returned to Active Inventory and COGS recovered for Schedule C."
                  : req.tracking_number
                    ? `Tracking #${req.tracking_number} saved.`
                    : "Sales ledger & fulfillment queue updated."
              );
            }}
          />
        ) : activeTab === "analytics" ? (
          <AnalyticsTaxPanel
            activeItems={data.items}
            draftItems={data.draftItems}
            disposedItems={data.disposedItems ?? []}
            salesOrders={data.salesOrders}
            expenses={data.expenses}
            onOpenItemDetail={(row) => setDetailModalItemId(row.item_id)}
            onSelectOrder={(order) => setSelectedOrderIdForDetail(order.id)}
            onSyncEbayLocations={() => handleSyncEbaySales(365)}
            isSyncingLocations={isSyncingEbaySales}
            onRestoreDisposed={async (itemId: string) => {
              const res = await fetch("/api/inventory", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ action: "restore_disposed", itemId }),
              });
              const payload = (await res.json()) as {
                message?: string;
                error?: string;
              };
              if (!res.ok) {
                pushToast(
                  "error",
                  "Restore Failed",
                  payload.error || "Could not restore item."
                );
                return;
              }
              await refreshInventory();
              pushToast(
                "success",
                "Restored to Draft Inventory",
                payload.message || "Item moved back to Drafts."
              );
            }}
            onAddExpense={async (input: {
              expense_date: string;
              category: ExpenseCategoryType;
              description: string;
              vendor: string | null;
              miles: number | null;
              mileage_rate: number | null;
              amount: number;
              payment_method: string | null;
              receipt_ref: string | null;
              notes: string | null;
            }) => {
              const res = await fetch("/api/expenses", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(input),
              });
              if (!res.ok) {
                pushToast("error", "Expense Save Failed", "Check your inputs.");
                return;
              }
              await refreshInventory();
              pushToast(
                "success",
                "Deductible Expense Logged",
                `${input.description} (-$${input.amount.toFixed(2)}) added to Schedule C.`
              );
            }}
            onDeleteExpense={async (expenseId: string) => {
              const res = await fetch(
                `/api/expenses?id=${encodeURIComponent(expenseId)}`,
                { method: "DELETE" }
              );
              if (res.ok) {
                await refreshInventory();
                pushToast("info", "Expense Removed", "Schedule C totals updated.");
              }
            }}
          />
        ) : (
          <BuildRoadmapPanel
            envReadiness={data.envReadiness}
            mode={data.mode}
          />
        )}
        </main>
      </div>

      <CrossListDrawer
        row={
          crossListState
            ? (data.items.find(
                (i) => i.item_id === crossListState.row.item_id
              ) ?? crossListState.row)
            : null
        }
        initialTarget={crossListState?.target ?? "etsy"}
        onClose={() => setCrossListState(null)}
        onPublishedEtsy={handleDrawerPublishedEtsy}
        onQueuedExtension={handleDrawerQueuedExtension}
        onPolicyBlockDetected={() => void refreshInventory()}
        onSetPolicyBlock={handleSetMarketplacePolicyBlock}
        onUnlinked={async (marketplace) => {
          await refreshInventory();
          pushToast(
            "info",
            `Unlinked from ${marketplace.charAt(0).toUpperCase() + marketplace.slice(1)}`,
            "Listing link removed. You can now queue it fresh."
          );
        }}
      />

      <ItemDetailModal
        row={
          detailModalItemId
            ? (data.items.find((i) => i.item_id === detailModalItemId) ?? null)
            : null
        }
        bulkBuys={data.bulkBuys ?? []}
        jobs={data.recentJobs}
        onClose={() => setDetailModalItemId(null)}
        onAssignToBulkBuy={handleAssignItemsToBulkBuy}
        onSetNotBulkBuy={handleSetNotBulkBuy}
        onChannelLinked={async (marketplace, message) => {
          await refreshInventory();
          pushToast(
            "success",
            `Linked ${marketplace.charAt(0).toUpperCase() + marketplace.slice(1)}`,
            message
          );
        }}
        onDeleteLocalOnly={async (itemId) => {
          const res = await fetch(
            `/api/inventory?id=${encodeURIComponent(itemId)}`,
            { method: "DELETE" }
          );
          const payload = (await res.json()) as {
            error?: string;
            archivedInstead?: boolean;
          };
          if (!res.ok) {
            pushToast(
              "error",
              "Failed to Remove Row",
              payload.error || "Could not remove local inventory row."
            );
            return;
          }
          await refreshInventory();
          pushToast(
            "info",
            payload.archivedInstead
              ? "Row Archived Locally"
              : "Row Removed from Command Center",
            "Removed from Command Center only — no eBay, Poshmark, or Mercari listings were touched."
          );
        }}
        onDispose={async (itemId, disposition) => {
          const res = await fetch("/api/inventory", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action: "dispose", itemId, disposition }),
          });
          const payload = (await res.json()) as {
            message?: string;
            error?: string;
          };
          if (!res.ok) {
            pushToast(
              "error",
              "Disposal Failed",
              payload.error || "Could not update item."
            );
            return;
          }
          await refreshInventory();
          pushToast(
            "success",
            disposition === "donated" ? "Item Marked Donated" : "Item Marked Discarded",
            payload.message || "Moved to Donated & Discarded Write-Off Ledger."
          );
        }}
        onSave={async (updates: ItemDetailUpdateRequest) => {
          const res = await fetch("/api/inventory", {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(updates),
          });
          const payload = (await res.json()) as {
            error?: string;
            skuConflict?: {
              itemId: string;
              sku: string;
              title: string;
              status: string;
              activeListingCount: number;
            };
            ebaySkuSync?: {
              attempted: boolean;
              synced: boolean;
              listingId?: string;
              sku?: string;
              liveEbaySku?: string | null;
              warning?: string;
            };
            ebayQtySync?: {
              attempted: boolean;
              synced: boolean;
              method?: "inventory_api" | "trading" | "error";
              listingId?: string;
              quantity?: number;
              liveEbayQuantity?: number | null;
              liveEbaySold?: number | null;
              warning?: string;
            };
            ebayPhotoSync?: {
              attempted: boolean;
              synced: boolean;
              photoCount?: number;
              imageUrls?: string[];
              listingId?: string;
              warning?: string;
            };
          };
          if (res.status === 409 && payload.skuConflict) {
            pushToast(
              "info",
              "SKU Already Assigned",
              payload.error ||
                `SKU "${payload.skuConflict.sku}" is already used by "${payload.skuConflict.title}".`
            );
            return { skuConflict: payload.skuConflict };
          }
          if (!res.ok) {
            pushToast(
              "error",
              "Failed to Save Item",
              payload.error || "Unknown error"
            );
            throw new Error(payload.error || "Failed to save item");
          }
          await refreshInventory();
          const syncedParts: string[] = [];
          const warnParts: string[] = [];
          if (payload.ebaySkuSync?.synced) {
            syncedParts.push(`SKU "${payload.ebaySkuSync.sku || updates.sku || ""}"`);
          } else if (payload.ebaySkuSync?.attempted && payload.ebaySkuSync.warning) {
            warnParts.push(`SKU: ${payload.ebaySkuSync.warning}`);
          }
          if (payload.ebayQtySync?.synced) {
            syncedParts.push(`Qty ${payload.ebayQtySync.quantity ?? updates.quantity_available ?? ""}`);
          } else if (payload.ebayQtySync?.attempted && payload.ebayQtySync.warning) {
            warnParts.push(`Qty: ${payload.ebayQtySync.warning}`);
          }
          if (payload.ebayPhotoSync?.synced) {
            syncedParts.push(`${payload.ebayPhotoSync.photoCount ?? 1} eBay Photos`);
          } else if (payload.ebayPhotoSync?.attempted && payload.ebayPhotoSync.warning) {
            warnParts.push(`Photos: ${payload.ebayPhotoSync.warning}`);
          }

          if (syncedParts.length > 0 && warnParts.length === 0) {
            const lid =
              payload.ebayPhotoSync?.listingId ||
              payload.ebayQtySync?.listingId ||
              payload.ebaySkuSync?.listingId ||
              "";
            pushToast(
              "success",
              `Verified on eBay · ${syncedParts.join(" + ")}`,
              `Updated and synced ${syncedParts.join(" and ")} from live eBay listing${lid ? ` #${lid}` : ""}.`
            );
          } else if (warnParts.length > 0) {
            pushToast(
              "info",
              `Saved ${updates.sku || "Item"} (${syncedParts.length > 0 ? `Synced ${syncedParts.join(", ")}` : "eBay unchanged"})`,
              warnParts.join(" · ")
            );
          } else {
            pushToast(
              "success",
              `Updated ${updates.sku || "Item"}`,
              "Sourcing, COGS, SKU, and tax details saved & profit recalculated."
            );
          }
          return {
            ebaySkuSync: payload.ebaySkuSync,
            ebayQtySync: payload.ebayQtySync,
            ebayPhotoSync: payload.ebayPhotoSync,
          };
        }}
      />

      <SalesOrderDetailModal
        order={
          selectedOrderIdForDetail
            ? (data.salesOrders.find((o) => o.id === selectedOrderIdForDetail) ??
              null)
            : null
        }
        bulkBuys={data.bulkBuys ?? []}
        jobs={data.recentJobs}
        onClose={() => setSelectedOrderIdForDetail(null)}
        onSaveCosts={async ({ orderId, cogs, shipping_cost }) => {
          const res = await fetch("/api/sales", {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ orderId, cogs, shipping_cost }),
          });
          const payload = (await res.json()) as { error?: string };
          if (!res.ok) {
            pushToast(
              "error",
              "Failed to Update Order Costs",
              payload.error || "Unknown error"
            );
            return;
          }
          await refreshInventory();
          pushToast(
            "success",
            "Order Costs Updated",
            "COGS, shipping cost, and net profit recalculated."
          );
        }}
        onSavePhoto={async ({ orderId, imageUrl }) => {
          const res = await fetch("/api/sales", {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ orderId, image_url: imageUrl }),
          });
          const payload = (await res.json()) as { error?: string };
          if (!res.ok) {
            pushToast(
              "error",
              "Failed to Update Sale Photo",
              payload.error || "Unknown error"
            );
            throw new Error(payload.error || "Failed to update sale photo");
          }
          await refreshInventory();
          pushToast(
            "success",
            imageUrl ? "Sale Photo Saved" : "Sale Photo Removed",
            "Updated across Sales Ledger, Bulk Buys, and Buyer Map."
          );
        }}
      />

      <DuplicateAuditModal
        open={duplicateAuditOpen}
        onClose={() => setDuplicateAuditOpen(false)}
        onMutated={refreshInventory}
        pushToast={pushToast}
      />

      <QuickAddItemModal
        isOpen={quickAddOpen}
        onClose={() => setQuickAddOpen(false)}
        onCreate={async (req: QuickAddItemRequest) => {
          const res = await fetch("/api/inventory", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(req),
          });
          const payload = (await res.json()) as {
            item?: { sku?: string };
            error?: string;
          };
          if (!res.ok) {
            pushToast(
              "error",
              "Quick-Add Failed",
              payload.error || "Unknown error"
            );
            throw new Error(payload.error || "Quick-Add failed");
          }
          await refreshInventory();
          pushToast(
            "success",
            req.initialStatus === "draft"
              ? `Added ${payload.item?.sku || "Item"} to Death Pile`
              : `Listed ${payload.item?.sku || "Item"} Active on eBay`,
            req.initialStatus === "draft"
              ? "Tracked in Unlisted Backlog & IRS Inventory Valuation."
              : "Now live in Newly Listed (0d) inventory."
          );
        }}
      />

      {toasts.length > 0 && (
        <div
          aria-live="polite"
          className="fixed bottom-4 right-4 z-50 flex flex-col gap-2 w-full max-w-sm pointer-events-none"
        >
          {toasts.map((toast) => (
            <div
              key={toast.id}
              className="pointer-events-auto bg-white border border-[#E4E4DD] rounded-xl shadow-lg p-3.5 flex items-start gap-2.5"
            >
              {toast.tone === "success" ? (
                <CheckCircle2 className="w-4 h-4 text-[#0F766E] shrink-0 mt-0.5" />
              ) : toast.tone === "error" ? (
                <AlertCircle className="w-4 h-4 text-[#B91C1C] shrink-0 mt-0.5" />
              ) : (
                <Info className="w-4 h-4 text-[#1D4ED8] shrink-0 mt-0.5" />
              )}
              <div className="flex-1 min-w-0">
                <p className="text-xs font-semibold text-[#14151A]">
                  {toast.title}
                </p>
                {toast.detail && (
                  <p className="text-[11px] text-[#5C606B] mt-0.5 leading-snug">
                    {toast.detail}
                  </p>
                )}
              </div>
              <button
                type="button"
                aria-label="Dismiss notification"
                onClick={() => dismissToast(toast.id)}
                className="text-[#8A8E99] hover:text-[#14151A] cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
