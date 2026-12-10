"use client";

import { useEffect, useMemo, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { addTaskNote, createTask, updateTask } from "./actions";
import { formatUkDate } from "@/lib/utils/date";

export type TaskRow = {
  id: string;
  title: string;
  status: "todo" | "in_progress" | "done";
  deadline: string;
  assignee_id: string;
  created_by: string;
  created_at: string;
};

export type TaskNote = {
  id: string;
  task_id: string;
  author_id: string;
  body: string;
  created_at: string;
};

export type AssigneeOption = { id: string; name: string; role: "admin" | "team" | "client" };

const STATUS_LABEL = { todo: "To do", in_progress: "In progress", done: "Done" } as const;

function overdue(task: TaskRow, today: string) {
  return task.status !== "done" && task.deadline < today;
}

export default function TasksWorkspace({
  accountId,
  accountName,
  canAssign,
  currentUserId,
  today,
  tasks,
  notes,
  names,
  assignees,
  initialTaskId,
}: {
  accountId: string;
  accountName: string;
  canAssign: boolean;
  currentUserId: string;
  today: string;
  tasks: TaskRow[];
  notes: TaskNote[];
  names: Record<string, string>;
  assignees: AssigneeOption[];
  initialTaskId: string;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<"all" | "todo" | "in_progress" | "done" | "overdue">("all");
  const [mine, setMine] = useState(false);
  const [selectedId, setSelectedId] = useState(initialTaskId);
  const [creating, setCreating] = useState(false);
  const [title, setTitle] = useState("");
  const [assigneeId, setAssigneeId] = useState("");
  const [deadline, setDeadline] = useState(today);
  const [note, setNote] = useState("");

  const visible = useMemo(() => {
    return tasks.filter((task) => {
      if (mine && task.assignee_id !== currentUserId) return false;
      if (filter === "overdue") return overdue(task, today);
      if (filter === "all") return true;
      return task.status === filter;
    });
  }, [tasks, filter, mine, currentUserId, today]);

  useEffect(() => {
    if (!initialTaskId) return;
    setSelectedId(initialTaskId);
    setFilter("all");
    setMine(false);
  }, [initialTaskId]);

  useEffect(() => {
    if (!initialTaskId) return;
    document.getElementById(`task-row-${initialTaskId}`)?.scrollIntoView({ block: "nearest" });
  }, [initialTaskId, visible]);

  const selected = tasks.find((task) => task.id === selectedId) || (selectedId ? null : visible[0] || null);
  const selectedNotes = notes.filter((item) => item.task_id === selected?.id);

  function run(action: () => Promise<{ ok: boolean; error?: string }>) {
    setError(null);
    startTransition(async () => {
      const result = await action();
      if (!result.ok) setError(result.error || "Could not save.");
      else router.refresh();
    });
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <p className="text-slate-600">Account: <span className="font-semibold">{accountName}</span></p>
          <p className="mt-1 text-sm text-slate-500">Assign one person, set a deadline, and keep the notes on the task.</p>
        </div>
        {canAssign ? (
          <button type="button" onClick={() => setCreating((open) => !open)} className="rounded-xl bg-slate-900 px-3 py-2 text-sm font-semibold text-white">
            {creating ? "Close" : "New task"}
          </button>
        ) : null}
      </div>

      {error ? <p className="rounded-xl bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p> : null}

      {creating && canAssign ? (
        <form
          className="grid gap-3 rounded-2xl border border-slate-200 bg-white p-4 md:grid-cols-[minmax(0,1fr)_220px_160px_auto]"
          onSubmit={(event) => {
            event.preventDefault();
            run(async () => {
              const result = await createTask(accountId, { title, assigneeId, deadline });
              if (result.ok && result.data?.id) {
                setSelectedId(result.data.id);
                setTitle("");
                setCreating(false);
              }
              return result;
            });
          }}
        >
          <input value={title} onChange={(event) => setTitle(event.target.value)} placeholder="What needs doing?" className="rounded-lg border border-slate-300 px-3 py-2 text-sm" />
          <select value={assigneeId} onChange={(event) => setAssigneeId(event.target.value)} className="rounded-lg border border-slate-300 px-3 py-2 text-sm">
            <option value="">Assign to…</option>
            <optgroup label="Team">
              {assignees.filter((person) => person.role !== "client").map((person) => <option key={person.id} value={person.id}>{person.name}</option>)}
            </optgroup>
            <optgroup label="Clients">
              {assignees.filter((person) => person.role === "client").map((person) => <option key={person.id} value={person.id}>{person.name}</option>)}
            </optgroup>
          </select>
          <input type="date" value={deadline} onChange={(event) => setDeadline(event.target.value)} className="rounded-lg border border-slate-300 px-3 py-2 text-sm" />
          <button type="submit" disabled={pending} className="rounded-lg bg-slate-900 px-3 py-2 text-sm font-semibold text-white disabled:opacity-40">Add</button>
        </form>
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        {(["all", "todo", "in_progress", "done", "overdue"] as const).map((key) => (
          <button key={key} type="button" onClick={() => setFilter(key)} className={`rounded-full px-3 py-1 text-xs font-semibold ${filter === key ? "bg-slate-900 text-white" : "bg-white text-slate-600 ring-1 ring-slate-200"}`}>
            {key === "all" ? "All" : key === "overdue" ? "Overdue" : STATUS_LABEL[key]}
          </button>
        ))}
        {canAssign ? (
          <label className="ml-auto flex items-center gap-2 text-sm text-slate-600">
            <input type="checkbox" checked={mine} onChange={(event) => setMine(event.target.checked)} /> Assigned to me
          </label>
        ) : null}
      </div>

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(320px,420px)]">
        <div className="overflow-x-auto rounded-2xl border border-slate-200 bg-white">
          <table className="min-w-full text-sm">
            <thead>
              <tr className="bg-slate-50 text-left text-xs uppercase tracking-wide text-slate-500">
                <th className="px-3 py-2">Task</th>
                <th className="px-3 py-2">Assignee</th>
                <th className="px-3 py-2">Deadline</th>
                <th className="px-3 py-2">Status</th>
              </tr>
            </thead>
            <tbody>
              {visible.length === 0 ? (
                <tr><td colSpan={4} className="px-3 py-6 text-slate-500">No tasks for this view.</td></tr>
              ) : visible.map((task) => (
                <tr id={`task-row-${task.id}`} key={task.id} onClick={() => setSelectedId(task.id)} className={`cursor-pointer border-t border-slate-100 ${selected?.id === task.id ? "bg-[var(--md-primary-container)]" : ""}`}>
                  <td className="px-3 py-2 font-medium text-slate-900">{task.title}</td>
                  <td className="px-3 py-2 text-slate-600">{names[task.assignee_id] || "Someone"}</td>
                  <td className={`px-3 py-2 ${overdue(task, today) ? "font-semibold text-amber-700" : "text-slate-600"}`}>
                    {formatUkDate(task.deadline)}{overdue(task, today) ? " · overdue" : ""}
                  </td>
                  <td className="px-3 py-2 text-slate-600">{STATUS_LABEL[task.status]}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {selected ? (
          <section className="rounded-2xl border border-slate-200 bg-white p-4">
            <h2 className="text-base font-semibold text-slate-900">{selected.title}</h2>
            <p className="mt-1 text-xs text-slate-500">Assigned by {names[selected.created_by] || "Someone"}</p>
            <div className="mt-3 grid gap-2">
              <label className="text-xs font-semibold uppercase tracking-wide text-slate-500">
                Status
                <select
                  value={selected.status}
                  disabled={pending}
                  onChange={(event) => run(() => updateTask(accountId, { taskId: selected.id, status: event.target.value as TaskRow["status"] }))}
                  className="mt-1 w-full rounded-lg border border-slate-300 px-2 py-1.5 text-sm font-normal normal-case tracking-normal text-slate-800"
                >
                  <option value="todo">To do</option>
                  <option value="in_progress">In progress</option>
                  <option value="done">Done</option>
                </select>
              </label>
              {canAssign ? (
                <>
                  <label className="text-xs font-semibold uppercase tracking-wide text-slate-500">
                    Deadline
                    <input
                      type="date"
                      defaultValue={selected.deadline}
                      key={`${selected.id}-${selected.deadline}`}
                      disabled={pending}
                      onChange={(event) => run(() => updateTask(accountId, { taskId: selected.id, deadline: event.target.value }))}
                      className="mt-1 w-full rounded-lg border border-slate-300 px-2 py-1.5 text-sm font-normal normal-case tracking-normal"
                    />
                  </label>
                  <label className="text-xs font-semibold uppercase tracking-wide text-slate-500">
                    Assignee
                    <select
                      value={selected.assignee_id}
                      disabled={pending}
                      onChange={(event) => run(() => updateTask(accountId, { taskId: selected.id, assigneeId: event.target.value }))}
                      className="mt-1 w-full rounded-lg border border-slate-300 px-2 py-1.5 text-sm font-normal normal-case tracking-normal text-slate-800"
                    >
                      {assignees.map((person) => <option key={person.id} value={person.id}>{person.name} · {person.role === "client" ? "Client" : "Team"}</option>)}
                    </select>
                  </label>
                </>
              ) : (
                <p className="text-sm text-slate-600">Deadline {formatUkDate(selected.deadline)}{overdue(selected, today) ? " · overdue" : ""}</p>
              )}
            </div>
            <div className="mt-4 space-y-2">
              <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">Notes</p>
              {selectedNotes.length === 0 ? <p className="text-sm text-slate-500">No notes yet.</p> : selectedNotes.map((item) => (
                <div key={item.id} className="rounded-xl bg-slate-50 px-3 py-2">
                  <p className="text-sm text-slate-800">{item.body}</p>
                  <p className="mt-1 text-[11px] text-slate-400">{names[item.author_id] || "Someone"} · {new Date(item.created_at).toLocaleString("en-GB", { timeZone: "Europe/London" })}</p>
                </div>
              ))}
              <form
                className="flex gap-2"
                onSubmit={(event) => {
                  event.preventDefault();
                  run(async () => {
                    const result = await addTaskNote(accountId, { taskId: selected.id, body: note });
                    if (result.ok) setNote("");
                    return result;
                  });
                }}
              >
                <input value={note} onChange={(event) => setNote(event.target.value)} placeholder="Add a note" className="min-w-0 flex-1 rounded-lg border border-slate-300 px-2 py-1.5 text-sm" />
                <button type="submit" disabled={pending || !note.trim()} className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-semibold text-slate-700 disabled:opacity-40">Save</button>
              </form>
            </div>
          </section>
        ) : (
          <section className="rounded-2xl border border-dashed border-slate-200 bg-white p-4 text-sm text-slate-500">Select a task, or add one.</section>
        )}
      </div>
    </div>
  );
}
