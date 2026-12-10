import { createAdminClient } from "@/lib/supabase/admin";
import { sendNoticeEmail, type Recipient } from "@/lib/email/mailer";
import { createNotification } from "@/lib/notifications/server";

const SITE = "https://portal.aayat.co";

export async function notifyTaskPeople(input: {
  taskId: string;
  accountId: string;
  accountName: string;
  actorId: string;
  recipientIds: string[];
  eventKey: string;
  subject: string;
  bellTitle: string;
  body: string;
  level?: "info" | "warning" | "success";
}) {
  const ids = Array.from(new Set(input.recipientIds.filter((id) => id && id !== input.actorId)));
  if (ids.length === 0) return;
  const admin = createAdminClient();
  const { data: users } = await admin.from("users").select("id, full_name, email").in("id", ids);
  const people = (users || []) as Array<{ id: string; full_name: string | null; email: string | null }>;
  const link = `/tasks?accountId=${input.accountId}&task=${input.taskId}`;
  const actionUrl = `${SITE}${link}`;
  for (const person of people) {
    await createNotification(admin, {
      userId: person.id,
      title: input.bellTitle,
      body: input.body,
      level: input.level || "info",
      link,
      accountId: input.accountId,
      eventKey: `${input.eventKey}:${person.id}`,
    }).catch(() => undefined);
  }
  const recipients: Recipient[] = people
    .filter((person) => person.email && person.email.includes("@"))
    .map((person) => ({ name: person.full_name || person.email || "", email: person.email || "" }));
  await sendNoticeEmail({
    recipients,
    subject: input.subject,
    accountName: input.accountName,
    intro: input.body,
    actionUrl,
  }).catch(() => undefined);
}
