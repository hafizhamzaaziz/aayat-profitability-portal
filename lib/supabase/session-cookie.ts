const CHUNK_RE = /^(.*)\.(0|[1-9][0-9]*)$/;

export type CookieSession = {
  userId: string;
  email: string | null;
  expiresAtMs: number;
};

function decodeBase64Url(input: string): string {
  const padded = input.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(input.length / 4) * 4, "=");
  const binary = atob(padded);
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

function jwtExpiryMs(accessToken: string): number | null {
  const part = accessToken.split(".")[1];
  if (!part) return null;
  try {
    const payload = JSON.parse(decodeBase64Url(part)) as { exp?: unknown };
    return typeof payload.exp === "number" ? payload.exp * 1000 : null;
  } catch {
    return null;
  }
}

function parseSession(raw: string): CookieSession | null {
  let text = raw.trim();
  if (!text) return null;
  if (text.includes("%")) {
    try {
      text = decodeURIComponent(text);
    } catch {
      // already decoded
    }
  }
  if (text.startsWith("base64-")) {
    try {
      text = decodeBase64Url(text.slice("base64-".length));
    } catch {
      return null;
    }
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== "object") return null;
  const session = value as { access_token?: unknown; expires_at?: unknown; user?: { id?: unknown; email?: unknown } };
  const accessToken = typeof session.access_token === "string" ? session.access_token : "";
  const userId = typeof session.user?.id === "string" ? session.user.id : "";
  if (!accessToken || !userId) return null;
  const expiresAtMs =
    typeof session.expires_at === "number"
      ? session.expires_at * 1000
      : jwtExpiryMs(accessToken);
  if (!expiresAtMs) return null;
  const email = typeof session.user?.email === "string" ? session.user.email : null;
  return { userId, email, expiresAtMs };
}

/** Read the Supabase auth cookie without calling the Auth server. */
export function readCookieSession(all: { name: string; value: string }[]): CookieSession | null {
  const grouped = new Map<string, { name: string; value: string }[]>();
  for (const cookie of all) {
    if (!cookie.name.includes("-auth-token")) continue;
    const match = cookie.name.match(CHUNK_RE);
    const base = match ? match[1] : cookie.name;
    const list = grouped.get(base) || [];
    list.push(cookie);
    grouped.set(base, list);
  }

  for (const [base, list] of grouped) {
    const direct = list.find((cookie) => cookie.name === base)?.value;
    let raw = direct || "";
    if (!raw) {
      raw = list
        .map((cookie) => {
          const match = cookie.name.match(CHUNK_RE);
          return match ? { index: Number(match[2]), value: cookie.value } : null;
        })
        .filter((chunk): chunk is { index: number; value: string } => Boolean(chunk))
        .sort((a, b) => a.index - b.index)
        .map((chunk) => chunk.value)
        .join("");
    }
    const session = parseSession(raw);
    if (session) return session;
  }
  return null;
}

export function sessionIsFresh(session: CookieSession | null, skewMs = 60_000) {
  return Boolean(session && session.expiresAtMs > Date.now() + skewMs);
}
