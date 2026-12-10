import { NextRequest } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";

export const runtime = "nodejs";

const TYPES: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};

export async function POST(request: NextRequest) {
  const supabase = createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return new Response("Unauthorized", { status: 401 });

  const { data: roleRow } = await supabase.from("users").select("role").eq("id", user.id).single();
  if (roleRow?.role !== "admin") return new Response("Only an administrator can change an account logo.", { status: 403 });

  const form = await request.formData();
  const accountId = String(form.get("accountId") || "").trim();
  const file = form.get("file");
  if (!/^[0-9a-f-]{36}$/i.test(accountId) || !(file instanceof File)) {
    return new Response("Choose an account and a logo file.", { status: 400 });
  }
  if (file.size > 2 * 1024 * 1024) return new Response("Logo must be 2 MB or smaller.", { status: 400 });
  const extension = TYPES[file.type];
  if (!extension) return new Response("Use a PNG, JPG, WEBP, or GIF logo.", { status: 400 });

  const admin = createAdminClient();
  const { data: account } = await admin.from("accounts").select("id").eq("id", accountId).maybeSingle();
  if (!account) return new Response("Account not found.", { status: 404 });

  const path = `${accountId}/logo-${Date.now()}.${extension}`;
  const bytes = Buffer.from(await file.arrayBuffer());
  const { error: uploadError } = await admin.storage.from("account_logos").upload(path, bytes, {
    contentType: file.type,
    upsert: false,
  });
  if (uploadError) return new Response(uploadError.message, { status: 400 });

  const { data: published } = admin.storage.from("account_logos").getPublicUrl(path);
  const { error: updateError } = await admin.from("accounts").update({ logo_url: published.publicUrl }).eq("id", accountId);
  if (updateError) return new Response(updateError.message, { status: 400 });

  return Response.json({ url: published.publicUrl });
}
