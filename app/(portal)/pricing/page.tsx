import type { Metadata } from "next";
import { requireAuth } from "@/lib/auth/guards";
import type { UserRole } from "@/lib/types/auth";
import { getAccountByIdForRole } from "@/lib/data/accounts";
import { loadPricingWorkspace } from "@/lib/pricing/load";
import PricingWorkspace from "./pricing-workspace";

export const metadata: Metadata = { title: "Pricing" };

export default async function PricingPage({ searchParams }: { searchParams: { accountId?: string } }) {
  const { supabase, user } = await requireAuth();
  const { data: userRow } = await supabase.from("users").select("role").eq("id", user.id).single();
  const role = ((userRow?.role as UserRole) || "client") as UserRole;
  const accountId = searchParams.accountId;

  if (!accountId) {
    return <p className="text-slate-600">Select an account from the topbar to open the pricing calculator.</p>;
  }

  const account = await getAccountByIdForRole(supabase, accountId, role, user.id);
  if (!account) {
    return <p className="rounded-2xl bg-red-50 px-3 py-2 text-sm text-red-700">The selected account was not found or you do not have access.</p>;
  }

  const canEdit = role === "admin" || role === "team";
  let workspace;
  try {
    workspace = await loadPricingWorkspace(supabase, account.id);
  } catch (err) {
    return (
      <p className="rounded-2xl bg-red-50 px-3 py-2 text-sm text-red-700">
        {err instanceof Error ? err.message : "Could not load pricing."}
      </p>
    );
  }

  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-xl font-semibold text-slate-900">Pricing</h1>
        <p className="mt-1 max-w-3xl text-sm text-slate-600">
          Manual unit margin for {account.name}. Landing cost is read from COGS. Nothing here changes reports or stock.
        </p>
      </div>
      <PricingWorkspace accountId={account.id} canEdit={canEdit} amazon={workspace.amazon} temu={workspace.temu} />
    </div>
  );
}
