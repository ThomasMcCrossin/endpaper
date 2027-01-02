// Friday Reorder: one weekly page per store showing what to reorder from each supplier, why, and
// one-click draft order creation. Uses existing admin tokens and components only.
import { html, raw, url, type SafeHtml } from "../html.ts";
import { formatDate, money, plural, when } from "../format.ts";
import type {
  ReorderFlag, ReorderLine, ReorderRun, ReorderSupplierGroup, ReorderTitleRule, ReorderView,
} from "../models.ts";
import {
  canSee, emptyState, environmentMark, facts, layout, linkButton, mark, orderLink, pageHead, section, table,
  type FormState, type Shell, type Tone,
} from "../ui.ts";
import { orderStatusMark } from "../status.ts";

const copies = (n: number): string => plural(n, "copy", "copies");
const titles = (n: number): string => plural(n, "title", "titles");
const weekWord = (n: number): string => (n === 1 ? "week" : "weeks");

function flagTone(kind: ReorderFlag["kind"]): Tone {
  switch (kind) {
    case "no_price":
    case "negative_stock":
      return "bad";
    case "stock_never_counted":
    case "in_draft_order":
      return "warn";
    case "bulk_sale":
      return "doubt";
    case "partial_stock":
    case "added_recently":
      return "wait";
  }
}

function costSummary(knownCents: number, unknownCount: number, activeCount: number): SafeHtml {
  if (activeCount === 0) return html`<span class="muted">$0.00</span>`;
  if (unknownCount === 0) return html`${money(knownCents)}`;
  if (knownCents === 0) return html`<span class="muted">Cost not known</span>`;
  return html`${money(knownCents)} <span class="muted">(${unknownCount} ${unknownCount === 1 ? "title" : "titles"} cost not known)</span>`;
}

function minimumStatus(group: ReorderSupplierGroup): SafeHtml {
  const min = group.partner.min_order_cents;
  if (min == null) return html`<span class="muted">None stored</span>`;
  if (group.active_title_count === 0) return html`${money(min)} <span class="muted">(nothing selected)</span>`;
  if (group.known_cost_cents >= min) {
    return group.unknown_cost_count > 0
      ? mark("ok", `Meets ${money(min)} (at least ${money(group.known_cost_cents)} known)`)
      : mark("ok", `Meets ${money(min)} minimum`);
  }
  if (group.unknown_cost_count > 0) {
    return mark("doubt", `Minimum ${money(min)} — missing costs`);
  }
  return mark("warn", `${money(min - group.known_cost_cents)} short of ${money(min)}`);
}

function lineCostCell(line: ReorderLine): SafeHtml {
  if (line.skipped) {
    return line.unit_cost_cents !== null
      ? html`<span class="muted">—</span><small>${money(line.unit_cost_cents)} ea</small>`
      : html`<span class="muted">—</span>`;
  }
  if (line.unit_cost_cents !== null) {
    return html`${money(line.unit_cost_cents * line.order_qty)}<small>${money(line.unit_cost_cents)} ea</small>`;
  }
  return html`<span class="muted">Cost not known</span>${
    line.list_price_cents !== null
      ? html`<small>List ${money(line.list_price_cents)}</small>`
      : html`<small>No price on file</small>`
  }`;
}

function lineFreeCell(line: ReorderLine): SafeHtml {
  if (line.on_hand === null) return html`<span class="muted">—</span><small>Uncounted</small>`;
  if (line.held > 0) return html`${line.free_to_sell}<small>${line.on_hand} − ${line.held} held</small>`;
  if (line.on_hand < 0) return html`0<small>Count ${line.on_hand}</small>`;
  return html`${line.free_to_sell}`;
}

function lineSoldCell(line: ReorderLine): SafeHtml {
  if (line.returned > 0) return html`${line.net_sold}<small>${line.gross_sold} − ${line.returned} ret</small>`;
  return html`${line.net_sold}`;
}

function ruleEditor(
  line: ReorderLine,
  run: ReorderRun,
  partners: ReorderView["partners"],
): SafeHtml {
  const pid = line.partner_id ?? "";
  return html`<details class="reorder-rule"><summary>Rule &amp; supplier<span class="sr"> for ${line.title}</span></summary>
<form method="post" action="/admin/edi/reorder/rules" class="reorder-rule-form">
<input type="hidden" name="isbn13" value="${line.isbn13}">
${run.id ? html`<input type="hidden" name="run_id" value="${run.id}">` : ""}
<div class="reorder-rule-grid">
<div class="field"><label for="rr-partner-${line.isbn13}">Supplier</label><select id="rr-partner-${line.isbn13}" name="partner_id"><option value="">Use last ordered</option>${partners.map(
    (p) => html`<option value="${p.id}"${p.id === pid ? raw(" selected") : ""}>${p.name}</option>`,
  )}</select></div>
<div class="field short"><label for="rr-min-${line.isbn13}">Always keep at least</label><input id="rr-min-${line.isbn13}" name="min_stock" type="text" inputmode="numeric" value="${line.min_stock ?? ""}" autocomplete="off"></div>
</div>
<div class="actions">
<button type="submit" name="mode" value="save">Save rule<span class="sr"> for ${line.title}</span></button>
${line.min_stock !== null ? html`<button type="submit" name="mode" value="clear_min">Clear minimum<span class="sr"> for ${line.title}</span></button>` : ""}
<button type="submit" name="mode" value="never_suggest" class="danger">Never suggest<span class="sr"> ${line.title}</span></button>
</div>
</form></details>`;
}

function titleAndWhyCell(
  line: ReorderLine,
  run: ReorderRun,
  partners: ReorderView["partners"],
  editable: boolean,
): SafeHtml {
  return html`<div class="reorder-title${line.skipped ? " is-skipped" : ""}">
<p class="reorder-book-name"><strong>${line.title}</strong>${line.skipped ? html` ${mark("off", "Skipped this week")}` : ""}</p>
<p class="reorder-meta"><code>${line.isbn13}</code>${line.publisher ? html` · <span class="muted">${line.publisher}</span>` : ""}${line.partner_source === "title_rule" ? html` · <span class="muted">Supplier set for title</span>` : ""}</p>
<p class="reorder-reason">${line.reason}</p>
${line.flags.length ? html`<ul class="reorder-flags">${line.flags.map((f) => html`<li>${mark(flagTone(f.kind), f.message)}</li>`)}</ul>` : ""}
${editable ? ruleEditor(line, run, partners) : ""}
</div>`;
}

function supplierSection(
  shell: Shell,
  group: ReorderSupplierGroup,
  run: ReorderRun,
  partners: ReorderView["partners"],
  commandId: string,
): SafeHtml {
  const { partner, lines, warnings, draft } = group;
  const isDrafted = draft !== null;
  const formId = "reorder-all-form";
  const isPreview = run.id === null;
  const draftAction = run.id === null ? "/admin/edi/reorder/runs" : url`/admin/edi/reorder/runs/${run.id}/drafts`;
  const editable = !isDrafted;
  const hasOverlap = lines.some((l) => !l.skipped && l.order_qty > 0 && l.flags.some((f) => f.kind === "in_draft_order"));

  const headRight = draft
    ? draft.status === "deleted"
      ? mark("off", "Draft from this run was deleted")
      : html`${orderStatusMark(draft.status)} ${linkButton(url`/admin/edi/orders/${draft.order_id}`, `Open ${draft.po_number ?? "draft"}`, true)}`
    : null;

  const rows = table(
    `Reorder suggestions for ${partner.name}`,
    [
      { label: "Title & why" },
      { label: "Sold", numeric: true },
      { label: "Free", numeric: true },
      { label: "On way", numeric: true },
      { label: "Order", numeric: true },
      { label: "Cost", numeric: true },
      { label: "This week" },
    ],
    lines.map((line) => {
      const rowFlag: Tone | undefined = line.skipped
        ? undefined
        : line.draft_price_cents === null
          ? "bad"
          : line.flags.some((f) => f.kind === "stock_never_counted" || f.kind === "in_draft_order")
            ? "warn"
            : line.flags.some((f) => f.kind === "bulk_sale")
              ? "doubt"
              : undefined;
      const orderCell = editable && !line.skipped
        ? html`<input type="hidden" name="present.${line.isbn13}" value="1" form="${formId}"><input class="reorder-qty" type="text" inputmode="numeric" name="qty.${line.isbn13}" value="${line.order_qty}" form="${formId}" aria-label="Copies of ${line.title} to order"><small>Suggested ${line.suggested_qty}</small>`
        : html`${line.skipped ? 0 : line.order_qty}<small>Suggested ${line.suggested_qty}</small>`;
      const weekCell = isDrafted
        ? html`<span class="muted">${line.draft_order_id ? "On draft" : line.skipped ? "Skipped" : "Not ordered"}</span>`
        : line.skipped
          ? html`<form method="post" action="${url`/admin/edi/reorder/runs/${run.id!}/lines`}" class="inline"><input type="hidden" name="unskip_isbn" value="${line.isbn13}"><input type="hidden" name="partner_id" value="${partner.id}"><button class="reorder-small-btn">Include again<span class="sr"> ${line.title}</span></button></form>`
          : isPreview
            ? html`<form method="post" action="/admin/edi/reorder/runs" class="inline"><input type="hidden" name="command_id" value="${commandId}"><input type="hidden" name="lookback_weeks" value="${run.lookback_weeks}"><input type="hidden" name="cover_weeks" value="${run.cover_weeks}"><input type="hidden" name="skip_isbn" value="${line.isbn13}"><input type="hidden" name="partner_id" value="${partner.id}"><button class="reorder-small-btn">Skip this week<span class="sr"> ${line.title}</span></button></form>`
            : html`<form method="post" action="${url`/admin/edi/reorder/runs/${run.id!}/lines`}" class="inline"><input type="hidden" name="skip_isbn" value="${line.isbn13}"><input type="hidden" name="partner_id" value="${partner.id}"><button class="reorder-small-btn">Skip this week<span class="sr"> ${line.title}</span></button></form>`;
      return {
        flag: rowFlag,
        cells: [
          titleAndWhyCell(line, run, partners, editable),
          lineSoldCell(line),
          lineFreeCell(line),
          line.on_order,
          orderCell,
          lineCostCell(line),
          weekCell,
        ],
      };
    }),
  );

  return html`<section id="supplier-${partner.id}" class="reorder-supplier">
<div class="reorder-supplier-head">
<div><h2>${partner.name} ${environmentMark(partner.environment)}</h2></div>
${headRight ? html`<div class="actions">${headRight}</div>` : ""}
</div>
${facts([
    ["To order", `${titles(group.active_title_count)} · ${copies(group.total_copies)}${group.skipped_title_count ? ` (${group.skipped_title_count} skipped)` : ""}`],
    ["Estimated cost", costSummary(group.known_cost_cents, group.unknown_cost_count, group.active_title_count)],
    [
      "Minimum order",
      partner.min_order_cents != null
        ? minimumStatus(group)
        : canSee(shell, "owner")
          ? html`<span class="muted">Not stored</span> · <a href="${url`/admin/edi/partners/${partner.id}`}">Set minimum<span class="sr"> for ${partner.name}</span></a>`
          : html`<span class="muted">Not stored</span>`,
    ],
  ])}
${warnings.length ? html`<div class="banner reorder-warnings">
<p><strong>Check before ordering from ${partner.name}</strong></p>
<ul class="reorder-warning-list">${warnings.map((w) => html`<li>${mark(w.kind === "bill_problem" ? "bad" : "warn", w.label)} <span>${w.detail}</span> <a href="${w.href}">Open<span class="sr">: ${w.label}</span></a></li>`)}</ul>
</div>` : ""}
${rows}
${editable ? html`<div class="reorder-footer">
${group.missing_price_count > 0 ? html`<p class="reorder-missing-price">${mark("bad", `${group.missing_price_count} ${group.missing_price_count === 1 ? "title has" : "titles have"} no cost or list price on file.`)} Skip or set a price in the catalogue first — Endpaper will not invent a price.</p>` : ""}
${hasOverlap ? html`<label class="check"><input type="checkbox" name="confirm_unsent_overlap" value="${partner.id}" form="${formId}"><span>Also order titles for ${partner.name} that are already on an unsent draft</span></label>` : ""}
<div class="submit-bar">
<button type="submit" form="${formId}" name="submit_action" value="save">Save quantities<span class="sr"> for ${partner.name}</span></button>
${group.active_title_count > 0
  ? isPreview
    ? html`<button type="submit" form="${formId}" name="submit_action" value="draft:${partner.id}" class="primary">Make draft order for ${partner.name}</button>`
    : html`<button type="submit" form="${formId}" formaction="${draftAction}" name="partner_id" value="${partner.id}" class="primary">Make draft order for ${partner.name}</button>`
  : ""}
<p class="muted">Makes a draft order only. Nothing is sent until someone prepares and releases it.</p>
</div>
</div>` : ""}
</section>`;
}

function unassignedSection(
  shell: Shell,
  run: ReorderRun,
  partners: ReorderView["partners"],
  commandId: string,
): SafeHtml | "" {
  if (!run.unassigned.length) return "";
  const isPreview = run.id === null;
  const rows = table(
    "Books with no supplier yet",
    [
      { label: "Title & why" },
      { label: "Sold", numeric: true },
      { label: "Free", numeric: true },
      { label: "On way", numeric: true },
      { label: "Suggested", numeric: true },
      { label: "Cost", numeric: true },
      { label: "Assign supplier" },
    ],
    run.unassigned.map((line) => ({
      flag: line.skipped ? undefined : "warn",
      cells: [
        titleAndWhyCell(line, run, partners, false),
        lineSoldCell(line),
        lineFreeCell(line),
        line.on_order,
        line.suggested_qty,
        lineCostCell(line),
        partners.length
          ? html`<div class="reorder-assign-stack">
<form method="post" action="${isPreview ? "/admin/edi/reorder/rules" : url`/admin/edi/reorder/runs/${run.id!}/lines`}" class="reorder-assign">
<input type="hidden" name="${isPreview ? "isbn13" : "assign_isbn"}" value="${line.isbn13}">
${isPreview ? html`<input type="hidden" name="mode" value="assign">` : ""}
<label for="assign-${line.isbn13}" class="compact">Supplier for ${line.title}</label>
<select id="assign-${line.isbn13}" name="${isPreview ? "partner_id" : "assign_partner_id"}" required><option value="">Choose supplier</option>${partners.map(
            (p) => html`<option value="${p.id}">${p.name}</option>`,
          )}</select>
<button class="reorder-small-btn">Assign<span class="sr"> supplier for ${line.title}</span></button>
</form>
<div class="reorder-assign-actions">
${line.skipped
  ? html`<form method="post" action="${url`/admin/edi/reorder/runs/${run.id!}/lines`}" class="inline"><input type="hidden" name="unskip_isbn" value="${line.isbn13}"><button class="reorder-small-btn">Include again<span class="sr"> ${line.title}</span></button></form>`
  : isPreview
    ? html`<form method="post" action="/admin/edi/reorder/runs" class="inline"><input type="hidden" name="command_id" value="${commandId}"><input type="hidden" name="lookback_weeks" value="${run.lookback_weeks}"><input type="hidden" name="cover_weeks" value="${run.cover_weeks}"><input type="hidden" name="skip_isbn" value="${line.isbn13}"><button class="reorder-small-btn">Skip this week<span class="sr"> ${line.title}</span></button></form>`
    : html`<form method="post" action="${url`/admin/edi/reorder/runs/${run.id!}/lines`}" class="inline"><input type="hidden" name="skip_isbn" value="${line.isbn13}"><button class="reorder-small-btn">Skip this week<span class="sr"> ${line.title}</span></button></form>`}
<form method="post" action="/admin/edi/reorder/rules" class="inline"><input type="hidden" name="isbn13" value="${line.isbn13}">${run.id ? html`<input type="hidden" name="run_id" value="${run.id}">` : ""}<input type="hidden" name="mode" value="never_suggest"><button class="reorder-small-btn danger">Never suggest<span class="sr"> ${line.title}</span></button></form>
</div></div>`
          : html`<span class="muted">${canSee(shell, "owner") ? html`<a href="/admin/edi/partners/new">Add a supplier</a>` : "No suppliers set up"}</span>`,
      ],
    })),
  );

  return section(
    `No supplier yet (${run.unassigned.length})`,
    [
      html`<p class="muted">Endpaper assigns a supplier from past live orders or a supplier you set here. It does not yet store a distributor catalogue feed, so titles never ordered through Endpaper appear here until you assign one.</p>`,
      rows,
    ],
    "no-supplier",
  );
}

function rulesSection(rules: ReorderTitleRule[], partners: ReorderView["partners"], runId: string | null): SafeHtml {
  const list = rules.length
    ? table(
        "Standing title rules",
        [{ label: "Title" }, { label: "Rule" }, { label: "Supplier" }, { label: "Set by" }, { label: "Change" }],
        rules.map((r) => ({
          cells: [
            html`${r.title ?? "Not in catalogue"}<small><code>${r.isbn13}</code></small>`,
            r.never_suggest
              ? mark("off", "Never suggest")
              : r.min_stock !== null
                ? mark("ok", `Always keep at least ${r.min_stock}`)
                : html`<span class="muted">Normal</span>`,
            r.partner_name ?? html`<span class="muted">From last order</span>`,
            html`${r.updated_by_name ?? "Not recorded"}<small>${when(r.updated_at)}</small>`,
            html`<form method="post" action="/admin/edi/reorder/rules" class="inline"><input type="hidden" name="isbn13" value="${r.isbn13}">${runId ? html`<input type="hidden" name="run_id" value="${runId}">` : ""}<input type="hidden" name="mode" value="clear_all"><button class="reorder-small-btn">Clear<span class="sr"> rule for ${r.title ?? r.isbn13}</span></button></form>`,
          ],
        })),
      )
    : html`<p class="muted">No standing rules yet. Use the form below to mark a title as never-suggest, always keep a minimum number of copies on hand, or pin a supplier.</p>`;

  const addForm = html`<form method="post" action="/admin/edi/reorder/rules" class="reorder-add-rule">
${runId ? html`<input type="hidden" name="run_id" value="${runId}">` : ""}
<div class="row">
<div class="field"><label for="f-rule-isbn">ISBN-13</label><input id="f-rule-isbn" name="isbn13" type="text" inputmode="numeric" required autocomplete="off" placeholder="9780000000019"></div>
<div class="field"><label for="f-rule-mode">Rule</label><select id="f-rule-mode" name="mode"><option value="save">Keep minimum / supplier</option><option value="never_suggest">Never suggest</option></select></div>
<div class="field short"><label for="f-rule-min">Always keep at least (optional)</label><input id="f-rule-min" name="min_stock" type="text" inputmode="numeric" autocomplete="off"></div>
<div class="field"><label for="f-rule-partner">Supplier (optional)</label><select id="f-rule-partner" name="partner_id"><option value="">Use last ordered</option>${partners.map(
    (p) => html`<option value="${p.id}">${p.name}</option>`,
  )}</select></div>
</div>
<p class="actions"><button>Save title rule</button></p>
</form>`;

  return section(`Standing title rules (${rules.length})`, [list, addForm], "title-rules");
}

export function reorderPage(
  shell: Shell,
  view: ReorderView,
  options: { command_id: string; form?: FormState },
): string {
  const { run, partners, rules, recent_runs, today } = view;
  const isPreview = run.id === null;
  const stale = !isPreview && run.status === "open" && run.as_of_date !== today;
  const windowDays = run.lookback_weeks * 7;
  const noHistory = run.history_start_date === null;
  const shortHistory = !noHistory && run.history_days < windowDays;
  const readySuppliers = run.suppliers.filter((s) => s.draft === null && s.active_title_count > 0);
  const readyMissingPrices = readySuppliers.reduce((sum, s) => sum + s.missing_price_count, 0);
  const totalSuggestions = run.suppliers.reduce((sum, s) => sum + s.lines.length, 0) + run.unassigned.length;

  const summaryJumpTable = (run.suppliers.length > 0 || run.unassigned.length > 0)
    ? section("Suppliers in this run", [
        table(
          "Suppliers in this run",
          [
            { label: "Supplier" },
            { label: "Titles", numeric: true },
            { label: "Copies", numeric: true },
            { label: "Estimated cost", numeric: true },
            { label: "Minimum" },
            { label: "Warnings" },
            { label: "Draft" },
          ],
          [
            ...run.suppliers.map((g) => ({
              flag: (g.warnings.some((w) => w.kind === "bill_problem") ? "bad" : g.warnings.length ? "warn" : undefined) as Tone | undefined,
              cells: [
                html`<a href="#supplier-${g.partner.id}">${g.partner.name}</a> ${environmentMark(g.partner.environment)}`,
                g.active_title_count,
                g.total_copies,
                costSummary(g.known_cost_cents, g.unknown_cost_count, g.active_title_count),
                minimumStatus(g),
                g.warnings.length ? mark("warn", plural(g.warnings.length, "item")) : html`<span class="muted">None</span>`,
                g.draft
                  ? g.draft.status === "deleted"
                    ? mark("off", "Deleted")
                    : orderLink(g.draft.order_id, g.draft.po_number ?? "Draft")
                  : html`<span class="muted">Not yet</span>`,
              ],
            })),
            ...(run.unassigned.length
              ? [{
                  flag: "warn" as Tone,
                  cells: [
                    html`<a href="#no-supplier">No supplier yet</a>`,
                    run.unassigned.filter((l) => !l.skipped).length,
                    run.unassigned.filter((l) => !l.skipped).reduce((sum, l) => sum + l.order_qty, 0),
                    html`<span class="muted">Assign supplier first</span>`,
                    html`<span class="muted">—</span>`,
                    mark("warn", "Needs supplier"),
                    html`<span class="muted">—</span>`,
                  ],
                }]
              : []),
          ],
        ),
        readySuppliers.length >= 2
          ? html`<div class="submit-bar">
${isPreview
  ? html`<button type="submit" form="reorder-all-form" name="submit_action" value="draft_all" class="primary">Make all ${readySuppliers.length} draft orders</button>`
  : html`<button type="submit" form="reorder-all-form" formaction="${url`/admin/edi/reorder/runs/${run.id!}/drafts`}" class="primary">Make all ${readySuppliers.length} draft orders</button>`}
<p class="muted">${readyMissingPrices > 0 ? `${readyMissingPrices} ${readyMissingPrices === 1 ? "title is" : "titles are"} missing a price — skip or price them first.` : "Saves your typed quantities and makes draft orders only. Nothing is sent from this page."}</p>
</div>`
          : "",
      ])
    : "";

  return layout(shell, "Friday Reorder", [
    pageHead(
      "Friday Reorder",
      `As of ${formatDate(run.as_of_date)} · Last ${run.lookback_weeks} ${weekWord(run.lookback_weeks)} of sales, ordering for ${run.cover_weeks} ${weekWord(run.cover_weeks)} of stock. Makes drafts only.`,
      linkButton("/admin/edi/orders?status=draft", "Draft orders"),
    ),
    html`<form id="reorder-all-form" class="reorder-proxy-form" method="post" action="${run.id === null ? "/admin/edi/reorder/runs" : url`/admin/edi/reorder/runs/${run.id}/lines`}">
${run.id === null ? html`<input type="hidden" name="command_id" value="${options.command_id}"><input type="hidden" name="lookback_weeks" value="${run.lookback_weeks}"><input type="hidden" name="cover_weeks" value="${run.cover_weeks}">` : ""}
</form>`,
    html`<form method="post" action="/admin/edi/reorder/runs" class="reorder-bar">
<input type="hidden" name="command_id" value="${options.command_id}-fresh">
<div class="field short"><label for="f-lookback_weeks">Sales window (weeks)</label><input id="f-lookback_weeks" name="lookback_weeks" type="text" inputmode="numeric" value="${run.lookback_weeks}" required></div>
<div class="field short"><label for="f-cover_weeks">Order for (weeks)</label><input id="f-cover_weeks" name="cover_weeks" type="text" inputmode="numeric" value="${run.cover_weeks}" required></div>
<button>${isPreview ? "Start run" : "Start fresh run"}</button>
<p class="hint reorder-formula">Formula: (net sales ÷ ${run.lookback_weeks} × ${run.cover_weeks}) − free to sell − on the way + held copies the shelf cannot cover, rounded up (at least 1 if sold and down to none). Weeks are remembered.</p>
</form>`,
    stale
      ? html`<div class="banner"><p><strong>This open run is from ${formatDate(run.as_of_date)}.</strong> Start a fresh run above to include newer sales, returns and delivery counts.</p></div>`
      : "",
    noHistory
      ? html`<div class="banner"><p><strong>Not enough sales history yet.</strong> No till sales have been recorded. Suggestions will appear once books sell at the till, or you can set an “Always keep at least” rule on staples below.</p></div>`
      : shortHistory
        ? html`<div class="banner"><p><strong>Short sales history:</strong> your store has ${plural(run.history_days, "day")} of sales (since ${formatDate(run.history_start_date)}), less than the ${run.lookback_weeks}-week window. Suggestions may be low until a full ${run.lookback_weeks} ${weekWord(run.lookback_weeks)} of sales are in.</p></div>`
        : "",
    facts([
      ["Suppliers", run.suppliers.length ? `${run.suppliers.length}${run.unassigned.length ? ` (+${titles(run.unassigned.length)} unassigned)` : ""}` : run.unassigned.length ? `0 (${titles(run.unassigned.length)} unassigned)` : "0"],
      ["Titles to order", `${run.total_active_titles}${run.total_skipped_titles ? ` (${run.total_skipped_titles} skipped)` : ""}`],
      ["Total copies", run.total_copies],
      ["Estimated cost", costSummary(run.known_cost_cents, run.unknown_cost_count, run.total_active_titles)],
      ["Sales window", `${formatDate(run.window_start_date)} – ${formatDate(run.as_of_date)}`],
    ]),
    run.non_isbn_sold_count > 0
      ? html`<p class="muted">${plural(run.non_isbn_sold_count, "non-ISBN item")} sold in this window ${run.non_isbn_sold_count === 1 ? "was" : "were"} left out because EDI book orders require an ISBN-13.</p>`
      : "",
    totalSuggestions === 0
      ? emptyState(
          "Nothing needs reordering right now.",
          noHistory
            ? "Record sales at the till or add an “Always keep at least” rule below to build your first order."
            : `Every book that sold in the last ${run.lookback_weeks} ${weekWord(run.lookback_weeks)} is already covered by shelf stock and open orders.`,
        )
      : [
          summaryJumpTable,
          ...run.suppliers.map((group) => supplierSection(shell, group, run, partners, options.command_id)),
          unassignedSection(shell, run, partners, options.command_id),
        ],
    rulesSection(rules, partners, run.id),
    recent_runs.length
      ? html`<details class="stop"><summary>Past reorder runs (${recent_runs.length})</summary>${table(
          "Past reorder runs",
          [{ label: "Date" }, { label: "Window" }, { label: "Titles", numeric: true }, { label: "Drafts", numeric: true }, { label: "Status" }, { label: "By" }],
          recent_runs.map((r) => ({
            cells: [
              html`<a href="${url`/admin/edi/reorder?run=${r.id}`}">${formatDate(r.as_of_date)}</a><small>${when(r.created_at)}</small>`,
              `${r.lookback_weeks}w sales → ${r.cover_weeks}w cover`,
              r.title_count,
              r.draft_count,
              r.status === "drafted" ? mark("ok", "Drafted") : r.status === "closed" ? mark("off", "Closed") : mark("wait", "Open"),
              r.actor_name ?? "Not recorded",
            ],
          })),
        )}</details>`
      : "",
  ]);
}
