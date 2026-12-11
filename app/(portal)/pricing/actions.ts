"use server";

import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { requireStaffAccountAccess } from "@/lib/auth/require-account";

export type PricingSheet = "amazon_fba" | "amazon_fbm" | "temu";

export type PricingSaveInput = {
  mappingId?: string | null;
  inputId?: string | null;
  sellingPrice?: number | null;
  fbaFee?: number | null;
  storageShip?: number | null;
  miscCost?: number | null;
  ppcPct?: number | null;
  dealPct?: number | null;
  temuBasePrice?: number | null;
  temuPlatformPrice?: number | null;
  temuShipping?: number | null;
  temuShipCost?: number | null;
  temuFulfilment?: number | null;
  temuAdsPct?: number | null;
  temuDealPct?: number | null;
  landingCost?: number | null;
};

function numOrNull(value: number | null | undefined) {
  if (value == null || value === ("" as unknown)) return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return n;
}

async function staff(accountId: string) {
  const supabase = createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ok: false as const, error: "Not signed in." };
  const id = String(accountId || "").trim();
  if (!id) return { ok: false as const, error: "Missing account." };
  const access = await requireStaffAccountAccess(supabase, user.id, id);
  if (!access.account) return { ok: false as const, error: "You do not have edit access to this account." };
  return { ok: true as const, supabase, accountId: id };
}

function payloadFrom(input: PricingSaveInput) {
  const row: Record<string, unknown> = { updated_at: new Date().toISOString() };
  if ("sellingPrice" in input) row.selling_price = numOrNull(input.sellingPrice);
  if ("fbaFee" in input) row.fba_fee = numOrNull(input.fbaFee);
  if ("storageShip" in input) row.storage_ship = numOrNull(input.storageShip);
  if ("miscCost" in input) row.misc_cost = numOrNull(input.miscCost);
  if ("ppcPct" in input) row.ppc_pct = numOrNull(input.ppcPct);
  if ("dealPct" in input) row.deal_pct = numOrNull(input.dealPct);
  if ("temuBasePrice" in input) row.temu_base_price = numOrNull(input.temuBasePrice);
  if ("temuPlatformPrice" in input) row.temu_platform_price = numOrNull(input.temuPlatformPrice);
  if ("temuShipping" in input) row.temu_shipping = numOrNull(input.temuShipping);
  if ("temuShipCost" in input) row.temu_ship_cost = numOrNull(input.temuShipCost);
  if ("temuFulfilment" in input) row.temu_fulfilment = numOrNull(input.temuFulfilment);
  if ("temuAdsPct" in input) row.temu_ads_pct = numOrNull(input.temuAdsPct);
  if ("temuDealPct" in input) row.temu_deal_pct = numOrNull(input.temuDealPct);
  if ("landingCost" in input) row.landing_cost = numOrNull(input.landingCost);
  return row;
}

function explain(message: string) {
  if (/pricing_manual_inputs|schema cache|landing_cost|product_name/i.test(message)) {
    return "Pricing storage needs a one-time update before manual rows can be saved.";
  }
  return message;
}

export async function savePricingInputs(accountId: string, input: PricingSaveInput): Promise<{ ok: true } | { ok: false; error: string }> {
  const s = await staff(accountId);
  if (!s.ok) return s;
  const fields = payloadFrom(input);
  if (input.inputId) {
    const { error } = await s.supabase.from("pricing_manual_inputs").update(fields).eq("id", input.inputId).eq("account_id", s.accountId);
    if (error) return { ok: false, error: explain(error.message) };
  } else if (input.mappingId) {
    const { error } = await s.supabase.from("pricing_manual_inputs").upsert(
      { ...fields, account_id: s.accountId, sku_mapping_id: input.mappingId },
      { onConflict: "account_id,sku_mapping_id" }
    );
    if (error) return { ok: false, error: explain(error.message) };
  } else {
    return { ok: false, error: "Missing row." };
  }
  revalidatePath("/pricing");
  return { ok: true };
}

export async function bulkSavePricing(accountId: string, inputs: PricingSaveInput[]): Promise<{ ok: true; saved: number } | { ok: false; error: string }> {
  let saved = 0;
  for (const input of inputs) {
    const res = await savePricingInputs(accountId, input);
    if (!res.ok) return res;
    saved += 1;
  }
  return { ok: true, saved };
}

export async function createManualPricingRow(
  accountId: string,
  input: {
    sheet: PricingSheet;
    productName: string;
    sku?: string | null;
    landing?: number | null;
    sellingPrice?: number | null;
    fbaFee?: number | null;
    storageShip?: number | null;
    ppcPct?: number | null;
    miscCost?: number | null;
    dealPct?: number | null;
    temuBasePrice?: number | null;
    temuPlatformPrice?: number | null;
    temuShipping?: number | null;
    temuShipCost?: number | null;
    temuFulfilment?: number | null;
    temuAdsPct?: number | null;
    temuDealPct?: number | null;
  }
): Promise<{ ok: true; id: string } | { ok: false; error: string }> {
  const s = await staff(accountId);
  if (!s.ok) return s;
  const name = String(input.productName || "").trim();
  if (!name) return { ok: false, error: "Add a product name." };
  const { data, error } = await s.supabase
    .from("pricing_manual_inputs")
    .insert({
      account_id: s.accountId,
      sheet: input.sheet,
      product_name: name,
      manual_sku: String(input.sku || "").trim() || null,
      landing_cost: numOrNull(input.landing),
      selling_price: numOrNull(input.sellingPrice),
      fba_fee: numOrNull(input.fbaFee),
      storage_ship: numOrNull(input.storageShip),
      ppc_pct: numOrNull(input.ppcPct),
      misc_cost: numOrNull(input.miscCost),
      deal_pct: input.sheet === "temu" ? numOrNull(input.temuDealPct) : numOrNull(input.dealPct),
      temu_base_price: numOrNull(input.temuBasePrice),
      temu_platform_price: numOrNull(input.temuPlatformPrice),
      temu_shipping: numOrNull(input.temuShipping),
      temu_ship_cost: numOrNull(input.temuShipCost),
      temu_fulfilment: numOrNull(input.temuFulfilment),
      temu_ads_pct: numOrNull(input.temuAdsPct),
      temu_deal_pct: numOrNull(input.temuDealPct),
    })
    .select("id")
    .single();
  if (error) return { ok: false, error: explain(error.message) };
  revalidatePath("/pricing");
  return { ok: true, id: String(data.id) };
}

export async function deleteManualPricingRow(accountId: string, inputId: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const s = await staff(accountId);
  if (!s.ok) return s;
  const { error } = await s.supabase
    .from("pricing_manual_inputs")
    .delete()
    .eq("id", inputId)
    .eq("account_id", s.accountId)
    .is("sku_mapping_id", null);
  if (error) return { ok: false, error: explain(error.message) };
  revalidatePath("/pricing");
  return { ok: true };
}
