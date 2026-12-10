import type { Metadata } from "next";
import { balancesAfterEvents, type EventBalance } from "@/lib/inventory/event-balance";
import { loadInventoryWorkspace } from "@/lib/inventory/workspace";
import { createAdminClient } from "@/lib/supabase/admin";
import { fetchAllRows } from "@/lib/supabase/fetch-all";
import { addDays, todayIsoUtc } from "@/lib/utils/date";
import { getInventoryPageContext } from "../_components/page-context";
import { InventoryShell } from "../_components/inventory-shell";
import EventsWorkspace, { type LedgerEvent } from "./events-workspace";

export const metadata: Metadata = { title: "Events" };
export const dynamic = "force-dynamic";

const ALL_SKU_CAP = 800;

function isIso(v: string | undefined) {
  return !!v && /^\d{4}-\d{2}-\d{2}$/.test(v);
}

function isUuid(v: string | undefined) {
  return !!v && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v);
}

function dailySaleType(platform: string, channel: string | null): string {
  if (platform === "amazon") return channel === "fba" ? "daily_sale_fba" : "daily_sale_fbm";
  if (platform === "temu") return "daily_sale_temu";
  if (platform === "tiktok") return "daily_sale_tiktok";
  return `daily_sale_${platform}`;
}

export default async function InventoryEventsPage({
  searchParams,
}: {
  searchParams: { accountId?: string; sku?: string; from?: string; to?: string };
}) {
  const page = await getInventoryPageContext(searchParams.accountId);
  if (!page.ok) return page.element;
  const { supabase, account, canEdit } = page.ctx;

  const today = todayIsoUtc();
  const to = isIso(searchParams.to) ? searchParams.to! : today;
  const from = isIso(searchParams.from) ? searchParams.from! : addDays(to, -89);
  const sku = isUuid(searchParams.sku) ? searchParams.sku! : "";
  const scoped = Boolean(sku);

  const workspace = await loadInventoryWorkspace(supabase, account.id, account.currency);
  const knownSku = scoped && workspace.skus.some((s) => s.mappingId === sku) ? sku : "";
  const filterSku = knownSku || "";

  const { data: allLinks } = await supabase
    .from("channel_sku_links")
    .select("platform, external_sku, sku_mapping_id")
    .eq("account_id", account.id)
    .not("sku_mapping_id", "is", null);

  // Resolve any leftover channel-shadow mapping ids from the DB (not workspace),
  // so Temu/TikTok sales still attribute to the Amazon host in Event balances.
  const temuKeys = (allLinks || [])
    .filter((l) => l.platform === "temu" && l.external_sku)
    .map((l) => String(l.external_sku).trim());
  const tiktokKeys = (allLinks || [])
    .filter((l) => l.platform === "tiktok" && l.external_sku)
    .map((l) => String(l.external_sku).trim());
  const [{ data: temuMaps }, { data: tiktokMaps }] = await Promise.all([
    temuKeys.length
      ? supabase
          .from("sku_mappings")
          .select("id, temu_sku_id")
          .eq("account_id", account.id)
          .in("temu_sku_id", temuKeys)
      : Promise.resolve({ data: [] as Array<{ id: string; temu_sku_id: string | null }> }),
    tiktokKeys.length
      ? supabase
          .from("sku_mappings")
          .select("id, tiktok_seller_sku")
          .eq("account_id", account.id)
          .in("tiktok_seller_sku", tiktokKeys)
      : Promise.resolve({ data: [] as Array<{ id: string; tiktok_seller_sku: string | null }> }),
  ]);
  const temuBySku = new Map(
    (temuMaps || [])
      .filter((m) => m.temu_sku_id)
      .map((m) => [String(m.temu_sku_id).trim().toUpperCase(), String(m.id)])
  );
  const tiktokBySku = new Map(
    (tiktokMaps || [])
      .filter((m) => m.tiktok_seller_sku)
      .map((m) => [String(m.tiktok_seller_sku).trim().toUpperCase(), String(m.id)])
  );

  const hostByChannelMapping = new Map<string, { hostId: string; platform: string; externalSku: string }>();
  const linkedSaleByMapping = new Map<string, { platform: string; externalSku: string }>();
  for (const link of allLinks || []) {
    const platform = String(link.platform || "");
    const external = String(link.external_sku || "").trim();
    const hostId = String(link.sku_mapping_id || "");
    if (!external || !hostId) continue;
    const key = external.toUpperCase();
    const channelMappingId =
      platform === "temu" ? temuBySku.get(key) : platform === "tiktok" ? tiktokBySku.get(key) : undefined;
    if (channelMappingId && channelMappingId !== hostId) {
      hostByChannelMapping.set(channelMappingId, { hostId, platform, externalSku: external });
      if (!filterSku || hostId === filterSku) {
        linkedSaleByMapping.set(channelMappingId, { platform, externalSku: external });
      }
    }
  }
  const saleMappingIds = filterSku ? [filterSku, ...linkedSaleByMapping.keys()] : [];

  const movementSelect =
    "id, sku_mapping_id, movement_date, movement_type, units_delta, location, warehouse_id, reference_type, reference_id, notes, created_by, created_at";
  const levelSelect =
    "id, sku_mapping_id, level_date, amazon_units, warehouse_units, source, notes, updated_by, updated_at";
  const saleSelect =
    "id, sku_mapping_id, sale_date, platform, channel, warehouse_id, sold_units, returns_units, notes, source, created_by, created_at, updated_at";

  const [movementsRes, salesRes] = await Promise.all([
    filterSku
      ? fetchAllRows<Record<string, unknown>>((a, b) =>
          supabase
            .from("inventory_movements")
            .select(movementSelect)
            .eq("account_id", account.id)
            .eq("sku_mapping_id", filterSku)
            .gte("movement_date", from)
            .lte("movement_date", to)
            .order("created_at", { ascending: false })
            .range(a, b)
        )
      : supabase
          .from("inventory_movements")
          .select(movementSelect)
          .eq("account_id", account.id)
          .gte("movement_date", from)
          .lte("movement_date", to)
          .order("created_at", { ascending: false })
          .limit(ALL_SKU_CAP),
    filterSku
      ? fetchAllRows<Record<string, unknown>>((a, b) =>
          supabase
            .from("inventory_daily_sales")
            .select(saleSelect)
            .eq("account_id", account.id)
            .in("sku_mapping_id", saleMappingIds)
            .gte("sale_date", from)
            .lte("sale_date", to)
            .order("sale_date", { ascending: false })
            .order("id", { ascending: true })
            .range(a, b)
        )
      : supabase
          .from("inventory_daily_sales")
          .select(saleSelect)
          .eq("account_id", account.id)
          .gte("sale_date", from)
          .lte("sale_date", to)
          .order("sale_date", { ascending: false })
          .order("id", { ascending: true })
          .limit(400),
  ]);

  const [{ data: pos }, { data: ships }] = await Promise.all([
    supabase.from("purchase_orders").select("id, po_number").eq("account_id", account.id),
    supabase.from("fba_shipments").select("id, shipment_name").eq("account_id", account.id),
  ]);
  const poNumber = new Map((pos || []).map((p) => [String(p.id), String(p.po_number)]));
  const shipName = new Map((ships || []).map((s) => [String(s.id), String(s.shipment_name)]));
  const warehouseName = new Map(workspace.warehouses.map((w) => [w.id, w.name]));

  const movementRows = (("data" in movementsRes ? movementsRes.data : []) || []) as Array<Record<string, unknown>>;
  const saleRows = (("data" in salesRes ? salesRes.data : []) || []) as Array<Record<string, unknown>>;

  // Mapping IDs that need stock-take context for Balance (after Temu→Amazon remap).
  const balanceMappingIds = new Set<string>();
  if (filterSku) balanceMappingIds.add(filterSku);
  for (const row of movementRows) balanceMappingIds.add(String(row.sku_mapping_id));
  for (const row of saleRows) {
    const sourceId = String(row.sku_mapping_id);
    balanceMappingIds.add(hostByChannelMapping.get(sourceId)?.hostId || sourceId);
  }
  const balanceIdList = Array.from(balanceMappingIds).filter(Boolean);

  // Pull every stock take for those SKUs up to `to` — not a global 300-row sample.
  // Rows before `from` seed opening; rows in [from, to] become stock_take events.
  const openingBalances: Record<string, { fba: number; warehouse: number; levelDate: string }> = {};
  const levelRows: Array<Record<string, unknown>> = [];
  if (balanceIdList.length) {
    const { data: levelData } = await supabase
      .from("inventory_levels")
      .select(levelSelect)
      .eq("account_id", account.id)
      .in("sku_mapping_id", balanceIdList)
      .lte("level_date", to)
      .order("level_date", { ascending: false })
      .order("updated_at", { ascending: false })
      .limit(Math.min(Math.max(balanceIdList.length * 12, 100), 5000));
    for (const row of levelData || []) {
      const mid = String(row.sku_mapping_id);
      const levelDate = String(row.level_date);
      if (levelDate < from) {
        if (!openingBalances[mid]) {
          openingBalances[mid] = {
            fba: Number(row.amazon_units || 0),
            warehouse: Number(row.warehouse_units || 0),
            levelDate,
          };
        }
      } else {
        levelRows.push(row);
      }
    }
  }

  const actorIds = Array.from(
    new Set(
      [
        ...movementRows.map((row) => String(row.created_by || "")),
        ...levelRows.map((row) => String(row.updated_by || "")),
        ...saleRows.map((row) => String(row.created_by || "")),
      ].filter(Boolean)
    )
  );
  const admin = createAdminClient();
  const { data: people } = actorIds.length
    ? await admin.from("users").select("id, full_name").in("id", actorIds)
    : { data: [] as Array<{ id: string; full_name: string | null }> };
  const actorName = new Map((people || []).map((person) => [String(person.id), String(person.full_name || "").trim() || "Former user"]));
  const who = (id: unknown) => {
    const key = String(id || "");
    return key ? actorName.get(key) || "Former user" : null;
  };

  const dailySalesHref = `/inventory/daily-sales`;

  const allEvents: LedgerEvent[] = [
    ...movementRows.map((m) => ({
      id: String(m.id),
      kind: "movement" as const,
      mappingId: String(m.sku_mapping_id),
      date: String(m.movement_date),
      createdAt: String(m.created_at),
      type: String(m.movement_type),
      location: String(m.location || "warehouse"),
      delta: Number(m.units_delta || 0),
      warehouse: m.warehouse_id ? warehouseName.get(String(m.warehouse_id)) || null : null,
      reference:
        m.reference_type === "purchase_order"
          ? { label: poNumber.get(String(m.reference_id)) || "PO", href: `/inventory/purchase-orders/${m.reference_id}` }
          : m.reference_type === "fba_shipment"
            ? { label: shipName.get(String(m.reference_id)) || "FBA shipment", href: `/inventory/fba-shipments/${m.reference_id}` }
            : null,
      notes: (m.notes as string | null) || null,
      actor: who(m.created_by),
      deletable: !m.reference_type,
    })),
    ...levelRows.map((l) => ({
      id: String(l.id),
      kind: "stock_take" as const,
      mappingId: String(l.sku_mapping_id),
      date: String(l.level_date),
      createdAt: String(l.updated_at),
      type: "stock_take",
      location: "both",
      delta: 0,
      fba: Number(l.amazon_units || 0),
      warehouseUnits: Number(l.warehouse_units || 0),
      warehouse: null,
      reference: null,
      notes: (l.notes as string | null) || (l.source === "sp_api" ? "Synced from Amazon" : null),
      actor: l.source === "sp_api" ? "Amazon sync" : who(l.updated_by),
      deletable: false,
    })),
    ...saleRows.map((s) => {
      const sourceMappingId = String(s.sku_mapping_id);
      const hostInfo = hostByChannelMapping.get(sourceMappingId);
      const linked = hostInfo || linkedSaleByMapping.get(sourceMappingId);
      const platform = String(s.platform || linked?.platform || "");
      const channel = (s.channel as string | null) || null;
      const sold = Number(s.sold_units || 0);
      const returns = Number(s.returns_units || 0);
      const source = String(s.source || "");
      const channelLabel = linked
        ? `Linked ${linked.platform === "tiktok" ? "TikTok" : "Temu"} SKU ${linked.externalSku}`
        : "";
      const noteBits = [
        (s.notes as string | null)?.trim() || "",
        channelLabel,
        returns > 0 ? `${returns.toLocaleString("en-GB")} return${returns === 1 ? "" : "s"}` : "",
        source && source !== "manual" ? `Source ${source}` : "",
      ].filter(Boolean);
      return {
        id: String(s.id),
        kind: "daily_sale" as const,
        mappingId: hostInfo?.hostId || sourceMappingId,
        date: String(s.sale_date),
        createdAt: String(s.updated_at || s.created_at),
        type: dailySaleType(platform, channel),
        location: platform === "amazon" && channel === "fba" ? "amazon" : "warehouse",
        delta: -Math.abs(sold),
        returnsUnits: returns,
        warehouse: s.warehouse_id ? warehouseName.get(String(s.warehouse_id)) || null : null,
        reference: { label: "Daily sales", href: dailySalesHref },
        notes: noteBits.join(" · ") || null,
        actor: who(s.created_by) || (source === "sp_api" || source === "amazon" ? "Amazon sync" : null),
        deletable: false,
      };
    }),
  ].sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : a.date < b.date ? 1 : -1));

  // Balance must use the full set (incl. stock takes). Display can stay capped.
  const balanceMap = balancesAfterEvents(allEvents, openingBalances);
  const balances: Record<string, EventBalance> = {};
  balanceMap.forEach((v, k) => {
    balances[k] = v;
  });

  const displayEvents = filterSku ? allEvents : allEvents.slice(0, ALL_SKU_CAP);

  return (
    <InventoryShell
      accountId={account.id}
      accountName={account.name}
      active="events"
      title="Events"
      description="Who changed a stock number, when they did it, and why. Balance is FBA and 3PL remaining after that row. Pick an Amazon SKU to include linked Temu/TikTok daily sales that reduce its 3PL."
    >
      <EventsWorkspace
        workspace={workspace}
        accountId={account.id}
        canEdit={canEdit}
        events={displayEvents}
        openingBalances={openingBalances}
        balances={balances}
        initialSku={filterSku}
        initialFrom={from}
        initialTo={to}
      />
    </InventoryShell>
  );
}
