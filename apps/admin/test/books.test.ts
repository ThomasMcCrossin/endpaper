import { describe, expect, it } from "vitest";
import { booksPage, type FormState, type JournalDay, type JournalRevision } from "../src/index.ts";
import { AT, formFor, noForm, posts, shell } from "./fixtures.ts";

const HASH = "a1b2".padEnd(64, "0");
const revision: JournalRevision = {
  business_date: "2026-12-21", revision: 1, status: "filed", batch_id: "b1", payload_sha256: HASH, reason: "End of day", filed_at: AT, notice: null,
};
const day = (over: Partial<JournalDay> = {}): JournalDay => ({
  date: "2026-12-21", provisional: false, status: "draft", revision: null, revisions: [], changed_since_filed: false, sale_count: 1,
  collected_orders: { count: 0, total_cents: 0 },
  batch: {
    payload_sha256: HASH, timezone: "America/Halifax", totals: { debits: "26.24", credits: "26.24", balanced: true },
    lines: [{ role: "till_cash", side: "debit", amount: "26.24", memo: "Cash sales" }],
  },
  ...over,
});
const filed: Partial<JournalDay> = { status: "filed", revision: 1, revisions: [revision] };
const changed: Partial<JournalDay> = { revisions: [revision], changed_since_filed: true };
const render = (shown: JournalDay | null, form: FormState = noForm) =>
  booksPage(shell, { date: "2026-12-21", day: shown, problem: null, webhook_url: "https://books.example.com/hook" }, { command_id: "cmd-1" }, form);
const filing = (shown: JournalDay, form?: FormState) => formFor(render(shown, form), "/admin/books/journal/file");

describe("books page", () => {
  it("the filing form appears only beside a draft that has something to file", () => {
    const form = filing(day());
    for (const [name, value] of [["date", "2026-12-21"], ["command_id", "cmd-1"], ["draft_sha256", HASH]]) {
      expect(form).toContain(`<input type="hidden" name="${name}" value="${value}">`);
    }
    expect(filing(day(changed))).not.toBe("");
    for (const shown of [day(filed), day({ ...filed, changed_since_filed: true }), day({ revisions: [revision] }), null]) {
      expect(posts(render(shown))).not.toContain("/admin/books/journal/file");
    }
    expect(render(day())).toContain('href="/api/books/journal?date=2026-12-21&amp;draft=1"');
    expect(render(day(filed))).toContain('href="/api/books/journal?date=2026-12-21&amp;revision=1"');
  });

  it("a correction needs its own reason, and a day that is not over needs confirming", () => {
    expect(filing(day())).toContain('name="reason" type="text" value="End of day"');
    expect(filing(day(changed))).toContain('name="reason" type="text" value=""');
    const form = filing(day({ provisional: true }));
    expect(form).toContain('<input type="checkbox" name="confirm_provisional" value="true" id="f-confirm_provisional">');
    expect(filing(day())).not.toContain("confirm_provisional");
  });

  it("a filed day that has since changed says so and leads to the correction", () => {
    const page = render(day({ ...filed, changed_since_filed: true }));
    expect(page).toContain("changed after this day was filed");
    expect(page).toContain('href="/admin/books?date=2026-12-21&amp;draft=1"');
    expect(render(day(filed))).not.toContain("changed after this day was filed");
  });

  it("the webhook secret is never written back", () => {
    const page = render(day(), { values: { secret: "s3cret-value" }, errors: { secret: "Use a longer secret." } });
    expect(page).toContain('name="secret" type="password" value=""');
    expect(page).not.toContain("s3cret-value");
  });
});
