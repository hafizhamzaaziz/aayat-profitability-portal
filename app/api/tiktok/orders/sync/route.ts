import { NextRequest } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { requireStaffAccountAccess } from "@/lib/auth/require-account";
import { loadTiktokClient, updateTiktokSyncStatus } from "@/lib/tiktok/credentials";
import { fetchTiktokFeesByOrderId } from "@/lib/tiktok/finance";
import { fetchTiktokOrderRows } from "@/lib/tiktok/orders";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

type SyncBody = {
  accountId?: string;
  from?: string; // YYYY-MM-DD (inclusive)
  to?: string; // YYYY-MM-DD (inclusive)
  /** When true, skip Finance statement pull (orders only). Default false. */
  skipFinance?: boolean;
};

function toIsoDate(value: unknown): string | null {
  if (typeof value !== "string") return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  return value;
}

/**
 * POST /api/tiktok/orders/sync
 *   body: { accountId, from, to }
 *
 * Pulls TikTok Shop orders created within [from 00:00, to+1 00:00) and returns
 * them as normalized rows (same shape as the "All orders" export). Also pulls
 * Finance statement transactions (seller.finance.info) and stamps
 * "Platform Fee Amount" when an order has settled — otherwise P&L keeps the
 * 12% + £0.50 estimate for that order.
 *
 * Nothing is persisted here; the workbench previews then Save.
 *
 * Admin/team only.
 */
export async function POST(request: NextRequest) {
  const userClient = createClient();
  const {
    data: { user },
  } = await userClient.auth.getUser();
  if (!user) return Response.json({ ok: false, error: "Unauthorized" }, { status: 401 });

  let body: SyncBody;
  try {
    body = (await request.json()) as SyncBody;
  } catch {
    return Response.json({ ok: false, error: "Invalid JSON body" }, { status: 400 });
  }
  const accountId = String(body.accountId || "").trim();
  if (!accountId) return Response.json({ ok: false, error: "Missing accountId" }, { status: 400 });

  const access = await requireStaffAccountAccess(userClient, user.id, accountId);
  if (!access.account) return Response.json({ ok: false, error: "Forbidden" }, { status: 403 });

  const from = toIsoDate(body.from);
  const to = toIsoDate(body.to);
  if (!from || !to) {
    return Response.json({ ok: false, error: "from and to must be YYYY-MM-DD" }, { status: 400 });
  }
  if (from > to) return Response.json({ ok: false, error: "from must be on or before to" }, { status: 400 });

  const admin = createAdminClient();
  const { data: account, error: acctError } = await admin
    .from("accounts")
    .select("id, name")
    .eq("id", accountId)
    .single();
  if (acctError || !account) {
    return Response.json({ ok: false, error: "Account not found" }, { status: 404 });
  }

  // Inclusive day range → [from 00:00, to+1 day 00:00) in UTC.
  const fromIso = `${from}T00:00:00.000Z`;
  const toNextDay = new Date(`${to}T00:00:00.000Z`);
  toNextDay.setUTCDate(toNextDay.getUTCDate() + 1);
  const toIso = toNextDay.toISOString();

  try {
    const { client, shopName } = await loadTiktokClient(accountId);

    let financeWarning: string | null = null;
    let feesMatched = 0;
    let statementCount = 0;
    let transactionCount = 0;
    let fees = null as Awaited<ReturnType<typeof fetchTiktokFeesByOrderId>>["fees"] | null;

    if (!body.skipFinance) {
      try {
        const finance = await fetchTiktokFeesByOrderId(client, fromIso, toIso);
        fees = finance.fees;
        statementCount = finance.statementCount;
        transactionCount = finance.transactionCount;
      } catch (financeErr) {
        // Orders still useful without Finance; common until seller re-auths with seller.finance.info.
        financeWarning =
          financeErr instanceof Error ? financeErr.message : String(financeErr);
        fees = null;
      }
    }

    const result = await fetchTiktokOrderRows(client, fromIso, toIso, { fees });
    feesMatched = result.feesMatched;
    await updateTiktokSyncStatus(accountId, { ok: true });
    return Response.json({
      ok: true,
      rows: result.rows,
      orderCount: result.orderCount,
      lineCount: result.rows.length,
      pages: result.pages,
      shopName,
      range: { from, to },
      finance: {
        ok: !financeWarning,
        warning: financeWarning,
        statementCount,
        transactionCount,
        feesMatched,
        estimatedOrders: Math.max(0, result.orderCount - feesMatched),
      },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await updateTiktokSyncStatus(accountId, { ok: false, error: message });
    return Response.json({ ok: false, error: message }, { status: 502 });
  }
}
