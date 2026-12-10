import type { Metadata } from "next";
import Image from "next/image";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { isAuthUnavailable } from "@/lib/supabase/auth-conflict";
import { readCookieSession, sessionIsFresh } from "@/lib/supabase/session-cookie";
import LoginForm from "./login-form";

function safeNext(next: string | undefined) {
  if (!next || !next.startsWith("/") || next.startsWith("//") || next.startsWith("/login")) return "/dashboard";
  if (next.includes("://") || next.includes("\\")) return "/dashboard";
  return next;
}

export const metadata: Metadata = {
  title: "Login",
};

export default async function LoginPage({ searchParams }: { searchParams: { next?: string } }) {
  if (sessionIsFresh(readCookieSession(cookies().getAll()))) {
    redirect(safeNext(searchParams.next));
  }

  const supabase = createClient();
  let user = null;
  try {
    const { data, error } = await supabase.auth.getUser();
    if (!error || !isAuthUnavailable(error)) user = data.user;
  } catch (err) {
    if (!isAuthUnavailable(err)) throw err;
  }

  if (user) {
    redirect(safeNext(searchParams.next));
  }

  return (
    <div className="flex min-h-screen items-center justify-center bg-[var(--md-surface)] p-4">
      <div className="w-full max-w-md rounded-3xl border border-[var(--md-outline)] bg-[var(--md-surface-container)] p-8 shadow-sm">
        <Image
          src="/aayat-logo.png"
          alt="Aayat"
          width={2400}
          height={472}
          className="mb-5 h-auto w-36"
          priority
        />
        <p className="md-chip mb-3">Daybook</p>
        <h1 className="mb-2 text-2xl font-semibold text-[var(--md-secondary)]">Sign in</h1>
        <p className="mb-6 text-sm text-slate-600">Use your assigned email and password to continue.</p>
        <LoginForm />
      </div>
    </div>
  );
}
