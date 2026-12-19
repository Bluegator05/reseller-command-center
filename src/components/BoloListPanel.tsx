"use client";

import { useEffect, useMemo, useState } from "react";
import {
  Award,
  Flame,
  MapPin,
  Package,
  Pin,
  Search,
  Sparkles,
  Tag,
  TrendingUp,
  Trophy,
  X,
  Zap,
} from "lucide-react";
import type { MarketplaceType, SalesOrderRecord } from "@/lib/types";

interface BoloListPanelProps {
  salesOrders: SalesOrderRecord[];
  onSelectOrder: (order: SalesOrderRecord) => void;
}

type BoloView = "items" | "brands";
type BoloSort =
  | "score"
  | "profit"
  | "speed"
  | "roi"
  | "shipping"
  | "max_buy";
type BuyTargetMode = "3x" | "2x" | "profit20";

interface ScoredBoloItem {
  order: SalesOrderRecord;
  brand: string | null;
  netProfit: number;
  gross: number;
  fees: number;
  shipping: number;
  costBasis: number;
  netBeforeCogs: number;
  roiPct: number | null;
  marginPct: number;
  daysToSell: number | null;
  shipEaseLabel: "Local Pickup" | "Easy" | "Light" | "Medium" | "Heavy" | "Buyer Paid";
  shipScore: number;
  profitScore: number;
  roiScore: number;
  speedScore: number;
  repeatBonus: number;
  repeatCount: number;
  score: number;
  maxBuyPrice: number;
}

interface ScoredBoloBrand {
  brandKey: string;
  brandLabel: string;
  unitsSold: number;
  totalNetProfit: number;
  avgNetProfit: number;
  avgGross: number;
  avgDaysToSell: number | null;
  avgScore: number;
  avgMaxBuy: number;
  topMarketplace: MarketplaceType;
  bestOrder: SalesOrderRecord;
  sampleImage: string | null;
}

const PINNED_ITEMS_KEY = "rcc_bolo_pinned_items_v1";
const PINNED_BRANDS_KEY = "rcc_bolo_pinned_brands_v1";

const MARKETPLACE_LABELS: Record<MarketplaceType, string> = {
  ebay: "eBay",
  poshmark: "Poshmark",
  mercari: "Mercari",
  depop: "Depop",
  etsy: "Etsy",
  facebook: "Facebook",
};

const MARKETPLACE_BADGE: Record<MarketplaceType, string> = {
  ebay: "bg-blue-50 text-blue-700 border-blue-200",
  poshmark: "bg-rose-50 text-rose-700 border-rose-200",
  mercari: "bg-indigo-50 text-indigo-700 border-indigo-200",
  depop: "bg-red-50 text-red-700 border-red-200",
  etsy: "bg-orange-50 text-orange-700 border-orange-200",
  facebook: "bg-sky-50 text-sky-700 border-sky-200",
};

const GENERIC_BRAND_IGNORE = new Set([
  "",
  "unbranded",
  "unknown",
  "n/a",
  "na",
  "none",
  "generic",
  "does not apply",
  "no brand",
  "vintage",
  "handmade",
  "other",
]);

function fmtMoney(val: number): string {
  const n = Number.isFinite(val) ? val : 0;
  return `$${n.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function normalizeTitleSignature(title: string): string {
  return title
    .toLowerCase()
    .replace(/\b(?:size|sz|mens|men's|womens|women's|nwt|nwot|euc|new|used|pre-owned|vintage|lot|bundle|xs|sm|md|lg|xl|xxl|2xl|3xl)\b/g, " ")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .split(" ")
    .slice(0, 4)
    .join(" ");
}

function inferBrandFromOrder(order: SalesOrderRecord): string | null {
  const explicit = (order.brand || "").trim();
  if (explicit && !GENERIC_BRAND_IGNORE.has(explicit.toLowerCase())) {
    return explicit;
  }
  // Fallback: extract clean leading 1-word brand if title starts with a clear brand-like token
  const title = (order.title || "").trim();
  const firstToken = title.split(/\s+/)[0]?.replace(/[^a-zA-Z0-9&'-]/g, "") || "";
  if (
    firstToken.length >= 3 &&
    !/^(the|new|lot|set|vintage|retro|mens|womens|kids|boys|girls|large|medium|small|bundle|antique|pair)$/i.test(
      firstToken
    ) &&
    !/^\d+$/.test(firstToken)
  ) {
    return firstToken;
  }
  return null;
}

function computeDaysToSell(order: SalesOrderRecord): number | null {
  const soldMs = Date.parse(order.sold_at || "");
  if (!Number.isFinite(soldMs)) return null;
  const startStr = order.listed_at || order.acquired_at || null;
  if (!startStr) return null;
  const startMs = Date.parse(startStr);
  if (!Number.isFinite(startMs)) return null;
  const diffDays = Math.round((soldMs - startMs) / (1000 * 60 * 60 * 24));
  if (diffDays < 0 || diffDays > 2000) return null;
  return diffDays;
}

function computeMaxBuy(netBeforeCogs: number, mode: BuyTargetMode): number {
  if (netBeforeCogs <= 0) return 0;
  if (mode === "3x") return Math.max(0, netBeforeCogs / 3);
  if (mode === "2x") return Math.max(0, netBeforeCogs / 2);
  return Math.max(0, netBeforeCogs - 20);
}

function scoreTone(score: number): string {
  if (score >= 80) return "bg-[#ECFDF5] text-[#047857] border-[#A7F3D0]";
  if (score >= 65) return "bg-teal-50 text-teal-800 border-teal-200";
  if (score >= 50) return "bg-amber-50 text-amber-800 border-amber-200";
  return "bg-slate-100 text-slate-700 border-slate-200";
}

export function BoloListPanel({
  salesOrders,
  onSelectOrder,
}: BoloListPanelProps) {
  const [view, setView] = useState<BoloView>("items");
  const [topLimit, setTopLimit] = useState<20 | 50>(20);
  const [sortBy, setSortBy] = useState<BoloSort>("score");
  const [buyTarget, setBuyTarget] = useState<BuyTargetMode>("3x");
  const [marketplaceFilter, setMarketplaceFilter] = useState<
    MarketplaceType | "all"
  >("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [pinnedOnly, setPinnedOnly] = useState(false);
  const [selectedBrandFilter, setSelectedBrandFilter] = useState<string | null>(
    null
  );
  const [pinnedItemIds, setPinnedItemIds] = useState<string[]>(() => {
    if (typeof window === "undefined") return [];
    try {
      const raw = window.localStorage.getItem(PINNED_ITEMS_KEY);
      const parsed = raw ? (JSON.parse(raw) as unknown) : [];
      return Array.isArray(parsed)
        ? parsed.filter((id): id is string => typeof id === "string")
        : [];
    } catch {
      return [];
    }
  });
  const [pinnedBrandKeys, setPinnedBrandKeys] = useState<string[]>(() => {
    if (typeof window === "undefined") return [];
    try {
      const raw = window.localStorage.getItem(PINNED_BRANDS_KEY);
      const parsed = raw ? (JSON.parse(raw) as unknown) : [];
      return Array.isArray(parsed)
        ? parsed.filter((id): id is string => typeof id === "string")
        : [];
    } catch {
      return [];
    }
  });

  useEffect(() => {
    try {
      window.localStorage.setItem(
        PINNED_ITEMS_KEY,
        JSON.stringify(pinnedItemIds)
      );
    } catch {
      // ignore storage quota errors
    }
  }, [pinnedItemIds]);

  useEffect(() => {
    try {
      window.localStorage.setItem(
        PINNED_BRANDS_KEY,
        JSON.stringify(pinnedBrandKeys)
      );
    } catch {
      // ignore storage quota errors
    }
  }, [pinnedBrandKeys]);

  const pinnedItemSet = useMemo(() => new Set(pinnedItemIds), [pinnedItemIds]);
  const pinnedBrandSet = useMemo(
    () => new Set(pinnedBrandKeys),
    [pinnedBrandKeys]
  );

  const togglePinItem = (orderId: string) => {
    setPinnedItemIds((prev) =>
      prev.includes(orderId)
        ? prev.filter((id) => id !== orderId)
        : [orderId, ...prev]
    );
  };

  const togglePinBrand = (brandKey: string) => {
    setPinnedBrandKeys((prev) =>
      prev.includes(brandKey)
        ? prev.filter((k) => k !== brandKey)
        : [brandKey, ...prev]
    );
  };

  // 1. Score every eligible completed/non-returned sale across all-time history
  const allScoredItems = useMemo<ScoredBoloItem[]>(() => {
    const eligible = salesOrders.filter((o) => {
      if (o.fulfillment_status === "returned" || o.fulfillment_status === "unpaid") {
        return false;
      }
      const gross = Number(o.gross_sale_price || 0);
      const refund = Number(o.refund_amount || 0);
      if (gross <= 0 || refund >= gross) return false;
      const net = Number(o.net_profit || 0);
      if (net <= 0) return false;
      return true;
    });

    // Count repeats by normalized title signature & by brand
    const titleSigCounts = new Map<string, number>();
    const brandCounts = new Map<string, number>();
    for (const o of eligible) {
      const sig = normalizeTitleSignature(o.title || "");
      if (sig.length >= 5) {
        titleSigCounts.set(sig, (titleSigCounts.get(sig) ?? 0) + (o.quantity || 1));
      }
      const b = inferBrandFromOrder(o);
      if (b) {
        const bk = b.toLowerCase();
        brandCounts.set(bk, (brandCounts.get(bk) ?? 0) + (o.quantity || 1));
      }
    }

    return eligible.map((order) => {
      const gross = Math.max(0, Number(order.gross_sale_price || 0));
      const fees = Math.max(0, Number(order.marketplace_fees || 0)) + Math.max(0, Number(order.ad_fee || 0));
      const shipping = Math.max(0, Number(order.shipping_cost || 0));
      const refund = Math.max(0, Number(order.refund_amount || 0));
      const costBasis = Math.max(0, Number(order.cogs || 0)) + Math.max(0, Number(order.prep_cost || 0));
      const netProfit = Number(order.net_profit || 0);
      const netBeforeCogs = Math.max(0, gross - fees - shipping - refund);
      const marginPct = gross > 0 ? (netProfit / gross) * 100 : 0;
      const roiPct = costBasis > 0 ? (netProfit / costBasis) * 100 : null;
      const daysToSell = computeDaysToSell(order);
      const brand = inferBrandFromOrder(order);

      // Profit score (0-35 pts): $75+ net profit = full 35
      const profitScore = Math.min(35, Math.round((netProfit / 75) * 35));

      // ROI / Margin score (0-25 pts)
      const roiScore =
        roiPct !== null
          ? Math.min(25, Math.round((roiPct / 400) * 25))
          : Math.min(20, Math.round((marginPct / 80) * 20));

      // Sell-through speed score (0-25 pts)
      let speedScore = 12; // neutral if no list/acquire date recorded
      if (daysToSell !== null) {
        if (daysToSell <= 3) speedScore = 25;
        else if (daysToSell <= 7) speedScore = 22;
        else if (daysToSell <= 14) speedScore = 18;
        else if (daysToSell <= 30) speedScore = 14;
        else if (daysToSell <= 60) speedScore = 9;
        else if (daysToSell <= 120) speedScore = 5;
        else speedScore = 2;
      }

      // Shipping ease score (0-15 pts)
      const oz =
        typeof order.weight_oz === "number" && order.weight_oz > 0
          ? order.weight_oz
          : null;
      let shipScore = 11;
      let shipEaseLabel:
        | "Local Pickup"
        | "Easy"
        | "Light"
        | "Medium"
        | "Heavy"
        | "Buyer Paid" = "Buyer Paid";
      if (order.marketplace === "facebook" && shipping === 0) {
        shipScore = 15;
        shipEaseLabel = "Local Pickup";
      } else if (oz !== null) {
        if (oz <= 16) {
          shipScore = 15;
          shipEaseLabel = "Easy";
        } else if (oz <= 32) {
          shipScore = 12;
          shipEaseLabel = "Light";
        } else if (oz <= 64) {
          shipScore = 8;
          shipEaseLabel = "Medium";
        } else {
          shipScore = 4;
          shipEaseLabel = "Heavy";
        }
      } else if (shipping > 0) {
        if (shipping <= 7) {
          shipScore = 15;
          shipEaseLabel = "Easy";
        } else if (shipping <= 11) {
          shipScore = 12;
          shipEaseLabel = "Light";
        } else if (shipping <= 16) {
          shipScore = 8;
          shipEaseLabel = "Medium";
        } else {
          shipScore = 4;
          shipEaseLabel = "Heavy";
        }
      } else {
        // Non-FB order with $0 seller shipping (buyer-paid label) and no recorded weight
        shipScore = 11;
        shipEaseLabel = "Buyer Paid";
      }

      const sig = normalizeTitleSignature(order.title || "");
      const titleRepeats = sig.length >= 5 ? titleSigCounts.get(sig) ?? 1 : 1;
      const brandRepeats = brand ? brandCounts.get(brand.toLowerCase()) ?? 1 : 1;
      const repeatCount = Math.max(titleRepeats, brandRepeats);
      const repeatBonus = titleRepeats >= 2 ? 5 : brandRepeats >= 3 ? 3 : 0;

      const score = Math.min(
        100,
        profitScore + roiScore + speedScore + shipScore + repeatBonus
      );
      const maxBuyPrice = computeMaxBuy(netBeforeCogs, buyTarget);

      return {
        order,
        brand,
        netProfit,
        gross,
        fees,
        shipping,
        costBasis,
        netBeforeCogs,
        roiPct,
        marginPct,
        daysToSell,
        shipEaseLabel,
        shipScore,
        profitScore,
        roiScore,
        speedScore,
        repeatBonus,
        repeatCount,
        score,
        maxBuyPrice,
      };
    });
  }, [salesOrders, buyTarget]);

  // 2. Filtered & sorted Top Items (Top 20 or Top 50)
  const rankedItems = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const filtered = allScoredItems.filter((item) => {
      if (
        marketplaceFilter !== "all" &&
        item.order.marketplace !== marketplaceFilter
      ) {
        return false;
      }
      if (selectedBrandFilter) {
        if ((item.brand || "").toLowerCase() !== selectedBrandFilter.toLowerCase()) {
          return false;
        }
      }
      if (pinnedOnly && !pinnedItemSet.has(item.order.id)) {
        return false;
      }
      if (q) {
        const hay = `${item.order.title} ${item.brand || ""} ${item.order.sku} ${item.order.source_location || ""} ${item.order.category_hint || ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    const sorted = [...filtered].sort((a, b) => {
      // Keep pinned items floated to the top when viewing default BOLO Score
      if (sortBy === "score") {
        const aPin = pinnedItemSet.has(a.order.id) ? 1 : 0;
        const bPin = pinnedItemSet.has(b.order.id) ? 1 : 0;
        if (aPin !== bPin) return bPin - aPin;
        if (b.score !== a.score) return b.score - a.score;
        return b.netProfit - a.netProfit;
      }
      if (sortBy === "profit") return b.netProfit - a.netProfit;
      if (sortBy === "speed") {
        const aDays = a.daysToSell ?? 9999;
        const bDays = b.daysToSell ?? 9999;
        if (aDays !== bDays) return aDays - bDays;
        return b.netProfit - a.netProfit;
      }
      if (sortBy === "roi") {
        const aRoi = a.roiPct ?? a.marginPct;
        const bRoi = b.roiPct ?? b.marginPct;
        return bRoi - aRoi;
      }
      if (sortBy === "shipping") {
        if (b.shipScore !== a.shipScore) return b.shipScore - a.shipScore;
        return b.netProfit - a.netProfit;
      }
      if (sortBy === "max_buy") return b.maxBuyPrice - a.maxBuyPrice;
      return b.score - a.score;
    });

    return pinnedOnly ? sorted : sorted.slice(0, topLimit);
  }, [
    allScoredItems,
    marketplaceFilter,
    selectedBrandFilter,
    pinnedOnly,
    pinnedItemSet,
    searchQuery,
    sortBy,
    topLimit,
  ]);

  // 3. Aggregated Top Brands Leaderboard
  const rankedBrands = useMemo<ScoredBoloBrand[]>(() => {
    const q = searchQuery.trim().toLowerCase();
    const map = new Map<
      string,
      {
        brandLabel: string;
        items: ScoredBoloItem[];
        mktCounts: Map<MarketplaceType, number>;
      }
    >();

    for (const item of allScoredItems) {
      if (
        marketplaceFilter !== "all" &&
        item.order.marketplace !== marketplaceFilter
      ) {
        continue;
      }
      if (!item.brand) continue;
      const key = item.brand.toLowerCase();
      const existing = map.get(key);
      if (existing) {
        existing.items.push(item);
        existing.mktCounts.set(
          item.order.marketplace,
          (existing.mktCounts.get(item.order.marketplace) ?? 0) + 1
        );
      } else {
        const mktCounts = new Map<MarketplaceType, number>();
        mktCounts.set(item.order.marketplace, 1);
        map.set(key, {
          brandLabel: item.brand,
          items: [item],
          mktCounts,
        });
      }
    }

    let list: ScoredBoloBrand[] = Array.from(map.entries()).map(
      ([brandKey, entry]) => {
        const unitsSold = entry.items.reduce(
          (sum, x) => sum + Math.max(1, x.order.quantity || 1),
          0
        );
        const totalNetProfit = entry.items.reduce(
          (sum, x) => sum + x.netProfit,
          0
        );
        const avgNetProfit = totalNetProfit / entry.items.length;
        const avgGross =
          entry.items.reduce((sum, x) => sum + x.gross, 0) / entry.items.length;
        const withDays = entry.items.filter((x) => x.daysToSell !== null);
        const avgDaysToSell =
          withDays.length > 0
            ? Math.round(
                withDays.reduce((s, x) => s + (x.daysToSell || 0), 0) /
                  withDays.length
              )
            : null;
        const avgScore = Math.round(
          entry.items.reduce((sum, x) => sum + x.score, 0) / entry.items.length
        );
        const avgMaxBuy =
          entry.items.reduce((sum, x) => sum + x.maxBuyPrice, 0) /
          entry.items.length;

        let topMarketplace: MarketplaceType = "ebay";
        let topMktCount = -1;
        for (const [m, cnt] of entry.mktCounts.entries()) {
          if (cnt > topMktCount) {
            topMktCount = cnt;
            topMarketplace = m;
          }
        }
        const bestItem = [...entry.items].sort(
          (a, b) => b.netProfit - a.netProfit
        )[0];
        const sampleImage =
          entry.items.find((x) => x.order.image_url)?.order.image_url || null;

        return {
          brandKey,
          brandLabel: entry.brandLabel,
          unitsSold,
          totalNetProfit,
          avgNetProfit,
          avgGross,
          avgDaysToSell,
          avgScore,
          avgMaxBuy,
          topMarketplace,
          bestOrder: bestItem.order,
          sampleImage,
        };
      }
    );

    if (pinnedOnly) {
      list = list.filter((b) => pinnedBrandSet.has(b.brandKey));
    }
    if (q) {
      list = list.filter((b) => b.brandLabel.toLowerCase().includes(q));
    }

    list.sort((a, b) => {
      const aPin = pinnedBrandSet.has(a.brandKey) ? 1 : 0;
      const bPin = pinnedBrandSet.has(b.brandKey) ? 1 : 0;
      if (aPin !== bPin) return bPin - aPin;
      // Favor proven repeat brands (2+ sold) with strong profit & score
      const aWeight = a.avgScore + Math.min(20, (a.unitsSold - 1) * 6);
      const bWeight = b.avgScore + Math.min(20, (b.unitsSold - 1) * 6);
      if (bWeight !== aWeight) return bWeight - aWeight;
      return b.totalNetProfit - a.totalNetProfit;
    });

    return pinnedOnly ? list : list.slice(0, topLimit);
  }, [
    allScoredItems,
    marketplaceFilter,
    pinnedOnly,
    pinnedBrandSet,
    searchQuery,
    topLimit,
  ]);

  // 4. Top-level Summary KPIs from current Top N winners
  const kpis = useMemo(() => {
    const pool = rankedItems.length > 0 ? rankedItems : allScoredItems.slice(0, topLimit);
    if (pool.length === 0) {
      return {
        avgProfit: 0,
        avgMargin: 0,
        medianDays: null as number | null,
        topChannel: "—",
        topChannelCount: 0,
        topSource: "—",
        topSourceProfit: 0,
      };
    }

    const avgProfit =
      pool.reduce((s, x) => s + x.netProfit, 0) / pool.length;
    const avgMargin =
      pool.reduce((s, x) => s + x.marginPct, 0) / pool.length;

    const daysArr = pool
      .map((x) => x.daysToSell)
      .filter((d): d is number => d !== null)
      .sort((a, b) => a - b);
    const medianDays =
      daysArr.length > 0 ? daysArr[Math.floor(daysArr.length / 2)] : null;

    const mktCounts = new Map<MarketplaceType, number>();
    const sourceTotals = new Map<string, number>();
    for (const x of pool) {
      mktCounts.set(
        x.order.marketplace,
        (mktCounts.get(x.order.marketplace) ?? 0) + 1
      );
      const src = (x.order.source_location || "").trim();
      if (src) {
        sourceTotals.set(src, (sourceTotals.get(src) ?? 0) + x.netProfit);
      }
    }

    let topChannel = "—";
    let topChannelCount = 0;
    for (const [m, c] of mktCounts.entries()) {
      if (c > topChannelCount) {
        topChannelCount = c;
        topChannel = MARKETPLACE_LABELS[m];
      }
    }

    let topSource = "—";
    let topSourceProfit = 0;
    for (const [s, p] of sourceTotals.entries()) {
      if (p > topSourceProfit) {
        topSourceProfit = p;
        topSource = s;
      }
    }

    return {
      avgProfit,
      avgMargin,
      medianDays,
      topChannel,
      topChannelCount,
      topSource,
      topSourceProfit,
    };
  }, [rankedItems, allScoredItems, topLimit]);

  const buyTargetLabel =
    buyTarget === "3x"
      ? "3x Return"
      : buyTarget === "2x"
        ? "2x Return"
        : "$20+ Profit";

  return (
    <div className="space-y-4">
      {/* Header Banner */}
      <div className="bg-white border border-[#DDE2DF] rounded-2xl p-4 sm:p-5 shadow-2xs">
        <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3">
          <div className="flex items-start gap-3">
            <div className="w-10 h-10 rounded-xl bg-[#ECFDF5] border border-[#A7F3D0] text-[#0F766E] flex items-center justify-center shrink-0">
              <Trophy className="w-5 h-5" />
            </div>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-base sm:text-lg font-bold text-[#14151A]">
                  BOLO List — Lifetime Top Performers
                </h2>
                <span className="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-[#ECFDF5] text-[#0F766E] border border-[#A7F3D0]">
                  {allScoredItems.length} lifetime profitable sales scored
                </span>
              </div>
              <p className="text-xs text-[#5C606B] mt-0.5">
                Auto-ranked by Net Profit (35%) + ROI/Margin (25%) + Sell Speed
                (25%) + Shipping Ease (15%) + Repeat Bonus. New winners
                automatically knock lower performers off the Top {topLimit}.
              </p>
            </div>
          </div>

          {/* Sub-view & Top 20/50 Toggle */}
          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex rounded-xl border border-[#DDE2DF] bg-[#F7F8F7] p-0.5">
              <button
                type="button"
                onClick={() => {
                  setView("items");
                }}
                className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer inline-flex items-center gap-1.5 ${
                  view === "items"
                    ? "bg-white text-[#0F766E] shadow-2xs"
                    : "text-[#5C606B] hover:text-[#14151A]"
                }`}
              >
                <Flame className="w-3.5 h-3.5" />
                Top Items
              </button>
              <button
                type="button"
                onClick={() => {
                  setView("brands");
                  setSelectedBrandFilter(null);
                }}
                className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer inline-flex items-center gap-1.5 ${
                  view === "brands"
                    ? "bg-white text-[#0F766E] shadow-2xs"
                    : "text-[#5C606B] hover:text-[#14151A]"
                }`}
              >
                <Tag className="w-3.5 h-3.5" />
                Top Brands ({rankedBrands.length})
              </button>
            </div>

            <div className="inline-flex rounded-xl border border-[#DDE2DF] bg-[#F7F8F7] p-0.5">
              {([20, 50] as const).map((n) => (
                <button
                  key={n}
                  type="button"
                  onClick={() => setTopLimit(n)}
                  className={`px-2.5 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer ${
                    topLimit === n
                      ? "bg-[#0F766E] text-white shadow-2xs"
                      : "text-[#5C606B] hover:text-[#14151A]"
                  }`}
                >
                  Top {n}
                </button>
              ))}
            </div>
          </div>
        </div>

        {/* Summary KPI Strip */}
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5 mt-4">
          <div className="rounded-xl border border-[#E5E9E6] bg-[#FAFBFA] p-3">
            <div className="text-[11px] font-medium text-[#5C606B] flex items-center gap-1">
              <TrendingUp className="w-3.5 h-3.5 text-[#0F766E]" />
              Avg Top-{topLimit} Profit
            </div>
            <div className="mt-1 flex items-baseline gap-2">
              <span className="text-lg font-bold font-mono tabular-nums text-[#14151A]">
                {fmtMoney(kpis.avgProfit)}
              </span>
              <span className="text-[11px] font-semibold text-[#0F766E]">
                {kpis.avgMargin.toFixed(0)}% margin
              </span>
            </div>
          </div>

          <div className="rounded-xl border border-[#E5E9E6] bg-[#FAFBFA] p-3">
            <div className="text-[11px] font-medium text-[#5C606B] flex items-center gap-1">
              <Zap className="w-3.5 h-3.5 text-amber-600" />
              Median Flip Speed
            </div>
            <div className="mt-1 flex items-baseline gap-2">
              <span className="text-lg font-bold font-mono tabular-nums text-[#14151A]">
                {kpis.medianDays !== null ? `${kpis.medianDays}d` : "—"}
              </span>
              <span className="text-[11px] text-[#5C606B]">list → sold</span>
            </div>
          </div>

          <div className="rounded-xl border border-[#E5E9E6] bg-[#FAFBFA] p-3">
            <div className="text-[11px] font-medium text-[#5C606B] flex items-center gap-1">
              <Award className="w-3.5 h-3.5 text-blue-600" />
              Top Channel
            </div>
            <div className="mt-1 flex items-baseline gap-2">
              <span className="text-lg font-bold text-[#14151A]">
                {kpis.topChannel}
              </span>
              {kpis.topChannelCount > 0 && (
                <span className="text-[11px] text-[#5C606B]">
                  {kpis.topChannelCount} winners
                </span>
              )}
            </div>
          </div>

          <div className="rounded-xl border border-[#E5E9E6] bg-[#FAFBFA] p-3">
            <div className="text-[11px] font-medium text-[#5C606B] flex items-center gap-1">
              <MapPin className="w-3.5 h-3.5 text-rose-600" />
              Best Sourcing Spot
            </div>
            <div className="mt-1 flex items-baseline gap-2 truncate">
              <span className="text-sm sm:text-base font-bold text-[#14151A] truncate">
                {kpis.topSource}
              </span>
              {kpis.topSourceProfit > 0 && (
                <span className="text-[11px] font-mono text-[#0F766E] shrink-0">
                  {fmtMoney(kpis.topSourceProfit)}
                </span>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Filter & Sort Controls */}
      <div className="bg-white border border-[#DDE2DF] rounded-2xl p-3.5 shadow-2xs space-y-3">
        <div className="flex flex-col sm:flex-row gap-2.5 items-stretch sm:items-center justify-between">
          {/* Search Input */}
          <div className="relative flex-1 min-w-[200px]">
            <Search className="w-4 h-4 text-[#8B919C] absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={
                view === "brands"
                  ? "Search winning brands while sourcing..."
                  : "Search BOLO items, brands, SKU, or thrift source..."
              }
              className="w-full pl-9 pr-8 py-2 rounded-xl border border-[#DDE2DF] bg-[#FAFBFA] text-xs sm:text-sm text-[#14151A] placeholder:text-[#8B919C] focus:outline-none focus:border-[#0F766E] focus:bg-white"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery("")}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[#8B919C] hover:text-[#14151A] cursor-pointer"
                aria-label="Clear search"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          {/* Right Controls: Channel, Max Buy Target, Pinned Only */}
          <div className="flex flex-wrap items-center gap-2">
            <select
              value={marketplaceFilter}
              onChange={(e) =>
                setMarketplaceFilter(e.target.value as MarketplaceType | "all")
              }
              className="px-2.5 py-2 rounded-xl border border-[#DDE2DF] bg-white text-xs font-semibold text-[#14151A] focus:outline-none focus:border-[#0F766E]"
            >
              <option value="all">All Channels</option>
              <option value="ebay">eBay</option>
              <option value="poshmark">Poshmark</option>
              <option value="mercari">Mercari</option>
              <option value="depop">Depop</option>
              <option value="etsy">Etsy</option>
              <option value="facebook">Facebook</option>
            </select>

            <div className="inline-flex items-center gap-1 rounded-xl border border-[#DDE2DF] bg-[#F7F8F7] px-2 py-1 text-[11px]">
              <span className="text-[#5C606B] font-medium">Max Buy:</span>
              {(
                [
                  { id: "3x", label: "3x" },
                  { id: "2x", label: "2x" },
                  { id: "profit20", label: "$20+" },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setBuyTarget(opt.id)}
                  className={`px-2 py-0.5 rounded-lg font-semibold transition cursor-pointer ${
                    buyTarget === opt.id
                      ? "bg-[#0F766E] text-white"
                      : "text-[#5C606B] hover:text-[#14151A]"
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>

            <button
              type="button"
              onClick={() => setPinnedOnly((v) => !v)}
              className={`px-2.5 py-2 rounded-xl border text-xs font-semibold inline-flex items-center gap-1.5 transition cursor-pointer ${
                pinnedOnly
                  ? "bg-amber-50 border-amber-300 text-amber-800"
                  : "bg-white border-[#DDE2DF] text-[#5C606B] hover:text-[#14151A]"
              }`}
            >
              <Pin className="w-3.5 h-3.5" />
              Pinned (
              {view === "items" ? pinnedItemIds.length : pinnedBrandKeys.length})
            </button>
          </div>
        </div>

        {/* Active Brand Filter Pill + Sort Pills */}
        {view === "items" && (
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[11px] font-semibold text-[#5C606B] mr-1">
              Rank by:
            </span>
            {(
              [
                { id: "score", label: "BOLO Score" },
                { id: "profit", label: "Net Profit" },
                { id: "speed", label: "Fastest Flip" },
                { id: "roi", label: "Best ROI" },
                { id: "shipping", label: "Easiest Ship" },
                { id: "max_buy", label: "Highest Max Buy" },
              ] as const
            ).map((s) => (
              <button
                key={s.id}
                type="button"
                onClick={() => setSortBy(s.id)}
                className={`px-2.5 py-1 rounded-full text-[11px] font-semibold border transition cursor-pointer ${
                  sortBy === s.id
                    ? "bg-[#ECFDF5] border-[#0F766E] text-[#0F766E]"
                    : "bg-white border-[#DDE2DF] text-[#5C606B] hover:border-[#0F766E]/50 hover:text-[#14151A]"
                }`}
              >
                {s.label}
              </button>
            ))}

            {selectedBrandFilter && (
              <button
                type="button"
                onClick={() => setSelectedBrandFilter(null)}
                className="ml-auto px-2.5 py-1 rounded-full text-[11px] font-semibold bg-teal-50 border border-teal-300 text-teal-800 inline-flex items-center gap-1 cursor-pointer hover:bg-teal-100"
              >
                Brand: {selectedBrandFilter}
                <X className="w-3 h-3" />
              </button>
            )}
          </div>
        )}
      </div>

      {/* Main Leaderboard Content */}
      {view === "items" ? (
        rankedItems.length === 0 ? (
          <div className="bg-white border border-[#DDE2DF] rounded-2xl p-10 text-center">
            <Trophy className="w-8 h-8 text-[#8B919C] mx-auto mb-2" />
            <p className="text-sm font-semibold text-[#14151A]">
              No matching BOLO items found
            </p>
            <p className="text-xs text-[#5C606B] mt-1">
              {pinnedOnly
                ? "You haven't pinned any items yet — click the pin icon on any winner to build your sourcing watchlist."
                : "Try clearing your search or channel filter."}
            </p>
          </div>
        ) : (
          <div className="bg-white border border-[#DDE2DF] rounded-2xl overflow-hidden shadow-2xs">
            <div className="divide-y divide-[#EDF0EE]">
              {rankedItems.map((item, idx) => {
                const isPinned = pinnedItemSet.has(item.order.id);
                const rank = idx + 1;
                return (
                  <div
                    key={item.order.id}
                    onClick={() => onSelectOrder(item.order)}
                    className={`p-3.5 sm:p-4 flex flex-col md:flex-row md:items-center gap-3 hover:bg-[#F7FAF9] transition cursor-pointer ${
                      isPinned ? "bg-amber-50/30" : ""
                    }`}
                  >
                    {/* Rank + Photo + Title */}
                    <div className="flex items-start gap-3 flex-1 min-w-0">
                      <div className="flex flex-col items-center gap-1 shrink-0 w-9">
                        <span
                          className={`w-7 h-7 rounded-lg font-mono text-xs font-bold inline-flex items-center justify-center border ${
                            rank === 1
                              ? "bg-amber-100 text-amber-800 border-amber-300"
                              : rank === 2
                                ? "bg-slate-100 text-slate-700 border-slate-300"
                                : rank === 3
                                  ? "bg-orange-100 text-orange-800 border-orange-300"
                                  : "bg-[#F7F8F7] text-[#5C606B] border-[#DDE2DF]"
                          }`}
                        >
                          #{rank}
                        </span>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            togglePinItem(item.order.id);
                          }}
                          title={isPinned ? "Unpin from BOLO Watchlist" : "Pin to BOLO Watchlist"}
                          className={`p-1 rounded-md transition cursor-pointer ${
                            isPinned
                              ? "text-amber-600 bg-amber-100/70"
                              : "text-[#A0A6B1] hover:text-amber-600 hover:bg-amber-50"
                          }`}
                        >
                          <Pin className="w-3.5 h-3.5" />
                        </button>
                      </div>

                      {item.order.image_url ? (
                        <img
                          src={item.order.image_url}
                          alt={item.order.title}
                          className="w-14 h-14 rounded-xl object-cover border border-[#DDE2DF] shrink-0 bg-[#F7F8F7]"
                          loading="lazy"
                        />
                      ) : (
                        <div className="w-14 h-14 rounded-xl border border-[#DDE2DF] bg-[#F7F8F7] flex items-center justify-center text-[#8B919C] shrink-0">
                          <Package className="w-5 h-5" />
                        </div>
                      )}

                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span
                            className={`px-1.5 py-0.5 rounded-md text-[10px] font-bold border ${MARKETPLACE_BADGE[item.order.marketplace]}`}
                          >
                            {MARKETPLACE_LABELS[item.order.marketplace]}
                          </span>
                          {item.brand && (
                            <span className="px-1.5 py-0.5 rounded-md text-[10px] font-semibold bg-[#F2F6F4] text-[#0F766E] border border-[#DDE2DF]">
                              {item.brand}
                            </span>
                          )}
                          {item.repeatCount >= 2 && (
                            <span className="px-1.5 py-0.5 rounded-md text-[10px] font-semibold bg-purple-50 text-purple-700 border border-purple-200 inline-flex items-center gap-0.5">
                              <Sparkles className="w-2.5 h-2.5" />
                              Repeat ({item.repeatCount}x)
                            </span>
                          )}
                          {isPinned && (
                            <span className="px-1.5 py-0.5 rounded-md text-[10px] font-semibold bg-amber-100 text-amber-800">
                              Pinned
                            </span>
                          )}
                        </div>

                        <h3 className="text-xs sm:text-sm font-semibold text-[#14151A] line-clamp-2 mt-1">
                          {item.order.title}
                        </h3>

                        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-[#5C606B] mt-1">
                          <span>Sold {fmtMoney(item.gross)}</span>
                          <span>
                            COGS {item.costBasis > 0 ? fmtMoney(item.costBasis) : "—"}
                          </span>
                          <span>
                            {item.shipEaseLabel === "Local Pickup"
                              ? "Local Pickup (No Shipping)"
                              : `Ship ${fmtMoney(item.shipping)} (${item.shipEaseLabel}${
                                  item.order.weight_oz ? ` · ${item.order.weight_oz}oz` : ""
                                })`}
                          </span>
                          {item.order.source_location && (
                            <span className="text-[#0F766E] font-medium">
                              Found: {item.order.source_location}
                            </span>
                          )}
                        </div>
                      </div>
                    </div>

                    {/* Right Metrics Strip */}
                    <div className="flex flex-wrap md:flex-nowrap items-center justify-between md:justify-end gap-2 sm:gap-3 pt-2 md:pt-0 border-t md:border-t-0 border-[#EDF0EE] shrink-0">
                      {/* Net Profit & ROI */}
                      <div className="text-left md:text-right min-w-[82px]">
                        <div className="text-sm font-bold font-mono tabular-nums text-[#047857]">
                          +{fmtMoney(item.netProfit)}
                        </div>
                        <div className="text-[10px] font-semibold text-[#5C606B]">
                          {item.roiPct !== null
                            ? `${Math.round(item.roiPct)}% ROI`
                            : `${Math.round(item.marginPct)}% margin`}
                        </div>
                      </div>

                      {/* Flip Speed */}
                      <div className="text-left md:text-right min-w-[54px]">
                        <div className="text-xs font-bold font-mono tabular-nums text-[#14151A]">
                          {item.daysToSell !== null ? `${item.daysToSell}d` : "—"}
                        </div>
                        <div className="text-[10px] text-[#5C606B]">to sell</div>
                      </div>

                      {/* Max Buy Cheat Number */}
                      <div
                        title={`Based on ${fmtMoney(item.netBeforeCogs)} net before COGS (${buyTargetLabel} target)`}
                        className="px-2.5 py-1.5 rounded-xl bg-[#ECFDF5] border border-[#A7F3D0] text-center min-w-[96px]"
                      >
                        <div className="text-[9px] font-semibold uppercase tracking-wide text-[#0F766E]">
                          Buy ≤ ({buyTargetLabel})
                        </div>
                        <div className="text-xs font-bold font-mono tabular-nums text-[#047857]">
                          {fmtMoney(item.maxBuyPrice)}
                        </div>
                      </div>

                      {/* Composite BOLO Score Badge */}
                      <div
                        title={`Profit ${item.profitScore}/35 · ROI/Margin ${item.roiScore}/25 · Speed ${item.speedScore}/25 · Ship ${item.shipScore}/15${item.repeatBonus ? ` · Repeat +${item.repeatBonus}` : ""}`}
                        className={`px-2.5 py-1.5 rounded-xl border text-center min-w-[56px] ${scoreTone(item.score)}`}
                      >
                        <div className="text-sm font-extrabold font-mono tabular-nums leading-none">
                          {item.score}
                        </div>
                        <div className="text-[9px] font-semibold uppercase tracking-wide mt-0.5">
                          BOLO
                        </div>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )
      ) : rankedBrands.length === 0 ? (
        <div className="bg-white border border-[#DDE2DF] rounded-2xl p-10 text-center">
          <Tag className="w-8 h-8 text-[#8B919C] mx-auto mb-2" />
          <p className="text-sm font-semibold text-[#14151A]">
            No matching brands found
          </p>
          <p className="text-xs text-[#5C606B] mt-1">
            Try clearing your search or pinned filter.
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          {rankedBrands.map((b, idx) => {
            const isPinned = pinnedBrandSet.has(b.brandKey);
            return (
              <div
                key={b.brandKey}
                onClick={() => {
                  setSelectedBrandFilter(b.brandLabel);
                  setView("items");
                }}
                className={`bg-white border rounded-2xl p-4 flex items-center gap-3.5 hover:border-[#0F766E] hover:shadow-xs transition cursor-pointer ${
                  isPinned ? "border-amber-300 bg-amber-50/20" : "border-[#DDE2DF]"
                }`}
              >
                <div className="flex flex-col items-center gap-1 shrink-0">
                  <span className="w-7 h-7 rounded-lg bg-[#F7F8F7] border border-[#DDE2DF] font-mono text-xs font-bold text-[#5C606B] inline-flex items-center justify-center">
                    #{idx + 1}
                  </span>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      togglePinBrand(b.brandKey);
                    }}
                    title={isPinned ? "Unpin brand" : "Pin brand to watchlist"}
                    className={`p-1 rounded-md transition cursor-pointer ${
                      isPinned
                        ? "text-amber-600 bg-amber-100/70"
                        : "text-[#A0A6B1] hover:text-amber-600 hover:bg-amber-50"
                    }`}
                  >
                    <Pin className="w-3.5 h-3.5" />
                  </button>
                </div>

                {b.sampleImage ? (
                  <img
                    src={b.sampleImage}
                    alt={b.brandLabel}
                    className="w-12 h-12 rounded-xl object-cover border border-[#DDE2DF] shrink-0 bg-[#F7F8F7]"
                    loading="lazy"
                  />
                ) : (
                  <div className="w-12 h-12 rounded-xl border border-[#DDE2DF] bg-[#F7F8F7] flex items-center justify-center text-[#8B919C] shrink-0">
                    <Tag className="w-5 h-5" />
                  </div>
                )}

                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <h3 className="text-sm font-bold text-[#14151A] truncate">
                      {b.brandLabel}
                    </h3>
                    {b.unitsSold >= 2 && (
                      <span className="px-1.5 py-0.5 rounded-md text-[10px] font-semibold bg-purple-50 text-purple-700 border border-purple-200">
                        {b.unitsSold} sold
                      </span>
                    )}
                    <span
                      className={`px-1.5 py-0.5 rounded-md text-[10px] font-semibold border ${MARKETPLACE_BADGE[b.topMarketplace]}`}
                    >
                      {MARKETPLACE_LABELS[b.topMarketplace]}
                    </span>
                  </div>

                  <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-[#5C606B] mt-1">
                    <span className="font-semibold text-[#047857]">
                      Avg +{fmtMoney(b.avgNetProfit)}
                    </span>
                    <span>Total {fmtMoney(b.totalNetProfit)}</span>
                    <span>
                      Avg Flip: {b.avgDaysToSell !== null ? `${b.avgDaysToSell}d` : "—"}
                    </span>
                  </div>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  <div className="px-2 py-1 rounded-xl bg-[#ECFDF5] border border-[#A7F3D0] text-center">
                    <div className="text-[9px] font-semibold text-[#0F766E]">
                      Buy ≤
                    </div>
                    <div className="text-xs font-bold font-mono text-[#047857]">
                      {fmtMoney(b.avgMaxBuy)}
                    </div>
                  </div>
                  <div
                    className={`px-2 py-1 rounded-xl border text-center min-w-[46px] ${scoreTone(b.avgScore)}`}
                  >
                    <div className="text-xs font-extrabold font-mono leading-none">
                      {b.avgScore}
                    </div>
                    <div className="text-[9px] font-semibold mt-0.5">AVG</div>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
