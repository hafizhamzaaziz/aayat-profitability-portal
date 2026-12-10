import { NextResponse, type NextRequest } from "next/server";
import { createMiddlewareClient, hasSessionCookie } from "@/lib/supabase/middleware";
import type { UserRole } from "@/lib/types/auth";

const publicRoutes = ["/login", "/forbidden", "/amazon-connected"];

const routeRoleMap: Array<{ prefix: string; allowedRoles: UserRole[] }> = [
  { prefix: "/dashboard", allowedRoles: ["admin", "team", "client"] },
  { prefix: "/reports", allowedRoles: ["admin", "team", "client"] },
  { prefix: "/cogs", allowedRoles: ["admin", "team", "client"] },
  { prefix: "/pricing", allowedRoles: ["admin", "team", "client"] },
  { prefix: "/inventory", allowedRoles: ["admin", "team", "client"] },
  { prefix: "/expenses", allowedRoles: ["admin", "team", "client"] },
  { prefix: "/performance", allowedRoles: ["admin", "team", "client"] },
  { prefix: "/tasks", allowedRoles: ["admin", "team", "client"] },
  { prefix: "/settings", allowedRoles: ["admin", "team"] },
];

/** Vercel middleware hard-caps ~25s; fail before that so we never show the ugly 504 page. */
const AUTH_BUDGET_MS = 8_000;

function safeNextPath(next: string | null) {
  if (!next || !next.startsWith("/") || next.startsWith("//") || next.startsWith("/login")) return "/dashboard";
  if (next.includes("://") || next.includes("\\")) return "/dashboard";
  return next;
}

function redirectKeepingSession(from: NextResponse, url: URL) {
  const redirect = NextResponse.redirect(url);
  const setCookies = typeof from.headers.getSetCookie === "function" ? from.headers.getSetCookie() : [];
  for (const cookie of setCookies) redirect.headers.append("set-cookie", cookie);
  return redirect;
}

function loginRedirect(request: NextRequest, pathname: string, reason?: string) {
  const loginUrl = new URL("/login", request.url);
  loginUrl.searchParams.set("next", `${pathname}${request.nextUrl.search}`);
  if (reason) loginUrl.searchParams.set("reason", reason);
  return NextResponse.redirect(loginUrl);
}

function withTimeout<T>(promise: PromiseLike<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    Promise.resolve(promise).then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

export async function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl;

  // API routes authenticate themselves — never block them in Edge middleware.
  if (pathname.startsWith("/api/")) {
    return NextResponse.next();
  }

  if (publicRoutes.some((route) => pathname.startsWith(route))) {
    try {
      const { response, user } = await withTimeout(
        createMiddlewareClient(request),
        AUTH_BUDGET_MS,
        "auth.getUser"
      );

      if (user && pathname === "/login") {
        const dest = safeNextPath(request.nextUrl.searchParams.get("next"));
        return redirectKeepingSession(response, new URL(dest, request.url));
      }

      return response;
    } catch {
      // Auth store slow — still serve public pages.
      return NextResponse.next();
    }
  }

  const rule = routeRoleMap.find((item) => pathname.startsWith(item.prefix));
  if (!rule) {
    return NextResponse.next();
  }

  try {
    const { supabase, response, user, refreshConflict } = await withTimeout(
      createMiddlewareClient(request),
      AUTH_BUDGET_MS,
      "auth.getUser"
    );

    if (!user) {
      // Another request is already refreshing this session. Stay on the page
      // instead of sending the user to login and dropping the account they picked.
      if (refreshConflict && hasSessionCookie(request)) return response;
      return loginRedirect(request, pathname);
    }

    const { data: roleData, error } = await withTimeout(
      supabase.from("users").select("role").eq("id", user.id).single(),
      AUTH_BUDGET_MS,
      "users.role"
    );

    const role = roleData?.role as UserRole | undefined;

    if (error || !role || !rule.allowedRoles.includes(role)) {
      return redirectKeepingSession(response, new URL("/forbidden", request.url));
    }

    return response;
  } catch {
    if (hasSessionCookie(request)) return NextResponse.next();
    return loginRedirect(request, pathname, "auth_timeout");
  }
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)"],
};
