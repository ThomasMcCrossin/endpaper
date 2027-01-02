/** A bookseller's ledger: warm paper, ink, ruled tables, serif headings, monospace for wire data. */
export const ADMIN_CSS = `
*, *::before, *::after { box-sizing: border-box; min-width: 0; }
:root {
  color-scheme: light dark;
  --paper: light-dark(oklch(0.975 0.008 85), oklch(0.19 0.012 260));
  --sheet: light-dark(oklch(0.995 0.004 85), oklch(0.23 0.014 260));
  --shade: light-dark(oklch(0.945 0.012 85), oklch(0.27 0.016 260));
  --ink: light-dark(oklch(0.24 0.025 260), oklch(0.93 0.01 85));
  --muted: light-dark(oklch(0.47 0.022 260), oklch(0.73 0.015 260));
  --rule: light-dark(oklch(0.86 0.016 85), oklch(0.35 0.018 260));
  --edge: light-dark(oklch(0.6 0.02 260), oklch(0.58 0.02 260));
  --link: light-dark(oklch(0.42 0.11 255), oklch(0.81 0.09 245));
  --ok: light-dark(oklch(0.44 0.1 150), oklch(0.8 0.12 150));
  --warn: light-dark(oklch(0.49 0.11 65), oklch(0.82 0.12 75));
  --bad: light-dark(oklch(0.48 0.17 28), oklch(0.76 0.13 28));
  --doubt: light-dark(oklch(0.46 0.15 320), oklch(0.79 0.11 320));
  --brand: oklch(0.42 0.07 170);
  --brand-ink: white;
  --brand-hover-mix: black;
  --serif: "Iowan Old Style", "Palatino Linotype", Palatino, "Book Antiqua", Georgia, serif;
  --sans: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  --mono: ui-monospace, "SF Mono", "Cascadia Mono", Menlo, Consolas, monospace;
  overflow-wrap: break-word;
  -webkit-text-size-adjust: 100%;
}
body { margin: 0; min-height: 100svh; background: var(--paper); color: var(--ink); font: 0.9375rem/1.5 var(--sans); border-block-start: 4px solid var(--brand); }
[hidden] { display: none !important; }
h1, h2, h3 { font-family: var(--serif); line-height: 1.2; text-wrap: balance; margin: 0; }
h1 { font-size: clamp(1.5rem, 1.2rem + 1.2vw, 2rem); font-weight: 600; }
h2 { font-size: 1.2rem; font-weight: 600; margin-block-end: 0.6rem; }
h3 { font-size: 1rem; margin-block-end: 0.35rem; }
p, ul, ol, dl, dd { margin: 0; }
ul, ol { padding-inline-start: 1.25rem; }
a { color: var(--link); text-underline-offset: 0.15em; }
code, pre { font-family: var(--mono); font-size: 0.92em; }
small { display: block; font-size: 0.82rem; color: var(--muted); }
.muted, .sub { color: var(--muted); }
.sr { position: absolute; width: 1px; height: 1px; overflow: clip; clip-path: inset(50%); white-space: nowrap; }
.hash, .wrap { overflow-wrap: anywhere; }
.pin-shown { display: block; font-size: 2.5rem; font-weight: 700; letter-spacing: 0.2em; }
:focus-visible, input[type="date"]:focus-within { outline: 2px solid var(--link); outline-offset: 2px; }
main:focus-visible { outline-offset: -2px; }
.skip { position: absolute; inset-inline-start: -999rem; }
.skip:focus { inset-inline-start: 1rem; inset-block-start: 1rem; display: inline-flex; align-items: center; min-block-size: 44px; background: var(--sheet); border: 1px solid var(--edge); padding: 0.5rem 0.9rem; z-index: 2; }

/* Frame */
.app { display: grid; grid-template-columns: 12.5rem minmax(0, 1fr); min-height: calc(100svh - 4px); }
.rail { border-inline-end: 3px double var(--rule); padding: 1.25rem 0.75rem; }
.store { font: italic 600 1.1rem/1.25 var(--serif); padding-inline: 0.6rem; margin-block-end: 1rem; }
.rail ul { list-style: none; padding: 0; }
.rail a { display: flex; justify-content: space-between; gap: 0.5rem; padding: 0.45rem 0.6rem; color: var(--ink); text-decoration: none; border-inline-start: 3px solid transparent; }
.rail a[aria-current] { border-inline-start-color: var(--brand); background: var(--shade); font-weight: 600; }
.signout { margin-block-start: 1.25rem; padding-inline: 0.6rem; }
.count { border: 1px solid var(--warn); color: var(--warn); font-weight: 700; padding-inline: 0.35rem; font-variant-numeric: tabular-nums; }
main { padding: 1.5rem clamp(0.9rem, 3vw, 2.5rem) 4rem; max-inline-size: 82rem; width: 100%; }
main > * + * { margin-block-start: 1.6rem; }
section > * + *:not(h2) { margin-block-start: 0.75rem; }
.page-head { display: flex; flex-wrap: wrap; gap: 0.75rem 1.5rem; justify-content: space-between; align-items: end; padding-block-end: 0.9rem; border-block-end: 1px solid var(--ink); }
.sub { margin-block-start: 0.35rem; display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: center; }
.two-up { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 32rem), 1fr)); gap: 1.6rem; }
.solo { max-inline-size: 26rem; margin: 12svh auto; }
.solo > * + * { margin-block-start: 1rem; }
.solo .store { padding: 0; }
.closed { text-align: center; }

/* Messages */
.banner, .notice, .hold, .status-block, .real, .error-summary, .empty { border: 1px solid var(--rule); background: var(--sheet); padding: 0.8rem 1rem; }
.banner { border-inline-start: 5px solid var(--warn); }
.notice { border-inline-start: 5px solid var(--edge); }
.notice.ok { border-inline-start-color: var(--ok); }
.notice.bad, .error-summary { border-inline-start: 5px solid var(--bad); }
.hold { border: 2px solid var(--bad); }
.hold > * + *, .banner > * + *, .status-block > * + *, .real > * + * { margin-block-start: 0.7rem; }
.real { border: 2px dashed var(--bad); }
.choices { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 17rem), 1fr)); gap: 1rem; }
.choices h2 { font-size: 1rem; margin-block-end: 0.35rem; }
.choices form { border-block-start: 1px solid var(--rule); padding-block-start: 0.7rem; display: grid; gap: 0.6rem; justify-items: start; align-content: start; }
.empty { border-style: dashed; }
.empty-title { font-family: var(--serif); font-size: 1.05rem; }

/* Facts and marks */
.controls > * + * { margin-block-start: 0.75rem; }
.facts { display: flex; flex-wrap: wrap; border-block: 1px solid var(--rule); }
.facts > div { padding: 0.5rem 1.5rem 0.5rem 0; flex: 0 1 auto; max-inline-size: 100%; }
.facts dt { font-size: 0.78rem; color: var(--muted); }
.facts dd { font-variant-numeric: tabular-nums; }
.mark { display: inline-flex; align-items: baseline; gap: 0.35em; font-weight: 600; font-size: 0.875em; }
.glyph { flex: none; display: inline-grid; place-items: center; width: 1.25em; height: 1.25em; border: 1.5px solid; font: 700 0.85em/1 var(--sans); align-self: center; }
.mark.ok { color: var(--ok); }
.mark.warn { color: var(--warn); }
.mark.bad { color: var(--bad); }
.mark.bad .glyph { background: var(--bad); color: var(--paper); border-color: var(--bad); }
.mark.doubt { color: var(--doubt); }
.mark.doubt .glyph { border-style: dashed; }
.mark.wait, .mark.off { color: var(--muted); }
.mark.wait .glyph { border-radius: 50%; }
.env { font-size: 0.75rem; font-weight: 700; padding: 0 0.35rem; border: 1px solid var(--edge); color: var(--muted); white-space: nowrap; }
.env.production { background: var(--ink); color: var(--paper); border-color: var(--ink); }

/* Tables */
.table-box { position: relative; overflow-x: auto; }
table { width: 100%; border-collapse: collapse; background: var(--sheet); font-variant-numeric: tabular-nums; }
th { text-align: start; font-size: 0.78rem; color: var(--muted); font-weight: 600; border-block-end: 1.5px solid var(--ink); padding: 0.4rem 0.6rem; vertical-align: bottom; }
td { border-block-end: 1px solid var(--rule); padding: 0.45rem 0.6rem; vertical-align: top; }
td .mark { white-space: nowrap; }
th.num, td.num { text-align: end; }
tr.flag-warn > td:first-child { box-shadow: inset 4px 0 var(--warn); }
tr.flag-bad > td:first-child { box-shadow: inset 4px 0 var(--bad); }
tr.flag-doubt > td:first-child { box-shadow: inset 4px 0 var(--doubt); }
.tax-part { display: block; }
.pick { display: inline-block; padding: 0.2rem; }
.flags { display: flex; flex-wrap: wrap; gap: 0.25rem 0.6rem; margin-block-start: 0.25rem; }

/* Lists */
.queue, .docs, .exceptions, .timeline, .checklist, .suppliers, .findings, .segments, .tree, .packs { list-style: none; padding: 0; }
.queue, .docs { background: var(--sheet); border-block-start: 1.5px solid var(--ink); }
.queue li { display: grid; grid-template-columns: 11rem minmax(0, 1fr) auto; gap: 0.4rem 1rem; align-items: start; padding: 0.7rem 0.75rem; border-block-end: 1px solid var(--rule); }
.queue-title { font-weight: 600; }
li.flag-warn { box-shadow: inset 4px 0 var(--warn); }
li.flag-bad { box-shadow: inset 4px 0 var(--bad); }
li.flag-doubt { box-shadow: inset 4px 0 var(--doubt); }
.doc { padding: 0.75rem; border-block-end: 1px solid var(--rule); }
.doc > * + * { margin-block-start: 0.4rem; }
.doc-head { display: flex; flex-wrap: wrap; gap: 0.75rem; align-items: baseline; justify-content: space-between; }
.exceptions li, .checklist li, .timeline li { display: grid; grid-template-columns: 14rem minmax(0, 1fr) auto; gap: 0.25rem 1rem; padding-block: 0.45rem; border-block-end: 1px solid var(--rule); align-items: baseline; }
summary { cursor: pointer; color: var(--link); padding-block: 0.4rem; }

/* Forms */
.form { display: grid; gap: 1rem; max-inline-size: 46rem; justify-items: stretch; }
.form.wide { max-inline-size: 64rem; }
.form > button, .hold button { justify-self: start; }
.form section { display: grid; gap: 0.9rem; border-block-start: 1px solid var(--rule); padding-block-start: 1rem; }
.form section h2, .form section > * + * { margin-block: 0; }
.field { display: grid; gap: 0.2rem; align-content: start; }
.field.short input, .field.short select { max-inline-size: 12rem; }
.row { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 13rem), 1fr)); gap: 0.9rem; align-items: start; }
label { font-weight: 600; font-size: 0.875rem; }
label.compact { position: absolute; width: 1px; height: 1px; overflow: clip; clip-path: inset(50%); white-space: nowrap; }
input, select { font: max(16px, 1rem)/1.3 var(--sans); color: inherit; background: var(--sheet); border: 1px solid var(--edge); border-radius: 2px; padding: 0.45rem 0.55rem; width: 100%; }
textarea { font: max(16px, 0.9375rem)/1.4 var(--mono); color: inherit; background: var(--sheet); border: 1px solid var(--edge); border-radius: 2px; padding: 0.45rem 0.55rem; width: 100%; resize: vertical; }
::placeholder { color: var(--muted); opacity: 1; }
input[type="checkbox"], input[type="radio"] { width: 1.1rem; height: 1.1rem; flex: none; margin: 0.15rem 0 0; accent-color: var(--brand); padding: 0; }
input[type="color"] { height: 2.6rem; padding: 0.2rem; }
[aria-invalid="true"] { border-color: var(--bad); border-width: 2px; }
.check { display: flex; gap: 0.55rem; align-items: start; font-weight: 400; font-size: 0.9375rem; padding-block: 0.25rem; }
.check small { font-weight: 400; }
.checks { display: flex; flex-wrap: wrap; gap: 0 1.5rem; }
fieldset { border: 1px solid var(--rule); padding: 0.6rem 0.9rem 0.8rem; margin: 0; display: grid; gap: 0.4rem; }
legend { font-weight: 600; padding-inline: 0.3rem; }
.hint { font-size: 0.82rem; color: var(--muted); }
.field-error { font-size: 0.85rem; color: var(--bad); font-weight: 600; }
.field-error::before { content: "✕ "; }
.error-summary h2 { font-size: 1.05rem; }
.error-summary ul { display: grid; gap: 0.25rem; margin-block-start: 0.4rem; }
.error-summary a { display: inline-block; padding-block: 0.2rem; }
button, .button { display: inline-flex; align-items: center; justify-content: center; font: 600 0.9rem/1.2 var(--sans); padding: 0.55rem 0.95rem; border: 1px solid var(--edge); border-radius: 2px; background: var(--sheet); color: var(--ink); cursor: pointer; text-decoration: none; touch-action: manipulation; }
button.primary, .button.primary { background: var(--brand); color: var(--brand-ink); border-color: var(--brand); }
button.danger { color: var(--bad); border-color: var(--bad); }
button:active, .button:active { transform: scale(0.98); }
@media (hover: hover) and (pointer: fine) {
  button:hover, .button:hover { background: var(--shade); }
  button.primary:hover, .button.primary:hover { background: color-mix(in oklch, var(--brand), var(--brand-hover-mix) 15%); text-decoration: underline; text-decoration-thickness: 2px; }
  tbody tr:hover { background: var(--shade); }
}
.actions { display: flex; flex-wrap: wrap; gap: 0.6rem; align-items: center; }
.actions a:not(.button), .pager a, .shortcuts a { display: inline-flex; align-items: center; padding-block: 0.25rem; max-inline-size: 100%; }
.inline { display: inline; }
.filters, .upload { display: flex; flex-wrap: wrap; gap: 0.75rem 1rem; align-items: end; }
.shortcuts a { margin-inline-end: 0.75rem; }
.submit-bar { display: flex; flex-wrap: wrap; gap: 0.75rem; align-items: center; margin-block-start: 0.75rem; }
.pager { display: flex; flex-wrap: wrap; gap: 1rem; align-items: center; margin-block: 0.75rem; font-variant-numeric: tabular-nums; }

/* Order lines */
.form:has(.lines) { max-inline-size: 70rem; }
.line { display: grid; grid-template-columns: 11rem minmax(0, 1fr) 5rem 8rem 7rem; gap: 0.4rem; align-items: start; margin-block-end: 0.4rem; }
.line-head { font-size: 0.78rem; color: var(--muted); font-weight: 600; }
.new-book > :first-child { grid-column: 1 / -1; }
.new-book label { font-size: 0.75rem; }
.count-now input { max-inline-size: 7rem; }
.count-book { max-inline-size: 38rem; }
.new-book { display: grid; grid-template-columns: 7rem minmax(0, 10rem); gap: 0.4rem; margin-block-start: 0.35rem; }

/* Conditional fields: everything stays visible where :has() is missing */
.transport:not(:has(input[value="sftp"]:checked)) .sftp-fields { display: none; }
.sftp-fields { display: grid; gap: 0.9rem; margin-block-start: 0.9rem; }
.sftp-auth:has(input[name="credential_auth"][value="password"]:checked) .sftp-key-fields { display: none; }
.sftp-auth:has(input[name="credential_auth"][value="key"]:checked) .sftp-password-field { display: none; }
.sftp-auth-fields { display: grid; gap: 0.75rem; margin-block-start: 0.75rem; }
.folder-checks { list-style: none; padding: 0; margin-block-start: 0.4rem; display: grid; gap: 0.25rem; }
.folder-checks li { display: flex; flex-wrap: wrap; gap: 0.35rem 0.75rem; align-items: baseline; border: 0; padding: 0; }
.form:not(:has(input[name="export"][value="borealbooks"]:checked)) .export-fields { display: none; }
.export-fields { display: grid; gap: 0.9rem; }
.provider:has(input:checked) .pf { display: none; }
.provider:has(.k0:checked) .for-k0, .provider:has(.k1:checked) .for-k1, .provider:has(.k2:checked) .for-k2, .provider:has(.k3:checked) .for-k3,
.provider:has(.k4:checked) .for-k4, .provider:has(.k5:checked) .for-k5, .provider:has(.k6:checked) .for-k6, .provider:has(.k7:checked) .for-k7 { display: block; }
.kinds { display: flex; flex-wrap: wrap; gap: 0 1.5rem; }
.supplier { border-block-end: 1px solid var(--rule); padding-block: 0.7rem; display: grid; gap: 0.4rem; }
.supplier .row { padding-inline-start: 1.65rem; }

/* Wizard */
.steps p { font-size: 0.8rem; color: var(--muted); margin-block-end: 0.35rem; }
.steps ol { display: flex; flex-wrap: wrap; list-style: none; padding: 0; gap: 0.25rem 0; }
.steps li a { display: block; padding: 0.3rem 0.7rem; border-block-end: 3px solid var(--rule); color: var(--muted); text-decoration: none; font-size: 0.85rem; }
.steps li.done a { border-block-end-color: var(--ok); color: var(--ink); }
.steps a[aria-current] { border-block-end-color: var(--brand); color: var(--ink); font-weight: 700; background: var(--shade); }
.optional { font: 400 0.8rem var(--sans); color: var(--muted); }
.checklist li { grid-template-columns: 9rem minmax(0, 1fr) auto; }
.checklist li > span { max-inline-size: 100%; overflow-wrap: anywhere; }
.checklist a, .wizard a:not(.button) { display: inline-flex; align-items: center; padding-block: 0.25rem; }
.staff-manage { display: inline-flex; align-items: center; padding-block: 0.25rem; }

/* Wire inspector */
.inspector > * + * { margin-block-start: 0.75rem; }
.tree, .tree ul { list-style: none; }
.tree ul { padding-inline-start: 0.6rem; margin-inline-start: 0.4rem; border-inline-start: 1px solid var(--edge); }
.tree li { padding-block: 0.15rem; }
.segments { background: var(--sheet); border-block: 1.5px solid var(--ink); }
.seg { display: grid; grid-template-columns: 4.75rem minmax(0, 1fr); border-block-end: 1px solid var(--rule); scroll-margin-block-start: 1rem; }
.seg:target { background: var(--shade); }
.seg.env-seg { background: var(--shade); }
.seg-at { text-align: end; padding: 0.4rem 0.6rem; border-inline-end: 1px solid var(--rule); font: 0.8rem var(--mono); color: var(--muted); }
.seg-at small { font-size: 0.68rem; white-space: nowrap; }
.seg-body { padding: 0.35rem 0.6rem 0.45rem; }
.d1 .seg-body { padding-inline-start: 1.5rem; }
.d2 .seg-body { padding-inline-start: 2.4rem; }
.d3 .seg-body { padding-inline-start: 3.3rem; }
.d4 .seg-body, .d5 .seg-body, .d6 .seg-body { padding-inline-start: 4.2rem; }
.seg-name code { font-weight: 700; font-size: 0.95rem; }
.seg-name span { color: var(--muted); font-size: 0.85rem; margin-inline-start: 0.35rem; }
.elements { display: flex; flex-wrap: wrap; row-gap: 0.3rem; margin-block-start: 0.2rem; }
.elements > div { border-inline-start: 1px solid var(--edge); padding-inline: 0.4rem 0.75rem; max-inline-size: 100%; }
.elements dt { font: 0.68rem var(--mono); color: var(--muted); }
.elements dd { font: 0.85rem/1.35 var(--mono); white-space: pre-wrap; overflow-wrap: anywhere; min-height: 1.35em; }
.elements .blank { border-inline-start-style: dotted; padding-inline-end: 0.25rem; }
.findings { display: grid; gap: 0.3rem; margin-block-start: 0.4rem; }
.findings li { display: flex; flex-wrap: wrap; gap: 0.25rem 0.6rem; border-inline-start: 4px solid var(--warn); background: var(--paper); padding: 0.3rem 0.6rem; }
.findings li.error { border-inline-start-color: var(--bad); }
pre.raw { overflow: auto; max-block-size: 24rem; background: var(--sheet); border: 1px solid var(--rule); padding: 0.75rem; margin: 0; white-space: pre; }

/* Shipments */
.packs ul { list-style: none; padding-inline-start: 0.9rem; border-inline-start: 1px solid var(--edge); }
.pack { padding-block: 0.35rem; }
.pack.carton > .pack-head { border-block-end: 1px solid var(--rule); }
.sscc { font-size: 1rem; letter-spacing: 0.04em; overflow-wrap: anywhere; }
.items .qty { display: inline-block; min-width: 3rem; text-align: end; font-variant-numeric: tabular-nums; }

/* Friday Reorder */
.reorder-proxy-form { margin-block: 0; }
.reorder-bar { display: flex; flex-wrap: wrap; gap: 0.75rem 1rem; align-items: end; padding: 0.85rem 1rem; background: var(--sheet); border: 1px solid var(--rule); }
.reorder-bar .field.short input { max-inline-size: 6rem; font-variant-numeric: tabular-nums; }
.reorder-formula { flex: 1 1 100%; }
.reorder-supplier { padding-block-start: 0.5rem; }
.reorder-supplier-head { display: flex; flex-wrap: wrap; gap: 0.5rem 1rem; justify-content: space-between; align-items: baseline; margin-block-end: 0.5rem; }
.reorder-supplier-head h2 { margin-block-end: 0; overflow-wrap: anywhere; }
.reorder-warning-list { list-style: none; padding: 0; display: grid; gap: 0.4rem; }
.reorder-warning-list li { display: flex; flex-wrap: wrap; gap: 0.35rem 0.65rem; align-items: baseline; }
.reorder-title { min-inline-size: 14rem; overflow-wrap: anywhere; }
.reorder-title.is-skipped .reorder-book-name, .reorder-title.is-skipped .reorder-reason { color: var(--muted); }
.reorder-book-name { overflow-wrap: anywhere; }
.reorder-meta { font-size: 0.82rem; color: var(--muted); margin-block-start: 0.1rem; }
.reorder-reason { font-size: 0.875rem; margin-block-start: 0.25rem; }
.reorder-flags { list-style: none; padding: 0; display: flex; flex-wrap: wrap; gap: 0.25rem 0.75rem; margin-block-start: 0.3rem; }
.reorder-flags li .mark { white-space: normal; }
.reorder-qty { inline-size: 4.5rem; text-align: end; font-variant-numeric: tabular-nums; padding-block: 0.3rem; }
.reorder-small-btn { padding: 0.35rem 0.6rem; font-size: 0.82rem; white-space: nowrap; }
@media (min-width: 44.01rem) {
  .reorder-supplier table { table-layout: fixed; min-inline-size: 52rem; }
  .reorder-supplier th:nth-child(2), .reorder-supplier td:nth-child(2) { inline-size: 4.5rem; }
  .reorder-supplier th:nth-child(3), .reorder-supplier td:nth-child(3) { inline-size: 5.75rem; }
  .reorder-supplier th:nth-child(4), .reorder-supplier td:nth-child(4) { inline-size: 4.5rem; white-space: nowrap; }
  .reorder-supplier th:nth-child(5), .reorder-supplier td:nth-child(5) { inline-size: 6.25rem; }
  .reorder-supplier th:nth-child(6), .reorder-supplier td:nth-child(6) { inline-size: 7.25rem; }
  .reorder-supplier th:nth-child(7), .reorder-supplier td:nth-child(7) { inline-size: 8.25rem; }
}
.reorder-rule { margin-block-start: 0.35rem; }
.reorder-rule summary { font-size: 0.82rem; padding-block: 0.25rem; }
.reorder-rule-form { margin-block-start: 0.5rem; padding: 0.65rem 0.75rem; background: var(--paper); border: 1px solid var(--rule); display: grid; gap: 0.6rem; max-inline-size: 28rem; }
.reorder-rule-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 10rem), 1fr)); gap: 0.6rem; }
.reorder-footer { margin-block-start: 0.75rem; }
.reorder-missing-price { margin-block-end: 0.5rem; }
.reorder-assign-stack { display: grid; gap: 0.4rem; min-inline-size: 12rem; }
.reorder-assign { display: flex; flex-wrap: wrap; gap: 0.4rem; align-items: center; }
.reorder-assign select { flex: 1 1 8.5rem; min-inline-size: 0; }
.reorder-assign-actions { display: flex; flex-wrap: wrap; gap: 0.4rem; }
.reorder-add-rule { margin-block-start: 0.75rem; padding: 0.85rem 1rem; background: var(--sheet); border: 1px solid var(--rule); display: grid; gap: 0.75rem; }

/* Narrow screens */
@media (max-width: 60rem) {
  .app { display: block; }
  .rail { border-inline-end: 0; border-block-end: 3px double var(--rule); padding: 0.6rem 0.5rem; }
  .rail ul { display: flex; flex-wrap: wrap; }
  .rail a { padding: 0.5rem 0.55rem; border-inline-start: 0; border-block-end: 3px solid transparent; }
  .rail a[aria-current] { border-block-end-color: var(--brand); }
  .store { margin-block-end: 0.35rem; }
  .signout { margin-block-start: 0.35rem; }
}
@media (max-width: 60rem), (pointer: coarse) {
  .rail a { min-block-size: 44px; align-items: center; }
  .steps li a { display: inline-flex; align-items: center; gap: 0.35rem; min-block-size: 44px; }
  button, .button, input:not([type="checkbox"]):not([type="radio"]), select { min-block-size: 44px; }
  .check { min-block-size: 44px; padding-block: 0.6rem; align-items: start; }
  summary { padding-block: 0.65rem; min-block-size: 44px; }
  .reorder-rule summary { padding-block: 0.55rem; min-block-size: 44px; display: inline-flex; align-items: center; }
  .error-summary a { display: inline-flex; align-items: center; min-block-size: 44px; }
  .checklist a, .wizard a:not(.button), .staff-manage, .actions a:not(.button), .pager a, .shortcuts a { min-block-size: 44px; }
}
@media (max-width: 44rem) {
  .reorder-title { min-inline-size: 0; }
  .reorder-assign-stack { min-inline-size: 0; inline-size: 100%; }
  .reorder-qty { inline-size: 6rem; text-align: start; }
  table.reflow, table.reflow tbody, table.reflow tr, table.reflow td { display: block; width: 100%; }
  table.reflow thead { display: block; position: absolute; width: 1px; height: 1px; overflow: clip; clip-path: inset(50%); white-space: nowrap; }
  table.reflow tr { border-block-end: 1.5px solid var(--edge); padding-block: 0.35rem; }
  table.reflow td { display: grid; grid-template-columns: 7rem minmax(0, 1fr); gap: 0.25rem 0.75rem; border: 0; padding-block: 0.15rem; text-align: start; overflow-wrap: anywhere; justify-items: start; }
  table.reflow td .mark { white-space: normal; }
  table.reflow td::before { content: attr(data-label); color: var(--muted); font-size: 0.78rem; grid-row: span 3; }
  table.reflow td[data-label="Include"], table.reflow td[data-label="Manage"] { align-items: center; }
  table.reflow td > * { grid-column: 2; }
  table.reflow tr[class*="flag-"] > td:first-child { box-shadow: none; }
  table.reflow tr.flag-warn { box-shadow: inset 4px 0 var(--warn); }
  table.reflow tr.flag-bad { box-shadow: inset 4px 0 var(--bad); }
  table.reflow tr.flag-doubt { box-shadow: inset 4px 0 var(--doubt); }
  .queue li, .exceptions li, .timeline li, .checklist li { grid-template-columns: minmax(0, 1fr); justify-items: start; }
  .line { grid-template-columns: repeat(6, minmax(0, 1fr)); border-block-end: 1px solid var(--rule); padding-block-end: 0.6rem; }
  .line-head { display: none; }
  .new-book { grid-template-columns: minmax(0, 1fr); }
  .line .field { grid-column: span 2; align-self: stretch; }
  .line .isbn, .line .title { grid-column: 1 / -1; }
  .line label.compact { position: static; width: auto; height: auto; clip-path: none; white-space: normal; font-size: 0.75rem; line-height: 1.2; }
  .line .field:not(.isbn):not(.title) label.compact { min-block-size: 2.4em; display: flex; align-items: flex-end; }
  .seg { grid-template-columns: 4.25rem minmax(0, 1fr); }
  .seg-at { padding-inline: 0.3rem; }
  .d1 .seg-body, .d2 .seg-body { padding-inline-start: 0.6rem; }
  .d3 .seg-body, .d4 .seg-body, .d5 .seg-body, .d6 .seg-body { padding-inline-start: 1rem; }
  .supplier .row { padding-inline-start: 0; }
}
@media (max-width: 28rem) {
  .line .basis { grid-column: span 4; }
  .line .price { grid-column: 1 / -1; }
}
@media (prefers-reduced-motion: no-preference) {
  button, .button { transition: transform 120ms ease-out; }
}
`;

/** The store's accent, appended to app.css. Anything but a hex colour is ignored, so it cannot inject CSS. */
export function brandCss(accent: string): string {
  const match = /^#([0-9a-f]{6})$/i.exec(accent);
  if (!match) return "";
  const [r, g, b] = [0, 2, 4].map((i) => {
    const c = parseInt(match[1]!.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  // Whichever of black and white reads better on the accent; hover shifts away from ink to preserve contrast.
  const ink = 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.179 ? "black" : "white";
  const hoverMix = ink === "black" ? "white" : "black";
  return `\n:root { --brand: #${match[1]!.toLowerCase()}; --brand-ink: ${ink}; --brand-hover-mix: ${hoverMix}; }\n`;
}
