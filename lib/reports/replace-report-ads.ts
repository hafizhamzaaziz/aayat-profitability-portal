/**
 * Replace the ads rows saved for one report.
 *
 * The meta row is what the Saved Reports page checks. Deleting it before the
 * new spend rows are in place leaves the page saying no ads report is saved
 * whenever the following request is interrupted — which is what an overwrite
 * of a same-period report did, because that save deletes and reinserts the
 * transaction file first and only then reaches ads.
 *
 * Spend is replaced first. Meta is upserted last, and is never deleted, so a
 * failed spend write keeps the previous "ads report saved" record.
 */

const CHUNK_SIZE = 400;

type WriteError = { message: string } | null;

type WriteResult = PromiseLike<{ error: WriteError }>;

type SpendWrite = {
  delete: () => { eq: (column: string, value: string) => WriteResult };
  insert: (rows: unknown[]) => WriteResult;
};

type MetaWrite = {
  upsert: (row: Record<string, unknown>, options?: { onConflict?: string }) => WriteResult;
};

export type AdsWriteClient = {
  from: (table: "report_ad_spend" | "report_ad_meta") => SpendWrite & MetaWrite;
};

export async function replaceReportAds(
  supabase: AdsWriteClient,
  input: {
    reportId: string;
    spendRows: unknown[];
    meta: Record<string, unknown>;
  }
) {
  const deleted = await supabase.from("report_ad_spend").delete().eq("report_id", input.reportId);
  if (deleted.error) throw new Error(deleted.error.message);

  for (let i = 0; i < input.spendRows.length; i += CHUNK_SIZE) {
    const chunk = input.spendRows.slice(i, i + CHUNK_SIZE);
    if (chunk.length === 0) continue;
    const inserted = await supabase.from("report_ad_spend").insert(chunk);
    if (inserted.error) throw new Error(inserted.error.message);
  }

  const saved = await supabase.from("report_ad_meta").upsert(
    { ...input.meta, report_id: input.reportId },
    { onConflict: "report_id" }
  );
  if (saved.error) throw new Error(saved.error.message);
}
