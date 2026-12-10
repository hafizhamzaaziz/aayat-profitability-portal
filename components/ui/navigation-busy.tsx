"use client";

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { usePathname, useSearchParams } from "next/navigation";

function requestHeader(input: RequestInfo | URL, init: RequestInit | undefined, name: string) {
  const fromInit = new Headers(init?.headers).get(name);
  if (fromInit) return fromInit;
  if (typeof Request !== "undefined" && input instanceof Request) return input.headers.get(name);
  return null;
}

/** Show the portal spinner immediately, before the next page request starts. */
export function startPortalBusy(label = "Loading…") {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent("portal-nav-start", { detail: { label } }));
}

export default function NavigationBusy() {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const url = `${pathname}?${searchParams.toString()}`;
  const urlRef = useRef(url);
  const [busy, setBusy] = useState(false);
  const [label, setLabel] = useState("Loading…");
  const [mounted, setMounted] = useState(false);
  const inflight = useRef(0);
  const held = useRef(false);

  const publish = (nextLabel?: string) => {
    if (nextLabel) setLabel(nextLabel);
    setBusy(inflight.current > 0 || held.current);
  };

  useEffect(() => {
    setMounted(true);
  }, []);

  useEffect(() => {
    if (urlRef.current === url) return;
    urlRef.current = url;
    held.current = false;
    publish();
  }, [url]);

  useEffect(() => {
    const onStart = (event: Event) => {
      held.current = true;
      publish((event as CustomEvent<{ label?: string }>).detail?.label || "Loading…");
    };
    const onClick = (event: MouseEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
      const anchor = (event.target as HTMLElement | null)?.closest("a");
      if (!anchor) return;
      const href = anchor.getAttribute("href");
      if (!href || href.startsWith("#") || anchor.target === "_blank" || anchor.hasAttribute("download")) return;
      const next = new URL(href, window.location.href);
      if (next.origin !== window.location.origin) return;
      if (`${next.pathname}${next.search}` === `${window.location.pathname}${window.location.search}`) return;
      held.current = true;
      publish("Loading…");
    };
    window.addEventListener("portal-nav-start", onStart);
    document.addEventListener("click", onClick, true);

    const original = window.fetch.bind(window);
    window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const prefetch = requestHeader(input, init, "Next-Router-Prefetch") === "1";
      const action = !!requestHeader(input, init, "Next-Action");
      const navigation = requestHeader(input, init, "RSC") === "1" && !prefetch;
      let api = false;
      if (!prefetch && !navigation && !action) {
        const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : input instanceof Request ? input.url : "";
        try {
          const next = new URL(raw, window.location.href);
          api = next.origin === window.location.origin && next.pathname.startsWith("/api/");
        } catch {
          api = false;
        }
      }
      // Full prefetches of dynamic pages omit Next-Router-Prefetch, so they used to
      // flash this overlay every time the router warmed a link in the background.
      const track = (held.current || action) && (navigation || action || api);
      if (track) {
        inflight.current += 1;
        publish(held.current ? undefined : action ? "Saving…" : "Loading…");
      }
      try {
        return await original(input, init);
      } finally {
        if (track) {
          inflight.current = Math.max(0, inflight.current - 1);
          if (inflight.current === 0 && held.current) {
            window.setTimeout(() => {
              if (inflight.current === 0) {
                held.current = false;
                publish();
              }
            }, 1500);
          } else {
            publish();
          }
        }
      }
    };

    return () => {
      window.removeEventListener("portal-nav-start", onStart);
      document.removeEventListener("click", onClick, true);
      window.fetch = original;
    };
  }, []);

  useEffect(() => {
    if (!busy) return;
    const timer = window.setTimeout(() => {
      inflight.current = 0;
      held.current = false;
      setBusy(false);
    }, 8000);
    return () => window.clearTimeout(timer);
  }, [busy]);

  if (!mounted || !busy) return null;
  return createPortal(
    <div className="fixed inset-0 z-[90] flex items-center justify-center bg-white/70" role="status" aria-live="polite">
      <div className="flex items-center gap-3 rounded-2xl border border-slate-200 bg-white px-5 py-4 shadow-lg">
        <span className="h-5 w-5 animate-spin rounded-full border-2 border-slate-200 border-t-plum-700" />
        <span className="text-sm font-medium text-slate-800">{label}</span>
      </div>
    </div>,
    document.body
  );
}
