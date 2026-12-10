/**
 * Inventory bulk upload helpers: Excel templates with dropdown lists, and a
 * shared CSV/XLSX reader so every module accepts either format.
 */

import ExcelJS from "exceljs";
import * as XLSX from "xlsx";

export type SheetColumn = {
  header: string;
  width?: number;
  /** Named list key from `lists`, or inline comma options via `inlineOptions`. */
  listKey?: string;
  inlineOptions?: string[];
};

export type ExcelTemplateSpec = {
  sheetName: string;
  columns: SheetColumn[];
  /** Sample / seed rows (values aligned to columns). */
  rows?: Array<Array<string | number | null | undefined>>;
  /** Named dropdown source lists (written to a hidden Lists sheet). */
  lists?: Record<string, string[]>;
  /** How many blank editable rows get dropdowns after the seed rows. */
  blankRows?: number;
};

function downloadBlob(filename: string, blob: Blob) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  URL.revokeObjectURL(a.href);
}

/** Build an .xlsx with data-validation dropdowns and trigger a browser download. */
export async function downloadExcelTemplate(filename: string, spec: ExcelTemplateSpec) {
  const wb = new ExcelJS.Workbook();
  wb.creator = "Aayat Daybook";
  const ws = wb.addWorksheet(spec.sheetName, {
    views: [{ state: "frozen", ySplit: 1 }],
  });

  const headers = spec.columns.map((c) => c.header);
  ws.addRow(headers);
  ws.getRow(1).font = { bold: true };
  spec.columns.forEach((col, i) => {
    ws.getColumn(i + 1).width = col.width ?? Math.max(14, col.header.length + 2);
  });

  for (const row of spec.rows || []) {
    ws.addRow(row.map((v) => (v == null ? "" : v)));
  }

  const blank = Math.max(0, spec.blankRows ?? 40);
  for (let i = 0; i < blank; i++) ws.addRow(spec.columns.map(() => ""));

  const listRanges = new Map<string, string>();
  const listEntries = Object.entries(spec.lists || {}).filter(([, vals]) => vals.length > 0);
  if (listEntries.length) {
    const listsWs = wb.addWorksheet("_lists", { state: "hidden" });
    let col = 1;
    for (const [key, values] of listEntries) {
      const unique = [...new Set(values.map((v) => String(v).trim()).filter(Boolean))];
      listsWs.getColumn(col).width = Math.min(48, Math.max(12, ...unique.map((v) => v.length), key.length));
      listsWs.getCell(1, col).value = key;
      unique.forEach((v, idx) => {
        listsWs.getCell(idx + 2, col).value = v;
      });
      const end = Math.max(2, unique.length + 1);
      const colLetter = listsWs.getColumn(col).letter;
      listRanges.set(key, `'_lists'!$${colLetter}$2:$${colLetter}$${end}`);
      col += 1;
    }
  }

  const firstDataRow = 2;
  const lastDataRow = Math.max(firstDataRow, ws.rowCount);
  spec.columns.forEach((col, i) => {
    const colIndex = i + 1;
    let formulae: string[] | null = null;
    if (col.listKey && listRanges.has(col.listKey)) {
      formulae = [listRanges.get(col.listKey)!];
    } else if (col.inlineOptions?.length) {
      formulae = [`"${col.inlineOptions.join(",")}"`];
    }
    if (!formulae) return;
    for (let row = firstDataRow; row <= lastDataRow; row++) {
      ws.getCell(row, colIndex).dataValidation = {
        type: "list",
        allowBlank: true,
        formulae,
        showErrorMessage: true,
        errorTitle: "Pick from list",
        error: `Choose a value from the ${col.header} dropdown.`,
        showInputMessage: true,
        promptTitle: col.header,
        prompt: "Use the dropdown to avoid typos.",
      };
    }
  });

  const buffer = await wb.xlsx.writeBuffer();
  downloadBlob(
    filename.endsWith(".xlsx") ? filename : `${filename}.xlsx`,
    new Blob([buffer], {
      type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    })
  );
}

/** Read the first sheet of a CSV or Excel file into a string matrix. */
export async function readTableFile(file: File): Promise<string[][]> {
  const name = file.name.toLowerCase();
  if (name.endsWith(".xlsx") || name.endsWith(".xls") || name.endsWith(".xlsm")) {
    const buffer = await file.arrayBuffer();
    const wb = XLSX.read(buffer, { type: "array", cellDates: true });
    const sheetName = wb.SheetNames.find((n) => !n.startsWith("_")) || wb.SheetNames[0];
    const sheet = wb.Sheets[sheetName];
    const aoa = XLSX.utils.sheet_to_json<(string | number | Date | null | undefined)[]>(sheet, {
      header: 1,
      defval: "",
      raw: false,
    });
    return aoa
      .map((row) => (row || []).map((cell) => normalizeCell(cell)))
      .filter((row) => row.some((c) => c.trim() !== ""));
  }

  const text = await file.text();
  return parseCsv(text);
}

function normalizeCell(cell: string | number | Date | null | undefined): string {
  if (cell == null) return "";
  if (cell instanceof Date && !Number.isNaN(cell.getTime())) {
    const y = cell.getFullYear();
    const m = String(cell.getMonth() + 1).padStart(2, "0");
    const d = String(cell.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }
  return String(cell).trim();
}

export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cur = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];
    if (quoted) {
      if (ch === '"' && next === '"') {
        cur += '"';
        i += 1;
      } else if (ch === '"') {
        quoted = false;
      } else cur += ch;
      continue;
    }
    if (ch === '"') {
      quoted = true;
      continue;
    }
    if (ch === ",") {
      row.push(cur.trim());
      cur = "";
      continue;
    }
    if (ch === "\n" || (ch === "\r" && next === "\n")) {
      row.push(cur.trim());
      if (row.some((c) => c !== "")) rows.push(row);
      row = [];
      cur = "";
      if (ch === "\r") i += 1;
      continue;
    }
    if (ch === "\r") {
      row.push(cur.trim());
      if (row.some((c) => c !== "")) rows.push(row);
      row = [];
      cur = "";
      continue;
    }
    cur += ch;
  }
  row.push(cur.trim());
  if (row.some((c) => c !== "")) rows.push(row);
  return rows;
}

/** Prefer Amazon → Temu → TikTok SKU for templates and matching. */
export function displaySku(sku: {
  amazonSku?: string | null;
  temuSkuId?: string | null;
  tiktokSku?: string | null;
}): string {
  return String(sku.amazonSku || sku.temuSkuId || sku.tiktokSku || "").trim();
}

export function buildSkuIndex(
  skus: Array<{
    mappingId: string;
    amazonSku?: string | null;
    temuSkuId?: string | null;
    tiktokSku?: string | null;
  }>
) {
  const index = new Map<string, string>();
  for (const s of skus) {
    for (const key of [s.amazonSku, s.temuSkuId, s.tiktokSku]) {
      const norm = String(key || "")
        .trim()
        .toUpperCase();
      if (norm && !index.has(norm)) index.set(norm, s.mappingId);
    }
  }
  return index;
}

export function boxesFromUnits(units: number | null | undefined, unitsPerBox: number | null | undefined): number | null {
  if (units == null || !unitsPerBox || unitsPerBox <= 0) return null;
  return units / unitsPerBox;
}

export function formatBoxes(units: number | null | undefined, unitsPerBox: number | null | undefined): string | null {
  const boxes = boxesFromUnits(units, unitsPerBox);
  if (boxes == null) return null;
  const rounded = Math.round(boxes * 10) / 10;
  const label = Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
  return `${label} box${rounded === 1 ? "" : "es"}`;
}
