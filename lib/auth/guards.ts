import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import type { User } from "@supabase/supabase-js";
import { createClient } from "@/lib/supabase/server";
import { isAuthUnavailable } from "@/lib/supabase/auth-conflict";
import { readCookieSession, sessionIsFresh, type CookieSession } from "@/lib/supabase/session-cookie";
import type { UserRole } from "@/lib/types/auth";

function userFromCookie(session: CookieSession): User {
  return {
    id: session.userId,
    email: session.email ?? undefined,
    aud: "authenticated",
    app_metadata: {},
    user_metadata: {},
    created_at: new Date(0).toISOString(),
  } as User;
}

export async function requireAuth() {
  const supabase = createClient();
  const cookieSession = readCookieSession(cookies().getAll());
  if (sessionIsFresh(cookieSession)) {
    return { supabase, user: userFromCookie(cookieSession!) };
  }

  let user: User | null = null;
  try {
    const { data, error } = await supabase.auth.getUser();
    if (!error || !isAuthUnavailable(error)) user = data.user;
  } catch (err) {
    if (!isAuthUnavailable(err)) throw err;
  }

  if (!user && cookieSession) user = userFromCookie(cookieSession);

  if (!user) {
    redirect("/login");
  }

  return { supabase, user };
}

export async function requireRole(allowedRoles: UserRole[]) {
  const { supabase, user } = await requireAuth();

  const { data, error } = await supabase
    .from("users")
    .select("role")
    .eq("id", user.id)
    .single();

  if (error || !data?.role || !allowedRoles.includes(data.role as UserRole)) {
    redirect("/forbidden");
  }

  return { supabase, user, role: data.role as UserRole };
}
