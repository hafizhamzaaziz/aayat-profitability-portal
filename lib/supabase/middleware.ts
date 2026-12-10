import { createServerClient, type CookieOptions } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";
import type { User } from "@supabase/supabase-js";
import { isAuthUnavailable } from "@/lib/supabase/auth-conflict";
import { readCookieSession, sessionIsFresh } from "@/lib/supabase/session-cookie";

type CookieToSet = { name: string; value: string; options: CookieOptions };

export function hasSessionCookie(request: NextRequest) {
  return request.cookies.getAll().some((cookie) => cookie.name.includes("-auth-token"));
}

/**
 * Refresh the session and return the response that carries the new cookies.
 * getUser() must run before this function returns, otherwise the caller keeps
 * the pre-refresh response and the browser never stores the new token.
 */
export async function createMiddlewareClient(request: NextRequest) {
  let response = NextResponse.next({ request });

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !anonKey) {
    throw new Error("Missing Supabase middleware env vars.");
  }

  const supabase = createServerClient(url, anonKey, {
    cookies: {
      getAll() {
        return request.cookies.getAll();
      },
      setAll(cookiesToSet: CookieToSet[]) {
        cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value));
        response = NextResponse.next({ request });
        cookiesToSet.forEach(({ name, value, options }) => response.cookies.set(name, value, options));
      },
    },
  });

  const cookieSession = readCookieSession(request.cookies.getAll());
  // A still-valid access token does not need an Auth round-trip. That call is
  // what was hanging every page on a 504 from the sign-in service.
  if (sessionIsFresh(cookieSession)) {
    const user = {
      id: cookieSession!.userId,
      email: cookieSession!.email ?? undefined,
      aud: "authenticated",
      app_metadata: {},
      user_metadata: {},
      created_at: new Date(0).toISOString(),
    } as User;
    return { supabase, response, user, refreshConflict: false };
  }

  let user: User | null = null;
  let refreshConflict = false;
  try {
    const { data, error } = await supabase.auth.getUser();
    if (error && isAuthUnavailable(error)) refreshConflict = true;
    else user = data.user;
  } catch (err) {
    if (!isAuthUnavailable(err)) throw err;
    refreshConflict = true;
  }

  return { supabase, response, user, refreshConflict };
}
