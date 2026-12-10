export default function SectionLoader({ label = "Loading…" }: { label?: string }) {
  return (
    <div className="flex min-h-[50vh] items-center justify-center" role="status" aria-live="polite">
      <div className="flex items-center gap-3 rounded-2xl border border-slate-200 bg-white px-5 py-4 shadow-lg">
        <span className="h-5 w-5 animate-spin rounded-full border-2 border-slate-200 border-t-plum-700" />
        <span className="text-sm font-medium text-slate-800">{label}</span>
      </div>
    </div>
  );
}
