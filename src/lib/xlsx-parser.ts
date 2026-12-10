import { inflateRawSync } from "node:zlib";

export interface ParsedSheet {
  headers: string[];
  rows: string[][];
}

function decodeXmlEntities(str: string): string {
  return str
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) =>
      String.fromCodePoint(parseInt(hex, 16))
    )
    .replace(/&#(\d+);/g, (_, dec: string) =>
      String.fromCodePoint(parseInt(dec, 10))
    )
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

/**
 * Minimal ZIP central-directory extractor (supports stored=0 & deflate=8 entries)
 * so we can parse .xlsx workbooks in Node with zero external dependencies.
 */
function extractZipEntries(buf: Buffer): Map<string, Buffer> {
  const entries = new Map<string, Buffer>();

  // Locate End of Central Directory (EOCD) signature 0x06054b50 from end of file
  let eocdOffset = -1;
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error("Invalid XLSX file (missing ZIP central directory).");
  }

  const cdEntries = buf.readUInt16LE(eocdOffset + 10);
  let cdOffset = buf.readUInt32LE(eocdOffset + 16);

  for (let i = 0; i < cdEntries; i++) {
    if (buf.readUInt32LE(cdOffset) !== 0x02014b50) break;
    const compressionMethod = buf.readUInt16LE(cdOffset + 10);
    const compressedSize = buf.readUInt32LE(cdOffset + 20);
    const fileNameLen = buf.readUInt16LE(cdOffset + 28);
    const extraLen = buf.readUInt16LE(cdOffset + 30);
    const commentLen = buf.readUInt16LE(cdOffset + 32);
    const localHeaderOffset = buf.readUInt32LE(cdOffset + 42);
    const fileName = buf.toString(
      "utf8",
      cdOffset + 46,
      cdOffset + 46 + fileNameLen
    );

    // Advance CD pointer for next iteration
    cdOffset += 46 + fileNameLen + extraLen + commentLen;

    // Only inflate XML files we actually need
    if (
      fileName !== "xl/sharedStrings.xml" &&
      !fileName.startsWith("xl/worksheets/sheet")
    ) {
      continue;
    }

    if (buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) continue;
    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const rawData = buf.subarray(dataStart, dataStart + compressedSize);

    if (compressionMethod === 0) {
      entries.set(fileName, rawData);
    } else if (compressionMethod === 8) {
      entries.set(fileName, inflateRawSync(rawData));
    }
  }

  return entries;
}

function colRefToIndex(ref: string): number {
  let idx = 0;
  for (let i = 0; i < ref.length; i++) {
    const code = ref.charCodeAt(i);
    if (code >= 65 && code <= 90) {
      idx = idx * 26 + (code - 64);
    } else {
      break;
    }
  }
  return Math.max(0, idx - 1);
}

function parseSharedStrings(xml: string): string[] {
  const strings: string[] = [];
  const siRegex = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
  const tRegex = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
  let siMatch: RegExpExecArray | null;
  while ((siMatch = siRegex.exec(xml)) !== null) {
    const inner = siMatch[1];
    let combined = "";
    let tMatch: RegExpExecArray | null;
    tRegex.lastIndex = 0;
    while ((tMatch = tRegex.exec(inner)) !== null) {
      combined += decodeXmlEntities(tMatch[1]);
    }
    strings.push(combined);
  }
  return strings;
}

/**
 * Parses the first worksheet of an .xlsx buffer into headers + string[][] rows.
 */
export function parseXlsxBuffer(buf: Buffer): ParsedSheet {
  const entries = extractZipEntries(buf);
  const sharedBuf = entries.get("xl/sharedStrings.xml");
  const sharedStrings = sharedBuf
    ? parseSharedStrings(sharedBuf.toString("utf8"))
    : [];

  const sheetKey =
    entries.has("xl/worksheets/sheet1.xml")
      ? "xl/worksheets/sheet1.xml"
      : Array.from(entries.keys())
          .filter((k) => k.startsWith("xl/worksheets/sheet") && k.endsWith(".xml"))
          .sort()[0];

  if (!sheetKey) {
    throw new Error("No worksheet XML found in XLSX file.");
  }

  const sheetXml = entries.get(sheetKey)!.toString("utf8");
  const rowRegex = /<row\b[^>]*>([\s\S]*?)<\/row>/g;
  const cellRegex = /<c\b([^>]*)>([\s\S]*?)<\/c>/g;
  const allRows: string[][] = [];
  let maxCols = 0;

  let rowMatch: RegExpExecArray | null;
  while ((rowMatch = rowRegex.exec(sheetXml)) !== null) {
    const rowContent = rowMatch[1];
    const cells = new Map<number, string>();
    let rowMaxCol = -1;

    cellRegex.lastIndex = 0;
    let cellMatch: RegExpExecArray | null;
    while ((cellMatch = cellRegex.exec(rowContent)) !== null) {
      const attrs = cellMatch[1];
      const body = cellMatch[2];
      const refMatch = attrs.match(/\br="([A-Z]+\d+)"/);
      if (!refMatch) continue;
      const colIdx = colRefToIndex(refMatch[1]);
      if (colIdx > rowMaxCol) rowMaxCol = colIdx;

      const typeMatch = attrs.match(/\bt="([^"]+)"/);
      const cellType = typeMatch ? typeMatch[1] : "";

      let value = "";
      if (cellType === "inlineStr") {
        const tMatches = body.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g);
        for (const m of tMatches) {
          value += decodeXmlEntities(m[1]);
        }
      } else {
        const vMatch = body.match(/<v>([\s\S]*?)<\/v>/);
        if (vMatch) {
          const rawVal = vMatch[1];
          if (cellType === "s") {
            value = sharedStrings[Number(rawVal)] ?? "";
          } else {
            value = decodeXmlEntities(rawVal);
          }
        }
      }

      cells.set(colIdx, value.trim());
    }

    if (rowMaxCol < 0) continue;
    if (rowMaxCol + 1 > maxCols) maxCols = rowMaxCol + 1;
    const rowArr: string[] = [];
    for (let c = 0; c <= rowMaxCol; c++) {
      rowArr.push(cells.get(c) ?? "");
    }
    if (rowArr.some((v) => v.length > 0)) {
      allRows.push(rowArr);
    }
  }

  if (allRows.length === 0) return { headers: [], rows: [] };

  // Pad all rows to consistent header width
  const headers = allRows[0].map((h) => h.trim());
  const width = Math.max(headers.length, maxCols);
  while (headers.length < width) headers.push(`Column ${headers.length + 1}`);

  const rows = allRows.slice(1).map((r) => {
    const padded = r.slice(0, width);
    while (padded.length < width) padded.push("");
    return padded;
  });

  return { headers, rows };
}
