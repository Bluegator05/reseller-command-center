"use client";

import { useEffect, useMemo, useState } from "react";
import {
  BarChart3,
  Calendar,
  ChevronDown,
  ChevronRight,
  Download,
  Layers,
  Loader2,
  RefreshCw,
  Tag,
  TrendingUp,
} from "lucide-react";
import type { ListingAnalyticsRecord } from "@/app/api/analytics/listings/route";
import type {
  MarketplaceType,
  SalesOrderRecord,
  StaleRadarRow,
} from "@/lib/types";

interface ListingAnalyticsPanelProps {
  activeItems: StaleRadarRow[];
  salesOrders: SalesOrderRecord[];
}

type GroupByMode = "day" | "week" | "month" | "year";
type RangePreset = "today" | "7d" | "30d" | "90d" | "ytd" | "1y" | "all";
type StatusFilter = "all" | "active" | "sold";

const MARKETPLACES: MarketplaceType[] = [
  "ebay",
  "poshmark",
  "mercari",
  "depop",
  "etsy",
  "facebook",
];

const MARKETPLACE_META: Record<
  MarketplaceType,
  { label: string; short: string; color: string; pillCls: string }
> = {
  ebay: {
    label: "eBay",
    short: "eBay",
    color: "#EAB308",
    pillCls: "bg-[#FEF9C3] text-[#854D0E] border-[#FDE047]",
  },
  poshmark: {
    label: "Poshmark",
    short: "Posh",
    color: "#BE123C",
    pillCls: "bg-[#FEF2F2] text-[#9F1239] border-[#FECDD3]",
  },
  mercari: {
    label: "Mercari",
    short: "Merc",
    color: "#2563EB",
    pillCls: "bg-[#EFF6FF] text-[#1D4ED8] border-[#BFDBFE]",
  },
  depop: {
    label: "Depop",
    short: "Depop",
    color: "#EF4444",
    pillCls: "bg-[#FEF2F2] text-[#DC2626] border-[#FECACA]",
  },
  etsy: {
    label: "Etsy",
    short: "Etsy",
    color: "#EA580C",
    pillCls: "bg-[#FFF7ED] text-[#9A3412] border-[#FDBA74]",
  },
  facebook: {
    label: "Facebook",
    short: "FB",
    color: "#0F766E",
    pillCls: "bg-[#ECFDF5] text-[#0F766E] border-[#A7F3D0]",
  },
};

function fmtMoney(n: number): string {
  return `$${n.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function fmtMoneyCompact(n: number): string {
  if (n >= 10000) return `$${(n / 1000).toFixed(1)}k`;
  if (n >= 1000) return `$${(n / 1000).toFixed(2)}k`;
  return `$${Math.round(n)}`;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function localDateKey(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function bucketForDate(
  d: Date,
  mode: GroupByMode
): { key: string; label: string; shortLabel: string } {
  if (mode === "day") {
    const key = localDateKey(d);
    const label = d.toLocaleDateString("en-US", {
      month: "short",
      day: "numeric",
      year: "numeric",
    });
    const shortLabel = `${d.getMonth() + 1}/${d.getDate()}`;
    return { key, label, shortLabel };
  }
  if (mode === "week") {
    const start = new Date(d.getFullYear(), d.getMonth(), d.getDate() - d.getDay());
    const end = new Date(
      start.getFullYear(),
      start.getMonth(),
      start.getDate() + 6
    );
    const key = localDateKey(start);
    const label = `Week of ${start.toLocaleDateString("en-US", {
      month: "short",
      day: "numeric",
    })} – ${end.toLocaleDateString("en-US", {
      month: "short",
      day: "numeric",
      year: "numeric",
    })}`;
    const shortLabel = `${start.getMonth() + 1}/${start.getDate()}`;
    return { key, label, shortLabel };
  }
  if (mode === "month") {
    const key = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`;
    const label = d.toLocaleDateString("en-US", {
      month: "long",
      year: "numeric",
    });
    const shortLabel = d.toLocaleDateString("en-US", {
      month: "short",
      year: "2-digit",
    });
    return { key, label, shortLabel };
  }
  const key = String(d.getFullYear());
  return { key, label: key, shortLabel: key };
}

function buildFallbackRecords(
  activeItems: StaleRadarRow[],
  salesOrders: SalesOrderRecord[]
): ListingAnalyticsRecord[] {
  const out: ListingAnalyticsRecord[] = [];
  const seen = new Set<string>();

  for (const row of activeItems) {
    const listedAt = row.listed_at || row.acquired_at;
    if (listedAt) {
      const k = `${row.item_id}:${row.marketplace}`;
      if (!seen.has(k)) {
        seen.add(k);
        out.push({
          id: row.listing_id,
          itemId: row.item_id,
          sku: row.sku,
          title: row.title,
          marketplace: row.marketplace,
          listedPrice: row.listed_price,
          cogs: row.total_cost_basis,
          status: "active",
          listedAt,
          wasRelisted: row.relist_count > 0,
        });
      }
    }
    for (const cl of row.cross_listings || []) {
      const k = `${row.item_id}:${cl.marketplace}`;
      if (seen.has(k)) continue;
      seen.add(k);
      out.push({
        id: cl.listing_id,
        itemId: row.item_id,
        sku: row.sku,
        title: row.title,
        marketplace: cl.marketplace,
        listedPrice: cl.listed_price || row.listed_price,
        cogs: row.total_cost_basis,
        status: cl.status,
        listedAt: row.listed_at || row.acquired_at || new Date().toISOString(),
        wasRelisted: false,
      });
    }
  }

  for (const o of salesOrders) {
    const k = `${o.item_id}:${o.marketplace}`;
    if (seen.has(k)) continue;
    const listedAt = o.listed_at || o.acquired_at || o.sold_at;
    if (!listedAt) continue;
    seen.add(k);
    out.push({
      id: `sold-${o.id}`,
      itemId: o.item_id,
      sku: o.sku,
      title: o.title,
      marketplace: o.marketplace,
      listedPrice: o.gross_sale_price,
      cogs: (o.cogs || 0) + (o.prep_cost || 0),
      status: "sold",
      listedAt,
      wasRelisted: false,
    });
  }

  return out;
}

function downloadCsv(
  filename: string,
  header: string[],
  rows: Array<Array<string | number>>
) {
  const esc = (v: string | number) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const csv = [
    header.map(esc).join(","),
    ...rows.map((r) => r.map(esc).join(",")),
  ].join("\n");
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

interface PeriodBucket {
  key: string;
  label: string;
  shortLabel: string;
  totalCount: number;
  totalValue: number;
  uniqueItemIds: Set<string>;
  uniqueValueMap: Map<string, number>;
  byMarketplace: Record<MarketplaceType, { count: number; value: number }>;
  records: ListingAnalyticsRecord[];
}

export function ListingAnalyticsPanel({
  activeItems,
  salesOrders,
}: ListingAnalyticsPanelProps) {
  const [liveRecords, setLiveRecords] = useState<ListingAnalyticsRecord[] | null>(
    null
  );
  const [dataMode, setDataMode] = useState<"live" | "demo" | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [groupBy, setGroupBy] = useState<GroupByMode>("day");
  const [range, setRange] = useState<RangePreset>("30d");
  const [selectedMarketplace, setSelectedMarketplace] = useState<
    MarketplaceType | "all"
  >("all");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [chartMetric, setChartMetric] = useState<"count" | "value">("count");
  const [expandedPeriodKey, setExpandedPeriodKey] = useState<string | null>(null);
  const [hoveredBarKey, setHoveredBarKey] = useState<string | null>(null);

  const fetchListings = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/analytics/listings", { cache: "no-store" });
      const data = (await res.json()) as {
        mode?: "live" | "demo";
        records?: ListingAnalyticsRecord[];
        error?: string;
      };
      if (!res.ok) {
        throw new Error(data.error || "Could not load listing analytics");
      }
      setDataMode(data.mode || "demo");
      setLiveRecords(Array.isArray(data.records) ? data.records : []);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to load listing analytics"
      );
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    let cancelled = false;
    fetch("/api/analytics/listings", { cache: "no-store" })
      .then(async (res) => {
        const data = (await res.json()) as {
          mode?: "live" | "demo";
          records?: ListingAnalyticsRecord[];
          error?: string;
        };
        if (!res.ok) {
          throw new Error(data.error || "Could not load listing analytics");
        }
        return data;
      })
      .then((data) => {
        if (cancelled) return;
        setDataMode(data.mode || "demo");
        setLiveRecords(Array.isArray(data.records) ? data.records : []);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(
          err instanceof Error ? err.message : "Failed to load listing analytics"
        );
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const allRecords = useMemo(() => {
    if (dataMode === "live" && liveRecords) {
      return liveRecords;
    }
    return buildFallbackRecords(activeItems, salesOrders);
  }, [dataMode, liveRecords, activeItems, salesOrders]);

  // Auto-select sensible groupBy when user clicks a range preset
  const handleSelectRange = (nextRange: RangePreset) => {
    setRange(nextRange);
    setExpandedPeriodKey(null);
    if (nextRange === "today" || nextRange === "7d" || nextRange === "30d") {
      setGroupBy("day");
    } else if (nextRange === "90d") {
      setGroupBy("week");
    } else if (nextRange === "ytd" || nextRange === "1y") {
      setGroupBy("month");
    }
  };

  const analytics = useMemo(() => {
    const now = new Date();
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const todayStartMs = todayStart.getTime();
    const nowMs = now.getTime();

    let startMs = 0;
    if (range === "today") {
      startMs = todayStartMs;
    } else if (range === "7d") {
      startMs = todayStartMs - 6 * 86_400_000;
    } else if (range === "30d") {
      startMs = todayStartMs - 29 * 86_400_000;
    } else if (range === "90d") {
      startMs = todayStartMs - 89 * 86_400_000;
    } else if (range === "ytd") {
      startMs = new Date(now.getFullYear(), 0, 1).getTime();
    } else if (range === "1y") {
      startMs = new Date(
        now.getFullYear() - 1,
        now.getMonth(),
        now.getDate()
      ).getTime();
    } else {
      startMs = 0;
    }

    // First filter by date range & status (before marketplace filter, so marketplace cards stay visible)
    const inWindowRecords = allRecords.filter((rec) => {
      const ms = Date.parse(rec.listedAt);
      if (Number.isNaN(ms)) return false;
      if (startMs > 0 && ms < startMs) return false;
      if (statusFilter === "active" && rec.status !== "active") return false;
      if (statusFilter === "sold" && rec.status !== "sold") return false;
      return true;
    });

    // Marketplace summary across the date window (so user can compare all channels & click to filter)
    const marketplaceSummary = MARKETPLACES.map((mkt) => {
      const rows = inWindowRecords.filter((r) => r.marketplace === mkt);
      const count = rows.length;
      const totalValue = rows.reduce((sum, r) => sum + r.listedPrice, 0);
      const activeCount = rows.filter((r) => r.status === "active").length;
      const soldCount = rows.filter((r) => r.status === "sold").length;
      return {
        marketplace: mkt,
        ...MARKETPLACE_META[mkt],
        count,
        totalValue,
        avgPrice: count > 0 ? totalValue / count : 0,
        activeCount,
        soldCount,
        sharePct:
          inWindowRecords.length > 0
            ? (count / inWindowRecords.length) * 100
            : 0,
      };
    });

    // Apply marketplace filter for KPIs, chart, and table
    const filtered =
      selectedMarketplace === "all"
        ? inWindowRecords
        : inWindowRecords.filter((r) => r.marketplace === selectedMarketplace);

    const totalCount = filtered.length;
    const totalValue = filtered.reduce((sum, r) => sum + r.listedPrice, 0);
    const avgPrice = totalCount > 0 ? totalValue / totalCount : 0;

    // Unique SKUs (avoid double-counting inventory value when cross-listed to multiple channels)
    const uniqueItemPriceMap = new Map<string, number>();
    for (const r of filtered) {
      const existing = uniqueItemPriceMap.get(r.itemId);
      // Prefer eBay price or max listed price per unique item
      if (existing === undefined || r.marketplace === "ebay") {
        uniqueItemPriceMap.set(r.itemId, r.listedPrice);
      }
    }
    const uniqueSkuCount = uniqueItemPriceMap.size;
    const uniqueSkuValue = Array.from(uniqueItemPriceMap.values()).reduce(
      (sum, p) => sum + p,
      0
    );

    // Today's quick stats (always from allRecords filtered by marketplace/status)
    const todayRows = filtered.filter((r) => {
      const ms = Date.parse(r.listedAt);
      return !Number.isNaN(ms) && ms >= todayStartMs;
    });
    const todayCount = todayRows.length;
    const todayValue = todayRows.reduce((sum, r) => sum + r.listedPrice, 0);

    // Effective span days for pace calculation
    let earliestMs = startMs;
    if (earliestMs === 0) {
      earliestMs = filtered.reduce((min, r) => {
        const ms = Date.parse(r.listedAt);
        return !Number.isNaN(ms) && ms < min ? ms : min;
      }, todayStartMs);
    }
    const spanDays = Math.max(
      1,
      Math.ceil((nowMs - earliestMs) / 86_400_000)
    );
    const avgPerDay = totalCount / spanDays;
    const avgValuePerDay = totalValue / spanDays;

    // Build Period Buckets
    const emptyMktMap = (): Record<
      MarketplaceType,
      { count: number; value: number }
    > => ({
      ebay: { count: 0, value: 0 },
      poshmark: { count: 0, value: 0 },
      mercari: { count: 0, value: 0 },
      depop: { count: 0, value: 0 },
      etsy: { count: 0, value: 0 },
      facebook: { count: 0, value: 0 },
    });

    const bucketMap = new Map<string, PeriodBucket>();

    // Seed contiguous empty buckets for bounded ranges so charts never look jagged
    if (range !== "all") {
      const cursor = new Date(earliestMs);
      cursor.setHours(12, 0, 0, 0);
      const endCursor = new Date(nowMs);
      endCursor.setHours(12, 0, 0, 0);
      let safety = 0;
      while (cursor.getTime() <= endCursor.getTime() && safety < 400) {
        safety += 1;
        const bInfo = bucketForDate(cursor, groupBy);
        if (!bucketMap.has(bInfo.key)) {
          bucketMap.set(bInfo.key, {
            ...bInfo,
            totalCount: 0,
            totalValue: 0,
            uniqueItemIds: new Set(),
            uniqueValueMap: new Map(),
            byMarketplace: emptyMktMap(),
            records: [],
          });
        }
        if (groupBy === "day") {
          cursor.setDate(cursor.getDate() + 1);
        } else if (groupBy === "week") {
          cursor.setDate(cursor.getDate() + 7);
        } else if (groupBy === "month") {
          cursor.setMonth(cursor.getMonth() + 1);
        } else {
          cursor.setFullYear(cursor.getFullYear() + 1);
        }
      }
    }

    for (const rec of filtered) {
      const d = new Date(rec.listedAt);
      if (Number.isNaN(d.getTime())) continue;
      const bInfo = bucketForDate(d, groupBy);
      let bucket = bucketMap.get(bInfo.key);
      if (!bucket) {
        bucket = {
          ...bInfo,
          totalCount: 0,
          totalValue: 0,
          uniqueItemIds: new Set(),
          uniqueValueMap: new Map(),
          byMarketplace: emptyMktMap(),
          records: [],
        };
        bucketMap.set(bInfo.key, bucket);
      }
      bucket.totalCount += 1;
      bucket.totalValue += rec.listedPrice;
      bucket.uniqueItemIds.add(rec.itemId);
      if (
        !bucket.uniqueValueMap.has(rec.itemId) ||
        rec.marketplace === "ebay"
      ) {
        bucket.uniqueValueMap.set(rec.itemId, rec.listedPrice);
      }
      bucket.byMarketplace[rec.marketplace].count += 1;
      bucket.byMarketplace[rec.marketplace].value += rec.listedPrice;
      bucket.records.push(rec);
    }

    const chronologicalBuckets = [...bucketMap.values()].sort((a, b) =>
      a.key.localeCompare(b.key)
    );
    // For table: newest periods first, omitting zero-activity periods if there are many
    const tableBuckets = [...chronologicalBuckets]
      .reverse()
      .filter((b) => b.totalCount > 0 || chronologicalBuckets.length <= 14);

    // Limit chart bars to most recent 45 buckets for readability
    const chartBuckets = chronologicalBuckets.slice(-45);
    const chartMax = Math.max(
      1,
      ...chartBuckets.map((b) =>
        chartMetric === "count" ? b.totalCount : b.totalValue
      )
    );

    return {
      totalCount,
      totalValue,
      avgPrice,
      uniqueSkuCount,
      uniqueSkuValue,
      todayCount,
      todayValue,
      avgPerDay,
      avgValuePerDay,
      marketplaceSummary,
      chartBuckets,
      tableBuckets,
      chartMax,
    };
  }, [allRecords, range, groupBy, selectedMarketplace, statusFilter, chartMetric]);

  const handleExportCsv = () => {
    const header = [
      `Period (${groupBy})`,
      "Total Listings",
      "Unique SKUs",
      "Total Listed Value ($)",
      "Unique Inventory Value ($)",
      "Avg List Price ($)",
      "eBay #",
      "eBay $",
      "Poshmark #",
      "Poshmark $",
      "Mercari #",
      "Mercari $",
      "Depop #",
      "Depop $",
      "Etsy #",
      "Etsy $",
      "Facebook #",
      "Facebook $",
    ];
    const rows = analytics.tableBuckets.map((b) => {
      const uniqVal = Array.from(b.uniqueValueMap.values()).reduce(
        (s, v) => s + v,
        0
      );
      const avg = b.totalCount > 0 ? b.totalValue / b.totalCount : 0;
      return [
        b.label,
        b.totalCount,
        b.uniqueItemIds.size,
        b.totalValue.toFixed(2),
        uniqVal.toFixed(2),
        avg.toFixed(2),
        b.byMarketplace.ebay.count,
        b.byMarketplace.ebay.value.toFixed(2),
        b.byMarketplace.poshmark.count,
        b.byMarketplace.poshmark.value.toFixed(2),
        b.byMarketplace.mercari.count,
        b.byMarketplace.mercari.value.toFixed(2),
        b.byMarketplace.depop.count,
        b.byMarketplace.depop.value.toFixed(2),
        b.byMarketplace.etsy.count,
        b.byMarketplace.etsy.value.toFixed(2),
        b.byMarketplace.facebook.count,
        b.byMarketplace.facebook.value.toFixed(2),
      ];
    });
    downloadCsv(`listing-analytics-by-${groupBy}-${range}.csv`, header, rows);
  };

  const hoveredBucket = hoveredBarKey
    ? analytics.chartBuckets.find((b) => b.key === hoveredBarKey) || null
    : null;

  return (
    <div className="space-y-4">
      {/* Controls Bar */}
      <div className="bg-white border border-[#E2E5E8] rounded-xl p-3.5 sm:p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex items-center gap-2">
            <div className="w-8 h-8 rounded-lg bg-[#ECFDF5] border border-[#A7F3D0] text-[#0F766E] flex items-center justify-center shrink-0">
              <Layers className="w-4 h-4" />
            </div>
            <div>
              <h3 className="text-sm font-bold text-[#14151A]">
                Listing Analytics (Count, Dollar Value &amp; Marketplaces)
              </h3>
              <p className="text-[11px] text-[#5C606B]">
                Tracks every listing across all 6 marketplaces — including active &amp; already-sold listings
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* Group By: Day / Week / Month / Year */}
            <div className="inline-flex items-center p-0.5 rounded-lg bg-[#F1F1EC] border border-[#E4E4DD]">
              {(
                [
                  { k: "day", l: "Day" },
                  { k: "week", l: "Week" },
                  { k: "month", l: "Month" },
                  { k: "year", l: "Year" },
                ] as const
              ).map((g) => (
                <button
                  key={g.k}
                  type="button"
                  onClick={() => {
                    setGroupBy(g.k);
                    setExpandedPeriodKey(null);
                  }}
                  className={`px-2.5 py-1 rounded-md text-xs font-semibold transition cursor-pointer ${
                    groupBy === g.k
                      ? "bg-[#14151A] text-white shadow-xs"
                      : "text-[#5C606B] hover:text-[#14151A]"
                  }`}
                >
                  {g.l}
                </button>
              ))}
            </div>

            <button
              type="button"
              onClick={handleExportCsv}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-[#DDE2DF] bg-white hover:border-[#0F766E] text-xs font-semibold text-[#14151A] cursor-pointer"
            >
              <Download className="w-3.5 h-3.5 text-[#0F766E]" />
              CSV
            </button>

            <button
              type="button"
              disabled={loading}
              onClick={() => void fetchListings()}
              title="Refresh listing analytics from database"
              className="p-1.5 rounded-lg border border-[#DDE2DF] bg-white hover:border-[#0F766E] text-[#5C606B] hover:text-[#0F766E] cursor-pointer disabled:opacity-50"
            >
              <RefreshCw
                className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`}
              />
            </button>
          </div>
        </div>

        {/* Date Presets + Status + Marketplace Filter Pills */}
        <div className="flex flex-wrap items-center justify-between gap-2.5 pt-2.5 border-t border-[#F1F1EC]">
          <div className="flex flex-wrap items-center gap-1">
            <Calendar className="w-3.5 h-3.5 text-[#5C606B] mr-0.5" />
            {(
              [
                { k: "today", l: "Today" },
                { k: "7d", l: "7D" },
                { k: "30d", l: "30D" },
                { k: "90d", l: "90D" },
                { k: "ytd", l: "YTD" },
                { k: "1y", l: "1 Year" },
                { k: "all", l: "All Time" },
              ] as const
            ).map((p) => (
              <button
                key={p.k}
                type="button"
                onClick={() => handleSelectRange(p.k)}
                className={`px-2.5 py-1 rounded-md text-[11px] font-semibold border transition cursor-pointer ${
                  range === p.k
                    ? "bg-[#ECFDF5] border-[#0F766E] text-[#0F766E]"
                    : "bg-white border-[#E4E4DD] text-[#5C606B] hover:border-[#0F766E]"
                }`}
              >
                {p.l}
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <select
              aria-label="Filter by listing status"
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value as StatusFilter)}
              className="px-2.5 py-1 rounded-md border border-[#DDE2DF] bg-[#FAFBF9] text-[11px] font-semibold text-[#14151A] cursor-pointer"
            >
              <option value="all">All Listed (Active + Sold + Ended)</option>
              <option value="active">Active Listings Only</option>
              <option value="sold">Sold Listings Only</option>
            </select>

            <div className="flex flex-wrap items-center gap-1">
              <button
                type="button"
                onClick={() => setSelectedMarketplace("all")}
                className={`px-2 py-1 rounded-md text-[11px] font-semibold border transition cursor-pointer ${
                  selectedMarketplace === "all"
                    ? "bg-[#14151A] text-white border-[#14151A]"
                    : "bg-white text-[#5C606B] border-[#E4E4DD] hover:border-[#94A3B8]"
                }`}
              >
                All Channels
              </button>
              {MARKETPLACES.map((mkt) => {
                const meta = MARKETPLACE_META[mkt];
                const active = selectedMarketplace === mkt;
                return (
                  <button
                    key={mkt}
                    type="button"
                    onClick={() =>
                      setSelectedMarketplace((prev) => (prev === mkt ? "all" : mkt))
                    }
                    className={`inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-semibold border transition cursor-pointer ${
                      active
                        ? meta.pillCls
                        : "bg-white text-[#5C606B] border-[#E4E4DD] hover:border-[#94A3B8]"
                    }`}
                  >
                    <span
                      className="w-2 h-2 rounded-full"
                      style={{ backgroundColor: meta.color }}
                    />
                    {meta.short}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      </div>

      {error && (
        <div className="rounded-xl border border-[#FECACA] bg-[#FEF2F2] px-4 py-2.5 text-xs text-[#991B1B]">
          {error} — showing active &amp; sold snapshot fallback.
        </div>
      )}

      {loading && liveRecords === null ? (
        <div className="bg-white border border-[#E2E5E8] rounded-xl p-10 text-center space-y-2">
          <Loader2 className="w-6 h-6 animate-spin text-[#0F766E] mx-auto" />
          <p className="text-xs font-semibold text-[#14151A]">
            Loading complete listing history across all marketplaces…
          </p>
        </div>
      ) : (
        <>
          {/* Top 4 KPI Cards */}
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            <div className="bg-white border border-[#E2E5E8] rounded-xl p-4">
              <div className="flex items-center justify-between text-[11px] font-semibold text-[#5C606B]">
                <span>CHANNEL LISTINGS CREATED</span>
                <Layers className="w-3.5 h-3.5 text-[#0F766E]" />
              </div>
              <div className="mt-1.5 text-2xl font-bold font-mono text-[#14151A]">
                {analytics.totalCount.toLocaleString()}
              </div>
              <div className="mt-1 text-[11px] text-[#5C606B]">
                <strong className="font-mono text-[#14151A]">
                  {analytics.uniqueSkuCount.toLocaleString()}
                </strong>{" "}
                unique SKUs · Today:{" "}
                <strong className="font-mono text-[#0F766E]">
                  {analytics.todayCount}
                </strong>
              </div>
            </div>

            <div className="bg-white border border-[#E2E5E8] rounded-xl p-4">
              <div className="flex items-center justify-between text-[11px] font-semibold text-[#5C606B]">
                <span>TOTAL LISTED VALUE</span>
                <TrendingUp className="w-3.5 h-3.5 text-[#0F766E]" />
              </div>
              <div className="mt-1.5 text-2xl font-bold font-mono text-[#0F766E]">
                {fmtMoney(analytics.totalValue)}
              </div>
              <div className="mt-1 text-[11px] text-[#5C606B]">
                Unique SKU value:{" "}
                <strong className="font-mono text-[#14151A]">
                  {fmtMoney(analytics.uniqueSkuValue)}
                </strong>
              </div>
            </div>

            <div className="bg-white border border-[#E2E5E8] rounded-xl p-4">
              <div className="flex items-center justify-between text-[11px] font-semibold text-[#5C606B]">
                <span>AVG LIST PRICE</span>
                <Tag className="w-3.5 h-3.5 text-[#EA580C]" />
              </div>
              <div className="mt-1.5 text-2xl font-bold font-mono text-[#14151A]">
                {analytics.totalCount > 0 ? fmtMoney(analytics.avgPrice) : "—"}
              </div>
              <div className="mt-1 text-[11px] text-[#5C606B]">
                Today listed:{" "}
                <strong className="font-mono text-[#14151A]">
                  {fmtMoney(analytics.todayValue)}
                </strong>
              </div>
            </div>

            <div className="bg-white border border-[#E2E5E8] rounded-xl p-4">
              <div className="flex items-center justify-between text-[11px] font-semibold text-[#5C606B]">
                <span>LISTING VELOCITY</span>
                <BarChart3 className="w-3.5 h-3.5 text-[#2563EB]" />
              </div>
              <div className="mt-1.5 text-2xl font-bold font-mono text-[#14151A]">
                {analytics.avgPerDay.toFixed(1)}
                <span className="text-xs font-normal text-[#5C606B]"> / day</span>
              </div>
              <div className="mt-1 text-[11px] text-[#5C606B]">
                <strong className="font-mono text-[#0F766E]">
                  {fmtMoney(analytics.avgValuePerDay)}
                </strong>{" "}
                listed / day
              </div>
            </div>
          </div>

          {/* Marketplace Breakdown Strip */}
          <div className="bg-white border border-[#E2E5E8] rounded-xl p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h4 className="text-xs font-bold uppercase tracking-wide text-[#444B52]">
                Listings by Marketplace ({range.toUpperCase()})
              </h4>
              <span className="text-[11px] text-[#5C606B]">
                Click any marketplace card to filter the chart &amp; table below
              </span>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2.5">
              {analytics.marketplaceSummary.map((m) => {
                const isSelected = selectedMarketplace === m.marketplace;
                return (
                  <button
                    key={m.marketplace}
                    type="button"
                    onClick={() =>
                      setSelectedMarketplace((prev) =>
                        prev === m.marketplace ? "all" : m.marketplace
                      )
                    }
                    className={`text-left rounded-xl p-3 border transition cursor-pointer ${
                      isSelected
                        ? "border-[#14151A] bg-[#FAFBF9] ring-1 ring-[#14151A]"
                        : "border-[#E5E8E6] bg-white hover:border-[#94A3B8]"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-1">
                      <span className="inline-flex items-center gap-1.5 text-xs font-bold text-[#14151A]">
                        <span
                          className="w-2.5 h-2.5 rounded-full shrink-0"
                          style={{ backgroundColor: m.color }}
                        />
                        {m.label}
                      </span>
                      <span className="text-[10px] font-mono text-[#5C606B]">
                        {Math.round(m.sharePct)}%
                      </span>
                    </div>

                    <div className="mt-2 flex items-baseline justify-between gap-1">
                      <span className="text-lg font-bold font-mono text-[#14151A]">
                        {m.count}
                      </span>
                      <span className="text-xs font-mono font-bold text-[#0F766E]">
                        {fmtMoneyCompact(m.totalValue)}
                      </span>
                    </div>

                    <div className="mt-1.5 h-1.5 rounded-full bg-[#F1F5F9] overflow-hidden">
                      <div
                        className="h-full rounded-full transition-all"
                        style={{
                          width: `${Math.max(m.count > 0 ? 4 : 0, Math.min(100, m.sharePct))}%`,
                          backgroundColor: m.color,
                        }}
                      />
                    </div>

                    <div className="mt-1.5 flex items-center justify-between text-[10px] text-[#5C606B] font-mono">
                      <span>Avg {m.count > 0 ? `$${Math.round(m.avgPrice)}` : "—"}</span>
                      <span>
                        {m.activeCount}A · {m.soldCount}S
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Stacked Bar Chart (By Day / Week / Month / Year) */}
          <div className="bg-white border border-[#E2E5E8] rounded-xl p-4 sm:p-5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h4 className="text-sm font-bold text-[#14151A]">
                  {chartMetric === "count"
                    ? `Listings Created by ${groupBy.charAt(0).toUpperCase() + groupBy.slice(1)}`
                    : `Listed Dollar Value ($) by ${groupBy.charAt(0).toUpperCase() + groupBy.slice(1)}`}
                </h4>
                <p className="text-[11px] text-[#5C606B]">
                  Stacked by marketplace · Hover any bar for exact breakdown
                </p>
              </div>

              <div className="inline-flex items-center p-0.5 rounded-lg bg-[#F1F1EC] border border-[#E4E4DD]">
                <button
                  type="button"
                  onClick={() => setChartMetric("count")}
                  className={`px-2.5 py-1 rounded-md text-xs font-semibold cursor-pointer ${
                    chartMetric === "count"
                      ? "bg-white text-[#14151A] shadow-xs"
                      : "text-[#5C606B] hover:text-[#14151A]"
                  }`}
                >
                  Count (#)
                </button>
                <button
                  type="button"
                  onClick={() => setChartMetric("value")}
                  className={`px-2.5 py-1 rounded-md text-xs font-semibold cursor-pointer ${
                    chartMetric === "value"
                      ? "bg-white text-[#0F766E] shadow-xs"
                      : "text-[#5C606B] hover:text-[#14151A]"
                  }`}
                >
                  Listed Value ($)
                </button>
              </div>
            </div>

            {analytics.chartBuckets.length === 0 ? (
              <div className="py-12 text-center text-xs text-[#5C606B]">
                No listings found in this time window.
              </div>
            ) : (
              <div className="space-y-2">
                {/* Hover detail strip */}
                <div className="min-h-[28px] rounded-lg bg-[#FAFBF9] border border-[#ECEFE9] px-3 py-1.5 flex flex-wrap items-center justify-between gap-2 text-[11px]">
                  {hoveredBucket ? (
                    <>
                      <span className="font-bold text-[#14151A]">
                        {hoveredBucket.label}:{" "}
                        <span className="font-mono text-[#0F766E]">
                          {hoveredBucket.totalCount} listed ({fmtMoney(hoveredBucket.totalValue)})
                        </span>
                      </span>
                      <div className="flex flex-wrap items-center gap-2 font-mono">
                        {MARKETPLACES.filter(
                          (m) => hoveredBucket.byMarketplace[m].count > 0
                        ).map((m) => (
                          <span
                            key={m}
                            className="inline-flex items-center gap-1 text-[#444B52]"
                          >
                            <span
                              className="w-2 h-2 rounded-full"
                              style={{ backgroundColor: MARKETPLACE_META[m].color }}
                            />
                            {MARKETPLACE_META[m].short}:{" "}
                            <strong>{hoveredBucket.byMarketplace[m].count}</strong> (
                            {fmtMoneyCompact(hoveredBucket.byMarketplace[m].value)})
                          </span>
                        ))}
                      </div>
                    </>
                  ) : (
                    <span className="text-[#5C606B]">
                      Hover any bar to inspect exact count, dollar value, and marketplace split
                    </span>
                  )}
                </div>

                {/* Responsive Stacked Bar Chart */}
                <div className="w-full overflow-x-auto">
                  <div className="min-w-[560px] pt-2">
                    <div className="h-52 flex items-end gap-1 border-b border-[#E5E8E6] pb-1 px-1">
                      {analytics.chartBuckets.map((b) => {
                        const metricTotal =
                          chartMetric === "count" ? b.totalCount : b.totalValue;
                        const totalHeightPct =
                          metricTotal > 0
                            ? Math.max(
                                3,
                                (metricTotal / analytics.chartMax) * 100
                              )
                            : 0;
                        const isHovered = hoveredBarKey === b.key;

                        return (
                          <div
                            key={b.key}
                            onMouseEnter={() => setHoveredBarKey(b.key)}
                            onMouseLeave={() => setHoveredBarKey(null)}
                            onClick={() =>
                              setExpandedPeriodKey((prev) =>
                                prev === b.key ? null : b.key
                              )
                            }
                            className="flex-1 h-full flex flex-col justify-end items-center group cursor-pointer"
                            title={`${b.label}: ${b.totalCount} listed (${fmtMoney(b.totalValue)})`}
                          >
                            {metricTotal > 0 && analytics.chartBuckets.length <= 20 && (
                              <span className="text-[9px] font-mono font-semibold text-[#5C606B] mb-0.5 truncate max-w-full">
                                {chartMetric === "count"
                                  ? b.totalCount
                                  : fmtMoneyCompact(b.totalValue)}
                              </span>
                            )}
                            <div
                              className={`w-full max-w-[34px] rounded-t-md overflow-hidden flex flex-col-reverse transition-all ${
                                isHovered
                                  ? "ring-2 ring-[#14151A] brightness-95"
                                  : ""
                              }`}
                              style={{
                                height: `${totalHeightPct}%`,
                                minHeight: metricTotal > 0 ? "4px" : "0px",
                              }}
                            >
                              {MARKETPLACES.map((mkt) => {
                                const segVal =
                                  chartMetric === "count"
                                    ? b.byMarketplace[mkt].count
                                    : b.byMarketplace[mkt].value;
                                if (segVal <= 0 || metricTotal <= 0) return null;
                                const segPct = (segVal / metricTotal) * 100;
                                return (
                                  <div
                                    key={mkt}
                                    style={{
                                      height: `${segPct}%`,
                                      backgroundColor: MARKETPLACE_META[mkt].color,
                                    }}
                                  />
                                );
                              })}
                            </div>
                          </div>
                        );
                      })}
                    </div>

                    {/* X-axis labels */}
                    <div className="flex items-center gap-1 pt-1.5 px-1">
                      {analytics.chartBuckets.map((b, idx) => {
                        const showEvery =
                          analytics.chartBuckets.length > 24
                            ? 4
                            : analytics.chartBuckets.length > 14
                              ? 2
                              : 1;
                        const show =
                          idx === 0 ||
                          idx === analytics.chartBuckets.length - 1 ||
                          idx % showEvery === 0;
                        return (
                          <div
                            key={b.key}
                            className="flex-1 text-center text-[9px] font-mono text-[#5C606B] truncate"
                          >
                            {show ? b.shortLabel : ""}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* Period-by-Period Breakdown Table */}
          <div className="bg-white border border-[#E2E5E8] rounded-xl overflow-hidden">
            <div className="px-4 py-3 border-b border-[#ECEFE9] bg-[#FAFBF9] flex flex-wrap items-center justify-between gap-2">
              <h4 className="text-xs font-bold uppercase tracking-wide text-[#444B52]">
                Breakdown by {groupBy.charAt(0).toUpperCase() + groupBy.slice(1)}{" "}
                ({analytics.tableBuckets.length} period
                {analytics.tableBuckets.length === 1 ? "" : "s"})
              </h4>
              <span className="text-[11px] text-[#5C606B]">
                Click any row to view the exact items listed in that {groupBy}
              </span>
            </div>

            {analytics.tableBuckets.length === 0 ? (
              <div className="p-8 text-center text-xs text-[#5C606B]">
                No listing records matched the current filters.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-[#ECEFE9] bg-[#FAFBF9] text-[10px] font-bold uppercase tracking-wide text-[#5C606B]">
                      <th className="py-2.5 pl-4 pr-2">Period</th>
                      <th className="py-2.5 px-2 text-right">Listed #</th>
                      <th className="py-2.5 px-2 text-right">Unique SKUs</th>
                      <th className="py-2.5 px-2 text-right">Total Value</th>
                      <th className="py-2.5 px-2 text-right">Avg $</th>
                      {MARKETPLACES.map((mkt) => (
                        <th key={mkt} className="py-2.5 px-2 text-right">
                          <span className="inline-flex items-center gap-1 justify-end">
                            <span
                              className="w-2 h-2 rounded-full"
                              style={{ backgroundColor: MARKETPLACE_META[mkt].color }}
                            />
                            {MARKETPLACE_META[mkt].short}
                          </span>
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#F1F1EC]">
                    {analytics.tableBuckets.map((b) => {
                      const isExpanded = expandedPeriodKey === b.key;
                      const avg =
                        b.totalCount > 0 ? b.totalValue / b.totalCount : 0;
                      return (
                        <tr
                          key={b.key}
                          onClick={() =>
                            setExpandedPeriodKey((prev) =>
                              prev === b.key ? null : b.key
                            )
                          }
                          className={`hover:bg-[#FAFBF9] transition cursor-pointer ${
                            isExpanded ? "bg-[#F0FDF4]/60" : ""
                          }`}
                        >
                          <td className="py-2.5 pl-4 pr-2 font-semibold text-[#14151A] whitespace-nowrap">
                            <span className="inline-flex items-center gap-1.5">
                              {isExpanded ? (
                                <ChevronDown className="w-3.5 h-3.5 text-[#0F766E]" />
                              ) : (
                                <ChevronRight className="w-3.5 h-3.5 text-[#94A3B8]" />
                              )}
                              {b.label}
                            </span>
                          </td>
                          <td className="py-2.5 px-2 text-right font-mono font-bold text-[#14151A]">
                            {b.totalCount}
                          </td>
                          <td className="py-2.5 px-2 text-right font-mono text-[#5C606B]">
                            {b.uniqueItemIds.size}
                          </td>
                          <td className="py-2.5 px-2 text-right font-mono font-bold text-[#0F766E]">
                            {fmtMoney(b.totalValue)}
                          </td>
                          <td className="py-2.5 px-2 text-right font-mono text-[#5C606B]">
                            {b.totalCount > 0 ? fmtMoney(avg) : "—"}
                          </td>
                          {MARKETPLACES.map((mkt) => {
                            const cell = b.byMarketplace[mkt];
                            return (
                              <td
                                key={mkt}
                                className="py-2.5 px-2 text-right font-mono whitespace-nowrap"
                              >
                                {cell.count > 0 ? (
                                  <span className="text-[#14151A]">
                                    <strong>{cell.count}</strong>{" "}
                                    <span className="text-[10px] text-[#5C606B]">
                                      ({fmtMoneyCompact(cell.value)})
                                    </span>
                                  </span>
                                ) : (
                                  <span className="text-[#CBD5E1]">—</span>
                                )}
                              </td>
                            );
                          })}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}

            {/* Expanded Period Drill-Down Drawer */}
            {expandedPeriodKey && (() => {
              const bucket = analytics.tableBuckets.find(
                (b) => b.key === expandedPeriodKey
              );
              if (!bucket || bucket.records.length === 0) return null;
              return (
                <div className="border-t-2 border-[#0F766E] bg-[#FAFBF9] p-4 space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="text-xs font-bold text-[#14151A]">
                      Items Listed in {bucket.label} ({bucket.records.length}{" "}
                      listings · {fmtMoney(bucket.totalValue)})
                    </div>
                    <button
                      type="button"
                      onClick={() => setExpandedPeriodKey(null)}
                      className="text-[11px] font-semibold text-[#5C606B] hover:text-[#14151A] cursor-pointer"
                    >
                      Close
                    </button>
                  </div>
                  <div className="max-h-72 overflow-y-auto divide-y divide-[#ECEFE9] rounded-lg border border-[#E4E4DD] bg-white">
                    {bucket.records.slice(0, 150).map((rec) => {
                      const meta = MARKETPLACE_META[rec.marketplace];
                      return (
                        <div
                          key={rec.id}
                          className="px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-xs"
                        >
                          <div className="flex items-center gap-2 min-w-0 flex-1">
                            <span
                              className={`px-1.5 py-0.5 rounded text-[10px] font-bold border shrink-0 ${meta.pillCls}`}
                            >
                              {meta.label}
                            </span>
                            <span className="font-mono text-[11px] text-[#5C606B] shrink-0">
                              {rec.sku}
                            </span>
                            <span className="font-medium text-[#14151A] truncate">
                              {rec.title}
                            </span>
                          </div>
                          <div className="flex items-center gap-2 shrink-0 font-mono">
                            <span
                              className={`px-1.5 py-0.5 rounded text-[10px] font-semibold uppercase ${
                                rec.status === "sold"
                                  ? "bg-[#ECFDF5] text-[#065F46]"
                                  : rec.status === "active"
                                    ? "bg-[#EFF6FF] text-[#1D4ED8]"
                                    : "bg-[#F3F4F6] text-[#6B7280]"
                              }`}
                            >
                              {rec.status}
                            </span>
                            <span className="font-bold text-[#0F766E]">
                              {fmtMoney(rec.listedPrice)}
                            </span>
                          </div>
                        </div>
                      );
                    })}
                    {bucket.records.length > 150 && (
                      <div className="px-3 py-2 text-[11px] text-[#5C606B] text-center">
                        Showing first 150 of {bucket.records.length} listings — click CSV above for full export.
                      </div>
                    )}
                  </div>
                </div>
              );
            })()}
          </div>
        </>
      )}
    </div>
  );
}
