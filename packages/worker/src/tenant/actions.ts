// Every change to the control plane, once. The JSON API and the admin forms both call these.
import { x12ToCents } from "@endpaper/edi";
import { requireRole } from "../auth.ts";
import { fileJournal } from "../books/filing.ts";
import { saveWebhook, sendNotice, webhookUrl } from "../books/notice.ts";
import { applyImport } from "../catalogue/import.ts";
import { setTaxClass } from "../catalogue/items.ts";
import type { TenantContext } from "../context.ts";
import { AppError } from "../errors.ts";
import { createStaff, resetStaffKey, setStaffActive, setStaffPermissions, updateStaff } from "../staff.ts";
import { setApprovalSettings } from "../approvals.ts";
import { makePin, removeTill, resetPin, setPinByOwner, setTillSettings, tillsView } from "../till.ts";
import { formRows, type FormTree, type Params } from "../http.ts";
import { closeOrderShort, reopenOrderShort } from "../edi/close-short.ts";
import { getSendHold, placeSendHold, releaseRestoreHold, releaseSendHold } from "../edi/holds.ts";
import { applyHeld, dismissFile, dismissTransaction, pollPartner, reprocessFile, waiveObligation } from "../edi/inbound.ts";
import { type PreparedForm, prepareOrderForm, previewOrder } from "../edi/order-entry.ts";
import { createOrderOnce, deleteOrder, reopenRejected, updateOrder } from "../edi/orders.ts";
import { cancelOutbound, flushOutbound, freezeOrders, getOutbound, markDelivered, queueAck, releaseOutbound, resolveUnknown, retryOutbound } from "../edi/outbound.ts";
import { activatePartner, confirmFingerprint, confirmSan, createPartner, directory, getPartner, pausePartner, updatePartner } from "../edi/partners.ts";
import { createReorderDrafts, setReorderRule, startReorderRun, updateReorderRunLines } from "../edi/reorder.ts";
import { testPartnerConnection } from "../edi/transports.ts";
import { receiveCount, voidReceipt } from "../receiving.ts";
import { publish, saveStep, unpublish } from "../setup/steps.ts";
import { emailConfigured } from "../notifications/deliver.ts";
import { dismissOrderEmail, retryOrderEmail } from "../notifications/order-emails.ts";
import { closeShopOrder, getShopOrder, markShopOrderReady } from "../shop/orders.ts";
import { EXTRA_ROWS_FROM, partnerFormPage, type Role, SETUP_STEPS, type SetupStep, type Shell, staffKeyPage, staffPinPage, type StaffWithKey, PERMISSIONS } from "@endpaper/admin";

export interface Outcome {
  /** What the API returns. */
  result: unknown;
  /** Admin page to show next, and what to tell the person there. */
  next: string;
  notice: string;
  /** The API's status, when not 200. */
  status?: number;
  /** Shown in place of `next`, for something that may be seen only once. */
  page?: (shell: Shell) => string;
}
type Input = Record<string, unknown>;
export interface Action {
  path: string;
  /** The least role that may do this. Left out, only the owner may, so a new action is never open by accident. */
  access?: Role;
  run(ctx: TenantContext, params: Params, input: Input): Promise<Outcome> | Outcome;
  /** Work on an admin form before it is read, saving nothing. */
  prepare?: (ctx: TenantContext, values: Record<string, string>) => PreparedForm;
  /** Turn form fields into the JSON the API takes. Without one the form's fields are the input. */
  form?: (tree: FormTree, params: Params) => Input;
  /** Where a 409 leads, when showing the same form again could never help. */
  onConflict?: string;
  /** Put errors about the input back on the form fields they came from. */
  formErrors?: (tree: FormTree, fields: Record<string, string>, params: Params) => Record<string, string>;
}

const done = (result: unknown, next: string, notice: string): Outcome => ({ result: result ?? { ok: true }, next, notice });
const plural = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many}`;
const text = (value: unknown): string => (typeof value === "string" ? value : "");
const list = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : typeof value === "string" ? [value] : []);
const isOn = (value: unknown): boolean => value === "on" || value === "true" || value === "1" || value === "yes";
/** A ticked box on a form. The API's own values are left for the action to check. */
const notReceived = (input: { confirm_not_received?: unknown }): Input =>
  input.confirm_not_received === undefined ? {} : { confirm_not_received: typeof input.confirm_not_received === "string" ? isOn(input.confirm_not_received) : input.confirm_not_received };
const number = (value: unknown): unknown => (typeof value === "string" && /^\d{1,12}$/.test(value) ? Number(value) : value);

/** Send what a person just released, so the page they land on shows the result and not "queued". */
async function sendNow(ctx: TenantContext): Promise<string> {
  const hold = getSendHold(ctx);
  if (hold) return "Sending is on hold, so it will go when the hold is released.";
  const { sent, retried, failed, unknown } = await flushOutbound(ctx);
  const parts = [
    sent ? `${plural(sent, "file", "files")} sent.` : "",
    retried ? `${plural(retried, "file", "files")} could not be sent and will be tried again.` : "",
    failed ? `${plural(failed, "file", "files")} failed.` : "",
    unknown ? `${plural(unknown, "file", "files")} may or may not have arrived. Check with the supplier.` : "",
  ].filter(Boolean);
  return parts.join(" ") || "Nothing was due to be sent.";
}

function parseOptionalCents(raw: unknown): unknown {
  const s = text(raw).trim();
  if (!s) return null;
  const cents = x12ToCents(plainPrice(s));
  // Pass unreadable text through so Zod rejects with 422 instead of clearing an existing minimum.
  return cents === null ? s : cents;
}

/** Show a credential problem beside whichever sign-in field the owner was using. */
const partnerErrors = (tree: FormTree, fields: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(fields).map(([name, message]) => [
    name === "min_order_cents" ? "min_order" : name === "credential" && tree.credential_auth === "key" ? "credential_key" : name,
    message,
  ]));

export function partnerInput(tree: FormTree): Input {
  const transport = typeof tree.transport === "object" && !Array.isArray(tree.transport) ? tree.transport : {};
  const { distributor_id, mailbox_id, qualifier } = tree;
  const authMode = text(tree.credential_auth);
  const rawKey = text(tree.credential_key).replace(/\r\n/g, "\n").trim();
  const rawPassword = text(tree.credential);
  const credential = authMode === "key" ? rawKey : (rawPassword || rawKey);
  const passphrase = text(tree.credential_passphrase);
  return {
    name: text(tree.name), san: text(tree.san).replaceAll("-", "").toUpperCase(), environment: tree.environment,
    ...(distributor_id ? { distributor_id } : {}),
    ...(credential ? { credential } : {}),
    ...(credential && authMode === "key" ? { credential_auth: authMode } : {}),
    ...(passphrase ? { credential_passphrase: passphrase } : {}),
    ...(mailbox_id ? { mailbox_id } : {}), ...(qualifier ? { qualifier } : {}),
    transport: transport.kind === "sftp"
      ? {
          ...transport,
          port: number(transport.port ?? "22"),
          known_host_fingerprint: text(transport.known_host_fingerprint),
          allow_legacy_ciphers: isOn(transport.allow_legacy_ciphers),
        }
      : { kind: transport.kind },
    supports_multi_st: isOn(tree.supports_multi_st), auto_997: isOn(tree.auto_997), documents: list(tree.documents),
    ...(tree.max_po_length ? { max_po_length: number(tree.max_po_length) } : {}),
    poll_minutes: tree.poll_minutes ? number(tree.poll_minutes) : null,
    min_order_cents: parseOptionalCents(tree.min_order),
  };
}

/** The service numbers only the rows that were filled in. Turn its row numbers back into the form's. */
function onFormRows(group: string, rows: { index: string }[], fields: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(fields).map(([name, message]) => {
    const [head, at, ...rest] = name.split(".");
    const row = head === group && at !== undefined ? rows[Number(at)] : undefined;
    return [row ? [group, row.index, ...rest].join(".") : name, message];
  }));
}

// A row with nothing but its preset price basis was left empty.
const filledLines = (tree: FormTree) => formRows(tree.lines).filter(({ row }) => row.isbn13 || row.qty || row.unit_price || row.description);

const orderErrors = (tree: FormTree, fields: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(onFormRows("lines", filledLines(tree), fields)).map(([name, message]) => [name.replace(/\.unit_price_cents$/, ".unit_price"), message]));

/** `$1,234.50`. A comma anywhere else, as in `24,95`, is refused below: guessing would misprice an order. */
const plainPrice = (typed: string): string => {
  const price = typed.replace(/^\$\s*/, "");
  return /^\d{1,3}(,\d{3})+(\.\d*)?$/.test(price) ? price.replaceAll(",", "") : price;
};

export function orderInput(tree: FormTree): Input {
  const { lines: _lines, paste: _paste, step: _step, ...header } = tree;
  return {
    ...header,
    // Left blank, these are cleared. Without a value here an edit would keep the old one.
    promo_code: text(tree.promo_code) || null, cancel_after: text(tree.cancel_after) || null,
    lines: filledLines(tree).map(({ row }) => ({
      isbn13: text(row.isbn13), description: text(row.description), qty: number(row.qty), price_basis: row.price_basis,
      unit_price_cents: x12ToCents(plainPrice(text(row.unit_price))),
    })),
  };
}

// A listed book with no count, or a count of 0, was not in the box. A book typed in without one is a mistake.
const countedLines = (tree: FormTree) => formRows(tree.lines).filter(({ index, row }) =>
  (row.quantity ? row.quantity !== "0" : (!tree.order_id || Number(index) >= EXTRA_ROWS_FROM) && (row.isbn13 || row.title || row.price)));

export function countInput(tree: FormTree): Input {
  const { command_id, order_id, reference } = tree;
  return {
    command_id, ...(order_id ? { order_id } : {}), ...(reference ? { reference } : {}),
    lines: countedLines(tree).map(({ row }) => ({
      isbn13: text(row.isbn13), quantity: number(row.quantity),
      ...(row.title ? { title: row.title } : {}),
      // An unreadable price becomes null, which is refused: dropping it would use another price.
      ...(row.price ? { price_cents: x12ToCents(plainPrice(text(row.price))) } : {}),
      ...(row.tax_class ? { tax_class: row.tax_class } : {}),
    })),
  };
}

const countErrors = (tree: FormTree, fields: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(onFormRows("lines", countedLines(tree), fields)).map(([name, message]) => [name.replace(/\.price_cents$/, ".price"), message]));

const chosenSuppliers = (tree: FormTree) => formRows(tree.partners).filter(({ row }) => isOn(row.selected) || (!row.distributor_id && row.name));

/** The till boxes: one left unticked is not sent. */
const tillSettingsInput = (tree: FormTree): Input => ({
  pins: isOn(tree.pins), pin_length: Number(tree.pin_length), lock_minutes: Number(tree.lock_minutes), confirm_new_pins: isOn(tree.confirm_new_pins),
});

export function setupInput(step: SetupStep, tree: FormTree): Input {
  if (step === "tax") {
    // The radios send text. Anything else is left for the service to refuse.
    const chosen = tree.gst_hst_registered;
    return { ...tree, ...(chosen === "true" || chosen === "false" ? { gst_hst_registered: chosen === "true" } : {}), confirmed: isOn(tree.confirmed) };
  }
  if (step === "pins") return { ...tillSettingsInput(tree), pin: tree.pin };
  if (step === "suppliers") {
    return { partners: chosenSuppliers(tree).map(({ row }) => {
      const { selected: _selected, ...partner } = row;
      return { ...partner, san: text(partner.san).replaceAll("-", "").toUpperCase() };
    }) };
  }
  return tree;
}

function setupStep(params: Params): SetupStep {
  const step = SETUP_STEPS.find((name) => name === params.step);
  if (!step) throw new AppError(404, "not_found", "That setup step does not exist.");
  return step;
}

/** The key is on this one page and in no cookie, address or log. */
const withKey = (made: StaffWithKey, status: number): Outcome =>
  ({ ...done(made, `/admin/staff/${made.staff.id}`, `${made.staff.name} has a new sign-in key.`), status, page: (shell) => staffKeyPage(shell, made) });

function closeShortInput(tree: FormTree): Input {
  const lineIsbn = text(tree.line_isbn).trim();
  const qty = text(tree.quantity).trim();
  if (!lineIsbn && qty) {
    throw new AppError(422, "invalid", "Choose a specific title to close a partial number of copies, or leave Copies blank to close all remaining open copies.", {
      quantity: "Choose a single title first, or leave Copies blank.",
    });
  }
  return {
    command_id: tree.command_id,
    reason: tree.reason,
    ...(text(tree.note).trim() ? { note: text(tree.note) } : {}),
    ...(tree.mode ? { mode: tree.mode } : {}),
    ...(lineIsbn ? { lines: [{ isbn13: lineIsbn, ...(qty ? { quantity: number(qty) } : {}) }] } : {}),
  };
}

function reopenShortInput(tree: FormTree): Input {
  const lineIsbn = text(tree.line_isbn).trim();
  const qty = text(tree.quantity).trim();
  if (!lineIsbn && qty) {
    throw new AppError(422, "invalid", "Choose a specific title to reopen a partial number of copies, or leave Copies blank to reopen all closed copies.", {
      quantity: "Choose a single title first, or leave Copies blank.",
    });
  }
  return {
    command_id: tree.command_id,
    ...(text(tree.note).trim() ? { note: text(tree.note) } : {}),
    ...(lineIsbn ? { lines: [{ isbn13: lineIsbn, ...(qty ? { quantity: number(qty) } : {}) }] } : {}),
  };
}

function reorderQuantities(tree: FormTree): Record<string, unknown> | undefined {
  const raw = tree.qty && typeof tree.qty === "object" && !Array.isArray(tree.qty) ? tree.qty : {};
  const present = tree.present && typeof tree.present === "object" && !Array.isArray(tree.present) ? tree.present : {};
  const keys = new Set([...Object.keys(present), ...Object.keys(raw)]);
  if (!keys.size) return undefined;
  const out: Record<string, unknown> = {};
  for (const isbn of keys) {
    // A cleared input is omitted by formTree; when `present.<isbn>` is set, blank means 0 copies.
    out[isbn] = Object.hasOwn(raw, isbn) ? number(raw[isbn]) : 0;
  }
  return out;
}

function reorderStartInput(tree: FormTree): Input {
  const quantities = reorderQuantities(tree);
  const submitAction = text(tree.submit_action);
  const partnerId = text(tree.partner_id);
  const draftPartner = submitAction.startsWith("draft:")
    ? submitAction.slice("draft:".length)
    : submitAction === "draft" && partnerId
      ? partnerId
      : "";
  const draftAll = submitAction === "draft_all" || isOn(tree.draft_all);
  return {
    ...(text(tree.command_id) ? { command_id: text(tree.command_id) } : {}),
    ...(tree.lookback_weeks !== undefined ? { lookback_weeks: number(tree.lookback_weeks) } : {}),
    ...(tree.cover_weeks !== undefined ? { cover_weeks: number(tree.cover_weeks) } : {}),
    ...(quantities ? { quantities } : {}),
    ...(text(tree.skip_isbn) ? { skip_isbn: text(tree.skip_isbn) } : {}),
    ...(draftPartner ? { draft_partner_id: draftPartner } : {}),
    ...(draftAll ? { draft_all: true } : {}),
    ...(tree.confirm_unsent_overlap !== undefined ? { confirm_unsent_overlap: list(tree.confirm_unsent_overlap) } : {}),
  };
}

function reorderLinesInput(tree: FormTree): Input {
  const quantities = reorderQuantities(tree);
  const skip = text(tree.skip_isbn);
  const unskip = text(tree.unskip_isbn);
  const assignIsbn = text(tree.assign_isbn);
  const assignPartner = text(tree.assign_partner_id);
  if (assignIsbn && !assignPartner) {
    throw new AppError(422, "invalid", "Choose a supplier.", { assign_partner_id: "Choose a supplier." });
  }
  return {
    ...(quantities ? { quantities } : {}),
    ...(skip ? { skip: [skip] } : {}),
    ...(unskip ? { unskip: [unskip] } : {}),
    ...(assignIsbn && assignPartner ? { assign: { isbn13: assignIsbn, partner_id: assignPartner, remember: true } } : {}),
  };
}

function reorderDraftsInput(tree: FormTree): Input {
  const quantities = reorderQuantities(tree);
  return {
    ...(text(tree.partner_id) ? { partner_id: text(tree.partner_id) } : {}),
    ...(quantities ? { quantities } : {}),
    ...(tree.confirm_unsent_overlap !== undefined ? { confirm_unsent_overlap: list(tree.confirm_unsent_overlap) } : {}),
  };
}

function reorderRuleInput(tree: FormTree): Input {
  const mode = text(tree.mode);
  const isbn13 = text(tree.isbn13);
  const runId = text(tree.run_id);
  const base = { isbn13, ...(runId ? { run_id: runId } : {}) };
  if (mode === "clear_all") return { ...base, never_suggest: false, min_stock: null, partner_id: null };
  if (mode === "never_suggest") return { ...base, never_suggest: true, min_stock: null };
  if (mode === "clear_min") return { ...base, min_stock: null };
  if (mode === "assign") {
    const partnerId = text(tree.partner_id);
    if (!partnerId) throw new AppError(422, "invalid", "Choose a supplier.", { partner_id: "Choose a supplier." });
    return { ...base, partner_id: partnerId };
  }
  const minRaw = text(tree.min_stock);
  const partnerId = text(tree.partner_id);
  return {
    ...base,
    never_suggest: false,
    min_stock: minRaw ? number(minRaw) : null,
    partner_id: partnerId || null,
  };
}

const lastNumbers = (tree: FormTree): Input => ({
  last_control_numbers: Object.fromEntries(Object.entries(typeof tree.last_control === "object" && !Array.isArray(tree.last_control) ? tree.last_control : {})
    .map(([id, value]) => [id, number(value)])),
});
async function sendAgain(ctx: TenantContext): Promise<Outcome> {
  const notice = await sendNow(ctx);
  return done({ hold: null, message: notice }, "/admin/edi", `The hold is released. ${notice}`);
}

export const ACTIONS: readonly Action[] = [
  { path: "/edi/flush", access: "manager", run: async (ctx) => { const notice = await sendNow(ctx); return done({ message: notice }, "/admin/edi", notice); } },
  {
    path: "/edi/hold", access: "associate", run: (ctx, _params, input) => {
      // A mistyped "restore" must not become an ordinary hold, whose release asks for no control numbers.
      const given = input.reason ?? "";
      const reason = typeof given === "string" && !given.trim() ? "operator" : given;
      if (reason !== "operator" && reason !== "restore") {
        const message = 'Use "restore" after putting data back, or "operator" (or leave it out) for any other stop.';
        throw new AppError(422, "invalid", message, { reason: message });
      }
      // Only the owner can release this one, so only the owner places it.
      if (reason === "restore") requireRole(ctx, "owner");
      placeSendHold(ctx, { reason, note: text(input.note) });
      return done(getSendHold(ctx), "/admin/edi", "Sending is on hold.");
    },
  },
  { path: "/edi/hold/release", access: "manager", form: lastNumbers, run: (ctx, _params, input) => { releaseSendHold(ctx, input); return sendAgain(ctx); } },
  { path: "/edi/restore-hold/release", form: lastNumbers, run: (ctx, _params, input) => { releaseRestoreHold(ctx, input); return sendAgain(ctx); } },

  { path: "/staff", run: async (ctx, _params, input) => withKey(await createStaff(ctx, input), 201) },
  { path: "/staff/:id", run: (ctx, { id }, input) => done(updateStaff(ctx, id!, input), `/admin/staff/${id}`, "Saved.") },
  { path: "/staff/:id/reset-key", run: async (ctx, { id }) => withKey(await resetStaffKey(ctx, id!), 200) },
  { path: "/staff/:id/deactivate", run: async (ctx, { id }) => { const saved = await setStaffActive(ctx, id!, false); return done(saved, `/admin/staff/${id}`, `${saved.name} is signed out and can no longer sign in.`); } },
  { path: "/staff/:id/activate", run: async (ctx, { id }) => { const saved = await setStaffActive(ctx, id!, true); return done(saved, `/admin/staff/${id}`, `${saved.name} is active again. Issue a new key so they can sign in.${tillsView(ctx).has_pin.includes(id!) ? "" : " They have no till PIN."}`); } },

  { path: "/tills/:id/remove", run: (ctx, { id }) => done(removeTill(ctx, id!), "/admin/staff", "That computer is no longer a till.") },
  { path: "/till-settings", form: tillSettingsInput, run: (ctx, _params, input) => done(setTillSettings(ctx, input), "/admin/staff", "Saved.") },
  { path: "/staff/:id/pin", run: async (ctx, { id }, input) => done(await setPinByOwner(ctx, id!, input), "/admin/staff", "The PIN is set.") },
  { path: "/staff/:id/pin/make", run: async (ctx, { id }) => {
    const made = await makePin(ctx, id!);
    return { ...done(made, "/admin/staff", `${made.name} has a new PIN.`), page: (shell) => staffPinPage(shell, made) };
  } },
  { path: "/staff/:id/pin/reset", run: (ctx, { id }) => done(resetPin(ctx, id!), "/admin/staff", "The PIN is removed.") },

  {
    path: "/approvals",
    // A box left unticked is not sent, so each area is read.
    form: (tree) => Object.fromEntries(["refunds", "stored_value", "drawer"].map((area) => [area, isOn(tree[area])])),
    run: (ctx, _params, input) => done(setApprovalSettings(ctx, input), "/admin/staff", "Approval settings saved."),
  },
  {
    path: "/staff/:id/permissions",
    form: (tree) => Object.fromEntries(Object.keys(PERMISSIONS).map((name) => [name, isOn(tree[name])])),
    run: (ctx, { id }, input) => done(setStaffPermissions(ctx, id!, input), `/admin/staff/${id}`, "Saved."),
  },

  { path: "/edi/partners/new", form: partnerInput, formErrors: partnerErrors, run: async (ctx, _params, input) => { const made = await createPartner(ctx, input); return done(made, `/admin/edi/partners/${made.id}`, `${made.name} is saved. Activate it when you are ready to send.`); } },
  { path: "/edi/partners/:id", form: partnerInput, formErrors: partnerErrors, run: async (ctx, { id }, input) => { const saved = await updatePartner(ctx, id!, input); return done(saved, `/admin/edi/partners/${id}`, "Saved."); } },
  { path: "/edi/partners/:id/confirm-san", run: async (ctx, { id }) => done(await confirmSan(ctx, id!), `/admin/edi/partners/${id}`, "The SAN is marked as confirmed.") },
  {
    path: "/edi/partners/:id/confirm-fingerprint",
    form: (tree) => ({ fingerprint: text(tree.fingerprint), host: text(tree.host), port: number(tree.port) }),
    run: (ctx, { id }, input) => done(confirmFingerprint(ctx, id!, input), `/admin/edi/partners/${id}`, "Server fingerprint saved. Run Test connection to verify sign-in and folders."),
  },
  {
    path: "/edi/partners/:id/test",
    run: async (ctx, { id }) => {
      const result = await testPartnerConnection(ctx, id!);
      const partner = getPartner(ctx, id!);
      const notice = result.ok
        ? "Connection test passed. Nothing was sent or deleted."
        : result.needs_fingerprint_confirmation
          ? "Server reached. Confirm the fingerprint below before signing in."
          : "Connection test found a problem. See details below.";
      return {
        ...done(result, `/admin/edi/partners/${id}`, notice),
        page: (shell) => partnerFormPage(shell, { partner, directory: directory(ctx), form: { values: {}, errors: {} }, test_result: result }),
      };
    },
  },
  { path: "/edi/partners/:id/activate", run: async (ctx, { id }) => done(await activatePartner(ctx, id!), `/admin/edi/partners/${id}`, "This supplier is active.") },
  { path: "/edi/partners/:id/pause", run: async (ctx, { id }) => done(await pausePartner(ctx, id!), `/admin/edi/partners/${id}`, "This supplier is paused. Nothing will be sent to it.") },
  {
    path: "/edi/partners/:id/poll", access: "manager", run: async (ctx, { id }) => {
      const result = await pollPartner(ctx, id!);
      const problems = result.errors.length ? ` ${plural(result.errors.length, "problem", "problems")}: ${result.errors[0]}` : "";
      const sent = getSendHold(ctx) ? "" : await flushOutbound(ctx).then(() => "");
      return done(result, "/admin/edi/inbound", `${result.fetched ? `${plural(result.fetched, "file", "files")} collected.` : "No new files."}${problems}${sent}`);
    },
  },

  { path: "/edi/orders/new", access: "associate", prepare: prepareOrderForm, form: orderInput, formErrors: orderErrors, run: (ctx, _params, input) => {
    const { order, replayed } = createOrderOnce(ctx, input);
    const notice = replayed ? `${order.po_number} was already saved, so no second order was made.` : `${order.po_number} is saved as a draft.`;
    return { ...done(order, `/admin/edi/orders/${order.id}`, notice), status: replayed ? 200 : 201 };
  } },
  { path: "/edi/orders/preview", access: "associate", run: (ctx, _params, input) => done(previewOrder(ctx, input), "/admin/edi/orders/new", "Nothing was saved.") },
  {
    path: "/edi/orders/freeze", access: "manager", form: (tree) => ({ partner_id: tree.partner_id, order_ids: list(tree.order_ids), ...notReceived(tree) }),
    run: async (ctx, _params, input) => {
      const made = await freezeOrders(ctx, { partner_id: text(input.partner_id), order_ids: list(input.order_ids), ...notReceived(input) });
      return done({ items: made }, made.length === 1 ? `/admin/edi/outbound/${made[0]!.id}` : "/admin/edi/outbound", "Ready to send. Check it, then release it.");
    },
  },
  { path: "/edi/orders/:id/edit", access: "associate", prepare: prepareOrderForm, form: orderInput, formErrors: orderErrors, run: (ctx, { id }, input) => done(updateOrder(ctx, id!, input), `/admin/edi/orders/${id}`, "Saved.") },
  { path: "/edi/orders/:id/delete", access: "associate", run: (ctx, { id }) => { deleteOrder(ctx, id!); return done(null, "/admin/edi/orders", "The draft is deleted."); } },
  { path: "/edi/orders/:id/reopen", access: "manager", run: (ctx, { id }) => done(reopenRejected(ctx, id!), `/admin/edi/orders/${id}`, "The order is a draft again.") },
  {
    path: "/edi/orders/:id/close", access: "associate", form: closeShortInput,
    run: (ctx, { id }, input) => {
      const result = closeOrderShort(ctx, id!, input);
      const replayed = result.status === "already_recorded";
      const notice = replayed
        ? "This close was already recorded, so nothing changed again."
        : `Closed ${plural(result.closure.unit_count, "copy", "copies")} short. Nothing was sent to the supplier.`;
      return { ...done(result, `/admin/edi/orders/${id}`, notice), status: replayed ? 200 : 201 };
    },
  },
  {
    path: "/edi/orders/:id/reopen-short", access: "associate", form: reopenShortInput,
    run: (ctx, { id }, input) => {
      const result = reopenOrderShort(ctx, id!, input);
      const replayed = result.status === "already_recorded";
      const notice = replayed
        ? "This reopen was already recorded, so nothing changed again."
        : `Reopened ${plural(result.closure.unit_count, "copy", "copies")}.`;
      return { ...done(result, `/admin/edi/orders/${id}`, notice), status: replayed ? 200 : 201 };
    },
  },
  {
    path: "/edi/reorder/runs", access: "associate", form: reorderStartInput,
    run: (ctx, _params, input) => {
      const outcome = startReorderRun(ctx, input);
      const next = `/admin/edi/reorder?run=${outcome.run.id}`;
      const notice = outcome.created.length
        ? `Created draft ${outcome.created.map((o) => o.po_number).join(", ")}. Nothing has been sent.`
        : outcome.existing.length
          ? `Draft ${outcome.existing.map((o) => o.po_number).join(", ")} was already created from this run, so nothing was ordered again.`
          : input.skip_isbn
            ? "Skipped for this run."
            : `Reorder run ready (${outcome.run.lookback_weeks}-week sales, ${outcome.run.cover_weeks}-week cover).`;
      return { ...done(outcome, next, notice), status: outcome.replayed ? 200 : 201 };
    },
  },
  {
    path: "/edi/reorder/runs/:id/lines", access: "associate", form: reorderLinesInput,
    run: (ctx, { id }, input) => {
      const run = updateReorderRunLines(ctx, id!, input);
      const notice = input.assign
        ? "Supplier assigned for this title."
        : Array.isArray(input.skip) && input.skip.length
          ? "Skipped for this run."
          : Array.isArray(input.unskip) && input.unskip.length
            ? "Included in this run again."
            : "Quantities saved.";
      return done(run, `/admin/edi/reorder?run=${id}`, notice);
    },
  },
  {
    path: "/edi/reorder/runs/:id/drafts", access: "associate", form: reorderDraftsInput,
    run: (ctx, { id }, input) => {
      const result = createReorderDrafts(ctx, id!, input);
      const createdList = result.created.map((o) => o.po_number).join(", ");
      const existingList = result.existing.map((o) => o.po_number).join(", ");
      const deletedNote = result.skipped_deleted.length
        ? ` Skipped ${result.skipped_deleted.join(", ")} because its earlier draft from this run was deleted.`
        : "";
      const notice = (result.created.length && result.existing.length
        ? `Created draft ${createdList}. Already had ${existingList} from this run.`
        : result.created.length
          ? `Created draft ${createdList}. Nothing has been sent — review and send from Orders.`
          : `Draft ${existingList} was already created from this run, so nothing was ordered again.`) + deletedNote;
      return { ...done(result, `/admin/edi/reorder?run=${id}`, notice), status: result.created.length ? 201 : 200 };
    },
  },
  {
    path: "/edi/reorder/rules", access: "associate", form: reorderRuleInput,
    run: (ctx, _params, input) => {
      const result = setReorderRule(ctx, input);
      const next = typeof input.run_id === "string" && input.run_id ? `/admin/edi/reorder?run=${input.run_id}` : "/admin/edi/reorder";
      const notice = !result.rule
        ? "Title rule cleared."
        : result.rule.never_suggest
          ? `Marked ${result.rule.title ?? result.rule.isbn13} as never suggest.`
          : result.rule.min_stock !== null
            ? `Saved rule for ${result.rule.title ?? result.rule.isbn13}: always keep at least ${result.rule.min_stock}.`
            : `Saved supplier for ${result.rule.title ?? result.rule.isbn13}.`;
      return done(result, next, notice);
    },
  },

  {
    path: "/edi/outbound/:id/release", access: "manager", run: async (ctx, { id }) => {
      const released = await releaseOutbound(ctx, id!);
      let notice = released.status === "manual" ? "Download the file, upload it to the supplier, then mark it delivered." : await sendNow(ctx);
      if (released.status !== "manual" && !getSendHold(ctx)) {
        const partner = getPartner(ctx, released.partner_id);
        if (partner.transport.kind === "virtual" && getOutbound(ctx, id!).status === "sent") {
          const polled = await pollPartner(ctx, partner.id);
          if (!getSendHold(ctx)) await flushOutbound(ctx);
          if (polled.fetched > 0) notice += ` Collected ${plural(polled.fetched, "reply", "replies")} from ${partner.name}.`;
        }
      }
      return done(released, `/admin/edi/outbound/${id}`, notice);
    },
  },
  { path: "/edi/outbound/:id/cancel", access: "manager", run: async (ctx, { id }, input) => done(await cancelOutbound(ctx, id!, notReceived(input)), `/admin/edi/outbound/${id}`, "Cancelled. Its orders are drafts again.") },
  { path: "/edi/outbound/:id/retry", access: "manager", run: async (ctx, { id }) => { const row = await retryOutbound(ctx, id!); return done(row, `/admin/edi/outbound/${id}`, await sendNow(ctx)); } },
  { path: "/edi/outbound/:id/delivered", access: "manager", run: async (ctx, { id }) => done(await markDelivered(ctx, id!), `/admin/edi/outbound/${id}`, "Marked as delivered.") },
  {
    path: "/edi/outbound/:id/resolve", access: "manager", run: async (ctx, { id }, input) => {
      if (input.outcome !== "delivered" && input.outcome !== "resend") throw new AppError(400, "bad_outcome", "Choose whether the supplier has the file or it should be sent again.");
      const row = await resolveUnknown(ctx, id!, input.outcome, notReceived(input));
      return done(row, `/admin/edi/outbound/${id}`, input.outcome === "resend" ? await sendNow(ctx) : "Marked as delivered.");
    },
  },

  { path: "/edi/files/:id/reprocess", access: "manager", run: async (ctx, { id }) => done(await reprocessFile(ctx, id!), `/admin/edi/files/${id}`, "The file was read again.") },
  { path: "/edi/files/:id/dismiss", access: "manager", run: async (ctx, { id }) => { await dismissFile(ctx, id!); return done(null, `/admin/edi/files/${id}`, "The file is set aside."); } },
  { path: "/edi/transactions/:id/apply", access: "manager", run: async (ctx, { id }) => { await applyHeld(ctx, id!); return done(null, "/admin/edi/inbound", "The document is applied."); } },
  { path: "/edi/transactions/:id/dismiss", access: "manager", run: async (ctx, { id }) => { await dismissTransaction(ctx, id!); return done(null, "/admin/edi/inbound", "The document is set aside."); } },
  { path: "/edi/acks/:id/send", access: "manager", run: async (ctx, { id }) => { const row = await queueAck(ctx, id!); return done(row, `/admin/edi/outbound/${row.id}`, await sendNow(ctx)); } },
  { path: "/edi/acks/:id/waive", access: "manager", run: async (ctx, { id }) => { await waiveObligation(ctx, id!); return done(null, "/admin/edi", "No receipt will be sent."); } },

  {
    path: "/receiving", access: "associate", form: countInput, formErrors: countErrors, onConflict: "/admin/receiving",
    run: (ctx, _params, input) => {
      const result = receiveCount(ctx, input);
      const { id, unit_count, voided_at } = result.receipt;
      const replayed = result.status === "already_recorded";
      const notice = voided_at ? "This count was cancelled, so nothing was added. To add these books, start a new count."
        : replayed ? "This count was already recorded, so nothing was added again." : `${plural(unit_count, "copy is", "copies are")} in stock.`;
      return { ...done(result, `/admin/receiving/receipts/${id}`, notice), status: replayed ? 200 : 201 };
    },
  },

  {
    path: "/receiving/receipts/:id/void", access: "manager",
    form: (tree) => {
      if (!isOn(tree.confirm)) throw new AppError(422, "invalid", "Tick the box to confirm, then cancel the count.");
      return tree.stock === undefined ? {} : { stock: tree.stock };
    },
    run: (ctx, { id }, input) => {
      const result = voidReceipt(ctx, id!, input.stock);
      const notice = result.status !== "voided" ? "This count was already cancelled, so nothing changed."
        : result.receipt.stock_kept ? "The count is cancelled. Stock was left as the import set it." : "The count is cancelled and its copies are off stock.";
      return done(result, `/admin/receiving/receipts/${id}`, notice);
    },
  },

  { path: "/import/apply", run: async (ctx, _params, input) => done(await applyImport(ctx, input), "/admin/setup/catalogue", "The import is applied.") },
  { path: "/catalogue/tax-class", access: "manager", run: (ctx, _params, input) => done(setTaxClass(ctx, input), "/admin/catalogue/tax-review", "The tax class is saved.") },
  {
    path: "/shop/orders/:id/ready", access: "associate",
    run: (ctx, { id }) => {
      const order = markShopOrderReady(ctx, id!);
      const emailNote = emailConfigured(ctx) ? " Ready-for-pickup email queued." : " No email service is set up, so the shopper was not emailed.";
      return done(order, `/admin/shop/orders/${order.id}`, `${order.reference} is ready for pickup.${emailNote}`);
    },
  },
  {
    path: "/shop/orders/:id/emails/:emailId/retry", access: "associate",
    run: (ctx, { id, emailId }) => {
      retryOrderEmail(ctx, id!, emailId!);
      return done(getShopOrder(ctx, id!), `/admin/shop/orders/${id}`, "Email queued to send again.");
    },
  },
  {
    path: "/shop/orders/:id/emails/:emailId/dismiss", access: "associate",
    run: (ctx, { id, emailId }) => {
      dismissOrderEmail(ctx, id!, emailId!);
      return done(getShopOrder(ctx, id!), `/admin/shop/orders/${id}`, "Email alert dismissed.");
    },
  },
  { path: "/shop/orders/:id/close", access: "associate", run: (ctx, { id }, input) => { const order = closeShopOrder(ctx, id!, input.outcome); return done(order, `/admin/shop/orders/${order.id}`, `${order.reference} is ${order.status}.`); } },

  {
    path: "/books/journal/file",
    form: ({ date, reason, command_id, draft_sha256, confirm_provisional }) => ({ date, reason, command_id, draft_sha256, ...(confirm_provisional ? { confirm_provisional: isOn(confirm_provisional) } : {}) }),
    run: async (ctx, _params, input) => {
      const { status, filing } = await fileJournal(ctx, input);
      const { business_date, revision } = filing;
      // Only the request that filed it, so a double click sends one notice.
      const notice = status === 201 ? await sendNotice(ctx, business_date, revision) : filing.notice;
      const told = notice?.status === "failed" ? " BorealBooks could not be told, so send the notice again below." : "";
      return { ...done({ ...filing, notice }, `/admin/books?date=${business_date}`, `${business_date} is filed as revision ${revision}.${told}`), status };
    },
  },
  {
    path: "/books/journal/notify", form: ({ date, revision }) => ({ date, revision: number(revision) }),
    run: async (ctx, _params, { date, revision }) => {
      if (typeof date !== "string" || typeof revision !== "number") throw new AppError(422, "invalid", "Choose a filed day and revision.");
      const notice = await sendNotice(ctx, date, revision);
      if (!notice) throw new AppError(409, "no_webhook", "Save the BorealBooks notice address first.");
      return done(notice, `/admin/books?date=${date}`, notice.status === "sent" ? "BorealBooks has been told." : `BorealBooks could not be told: ${notice.error}`);
    },
  },
  {
    path: "/books/webhook", run: async (ctx, _params, input) => {
      await saveWebhook(ctx, input);
      const url = webhookUrl(ctx);
      const date = typeof input.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(input.date) ? `?date=${input.date}` : "";
      return done({ url }, `/admin/books${date}`, url ? "BorealBooks will be told each time a day is filed." : "BorealBooks will not be told about filings.");
    },
  },

  { path: "/setup/publish", run: async (ctx) => done(await publish(ctx), "/admin/setup/publish", "Your store is published.") },
  { path: "/setup/unpublish", run: async (ctx) => done(await unpublish(ctx), "/admin/setup/publish", "Your store is closed to the public.") },
  {
    path: "/setup/:step",
    form: (tree, params) => setupInput(setupStep(params), tree),
    formErrors: (tree, fields, params) => (params.step === "suppliers" ? onFormRows("partners", chosenSuppliers(tree), fields) : fields),
    run: async (ctx, params, input) => {
      const step = setupStep(params);
      const state = await saveStep(ctx, step, input);
      return done(state, `/admin/setup/${SETUP_STEPS[SETUP_STEPS.indexOf(step) + 1] ?? "publish"}`, "Saved.");
    },
  },
];
