import { Suspense } from "react";
import AppShell from "@/components/layout/app-shell";
import SectionLoader from "@/components/ui/section-loader";

export default function PortalLayout({ children }: { children: React.ReactNode }) {
  return (
    <Suspense fallback={<SectionLoader label="Loading…" />}>
      <AppShell>{children}</AppShell>
    </Suspense>
  );
}
