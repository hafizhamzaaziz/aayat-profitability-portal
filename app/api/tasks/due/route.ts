import { NextRequest } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { requireCronAuth } from "@/lib/auth/cron";
import { notifyTaskPeople } from "@/lib/tasks/notify";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** Morning reminder for tasks whose deadline is today in the UK. */
export async function GET(request: NextRequest) {
  const denied = requireCronAuth(request);
  if (denied) return denied;

  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date());
  const admin = createAdminClient();
  const { data, error } = await admin
    .from("tasks")
    .select("id, account_id, title, assignee_id, deadline, due_reminded_on, accounts(name)")
    .eq("deadline", today)
    .neq("status", "done");
  if (error) return Response.json({ ok: false, error: error.message }, { status: 502 });

  let reminded = 0;
  for (const task of data || []) {
    if (task.due_reminded_on === today) continue;
    const { data: claimed, error: claimError } = await admin
      .from("tasks")
      .update({ due_reminded_on: today })
      .eq("id", task.id)
      .or(`due_reminded_on.is.null,due_reminded_on.neq.${today}`)
      .select("id");
    if (claimError || !claimed?.length) continue;
    const account = Array.isArray(task.accounts) ? task.accounts[0] : task.accounts;
    const accountName = String(account?.name || "Account");
    await notifyTaskPeople({
      taskId: task.id,
      accountId: task.account_id,
      accountName,
      actorId: "",
      recipientIds: [task.assignee_id],
      eventKey: `task-due:${task.id}:${today}`,
      subject: `Due today: ${task.title}`,
      bellTitle: "Task due today",
      body: `${task.title} is due today.`,
      level: "warning",
    });
    reminded += 1;
  }

  return Response.json({ ok: true, today, reminded });
}
