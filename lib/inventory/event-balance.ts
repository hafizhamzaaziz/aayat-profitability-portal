/** Opening counts before the Events date range (latest stock take before From). */
export type OpeningBalance = {
  fba: number;
  warehouse: number;
  levelDate: string;
};

export type BalanceEvent = {
  id: string;
  kind: "movement" | "stock_take" | "daily_sale";
  mappingId: string;
  date: string;
  createdAt: string;
  type: string;
  location: string;
  delta: number;
  fba?: number;
  warehouseUnits?: number;
  returnsUnits?: number;
};

export type EventBalance = {
  fba: number | null;
  warehouse: number | null;
};

function eventKey(e: Pick<BalanceEvent, "kind" | "id">) {
  return `${e.kind}:${e.id}`;
}

function affectsAmazon(e: BalanceEvent) {
  if (e.kind === "daily_sale") return e.type === "daily_sale_fba";
  return e.location === "amazon";
}

/**
 * Running FBA / 3PL after each event, matching stock rules:
 * stock take sets both; FBA daily sales hit Amazon; everything else hits 3PL;
 * sales on or before the latest stock-take date stay inside that count.
 */
export function balancesAfterEvents(
  events: BalanceEvent[],
  openings: Record<string, OpeningBalance | undefined> = {}
): Map<string, EventBalance> {
  const bySku = new Map<string, BalanceEvent[]>();
  for (const event of events) {
    const list = bySku.get(event.mappingId) || [];
    list.push(event);
    bySku.set(event.mappingId, list);
  }

  const out = new Map<string, EventBalance>();
  for (const [mappingId, list] of bySku) {
    list.sort((a, b) => {
      if (a.date !== b.date) return a.date < b.date ? -1 : 1;
      if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
      return eventKey(a).localeCompare(eventKey(b));
    });

    const opening = openings[mappingId];
    let fba: number | null = opening ? opening.fba : null;
    let warehouse: number | null = opening ? opening.warehouse : null;
    let lastTakeDate: string | null = opening ? opening.levelDate : null;

    for (const event of list) {
      if (event.kind === "stock_take") {
        fba = event.fba ?? 0;
        warehouse = event.warehouseUnits ?? 0;
        lastTakeDate = event.date;
      } else if (event.kind === "daily_sale") {
        const afterTake = !lastTakeDate || event.date > lastTakeDate;
        if (afterTake) {
          if (affectsAmazon(event)) {
            if (fba != null) fba += event.delta;
          } else if (warehouse != null) {
            warehouse += event.delta;
            if (event.returnsUnits) warehouse += event.returnsUnits;
          }
        }
      } else {
        // Movements after a stock take still move stock (same as inventory_stock_position).
        if (affectsAmazon(event)) {
          if (fba != null) fba += event.delta;
        } else if (warehouse != null) {
          warehouse += event.delta;
        }
      }
      out.set(eventKey(event), { fba, warehouse });
    }
  }
  return out;
}
