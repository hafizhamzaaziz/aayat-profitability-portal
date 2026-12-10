"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import Image from "next/image";
import { useRouter, usePathname, useSearchParams } from "next/navigation";
import AccountSwitcher from "@/components/layout/account-switcher";
import NavigationBusy, { startPortalBusy } from "@/components/ui/navigation-busy";
import { createClient } from "@/lib/supabase/client";
import { playNotificationChime, unlockNotificationAudio } from "@/lib/notifications/chime";
import type { UserRole } from "@/lib/types/auth";

const SEEN_NOTIF_KEY = "portal-notif-chimed-ids";

function loadSeenNotifIds(): Set<string> {
  try {
    const raw = sessionStorage.getItem(SEEN_NOTIF_KEY);
    if (!raw) return new Set();
    const arr = JSON.parse(raw) as unknown;
    return new Set(Array.isArray(arr) ? arr.map(String) : []);
  } catch {
    return new Set();
  }
}

function persistSeenNotifIds(ids: Set<string>) {
  try {
    sessionStorage.setItem(SEEN_NOTIF_KEY, JSON.stringify([...ids].slice(-80)));
  } catch {
    // ignore quota
  }
}

type NavItem = { href: string; label: string; emoji: string };
type NotificationRow = {
  id: string;
  title: string;
  body: string;
  level: "info" | "warning" | "error" | "success";
  link: string | null;
  read_at: string | null;
  created_at: string;
};
type BackgroundTask = {
  id: string;
  kind: "finance" | "ads";
  status: string;
  accountName: string;
  detail: string;
  link: string;
};

function isSyncNotification(n: NotificationRow): boolean {
  return (
    /amazon sync/i.test(n.title) ||
    /ads sync/i.test(n.title) ||
    (n.level === "success" && /sync complete/i.test(n.title)) ||
    (n.level === "error" && /sync failed/i.test(n.title))
  );
}

function isRecentNotification(n: NotificationRow, withinMs = 30 * 60 * 1000): boolean {
  const t = Date.parse(n.created_at);
  return Number.isFinite(t) && Date.now() - t < withinMs;
}

function BellIcon() {
  return (
    <svg viewBox="0 0 24 24" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth="1.9" aria-hidden="true">
      <path d="M15 17h5l-1.4-1.4A2 2 0 0 1 18 14.2V10a6 6 0 1 0-12 0v4.2a2 2 0 0 1-.6 1.4L4 17h5m6 0a3 3 0 1 1-6 0" />
    </svg>
  );
}

const navItems: NavItem[] = [
  { href: "/dashboard", label: "Dashboard", emoji: "📊" },
  { href: "/reports", label: "Reports", emoji: "🧾" },
  { href: "/cogs", label: "COGS", emoji: "📦" },
  { href: "/pricing", label: "Pricing", emoji: "💷" },
  { href: "/expenses", label: "Expenses", emoji: "💸" },
  { href: "/performance", label: "Performance", emoji: "📈" },
  { href: "/inventory", label: "Inventory", emoji: "🏷️" },
  { href: "/tasks", label: "Tasks", emoji: "📋" },
  { href: "/settings", label: "Settings", emoji: "⚙️" },
];

export default function AppShell({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const accountId = searchParams.get("accountId");
  const [role, setRole] = useState<UserRole>("client");
  const [currentUserId, setCurrentUserId] = useState<string | null>(null);
  const [notificationsOpen, setNotificationsOpen] = useState(false);
  const [notifications, setNotifications] = useState<NotificationRow[]>([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [backgroundTasks, setBackgroundTasks] = useState<BackgroundTask[]>([]);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const seenNotifIdsRef = useRef<Set<string>>(new Set());
  const notifPrimedRef = useRef(false);

  useEffect(() => {
    let mounted = true;
    const loadRole = async () => {
      const supabase = createClient();
      const {
        data: { user },
      } = await supabase.auth.getUser();
      if (!user || !mounted) return;
      setCurrentUserId(user.id);
      const { data } = await supabase.from("users").select("role").eq("id", user.id).maybeSingle();
      if (!mounted) return;
      setRole(((data?.role as UserRole) || "client") as UserRole);
    };
    void loadRole();
    return () => {
      mounted = false;
    };
  }, []);

  // Browsers block AudioContext until a user gesture — unlock on first interaction.
  useEffect(() => {
    const unlock = () => unlockNotificationAudio();
    window.addEventListener("pointerdown", unlock, { once: true, passive: true });
    window.addEventListener("keydown", unlock, { once: true });
    return () => {
      window.removeEventListener("pointerdown", unlock);
      window.removeEventListener("keydown", unlock);
    };
  }, []);

  const isStaff = role === "admin" || role === "team";

  const loadBackgroundTasks = useCallback(async () => {
    if (!currentUserId || !isStaff) {
      setBackgroundTasks([]);
      return;
    }
    const supabase = createClient();
    const [queueRes, runsRes, adsRes, accountsRes] = await Promise.all([
      supabase
        .from("amazon_sync_queue")
        .select("id, account_id, range_from, range_to, status, mode")
        .in("status", ["queued", "claimed"])
        .order("created_at", { ascending: true })
        .limit(40),
      supabase
        .from("amazon_sync_runs")
        .select("id, account_id, range_from, range_to, status, phase")
        .eq("status", "running")
        .order("created_at", { ascending: true })
        .limit(20),
      supabase
        .from("ads_report_jobs")
        .select("id, account_id, start_date, end_date, status, batch_id")
        .eq("status", "requested")
        .order("requested_at", { ascending: false })
        .limit(40),
      supabase.from("accounts").select("id, name").limit(50),
    ]);

    const nameById = new Map<string, string>();
    for (const a of accountsRes.data || []) nameById.set(String(a.id), String(a.name || "Account"));

    const tasks: BackgroundTask[] = [];
    const runAccountIds = new Set<string>();

    for (const run of runsRes.data || []) {
      const aid = String(run.account_id);
      runAccountIds.add(aid);
      tasks.push({
        id: `run:${run.id}`,
        kind: "finance",
        status: "running",
        accountName: nameById.get(aid) || "Account",
        detail: `Finance sync · ${run.phase || "running"} · ${run.range_from} → ${run.range_to}`,
        link: `/settings?accountId=${aid}`,
      });
    }

    for (const job of queueRes.data || []) {
      const aid = String(job.account_id);
      // Avoid double-listing the account that is already actively running.
      if (job.status === "claimed" && runAccountIds.has(aid)) continue;
      tasks.push({
        id: `queue:${job.id}`,
        kind: "finance",
        status: String(job.status),
        accountName: nameById.get(aid) || "Account",
        detail:
          job.status === "claimed"
            ? `Finance sync starting · ${job.range_from} → ${job.range_to}`
            : `Finance queued · ${job.range_from} → ${job.range_to}`,
        link: `/settings?accountId=${aid}`,
      });
    }

    const adsByAccount = new Map<string, { pending: number; from: string; to: string }>();
    for (const job of adsRes.data || []) {
      const aid = String(job.account_id);
      const cur = adsByAccount.get(aid) || { pending: 0, from: String(job.start_date), to: String(job.end_date) };
      cur.pending += 1;
      if (String(job.start_date) < cur.from) cur.from = String(job.start_date);
      if (String(job.end_date) > cur.to) cur.to = String(job.end_date);
      adsByAccount.set(aid, cur);
    }
    for (const [aid, info] of adsByAccount) {
      tasks.push({
        id: `ads:${aid}`,
        kind: "ads",
        status: "collecting",
        accountName: nameById.get(aid) || "Account",
        detail: `Ads collecting · ${info.pending} report${info.pending === 1 ? "" : "s"} · ${info.from} → ${info.to}`,
        link: `/settings?accountId=${aid}`,
      });
    }

    setBackgroundTasks(tasks);
  }, [currentUserId, isStaff]);

  const loadNotifications = useCallback(async () => {
    if (!currentUserId) {
      setNotifications([]);
      setUnreadCount(0);
      return;
    }
    const supabase = createClient();
    const columns = "id, title, body, level, link, read_at, created_at";

    // Staff (bulk sync): show notifications across all accounts so leaving the
    // page / switching account doesn't hide in-flight sync alerts.
    // Clients stay scoped to the selected account.
    let top: NotificationRow[] = [];
    let unread = 0;

    if (isStaff) {
      const [list, unreadRes] = await Promise.all([
        supabase
          .from("notifications")
          .select(columns)
          .eq("user_id", currentUserId)
          .order("created_at", { ascending: false })
          .limit(20),
        supabase
          .from("notifications")
          .select("id", { count: "exact", head: true })
          .eq("user_id", currentUserId)
          .is("read_at", null),
      ]);
      if (list.error) return;
      top = (list.data || []) as NotificationRow[];
      unread = unreadRes.count || 0;
    } else {
      if (!accountId || !/^[0-9a-f-]{36}$/i.test(accountId)) {
        setNotifications([]);
        setUnreadCount(0);
        return;
      }
      const legacyLink = `%accountId=${accountId}%`;
      const [byAccount, legacy, unreadAccount, unreadLegacy] = await Promise.all([
        supabase
          .from("notifications")
          .select(columns)
          .eq("user_id", currentUserId)
          .eq("account_id", accountId)
          .order("created_at", { ascending: false })
          .limit(12),
        supabase
          .from("notifications")
          .select(columns)
          .eq("user_id", currentUserId)
          .is("account_id", null)
          .ilike("link", legacyLink)
          .order("created_at", { ascending: false })
          .limit(12),
        supabase
          .from("notifications")
          .select("id", { count: "exact", head: true })
          .eq("user_id", currentUserId)
          .eq("account_id", accountId)
          .is("read_at", null),
        supabase
          .from("notifications")
          .select("id", { count: "exact", head: true })
          .eq("user_id", currentUserId)
          .is("account_id", null)
          .is("read_at", null)
          .ilike("link", legacyLink),
      ]);
      if (byAccount.error && legacy.error) return;
      const merged = [...((byAccount.data || []) as NotificationRow[]), ...((legacy.data || []) as NotificationRow[])];
      merged.sort((a, b) => b.created_at.localeCompare(a.created_at));
      top = merged.slice(0, 12);
      unread = (unreadAccount.count || 0) + (unreadLegacy.count || 0);
    }

    setNotifications(top);
    setUnreadCount(unread);

    if (typeof window !== "undefined" && seenNotifIdsRef.current.size === 0) {
      seenNotifIdsRef.current = loadSeenNotifIds();
    }
    // First load: silence old history, but still chime for recent unread sync alerts
    // (user may have been on another tab when sync finished).
    if (!notifPrimedRef.current) {
      let chimed = false;
      for (const n of top) {
        if (seenNotifIdsRef.current.has(n.id)) continue;
        const recentSync = !n.read_at && isSyncNotification(n) && isRecentNotification(n);
        if (recentSync && !chimed) {
          playNotificationChime();
          chimed = true;
        }
        seenNotifIdsRef.current.add(n.id);
      }
      persistSeenNotifIds(seenNotifIdsRef.current);
      notifPrimedRef.current = true;
      return;
    }
    let chimed = false;
    for (const n of top) {
      if (seenNotifIdsRef.current.has(n.id)) continue;
      seenNotifIdsRef.current.add(n.id);
      if (isSyncNotification(n) && !chimed) {
        playNotificationChime();
        chimed = true;
      }
    }
    if (chimed || top.length) persistSeenNotifIds(seenNotifIdsRef.current);
  }, [accountId, currentUserId, isStaff]);

  useEffect(() => {
    if (!currentUserId) return;
    void loadNotifications();
  }, [currentUserId, loadNotifications]);

  useEffect(() => {
    if (!notificationsOpen) return;
    void loadNotifications();
    // Sync queue status only when the bell is open — never on a background timer.
    void loadBackgroundTasks();
  }, [notificationsOpen, loadNotifications, loadBackgroundTasks]);

  // Quiet notification badge only. Do NOT poll amazon_sync_* / ads_report_jobs
  // in the background — that burned Disk IO and felt like auto-sync.
  useEffect(() => {
    if (!currentUserId) return;
    let timer: number | null = null;
    let cancelled = false;

    const tick = async () => {
      if (cancelled) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      await loadNotifications();
      timer = window.setTimeout(() => void tick(), 120_000);
    };

    const onVisibility = () => {
      if (document.visibilityState === "visible") void tick();
      else if (timer != null) {
        window.clearTimeout(timer);
        timer = null;
      }
    };

    void tick();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      cancelled = true;
      if (timer != null) window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [currentUserId, loadNotifications]);

  const markNotificationRead = async (id: string, link?: string | null) => {
    const supabase = createClient();
    await supabase
      .from("notifications")
      .update({ read_at: new Date().toISOString() })
      .eq("id", id)
      .is("read_at", null);
    await loadNotifications();
    setNotificationsOpen(false);
    if (link) {
      startPortalBusy("Loading…");
      router.push(link);
    }
  };

  const markAllNotificationsRead = async () => {
    if (!currentUserId) return;
    const supabase = createClient();
    const now = new Date().toISOString();
    if (isStaff) {
      await supabase
        .from("notifications")
        .update({ read_at: now })
        .eq("user_id", currentUserId)
        .is("read_at", null);
    } else {
      if (!accountId) return;
      const legacyLink = `%accountId=${accountId}%`;
      await Promise.all([
        supabase
          .from("notifications")
          .update({ read_at: now })
          .eq("user_id", currentUserId)
          .eq("account_id", accountId)
          .is("read_at", null),
        supabase
          .from("notifications")
          .update({ read_at: now })
          .eq("user_id", currentUserId)
          .is("account_id", null)
          .is("read_at", null)
          .ilike("link", legacyLink),
      ]);
    }
    await loadNotifications();
  };

  const visibleNavItems = useMemo(() => {
    if (role === "admin") return navItems;
    return navItems.filter((item) => item.href !== "/settings");
  }, [role]);

  const currentTab = visibleNavItems.find((item) => pathname === item.href || pathname.startsWith(`${item.href}/`));

  const withAccount = (href: string) => {
    if (!accountId) return href;
    return `${href}?accountId=${accountId}`;
  };

  const onLogout = async () => {
    const supabase = createClient();
    await supabase.auth.signOut();
    router.push("/login");
    router.refresh();
  };

  useEffect(() => {
    const saved = window.localStorage.getItem("portal-sidebar-collapsed");
    setSidebarCollapsed(saved === "1");
  }, []);

  const toggleSidebar = () => {
    setSidebarCollapsed((prev) => {
      const next = !prev;
      window.localStorage.setItem("portal-sidebar-collapsed", next ? "1" : "0");
      return next;
    });
  };

  return (
    <div className="min-h-screen p-4 md:p-6">
      <NavigationBusy />
      <div className={`mx-auto grid max-w-full gap-4 ${sidebarCollapsed ? "md:grid-cols-[92px_minmax(0,1fr)]" : "md:grid-cols-[260px_minmax(0,1fr)]"}`}>
        <aside className="md-card h-fit">
          <div className={`mb-6 ${sidebarCollapsed ? "text-center" : ""}`}>
            <div className={`mb-3 flex ${sidebarCollapsed ? "justify-center" : "justify-end"}`}>
              <button
                type="button"
                onClick={toggleSidebar}
                className="rounded-lg border border-slate-300 bg-white px-2 py-1 text-xs font-semibold text-slate-700"
                aria-label={sidebarCollapsed ? "Expand sidebar" : "Collapse sidebar"}
              >
                {sidebarCollapsed ? "»" : "«"}
              </button>
            </div>
            {sidebarCollapsed ? (
              <Image
                src="/aayat-mark.png"
                alt="Aayat"
                width={1200}
                height={1200}
                className="mx-auto mb-3 h-auto w-9"
                priority
              />
            ) : (
              <Image
                src="/aayat-logo.png"
                alt="Aayat"
                width={2400}
                height={472}
                className="mb-3 h-auto w-32"
                priority
              />
            )}
            {!sidebarCollapsed ? (
              <>
                <h1 className="text-lg font-semibold tracking-tight text-[var(--md-secondary)]">Daybook</h1>
                <p className="mt-1 text-sm text-slate-600">Sales, stock, and the day’s work</p>
              </>
            ) : null}
          </div>
          <nav className="space-y-2">
            {visibleNavItems.map((item) => {
              const active = pathname === item.href;
              return (
                <Link
                  key={item.href}
                  href={withAccount(item.href)}
                  prefetch
                  className={`flex items-center rounded-2xl px-4 py-3 text-sm font-medium transition ${
                    sidebarCollapsed ? "justify-center" : "gap-3"
                  } ${
                    active
                      ? "bg-[var(--md-primary)] text-[var(--md-on-primary)]"
                      : "bg-white text-slate-700 hover:bg-[var(--md-primary-container)]"
                  }`}
                  title={sidebarCollapsed ? item.label : undefined}
                >
                  <span>{item.emoji}</span>
                  {!sidebarCollapsed ? <span>{item.label}</span> : null}
                </Link>
              );
            })}
          </nav>
          <button
            type="button"
            onClick={onLogout}
            className={`mt-4 w-full rounded-2xl border border-slate-300 bg-white px-4 py-3 text-sm font-semibold text-slate-700 hover:bg-slate-50 ${
              sidebarCollapsed ? "px-2" : ""
            }`}
          >
            {sidebarCollapsed ? "↩" : "Logout"}
          </button>
        </aside>

        <section className="min-w-0 space-y-4">
          <header className="md-card flex flex-wrap items-center justify-between gap-3">
            <div>
              <p className="text-xs uppercase tracking-wide text-slate-500">Workspace</p>
              <h2 className="text-lg font-semibold">{currentTab?.label ?? "Portal"}</h2>
            </div>
            <div className="flex items-end gap-2">
              <div className="relative">
                <button
                  type="button"
                  onClick={() => setNotificationsOpen((v) => !v)}
                  aria-label="Open notifications"
                  className="relative inline-flex h-10 w-10 items-center justify-center rounded-full border border-slate-300 bg-white text-slate-700 transition hover:bg-slate-50"
                >
                  <BellIcon />
                  {backgroundTasks.length > 0 ? (
                    <span
                      className="absolute -left-1 -top-1 flex h-4 w-4 items-center justify-center rounded-full bg-sky-500"
                      title={`${backgroundTasks.length} background task${backgroundTasks.length === 1 ? "" : "s"} running`}
                    >
                      <span className="h-2.5 w-2.5 animate-spin rounded-full border-2 border-white border-t-transparent" />
                    </span>
                  ) : null}
                  {unreadCount > 0 ? (
                    <span className="absolute -right-1 -top-1 min-w-[20px] rounded-full bg-[var(--md-primary)] px-1.5 py-0.5 text-center text-[10px] font-semibold text-white">
                      {unreadCount > 99 ? "99+" : unreadCount}
                    </span>
                  ) : null}
                </button>
                {notificationsOpen ? (
                  <div className="absolute right-0 z-50 mt-2 w-[360px] max-w-[90vw] rounded-2xl border border-slate-200 bg-white p-2 shadow-xl">
                    <div className="mb-1 flex items-center justify-between gap-2 px-2 pt-1">
                      <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">Notifications</p>
                      {unreadCount > 0 ? (
                        <button
                          type="button"
                          onClick={() => void markAllNotificationsRead()}
                          className="rounded-lg px-2 py-1 text-xs font-semibold text-[var(--md-primary)] hover:bg-slate-50"
                        >
                          Mark all as read
                        </button>
                      ) : null}
                    </div>
                    {backgroundTasks.length > 0 ? (
                      <div className="mb-2 rounded-xl border border-sky-100 bg-sky-50 p-2">
                        <p className="mb-1 flex items-center gap-1.5 px-1 text-[11px] font-semibold uppercase tracking-wide text-sky-800">
                          <span className="inline-block h-2.5 w-2.5 animate-spin rounded-full border-2 border-sky-500 border-t-transparent" />
                          In progress ({backgroundTasks.length})
                        </p>
                        <div className="max-h-40 space-y-1 overflow-auto">
                          {backgroundTasks.map((task) => (
                            <button
                              key={task.id}
                              type="button"
                              onClick={() => {
                                setNotificationsOpen(false);
                                startPortalBusy("Loading…");
                                router.push(task.link);
                              }}
                              className="w-full rounded-lg bg-white/80 px-2.5 py-1.5 text-left text-xs text-sky-950 hover:bg-white"
                            >
                              <p className="font-semibold">
                                {task.accountName}
                                <span className="ml-1 font-medium text-sky-700">
                                  · {task.kind === "ads" ? "Ads" : "Finance"}
                                </span>
                              </p>
                              <p className="mt-0.5 text-[11px] text-sky-900/80">{task.detail}</p>
                            </button>
                          ))}
                        </div>
                      </div>
                    ) : null}
                    {notifications.length === 0 && backgroundTasks.length === 0 ? (
                      <p className="px-3 py-2 text-sm text-slate-500">No notifications.</p>
                    ) : notifications.length === 0 ? (
                      <p className="px-3 py-2 text-sm text-slate-500">No other notifications yet.</p>
                    ) : (
                      <div className="max-h-80 space-y-1 overflow-auto">
                        {notifications.map((notification) => (
                          <button
                            key={notification.id}
                            type="button"
                            onClick={() => void markNotificationRead(notification.id, notification.link)}
                            className={`w-full rounded-xl px-3 py-2 text-left text-sm ${
                              notification.read_at ? "bg-slate-50 text-slate-600" : "bg-[var(--md-primary-container)] text-slate-800"
                            }`}
                          >
                            <p className="font-semibold">{notification.title}</p>
                            <p className="mt-0.5 text-xs">{notification.body}</p>
                            <p className="mt-1 text-[11px] text-slate-500">
                              {new Date(notification.created_at).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" })}
                            </p>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                ) : null}
              </div>
              <AccountSwitcher />
            </div>
          </header>

          <main className="md-card max-w-full overflow-x-auto">{children}</main>
        </section>
      </div>
    </div>
  );
}
