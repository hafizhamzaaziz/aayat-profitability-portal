import type { Metadata } from "next";
import { requireAuth } from "@/lib/auth/guards";
import type { UserRole } from "@/lib/types/auth";
import { getAccountByIdForRole } from "@/lib/data/accounts";
import { createAdminClient } from "@/lib/supabase/admin";
import TasksWorkspace, { type AssigneeOption, type TaskNote, type TaskRow } from "./tasks-workspace";

export const metadata: Metadata = { title: "Tasks" };

export default async function TasksPage({
  searchParams,
}: {
  searchParams: { accountId?: string; task?: string };
}) {
  const { supabase, user } = await requireAuth();
  const { data: userRow } = await supabase.from("users").select("role").eq("id", user.id).single();
  const role = ((userRow?.role as UserRole) || "client") as UserRole;
  const accountId = searchParams.accountId;

  if (!accountId) {
    return <p className="text-slate-600">Select an account from the top bar to see its tasks.</p>;
  }

  const account = await getAccountByIdForRole(supabase, accountId, role, user.id);
  if (!account) {
    return <p className="rounded-2xl bg-red-50 px-3 py-2 text-sm text-red-700">The selected account was not found or you do not have access.</p>;
  }

  const canAssign = role === "admin" || role === "team";
  const { data: taskData, error } = await supabase
    .from("tasks")
    .select("id, title, status, deadline, assignee_id, created_by, created_at")
    .eq("account_id", account.id)
    .order("deadline", { ascending: true });
  if (error) {
    return <p className="rounded-2xl bg-red-50 px-3 py-2 text-sm text-red-700">{error.message}</p>;
  }

  const tasks = (taskData || []) as TaskRow[];
  const taskIds = tasks.map((task) => task.id);
  const { data: noteData } = taskIds.length
    ? await supabase.from("task_notes").select("id, task_id, author_id, body, created_at").in("task_id", taskIds).order("created_at", { ascending: true })
    : { data: [] };
  const notes = (noteData || []) as TaskNote[];

  const nameIds = Array.from(new Set([
    ...tasks.flatMap((task) => [task.assignee_id, task.created_by]),
    ...notes.map((note) => note.author_id),
  ].filter(Boolean)));
  const admin = createAdminClient();
  const { data: named } = nameIds.length
    ? await admin.from("users").select("id, full_name").in("id", nameIds)
    : { data: [] };
  const names: Record<string, string> = {};
  for (const person of named || []) names[String(person.id)] = String(person.full_name || "Someone");

  let assignees: AssigneeOption[] = [];
  if (canAssign) {
    const [{ data: staff }, { data: members }, { data: legacy }] = await Promise.all([
      admin.from("users").select("id, full_name, role").in("role", ["admin", "team"]).order("full_name"),
      admin.from("account_client_members").select("client_id").eq("account_id", account.id),
      admin.from("accounts").select("assigned_client_id").eq("id", account.id).maybeSingle(),
    ]);
    const clientIds = Array.from(new Set([
      ...((members || []).map((row) => String(row.client_id || ""))),
      String(legacy?.assigned_client_id || ""),
    ].filter(Boolean)));
    const { data: clients } = clientIds.length
      ? await admin.from("users").select("id, full_name, role").in("id", clientIds).eq("role", "client")
      : { data: [] };
    assignees = [...(staff || []), ...(clients || [])]
      .map((person) => ({
        id: String(person.id),
        name: String(person.full_name || "Unnamed"),
        role: (person.role === "client" ? "client" : person.role === "admin" ? "admin" : "team") as AssigneeOption["role"],
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date());

  return (
    <TasksWorkspace
      accountId={account.id}
      accountName={account.name}
      canAssign={canAssign}
      currentUserId={user.id}
      today={today}
      tasks={tasks}
      notes={notes}
      names={names}
      assignees={assignees}
      initialTaskId={searchParams.task || ""}
    />
  );
}
