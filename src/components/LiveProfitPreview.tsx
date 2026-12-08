"use client";

import { useMemo } from "react";
import { TrendingUp } from "lucide-react";
import type { MarketplaceType } from "@/lib/types";

interface LiveProfitPreviewProps {
  price: number;
  cogs?: number;
  prepCost?: number;
  freeShipping?: boolean;
  estShippingCost?: number;
  activeChannels?: MarketplaceType[];
  compact?: boolean;
}

interface ChannelProfitRow {
  key: MarketplaceType;
  label: string;
  fee: number;
  shipping: number;
  net: number;
  marginPct: number;
  roiPct: number | null;
  note: string;
}

/**
 * Computes real-time estimated net profit across all 6 marketplaces as the user
 * types List Price & Cost (COGS). Uses current standard seller fee structures.
 */
export function computeChannelProfits(params: {
  price: number;
  cogs: number;
  prepCost: number;
  freeShipping: boolean;
  estShippingCost: number;
}): ChannelProfitRow[] {
  const p = Math.max(0, Number(params.price) || 0);
  const cost =
    Math.max(0, Number(params.cogs) || 0) +
    Math.max(0, Number(params.prepCost) || 0);
  const shipEst = params.freeShipping
    ? Math.max(0, Number(params.estShippingCost) || 6.5)
    : 0;

  const buildRow = (
    key: MarketplaceType,
    label: string,
    fee: number,
    shipping: number,
    note: string
  ): ChannelProfitRow => {
    const net = p > 0 ? p - fee - shipping - cost : 0;
    const marginPct = p > 0 ? (net / p) * 100 : 0;
    const roiPct = cost > 0 && p > 0 ? (net / cost) * 100 : null;
    return { key, label, fee, shipping, net, marginPct, roiPct, note };
  };

  const ebayFee = p > 0 ? p * 0.1325 + 0.3 : 0;
  const poshFee = p > 0 ? (p < 15 ? 2.95 : p * 0.2) : 0;
  const mercariFee = p > 0 ? p * 0.1 : 0;
  const depopFee = p > 0 ? p * 0.033 + 0.45 : 0;
  const etsyFee = p > 0 ? p * 0.095 + 0.45 : 0; // 6.5% tx + 3%+$0.25 pay + $0.20 listing

  return [
    buildRow(
      "ebay",
      "eBay",
      ebayFee,
      shipEst,
      params.freeShipping ? "13.25%+$0.30 + free ship" : "13.25%+$0.30"
    ),
    buildRow(
      "poshmark",
      "Poshmark",
      poshFee,
      0,
      p > 0 && p < 15 ? "$2.95 flat" : "20% fee"
    ),
    buildRow("mercari", "Mercari", mercariFee, 0, "10% · buyer prepaid"),
    buildRow("depop", "Depop", depopFee, 0, "3.3%+$0.45 pay"),
    buildRow("etsy", "Etsy", etsyFee, shipEst, "9.5%+$0.45"),
    buildRow("facebook", "FB Local", 0, 0, "$0 fees"),
  ];
}

export function LiveProfitPreview({
  price,
  cogs = 0,
  prepCost = 0,
  freeShipping = false,
  estShippingCost = 6.5,
  activeChannels,
  compact = false,
}: LiveProfitPreviewProps) {
  const rows = useMemo(
    () =>
      computeChannelProfits({
        price,
        cogs,
        prepCost,
        freeShipping,
        estShippingCost,
      }),
    [price, cogs, prepCost, freeShipping, estShippingCost]
  );

  if (!Number.isFinite(price) || price <= 0) {
    return null;
  }

  const totalCost = Math.max(0, cogs) + Math.max(0, prepCost);
  const activeSet = activeChannels ? new Set(activeChannels) : null;

  return (
    <div
      className={`rounded-xl border border-[#DCE5E0] bg-gradient-to-r from-[#F4FBF8] via-[#FAFBF9] to-[#F8FAFC] ${
        compact ? "p-2.5" : "p-3"
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
        <div className="flex items-center gap-1.5 text-[11px] font-bold text-[#14151A]">
          <TrendingUp className="w-3.5 h-3.5 text-[#0F766E]" />
          <span>Live Estimated Net Profit After Fees</span>
        </div>
        <div className="text-[10px] font-mono text-[#5C606B]">
          Ask ${price.toFixed(2)}
          {totalCost > 0 ? ` · Cost $${totalCost.toFixed(2)}` : " · Cost $0.00"}
          {freeShipping ? ` · Est Ship $${estShippingCost.toFixed(2)}` : " · Buyer Pays Ship"}
        </div>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-1.5">
        {rows.map((r) => {
          const isHighlighted = !activeSet || activeSet.has(r.key);
          const isPositive = r.net >= 0;
          return (
            <div
              key={r.key}
              title={`${r.label}: $${price.toFixed(2)} - $${r.fee.toFixed(2)} fee${
                r.shipping > 0 ? ` - $${r.shipping.toFixed(2)} ship` : ""
              }${totalCost > 0 ? ` - $${totalCost.toFixed(2)} cost` : ""} = ${
                r.net >= 0 ? "+" : ""
              }$${r.net.toFixed(2)}`}
              className={`rounded-lg border px-2 py-1.5 transition ${
                isHighlighted
                  ? isPositive
                    ? "bg-white border-[#A7F3D0] shadow-[0_1px_1px_rgba(15,118,110,0.06)]"
                    : "bg-[#FEF2F2] border-[#FECACA]"
                  : "bg-[#F8F9F8] border-[#E8ECEA] opacity-65"
              }`}
            >
              <div className="flex items-center justify-between gap-1">
                <span className="text-[10px] font-bold uppercase tracking-wide text-[#444B52]">
                  {r.label}
                </span>
                <span className="text-[9px] font-mono text-[#7C858D]">
                  {Math.round(r.marginPct)}%
                </span>
              </div>
              <div
                className={`text-xs font-mono font-bold tabular-nums mt-0.5 ${
                  isPositive ? "text-[#0F766E]" : "text-[#B91C1C]"
                }`}
              >
                {isPositive ? "+" : ""}${r.net.toFixed(2)}
              </div>
              <div className="text-[9px] font-mono text-[#6B7280] truncate">
                {r.fee > 0 ? `Fee -$${r.fee.toFixed(2)}` : r.note}
                {r.roiPct !== null ? ` · ${Math.round(r.roiPct)}% ROI` : ""}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
