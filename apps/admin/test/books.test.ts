import { describe, expect, it } from "vitest";
import { booksPage, type BooksView, type FormState, type JournalDay, type JournalRevision, type Shell } from "../src/index.ts";

const EVIL = `"'><script>alert(1)</script><img src=x onerror=alert(2)>`;
const HASH = "a1b2c3d4e5f6".padEnd(64, "0");
const shell: Shell = { store_name: "Northern Leaf Books", path: "/admin/books", published: true, attention_count: 0, actor: { name: "Owner", role: "owner" } };
const revision = (over: Partial<JournalRevision> = {}): JournalRevision => ({
  business_date: "2026-12-21", revision: 1, status: "filed", batch_id: "b1", payload_sha256: HASH, reason: "End of day", filed_at: "2026-12-21T23:05:00Z", notice: null, ...over,
});
const day = (over: Partial<JournalDay> = {}): JournalDay => ({
  date: "2026-12-21", provisional: false, status: "draft", revision: null, revisions: [], changed_since_filed: false, sale_count: 3, collected_orders: { count: 0, total_cents: 0 },
  batch: {
    payload_sha256: HASH, timezone: "America/Halifax", totals: { debits: "26.24", credits: "26.24", balanced: true },
    lines: [
      { role: "till_cash", side: "debit", amount: "26.24", memo: "Cash sales" },
      { role: "revenue", side: "credit", amount: "24.99", category: "book", memo: "Book sales" },
      { role: "tax_component", side: "credit", amount: "1.25", memo: "Tax" },
    ],
  },
  ...over,
});
const filed = (over: Partial<JournalDay> = {}): JournalDay => day({ status: "filed", revision: 1, revisions: [revision()], ...over });
const view = (over: Partial<BooksView> = {}): BooksView => ({ date: "2026-12-21", day: day(), problem: null, webhook_url: null, ...over });
const noForm: FormState = { values: {}, errors: {} };
const render = (over: Partial<BooksView> = {}, form: FormState = noForm) => booksPage(shell, view(over), { command_id: "cmd-1" }, form);
const posts = (page: string) => [...page.matchAll(/<form method="post" action="([^"]*)"/g)].map((m) => m[1]!).filter((target) => target !== "/admin/logout");
const formFor = (page: string, target: string) => new RegExp(`<form method="post" action="${target}"[\\s\\S]*?</form>`).exec(page)?.[0] ?? "";
const hidden = (markup: string) => Object.fromEntries([...markup.matchAll(/<input type="hidden" name="([^"]*)" value="([^"]*)">/g)].map((m) => [m[1]!, m[2]!]));
const downloads = (page: string) => [...page.matchAll(/href="(\/api\/books\/journal[^"]*)"/g)].map((m) => m[1]!.replaceAll("&amp;", "&"));

/** No tag or attribute may come from data. */
function expectInert(page: string): void {
  expect(page).not.toContain("<script>alert");
  expect(page).not.toContain("<img");
  for (const tag of page.match(/<[a-z][^>]*>/gi) ?? []) {
    const bare = tag.replace(/="[^"]*"/g, "");
    expect(bare).not.toMatch(/\son[a-z]+|\sstyle\b|['`]/i);
  }
  for (const [, href] of page.matchAll(/(?:href|action|src)="([^"]*)"/g)) expect(href).toMatch(/^(\/(?!\/)|#)/);
}

describe("books page", () => {
  it("shows a draft with plain account names, totals, matching downloads and a first filing form", () => {
    const page = render();
    expect(page).toContain('<a href="/admin/books" aria-current="page">Books</a>');
    expect(page).toContain("Draft (not filed)");
    expect(page).toContain("Cash in the till");
    expect(page).toContain("Sales (book)");
    expect(page).toContain("<strong>26.24</strong>");
    expect(page).toContain(`<code>${HASH}</code>`);
    expect(downloads(page)).toEqual(["/api/books/journal?date=2026-12-21&draft=1", "/api/books/journal?date=2026-12-21&draft=1&format=csv"]);
    expect(page).toContain('<form method="get" action="/admin/books"');
    expect(posts(page)).toEqual(["/admin/books/journal/file", "/admin/books/webhook"]);
    const form = formFor(page, "/admin/books/journal/file");
    expect(hidden(form)).toEqual({ date: "2026-12-21", command_id: "cmd-1", draft_sha256: HASH });
    expect(form).toContain('value="End of day"');
    expect(form).toContain(">File this day</button>");
    expect(form).not.toContain("confirm_provisional");
    expect(hidden(formFor(page, "/admin/books/webhook"))).toEqual({ date: "2026-12-21" });
  });

  it("offers no filing once filed and unchanged, and links the filed revision", () => {
    const page = render({ day: filed() });
    expect(page).toContain("Filed, revision 1");
    expect(posts(page)).toEqual(["/admin/books/webhook"]);
    expect(downloads(page)).toEqual(["/api/books/journal?date=2026-12-21&revision=1", "/api/books/journal?date=2026-12-21&revision=1&format=csv"]);
    expect(page).toContain('href="/admin/books?date=2026-12-21&amp;revision=1"');
    expect(page).toContain("<code>a1b2c3d4e5f6</code>");
    expect(page).toContain("Not told");
    expect(page).not.toContain("changed after this day was filed");
  });

  it("warns that a filed day changed and asks for a reason for the correction", () => {
    const page = render({ day: filed({ changed_since_filed: true }) });
    expect(page).toContain("Sales or store settings changed after this day was filed");
    expect(page).toContain('href="/admin/books?date=2026-12-21&amp;draft=1"');
    expect(posts(page)).toEqual(["/admin/books/webhook"]); // the filed amounts are not what would be filed

    const draft = render({ day: filed({ changed_since_filed: true, status: "draft", revision: null }) });
    expect(draft).not.toContain("See the day as it is now");
    const form = formFor(draft, "/admin/books/journal/file");
    expect(form).toContain(">File corrected revision</button>");
    expect(form).toContain('name="reason" type="text" value=""');
  });

  it("asks to confirm a day that is not over, and keeps what was typed after an error", () => {
    const page = render(
      { day: day({ provisional: true }) },
      { values: { reason: "Early close", confirm_provisional: "true" }, errors: { confirm_provisional: "Confirm that the day is not over." } },
    );
    expect(page).toContain("This day is not over yet");
    const form = formFor(page, "/admin/books/journal/file");
    expect(form).toContain('value="Early close"');
    expect(form).toMatch(/name="confirm_provisional" value="true" checked id="f-confirm_provisional"/);
    expect(form).toContain('<a href="#f-confirm_provisional">Confirm that the day is not over.</a>');
  });

  it("mentions collected online orders only when there are some", () => {
    expect(render({ day: day({ collected_orders: { count: 2, total_cents: 4510 } }) })).toContain("2 online orders ($45.10) were collected this day.");
    expect(render({ day: day({ collected_orders: { count: 1, total_cents: 900 } }) })).toContain("1 online order ($9.00) was collected");
    expect(render()).not.toContain("collected this day");
  });

  it("says when a day had no sales", () => {
    const empty = day({ sale_count: 0 });
    empty.batch = { ...empty.batch, lines: [], totals: { debits: "0.00", credits: "0.00", balanced: true } };
    const page = render({ day: empty });
    expect(page).toContain("No sales this day.");
    expect(page).not.toContain("<table");
  });

  it("explains a journal that cannot be built and points to setup", () => {
    const page = render({ day: null, problem: "Turn on the BorealBooks export first." });
    expect(page).toContain("Turn on the BorealBooks export first.");
    expect(page).toContain('href="/admin/setup/accounting"');
    expect(posts(page)).toEqual([]);
    expect(downloads(page)).toEqual([]);
  });

  it("offers to send a notice again only when there is an address and it was not sent", () => {
    const revisions = [
      revision({ revision: 3, notice: { status: "failed", at: "2026-12-22T00:00:00Z", error: "BorealBooks did not answer." } }),
      revision({ revision: 2, notice: { status: "sent", at: "2026-12-22T00:00:00Z", error: null } }),
      revision({ revision: 1 }),
    ];
    const page = render({ day: filed({ revision: 3, revisions }), webhook_url: "https://books.example.com/hook" });
    expect(page).toContain("BorealBooks did not answer.");
    const resends = page.match(/<form method="post" action="\/admin\/books\/journal\/notify"[\s\S]*?<\/form>/g) ?? [];
    expect(resends.map(hidden)).toEqual([{ date: "2026-12-21", revision: "3" }, { date: "2026-12-21", revision: "1" }]);
    expect(posts(render({ day: filed({ revision: 3, revisions }) }))).toEqual(["/admin/books/webhook"]);
  });

  it("puts each error on its own form and never writes the secret back", () => {
    const page = render({ webhook_url: "https://books.example.com/hook" }, {
      values: { url: "http://books.example.com", secret: "s3cret-value", reason: "Typed" },
      errors: { url: "Use an https address.", secret: "Use a longer secret.", reason: "Say why." },
      message: "Not saved",
    });
    expect(page).not.toContain("s3cret-value");
    const webhook = formFor(page, "/admin/books/webhook");
    const filing = formFor(page, "/admin/books/journal/file");
    expect(webhook).toContain("Use an https address.");
    expect(webhook).toContain("Use a longer secret.");
    expect(webhook).toContain("Not saved");
    expect(webhook).not.toContain("Say why.");
    expect(webhook).toContain('value="http://books.example.com"');
    expect(filing).toContain("Say why.");
    expect(filing).not.toContain("Use an https address.");
    expect(filing).not.toContain("Not saved");
  });

  it("still says what went wrong when there is no filing form", () => {
    const page = render({ day: filed() }, { values: {}, errors: {}, message: "Nothing has changed since this day was filed." });
    expect(page).toContain("Nothing has changed since this day was filed.");
    expect(formFor(page, "/admin/books/webhook")).not.toContain("Nothing has changed");
  });

  it("stays inert when every string is hostile", () => {
    const bad = filed({
      date: EVIL, changed_since_filed: true, provisional: true,
      revisions: [revision({ business_date: EVIL, reason: EVIL, payload_sha256: EVIL, batch_id: EVIL, filed_at: EVIL, notice: { status: "failed", at: EVIL, error: EVIL } })],
    });
    bad.batch = { payload_sha256: EVIL, timezone: EVIL, totals: { debits: EVIL, credits: EVIL, balanced: false }, lines: [{ role: EVIL, side: "debit", amount: EVIL, category: EVIL, memo: EVIL }] };
    const form = { values: { reason: EVIL, url: EVIL, secret: EVIL }, errors: { reason: EVIL, url: EVIL, [EVIL]: EVIL }, message: EVIL };
    const s = { ...shell, store_name: EVIL };
    for (const page of [
      booksPage(s, view({ date: EVIL, day: bad, webhook_url: EVIL }), { command_id: EVIL }, form),
      booksPage(s, view({ date: EVIL, day: null, problem: EVIL }), { command_id: EVIL }, form),
    ]) expectInert(page);
  });
});
