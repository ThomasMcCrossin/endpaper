import { html, raw, url, type Child, type SafeHtml } from "./html.ts";
import { environmentName } from "./format.ts";
import { ROLES, type Environment, type Role } from "./models.ts";

export interface Shell {
  store_name: string;
  path: string;
  published: boolean;
  /** Who is signed in. Pages leave out what their role cannot do; the worker still checks every request. */
  actor: { name: string; role: Role };
  attention_count: number;
  notice?: { kind: "ok" | "error"; text: string };
}

export interface FormState {
  values: Record<string, string>;
  errors: Record<string, string>;
  message?: string;
  /** What was done to the form before it was shown again. Nothing has been saved. */
  notes?: string[];
}

export const emptyForm = (): FormState => ({ values: {}, errors: {} });

// --- Page frame --------------------------------------------------------------------------------

/** True when the person signed in has at least this role. */
export const canSee = (shell: Shell, role: Role): boolean => ROLES.indexOf(shell.actor.role) <= ROLES.indexOf(role);

// The third entry is the least role that is shown the link.
const NAV: [string, string, Role?][] = [
  ["/admin/edi", "Overview"],
  ["/admin/edi/reorder", "Friday Reorder"],
  ["/admin/edi/orders", "Orders"],
  ["/admin/edi/outbound", "Sent"],
  ["/admin/edi/inbound", "Received"],
  ["/admin/edi/shipments", "Shipments"],
  ["/admin/edi/invoices", "Invoices"],
  ["/admin/receiving", "Receive stock"],
  ["/admin/edi/partners", "Suppliers", "owner"],
  ["/pos/", "Till"],
  ["/admin/my-pin", "Your PIN"],
  ["/admin/shop/orders", "Online orders"],
  ["/admin/books", "Books", "owner"],
  ["/admin/staff", "Staff", "owner"],
  ["/admin/backups", "Backups", "owner"],
  ["/admin/setup/profile", "Store setup", "owner"],
];

function currentNav(path: string): string {
  const clean = path.split("?")[0]!;
  if (clean.startsWith("/admin/setup")) return "/admin/setup/profile";
  if (clean.startsWith("/admin/edi/files")) return "/admin/edi/inbound";
  return NAV.slice(1).find(([href]) => clean === href || clean.startsWith(`${href}/`))?.[0] ?? "/admin/edi";
}

export function documentFrame(title: string, body: SafeHtml, bodyClass = "", lang = "en-CA"): string {
  return String(html`<!doctype html>
<html lang="${lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${title}</title>
<link rel="stylesheet" href="/admin/app.css">
<script src="/admin/app.js" defer></script>
</head>
<body class="${bodyClass}">
${body}
</body>
</html>`);
}

export function layout(shell: Shell, title: string, body: Child): string {
  const current = currentNav(shell.path);
  return documentFrame(
    `${title} · ${shell.store_name}`,
    html`<a class="skip" href="#main">Skip to content</a>
<div class="app">
<header class="rail">
<p class="store">${shell.store_name}</p>
<nav aria-label="Main"><ul>${NAV.filter(([, , role]) => !role || canSee(shell, role)).map(
      ([href, label]) => html`<li><a href="${href}"${href === current ? raw(' aria-current="page"') : ""}>${label}${
        href === "/admin/edi" && shell.attention_count > 0
          ? html` <span class="count">${shell.attention_count}<span class="sr"> need you</span></span>`
          : ""
      }</a></li>`,
    )}</ul></nav>
<form method="post" action="/admin/logout" class="signout"><p class="muted">${shell.actor.name}</p><button>Sign out</button></form>
</header>
<main id="main" tabindex="-1">
${shell.published || !canSee(shell, "owner") ? "" : html`<p class="banner">Your online store is not published yet. <a href="/admin/setup/publish">Finish store setup</a></p>`}
${shell.notice ? html`<p class="notice ${shell.notice.kind === "ok" ? "ok" : "bad"}" role="${shell.notice.kind === "ok" ? "status" : "alert"}">${shell.notice.kind === "ok" ? "Done: " : "Problem: "}${shell.notice.text}</p>` : ""}
${body}
</main>
</div>`,
  );
}

export const pageHead = (title: Child, sub?: Child, actions?: Child): SafeHtml =>
  html`<div class="page-head"><div><h1>${title}</h1>${sub ? html`<p class="sub">${sub}</p>` : ""}</div>${actions ? html`<div class="actions">${actions}</div>` : ""}</div>`;

export const section = (title: Child, body: Child, id?: string): SafeHtml =>
  html`<section${id ? html` id="${id}"` : ""}><h2>${title}</h2>${body}</section>`;

export const emptyState = (title: string, next: Child): SafeHtml => html`<div class="empty"><p class="empty-title">${title}</p><p>${next}</p></div>`;

export const facts = (rows: [string, Child][]): SafeHtml =>
  html`<dl class="facts">${rows.map(([term, value]) => html`<div><dt>${term}</dt><dd>${value}</dd></div>`)}</dl>`;

// --- Status marks ------------------------------------------------------------------------------

export type Tone = "ok" | "warn" | "bad" | "doubt" | "wait" | "off";

// A shape per tone so colour is never the only difference.
const GLYPHS: Record<Tone, string> = { ok: "✓", warn: "!", bad: "✕", doubt: "?", wait: "⋯", off: "–" };

export const mark = (tone: Tone, label: string): SafeHtml =>
  html`<span class="mark ${tone}"><span class="glyph" aria-hidden="true">${GLYPHS[tone]}</span>${label}</span>`;

export const environmentMark = (environment: Environment): SafeHtml =>
  html`<span class="env ${environment}">${environmentName(environment)}</span>`;

// --- Tables ------------------------------------------------------------------------------------

export interface Column {
  label: string;
  numeric?: boolean;
}
export interface Row {
  cells: Child[];
  flag?: Tone | undefined;
}

/** `reflow` stacks rows into labelled blocks on a phone; otherwise the table scrolls in its own box. */
export function table(caption: string, columns: Column[], rows: Row[], reflow = true): SafeHtml {
  return html`<div class="table-box" role="region" aria-label="${caption}" tabindex="0"><table class="${reflow ? "reflow" : "scroll"}">
<caption class="sr">${caption}</caption>
<thead><tr>${columns.map((c) => html`<th scope="col" class="${c.numeric ? "num" : ""}">${c.label}</th>`)}</tr></thead>
<tbody>${rows.map(
    (row) => html`<tr class="${row.flag ? `flag-${row.flag}` : ""}">${row.cells.map(
      (cell, i) => html`<td data-label="${columns[i]?.label ?? ""}" class="${columns[i]?.numeric ? "num" : ""}">${cell}</td>`,
    )}</tr>`,
  )}</tbody>
</table></div>`;
}

export function pager(basePath: string, nextCursor: string | null, query: Record<string, string> = {}): SafeHtml | null {
  if (nextCursor === null) return null;
  const search = Object.entries({ ...query, cursor: nextCursor }).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&");
  return html`<p class="pager"><a href="${basePath}?${search}">Next page</a></p>`;
}

// --- Actions -----------------------------------------------------------------------------------

export interface ButtonOptions {
  tone?: "primary" | "danger";
  hidden?: Record<string, string>;
}

/** Every change is its own POST form, so it works without script. */
export function action(target: string, label: string, options: ButtonOptions = {}): SafeHtml {
  return html`<form method="post" action="${target}" class="inline">${Object.entries(options.hidden ?? {}).map(
    ([name, value]) => html`<input type="hidden" name="${name}" value="${value}">`,
  )}<button class="${options.tone ?? ""}">${label}</button></form>`;
}

export const linkButton = (href: string, label: string, primary = false): SafeHtml =>
  html`<a class="button ${primary ? "primary" : ""}" href="${href}">${label}</a>`;

export const orderLink = (id: string, label: string): SafeHtml => html`<a href="${url`/admin/edi/orders/${id}`}">${label}</a>`;

// --- Fields ------------------------------------------------------------------------------------

const cleanId = (value: string): string => value.replace(/[^A-Za-z0-9_-]/g, "-");

export const fieldId = (name: string, prefix?: string): string =>
  prefix ? `f-${cleanId(prefix)}-${cleanId(name)}` : `f-${cleanId(name)}`;

export interface FieldOptions {
  value?: string;
  hint?: Child;
  type?: string;
  required?: boolean;
  autocomplete?: string;
  inputmode?: string;
  /** Extra class on the wrapper. */
  wrap?: string;
  /** Visually hide the label, for cells in a line-item grid. */
  compact?: boolean;
  /** Keeps field ids unique when several forms on a page share a field name. */
  idPrefix?: string;
}

function describe(form: FormState, name: string, hint: Child, idPrefix?: string): { attrs: SafeHtml; after: SafeHtml } {
  const id = fieldId(name, idPrefix);
  const error = form.errors[name];
  const ids = [hint ? `${id}-hint` : "", error ? `${id}-error` : ""].filter(Boolean).join(" ");
  return {
    attrs: html`${ids ? html` aria-describedby="${ids}"` : ""}${error ? raw(' aria-invalid="true"') : ""}`,
    after: html`${hint ? html`<p class="hint" id="${id}-hint">${hint}</p>` : ""}${error ? html`<p class="field-error" id="${id}-error">${error}</p>` : ""}`,
  };
}

const labelFor = (name: string, label: string, compact?: boolean, idPrefix?: string): SafeHtml =>
  html`<label for="${fieldId(name, idPrefix)}" class="${compact ? "compact" : ""}">${label}</label>`;

export function textField(form: FormState, name: string, label: string, options: FieldOptions = {}): SafeHtml {
  const type = options.type ?? "text";
  // Secrets are never written back into a page.
  const value = type === "password" ? "" : (form.values[name] ?? options.value ?? "");
  const id = fieldId(name, options.idPrefix);
  const { attrs, after } = describe(form, name, options.hint, options.idPrefix);
  return html`<div class="field ${options.wrap ?? ""}">${labelFor(name, label, options.compact, options.idPrefix)}<input id="${id}" name="${name}" type="${type}" value="${value}" autocomplete="${options.autocomplete ?? (type === "password" ? "new-password" : "off")}"${
    options.inputmode ? html` inputmode="${options.inputmode}"` : ""
  }${options.required ? raw(" required") : ""}${attrs}>${after}</div>`;
}

export function textArea(form: FormState, name: string, label: string, options: { hint?: Child; rows?: number; secret?: boolean; idPrefix?: string } = {}): SafeHtml {
  const id = fieldId(name, options.idPrefix);
  const { attrs, after } = describe(form, name, options.hint, options.idPrefix);
  // Secrets are never written back into a page.
  const value = options.secret ? "" : (form.values[name] ?? "");
  // A browser drops the first newline inside a textarea, so one is added for it to drop.
  return html`<div class="field">${labelFor(name, label, false, options.idPrefix)}<textarea id="${id}" name="${name}" rows="${options.rows ?? 5}" autocomplete="off" spellcheck="false"${attrs}>
${value}</textarea>${after}</div>`;
}

export function selectField(form: FormState, name: string, label: string, choices: [string, string][], options: FieldOptions = {}): SafeHtml {
  const value = form.values[name] ?? options.value ?? "";
  const id = fieldId(name, options.idPrefix);
  const { attrs, after } = describe(form, name, options.hint, options.idPrefix);
  return html`<div class="field ${options.wrap ?? ""}">${labelFor(name, label, options.compact, options.idPrefix)}<select id="${id}" name="${name}"${attrs}>${choices.map(
    ([v, text]) => html`<option value="${v}"${v === value ? raw(" selected") : ""}>${text}</option>`,
  )}</select>${after}</div>`;
}

export function checkbox(name: string, label: Child, checked: boolean, value = "true", extra: SafeHtml | "" = ""): SafeHtml {
  return html`<label class="check"><input type="checkbox" name="${name}" value="${value}"${checked ? raw(" checked") : ""}${extra}><span>${label}</span></label>`;
}

export function fieldset(form: FormState, name: string, legend: string, body: Child, hint?: Child, className = ""): SafeHtml {
  const { attrs, after } = describe(form, name, hint);
  return html`<fieldset id="${fieldId(name)}" class="${className}" tabindex="-1"${attrs}><legend>${legend}</legend>${after}${body}</fieldset>`;
}

export function radios(form: FormState, name: string, legend: string, choices: [string, string, string?][], selected: string, className = ""): SafeHtml {
  const value = form.values[name] ?? selected;
  return fieldset(
    form,
    name,
    legend,
    choices.map(
      ([v, label, help]) => html`<label class="check"><input type="radio" name="${name}" value="${v}"${v === value ? raw(" checked") : ""}><span>${label}${help ? html`<small>${help}</small>` : ""}</span></label>`,
    ),
    undefined,
    className,
  );
}

/** Wraps a form with its error summary; summary entries link to the fields actually on the page. */
export function formBlock(form: FormState, target: string, body: Child, options: { guard?: boolean; unsaved?: boolean; multipart?: boolean; className?: string; validate?: boolean; idPrefix?: string } = {}): SafeHtml {
  const content = html`${body}`;
  const markup = content.toString();
  const errors = Object.entries(form.errors);
  const summary = errors.length || form.message
    ? html`<div class="error-summary" role="alert" tabindex="-1" data-focus><h2>${form.message ?? "Please fix the following"}</h2>${
        errors.length
          ? html`<ul>${errors.map(([name, text]) => {
              const id = fieldId(name, options.idPrefix);
              return markup.includes(`id="${id}"`) ? html`<li><a href="#${id}">${text}</a></li>` : html`<li>${text}</li>`;
            })}</ul>`
          : ""
      }</div>`
    : "";
  return html`<form method="post" action="${target}" class="${options.className ?? "form"}"${options.validate ? "" : raw(" novalidate")}${options.multipart ? raw(' enctype="multipart/form-data"') : ""}${options.guard ? raw(" data-guard") : ""}${options.unsaved ? raw(" data-unsaved") : ""}>${summary}${content}</form>`;
}
