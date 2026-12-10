/** One uploaded stock-count row after it has been matched to a product. */
export type StockCountRow = {
  mappingId: string;
  label: string;
  fbaUnits: number;
  warehouseUnits: number;
  /** Empty when the carton cell was blank. */
  carton: string | null;
};

/** One product after duplicate rows are merged. Repeated cartons become separate 3PL lots. */
export type MergedStockCount = {
  mappingId: string;
  label: string;
  fbaUnits: number;
  warehouseUnits: number;
  /** Null when the file did not split this SKU by carton. */
  cartons: Array<{ name: string; units: number }> | null;
};

export type StockCountDedupe = {
  rows: MergedStockCount[];
  mergedLabels: string[];
  error: string | null;
};

function cartonValue(value: string | null): string | null {
  const text = (value || "").trim();
  return text || null;
}

/**
 * One product per stock take.
 * Identical repeats keep the last row.
 * The same SKU on several rows with different carton names is one product split across cartons.
 * Different FBA totals, or the same carton with different 3PL units, stop the upload.
 */
export function dedupeStockCountRows(rows: StockCountRow[]): StockCountDedupe {
  const order: string[] = [];
  const groups = new Map<string, StockCountRow[]>();
  for (const row of rows) {
    if (!groups.has(row.mappingId)) order.push(row.mappingId);
    const list = groups.get(row.mappingId) || [];
    list.push(row);
    groups.set(row.mappingId, list);
  }

  const kept: MergedStockCount[] = [];
  const mergedLabels: string[] = [];
  const conflicts: string[] = [];
  for (const id of order) {
    const list = groups.get(id) || [];
    const last = list[list.length - 1];
    if (!last) continue;
    const label = last.label || id;
    const fbaValues = new Set(list.map((row) => row.fbaUnits));
    if (fbaValues.size > 1) {
      conflicts.push(label);
      continue;
    }

    const named = list.filter((row) => cartonValue(row.carton));
    const blank = list.filter((row) => !cartonValue(row.carton));
    if (named.length && blank.length) {
      conflicts.push(label);
      continue;
    }

    if (!named.length) {
      const warehouse = new Set(blank.map((row) => row.warehouseUnits));
      if (warehouse.size > 1) {
        conflicts.push(label);
        continue;
      }
      if (blank.length > 1) mergedLabels.push(...blank.map((row) => row.label || label));
      kept.push({
        mappingId: id,
        label,
        fbaUnits: last.fbaUnits,
        warehouseUnits: last.warehouseUnits,
        cartons: null,
      });
      continue;
    }

    const byCarton = new Map<string, { name: string; units: number }>();
    let conflict = false;
    for (const row of named) {
      const name = cartonValue(row.carton)!;
      const key = name.toLowerCase();
      const prev = byCarton.get(key);
      if (prev && prev.units !== row.warehouseUnits) {
        conflict = true;
        break;
      }
      if (prev) mergedLabels.push(row.label || label);
      byCarton.set(key, { name, units: row.warehouseUnits });
    }
    if (conflict) {
      conflicts.push(label);
      continue;
    }
    const cartons = [...byCarton.values()];
    kept.push({
      mappingId: id,
      label,
      fbaUnits: last.fbaUnits,
      warehouseUnits: cartons.reduce((sum, carton) => sum + carton.units, 0),
      cartons,
    });
  }

  if (conflicts.length) {
    return { rows: [], mergedLabels: [], error: conflictMessage(conflicts) };
  }
  return { rows: kept, mergedLabels, error: null };
}

export function conflictMessage(labels: string[]): string {
  return `Upload stopped. These products appear more than once with different FBA, 3PL, or carton values: ${listLabels(labels)}.`;
}

export function mergedStockMessage(labels: string[]): string | null {
  if (!labels.length) return null;
  return `Merged duplicate rows for ${listLabels(labels)}. The last row was kept.`;
}

function listLabels(labels: string[]): string {
  const unique = [...new Set(labels.filter(Boolean))];
  const shown = unique.slice(0, 12).join(", ");
  const more = unique.length > 12 ? ` (+${unique.length - 12} more)` : "";
  return `${shown}${more}`;
}
