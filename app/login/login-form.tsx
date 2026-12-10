"use client";

import { useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { createClient } from "@/lib/supabase/client";

function formatSignInError(err: unknown): string {
  if (!err) return "Sign-in failed. Please try again.";
  if (typeof err === "object" && err !== null) {
    const o = err as { message?: unknown; code?: unknown; status?: unknown; name?: unknown };
    const message = typeof o.message === "string" ? o.message.trim() : "";
    if (message && message !== "{}" && message !== "[object Object]") return message;
    if (o.code === "unexpected_failure" || o.status === 502 || o.status === 503 || o.status === 504) {
      return "Sign-in service is temporarily unavailable. Wait a minute and try again.";
    }
  }
  if (err instanceof Error) {
    const message = err.message.trim();
    if (message && message !== "{}" && message !== "[object Object]") return message;
  }
  if (typeof err === "string" && err.trim() && err.trim() !== "{}") return err.trim();
  return "Sign-in service is temporarily unavailable. Wait a minute and try again.";
}

export default function LoginForm() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const nextPath = searchParams.get("next") || "/dashboard";
  const authTimeoutHint = searchParams.get("reason") === "auth_timeout";

  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(
    authTimeoutHint
      ? "The portal was slow to reach the sign-in service. Please try again."
      : null
  );
  const [loading, setLoading] = useState(false);

  const onSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setLoading(true);
    setError(null);

    try {
      const supabase = createClient();
      // Free Nano can take 20–40s after Disk IO recovery / cold restart.
      // Fail after that so the UI still surfaces a clear message.
      const { error: signInError } = await Promise.race([
        supabase.auth.signInWithPassword({ email, password }),
        new Promise<{ data: null; error: { message: string; status: number } }>((resolve) =>
          setTimeout(
            () =>
              resolve({
                data: null,
                error: {
                  message: "Sign-in timed out. The database is busy — wait a minute and try again.",
                  status: 504,
                },
              }),
            45_000
          )
        ),
      ]);

      if (signInError) {
        setError(formatSignInError(signInError));
        return;
      }

      router.replace(nextPath);
      router.refresh();
    } catch (err) {
      setError(formatSignInError(err));
    } finally {
      setLoading(false);
    }
  };

  return (
    <form onSubmit={onSubmit} className="space-y-4">
      <div>
        <label className="mb-1 block text-sm font-medium text-slate-700" htmlFor="email">
          Email
        </label>
        <input
          id="email"
          type="email"
          required
          value={email}
          onChange={(event) => setEmail(event.target.value)}
          className="w-full rounded-2xl border border-slate-300 bg-white px-4 py-2.5 text-sm outline-none focus:border-[var(--md-primary)]"
          placeholder="you@company.com"
        />
      </div>

      <div>
        <label className="mb-1 block text-sm font-medium text-slate-700" htmlFor="password">
          Password
        </label>
        <input
          id="password"
          type="password"
          required
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          className="w-full rounded-2xl border border-slate-300 bg-white px-4 py-2.5 text-sm outline-none focus:border-[var(--md-primary)]"
          placeholder="Enter your password"
        />
      </div>

      {error ? (
        <div className="rounded-2xl bg-red-50 px-3 py-2 text-sm text-red-700">{error}</div>
      ) : null}

      <button
        type="submit"
        disabled={loading}
        className="w-full rounded-2xl bg-[var(--md-primary)] px-4 py-2.5 text-sm font-semibold text-white transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60"
      >
        {loading ? "Signing in..." : "Sign in"}
      </button>

      <p className="text-center text-xs text-slate-500">Account creation is admin-only. No public signup.</p>
    </form>
  );
}
