"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowRight,
  Ban,
  BarChart3,
  BookOpen,
  Calculator,
  Camera,
  Check,
  CheckCircle2,
  ClipboardCopy,
  Download,
  ExternalLink,
  FileSpreadsheet,
  Filter,
  Loader2,
  Package,
  PackageCheck,
  PackagePlus,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
  TrendingUp,
  Upload,
  X,
} from "lucide-react";
import {
  AMAZON_CATEGORIES,
  AMAZON_CATEGORY_LIST,
  analyzeAmazonProfit,
  buildAmazonResearchLinks,
  type AmazonCategoryKey,
  type AmazonConditionType,
  type AmazonGatingStatus,
  type AmazonVerdict,
} from "@/lib/amazon-fees";
import type { AmazonSpApiStatus, LiveAmazonSnapshot } from "@/lib/amazon-sp-api";
import type { AmazonAnalyzeResponse } from "@/app/api/amazon/analyze/route";
import type {
  BulkScanInputRow,
  BulkScanResultRow,
} from "@/app/api/amazon/bulk-scan/route";
import type { AmazonPhotoScanResponse } from "@/app/api/amazon/scan-photo/route";
import type {
  ParsedDistributorItem,
  ParseSheetResponse,
} from "@/app/api/amazon/parse-sheet/route";
import {
  clearCachedBulkScan,
  clearCachedSheet,
  loadCachedBulkScan,
  loadCachedSheet,
  saveCachedBulkScan,
  saveCachedSheet,
} from "@/lib/amazon-cache";
import {
  findGatingMatch,
  GATING_STATUS_META,
  useGatingTracker,
} from "@/lib/amazon-gating-tracker";
import AmazonGatingTrackerTab from "@/components/AmazonGatingTrackerTab";
import AmazonGatingQuickModal, {
  type GatingModalDraft,
} from "@/components/AmazonGatingQuickModal";
import type { QuickAddItemRequest } from "@/lib/types";

interface AmazonSourcingPanelProps {
  onSaveToInventory: (payload: QuickAddItemRequest) => Promise<void>;
}

interface ShortlistEntry {
  id: string;
  savedAt: string;
  identifier: string;
  title: string;
  category: AmazonCategoryKey;
  condition: AmazonConditionType;
  unitCost: number;
  packSize: number;
  salePrice: number;
  bsr: number | null;
  weightOz: number;
  lengthIn: number;
  widthIn: number;
  heightIn: number;
  gatingStatus: AmazonGatingStatus;
  fbaSellerCount: number | null;
  amazonOnListing: boolean;
  verdict: AmazonVerdict;
  fbaNetProfit: number;
  fbaRoiPct: number;
  fbmNetProfit: number;
  fbmRoiPct: number;
}

const SHORTLIST_STORAGE_KEY = "rcc_amazon_shortlist_v1";
const CHECKLIST_STORAGE_KEY = "rcc_amazon_launch_checklist_v1";

function fmtMoney(n: number): string {
  return `${n < 0 ? "-$" : "$"}${Math.abs(n).toFixed(2)}`;
}

function fmtInt(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return "—";
  return Math.round(n).toLocaleString("en-US");
}

async function compressCameraPhoto(file: File): Promise<string> {
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error("Failed to read photo"));
    reader.readAsDataURL(file);
  });

  return new Promise<string>((resolve) => {
    const img = new Image();
    img.onload = () => {
      const maxDim = 1280;
      const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
      const w = Math.max(1, Math.round(img.width * scale));
      const h = Math.max(1, Math.round(img.height * scale));
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext("2d");
      if (!ctx) {
        resolve(dataUrl);
        return;
      }
      ctx.drawImage(img, 0, 0, w, h);
      resolve(canvas.toDataURL("image/jpeg", 0.82));
    };
    img.onerror = () => resolve(dataUrl);
    img.src = dataUrl;
  });
}

/** Lightweight RFC-4180 CSV parser supporting quoted commas & newlines */
function parseCsvText(text: string): { headers: string[]; rows: string[][] } {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];

    if (inQuotes) {
      if (ch === '"' && next === '"') {
        field += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
      } else if (ch === ",") {
        row.push(field.trim());
        field = "";
      } else if (ch === "\r" && next === "\n") {
        row.push(field.trim());
        if (row.some((cell) => cell.length > 0)) rows.push(row);
        row = [];
        field = "";
        i++;
      } else if (ch === "\n" || ch === "\r") {
        row.push(field.trim());
        if (row.some((cell) => cell.length > 0)) rows.push(row);
        row = [];
        field = "";
      } else {
        field += ch;
      }
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field.trim());
    if (row.some((cell) => cell.length > 0)) rows.push(row);
  }

  if (rows.length === 0) return { headers: [], rows: [] };
  return { headers: rows[0], rows: rows.slice(1) };
}

function parseNum(raw?: string): number {
  if (!raw) return 0;
  const cleaned = raw.replace(/[^0-9.\-]/g, "");
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : 0;
}

const SAMPLE_PRESETS = [
  {
    label: "Wholesale Kitchen (FBA Buy)",
    identifier: "B07N8N6C85",
    title: "OXO Good Grips Stainless Measuring Cups Set",
    category: "home_kitchen" as AmazonCategoryKey,
    unitCost: "11.50",
    packSize: "1",
    salePrice: "32.99",
    bsr: "14800",
    weightOz: "18",
    lengthIn: "9",
    widthIn: "5",
    heightIn: "3.5",
    fbaSellerCount: "6",
    amazonOnListing: false,
    gatingStatus: "ungated" as AmazonGatingStatus,
  },
  {
    label: "Slow-Rank Audio Part (FBM-Only)",
    identifier: "B00006I53X",
    title: "OEM Replacement Turntable Phono Cartridge Kit",
    category: "consumer_electronics" as AmazonCategoryKey,
    unitCost: "24.00",
    packSize: "1",
    salePrice: "79.99",
    bsr: "155000",
    weightOz: "10",
    lengthIn: "7",
    widthIn: "5",
    heightIn: "2.5",
    fbaSellerCount: "2",
    amazonOnListing: false,
    gatingStatus: "ungated" as AmazonGatingStatus,
  },
  {
    label: "Under-$10 Replenishable (Low-Price FBA)",
    identifier: "B084DWG2YL",
    title: "3M Command Medium Refill Strips 20-Pack",
    category: "office_products" as AmazonCategoryKey,
    unitCost: "2.60",
    packSize: "1",
    salePrice: "9.49",
    bsr: "6400",
    weightOz: "4",
    lengthIn: "6.5",
    widthIn: "4",
    heightIn: "0.6",
    fbaSellerCount: "8",
    amazonOnListing: false,
    gatingStatus: "ungated" as AmazonGatingStatus,
  },
];

const SAMPLE_WHOLESALE_CSV = `UPC,Title,Wholesale_Cost,Est_Amazon_Price,BSR,Category,Weight_Oz,Pack_Size
0719812031217,"OXO Good Grips Silicone Spatula 2-Pack",6.80,21.99,11200,Home & Kitchen,9,1
0073149019806,"Sterilite 6-Qt Latch Box (Set of 4)",13.50,38.99,42000,Home & Kitchen,52,1
0051141398761,"3M Command Medium Refill Strips 20-Ct",2.65,9.49,6400,Office Products,4,1
0079400450128,"Dove Deep Moisture Body Wash 22oz (2-Pack)",7.90,19.99,9800,Beauty & Personal Care,48,2
0028877451237,"IRWIN VISE-GRIP Curved Jaw Locking Pliers 10in",8.40,22.49,18500,Tools & Home Improvement,20,1
0041220789012,"Discontinued OEM Furnace Ignitor Module",19.00,64.99,185000,Tools & Home Improvement,11,1
0075609019128,"Olay Regenerist Micro-Sculpting Cream 1.7oz",16.80,28.99,4200,Beauty & Personal Care,8,1
0037000741121,"Tide PODS Laundry Detergent 42-Ct",10.20,16.99,2100,Health & Household,40,1
0070501051054,"Neutrogena Hydro Boost Gel-Cream 1.7oz",10.10,23.99,3600,Beauty & Personal Care,7,1
0029082221145,"Melissa & Doug Wooden Stamp Set",7.20,21.49,26000,Toys & Games,18,1`;

const LAUNCH_CHECKLIST_ITEMS = [
  {
    id: "reactivate_account",
    phase: "Phase 0 · Account Reactivation (Spend $0)",
    title: "Submit Identity Re-Verification in Seller Central",
    detail:
      "Upload a full-page PDF bank/credit card statement (dated within 90 days) + government photo ID. Make sure legal name, business name, and street address match 100% character-for-character.",
  },
  {
    id: "disable_ca_mx",
    phase: "Phase 0 · Account Reactivation (Spend $0)",
    title: "Turn Off Canada & Mexico Listings Until Ready",
    detail:
      "In Settings → Account Info → Going on a vacation, set Canada and Mexico to Inactive so you only deal with US domestic fulfillment and taxes first.",
  },
  {
    id: "sp_api_setup",
    phase: "Phase 1 · Live SP-API Connection",
    title: "Create Self-Authorized SP-API App (No AWS Needed)",
    detail:
      "Once active: Seller Central → Apps & Services → Develop Apps → Add new app client (SP-API, Inventory/Pricing/Catalog/Restrictions roles) → copy Client ID, Client Secret, Refresh Token, and Merchant Token into Vercel env vars.",
  },
  {
    id: "wholesale_profile",
    phase: "Phase 2 · Wholesale Distributor Setup (LLC + Resale Cert)",
    title: "Prepare Your Wholesale Buyer Packet",
    detail:
      "Have ready: (1) State Resale Certificate PDF, (2) IRS EIN letter (CP-575), (3) Business domain email (not @gmail.com), and (4) simple 1-page business storefront site.",
  },
  {
    id: "open_distributors",
    phase: "Phase 2 · Wholesale Distributor Setup (LLC + Resale Cert)",
    title: "Apply to 10–15 Brand-Authorized US Distributors",
    detail:
      "Request CSV price sheets with UPCs. Drop every sheet into the Wholesale CSV Scanner tab here to instantly spot ungated, profitable, fast-rank SKUs.",
  },
  {
    id: "warmup_orders",
    phase: "Phase 3 · Safe $1,500–$2,500 Warm-Up",
    title: "Place 5–10 Small Test Orders (10–20 Units Each)",
    detail:
      "Keep initial SKUs under FBA-safe BSR cutoffs, target ≥25% ROI and ≥$4/unit net profit, and use 10-unit distributor invoices to unlock gated brands cleanly. Never use liquidation invoices for ungating.",
  },
  {
    id: "keepa_subscribe",
    phase: "Phase 3 · Safe $1,500–$2,500 Warm-Up",
    title: "Add Keepa Browser Plan (~$21/mo) Before Scaling Above $2,500",
    detail:
      "Before placing $5k–$15k wholesale reorders, verify 90-day BSR stability, Buy Box price history, and whether Amazon Retail shares the Buy Box on Keepa.",
  },
];

const WHOLESALE_EMAIL_TEMPLATE = `Subject: New Wholesale Account Application — [Your LLC Name]

Hello Wholesale Sales Team,

I am the owner of [Your LLC Name], an established e-commerce retail business based in [Your State]. We are looking to open a wholesale purchasing account to carry select lines from your catalog on an ongoing, replenishable basis.

We have our LLC registration, federal EIN, and State Resale Certificate ready to submit with your new-account application. Could you please send over your wholesale application form along with your current catalog/price list (CSV or Excel format with UPCs if available) and opening order minimums?

Thank you for your time — I look forward to building a long-term partnership.

Best regards,
[Your Name]
[Your LLC Name]
[Phone Number]
[Business Email]`;

function getVerdictBadgeClasses(verdict: AmazonVerdict): string {
  switch (verdict) {
    case "FBA_BUY":
      return "bg-[#ECFDF5] text-[#047857] border-[#A7F3D0]";
    case "FBM_ONLY":
      return "bg-[#EFF6FF] text-[#1D4ED8] border-[#BFDBFE]";
    case "GATED_APPLY":
      return "bg-[#FFFBEB] text-[#B45309] border-[#FDE68A]";
    case "LOW_MARGIN":
      return "bg-[#FFF7ED] text-[#C2410C] border-[#FED7AA]";
    case "PASS":
    default:
      return "bg-[#FEF2F2] text-[#B91C1C] border-[#FECACA]";
  }
}

function getGatingBadge(status: AmazonGatingStatus): {
  label: string;
  classes: string;
} {
  switch (status) {
    case "ungated":
      return {
        label: "Ungated",
        classes: "bg-[#ECFDF5] text-[#047857] border-[#A7F3D0]",
      };
    case "approval_required":
      return {
        label: "Gated (Approval Req.)",
        classes: "bg-[#FFFBEB] text-[#B45309] border-[#FDE68A]",
      };
    case "not_eligible":
      return {
        label: "Not Eligible",
        classes: "bg-[#FEF2F2] text-[#B91C1C] border-[#FECACA]",
      };
    default:
      return {
        label: "Verify in Seller Central",
        classes: "bg-[#F3F4F6] text-[#4B5563] border-[#E5E7EB]",
      };
  }
}

export function AmazonSourcingPanel({
  onSaveToInventory,
}: AmazonSourcingPanelProps) {
  const cameraInputRef = useRef<HTMLInputElement | null>(null);
  const csvFileInputRef = useRef<HTMLInputElement | null>(null);

  const [subTab, setSubTab] = useState<
    "single" | "bulk" | "gating" | "playbook"
  >("single");
  const {
    entries: gatingEntries,
    upsertEntry: upsertGatingEntry,
    updateEntry: updateGatingEntry,
    removeEntry: removeGatingEntry,
  } = useGatingTracker();
  const [gatingModalDraft, setGatingModalDraft] =
    useState<GatingModalDraft | null>(null);
  const [hideBlocked, setHideBlocked] = useState(true);
  const [spStatus, setSpStatus] = useState<AmazonSpApiStatus | null>(null);
  const [showSpSetupModal, setShowSpSetupModal] = useState(false);

  // Single-item analyzer inputs
  const [identifier, setIdentifier] = useState("B07N8N6C85");
  const [title, setTitle] = useState(
    "OXO Good Grips Stainless Measuring Cups Set"
  );
  const [category, setCategory] = useState<AmazonCategoryKey>("home_kitchen");
  const [condition, setCondition] = useState<AmazonConditionType>("new_new");
  const [unitCost, setUnitCost] = useState("11.50");
  const [packSize, setPackSize] = useState("1");
  const [salePrice, setSalePrice] = useState("32.99");
  const [bsr, setBsr] = useState("14800");
  const [weightOz, setWeightOz] = useState("18");
  const [lengthIn, setLengthIn] = useState("9");
  const [widthIn, setWidthIn] = useState("5");
  const [heightIn, setHeightIn] = useState("3.5");
  const [fbaSellerCount, setFbaSellerCount] = useState("6");
  const [amazonOnListing, setAmazonOnListing] = useState(false);
  const [manualGating, setManualGating] =
    useState<AmazonGatingStatus>("unknown");

  // Fee & target settings (shared with bulk scanner)
  const [showAdvancedFees, setShowAdvancedFees] = useState(false);
  const [inboundPerLb, setInboundPerLb] = useState("0.65");
  const [inboundPlacement, setInboundPlacement] = useState("0.00");
  const [prepCost, setPrepCost] = useState("0.25");
  const [fbmSupplies, setFbmSupplies] = useState("0.45");
  const [returnReservePct, setReturnReservePct] = useState("2");
  const [isPeakSeason, setIsPeakSeason] = useState(false);
  const [isMediaMailEligible, setIsMediaMailEligible] = useState(false);
  const [minProfitUsd, setMinProfitUsd] = useState("4.00");
  const [minRoiPct, setMinRoiPct] = useState("25");
  const [maxFbaDays, setMaxFbaDays] = useState("90");

  // Live lookup & photo scan state
  const [isLookingUp, setIsLookingUp] = useState(false);
  const [lookupNotice, setLookupNotice] = useState<string | null>(null);
  const [liveSnapshot, setLiveSnapshot] = useState<LiveAmazonSnapshot | null>(
    null
  );
  const [isScanningPhoto, setIsScanningPhoto] = useState(false);
  const [photoNote, setPhotoNote] = useState<string | null>(null);
  const [isSavingInventory, setIsSavingInventory] = useState(false);
  const [saveNotice, setSaveNotice] = useState<string | null>(null);

  // Persistent Shortlist
  const [shortlist, setShortlist] = useState<ShortlistEntry[]>(() => {
    if (typeof window === "undefined") return [];
    try {
      const raw = window.localStorage.getItem(SHORTLIST_STORAGE_KEY);
      return raw ? (JSON.parse(raw) as ShortlistEntry[]) : [];
    } catch {
      return [];
    }
  });

  // Bulk Wholesale CSV Scanner state
  const [csvFileName, setCsvFileName] = useState<string | null>(null);
  const [csvHeaders, setCsvHeaders] = useState<string[]>([]);
  const [csvRows, setCsvRows] = useState<string[][]>([]);
  const [colId, setColId] = useState<number>(0);
  const [colTitle, setColTitle] = useState<number>(1);
  const [colCost, setColCost] = useState<number>(2);
  const [colPrice, setColPrice] = useState<number>(3);
  const [colBsr, setColBsr] = useState<number>(4);
  const [colCategory, setColCategory] = useState<number>(5);
  const [colWeight, setColWeight] = useState<number>(6);
  const [colPack, setColPack] = useState<number>(7);
  const [isBulkScanning, setIsBulkScanning] = useState(false);
  const [bulkProgress, setBulkProgress] = useState({ done: 0, total: 0 });
  const [bulkResults, setBulkResults] = useState<BulkScanResultRow[]>([]);
  const [bulkFilter, setBulkFilter] = useState<
    "all" | "winners" | "fba" | "fbm" | "gated"
  >("winners");
  const [hideUnranked, setHideUnranked] = useState(true);
  const [bulkSearch, setBulkSearch] = useState("");
  const [bulkError, setBulkError] = useState<string | null>(null);
  const [isParsingSheet, setIsParsingSheet] = useState(false);
  const [isDraggingFile, setIsDraggingFile] = useState(false);
  const [eeItems, setEeItems] = useState<ParsedDistributorItem[] | null>(null);
  const [eeStats, setEeStats] = useState<ParseSheetResponse["eeStats"] | null>(
    null
  );
  const [eeInStockOnly, setEeInStockOnly] = useState(true);
  const [eeAmazonOkOnly, setEeAmazonOkOnly] = useState(true);
  const [eeSolidOnly, setEeSolidOnly] = useState(true);
  const [eeSaleOnly, setEeSaleOnly] = useState(true);
  const [eeBrandFilter, setEeBrandFilter] = useState<string>("ALL");
  const [lastScannedAt, setLastScannedAt] = useState<string | null>(null);
  const hasHydratedCacheRef = useRef(false);

  // Playbook checklist & copy feedback
  const [completedChecklist, setCompletedChecklist] = useState<string[]>(() => {
    if (typeof window === "undefined") return [];
    try {
      const raw = window.localStorage.getItem(CHECKLIST_STORAGE_KEY);
      return raw ? (JSON.parse(raw) as string[]) : [];
    } catch {
      return [];
    }
  });
  const [copiedTemplate, setCopiedTemplate] = useState(false);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/amazon/status", { cache: "no-store" })
      .then((res) => (res.ok ? (res.json() as Promise<AmazonSpApiStatus>) : null))
      .then((json) => {
        if (!cancelled && json) setSpStatus(json);
      })
      .catch(() => {
        // Ignore transient network errors
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Restore last uploaded wholesale spreadsheet & last SP-API scan from IndexedDB
  useEffect(() => {
    let cancelled = false;
    Promise.all([loadCachedSheet(), loadCachedBulkScan()])
      .then(([sheet, scan]) => {
        if (cancelled) return;
        if (sheet) {
          setCsvFileName(sheet.fileName);
          setEeItems(sheet.eeItems);
          setEeStats(sheet.eeStats);
          setCsvHeaders(sheet.csvHeaders);
          setCsvRows(sheet.csvRows);
          setColId(sheet.colMap.colId);
          setColTitle(sheet.colMap.colTitle);
          setColCost(sheet.colMap.colCost);
          setColPrice(sheet.colMap.colPrice);
          setColBsr(sheet.colMap.colBsr);
          setColCategory(sheet.colMap.colCategory);
          setColWeight(sheet.colMap.colWeight);
          setColPack(sheet.colMap.colPack);
          setEeInStockOnly(sheet.eeFilters.inStockOnly);
          setEeAmazonOkOnly(sheet.eeFilters.amazonOkOnly);
          setEeSolidOnly(sheet.eeFilters.solidOnly);
          setEeSaleOnly(sheet.eeFilters.saleOnly);
          setEeBrandFilter(sheet.eeFilters.brandFilter);
        }
        if (scan && Array.isArray(scan.results) && scan.results.length > 0) {
          setBulkResults(scan.results);
          setLastScannedAt(scan.scannedAt);
        }
        hasHydratedCacheRef.current = true;
      })
      .catch(() => {
        hasHydratedCacheRef.current = true;
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Auto-save uploaded spreadsheet & filter choices to IndexedDB
  useEffect(() => {
    if (!hasHydratedCacheRef.current) return;
    if (!csvFileName || (!eeItems && csvRows.length === 0)) return;
    void saveCachedSheet({
      fileName: csvFileName,
      savedAt: new Date().toISOString(),
      eeItems,
      eeStats,
      csvHeaders,
      csvRows,
      colMap: {
        colId,
        colTitle,
        colCost,
        colPrice,
        colBsr,
        colCategory,
        colWeight,
        colPack,
      },
      eeFilters: {
        inStockOnly: eeInStockOnly,
        amazonOkOnly: eeAmazonOkOnly,
        solidOnly: eeSolidOnly,
        saleOnly: eeSaleOnly,
        brandFilter: eeBrandFilter,
      },
    });
  }, [
    csvFileName,
    eeItems,
    eeStats,
    csvHeaders,
    csvRows,
    colId,
    colTitle,
    colCost,
    colPrice,
    colBsr,
    colCategory,
    colWeight,
    colPack,
    eeInStockOnly,
    eeAmazonOkOnly,
    eeSolidOnly,
    eeSaleOnly,
    eeBrandFilter,
  ]);

  // Auto-save bulk SP-API scan results to IndexedDB so reloads never lose a scan
  useEffect(() => {
    if (!hasHydratedCacheRef.current) return;
    if (bulkResults.length === 0) return;
    const nowIso = new Date().toISOString();
    void saveCachedBulkScan({
      fileName: csvFileName,
      scannedAt: nowIso,
      results: bulkResults,
    });
  }, [bulkResults, csvFileName]);

  const handleClearSavedWorkspace = async () => {
    setCsvFileName(null);
    setEeItems(null);
    setEeStats(null);
    setCsvHeaders([]);
    setCsvRows([]);
    setBulkResults([]);
    setLastScannedAt(null);
    setBulkError(null);
    await Promise.all([clearCachedSheet(), clearCachedBulkScan()]);
  };

  useEffect(() => {
    if (typeof window === "undefined") return;
    try {
      window.localStorage.setItem(
        SHORTLIST_STORAGE_KEY,
        JSON.stringify(shortlist)
      );
    } catch {
      // ignore storage quota errors
    }
  }, [shortlist]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    try {
      window.localStorage.setItem(
        CHECKLIST_STORAGE_KEY,
        JSON.stringify(completedChecklist)
      );
    } catch {
      // ignore
    }
  }, [completedChecklist]);

  // Live instant client-side profit/verdict recalculation on every keystroke!
  const analysis = useMemo(
    () =>
      analyzeAmazonProfit({
        salePrice: Number(salePrice) || 0,
        unitCost: Number(unitCost) || 0,
        packSize: Math.max(1, Number(packSize) || 1),
        category,
        condition,
        bsr: Number(bsr) > 0 ? Number(bsr) : null,
        weightOz: Number(weightOz) || 16,
        lengthIn: Number(lengthIn) || 10,
        widthIn: Number(widthIn) || 7,
        heightIn: Number(heightIn) || 4,
        liveReferralFee: liveSnapshot?.liveFees.referralFee ?? null,
        liveVariableClosingFee:
          liveSnapshot?.liveFees.variableClosingFee ?? null,
        liveFbaFulfillmentFee: liveSnapshot?.liveFees.fbaFulfillmentFee ?? null,
        inboundPerLb: Number(inboundPerLb) || 0,
        inboundPlacementPerUnit: Number(inboundPlacement) || 0,
        prepCostPerUnit: Number(prepCost) || 0,
        fbmPackingSupplies: Number(fbmSupplies) || 0,
        returnReservePct: Number(returnReservePct) || 0,
        isPeakSeason,
        isIndividualPlan: false, // Professional Seller account
        isMediaMailEligible:
          isMediaMailEligible || AMAZON_CATEGORIES[category].isMedia,
        gatingStatus: liveSnapshot?.gatingStatus ?? manualGating,
        fbaSellerCount:
          fbaSellerCount.trim() !== "" ? Number(fbaSellerCount) : null,
        amazonOnListing,
        minProfitUsd: Number(minProfitUsd) || 0,
        minRoiPct: Number(minRoiPct) || 0,
        maxFbaDaysToSell: Number(maxFbaDays) || 90,
      }),
    [
      salePrice,
      unitCost,
      packSize,
      category,
      condition,
      bsr,
      weightOz,
      lengthIn,
      widthIn,
      heightIn,
      liveSnapshot,
      inboundPerLb,
      inboundPlacement,
      prepCost,
      fbmSupplies,
      returnReservePct,
      isPeakSeason,
      isMediaMailEligible,
      manualGating,
      fbaSellerCount,
      amazonOnListing,
      minProfitUsd,
      minRoiPct,
      maxFbaDays,
    ]
  );

  const links = useMemo(
    () =>
      buildAmazonResearchLinks(
        liveSnapshot?.asin || identifier.trim() || title.trim()
      ),
    [liveSnapshot?.asin, identifier, title]
  );

  const handleLiveLookup = async () => {
    const clean = identifier.trim();
    if (!clean) return;
    setIsLookingUp(true);
    setLookupNotice(null);
    try {
      const res = await fetch("/api/amazon/analyze", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          identifier: clean,
          title,
          unitCost: Number(unitCost) || 0,
          packSize: Number(packSize) || 1,
          salePrice: Number(salePrice) || 0,
          category,
          condition,
          bsr: Number(bsr) > 0 ? Number(bsr) : null,
          weightOz: Number(weightOz) || 16,
          lengthIn: Number(lengthIn) || 10,
          widthIn: Number(widthIn) || 7,
          heightIn: Number(heightIn) || 4,
          inboundPerLb: Number(inboundPerLb) || 0.65,
          inboundPlacementPerUnit: Number(inboundPlacement) || 0,
          prepCostPerUnit: Number(prepCost) || 0.25,
          fbmPackingSupplies: Number(fbmSupplies) || 0.45,
          returnReservePct: Number(returnReservePct) || 2,
          isPeakSeason,
          gatingStatus: manualGating,
          minProfitUsd: Number(minProfitUsd) || 4,
          minRoiPct: Number(minRoiPct) || 25,
          maxFbaDaysToSell: Number(maxFbaDays) || 90,
        }),
      });
      const json = (await res.json()) as AmazonAnalyzeResponse & {
        error?: string;
      };
      if (!res.ok) {
        setLookupNotice(json.error || "Lookup failed.");
        return;
      }

      if (json.snapshot) {
        const s = json.snapshot;
        setLiveSnapshot(s);
        setIdentifier(s.asin);
        setTitle(s.title);
        setCategory(s.categoryKey);
        if (s.bsr) setBsr(String(s.bsr));
        const livePrice =
          s.buyBoxPrice ?? s.lowestFbaPrice ?? s.lowestFbmPrice;
        if (livePrice && livePrice > 0) setSalePrice(livePrice.toFixed(2));
        if (s.weightOz) setWeightOz(s.weightOz.toFixed(1));
        if (s.lengthIn) setLengthIn(s.lengthIn.toFixed(1));
        if (s.widthIn) setWidthIn(s.widthIn.toFixed(1));
        if (s.heightIn) setHeightIn(s.heightIn.toFixed(1));
        if (s.fbaSellerCount !== null) {
          setFbaSellerCount(String(s.fbaSellerCount));
        }
        setAmazonOnListing(s.amazonOnListing);
        setManualGating(s.gatingStatus);
      } else {
        setLiveSnapshot(null);
      }

      if (json.notice) setLookupNotice(json.notice);
    } catch (err: unknown) {
      setLookupNotice(
        err instanceof Error ? err.message : "Network error during lookup."
      );
    } finally {
      setIsLookingUp(false);
    }
  };

  const handlePhotoScan = async (file: File) => {
    setIsScanningPhoto(true);
    setPhotoNote(null);
    setLookupNotice(null);
    try {
      const b64 = await compressCameraPhoto(file);
      const res = await fetch("/api/amazon/scan-photo", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ imageBase64: b64, mimeType: "image/jpeg" }),
      });
      const json = (await res.json()) as AmazonPhotoScanResponse & {
        error?: string;
      };
      if (!res.ok) {
        setPhotoNote(json.error || "Photo scan failed.");
        return;
      }

      setLiveSnapshot(null);
      if (json.upcOrIsbn) setIdentifier(json.upcOrIsbn);
      setTitle(json.title);
      setCategory(json.categoryKey);
      setSalePrice(json.estSalePrice.toFixed(2));
      setWeightOz(String(json.estWeightOz));
      setLengthIn(String(json.estLengthIn));
      setWidthIn(String(json.estWidthIn));
      setHeightIn(String(json.estHeightIn));
      setPhotoNote(
        `${json.upcOrIsbn ? `Read barcode ${json.upcOrIsbn} · ` : ""}${json.gatingRiskNote}`
      );
    } catch (err: unknown) {
      setPhotoNote(
        err instanceof Error ? err.message : "Failed to scan photo."
      );
    } finally {
      setIsScanningPhoto(false);
    }
  };

  const applyPreset = (p: (typeof SAMPLE_PRESETS)[number]) => {
    setLiveSnapshot(null);
    setLookupNotice(null);
    setPhotoNote(null);
    setIdentifier(p.identifier);
    setTitle(p.title);
    setCategory(p.category);
    setUnitCost(p.unitCost);
    setPackSize(p.packSize);
    setSalePrice(p.salePrice);
    setBsr(p.bsr);
    setWeightOz(p.weightOz);
    setLengthIn(p.lengthIn);
    setWidthIn(p.widthIn);
    setHeightIn(p.heightIn);
    setFbaSellerCount(p.fbaSellerCount);
    setAmazonOnListing(p.amazonOnListing);
    setManualGating(p.gatingStatus);
  };

  const handleAddToShortlist = () => {
    const entry: ShortlistEntry = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      savedAt: new Date().toISOString(),
      identifier: liveSnapshot?.asin || identifier.trim() || "MANUAL",
      title: title.trim() || "Untitled Amazon Candidate",
      category,
      condition,
      unitCost: Number(unitCost) || 0,
      packSize: Math.max(1, Number(packSize) || 1),
      salePrice: Number(salePrice) || 0,
      bsr: Number(bsr) > 0 ? Number(bsr) : null,
      weightOz: Number(weightOz) || 16,
      lengthIn: Number(lengthIn) || 10,
      widthIn: Number(widthIn) || 7,
      heightIn: Number(heightIn) || 4,
      gatingStatus: liveSnapshot?.gatingStatus ?? manualGating,
      fbaSellerCount:
        fbaSellerCount.trim() !== "" ? Number(fbaSellerCount) : null,
      amazonOnListing,
      verdict: analysis.verdict,
      fbaNetProfit: analysis.fba.netProfit,
      fbaRoiPct: analysis.fba.roiPct,
      fbmNetProfit: analysis.fbm.netProfit,
      fbmRoiPct: analysis.fbm.roiPct,
    };
    setShortlist((prev) => [entry, ...prev].slice(0, 40));
  };

  const handleSaveDraftToCommandCenter = async () => {
    setIsSavingInventory(true);
    setSaveNotice(null);
    try {
      const bestChannel =
        analysis.recommendedChannel === "fbm" ? "Amazon FBM" : "Amazon FBA";
      await onSaveToInventory({
        title: title.trim() || `Amazon Candidate (${identifier || "SKU"})`,
        brand: liveSnapshot?.brand || undefined,
        category_hint: AMAZON_CATEGORIES[category].label,
        condition: condition === "new_new" ? "New" : "Used",
        cogs: analysis.effectiveUnitCost,
        prep_cost:
          analysis.recommendedChannel === "fbm"
            ? Number(fbmSupplies) || 0.45
            : Number(prepCost) || 0.25,
        target_price: analysis.salePrice,
        floor_price:
          analysis.recommendedChannel === "fbm"
            ? analysis.fbm.breakevenPrice
            : analysis.fba.breakevenPrice,
        weight_oz: Number(weightOz) || 16,
        length_in: Number(lengthIn) || 10,
        width_in: Number(widthIn) || 7,
        height_in: Number(heightIn) || 4,
        source_type: "wholesale",
        source_location: `Amazon Sourcing (${bestChannel} · ${liveSnapshot?.asin || identifier || "Manual"})`,
        notes: `${analysis.verdictLabel} | BSR: ${bsr || "N/A"} | FBA Net: ${fmtMoney(analysis.fba.netProfit)} (${analysis.fba.roiPct}% ROI) | FBM Net: ${fmtMoney(analysis.fbm.netProfit)} (${analysis.fbm.roiPct}% ROI)`,
        initialStatus: "draft",
      });
      setSaveNotice("Saved to Command Center Draft Backlog!");
    } catch (err: unknown) {
      setSaveNotice(
        err instanceof Error ? err.message : "Could not save draft."
      );
    } finally {
      setIsSavingInventory(false);
    }
  };

  // CSV ingestion & auto-column detection
  const ingestParsedTable = (
    name: string,
    headers: string[],
    rows: string[][]
  ) => {
    if (headers.length === 0 || rows.length === 0) {
      setBulkError("File appears empty — expected header row plus data rows.");
      return;
    }
    setBulkError(null);
    setEeItems(null);
    setEeStats(null);
    setCsvFileName(name);
    setCsvHeaders(headers);
    setCsvRows(rows);
    setBulkResults([]);

    const findCol = (patterns: RegExp[], fallback: number): number => {
      const idx = headers.findIndex((h) =>
        patterns.some((rx) => rx.test(h.toLowerCase()))
      );
      return idx >= 0 ? idx : fallback;
    };

    setColId(findCol([/asin/, /upc/, /ean/, /isbn/, /barcode/, /gtin/], 0));
    setColTitle(
      findCol([/title/, /name/, /desc/, /product/, /item/], Math.min(1, headers.length - 1))
    );
    setColCost(
      findCol([/sale.?price/, /cost/, /wholesale/, /price.?per.?piece/, /unit.?price/, /buy/, /net/], Math.min(2, headers.length - 1))
    );
    setColPrice(
      findCol([/amazon/, /msrp/, /retail/, /sell/, /buy.?box/, /list/], -1)
    );
    setColBsr(findCol([/bsr/, /rank/], -1));
    setColCategory(findCol([/cat/, /dept/, /group/, /product.?type/], -1));
    setColWeight(findCol([/weight/, /oz/, /lb/], -1));
    setColPack(findCol([/pack/, /case/, /qty/, /count/], -1));
  };

  const ingestCsvString = (name: string, text: string) => {
    const parsed = parseCsvText(text);
    ingestParsedTable(name, parsed.headers, parsed.rows);
  };

  const handleSheetFileUpload = async (file: File) => {
    setBulkError(null);
    const lower = file.name.toLowerCase();
    if (!lower.endsWith(".xlsx") && !lower.endsWith(".csv") && !lower.endsWith(".txt")) {
      setBulkError(
        `Unsupported file "${file.name}". Please upload an Excel (.xlsx) or CSV (.csv) distributor price sheet.`
      );
      return;
    }
    if (lower.endsWith(".xlsx")) {
      setIsParsingSheet(true);
      try {
        const fd = new FormData();
        fd.append("file", file);
        const res = await fetch("/api/amazon/parse-sheet", {
          method: "POST",
          body: fd,
        });
        const json = (await res.json()) as ParseSheetResponse & {
          error?: string;
        };
        if (!res.ok) {
          setBulkError(json.error || "Failed to parse XLSX spreadsheet.");
          return;
        }
        if (json.format === "ee_distribution" && json.eeItems) {
          setCsvFileName(json.fileName);
          setCsvHeaders([]);
          setCsvRows([]);
          setBulkResults([]);
          setEeItems(json.eeItems);
          setEeStats(json.eeStats ?? null);
          setEeBrandFilter("ALL");
          setEeInStockOnly(true);
          setEeAmazonOkOnly(true);
          setEeSolidOnly(true);
          setEeSaleOnly(true);
        } else {
          ingestParsedTable(json.fileName, json.headers, json.rows);
        }
      } catch (err: unknown) {
        setBulkError(
          err instanceof Error ? err.message : "Failed to upload XLSX file."
        );
      } finally {
        setIsParsingSheet(false);
      }
      return;
    }

    const reader = new FileReader();
    reader.onload = () => ingestCsvString(file.name, String(reader.result || ""));
    reader.readAsText(file);
  };

  const filteredEeItems = useMemo(() => {
    if (!eeItems) return [];
    return eeItems
      .filter((it) => {
        if (!it.upc) return false;
        if (eeInStockOnly && !it.isInStock) return false;
        if (eeAmazonOkOnly && !it.isAmazonPermitted) return false;
        if (eeSolidOnly && it.isAssortment) return false;
        if (eeSaleOnly && (it.discountPct < 20 || it.priceAnomalyWarning)) {
          return false;
        }
        if (eeBrandFilter !== "ALL" && it.brand !== eeBrandFilter) return false;
        return true;
      })
      .sort((a, b) => b.discountPct - a.discountPct);
  }, [
    eeItems,
    eeInStockOnly,
    eeAmazonOkOnly,
    eeSolidOnly,
    eeSaleOnly,
    eeBrandFilter,
  ]);

  const handleBulkScanRun = async () => {
    const isEeMode = eeItems !== null;
    if (!isEeMode && csvRows.length === 0) return;
    if (isEeMode && filteredEeItems.length === 0) return;

    setIsBulkScanning(true);
    setBulkError(null);
    setBulkResults([]);

    const inputRows: BulkScanInputRow[] = isEeMode
      ? filteredEeItems.map((it, idx) => ({
          rowId: `ee-${idx + 1}-${it.itemNo}`,
          identifier: it.upc,
          title: `${it.brand} · ${it.title}${it.discountPct >= 20 ? ` (${it.discountPct}% OFF)` : ""} [Case ${it.casePack} = $${it.minCaseCost.toFixed(2)}]`,
          unitCost: it.effectiveUnitCost,
          // When SP-API is live, pass 0 so Amazon pulls real Buy Box; offline uses 2x keystone retail estimate for triage
          estSalePrice: spStatus?.configured ? 0 : it.estKeystoneRetail,
          bsr: null,
          category: "Toys & Games",
          weightOz: 14,
          packSize: 1,
        }))
      : csvRows.map((cells, idx) => ({
          rowId: `row-${idx + 1}`,
          identifier: colId >= 0 ? cells[colId] || "" : "",
          title: colTitle >= 0 ? cells[colTitle] || "" : "",
          unitCost: colCost >= 0 ? parseNum(cells[colCost]) : 0,
          estSalePrice: colPrice >= 0 ? parseNum(cells[colPrice]) : 0,
          bsr: colBsr >= 0 ? parseNum(cells[colBsr]) || null : null,
          category: colCategory >= 0 ? cells[colCategory] || undefined : undefined,
          weightOz: colWeight >= 0 ? parseNum(cells[colWeight]) || undefined : undefined,
          packSize: colPack >= 0 ? Math.max(1, parseNum(cells[colPack]) || 1) : 1,
        }));

    setBulkProgress({ done: 0, total: inputRows.length });

    const chunkSize = spStatus?.configured ? 10 : 25;
    const accumulated: BulkScanResultRow[] = [];

    try {
      for (let i = 0; i < inputRows.length; i += chunkSize) {
        const chunk = inputRows.slice(i, i + chunkSize);
        const res = await fetch("/api/amazon/bulk-scan", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            rows: chunk,
            settings: {
              condition,
              inboundPerLb: Number(inboundPerLb) || 0.65,
              inboundPlacementPerUnit: Number(inboundPlacement) || 0,
              prepCostPerUnit: Number(prepCost) || 0.25,
              fbmPackingSupplies: Number(fbmSupplies) || 0.45,
              returnReservePct: Number(returnReservePct) || 2,
              isPeakSeason,
              minProfitUsd: Number(minProfitUsd) || 4,
              minRoiPct: Number(minRoiPct) || 25,
              maxFbaDaysToSell: Number(maxFbaDays) || 90,
            },
          }),
        });
        const json = (await res.json()) as {
          results?: BulkScanResultRow[];
          error?: string;
        };
        if (!res.ok) {
          throw new Error(json.error || "Batch scan request failed");
        }
        accumulated.push(...(json.results ?? []));
        setBulkResults([...accumulated]);
        setBulkProgress({
          done: Math.min(inputRows.length, i + chunk.length),
          total: inputRows.length,
        });
      }
      if (accumulated.length > 0) {
        setLastScannedAt(new Date().toISOString());
      }
    } catch (err: unknown) {
      setBulkError(
        err instanceof Error ? err.message : "Error during bulk scan."
      );
    } finally {
      setIsBulkScanning(false);
    }
  };

  const filteredBulkResults = useMemo(() => {
    const q = bulkSearch.trim().toLowerCase();
    const verdictRank: Record<AmazonVerdict, number> = {
      FBA_BUY: 0,
      FBM_ONLY: 1,
      GATED_APPLY: 2,
      LOW_MARGIN: 3,
      PASS: 4,
    };

    return bulkResults
      .filter((r) => {
        if (hideUnranked && r.bsr === null && r.mode === "live_sp_api") {
          return false;
        }
        const trackerMatch = findGatingMatch(gatingEntries, {
          asin: r.asin,
          identifier: r.identifier,
          brand: r.brand,
        });
        const isRowBlocked =
          trackerMatch?.status === "blocked" ||
          (r.gatingStatus === "not_eligible" &&
            trackerMatch?.status !== "ungated");
        if (hideBlocked && isRowBlocked) {
          return false;
        }
        if (
          bulkFilter === "winners" &&
          r.verdict !== "FBA_BUY" &&
          r.verdict !== "FBM_ONLY"
        ) {
          return false;
        }
        if (bulkFilter === "fba" && r.verdict !== "FBA_BUY") return false;
        if (bulkFilter === "fbm" && r.verdict !== "FBM_ONLY") return false;
        if (bulkFilter === "gated" && r.verdict !== "GATED_APPLY") return false;
        if (
          q &&
          !r.title.toLowerCase().includes(q) &&
          !r.identifier.toLowerCase().includes(q) &&
          !(r.asin || "").toLowerCase().includes(q) &&
          !(r.brand || "").toLowerCase().includes(q)
        ) {
          return false;
        }
        return true;
      })
      .sort((a, b) => {
        const vr = verdictRank[a.verdict] - verdictRank[b.verdict];
        if (vr !== 0) return vr;
        const bsrA = a.bsr ?? 99_999_999;
        const bsrB = b.bsr ?? 99_999_999;
        if (bsrA !== bsrB) return bsrA - bsrB;
        return b.fbaNetProfit - a.fbaNetProfit;
      });
  }, [bulkResults, bulkFilter, hideUnranked, hideBlocked, gatingEntries, bulkSearch]);

  const bulkSummary = useMemo(() => {
    const ranked = bulkResults.filter(
      (r) => !(hideUnranked && r.bsr === null && r.mode === "live_sp_api")
    );
    const isRowBlocked = (r: BulkScanResultRow) => {
      const trackerMatch = findGatingMatch(gatingEntries, {
        asin: r.asin,
        identifier: r.identifier,
        brand: r.brand,
      });
      return (
        trackerMatch?.status === "blocked" ||
        (r.gatingStatus === "not_eligible" &&
          trackerMatch?.status !== "ungated")
      );
    };
    const blockedCount = ranked.filter(isRowBlocked).length;
    const pool = hideBlocked ? ranked.filter((r) => !isRowBlocked(r)) : ranked;
    const fbaBuys = pool.filter((r) => r.verdict === "FBA_BUY");
    const fbmOnly = pool.filter((r) => r.verdict === "FBM_ONLY");
    const gated = pool.filter((r) => r.verdict === "GATED_APPLY");
    const winners = [...fbaBuys, ...fbmOnly];
    const totalTestSpend = winners.reduce(
      (sum, r) => sum + r.recommendedTestOrderSpend,
      0
    );
    const avgWinnerRoi =
      winners.length > 0
        ? winners.reduce(
            (sum, r) =>
              sum +
              (r.recommendedChannel === "fbm" ? r.fbmRoiPct : r.fbaRoiPct),
            0
          ) / winners.length
        : 0;
    return {
      total: bulkResults.length,
      fbaCount: fbaBuys.length,
      fbmCount: fbmOnly.length,
      gatedCount: gated.length,
      blockedCount,
      totalTestSpend,
      avgWinnerRoi,
    };
  }, [bulkResults, hideUnranked, hideBlocked, gatingEntries]);

  const exportBulkWinnersCsv = () => {
    const rowsToExport =
      filteredBulkResults.length > 0 ? filteredBulkResults : bulkResults;
    if (rowsToExport.length === 0) return;

    const header = [
      "Identifier",
      "ASIN",
      "Title",
      "Category",
      "Unit_Cost",
      "Sale_Price",
      "BSR",
      "Est_Monthly_Sales",
      "Gating_Status",
      "FBA_Net_Profit",
      "FBA_ROI_Pct",
      "FBM_Net_Profit",
      "FBM_ROI_Pct",
      "Max_Buy_Cost",
      "Verdict",
      "Test_Order_Qty",
      "Test_Order_Spend",
      "Keepa_URL",
      "SellerCentral_Gating_URL",
    ];
    const lines = [
      header.join(","),
      ...rowsToExport.map((r) =>
        [
          r.identifier,
          r.asin || "",
          `"${r.title.replace(/"/g, '""')}"`,
          AMAZON_CATEGORIES[r.categoryKey].label,
          r.effectiveUnitCost.toFixed(2),
          r.salePrice.toFixed(2),
          r.bsr ?? "",
          r.estMonthlySalesMid ?? "",
          r.gatingStatus,
          r.fbaNetProfit.toFixed(2),
          r.fbaRoiPct.toFixed(1),
          r.fbmNetProfit.toFixed(2),
          r.fbmRoiPct.toFixed(1),
          r.maxBuyCost.toFixed(2),
          r.verdict,
          r.recommendedTestOrderQty,
          r.recommendedTestOrderSpend.toFixed(2),
          r.links.keepaUrl,
          r.links.sellerCentralGatingUrl,
        ].join(",")
      ),
    ];

    const blob = new Blob([lines.join("\n")], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `amazon-sourcing-winners-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const toggleChecklistItem = (id: string) => {
    setCompletedChecklist((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
    );
  };

  const currentGating = liveSnapshot?.gatingStatus ?? manualGating;
  const gatingBadge = getGatingBadge(currentGating);

  return (
    <div className="space-y-4">
      {/* Header Banner */}
      <div className="bg-white border border-[#E5E8E6] rounded-2xl p-4 sm:p-5 flex flex-col gap-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <div className="flex items-center gap-2 flex-wrap">
              <span className="inline-flex items-center justify-center w-8 h-8 rounded-xl bg-[#FFF7ED] text-[#C2410C] border border-[#FED7AA]">
                <PackageCheck className="w-4 h-4" />
              </span>
              <h2 className="text-lg font-bold tracking-tight text-[#171A1D]">
                Amazon Sourcing &amp; Profit Analyzer
              </h2>
              {spStatus?.configured ? (
                <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-semibold bg-[#ECFDF5] text-[#047857] border border-[#A7F3D0]">
                  <span className="w-1.5 h-1.5 rounded-full bg-[#059669]" />
                  SP-API Live · US ({spStatus.sellerIdPreview})
                </span>
              ) : (
                <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-semibold bg-[#FFFBEB] text-[#B45309] border border-[#FDE68A]">
                  <span className="w-1.5 h-1.5 rounded-full bg-[#D97706]" />
                  Estimator Mode · SP-API Ready After Reactivation
                </span>
              )}
            </div>
            <p className="text-xs text-[#5F666D] mt-1">
              Evaluate BSR sales velocity, FBA vs. FBM net profit after every
              Amazon fee, per-account gating status, and bulk wholesale
              distributor price sheets.
            </p>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setShowSpSetupModal((v) => !v)}
              className="px-3 py-1.5 rounded-xl text-xs font-semibold border border-[#E5E8E6] bg-[#F8F9F8] text-[#171A1D] hover:bg-[#ECFDF5] hover:border-[#A7F3D0] hover:text-[#0F766E] transition cursor-pointer"
            >
              {spStatus?.configured ? "SP-API Status" : "Connect SP-API Guide"}
            </button>
          </div>
        </div>

        {/* Sub-view Switcher */}
        <div className="flex flex-wrap items-center gap-1.5 bg-[#F2F4F3] p-1 rounded-xl w-fit">
          <button
            type="button"
            onClick={() => setSubTab("single")}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer ${
              subTab === "single"
                ? "bg-white text-[#0F766E] shadow-2xs"
                : "text-[#5F666D] hover:text-[#171A1D]"
            }`}
          >
            <Calculator className="w-3.5 h-3.5" />
            Single-Item Analyzer
          </button>
          <button
            type="button"
            onClick={() => setSubTab("bulk")}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer ${
              subTab === "bulk"
                ? "bg-white text-[#0F766E] shadow-2xs"
                : "text-[#5F666D] hover:text-[#171A1D]"
            }`}
          >
            <FileSpreadsheet className="w-3.5 h-3.5" />
            Wholesale CSV Scanner
            {bulkResults.length > 0 && (
              <span className="px-1.5 py-0.2 rounded-full bg-[#ECFDF5] text-[#0F766E] font-mono text-[10px]">
                {bulkSummary.fbaCount + bulkSummary.fbmCount}
              </span>
            )}
          </button>
          <button
            type="button"
            onClick={() => setSubTab("gating")}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer ${
              subTab === "gating"
                ? "bg-white text-[#0F766E] shadow-2xs"
                : "text-[#5F666D] hover:text-[#171A1D]"
            }`}
          >
            <ShieldAlert className="w-3.5 h-3.5" />
            Gating Tracker
            {gatingEntries.length > 0 && (
              <span className="px-1.5 py-0.2 rounded-full bg-[#FFFBEB] text-[#B45309] font-mono text-[10px]">
                {gatingEntries.length}
              </span>
            )}
          </button>
          <button
            type="button"
            onClick={() => setSubTab("playbook")}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer ${
              subTab === "playbook"
                ? "bg-white text-[#0F766E] shadow-2xs"
                : "text-[#5F666D] hover:text-[#171A1D]"
            }`}
          >
            <BookOpen className="w-3.5 h-3.5" />
            Sourcing Playbook &amp; BSR Guide
            <span className="px-1.5 py-0.2 rounded-full bg-[#F3F4F6] text-[#4B5563] font-mono text-[10px]">
              {completedChecklist.length}/{LAUNCH_CHECKLIST_ITEMS.length}
            </span>
          </button>
        </div>

        {/* Collapsible SP-API Setup Drawer */}
        {showSpSetupModal && (
          <div className="rounded-xl border border-[#CBD5E1] bg-[#F8FAFC] p-4 space-y-3 text-xs">
            <div className="flex items-start justify-between gap-2">
              <div>
                <h3 className="font-bold text-[#171A1D] text-sm">
                  How to Connect Live Amazon SP-API (No AWS Account Needed)
                </h3>
                <p className="text-[#5F666D] mt-0.5">
                  Once your Professional Seller account finishes reactivation,
                  create a free Self-Authorized Private App in Seller Central to
                  unlock live gating checks, live BSR, Buy Box offers, and exact
                  Amazon Fees API estimates.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowSpSetupModal(false)}
                className="p-1 rounded-lg hover:bg-white text-[#5F666D] cursor-pointer"
                aria-label="Close SP-API guide"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <ol className="list-decimal list-inside space-y-1.5 text-[#334155]">
              <li>
                In Seller Central, go to{" "}
                <strong>Apps &amp; Services → Develop Apps</strong> and register
                as a private developer if prompted.
              </li>
              <li>
                Click <strong>Add new app client</strong> → select{" "}
                <strong>SP API</strong> → enable roles:{" "}
                <code className="px-1 py-0.5 bg-white border border-[#E2E8F0] rounded">
                  Product Listing
                </code>
                ,{" "}
                <code className="px-1 py-0.5 bg-white border border-[#E2E8F0] rounded">
                  Pricing
                </code>
                , and{" "}
                <code className="px-1 py-0.5 bg-white border border-[#E2E8F0] rounded">
                  Amazon Fulfillment
                </code>
                .
              </li>
              <li>
                Open <strong>View</strong> under LWA Credentials to copy your{" "}
                <strong>Client ID</strong> and <strong>Client Secret</strong>,
                then click <strong>Authorize</strong> on your app to generate
                your <strong>Refresh Token</strong>.
              </li>
              <li>
                Copy your <strong>Merchant Token</strong> from{" "}
                <strong>Settings → Account Info → Your Merchant Token</strong>{" "}
                (e.g. <code>A1XXXXXXXXXXXX</code>).
              </li>
              <li>
                Add these 4 environment variables in Vercel (and{" "}
                <code>.env.local</code> for local dev), then redeploy:
              </li>
            </ol>
            <pre className="p-3 rounded-lg bg-[#0F172A] text-[#E2E8F0] font-mono text-[11px] overflow-x-auto">
{`AMAZON_SP_CLIENT_ID=amzn1.application-oa2-client.xxxx
AMAZON_SP_CLIENT_SECRET=amzn1.oa2-cs.v1.xxxx
AMAZON_SP_REFRESH_TOKEN=Atzr|IwEBxxxx
AMAZON_SELLER_ID=A1XXXXXXXXXXXX
AMAZON_MARKETPLACE_ID=ATVPDKIKX0DER`}
            </pre>
            {spStatus && !spStatus.configured && (
              <p className="text-[11px] text-[#B45309] font-medium">
                Currently missing: {spStatus.missingVars.join(", ")}
              </p>
            )}
          </div>
        )}
      </div>

      {/* ================================================================= */}
      {/* SUB-TAB 1: SINGLE-ITEM ANALYZER                                   */}
      {/* ================================================================= */}
      {subTab === "single" && (
        <div className="space-y-4">
          {/* Search / Barcode / Photo Bar */}
          <div className="bg-white border border-[#E5E8E6] rounded-2xl p-4 space-y-3">
            <div className="flex flex-col sm:flex-row gap-2">
              <div className="relative flex-1">
                <Search className="w-4 h-4 text-[#5F666D] absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={identifier}
                  onChange={(e) => setIdentifier(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void handleLiveLookup();
                  }}
                  placeholder="Enter ASIN (B0...), 12-digit UPC, EAN, or ISBN..."
                  className="w-full pl-9 pr-3 py-2.5 rounded-xl border border-[#DCE1DF] bg-[#F8F9F8] text-sm text-[#171A1D] font-mono focus:outline-none focus:bg-white focus:border-[#0F766E]"
                />
              </div>

              <select
                value={condition}
                onChange={(e) =>
                  setCondition(e.target.value as AmazonConditionType)
                }
                className="px-3 py-2.5 rounded-xl border border-[#DCE1DF] bg-white text-xs font-semibold text-[#171A1D] focus:outline-none focus:border-[#0F766E]"
              >
                <option value="new_new">New</option>
                <option value="used_like_new">Used — Like New</option>
                <option value="used_very_good">Used — Very Good</option>
                <option value="used_good">Used — Good</option>
                <option value="collectible_like_new">Collectible</option>
              </select>

              <button
                type="button"
                onClick={() => void handleLiveLookup()}
                disabled={isLookingUp || !identifier.trim()}
                className="inline-flex items-center justify-center gap-1.5 px-4 py-2.5 rounded-xl bg-[#0F766E] text-white text-xs font-semibold hover:bg-[#0D655E] disabled:opacity-50 transition cursor-pointer"
              >
                {isLookingUp ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <RefreshCw className="w-3.5 h-3.5" />
                )}
                {spStatus?.configured ? "Live SP-API Lookup" : "Analyze Item"}
              </button>

              <button
                type="button"
                onClick={() => cameraInputRef.current?.click()}
                disabled={isScanningPhoto}
                className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2.5 rounded-xl border border-[#DCE1DF] bg-white text-[#171A1D] text-xs font-semibold hover:bg-[#ECFDF5] hover:border-[#A7F3D0] hover:text-[#0F766E] disabled:opacity-50 transition cursor-pointer"
              >
                {isScanningPhoto ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <Camera className="w-4 h-4" />
                )}
                Barcode / Photo AI
              </button>
              <input
                ref={cameraInputRef}
                type="file"
                accept="image/*"
                capture="environment"
                className="hidden"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) void handlePhotoScan(f);
                  e.target.value = "";
                }}
              />
            </div>

            {/* Quick Presets */}
            <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
              <span className="text-[#5F666D] font-medium">
                Try sample scenarios:
              </span>
              {SAMPLE_PRESETS.map((p) => (
                <button
                  key={p.label}
                  type="button"
                  onClick={() => applyPreset(p)}
                  className="px-2.5 py-1 rounded-lg border border-[#E5E8E6] bg-[#F8F9F8] text-[#374151] hover:border-[#0F766E] hover:text-[#0F766E] transition cursor-pointer"
                >
                  {p.label}
                </button>
              ))}
            </div>

            {lookupNotice && (
              <div className="rounded-xl border border-[#FDE68A] bg-[#FFFBEB] px-3 py-2 text-xs text-[#92400E] flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>{lookupNotice}</span>
              </div>
            )}

            {photoNote && (
              <div className="rounded-xl border border-[#A7F3D0] bg-[#ECFDF5] px-3 py-2 text-xs text-[#065F46] flex items-start gap-2">
                <Sparkles className="w-4 h-4 shrink-0 mt-0.5" />
                <span>{photoNote}</span>
              </div>
            )}
          </div>

          {/* Verdict Hero Card */}
          <div className="bg-white border border-[#E5E8E6] rounded-2xl p-4 sm:p-5 space-y-4">
            <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
              <div className="space-y-1.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-extrabold border ${getVerdictBadgeClasses(
                      analysis.verdict
                    )}`}
                  >
                    {analysis.verdict === "FBA_BUY" ? (
                      <CheckCircle2 className="w-3.5 h-3.5" />
                    ) : analysis.verdict === "FBM_ONLY" ? (
                      <Package className="w-3.5 h-3.5" />
                    ) : (
                      <AlertTriangle className="w-3.5 h-3.5" />
                    )}
                    {analysis.verdictLabel}
                  </span>

                  <span
                    className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-semibold border ${gatingBadge.classes}`}
                  >
                    {currentGating === "ungated" ? (
                      <ShieldCheck className="w-3.5 h-3.5" />
                    ) : (
                      <ShieldAlert className="w-3.5 h-3.5" />
                    )}
                    {gatingBadge.label}
                  </span>

                  <span className="px-2.5 py-1 rounded-full text-[11px] font-medium bg-[#F2F4F3] text-[#4B5563]">
                    {analysis.feeSource === "live_sp_api"
                      ? "Live Amazon Fees API"
                      : "US 2025/2026 Fee Schedule"}
                  </span>
                </div>

                <h3 className="text-base font-bold text-[#171A1D]">
                  {title || "Untitled Product"}
                </h3>
                <p className="text-xs text-[#4B5563] leading-relaxed">
                  {analysis.verdictReason}
                </p>
              </div>

              {/* Quick KPI Tiles */}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 shrink-0">
                <div className="rounded-xl border border-[#E5E8E6] bg-[#F8F9F8] px-3 py-2">
                  <div className="text-[10px] font-semibold uppercase tracking-wider text-[#5F666D]">
                    FBA Net / ROI
                  </div>
                  <div
                    className={`text-sm font-extrabold font-mono tabular-nums mt-0.5 ${
                      analysis.fba.netProfit >= Number(minProfitUsd)
                        ? "text-[#047857]"
                        : analysis.fba.netProfit > 0
                        ? "text-[#B45309]"
                        : "text-[#B91C1C]"
                    }`}
                  >
                    {fmtMoney(analysis.fba.netProfit)}
                  </div>
                  <div className="text-[11px] font-mono tabular-nums text-[#5F666D]">
                    {analysis.fba.roiPct.toFixed(1)}% ROI
                  </div>
                </div>

                <div className="rounded-xl border border-[#E5E8E6] bg-[#F8F9F8] px-3 py-2">
                  <div className="text-[10px] font-semibold uppercase tracking-wider text-[#5F666D]">
                    FBM Net / ROI
                  </div>
                  <div
                    className={`text-sm font-extrabold font-mono tabular-nums mt-0.5 ${
                      analysis.fbm.netProfit >= Number(minProfitUsd)
                        ? "text-[#1D4ED8]"
                        : analysis.fbm.netProfit > 0
                        ? "text-[#B45309]"
                        : "text-[#B91C1C]"
                    }`}
                  >
                    {fmtMoney(analysis.fbm.netProfit)}
                  </div>
                  <div className="text-[11px] font-mono tabular-nums text-[#5F666D]">
                    {analysis.fbm.roiPct.toFixed(1)}% ROI
                  </div>
                </div>

                <div className="rounded-xl border border-[#E5E8E6] bg-[#F8F9F8] px-3 py-2">
                  <div className="text-[10px] font-semibold uppercase tracking-wider text-[#5F666D]">
                    Max Buy Cost
                  </div>
                  <div className="text-sm font-extrabold font-mono tabular-nums text-[#171A1D] mt-0.5">
                    {fmtMoney(
                      Math.max(
                        analysis.fba.maxBuyCostForTargetRoi,
                        analysis.fbm.maxBuyCostForTargetRoi
                      )
                    )}
                  </div>
                  <div className="text-[11px] text-[#5F666D]">
                    for {minRoiPct}% ROI
                  </div>
                </div>

                <div className="rounded-xl border border-[#E5E8E6] bg-[#F8F9F8] px-3 py-2">
                  <div className="text-[10px] font-semibold uppercase tracking-wider text-[#5F666D]">
                    Test Order Qty
                  </div>
                  <div className="text-sm font-extrabold font-mono tabular-nums text-[#171A1D] mt-0.5">
                    {analysis.recommendedTestOrderQty > 0
                      ? `${analysis.recommendedTestOrderQty} units`
                      : "0 (Skip)"}
                  </div>
                  <div className="text-[11px] font-mono tabular-nums text-[#5F666D]">
                    {analysis.recommendedTestOrderSpend > 0
                      ? fmtMoney(analysis.recommendedTestOrderSpend)
                      : "—"}
                  </div>
                </div>
              </div>
            </div>

            {/* Live Amazon Restriction Reasons & Tracker Status */}
            {(() => {
              const singleMatch = findGatingMatch(gatingEntries, {
                asin: liveSnapshot?.asin,
                identifier,
                brand: liveSnapshot?.brand,
              });
              const reasons = liveSnapshot?.gatingReasons ?? [];
              if (reasons.length === 0 && !singleMatch) return null;
              return (
                <div
                  className={`rounded-xl border p-3 text-xs space-y-1.5 ${
                    singleMatch?.status === "blocked" ||
                    currentGating === "not_eligible"
                      ? "bg-[#FEF2F2] border-[#FECACA] text-[#991B1B]"
                      : singleMatch?.status === "ungated"
                      ? "bg-[#ECFDF5] border-[#A7F3D0] text-[#065F46]"
                      : "bg-[#FFFBEB] border-[#FDE68A] text-[#92400E]"
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="font-bold flex items-center gap-1.5">
                      <ShieldAlert className="w-3.5 h-3.5" />
                      {singleMatch
                        ? `Gating Tracker: ${
                            GATING_STATUS_META[singleMatch.status].label
                          }${
                            singleMatch.scope === "brand" && singleMatch.brand
                              ? ` (${singleMatch.brand} — Entire Brand)`
                              : ""
                          }`
                        : "Amazon Restriction Details"}
                    </div>
                    {singleMatch &&
                      singleMatch.status !== "blocked" &&
                      singleMatch.requiredUnits && (
                        <span className="font-mono font-bold px-2 py-0.5 rounded-full bg-white/80 border border-current text-[11px]">
                          {singleMatch.unitsPurchased} /{" "}
                          {singleMatch.requiredUnits} units purchased
                        </span>
                      )}
                  </div>
                  {reasons.length > 0 && (
                    <ul className="list-disc pl-4 space-y-0.5 text-[11px]">
                      {reasons.map((msg, i) => (
                        <li key={i}>{msg}</li>
                      ))}
                    </ul>
                  )}
                  {singleMatch?.notes && (
                    <div className="text-[11px] italic">
                      Note: {singleMatch.notes}
                    </div>
                  )}
                </div>
              );
            })()}

            {/* 1-Click Research & Gating Action Links */}
            <div className="flex flex-wrap items-center justify-between gap-2 pt-3 border-t border-[#F0F2F1]">
              <div className="flex flex-wrap items-center gap-2">
                <a
                  href={
                    liveSnapshot?.gatingApprovalUrl ||
                    links.sellerCentralGatingUrl
                  }
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-[#FFFBEB] text-[#92400E] border border-[#FDE68A] hover:bg-[#FEF3C7] transition"
                >
                  <ShieldCheck className="w-3.5 h-3.5" />
                  {currentGating === "approval_required"
                    ? "Apply to Ungate in Seller Central"
                    : "Check Gating in Seller Central"}
                  <ExternalLink className="w-3 h-3" />
                </a>

                <button
                  type="button"
                  onClick={() => {
                    const existing = findGatingMatch(gatingEntries, {
                      asin: liveSnapshot?.asin,
                      identifier,
                      brand: liveSnapshot?.brand,
                    });
                    setGatingModalDraft({
                      asin: liveSnapshot?.asin ?? null,
                      upc:
                        identifier.trim() &&
                        identifier.trim() !== liveSnapshot?.asin
                          ? identifier.trim()
                          : null,
                      title: title.trim() || identifier.trim() || "Amazon Item",
                      brand: liveSnapshot?.brand ?? null,
                      reasons: liveSnapshot?.gatingReasons ?? [],
                      approvalUrl:
                        liveSnapshot?.gatingApprovalUrl ??
                        links.sellerCentralGatingUrl,
                      defaultStatus:
                        currentGating === "not_eligible" ? "blocked" : "apply",
                      existing,
                    });
                  }}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-[#FEF2F2] text-[#B91C1C] border border-[#FECACA] hover:bg-[#FEE2E2] transition cursor-pointer"
                >
                  <Ban className="w-3.5 h-3.5" />
                  Block / Track Gate Qty
                </button>

                <a
                  href={links.keepaUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-[#EFF6FF] text-[#1D4ED8] border border-[#BFDBFE] hover:bg-[#DBEAFE] transition"
                >
                  <TrendingUp className="w-3.5 h-3.5" />
                  Keepa Rank/Price History
                  <ExternalLink className="w-3 h-3" />
                </a>

                <a
                  href={links.revenueCalculatorUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-[#F8F9F8] text-[#374151] border border-[#E5E8E6] hover:bg-[#F2F4F3] transition"
                >
                  <Calculator className="w-3.5 h-3.5" />
                  Amazon Fee Calc
                  <ExternalLink className="w-3 h-3" />
                </a>

                <a
                  href={links.amazonUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-[#F8F9F8] text-[#374151] border border-[#E5E8E6] hover:bg-[#F2F4F3] transition"
                >
                  Amazon Listing
                  <ExternalLink className="w-3 h-3" />
                </a>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={handleAddToShortlist}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold border border-[#DCE1DF] bg-white text-[#171A1D] hover:border-[#0F766E] hover:text-[#0F766E] transition cursor-pointer"
                >
                  <PackagePlus className="w-3.5 h-3.5" />
                  Save to Shortlist
                </button>
                <button
                  type="button"
                  onClick={() => void handleSaveDraftToCommandCenter()}
                  disabled={isSavingInventory}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-[#0F766E] text-white hover:bg-[#0D655E] disabled:opacity-50 transition cursor-pointer"
                >
                  {isSavingInventory ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Check className="w-3.5 h-3.5" />
                  )}
                  Save to Inventory Drafts
                </button>
              </div>
            </div>

            {saveNotice && (
              <p className="text-xs font-medium text-[#047857]">{saveNotice}</p>
            )}
          </div>

          {/* Two-Column Detail Grid */}
          <div className="grid grid-cols-1 xl:grid-cols-12 gap-4">
            {/* LEFT: Product, Cost & Dimension Inputs */}
            <div className="xl:col-span-5 space-y-4">
              <div className="bg-white border border-[#E5E8E6] rounded-2xl p-4 space-y-3">
                <h3 className="text-xs font-bold uppercase tracking-wider text-[#5F666D]">
                  Item, Cost &amp; Rank Inputs
                </h3>

                <div>
                  <label className="block text-[11px] font-semibold text-[#374151] mb-1">
                    Product Title
                  </label>
                  <input
                    type="text"
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                    className="w-full px-3 py-2 rounded-xl border border-[#DCE1DF] bg-[#F8F9F8] text-xs text-[#171A1D] focus:outline-none focus:bg-white focus:border-[#0F766E]"
                  />
                </div>

                <div>
                  <label className="block text-[11px] font-semibold text-[#374151] mb-1">
                    Amazon Category (Sets Referral Fee &amp; BSR Cutoffs)
                  </label>
                  <select
                    value={category}
                    onChange={(e) =>
                      setCategory(e.target.value as AmazonCategoryKey)
                    }
                    className="w-full px-3 py-2 rounded-xl border border-[#DCE1DF] bg-white text-xs text-[#171A1D] focus:outline-none focus:border-[#0F766E]"
                  >
                    {AMAZON_CATEGORY_LIST.map((cat) => (
                      <option key={cat.key} value={cat.key}>
                        {cat.label} ({cat.referralLabel})
                      </option>
                    ))}
                  </select>
                  <p className="text-[11px] text-[#5F666D] mt-1">
                    {AMAZON_CATEGORIES[category].gatingNote}
                  </p>
                </div>

                <div className="grid grid-cols-3 gap-2">
                  <div>
                    <label className="block text-[11px] font-semibold text-[#374151] mb-1">
                      Buy Box / Sale ($)
                    </label>
                    <input
                      type="number"
                      step="0.01"
                      value={salePrice}
                      onChange={(e) => setSalePrice(e.target.value)}
                      className="w-full px-2.5 py-2 rounded-xl border border-[#DCE1DF] bg-[#F8F9F8] text-xs font-mono tabular-nums focus:bg-white focus:border-[#0F766E] focus:outline-none"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-semibold text-[#374151] mb-1">
                      Unit Buy Cost ($)
                    </label>
                    <input
                      type="number"
                      step="0.01"
                      value={unitCost}
                      onChange={(e) => setUnitCost(e.target.value)}
                      className="w-full px-2.5 py-2 rounded-xl border border-[#DCE1DF] bg-[#F8F9F8] text-xs font-mono tabular-nums focus:bg-white focus:border-[#0F766E] focus:outline-none"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-semibold text-[#374151] mb-1">
                      Bundle Pack Qty
                    </label>
                    <input
                      type="number"
                      min="1"
                      step="1"
                      value={packSize}
                      onChange={(e) => setPackSize(e.target.value)}
                      className="w-full px-2.5 py-2 rounded-xl border border-[#DCE1DF] bg-[#F8F9F8] text-xs font-mono tabular-nums focus:bg-white focus:border-[#0F766E] focus:outline-none"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label className="block text-[11px] font-semibold text-[#374151] mb-1">
                      Sales Rank (BSR #)
                    </label>
                    <input
                      type="number"
                      min="1"
                      value={bsr}
                      onChange={(e) => setBsr(e.target.value)}
                      placeholder="e.g. 18500"
                      className="w-full px-2.5 py-2 rounded-xl border border-[#DCE1DF] bg-[#F8F9F8] text-xs font-mono tabular-nums focus:bg-white focus:border-[#0F766E] focus:outline-none"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-semibold text-[#374151] mb-1">
                      Competing FBA Sellers
                    </label>
                    <input
                      type="number"
                      min="0"
                      value={fbaSellerCount}
                      onChange={(e) => setFbaSellerCount(e.target.value)}
                      placeholder="e.g. 5"
                      className="w-full px-2.5 py-2 rounded-xl border border-[#DCE1DF] bg-[#F8F9F8] text-xs font-mono tabular-nums focus:bg-white focus:border-[#0F766E] focus:outline-none"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 items-center pt-1">
                  <div>
                    <label className="block text-[11px] font-semibold text-[#374151] mb-1">
                      Account Gating Status
                    </label>
                    <select
                      value={currentGating}
                      onChange={(e) => {
                        setLiveSnapshot(null);
                        setManualGating(e.target.value as AmazonGatingStatus);
                      }}
                      className="w-full px-2.5 py-2 rounded-xl border border-[#DCE1DF] bg-white text-xs text-[#171A1D] focus:outline-none focus:border-[#0F766E]"
                    >
                      <option value="unknown">Not Checked Yet</option>
                      <option value="ungated">Ungated (Approved)</option>
                      <option value="approval_required">
                        Gated — Approval Required
                      </option>
                      <option value="not_eligible">Not Eligible</option>
                    </select>
                  </div>

                  <label className="flex items-center gap-2 text-xs font-medium text-[#374151] pt-4 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={amazonOnListing}
                      onChange={(e) => setAmazonOnListing(e.target.checked)}
                      className="rounded border-[#CBD5E1] text-[#0F766E] focus:ring-[#0F766E]"
                    />
                    Amazon Retail is on listing
                  </label>
                </div>

                {/* Package Dimensions (Amazon uses L*W*H/139 for FBA DIM weight) */}
                <div className="pt-2 border-t border-[#F0F2F1] space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-[11px] font-bold uppercase tracking-wider text-[#5F666D]">
                      Package Dimensions &amp; Weight
                    </span>
                    <span className="text-[11px] font-mono text-[#0F766E] font-semibold">
                      {analysis.sizeTier.tierLabel} ·{" "}
                      {analysis.sizeTier.cubicFt.toFixed(2)} ft³
                    </span>
                  </div>
                  <div className="grid grid-cols-4 gap-2">
                    <div>
                      <label className="block text-[10px] font-semibold text-[#5F666D] mb-0.5">
                        Weight (oz)
                      </label>
                      <input
                        type="number"
                        step="0.1"
                        value={weightOz}
                        onChange={(e) => setWeightOz(e.target.value)}
                        className="w-full px-2 py-1.5 rounded-lg border border-[#DCE1DF] bg-[#F8F9F8] text-xs font-mono tabular-nums focus:bg-white focus:border-[#0F766E] focus:outline-none"
                      />
                    </div>
                    <div>
                      <label className="block text-[10px] font-semibold text-[#5F666D] mb-0.5">
                        L (in)
                      </label>
                      <input
                        type="number"
                        step="0.1"
                        value={lengthIn}
                        onChange={(e) => setLengthIn(e.target.value)}
                        className="w-full px-2 py-1.5 rounded-lg border border-[#DCE1DF] bg-[#F8F9F8] text-xs font-mono tabular-nums focus:bg-white focus:border-[#0F766E] focus:outline-none"
                      />
                    </div>
                    <div>
                      <label className="block text-[10px] font-semibold text-[#5F666D] mb-0.5">
                        W (in)
                      </label>
                      <input
                        type="number"
                        step="0.1"
                        value={widthIn}
                        onChange={(e) => setWidthIn(e.target.value)}
                        className="w-full px-2 py-1.5 rounded-lg border border-[#DCE1DF] bg-[#F8F9F8] text-xs font-mono tabular-nums focus:bg-white focus:border-[#0F766E] focus:outline-none"
                      />
                    </div>
                    <div>
                      <label className="block text-[10px] font-semibold text-[#5F666D] mb-0.5">
                        H (in)
                      </label>
                      <input
                        type="number"
                        step="0.1"
                        value={heightIn}
                        onChange={(e) => setHeightIn(e.target.value)}
                        className="w-full px-2 py-1.5 rounded-lg border border-[#DCE1DF] bg-[#F8F9F8] text-xs font-mono tabular-nums focus:bg-white focus:border-[#0F766E] focus:outline-none"
                      />
                    </div>
                  </div>
                  <p className="text-[11px] text-[#5F666D]">
                    Unit: {analysis.sizeTier.unitWeightLb.toFixed(2)} lb · FBA
                    DIM (÷139): {analysis.sizeTier.dimWeightLb.toFixed(2)} lb ·
                    Billable: {analysis.sizeTier.billableWeightLb.toFixed(2)} lb
                  </p>
                </div>

                {/* Collapsible Hidden Fees & Target Thresholds */}
                <div className="pt-2 border-t border-[#F0F2F1]">
                  <button
                    type="button"
                    onClick={() => setShowAdvancedFees((v) => !v)}
                    className="w-full flex items-center justify-between text-xs font-semibold text-[#0F766E] hover:underline cursor-pointer"
                  >
                    <span>
                      Hidden FBA Costs &amp; Buy Targets (Min ${minProfitUsd} ·{" "}
                      {minRoiPct}% ROI)
                    </span>
                    <span>{showAdvancedFees ? "Hide" : "Adjust"}</span>
                  </button>

                  {showAdvancedFees && (
                    <div className="mt-3 space-y-2.5 text-xs">
                      <div className="grid grid-cols-3 gap-2">
                        <div>
                          <label className="block text-[10px] font-semibold text-[#5F666D] mb-0.5">
                            Inbound $/lb
                          </label>
                          <input
                            type="number"
                            step="0.05"
                            value={inboundPerLb}
                            onChange={(e) => setInboundPerLb(e.target.value)}
                            className="w-full px-2 py-1.5 rounded-lg border border-[#DCE1DF] bg-[#F8F9F8] font-mono"
                          />
                        </div>
                        <div>
                          <label className="block text-[10px] font-semibold text-[#5F666D] mb-0.5">
                            Placement $/u
                          </label>
                          <input
                            type="number"
                            step="0.05"
                            value={inboundPlacement}
                            onChange={(e) =>
                              setInboundPlacement(e.target.value)
                            }
                            className="w-full px-2 py-1.5 rounded-lg border border-[#DCE1DF] bg-[#F8F9F8] font-mono"
                          />
                        </div>
                        <div>
                          <label className="block text-[10px] font-semibold text-[#5F666D] mb-0.5">
                            FBA Prep $/u
                          </label>
                          <input
                            type="number"
                            step="0.05"
                            value={prepCost}
                            onChange={(e) => setPrepCost(e.target.value)}
                            className="w-full px-2 py-1.5 rounded-lg border border-[#DCE1DF] bg-[#F8F9F8] font-mono"
                          />
                        </div>
                      </div>

                      <div className="grid grid-cols-3 gap-2">
                        <div>
                          <label className="block text-[10px] font-semibold text-[#5F666D] mb-0.5">
                            FBM Box/Tape $
                          </label>
                          <input
                            type="number"
                            step="0.05"
                            value={fbmSupplies}
                            onChange={(e) => setFbmSupplies(e.target.value)}
                            className="w-full px-2 py-1.5 rounded-lg border border-[#DCE1DF] bg-[#F8F9F8] font-mono"
                          />
                        </div>
                        <div>
                          <label className="block text-[10px] font-semibold text-[#5F666D] mb-0.5">
                            Return Buffer %
                          </label>
                          <input
                            type="number"
                            step="0.5"
                            value={returnReservePct}
                            onChange={(e) =>
                              setReturnReservePct(e.target.value)
                            }
                            className="w-full px-2 py-1.5 rounded-lg border border-[#DCE1DF] bg-[#F8F9F8] font-mono"
                          />
                        </div>
                        <div>
                          <label className="block text-[10px] font-semibold text-[#5F666D] mb-0.5">
                            Max FBA Days
                          </label>
                          <input
                            type="number"
                            step="10"
                            value={maxFbaDays}
                            onChange={(e) => setMaxFbaDays(e.target.value)}
                            className="w-full px-2 py-1.5 rounded-lg border border-[#DCE1DF] bg-[#F8F9F8] font-mono"
                          />
                        </div>
                      </div>

                      <div className="grid grid-cols-2 gap-2">
                        <div>
                          <label className="block text-[10px] font-semibold text-[#5F666D] mb-0.5">
                            Min Net Profit ($)
                          </label>
                          <input
                            type="number"
                            step="0.5"
                            value={minProfitUsd}
                            onChange={(e) => setMinProfitUsd(e.target.value)}
                            className="w-full px-2 py-1.5 rounded-lg border border-[#DCE1DF] bg-[#F8F9F8] font-mono"
                          />
                        </div>
                        <div>
                          <label className="block text-[10px] font-semibold text-[#5F666D] mb-0.5">
                            Min Target ROI (%)
                          </label>
                          <input
                            type="number"
                            step="5"
                            value={minRoiPct}
                            onChange={(e) => setMinRoiPct(e.target.value)}
                            className="w-full px-2 py-1.5 rounded-lg border border-[#DCE1DF] bg-[#F8F9F8] font-mono"
                          />
                        </div>
                      </div>

                      <div className="flex flex-wrap gap-4 pt-1">
                        <label className="flex items-center gap-1.5 text-[11px] font-medium text-[#374151] cursor-pointer">
                          <input
                            type="checkbox"
                            checked={isPeakSeason}
                            onChange={(e) => setIsPeakSeason(e.target.checked)}
                          />
                          Q4 Peak Storage &amp; FBA Surcharge (Oct–Dec)
                        </label>
                        <label className="flex items-center gap-1.5 text-[11px] font-medium text-[#374151] cursor-pointer">
                          <input
                            type="checkbox"
                            checked={
                              isMediaMailEligible ||
                              AMAZON_CATEGORIES[category].isMedia
                            }
                            onChange={(e) =>
                              setIsMediaMailEligible(e.target.checked)
                            }
                          />
                          USPS Media Mail Eligible (FBM)
                        </label>
                      </div>
                    </div>
                  )}
                </div>
              </div>
            </div>

            {/* RIGHT: BSR Velocity + Side-by-Side FBA vs FBM Table + Warnings */}
            <div className="xl:col-span-7 space-y-4">
              {/* BSR Sales Velocity Card */}
              <div className="bg-white border border-[#E5E8E6] rounded-2xl p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <BarChart3 className="w-4 h-4 text-[#0F766E]" />
                    <h3 className="text-xs font-bold uppercase tracking-wider text-[#5F666D]">
                      Sales Rank (BSR) &amp; Velocity Analysis
                    </h3>
                  </div>
                  <span
                    className={`px-2.5 py-0.5 rounded-full text-[11px] font-bold ${
                      analysis.velocity.grade === "rocket" ||
                      analysis.velocity.grade === "fast_fba"
                        ? "bg-[#ECFDF5] text-[#047857]"
                        : analysis.velocity.grade === "moderate_fba"
                        ? "bg-[#FFFBEB] text-[#B45309]"
                        : "bg-[#EFF6FF] text-[#1D4ED8]"
                    }`}
                  >
                    {analysis.velocity.gradeLabel}
                  </span>
                </div>

                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                  <div className="rounded-xl bg-[#F8F9F8] border border-[#E5E8E6] p-2.5">
                    <div className="text-[10px] font-semibold uppercase text-[#5F666D]">
                      Category BSR
                    </div>
                    <div className="text-sm font-bold font-mono tabular-nums text-[#171A1D] mt-0.5">
                      {analysis.velocity.bsr
                        ? `#${fmtInt(analysis.velocity.bsr)}`
                        : "—"}
                    </div>
                    <div className="text-[10px] text-[#5F666D]">
                      {analysis.velocity.topPercent !== null
                        ? `Top ${analysis.velocity.topPercent}%`
                        : "Enter rank"}
                    </div>
                  </div>

                  <div className="rounded-xl bg-[#F8F9F8] border border-[#E5E8E6] p-2.5">
                    <div className="text-[10px] font-semibold uppercase text-[#5F666D]">
                      Est. Monthly Sales
                    </div>
                    <div className="text-sm font-bold font-mono tabular-nums text-[#171A1D] mt-0.5">
                      {analysis.velocity.estMonthlySalesLow !== null
                        ? `${analysis.velocity.estMonthlySalesLow}–${analysis.velocity.estMonthlySalesHigh}`
                        : "—"}
                    </div>
                    <div className="text-[10px] text-[#5F666D]">
                      total listing/mo
                    </div>
                  </div>

                  <div className="rounded-xl bg-[#F8F9F8] border border-[#E5E8E6] p-2.5">
                    <div className="text-[10px] font-semibold uppercase text-[#5F666D]">
                      Est. Days to Sell
                    </div>
                    <div
                      className={`text-sm font-bold font-mono tabular-nums mt-0.5 ${
                        analysis.velocity.agedStorageRisk
                          ? "text-[#B91C1C]"
                          : "text-[#171A1D]"
                      }`}
                    >
                      {analysis.velocity.estDaysToSell !== null
                        ? `~${analysis.velocity.estDaysToSell} days`
                        : "—"}
                    </div>
                    <div className="text-[10px] text-[#5F666D]">
                      your Buy Box share
                    </div>
                  </div>

                  <div className="rounded-xl bg-[#F8F9F8] border border-[#E5E8E6] p-2.5">
                    <div className="text-[10px] font-semibold uppercase text-[#5F666D]">
                      FBA Safe Cutoff
                    </div>
                    <div className="text-sm font-bold font-mono tabular-nums text-[#0F766E] mt-0.5">
                      ≤#{fmtInt(AMAZON_CATEGORIES[category].fbaSafeMaxBsr)}
                    </div>
                    <div className="text-[10px] text-[#5F666D]">
                      FBM up to #{fmtInt(AMAZON_CATEGORIES[category].fbmMaxBsr)}
                    </div>
                  </div>
                </div>

                <p className="text-xs text-[#4B5563]">
                  {analysis.velocity.guidance}
                </p>
              </div>

              {/* Side-by-Side FBA vs FBM Itemized Fee Breakdown */}
              <div className="bg-white border border-[#E5E8E6] rounded-2xl overflow-hidden">
                <div className="px-4 py-3 border-b border-[#E5E8E6] flex items-center justify-between">
                  <h3 className="text-xs font-bold uppercase tracking-wider text-[#5F666D]">
                    Complete All-In Fee Breakdown: FBA vs. FBM
                  </h3>
                  <span className="text-[11px] text-[#5F666D]">
                    FBM uses cheapest Ground/Media/UPS/FedEx (no USPS Priority)
                  </span>
                </div>

                <div className="overflow-x-auto">
                  <table className="w-full text-xs">
                    <thead>
                      <tr className="bg-[#F8F9F8] border-b border-[#E5E8E6] text-[11px] text-[#5F666D]">
                        <th className="text-left font-semibold py-2.5 px-4">
                          Line Item
                        </th>
                        <th className="text-right font-semibold py-2.5 px-4">
                          Amazon FBA
                        </th>
                        <th className="text-right font-semibold py-2.5 px-4">
                          Amazon FBM
                        </th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#F0F2F1] font-mono tabular-nums">
                      <tr>
                        <td className="py-2 px-4 font-sans text-[#171A1D] font-medium">
                          Target Sale / Buy Box Price
                        </td>
                        <td className="py-2 px-4 text-right font-semibold text-[#171A1D]">
                          {fmtMoney(analysis.salePrice)}
                        </td>
                        <td className="py-2 px-4 text-right font-semibold text-[#171A1D]">
                          {fmtMoney(analysis.salePrice)}
                        </td>
                      </tr>
                      <tr>
                        <td className="py-2 px-4 font-sans text-[#4B5563]">
                          Product Cost (COGS
                          {Number(packSize) > 1 ? ` × ${packSize}-pack` : ""})
                        </td>
                        <td className="py-2 px-4 text-right text-[#4B5563]">
                          -{fmtMoney(analysis.effectiveUnitCost)}
                        </td>
                        <td className="py-2 px-4 text-right text-[#4B5563]">
                          -{fmtMoney(analysis.effectiveUnitCost)}
                        </td>
                      </tr>
                      <tr>
                        <td className="py-2 px-4 font-sans text-[#4B5563]">
                          Amazon Referral Fee (
                          {analysis.fba.referralEffectivePct}%)
                        </td>
                        <td className="py-2 px-4 text-right text-[#B91C1C]">
                          -{fmtMoney(analysis.fba.referralFee)}
                        </td>
                        <td className="py-2 px-4 text-right text-[#B91C1C]">
                          -{fmtMoney(analysis.fbm.referralFee)}
                        </td>
                      </tr>
                      {analysis.fba.variableClosingFee > 0 && (
                        <tr>
                          <td className="py-2 px-4 font-sans text-[#4B5563]">
                            Variable Closing Fee (Media/Books)
                          </td>
                          <td className="py-2 px-4 text-right text-[#B91C1C]">
                            -{fmtMoney(analysis.fba.variableClosingFee)}
                          </td>
                          <td className="py-2 px-4 text-right text-[#B91C1C]">
                            -{fmtMoney(analysis.fbm.variableClosingFee)}
                          </td>
                        </tr>
                      )}
                      <tr>
                        <td className="py-2 px-4 font-sans text-[#4B5563]">
                          <div>Fulfillment / Outbound Shipping</div>
                          <div className="text-[10px] text-[#5F666D]">
                            FBA: {analysis.fba.fulfillmentNote} · FBM:{" "}
                            {analysis.fbm.fulfillmentNote}
                          </div>
                        </td>
                        <td className="py-2 px-4 text-right text-[#B91C1C]">
                          -{fmtMoney(analysis.fba.fulfillmentOrShippingFee)}
                        </td>
                        <td className="py-2 px-4 text-right text-[#B91C1C]">
                          -{fmtMoney(analysis.fbm.fulfillmentOrShippingFee)}
                        </td>
                      </tr>
                      <tr>
                        <td className="py-2 px-4 font-sans text-[#4B5563]">
                          Monthly Storage ({analysis.fba.storageMonthsAssumed}{" "}
                          mo est.{isPeakSeason ? " · Q4 Peak" : ""})
                        </td>
                        <td className="py-2 px-4 text-right text-[#B91C1C]">
                          -{fmtMoney(analysis.fba.monthlyStorageFee)}
                        </td>
                        <td className="py-2 px-4 text-right text-[#047857]">
                          $0.00
                        </td>
                      </tr>
                      <tr>
                        <td className="py-2 px-4 font-sans text-[#4B5563]">
                          Inbound Shipping + Placement to FBA
                        </td>
                        <td className="py-2 px-4 text-right text-[#B91C1C]">
                          -
                          {fmtMoney(
                            analysis.fba.inboundShippingFee +
                              analysis.fba.inboundPlacementFee
                          )}
                        </td>
                        <td className="py-2 px-4 text-right text-[#047857]">
                          $0.00
                        </td>
                      </tr>
                      <tr>
                        <td className="py-2 px-4 font-sans text-[#4B5563]">
                          Prep / FNSKU Label / Packing Supplies
                        </td>
                        <td className="py-2 px-4 text-right text-[#4B5563]">
                          -{fmtMoney(analysis.fba.prepAndSuppliesCost)}
                        </td>
                        <td className="py-2 px-4 text-right text-[#4B5563]">
                          -{fmtMoney(analysis.fbm.prepAndSuppliesCost)}
                        </td>
                      </tr>
                      <tr>
                        <td className="py-2 px-4 font-sans text-[#4B5563]">
                          Return / Damage Reserve ({returnReservePct}%)
                        </td>
                        <td className="py-2 px-4 text-right text-[#4B5563]">
                          -{fmtMoney(analysis.fba.returnReserveFee)}
                        </td>
                        <td className="py-2 px-4 text-right text-[#4B5563]">
                          -{fmtMoney(analysis.fbm.returnReserveFee)}
                        </td>
                      </tr>
                      <tr className="bg-[#F8F9F8] font-bold">
                        <td className="py-2.5 px-4 font-sans text-[#171A1D]">
                          True Net Profit (After Everything)
                        </td>
                        <td
                          className={`py-2.5 px-4 text-right text-sm ${
                            analysis.fba.netProfit >= Number(minProfitUsd)
                              ? "text-[#047857]"
                              : analysis.fba.netProfit > 0
                              ? "text-[#B45309]"
                              : "text-[#B91C1C]"
                          }`}
                        >
                          {fmtMoney(analysis.fba.netProfit)}
                        </td>
                        <td
                          className={`py-2.5 px-4 text-right text-sm ${
                            analysis.fbm.netProfit >= Number(minProfitUsd)
                              ? "text-[#1D4ED8]"
                              : analysis.fbm.netProfit > 0
                              ? "text-[#B45309]"
                              : "text-[#B91C1C]"
                          }`}
                        >
                          {fmtMoney(analysis.fbm.netProfit)}
                        </td>
                      </tr>
                      <tr>
                        <td className="py-2 px-4 font-sans text-[#5F666D]">
                          ROI % / Net Margin %
                        </td>
                        <td className="py-2 px-4 text-right text-[#171A1D]">
                          {analysis.fba.roiPct.toFixed(1)}% /{" "}
                          {analysis.fba.marginPct.toFixed(1)}%
                        </td>
                        <td className="py-2 px-4 text-right text-[#171A1D]">
                          {analysis.fbm.roiPct.toFixed(1)}% /{" "}
                          {analysis.fbm.marginPct.toFixed(1)}%
                        </td>
                      </tr>
                      <tr>
                        <td className="py-2 px-4 font-sans text-[#5F666D]">
                          Breakeven Price / Max Buy Cost
                        </td>
                        <td className="py-2 px-4 text-right text-[#5F666D]">
                          {fmtMoney(analysis.fba.breakevenPrice)} /{" "}
                          <span className="text-[#171A1D] font-semibold">
                            {fmtMoney(analysis.fba.maxBuyCostForTargetRoi)}
                          </span>
                        </td>
                        <td className="py-2 px-4 text-right text-[#5F666D]">
                          {fmtMoney(analysis.fbm.breakevenPrice)} /{" "}
                          <span className="text-[#171A1D] font-semibold">
                            {fmtMoney(analysis.fbm.maxBuyCostForTargetRoi)}
                          </span>
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </div>

              {/* Risk & Compliance Warnings */}
              {analysis.warnings.length > 0 && (
                <div className="rounded-2xl border border-[#FDE68A] bg-[#FFFBEB] p-3.5 space-y-1.5">
                  <div className="flex items-center gap-1.5 text-xs font-bold text-[#92400E]">
                    <AlertTriangle className="w-4 h-4" />
                    Risk &amp; Verification Watch-Outs
                  </div>
                  <ul className="list-disc list-inside space-y-1 text-xs text-[#92400E]">
                    {analysis.warnings.map((w, idx) => (
                      <li key={idx}>{w}</li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          </div>

          {/* Saved Sourcing Shortlist */}
          {shortlist.length > 0 && (
            <div className="bg-white border border-[#E5E8E6] rounded-2xl overflow-hidden">
              <div className="px-4 py-3 border-b border-[#E5E8E6] flex items-center justify-between">
                <h3 className="text-xs font-bold uppercase tracking-wider text-[#5F666D]">
                  Saved Amazon Sourcing Shortlist ({shortlist.length})
                </h3>
                <button
                  type="button"
                  onClick={() => setShortlist([])}
                  className="text-[11px] font-semibold text-[#B91C1C] hover:underline cursor-pointer"
                >
                  Clear All
                </button>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="bg-[#F8F9F8] border-b border-[#E5E8E6] text-[11px] text-[#5F666D]">
                      <th className="text-left py-2 px-3">Product</th>
                      <th className="text-right py-2 px-3">Cost</th>
                      <th className="text-right py-2 px-3">Sale</th>
                      <th className="text-right py-2 px-3">BSR</th>
                      <th className="text-right py-2 px-3">FBA Net / ROI</th>
                      <th className="text-right py-2 px-3">FBM Net / ROI</th>
                      <th className="text-left py-2 px-3">Verdict</th>
                      <th className="text-right py-2 px-3">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#F0F2F1]">
                    {shortlist.map((item) => (
                      <tr key={item.id} className="hover:bg-[#F8F9F8]">
                        <td className="py-2 px-3">
                          <div className="font-semibold text-[#171A1D] line-clamp-1">
                            {item.title}
                          </div>
                          <div className="text-[10px] font-mono text-[#5F666D]">
                            {item.identifier} ·{" "}
                            {AMAZON_CATEGORIES[item.category].label}
                          </div>
                        </td>
                        <td className="py-2 px-3 text-right font-mono">
                          {fmtMoney(item.unitCost * item.packSize)}
                        </td>
                        <td className="py-2 px-3 text-right font-mono">
                          {fmtMoney(item.salePrice)}
                        </td>
                        <td className="py-2 px-3 text-right font-mono">
                          {item.bsr ? `#${fmtInt(item.bsr)}` : "—"}
                        </td>
                        <td className="py-2 px-3 text-right font-mono">
                          {fmtMoney(item.fbaNetProfit)} ({item.fbaRoiPct}%)
                        </td>
                        <td className="py-2 px-3 text-right font-mono">
                          {fmtMoney(item.fbmNetProfit)} ({item.fbmRoiPct}%)
                        </td>
                        <td className="py-2 px-3">
                          <span
                            className={`inline-block px-2 py-0.5 rounded-full text-[10px] font-bold border ${getVerdictBadgeClasses(
                              item.verdict
                            )}`}
                          >
                            {item.verdict.replace("_", " ")}
                          </span>
                        </td>
                        <td className="py-2 px-3 text-right">
                          <div className="inline-flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => {
                                setLiveSnapshot(null);
                                setIdentifier(item.identifier);
                                setTitle(item.title);
                                setCategory(item.category);
                                setCondition(item.condition);
                                setUnitCost(String(item.unitCost));
                                setPackSize(String(item.packSize));
                                setSalePrice(String(item.salePrice));
                                setBsr(item.bsr ? String(item.bsr) : "");
                                setWeightOz(String(item.weightOz));
                                setLengthIn(String(item.lengthIn));
                                setWidthIn(String(item.widthIn));
                                setHeightIn(String(item.heightIn));
                                setManualGating(item.gatingStatus);
                                setFbaSellerCount(
                                  item.fbaSellerCount !== null
                                    ? String(item.fbaSellerCount)
                                    : ""
                                );
                                setAmazonOnListing(item.amazonOnListing);
                              }}
                              className="px-2 py-1 rounded-md bg-[#F2F4F3] text-[#171A1D] hover:bg-[#ECFDF5] hover:text-[#0F766E] text-[11px] font-semibold cursor-pointer"
                            >
                              Load
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                setShortlist((prev) =>
                                  prev.filter((x) => x.id !== item.id)
                                )
                              }
                              className="p-1 rounded-md text-[#5F666D] hover:text-[#B91C1C] cursor-pointer"
                              aria-label="Remove from shortlist"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}

      {/* ================================================================= */}
      {/* SUB-TAB 2: BULK WHOLESALE / DISTRIBUTOR CSV SCANNER               */}
      {/* ================================================================= */}
      {subTab === "bulk" && (
        <div className="space-y-4">
          {/* Upload & Column Mapping Card */}
          <div className="bg-white border border-[#E5E8E6] rounded-2xl p-4 sm:p-5 space-y-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="text-sm font-bold text-[#171A1D]">
                    Bulk Wholesale Price Sheet &amp; Manifest Scanner
                  </h3>
                  {(eeItems || csvRows.length > 0 || bulkResults.length > 0) && (
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[#ECFDF5] text-[#047857] border border-[#A7F3D0] text-[10px] font-semibold">
                      Auto-saved locally
                      {lastScannedAt
                        ? ` · ${new Date(lastScannedAt).toLocaleTimeString([], {
                            hour: "numeric",
                            minute: "2-digit",
                          })}`
                        : ""}
                    </span>
                  )}
                </div>
                <p className="text-xs text-[#5F666D] mt-0.5">
                  Upload any distributor <strong>.xlsx</strong> or{" "}
                  <strong>.csv</strong> catalog (auto-detects{" "}
                  <strong>EE Distribution</strong> feeds — stripping out-of-stock,
                  Amazon-restricted, and assortment cases automatically).{" "}
                  {spStatus?.configured
                    ? "SP-API is live — each row will automatically pull Amazon Buy Box, BSR, your gating status, and exact FBA/FBM fees."
                    : "Before SP-API is connected, EE Distribution sheets use keystone 2× wholesale retail estimates so you can immediately rank deep-sale SKUs and click Keepa/Gate links."}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {(eeItems || csvRows.length > 0 || bulkResults.length > 0) && (
                  <button
                    type="button"
                    onClick={() => void handleClearSavedWorkspace()}
                    className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-[#FECACA] bg-[#FEF2F2] text-xs font-semibold text-[#B91C1C] hover:bg-[#FEE2E2] transition cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    Clear Saved
                  </button>
                )}
                <button
                  type="button"
                  onClick={() =>
                    ingestCsvString(
                      "sample-us-distributor-sheet.csv",
                      SAMPLE_WHOLESALE_CSV
                    )
                  }
                  className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-[#DCE1DF] bg-[#F8F9F8] text-xs font-semibold text-[#171A1D] hover:border-[#0F766E] hover:text-[#0F766E] transition cursor-pointer"
                >
                  <Sparkles className="w-3.5 h-3.5" />
                  Load Sample Sheet
                </button>
                <button
                  type="button"
                  onClick={() => csvFileInputRef.current?.click()}
                  disabled={isParsingSheet}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-[#0F766E] text-white text-xs font-semibold hover:bg-[#0D655E] disabled:opacity-50 transition cursor-pointer"
                >
                  {isParsingSheet ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Upload className="w-3.5 h-3.5" />
                  )}
                  {isParsingSheet
                    ? "Parsing Spreadsheet..."
                    : "Upload Supplier XLSX / CSV"}
                </button>
                <input
                  ref={csvFileInputRef}
                  type="file"
                  className="hidden"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) void handleSheetFileUpload(f);
                    e.target.value = "";
                  }}
                />
              </div>
            </div>

            {/* Drag-and-Drop Upload Zone (macOS/Safari-friendly — never greys out .xlsx) */}
            <div
              onDragOver={(e) => {
                e.preventDefault();
                setIsDraggingFile(true);
              }}
              onDragLeave={() => setIsDraggingFile(false)}
              onDrop={(e) => {
                e.preventDefault();
                setIsDraggingFile(false);
                const f = e.dataTransfer.files?.[0];
                if (f) void handleSheetFileUpload(f);
              }}
              onClick={() => csvFileInputRef.current?.click()}
              className={`rounded-xl border-2 border-dashed px-4 py-4 text-center transition cursor-pointer ${
                isDraggingFile
                  ? "border-[#0F766E] bg-[#ECFDF5]"
                  : "border-[#DCE1DF] bg-[#F8F9F8] hover:border-[#0F766E]/60 hover:bg-[#ECFDF5]/40"
              }`}
            >
              <div className="flex flex-col sm:flex-row items-center justify-center gap-2 text-xs text-[#4B5563]">
                <Upload className="w-4 h-4 text-[#0F766E]" />
                <span>
                  <strong>Drag &amp; drop</strong> your{" "}
                  <code className="px-1 py-0.5 rounded bg-white border border-[#E5E8E6] font-mono text-[11px]">
                    .xlsx
                  </code>{" "}
                  or{" "}
                  <code className="px-1 py-0.5 rounded bg-white border border-[#E5E8E6] font-mono text-[11px]">
                    .csv
                  </code>{" "}
                  distributor catalog here, or{" "}
                  <span className="text-[#0F766E] font-semibold underline">
                    click to browse
                  </span>
                </span>
              </div>
            </div>

            {bulkError && (
              <div className="rounded-xl border border-[#FECACA] bg-[#FEF2F2] px-3 py-2 text-xs text-[#B91C1C]">
                {bulkError}
              </div>
            )}

            {/* EE Distribution Auto-Detected Smart Filter Panel */}
            {eeItems && eeStats && (
              <div className="rounded-xl border border-[#A7F3D0] bg-[#ECFDF5]/60 p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="px-2 py-0.5 rounded-full bg-[#0F766E] text-white text-[10px] font-bold uppercase tracking-wider">
                        EE Distribution Feed Detected
                      </span>
                      <span className="text-xs font-semibold text-[#171A1D] font-mono">
                        {csvFileName}
                      </span>
                    </div>
                    <p className="text-[11px] text-[#065F46] mt-1">
                      Parsed <strong>{eeStats.totalRaw.toLocaleString()}</strong>{" "}
                      raw SKUs → automatically flagged{" "}
                      <strong>{eeStats.outOfStockRemoved}</strong> out-of-stock
                      &amp;{" "}
                      <strong>{eeStats.amazonRestrictedRemoved}</strong>{" "}
                      Amazon-restricted rows →{" "}
                      <strong>{eeStats.solidAmazonInStockCount}</strong> solid
                      in-stock Amazon-permitted SKUs (
                      <strong>{eeStats.onSaleCount}</strong> on ≥20% wholesale
                      sale).
                    </p>
                  </div>

                  <button
                    type="button"
                    onClick={() => void handleBulkScanRun()}
                    disabled={isBulkScanning || filteredEeItems.length === 0}
                    className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-[#0F766E] text-white text-xs font-semibold hover:bg-[#0D655E] disabled:opacity-50 transition cursor-pointer shrink-0"
                  >
                    {isBulkScanning ? (
                      <>
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        Scanning {bulkProgress.done}/{bulkProgress.total}...
                      </>
                    ) : (
                      <>
                        <ArrowRight className="w-3.5 h-3.5" />
                        Scan {filteredEeItems.length} Filtered SKUs
                      </>
                    )}
                  </button>
                </div>

                <div className="flex flex-wrap items-center gap-3 pt-2 border-t border-[#A7F3D0]/70 text-xs">
                  <label className="inline-flex items-center gap-1.5 font-medium text-[#171A1D] cursor-pointer">
                    <input
                      type="checkbox"
                      checked={eeInStockOnly}
                      onChange={(e) => setEeInStockOnly(e.target.checked)}
                    />
                    In Stock Only
                  </label>
                  <label className="inline-flex items-center gap-1.5 font-medium text-[#171A1D] cursor-pointer">
                    <input
                      type="checkbox"
                      checked={eeAmazonOkOnly}
                      onChange={(e) => setEeAmazonOkOnly(e.target.checked)}
                    />
                    Amazon-Permitted Only
                  </label>
                  <label className="inline-flex items-center gap-1.5 font-medium text-[#171A1D] cursor-pointer">
                    <input
                      type="checkbox"
                      checked={eeSolidOnly}
                      onChange={(e) => setEeSolidOnly(e.target.checked)}
                    />
                    Solid Cases Only (Skip Assortments)
                  </label>
                  <label className="inline-flex items-center gap-1.5 font-semibold text-[#047857] cursor-pointer">
                    <input
                      type="checkbox"
                      checked={eeSaleOnly}
                      onChange={(e) => setEeSaleOnly(e.target.checked)}
                    />
                    Wholesale Sale ≥20% Off Only
                  </label>

                  <select
                    value={eeBrandFilter}
                    onChange={(e) => setEeBrandFilter(e.target.value)}
                    className="ml-auto px-2.5 py-1.5 rounded-lg border border-[#A7F3D0] bg-white text-xs font-medium text-[#171A1D]"
                  >
                    <option value="ALL">
                      All Brands ({eeStats.brands.length})
                    </option>
                    {eeStats.brands.slice(0, 40).map((b) => (
                      <option key={b.name} value={b.name}>
                        {b.name} ({b.count})
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            )}

            {csvHeaders.length > 0 && (
              <div className="rounded-xl border border-[#E5E8E6] bg-[#F8F9F8] p-3.5 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="text-xs font-semibold text-[#171A1D]">
                    Loaded:{" "}
                    <span className="font-mono text-[#0F766E]">
                      {csvFileName}
                    </span>{" "}
                    ({csvRows.length} rows)
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleBulkScanRun()}
                    disabled={isBulkScanning}
                    className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-[#0F766E] text-white text-xs font-semibold hover:bg-[#0D655E] disabled:opacity-50 transition cursor-pointer"
                  >
                    {isBulkScanning ? (
                      <>
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        Scanning {bulkProgress.done}/{bulkProgress.total}...
                      </>
                    ) : (
                      <>
                        <ArrowRight className="w-3.5 h-3.5" />
                        Scan {csvRows.length} SKUs for Profit &amp; Rank
                      </>
                    )}
                  </button>
                </div>

                {/* Column Mapping Grid */}
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-[11px]">
                  {[
                    { label: "UPC / ASIN *", val: colId, set: setColId },
                    { label: "Product Title", val: colTitle, set: setColTitle },
                    { label: "Wholesale Cost *", val: colCost, set: setColCost },
                    {
                      label: "Est. Price / MSRP",
                      val: colPrice,
                      set: setColPrice,
                    },
                    { label: "BSR (Optional)", val: colBsr, set: setColBsr },
                    {
                      label: "Category (Optional)",
                      val: colCategory,
                      set: setColCategory,
                    },
                    {
                      label: "Weight oz (Optional)",
                      val: colWeight,
                      set: setColWeight,
                    },
                    {
                      label: "Pack Size (Optional)",
                      val: colPack,
                      set: setColPack,
                    },
                  ].map((m) => (
                    <div key={m.label}>
                      <label className="block font-semibold text-[#5F666D] mb-0.5">
                        {m.label}
                      </label>
                      <select
                        value={m.val}
                        onChange={(e) => m.set(Number(e.target.value))}
                        className="w-full px-2 py-1.5 rounded-lg border border-[#DCE1DF] bg-white text-xs text-[#171A1D]"
                      >
                        <option value={-1}>— None —</option>
                        {csvHeaders.map((h, i) => (
                          <option key={`${h}-${i}`} value={i}>
                            {h || `Col ${i + 1}`}
                          </option>
                        ))}
                      </select>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* Bulk Results Summary & Table */}
          {bulkResults.length > 0 && (
            <div className="space-y-3">
              {/* Summary KPIs */}
              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2.5">
                <div className="bg-white border border-[#E5E8E6] rounded-xl p-3">
                  <div className="text-[10px] font-semibold uppercase text-[#5F666D]">
                    Scanned SKUs
                  </div>
                  <div className="text-lg font-extrabold font-mono text-[#171A1D]">
                    {bulkSummary.total}
                  </div>
                </div>
                <div className="bg-[#ECFDF5] border border-[#A7F3D0] rounded-xl p-3">
                  <div className="text-[10px] font-semibold uppercase text-[#047857]">
                    FBA Buys
                  </div>
                  <div className="text-lg font-extrabold font-mono text-[#047857]">
                    {bulkSummary.fbaCount}
                  </div>
                </div>
                <div className="bg-[#EFF6FF] border border-[#BFDBFE] rounded-xl p-3">
                  <div className="text-[10px] font-semibold uppercase text-[#1D4ED8]">
                    FBM-Only
                  </div>
                  <div className="text-lg font-extrabold font-mono text-[#1D4ED8]">
                    {bulkSummary.fbmCount}
                  </div>
                </div>
                <div className="bg-[#FFFBEB] border border-[#FDE68A] rounded-xl p-3">
                  <div className="text-[10px] font-semibold uppercase text-[#B45309]">
                    Gated (Apply)
                  </div>
                  <div className="text-lg font-extrabold font-mono text-[#B45309]">
                    {bulkSummary.gatedCount}
                  </div>
                </div>
                <div className="bg-white border border-[#E5E8E6] rounded-xl p-3">
                  <div className="text-[10px] font-semibold uppercase text-[#5F666D]">
                    Avg Winner ROI
                  </div>
                  <div className="text-lg font-extrabold font-mono text-[#0F766E]">
                    {bulkSummary.avgWinnerRoi.toFixed(1)}%
                  </div>
                </div>
                <div className="bg-white border border-[#E5E8E6] rounded-xl p-3">
                  <div className="text-[10px] font-semibold uppercase text-[#5F666D]">
                    Est. Test Spend
                  </div>
                  <div className="text-lg font-extrabold font-mono text-[#171A1D]">
                    {fmtMoney(bulkSummary.totalTestSpend)}
                  </div>
                </div>
              </div>

              {/* Filter & Export Bar */}
              <div className="bg-white border border-[#E5E8E6] rounded-2xl overflow-hidden">
                <div className="p-3 border-b border-[#E5E8E6] flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Filter className="w-3.5 h-3.5 text-[#5F666D] mr-0.5" />
                    {(
                      [
                        ["all", `All (${bulkResults.length})`],
                        [
                          "winners",
                          `Winners (${bulkSummary.fbaCount + bulkSummary.fbmCount})`,
                        ],
                        ["fba", `FBA Buy (${bulkSummary.fbaCount})`],
                        ["fbm", `FBM-Only (${bulkSummary.fbmCount})`],
                        ["gated", `Gated (${bulkSummary.gatedCount})`],
                      ] as const
                    ).map(([key, label]) => (
                      <button
                        key={key}
                        type="button"
                        onClick={() => setBulkFilter(key)}
                        className={`px-2.5 py-1 rounded-lg text-xs font-semibold transition cursor-pointer ${
                          bulkFilter === key
                            ? "bg-[#0F766E] text-white"
                            : "bg-[#F2F4F3] text-[#4B5563] hover:text-[#171A1D]"
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <label className="inline-flex items-center gap-1.5 text-xs font-medium text-[#374151] cursor-pointer px-2 py-1 rounded-lg bg-[#F8F9F8] border border-[#E5E8E6]">
                      <input
                        type="checkbox"
                        checked={hideUnranked}
                        onChange={(e) => setHideUnranked(e.target.checked)}
                      />
                      Hide Unranked (No BSR)
                    </label>
                    <label className="inline-flex items-center gap-1.5 text-xs font-medium text-[#374151] cursor-pointer px-2 py-1 rounded-lg bg-[#F8F9F8] border border-[#E5E8E6]">
                      <input
                        type="checkbox"
                        checked={hideBlocked}
                        onChange={(e) => setHideBlocked(e.target.checked)}
                      />
                      Hide Blocked
                      {bulkSummary.blockedCount > 0 && (
                        <span className="font-mono text-[10px] text-[#B91C1C]">
                          ({bulkSummary.blockedCount})
                        </span>
                      )}
                    </label>
                    <input
                      type="text"
                      value={bulkSearch}
                      onChange={(e) => setBulkSearch(e.target.value)}
                      placeholder="Filter SKU / title / brand..."
                      className="px-2.5 py-1.5 rounded-lg border border-[#DCE1DF] bg-[#F8F9F8] text-xs w-44 focus:bg-white focus:border-[#0F766E] focus:outline-none"
                    />
                    <button
                      type="button"
                      onClick={exportBulkWinnersCsv}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[#DCE1DF] bg-white text-xs font-semibold text-[#171A1D] hover:border-[#0F766E] hover:text-[#0F766E] transition cursor-pointer"
                    >
                      <Download className="w-3.5 h-3.5" />
                      Export CSV
                    </button>
                  </div>
                </div>

                <div className="overflow-x-auto">
                  <table className="w-full text-xs">
                    <thead>
                      <tr className="bg-[#F8F9F8] border-b border-[#E5E8E6] text-[11px] text-[#5F666D]">
                        <th className="text-left py-2.5 px-3">Product / UPC</th>
                        <th className="text-right py-2.5 px-3">Cost</th>
                        <th className="text-right py-2.5 px-3">Sale</th>
                        <th className="text-right py-2.5 px-3">
                          BSR / Competition
                        </th>
                        <th className="text-right py-2.5 px-3">FBA Net / ROI</th>
                        <th className="text-right py-2.5 px-3">FBM Net / ROI</th>
                        <th className="text-right py-2.5 px-3">Max Buy</th>
                        <th className="text-left py-2.5 px-3">
                          Verdict / Gate
                        </th>
                        <th className="text-right py-2.5 px-3">Verify / Gate</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#F0F2F1]">
                      {filteredBulkResults.map((row) => {
                        const trackerMatch = findGatingMatch(gatingEntries, {
                          asin: row.asin,
                          identifier: row.identifier,
                          brand: row.brand,
                        });
                        return (
                        <tr
                          key={row.rowId}
                          className="hover:bg-[#F8F9F8] transition"
                        >
                          <td className="py-2.5 px-3 max-w-[260px]">
                            <button
                              type="button"
                              onClick={() => {
                                setLiveSnapshot(null);
                                setIdentifier(row.asin || row.identifier);
                                setTitle(row.title);
                                setCategory(row.categoryKey);
                                setUnitCost(String(row.unitCost));
                                setPackSize(String(row.packSize));
                                setSalePrice(String(row.salePrice));
                                setBsr(row.bsr ? String(row.bsr) : "");
                                setFbaSellerCount(
                                  row.fbaSellerCount !== null
                                    ? String(row.fbaSellerCount)
                                    : ""
                                );
                                setManualGating(row.gatingStatus);
                                setAmazonOnListing(row.amazonOnListing);
                                setSubTab("single");
                              }}
                              className="text-left group cursor-pointer"
                            >
                              <div className="font-semibold text-[#171A1D] group-hover:text-[#0F766E] line-clamp-1">
                                {row.title}
                              </div>
                              <div className="text-[10px] font-mono text-[#5F666D]">
                                {row.asin || row.identifier}
                                {row.brand ? ` · ${row.brand}` : ""} ·{" "}
                                {AMAZON_CATEGORIES[row.categoryKey].label}
                              </div>
                            </button>
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono tabular-nums">
                            {fmtMoney(row.effectiveUnitCost)}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono tabular-nums">
                            {fmtMoney(row.salePrice)}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono tabular-nums">
                            <div>
                              {row.bsr ? `#${fmtInt(row.bsr)}` : "Unranked"}
                            </div>
                            <div className="text-[10px] text-[#5F666D]">
                              {row.estMonthlySalesMid !== null
                                ? `~${row.estMonthlySalesMid}/mo`
                                : "No rank"}
                              {row.fbaSellerCount !== null && (
                                <span
                                  className={`ml-1 font-semibold ${
                                    row.fbaSellerCount === 1 ||
                                    row.fbaSellerCount >= 20
                                      ? "text-[#B91C1C]"
                                      : "text-[#374151]"
                                  }`}
                                >
                                  · {row.fbaSellerCount} FBA
                                </span>
                              )}
                            </div>
                            {row.amazonOnListing && (
                              <span className="inline-block mt-0.5 px-1.5 py-0.2 rounded bg-[#FEF2F2] text-[#B91C1C] border border-[#FECACA] text-[9px] font-bold font-sans">
                                Amz Retail
                              </span>
                            )}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono tabular-nums">
                            <div
                              className={`font-semibold ${
                                row.fbaNetProfit >= Number(minProfitUsd)
                                  ? "text-[#047857]"
                                  : row.fbaNetProfit > 0
                                  ? "text-[#B45309]"
                                  : "text-[#B91C1C]"
                              }`}
                            >
                              {fmtMoney(row.fbaNetProfit)}
                            </div>
                            <div className="text-[10px] text-[#5F666D]">
                              {row.fbaRoiPct.toFixed(1)}%
                            </div>
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono tabular-nums">
                            <div
                              className={`font-semibold ${
                                row.fbmNetProfit >= Number(minProfitUsd)
                                  ? "text-[#1D4ED8]"
                                  : row.fbmNetProfit > 0
                                  ? "text-[#B45309]"
                                  : "text-[#B91C1C]"
                              }`}
                            >
                              {fmtMoney(row.fbmNetProfit)}
                            </div>
                            <div className="text-[10px] text-[#5F666D]">
                              {row.fbmRoiPct.toFixed(1)}%
                            </div>
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono tabular-nums text-[#374151]">
                            {fmtMoney(row.maxBuyCost)}
                          </td>
                          <td className="py-2.5 px-3">
                            <div className="flex flex-wrap items-center gap-1">
                              <span
                                className={`inline-block px-2 py-0.5 rounded-full text-[10px] font-bold border ${
                                  row.bsr === null && row.mode === "live_sp_api"
                                    ? "bg-[#F3F4F6] text-[#4B5563] border-[#D1D5DB]"
                                    : getVerdictBadgeClasses(row.verdict)
                                }`}
                              >
                                {row.bsr === null && row.mode === "live_sp_api"
                                  ? "UNRANKED"
                                  : row.verdict.replace("_", " ")}
                              </span>
                              <span
                                className={`inline-block px-1.5 py-0.5 rounded-full text-[9px] font-bold border ${
                                  trackerMatch
                                    ? GATING_STATUS_META[trackerMatch.status]
                                        .classes
                                    : row.gatingStatus === "ungated"
                                    ? "bg-[#ECFDF5] text-[#047857] border-[#A7F3D0]"
                                    : row.gatingStatus === "approval_required"
                                    ? "bg-[#FFFBEB] text-[#B45309] border-[#FDE68A]"
                                    : row.gatingStatus === "not_eligible"
                                    ? "bg-[#FEF2F2] text-[#B91C1C] border-[#FECACA]"
                                    : "bg-[#F3F4F6] text-[#6B7280] border-[#E5E7EB]"
                                }`}
                              >
                                {trackerMatch
                                  ? trackerMatch.status === "blocked"
                                    ? trackerMatch.scope === "brand"
                                      ? "Blocked (Brand)"
                                      : "Blocked"
                                    : trackerMatch.status === "ungated"
                                    ? "✓ Ungated"
                                    : trackerMatch.requiredUnits
                                    ? `${trackerMatch.unitsPurchased}/${trackerMatch.requiredUnits}u`
                                    : "Tracked Gate"
                                  : row.gatingStatus === "ungated"
                                  ? "✓ Ungated"
                                  : row.gatingStatus === "approval_required"
                                  ? "Gated"
                                  : row.gatingStatus === "not_eligible"
                                  ? "Blocked"
                                  : "Check Gate"}
                              </span>
                            </div>
                            {row.recommendedTestOrderQty > 0 && (
                              <div className="text-[10px] text-[#5F666D] mt-0.5 font-mono">
                                Test: {row.recommendedTestOrderQty}u (
                                {fmtMoney(row.recommendedTestOrderSpend)})
                              </div>
                            )}
                          </td>
                          <td className="py-2.5 px-3 text-right">
                            <div className="inline-flex flex-wrap justify-end items-center gap-1">
                              <a
                                href={row.links.amazonUrl}
                                target="_blank"
                                rel="noreferrer"
                                title="View on Amazon"
                                className="px-2 py-1 rounded-md bg-[#F8F9F8] text-[#171A1D] border border-[#DCE1DF] text-[10px] font-semibold hover:bg-[#ECFDF5] hover:text-[#0F766E]"
                              >
                                Amz
                              </a>
                              <a
                                href={
                                  row.gatingApprovalUrl ||
                                  row.links.sellerCentralGatingUrl
                                }
                                target="_blank"
                                rel="noreferrer"
                                title="Check Gating in Seller Central"
                                className="px-2 py-1 rounded-md bg-[#FFFBEB] text-[#92400E] border border-[#FDE68A] text-[10px] font-semibold hover:bg-[#FEF3C7]"
                              >
                                Gate
                              </a>
                              <a
                                href={row.links.keepaUrl}
                                target="_blank"
                                rel="noreferrer"
                                title="View Keepa History"
                                className="px-2 py-1 rounded-md bg-[#EFF6FF] text-[#1D4ED8] border border-[#BFDBFE] text-[10px] font-semibold hover:bg-[#DBEAFE]"
                              >
                                Keepa
                              </a>
                              <button
                                type="button"
                                onClick={() =>
                                  setGatingModalDraft({
                                    asin: row.asin,
                                    upc:
                                      row.identifier &&
                                      row.identifier !== row.asin
                                        ? row.identifier
                                        : null,
                                    title: row.title,
                                    brand: row.brand,
                                    reasons: row.gatingReasons ?? [],
                                    approvalUrl:
                                      row.gatingApprovalUrl ||
                                      row.links.sellerCentralGatingUrl,
                                    defaultStatus:
                                      row.gatingStatus === "not_eligible"
                                        ? "blocked"
                                        : "apply",
                                    existing: trackerMatch,
                                  })
                                }
                                title="Log required ungating unit qty or block this ASIN/Brand"
                                className="px-2 py-1 rounded-md bg-[#F8FAFC] text-[#334155] border border-[#CBD5E1] text-[10px] font-semibold hover:bg-[#ECFDF5] hover:text-[#0F766E] cursor-pointer"
                              >
                                Track
                              </button>
                              <button
                                type="button"
                                onClick={() =>
                                  upsertGatingEntry({
                                    asin: row.asin,
                                    upc:
                                      row.identifier &&
                                      row.identifier !== row.asin
                                        ? row.identifier
                                        : null,
                                    title: row.title,
                                    brand: row.brand,
                                    status: "blocked",
                                    scope: "asin",
                                    reasons: row.gatingReasons ?? [],
                                    approvalUrl:
                                      row.gatingApprovalUrl ||
                                      row.links.sellerCentralGatingUrl,
                                  })
                                }
                                title="Mark Permanently Blocked & hide from future scans"
                                className="px-2 py-1 rounded-md bg-[#FEF2F2] text-[#B91C1C] border border-[#FECACA] text-[10px] font-semibold hover:bg-[#FEE2E2] cursor-pointer"
                              >
                                Block
                              </button>
                            </div>
                          </td>
                        </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {/* ================================================================= */}
      {/* SUB-TAB 3: SOURCING PLAYBOOK, $20K LAUNCH CHECKLIST & BSR TABLE   */}
      {/* ================================================================= */}
      {subTab === "playbook" && (
        <div className="space-y-4">
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
            {/* Interactive Launch Checklist */}
            <div className="lg:col-span-7 bg-white border border-[#E5E8E6] rounded-2xl p-4 sm:p-5 space-y-3">
              <div className="flex items-center justify-between">
                <div>
                  <h3 className="text-sm font-bold text-[#171A1D]">
                    $20,000 Amazon Launch &amp; Wholesale Checklist
                  </h3>
                  <p className="text-xs text-[#5F666D]">
                    Tailored for your aged Professional Seller account + LLC &amp;
                    Resale Certificate.
                  </p>
                </div>
                <span className="px-2.5 py-1 rounded-full bg-[#ECFDF5] text-[#047857] text-xs font-bold font-mono">
                  {completedChecklist.length}/{LAUNCH_CHECKLIST_ITEMS.length}
                </span>
              </div>

              <div className="space-y-2">
                {LAUNCH_CHECKLIST_ITEMS.map((item) => {
                  const done = completedChecklist.includes(item.id);
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => toggleChecklistItem(item.id)}
                      className={`w-full text-left p-3 rounded-xl border transition cursor-pointer flex items-start gap-3 ${
                        done
                          ? "bg-[#F8F9F8] border-[#E5E8E6] opacity-75"
                          : "bg-white border-[#DCE1DF] hover:border-[#0F766E]"
                      }`}
                    >
                      <span
                        className={`mt-0.5 w-5 h-5 rounded-md border flex items-center justify-center shrink-0 ${
                          done
                            ? "bg-[#0F766E] border-[#0F766E] text-white"
                            : "bg-white border-[#CBD5E1]"
                        }`}
                      >
                        {done && <Check className="w-3.5 h-3.5" />}
                      </span>
                      <div className="space-y-0.5">
                        <div className="text-[10px] font-bold uppercase tracking-wider text-[#0F766E]">
                          {item.phase}
                        </div>
                        <div
                          className={`text-xs font-bold ${
                            done
                              ? "line-through text-[#5F666D]"
                              : "text-[#171A1D]"
                          }`}
                        >
                          {item.title}
                        </div>
                        <p className="text-[11px] text-[#4B5563] leading-relaxed">
                          {item.detail}
                        </p>
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Wholesale Outreach Template + Golden Rules */}
            <div className="lg:col-span-5 space-y-4">
              <div className="bg-white border border-[#E5E8E6] rounded-2xl p-4 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-xs font-bold uppercase tracking-wider text-[#5F666D]">
                    Distributor Inquiry Email Template
                  </h3>
                  <button
                    type="button"
                    onClick={async () => {
                      await navigator.clipboard.writeText(
                        WHOLESALE_EMAIL_TEMPLATE
                      );
                      setCopiedTemplate(true);
                      setTimeout(() => setCopiedTemplate(false), 2000);
                    }}
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-[#ECFDF5] text-[#0F766E] text-[11px] font-semibold hover:bg-[#D1FAE5] cursor-pointer"
                  >
                    {copiedTemplate ? (
                      <>
                        <Check className="w-3 h-3" /> Copied
                      </>
                    ) : (
                      <>
                        <ClipboardCopy className="w-3 h-3" /> Copy
                      </>
                    )}
                  </button>
                </div>
                <pre className="p-3 rounded-xl bg-[#F8F9F8] border border-[#E5E8E6] text-[11px] text-[#374151] whitespace-pre-wrap font-sans leading-relaxed">
                  {WHOLESALE_EMAIL_TEMPLATE}
                </pre>
              </div>

              <div className="bg-[#FFFBEB] border border-[#FDE68A] rounded-2xl p-4 space-y-2">
                <h3 className="text-xs font-bold uppercase tracking-wider text-[#92400E]">
                  5 Non-Negotiable Amazon Sourcing Rules
                </h3>
                <ul className="list-disc list-inside space-y-1.5 text-xs text-[#92400E]">
                  <li>
                    <strong>Never use liquidation invoices to ungate:</strong>{" "}
                    Amazon requires invoices from brand-authorized distributors
                    (typically 10+ units) for ungating and authenticity appeals.
                  </li>
                  <li>
                    <strong>Avoid 1-seller listings:</strong> A listing with
                    only 1–2 sellers is usually private label or brand-enforced
                    (IP complaint risk). Look for 3–15 FBA sellers.
                  </li>
                  <li>
                    <strong>Respect FBA storage math:</strong> Slow BSR items
                    belong on <strong>FBM</strong> in your own bins—never pay
                    Q4 peak or 181-day aged FBA storage fees.
                  </li>
                  <li>
                    <strong>Test small before scaling:</strong> Buy 30–45 days
                    of your estimated Buy Box share on Order #1 (usually 10–24
                    units), then reorder winners from your $20k pool.
                  </li>
                  <li>
                    <strong>Check Buy Box rotation:</strong> If Amazon Retail
                    is on the listing, verify on Keepa that Amazon shares the
                    Buy Box before committing capital.
                  </li>
                </ul>
              </div>
            </div>
          </div>

          {/* Category BSR & Fee Cheat Sheet */}
          <div className="bg-white border border-[#E5E8E6] rounded-2xl overflow-hidden">
            <div className="px-4 py-3 border-b border-[#E5E8E6]">
              <h3 className="text-xs font-bold uppercase tracking-wider text-[#5F666D]">
                Amazon US Category Cheat Sheet — Referral Fees, FBA vs. FBM BSR
                Cutoffs &amp; Gating Notes
              </h3>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="bg-[#F8F9F8] border-b border-[#E5E8E6] text-[11px] text-[#5F666D]">
                    <th className="text-left py-2.5 px-4">Category</th>
                    <th className="text-left py-2.5 px-3">Referral Fee</th>
                    <th className="text-right py-2.5 px-3">
                      FBA-Safe Max BSR
                    </th>
                    <th className="text-right py-2.5 px-3">
                      FBM Long-Tail Max BSR
                    </th>
                    <th className="text-left py-2.5 px-4">
                      Gating &amp; Sourcing Note
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#F0F2F1]">
                  {AMAZON_CATEGORY_LIST.map((cat) => (
                    <tr key={cat.key} className="hover:bg-[#F8F9F8]">
                      <td className="py-2 px-4 font-semibold text-[#171A1D]">
                        {cat.label}
                      </td>
                      <td className="py-2 px-3 font-mono text-[#374151]">
                        {cat.referralLabel}
                      </td>
                      <td className="py-2 px-3 text-right font-mono text-[#047857] font-semibold">
                        ≤ #{fmtInt(cat.fbaSafeMaxBsr)}
                      </td>
                      <td className="py-2 px-3 text-right font-mono text-[#1D4ED8]">
                        ≤ #{fmtInt(cat.fbmMaxBsr)}
                      </td>
                      <td className="py-2 px-4 text-[#4B5563]">
                        {cat.gatingNote}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {subTab === "gating" && (
        <AmazonGatingTrackerTab
          entries={gatingEntries}
          onUpsert={upsertGatingEntry}
          onUpdate={updateGatingEntry}
          onRemove={removeGatingEntry}
        />
      )}

      {gatingModalDraft && (
        <AmazonGatingQuickModal
          draft={gatingModalDraft}
          onSave={upsertGatingEntry}
          onClose={() => setGatingModalDraft(null)}
        />
      )}
    </div>
  );
}
