/** Supabase returns this when two requests refresh the same session at once. */
export function isAuthRefreshConflict(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const value = err as { status?: number; code?: string; message?: string };
  if (value.status === 409 || value.code === "conflict") return true;
  return /concurrent token refresh/i.test(String(value.message || ""));
}

/** Auth service timed out or was unreachable. The local session cookie can still be used. */
export function isAuthUnavailable(err: unknown): boolean {
  if (isAuthRefreshConflict(err)) return true;
  if (!err || typeof err !== "object") return false;
  const value = err as { status?: number; name?: string; message?: string };
  if (value.status === 502 || value.status === 503 || value.status === 504) return true;
  if (value.name === "AuthRetryableFetchError") return true;
  return /timeout|fetch failed|network/i.test(String(value.message || ""));
}
