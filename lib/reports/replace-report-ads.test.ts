import assert from "node:assert/strict";
import test from "node:test";
import { replaceReportAds } from "./replace-report-ads";

type Call = { op: string; table: string; payload?: unknown };

function fakeClient(failInsert = false) {
  const calls: Call[] = [];
  const supabase = {
    from(table: string) {
      return {
        delete() {
          return {
            eq() {
              calls.push({ op: "delete", table });
              return Promise.resolve({ error: null });
            },
          };
        },
        insert(payload: unknown) {
          calls.push({ op: "insert", table, payload });
          return Promise.resolve({
            error: failInsert ? { message: "insert failed" } : null,
          });
        },
        upsert(payload: unknown) {
          calls.push({ op: "upsert", table, payload });
          return Promise.resolve({ error: null });
        },
      };
    },
  };
  return { supabase, calls };
}

const meta = {
  report_id: "report-1",
  account_id: "account-1",
  source_filename: "ads.csv",
  total_spend_exvat: 10,
  blank_sku_spend: 0,
  matched_sku_count: 1,
  unmatched_sku_count: 0,
};

test("ads replacement writes spend before meta and never deletes the meta row first", async () => {
  const { supabase, calls } = fakeClient();
  await replaceReportAds(supabase, {
    reportId: "report-1",
    spendRows: [{ report_id: "report-1", sku: "A", spend_exvat: 10 }],
    meta,
  });
  assert.deepEqual(
    calls.map((call) => `${call.table}.${call.op}`),
    ["report_ad_spend.delete", "report_ad_spend.insert", "report_ad_meta.upsert"]
  );
});

test("a failed spend insert leaves the existing ads meta row in place", async () => {
  const { supabase, calls } = fakeClient(true);
  await assert.rejects(() =>
    replaceReportAds(supabase, {
      reportId: "report-1",
      spendRows: [{ report_id: "report-1", sku: "A", spend_exvat: 10 }],
      meta,
    })
  );
  assert.equal(
    calls.some((call) => call.table === "report_ad_meta"),
    false
  );
});
