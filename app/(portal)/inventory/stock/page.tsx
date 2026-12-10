import { redirect } from "next/navigation";
import { inventoryHref } from "../_components/inventory-shell";

export const dynamic = "force-dynamic";

/** Stock & ledger merged into Stocks (/inventory). */
export default function StockPageRedirect({ searchParams }: { searchParams: { accountId?: string } }) {
  const accountId = String(searchParams.accountId || "").trim();
  redirect(accountId ? inventoryHref("/inventory", accountId, { view: "count" }) : "/inventory");
}
