"use server";

import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { requireAccountAccess, requireStaffAccountAccess } from "@/lib/auth/require-account";
import { notifyTaskPeople } from "@/lib/tasks/notify";

type Result<T = undefined> = { ok: true; data?: T } | { ok: false; error: string };

const STATUSES = ["todo", "in_progress", "done"] as const;
type Status = (typeof STATUSES)[number];

function fail(err: unknown): { ok: false; error: string } {
  const message = err instanceof Error ? err.message : String(err);
  if (message.includes("cannot be assigned")) return { ok: false, error: "That person cannot be assigned on this account." };
  if (message.includes("only change the status")) return { ok: false, error: "You can only change the status of this task." };
  return { ok: false, error: message };
}

async function session() {
  const supabase = createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return null;
  return { supabase, userId: user.id };
}

function cleanTitle(value: string) {
  return value.replace(/\s+/g, " ").trim().slice(0, 200);
}

function cleanDate(value: string) {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : "";
}

async function accountName(supabase: ReturnType<typeof createClient>, accountId: string) {
  const { data } = await supabase.from("accounts").select("name").eq("id", accountId).maybeSingle();
  return String(data?.name || "Account");
}

export async function createTask(
  accountId: string,
  input: { title: string; assigneeId: string; deadline: string }
): Promise<Result<{ id: string }>> {
  const s = await session();
  if (!s) return { ok: false, error: "Not signed in." };
  const access = await requireStaffAccountAccess(s.supabase, s.userId, accountId);
  if (!access.account) return { ok: false, error: "You cannot add tasks on this account." };
  const title = cleanTitle(input.title);
  const deadline = cleanDate(input.deadline);
  const assigneeId = String(input.assigneeId || "").trim();
  if (!title) return { ok: false, error: "Enter a task title." };
  if (!deadline) return { ok: false, error: "Choose a deadline." };
  if (!assigneeId) return { ok: false, error: "Choose a person." };
  const { data, error } = await s.supabase
    .from("tasks")
    .insert({
      account_id: accountId,
      title,
      assignee_id: assigneeId,
      deadline,
      status: "todo",
      created_by: s.userId,
    })
    .select("id")
    .single();
  if (error) return fail(error);
  const name = access.account.name;
  await notifyTaskPeople({
    taskId: data.id,
    accountId,
    accountName: name,
    actorId: s.userId,
    recipientIds: [assigneeId],
    eventKey: `task-assign:${data.id}:${assigneeId}`,
    subject: `Task assigned: ${title}`,
    bellTitle: "Task assigned",
    body: `${title} is assigned to you. Deadline ${deadline.split("-").reverse().join("/")}.`,
  });
  revalidatePath("/tasks");
  return { ok: true, data: { id: data.id } };
}

export async function updateTask(
  accountId: string,
  input: { taskId: string; status?: Status; deadline?: string; assigneeId?: string }
): Promise<Result> {
  const s = await session();
  if (!s) return { ok: false, error: "Not signed in." };
  const access = await requireAccountAccess(s.supabase, s.userId, accountId);
  if (!access.account) return { ok: false, error: "You cannot open this account." };
  const { data: existing, error: loadError } = await s.supabase
    .from("tasks")
    .select("id, title, status, deadline, assignee_id, created_by")
    .eq("id", input.taskId)
    .eq("account_id", accountId)
    .maybeSingle();
  if (loadError) return fail(loadError);
  if (!existing) return { ok: false, error: "Task not found." };

  const staff = access.role === "admin" || access.role === "team";
  if (!staff && existing.assignee_id !== s.userId) return { ok: false, error: "This task is not assigned to you." };

  const patch: Record<string, string> = { updated_at: new Date().toISOString() };
  if (input.status && STATUSES.includes(input.status) && input.status !== existing.status) patch.status = input.status;
  if (staff && input.deadline && cleanDate(input.deadline) && cleanDate(input.deadline) !== existing.deadline) patch.deadline = cleanDate(input.deadline);
  if (staff && input.assigneeId && input.assigneeId !== existing.assignee_id) patch.assignee_id = input.assigneeId;
  if (Object.keys(patch).length === 1) return { ok: true };

  const { error } = await s.supabase.from("tasks").update(patch).eq("id", existing.id).eq("account_id", accountId);
  if (error) return fail(error);

  const name = await accountName(s.supabase, accountId);
  const title = String(existing.title);
  if (patch.status) {
    const label = patch.status === "todo" ? "To do" : patch.status === "in_progress" ? "In progress" : "Done";
    await notifyTaskPeople({
      taskId: existing.id,
      accountId,
      accountName: name,
      actorId: s.userId,
      recipientIds: [String(existing.assignee_id), String(existing.created_by)],
      eventKey: `task-status:${existing.id}:${patch.status}:${Date.now()}`,
      subject: `Task updated: ${title}`,
      bellTitle: "Task status changed",
      body: `${title} is now ${label}.`,
      level: patch.status === "done" ? "success" : "info",
    });
  }
  if (patch.deadline) {
    await notifyTaskPeople({
      taskId: existing.id,
      accountId,
      accountName: name,
      actorId: s.userId,
      recipientIds: [String(patch.assignee_id || existing.assignee_id)],
      eventKey: `task-deadline:${existing.id}:${patch.deadline}`,
      subject: `Deadline changed: ${title}`,
      bellTitle: "Deadline changed",
      body: `${title} is now due ${patch.deadline.split("-").reverse().join("/")}.`,
      level: "warning",
    });
  }
  if (patch.assignee_id) {
    await notifyTaskPeople({
      taskId: existing.id,
      accountId,
      accountName: name,
      actorId: s.userId,
      recipientIds: [patch.assignee_id],
      eventKey: `task-assign:${existing.id}:${patch.assignee_id}`,
      subject: `Task assigned: ${title}`,
      bellTitle: "Task assigned",
      body: `${title} is assigned to you. Deadline ${(patch.deadline || existing.deadline).split("-").reverse().join("/")}.`,
    });
  }
  revalidatePath("/tasks");
  return { ok: true };
}

export async function addTaskNote(accountId: string, input: { taskId: string; body: string }): Promise<Result> {
  const s = await session();
  if (!s) return { ok: false, error: "Not signed in." };
  const access = await requireAccountAccess(s.supabase, s.userId, accountId);
  if (!access.account) return { ok: false, error: "You cannot open this account." };
  const body = input.body.replace(/\s+/g, " ").trim().slice(0, 4000);
  if (!body) return { ok: false, error: "Write a note first." };
  const { data: task, error: loadError } = await s.supabase
    .from("tasks")
    .select("id, title, assignee_id, created_by")
    .eq("id", input.taskId)
    .eq("account_id", accountId)
    .maybeSingle();
  if (loadError) return fail(loadError);
  if (!task) return { ok: false, error: "Task not found." };
  const { data: note, error } = await s.supabase
    .from("task_notes")
    .insert({ task_id: task.id, author_id: s.userId, body })
    .select("id")
    .single();
  if (error) return fail(error);
  await notifyTaskPeople({
    taskId: task.id,
    accountId,
    accountName: access.account.name,
    actorId: s.userId,
    recipientIds: [String(task.assignee_id), String(task.created_by)],
    eventKey: `task-note:${note.id}`,
    subject: `Note on: ${task.title}`,
    bellTitle: "New task note",
    body: `${task.title}: ${body.slice(0, 180)}`,
  });
  revalidatePath("/tasks");
  return { ok: true };
}
