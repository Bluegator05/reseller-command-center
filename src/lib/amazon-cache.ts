import type { BulkScanResultRow } from "@/app/api/amazon/bulk-scan/route";
import type {
  ParsedDistributorItem,
  ParseSheetResponse,
} from "@/app/api/amazon/parse-sheet/route";

const DB_NAME = "rcc_amazon_sourcing_db";
const DB_VERSION = 1;
const STORE_NAME = "workspace_cache";
const SHEET_KEY = "uploaded_sheet_v1";
const SCAN_KEY = "bulk_scan_results_v1";

export interface CachedUploadedSheet {
  fileName: string;
  savedAt: string;
  eeItems: ParsedDistributorItem[] | null;
  eeStats: ParseSheetResponse["eeStats"] | null;
  csvHeaders: string[];
  csvRows: string[][];
  colMap: {
    colId: number;
    colTitle: number;
    colCost: number;
    colPrice: number;
    colBsr: number;
    colCategory: number;
    colWeight: number;
    colPack: number;
  };
  eeFilters: {
    inStockOnly: boolean;
    amazonOkOnly: boolean;
    solidOnly: boolean;
    saleOnly: boolean;
    brandFilter: string;
  };
}

export interface CachedBulkScan {
  fileName: string | null;
  scannedAt: string;
  results: BulkScanResultRow[];
}

function openCacheDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof window === "undefined" || !("indexedDB" in window)) {
      reject(new Error("IndexedDB unavailable"));
      return;
    }
    const req = window.indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB open failed"));
  });
}

async function idbGet<T>(key: string): Promise<T | null> {
  try {
    const db = await openCacheDb();
    return await new Promise<T | null>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readonly");
      const req = tx.objectStore(STORE_NAME).get(key);
      req.onsuccess = () => resolve((req.result as T | undefined) ?? null);
      req.onerror = () => reject(req.error);
    });
  } catch {
    return null;
  }
}

async function idbSet<T>(key: string, value: T): Promise<void> {
  try {
    const db = await openCacheDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // Ignore storage errors (e.g., private browsing quota)
  }
}

async function idbDelete(key: string): Promise<void> {
  try {
    const db = await openCacheDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // Ignore
  }
}

export function loadCachedSheet(): Promise<CachedUploadedSheet | null> {
  return idbGet<CachedUploadedSheet>(SHEET_KEY);
}

export function saveCachedSheet(data: CachedUploadedSheet): Promise<void> {
  return idbSet(SHEET_KEY, data);
}

export function clearCachedSheet(): Promise<void> {
  return idbDelete(SHEET_KEY);
}

export function loadCachedBulkScan(): Promise<CachedBulkScan | null> {
  return idbGet<CachedBulkScan>(SCAN_KEY);
}

export function saveCachedBulkScan(data: CachedBulkScan): Promise<void> {
  return idbSet(SCAN_KEY, data);
}

export function clearCachedBulkScan(): Promise<void> {
  return idbDelete(SCAN_KEY);
}
