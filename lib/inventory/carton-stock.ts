/** Split a SKU's 3PL on-hand across carton lots. Preferred carton absorbs unsigned movement first. */

export type CartonLot = { packProfileId: string | null; units: number };

const UNASSIGNED = "";

function keyOf(packProfileId: string | null | undefined) {
  return packProfileId || UNASSIGNED;
}

function idOf(key: string): string | null {
  return key || null;
}

/**
 * @param warehouseOnHand Clamped SKU total (null = never counted).
 * @param baselineLots Latest stock-take lots for this SKU.
 * @param attributedDeltas Warehouse movements after the count that name a carton.
 * Remaining (on-hand − lots − named movements) lands on the preferred carton, then other linked cartons, then unassigned.
 */
export function allocateWarehouseByCarton(input: {
  warehouseOnHand: number | null;
  baselineLots: CartonLot[];
  linkedPackIds: string[];
  preferredPackId: string | null;
  attributedDeltas: CartonLot[];
}): CartonLot[] {
  if (input.warehouseOnHand == null) return [];

  const units = new Map<string, number>();
  const add = (id: string | null, delta: number) => {
    const key = keyOf(id);
    const have = units.get(key) || 0;
    const next = have + delta;
    if (next >= 0) {
      units.set(key, next);
      return;
    }
    units.set(key, 0);
  };

  for (const lot of input.baselineLots) add(lot.packProfileId, Math.max(0, lot.units));
  for (const move of input.attributedDeltas) add(move.packProfileId, move.units);

  const target = Math.max(0, input.warehouseOnHand);
  const current = [...units.values()].reduce((sum, n) => sum + n, 0);
  let remainder = target - current;

  const drainOrder: string[] = [];
  const push = (id: string | null) => {
    const key = keyOf(id);
    if (!drainOrder.includes(key)) drainOrder.push(key);
  };
  if (input.preferredPackId) push(input.preferredPackId);
  for (const id of input.linkedPackIds) push(id);
  push(null);
  for (const key of units.keys()) push(key);

  if (remainder > 0) {
    const sink = input.preferredPackId || input.linkedPackIds[0] || null;
    add(sink, remainder);
    remainder = 0;
  } else if (remainder < 0) {
    let left = -remainder;
    for (const key of drainOrder) {
      if (left <= 0) break;
      const have = units.get(key) || 0;
      if (have <= 0) continue;
      const take = Math.min(have, left);
      units.set(key, have - take);
      left -= take;
    }
  }

  const ordered: string[] = [];
  for (const id of input.linkedPackIds) {
    const key = keyOf(id);
    if (!ordered.includes(key)) ordered.push(key);
  }
  if (input.preferredPackId && !ordered.includes(keyOf(input.preferredPackId))) {
    ordered.unshift(keyOf(input.preferredPackId));
  }
  for (const key of units.keys()) {
    if (!ordered.includes(key)) ordered.push(key);
  }

  const rows: CartonLot[] = [];
  for (const key of ordered) {
    const qty = Math.max(0, Math.round(units.get(key) || 0));
    const packProfileId = idOf(key);
    if (qty === 0 && packProfileId == null) continue;
    if (qty === 0 && !input.linkedPackIds.includes(packProfileId || "")) continue;
    rows.push({ packProfileId, units: qty });
  }
  return rows;
}
