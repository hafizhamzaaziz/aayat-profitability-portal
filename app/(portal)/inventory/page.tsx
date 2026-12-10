import type { Metadata } from "next";
import { loadInventoryWorkspace } from "@/lib/inventory/workspace";
import { getInventoryPageContext } from "./_components/page-context";
import { InventoryShell } from "./_components/inventory-shell";
import PlannerWorkspace from "./planner-workspace";

export const metadata: Metadata = { title: "Stocks" };
export const dynamic = "force-dynamic";

export default async function InventoryPage({
  searchParams,
}: {
  searchParams: { accountId?: string; view?: string };
}) {
  const page = await getInventoryPageContext(searchParams.accountId);
  if (!page.ok) return page.element;
  const { supabase, account, canEdit } = page.ctx;
  const workspace = await loadInventoryWorkspace(supabase, account.id, account.currency);

  return (
    <InventoryShell
      accountId={account.id}
      accountName={account.name}
      active="planner"
      title="Stocks"
      description="On-hand at FBA and 3PL, in transit, on order, and draft ship-to-FBA — plus what to order and ship next from sales velocity. Use Record stock take or CSV when counts need updating."
    >
      <PlannerWorkspace
        workspace={workspace}
        accountId={account.id}
        canEdit={canEdit}
        initialCountMode={searchParams.view === "count"}
      />
    </InventoryShell>
  );
}
