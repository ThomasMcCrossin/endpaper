// One store's HTTP surface: sign-in, the JSON API and the admin pages. Runs inside the store's own
// Durable Object, so nothing here can name another store.
import {
  ADMIN_CSS, ADMIN_JS, backupsPage, booksPage, type BooksView, brandCss, closedStorePage, countPage, errorPage, filePage, type FormState, inboundPage, invoicesPage, loginPage,
  openOrdersPage, orderFormPage, orderPage, ordersPage, outboundDetailPage, outboundPage, overviewPage, partnerFormPage, partnersPage, receiptPage, receiptsPage, reorderPage,
  type OrderStatus, type Role, SETUP_STEPS, type SetupStep, setupPage, type Shell, shipmentPage, shipmentsPage, shopOrderDetailPage, shopOrdersPage, staffMemberPage, staffPage, taxReviewPage,
} from "@endpaper/admin";
import { approvalsView, posPermissions } from "../approvals.ts";
import { assertSameOrigin, type Authenticated, authenticate, clearedCookie, renewedTillCookie, requireRole, sessionCookie, sessionToken, signIn, signOut, tillCookie } from "../auth.ts";
import { approverFrom, changePin, listTills, lock, rungUnder, stillTill, tillSeq, tillSettings, tillsView, tillState, trustTill, unlock } from "../till.ts";
import { backupStatus, exportBackup, getStoredBackup, listStoredBackups, MAX_BACKUP_BYTES, putBack, type ReceivedBackup, receiveBackup, restoreBackup, restoreStoredBackup } from "../backup.ts";
import { GZIP_TYPE } from "../backup-storage.ts";
import { MAX_X12_BYTES, normalizeIsbn } from "@endpaper/edi";
import { journalDay, journalResponse, revisionsResponse } from "../books/filing.ts";
import { webhookUrl } from "../books/notice.ts";
import { previewImport, readImportForm } from "../catalogue/import.ts";
import { listNeedsReview } from "../catalogue/items.ts";
import type { TenantContext } from "../context.ts";
import { MAX_PAGE, type PageRequest, readSetting } from "../db/store.ts";
import { attention, overview } from "../edi/attention.ts";
import { fileBytes, getFile, ingestFile, listFiles } from "../edi/inbound.ts";
import { inspectX12 } from "../edi/inspector.ts";
import { lookupIsbn, suggestedPoNumber } from "../edi/order-entry.ts";
import { getOrder, listOrders } from "../edi/orders.ts";
import { flushOutbound, getOutbound, listOutbound } from "../edi/outbound.ts";
import { directory, getPartner, invalid, listPartners } from "../edi/partners.ts";
import { findBySscc, getShipment, listInvoices, listShipments } from "../edi/receiving.ts";
import { getReorderRun, getReorderView, listReorderRules } from "../edi/reorder.ts";
import { getSendHold } from "../edi/holds.ts";
import { AppError, conflict, MethodError, notFound, RateLimitError } from "../errors.ts";
import { errorJson, type FormPart, formParts, formTree, formValues, json, matchPath, MAX_FORM_BYTES, MAX_RESTORE_FORM_BYTES, MAX_UPLOAD_BYTES, page, type Params, readBody, readForm, readJson, readPieces, seeOther } from "../http.ts";
import { posApp } from "../pos-app.ts";
import { posCatalogue } from "../pos/catalogue.ts";
import { createCustomer, getCustomer, listCustomers } from "../pos/customers.ts";
import { closeDrawer, correctCount, currentDrawer, getDrawer, listDrawers, moveCash, openDrawer, uncountedCash } from "../pos/drawers.ts";
import { getRefund, listRefunds, lookupSaleForRefund, recordRefund } from "../pos/refunds.ts";
import {
  acknowledgeRestoreWarning, adjustStoredValue, cashOutSmallBalance, getAccount, issueManualStoredValue,
  listAccounts, listFlaggedEntries, lookupStoredValue, replaceGiftCard, resolveRestoreFlag, storedValueSummary,
} from "../pos/stored-value.ts";
import { getOpenOrder, getReceipt, listOpenOrders, listReceipts, stockImportedSince } from "../receiving.ts";
import { listSales, recordSale } from "../pos/sales.ts";
import { getSetup } from "../setup/steps.ts";
import { localDate } from "../setup/tax-preview.ts";
import { emailConfigured } from "../notifications/deliver.ts";
import { getShopOrder, listShopOrders, orderPort } from "../shop/orders.ts";
import { createStorefront, closedForTax, storefrontSource } from "../shop/source.ts";
import { getStaff, listStaff } from "../staff.ts";
import { ACTIONS, type Action } from "./actions.ts";

type Reader = (ctx: TenantContext, params: Params, url: URL) => unknown;

function paging(url: URL): PageRequest {
  const limit = url.searchParams.get("limit");
  return { cursor: url.searchParams.get("cursor"), ...(limit ? { limit: /^\d{1,3}$/.test(limit) ? Number(limit) : MAX_PAGE + 1 } : {}) };
}
const ORDER_STATUSES: Record<OrderStatus, true> = { draft: true, frozen: true, sent: true, acknowledged: true, shipping: true, invoiced: true, closed: true, complete: true, rejected: true };
function orderFilter(url: URL) {
  const pick = (name: string) => url.searchParams.get(name) || undefined; // the filter form sends blanks
  const status = pick("status");
  if (status && !Object.hasOwn(ORDER_STATUSES, status)) throw new AppError(400, "bad_filter", "There is no order status by that name. Choose one from the list.");
  return { partner_id: pick("partner_id"), status, exceptions: url.searchParams.has("exceptions") || undefined };
}
const receiptFilter = (url: URL) => ({ order_id: url.searchParams.get("order_id") || undefined, ...paging(url) });
/** Orders still to hand over, unless everything is asked for. */
const shopFilter = (url: URL): Parameters<typeof listShopOrders>[1] => ({ ...(url.searchParams.has("all") ? {} : { status: "open" as const }), ...paging(url) });
/** A file moved by hand can be taken from any of these pages, and after a restore the supplier may already have it. */
const heldBack = (ctx: TenantContext, fileId: string): boolean =>
  getSendHold(ctx)?.reason === "restore" && getFile(ctx, fileId).direction === "outbound";
function requireReadable(ctx: TenantContext, fileId: string): void {
  if (heldBack(ctx, fileId)) throw conflict("restore_hold", "Data was restored, so files for suppliers cannot be opened or downloaded until the owner releases the hold.");
}
function inspect(ctx: TenantContext, fileId: string, url: URL) {
  const read = (name: string, fallback: number) => { const v = url.searchParams.get(name); return v && /^\d{1,7}$/.test(v) ? Number(v) : fallback; };
  return inspectX12(fileBytes(ctx, fileId).bytes, { offset: read("offset", 0), limit: Math.min(500, Math.max(1, read("limit", 200))) });
}
function rawFile(ctx: TenantContext, fileId: string): Response {
  requireReadable(ctx, fileId);
  const { filename, bytes } = fileBytes(ctx, fileId);
  const name = filename.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120) || "interchange.edi";
  return new Response(bytes as Uint8Array<ArrayBuffer>, { headers: { "content-type": "application/octet-stream", "content-disposition": `attachment; filename="${name}"` } });
}

/** The day and version asked for. A form sent back for correction brings its own date, and a filing form its draft. */
async function books(ctx: TenantContext, url: URL, typed?: string): Promise<BooksView> {
  const timezone = readSetting<{ timezone: string }>(ctx.sql, "setup.profile")?.timezone ?? "UTC";
  const date = typed || url.searchParams.get("date") || localDate(ctx.now(), timezone);
  const revision = url.searchParams.get("revision");
  const view = { date, webhook_url: webhookUrl(ctx) };
  try {
    const shown = { draft: url.searchParams.has("draft") || url.pathname.endsWith("/journal/file"), revision: revision && /^[1-9]\d{0,5}$/.test(revision) ? Number(revision) : null };
    return { ...view, day: await journalDay(ctx, date, shown), problem: null };
  } catch (error) {
    if (!(error instanceof AppError) || error.status === 404) throw error;
    return { ...view, day: null, problem: error.message };
  }
}

async function download(ctx: TenantContext): Promise<Response> {
  const { filename, sha256, stream } = await exportBackup(ctx);
  // No content-encoding: the file is to be kept as it is, not unpacked by the browser.
  return new Response(stream(), { headers: { "content-type": GZIP_TYPE, "content-disposition": `attachment; filename="${filename}"`, "x-endpaper-sha256": sha256 } });
}

async function downloadCopy(ctx: TenantContext, id: string): Promise<Response> {
  const copy = await getStoredBackup(ctx, id);
  const name = copy.filename.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120) || "endpaper-backup.json.gz";
  return new Response(copy.stream(), {
    headers: {
      "content-type": name.endsWith(".gz") ? GZIP_TYPE : "application/json; charset=utf-8",
      "content-disposition": `attachment; filename="${name}"`,
      ...(copy.sha256 ? { "x-endpaper-sha256": copy.sha256 } : {}),
    },
  });
}

async function backupOverview(ctx: TenantContext) {
  const status = backupStatus(ctx);
  const hold = getSendHold(ctx);
  try {
    const { supported, copies } = await listStoredBackups(ctx);
    return { ...status, hold, ...(supported ? { copies } : {}) };
  } catch (error) {
    return { ...status, hold, copies: [], list_error: error instanceof Error ? error.message : String(error) };
  }
}

// The last item is the least role that may read it. Left out, only the owner may.
type Row<T> = readonly [path: string, value: T, access?: Role | undefined];
const READS: readonly Row<Reader>[] = [
  ["/edi/overview", (ctx) => overview(ctx), "associate"],
  ["/edi/partners", (ctx) => ({ items: listPartners(ctx) }), "associate"],
  ["/edi/directory", (ctx) => ({ items: directory(ctx) }), "associate"],
  ["/edi/partners/:id", (ctx, { id }) => getPartner(ctx, id!), "associate"],
  ["/edi/orders", (ctx, _params, url) => listOrders(ctx, { ...orderFilter(url), ...paging(url) } as Parameters<typeof listOrders>[1]), "associate"],
  ["/edi/orders/:id", (ctx, { id }) => getOrder(ctx, id!), "associate"],
  ["/edi/reorder", (ctx, _params, url) => getReorderView(ctx, url.searchParams.get("run")), "associate"],
  ["/edi/reorder/runs/:id", (ctx, { id }) => getReorderRun(ctx, id!), "associate"],
  ["/edi/reorder/rules", (ctx) => ({ items: listReorderRules(ctx) }), "associate"],
  ["/edi/lookup/:isbn", (ctx, { isbn }) => {
    const isbn13 = normalizeIsbn(isbn!);
    if (!isbn13) throw invalid("isbn", "This is not a valid ISBN.");
    return lookupIsbn(ctx, isbn13);
  }, "associate"],
  ["/edi/outbound", (ctx, _params, url) => listOutbound(ctx, paging(url)), "associate"],
  ["/edi/outbound/:id", (ctx, { id }) => getOutbound(ctx, id!), "associate"],
  ["/edi/inbound", (ctx, _params, url) => listFiles(ctx, { direction: "inbound", ...paging(url) }), "associate"],
  ["/edi/files/:id", (ctx, { id }) => getFile(ctx, id!), "associate"],
  ["/edi/files/:id/raw", (ctx, { id }) => rawFile(ctx, id!), "associate"],
  ["/edi/files/:id/inspect", (ctx, { id }, url) => { requireReadable(ctx, id!); return inspect(ctx, id!, url); }, "associate"],
  ["/edi/shipments", (ctx, _params, url) => listShipments(ctx, paging(url)), "associate"],
  ["/edi/shipments/:id", (ctx, { id }) => getShipment(ctx, id!), "associate"],
  ["/edi/sscc/:sscc", (ctx, { sscc }) => ({ items: findBySscc(ctx, sscc!) }), "associate"],
  ["/edi/invoices", (ctx, _params, url) => listInvoices(ctx, paging(url)), "associate"],
  ["/receiving/open", (ctx, _params, url) => listOpenOrders(ctx, paging(url)), "associate"],
  ["/receiving/open/:id", (ctx, { id }) => getOpenOrder(ctx, id!), "associate"],
  ["/receiving/receipts", (ctx, _params, url) => listReceipts(ctx, receiptFilter(url)), "associate"],
  ["/receiving/receipts/:id", (ctx, { id }) => getReceipt(ctx, id!), "associate"],
  ["/till/state", (ctx) => tillState(ctx), "associate"],
  ["/tills", (ctx) => listTills(ctx)],
  ["/pos/permissions", (ctx) => posPermissions(ctx), "associate"],
  ["/pos/catalogue", (ctx) => posCatalogue(ctx), "associate"],
  ["/pos/sales", (ctx, _params, url) => listSales(ctx, paging(url)), "manager"],
  ["/pos/sales/lookup", (ctx, _params, url) => {
    const found = lookupSaleForRefund(ctx, { receipt_number: url.searchParams.get("receipt_number"), sale_id: url.searchParams.get("sale_id") });
    return found.kind === "found"
      ? found.lookup
      : json({ error: "ambiguous_receipt", message: "More than one sale has that receipt number. Choose the sale to refund.", sales: found.sales }, 409);
  }, "associate"],
  ["/pos/refunds", (ctx, _params, url) => listRefunds(ctx, { sale_id: url.searchParams.get("sale_id") || undefined, ...paging(url) }), "manager"],
  ["/pos/refunds/:id", (ctx, { id }) => getRefund(ctx, id!), "associate"],
  ["/pos/drawers", (ctx, _params, url) => listDrawers(ctx, paging(url)), "manager"],
  ["/pos/drawers/current", (ctx, _params, url) => currentDrawer(ctx, url.searchParams.get("register_id")), "associate"],
  ["/pos/drawers/uncounted", (ctx, _params, url) => uncountedCash(ctx, url.searchParams.get("date")), "manager"],
  ["/pos/drawers/:id", (ctx, { id }) => getDrawer(ctx, id!), "associate"],
  ["/pos/customers", (ctx, _params, url) => listCustomers(ctx, { query: url.searchParams.get("q"), ...paging(url) }), "associate"],
  ["/pos/customers/:id", (ctx, { id }) => getCustomer(ctx, id!), "associate"],
  ["/pos/stored-value/accounts/:id", (ctx, { id }) => getAccount(ctx, id!), "associate"],
  ["/stored-value/accounts", (ctx, _params, url) => {
    const rawKind = url.searchParams.get("kind");
    if (rawKind && rawKind !== "gift_card" && rawKind !== "store_credit") {
      throw new AppError(400, "bad_filter", "Use kind=gift_card or kind=store_credit.");
    }
    const kind: "gift_card" | "store_credit" | undefined =
      rawKind === "gift_card" || rawKind === "store_credit" ? rawKind : undefined;
    return listAccounts(ctx, {
      ...paging(url),
      ...(kind ? { kind } : {}),
      ...(url.searchParams.has("open_only") ? { open_only: true } : {}),
      ...(url.searchParams.has("restore_flagged") ? { restore_flagged: true } : {}),
    });
  }, "manager"],
  ["/stored-value/summary", (ctx) => storedValueSummary(ctx), "manager"],
  ["/stored-value/flagged", (ctx, _params, url) => listFlaggedEntries(ctx, paging(url)), "manager"],
  ["/catalogue/review", (ctx, _params, url) => listNeedsReview(ctx, paging(url)), "manager"],
  ["/shop/orders", (ctx, _params, url) => listShopOrders(ctx, shopFilter(url)), "associate"],
  ["/shop/orders/:id", (ctx, { id }) => getShopOrder(ctx, id!), "associate"],
  // The owner alone, like every row that names no role.
  ["/books/journal", (ctx, _params, url) => journalResponse(ctx, url)],
  ["/books/journal/revisions", (ctx, _params, url) => revisionsResponse(ctx, url)],
  ["/setup", (ctx) => getSetup(ctx)],
  ["/staff", (ctx) => ({ items: listStaff(ctx) })],
  ["/staff/:id", (ctx, { id }) => getStaff(ctx, id!)],
  ["/approvals", (ctx) => approvalsView(ctx)],
  ["/admin/backup", (ctx) => backupOverview(ctx)],
  ["/admin/backup/export", (ctx) => download(ctx)],
  ["/admin/backup/copies/:id", (ctx, { id }) => downloadCopy(ctx, id!)],
];

const NO_FORM: FormState = { values: {}, errors: {} };
type Screen = (ctx: TenantContext, shell: Shell, params: Params, url: URL, form: FormState) => string | Response | Promise<string | Response>;
const booksScreen: Screen = async (ctx, shell, _params, url, form) =>
  booksPage(shell, await books(ctx, url, form.values.date), { command_id: form.values.command_id || ctx.id("file") }, form);
const backups = async (ctx: TenantContext, shell: Shell, form: FormState): Promise<string> => {
  const data = await backupOverview(ctx);
  return backupsPage(shell, {
    status: data,
    store_name: storeName(ctx),
    hold: data.hold,
    form,
    ...("copies" in data ? { copies: data.copies } : {}),
    ...("list_error" in data ? { list_error: data.list_error } : {}),
  });
};
const taxReview: Screen = (ctx, shell, _params, url, form) => taxReviewPage(shell, listNeedsReview(ctx, paging(url)), form);
const SCREENS: readonly Row<Screen>[] = [
  ["/edi", (ctx, shell) => overviewPage(shell, overview(ctx)), "associate"],
  ["/edi/partners", (ctx, shell) => partnersPage(shell, listPartners(ctx), directory(ctx))],
  ["/edi/partners/new", (ctx, shell, _params, url, form) => {
    const entry = form === NO_FORM ? directory(ctx).find(({ id }) => id === url.searchParams.get("distributor_id")) : undefined;
    return partnerFormPage(shell, {
      partner: null, directory: directory(ctx),
      form: entry ? { values: { distributor_id: entry.id, name: entry.name, san: entry.san ?? "" }, errors: {} } : form,
    });
  }],
  ["/edi/partners/:id", (ctx, shell, { id }, _url, form) => partnerFormPage(shell, { partner: getPartner(ctx, id!), directory: directory(ctx), form })],
  ["/edi/orders", (ctx, shell, _params, url) => {
    const filter = orderFilter(url);
    return ordersPage(shell, listOrders(ctx, { ...filter, ...paging(url) } as Parameters<typeof listOrders>[1]), filter, listPartners(ctx));
  }, "associate"],
  ["/edi/reorder", (ctx, shell, _params, url, form) => reorderPage(shell, getReorderView(ctx, url.searchParams.get("run")), { command_id: ctx.id("rr"), form }), "associate"],
  ["/edi/orders/new", (ctx, shell, _params, _url, form) => orderFormPage(shell, {
    order: null, partners: listPartners(ctx), form, next_po: suggestedPoNumber(ctx, form.values.partner_id),
    // An error on the id means it is spent: keeping it would refuse every later save of what is typed.
    command_id: (!form.errors.command_id && form.values.command_id) || ctx.id("order"),
  }), "associate"],
  ["/edi/orders/:id", (ctx, shell, { id }) => {
    const order = getOrder(ctx, id!);
    return orderPage(shell, order, {
      environment: getPartner(ctx, order.partner_id).environment,
      close_command_id: ctx.id("cl"),
      reopen_command_id: ctx.id("ro"),
      supplier_close_command_id: ctx.id("sc"),
    });
  }, "associate"],
  ["/edi/orders/:id/edit", (ctx, shell, { id }, _url, form) => orderFormPage(shell, { order: getOrder(ctx, id!), partners: listPartners(ctx), form }), "associate"],
  ["/edi/outbound", (ctx, shell, _params, url) => outboundPage(shell, listOutbound(ctx, paging(url))), "associate"],
  ["/edi/outbound/:id", (ctx, shell, { id }, url) => {
    const row = getOutbound(ctx, id!);
    const partner = getPartner(ctx, row.partner_id);
    const orders = row.kind === "850"
      ? ctx.sql.all<{ id: string; po_number: string }>("SELECT id, po_number FROM orders WHERE outbound_id = ? ORDER BY po_number", row.id)
      : [];
    return outboundDetailPage(shell, row, heldBack(ctx, row.file_id) ? null : inspect(ctx, row.file_id, url), { partner_status: partner.status, orders });
  }, "associate"],
  ["/edi/inbound", (ctx, shell, _params, url) => inboundPage(shell, listFiles(ctx, { direction: "inbound", ...paging(url) })), "associate"],
  ["/edi/files/:id", (ctx, shell, { id }, url) => filePage(shell, getFile(ctx, id!), heldBack(ctx, id!) ? null : inspect(ctx, id!, url)), "associate"],
  ["/edi/files/:id/raw", (ctx, _shell, { id }) => rawFile(ctx, id!), "associate"],
  ["/edi/shipments", (ctx, shell, _params, url) => shipmentsPage(shell, listShipments(ctx, paging(url))), "associate"],
  ["/edi/shipments/:id", (ctx, shell, { id }) => shipmentPage(shell, getShipment(ctx, id!)), "associate"],
  ["/edi/invoices", (ctx, shell, _params, url) => invoicesPage(shell, listInvoices(ctx, paging(url))), "associate"],
  // The count form posts here, so a refused count is shown again from what was typed.
  ["/receiving", (ctx, shell, _params, url, form) => (form === NO_FORM
    ? openOrdersPage(shell, listOpenOrders(ctx, paging(url)))
    : countPage(shell, { order: form.values.order_id ? getOpenOrder(ctx, form.values.order_id) : null, command_id: form.values.command_id || ctx.id("count"), close_command_id: ctx.id("sc"), form })), "associate"],
  ["/receiving/new", (ctx, shell, _params, _url, form) => countPage(shell, { order: null, command_id: ctx.id("count"), form }), "associate"],
  ["/receiving/:id", (ctx, shell, { id }, _url, form) => countPage(shell, { order: getOpenOrder(ctx, id!), command_id: ctx.id("count"), close_command_id: ctx.id("sc"), form }), "associate"],
  ["/receiving/receipts", (ctx, shell, _params, url) => receiptsPage(shell, listReceipts(ctx, receiptFilter(url)), receiptFilter(url)), "associate"],
  ["/receiving/receipts/:id", (ctx, shell, { id }) => { const receipt = getReceipt(ctx, id!); return receiptPage(shell, receipt, stockImportedSince(ctx, receipt)); }, "associate"],
  ["/shop/orders", (ctx, shell, _params, url) => shopOrdersPage(shell, listShopOrders(ctx, shopFilter(url)), { all: url.searchParams.has("all"), emailConfigured: emailConfigured(ctx) }), "associate"],
  ["/shop/orders/:id", (ctx, shell, { id }) => shopOrderDetailPage(shell, getShopOrder(ctx, id!), { emailConfigured: emailConfigured(ctx) }), "associate"],
  ["/staff", (ctx, shell, _params, _url, form) => staffPage(shell, listStaff(ctx), approvalsView(ctx), tillsView(ctx), form)],
  ["/staff/:id", (ctx, shell, { id }, _url, form) => staffMemberPage(shell, getStaff(ctx, id!), tillsView(ctx), form)],
  ["/backups", (ctx, shell, _params, _url, form) => backups(ctx, shell, form)],
  ["/catalogue/tax-review", taxReview, "manager"],
  // The tax class forms post here, so a refused one is shown again.
  ["/catalogue/tax-class", taxReview, "manager"],
  ["/books", booksScreen],
  // These forms post to their own addresses, so a refused one is shown again from what was typed.
  ["/books/journal/file", booksScreen],
  ["/books/journal/notify", booksScreen],
  ["/books/webhook", booksScreen],
  ["/setup/:step", (ctx, shell, { step }, _url, form) => {
    if (!SETUP_STEPS.includes(step as SetupStep)) throw notFound("That setup step");
    return setupPage(shell, getSetup(ctx), step as SetupStep, form);
  }],
];

function find<T>(table: readonly Row<T>[], path: string): { value: T; params: Params; access: Role } | null {
  // Literal paths win over `:id`, so `/orders/new` is never read as an order.
  let match: ReturnType<typeof find<T>> = null;
  for (const [pattern, value, access = "owner"] of table) {
    const params = matchPath(pattern, path);
    if (params && (!match || Object.keys(params).length < Object.keys(match.params).length)) match = { value, params, access };
  }
  return match;
}
const ACTION_TABLE: readonly Row<Action>[] = ACTIONS.map((action) => [action.path, action, action.access] as const);

const NOTICE = "__Host-endpaper-notice";
function noticeCookie(kind: "ok" | "error", message: string): string {
  const value = encodeURIComponent(JSON.stringify({ kind, text: message.slice(0, 600) }));
  return `${NOTICE}=${value}; Path=/; Max-Age=60; HttpOnly; Secure; SameSite=Strict`;
}
function readNotice(request: Request): Shell["notice"] {
  const raw = new RegExp(`(?:^|;\\s*)${NOTICE}=([^;]+)`).exec(request.headers.get("cookie") ?? "")?.[1];
  if (!raw) return undefined;
  try {
    const value = JSON.parse(decodeURIComponent(raw)) as { kind?: unknown; text?: unknown };
    return typeof value.text === "string" ? { kind: value.kind === "error" ? "error" : "ok", text: value.text } : undefined;
  } catch { return undefined; }
}
function redirect(location: string, kind: "ok" | "error", message: string): Response {
  const response = seeOther(location);
  response.headers.append("set-cookie", noticeCookie(kind, message));
  return response;
}

const storeName = (ctx: TenantContext): string =>
  readSetting<{ store_name: string }>(ctx.sql, "setup.profile")?.store_name ?? readSetting<{ name: string }>(ctx.sql, "tenant")?.name ?? "Endpaper";

function shell(ctx: TenantContext, request: Request, path: string): Shell {
  const notice = readNotice(request);
  return {
    store_name: storeName(ctx), path, published: readSetting(ctx.sql, "setup.published_at") !== null,
    attention_count: attention(ctx).items.length, actor: ctx.actor!, ...(notice ? { notice } : {}),
  };
}

/** Read a body for someone who may send it, and who still may once it has all arrived. */
async function allowed<T>(ctx: TenantContext, role: Role, read: () => Promise<T>): Promise<T> {
  requireRole(ctx, role);
  const body = await read();
  requireRole(ctx, role);
  return body;
}

/** The till's drawer, customer and stored-value JSON commands. */
type PosWriteResult = { status: 200 | 201; body: unknown };
const POS_WRITES: readonly Row<(ctx: TenantContext, id: string, input: unknown) => PosWriteResult>[] = [
  ["/pos/drawers", (ctx, _id, input) => openDrawer(ctx, input), "associate"],
  ["/pos/drawers/:id/movements", moveCash, "associate"],
  ["/pos/drawers/:id/close", closeDrawer, "associate"],
  ["/pos/drawers/:id/corrections", correctCount, "associate"],
  ["/pos/customers", (ctx, _id, input) => createCustomer(ctx, input), "associate"],
  ["/pos/stored-value/lookup", (ctx, _id, input) => ({ status: 200 as const, body: lookupStoredValue(ctx, input) }), "associate"],
  ["/pos/stored-value/issue", (ctx, _id, input) => issueManualStoredValue(ctx, input), "associate"],
  ["/pos/stored-value/:id/adjust", adjustStoredValue, "associate"],
  ["/pos/stored-value/:id/replace", replaceGiftCard, "associate"],
  ["/pos/stored-value/:id/cash-out", cashOutSmallBalance, "associate"],
  ["/pos/stored-value/:id/resolve-restore", resolveRestoreFlag, "associate"],
  ["/stored-value/restore-warning/acknowledge", (ctx) => ({ status: 200 as const, body: acknowledgeRestoreWarning(ctx) })],
];

const reading = (request: Request): boolean => request.method === "GET" || request.method === "HEAD";
type Match = { params: Params } | null;
/** An address with no route table of its own, such as an upload. */
const EXACT: Match = { params: {} };
/**
 * 404 for an address nothing answers, 405 for the wrong method. A path spelled out on one side beats an
 * `:id` on the other: `/edi/orders/freeze` is only for posting, not an order to read.
 */
function checkMethod(request: Request, read: Match, write: Match, what: string): void {
  const depth = (match: Match) => (match ? Object.keys(match.params).length : Infinity);
  const best = Math.min(depth(read), depth(write));
  const methods = [...(read && depth(read) === best ? ["GET", "HEAD"] : []), ...(write && depth(write) === best ? ["POST"] : [])];
  if (!methods.length) throw notFound(what);
  if (!methods.includes(request.method)) throw new MethodError(methods);
}
const only = (request: Request, ...methods: string[]): void => { if (!methods.includes(request.method)) throw new MethodError(methods); };
const API_UPLOADS = ["/edi/inbound", "/pos/sales", "/pos/refunds", "/admin/backup/restore", "/import/preview"];
const LOCKED_READS = ["/pos/catalogue", "/pos/permissions"];
/** Posts with a route of their own below. */
const TILL_POSTS = ["/till/unlock", "/till/lock", "/till/pin"];

/**
 * Money and stock need the till unlocked. A till also says who it shows as signed in: after a PIN entered
 * offline the server still holds the person before, and nothing may be recorded under them.
 */
function requireUnlocked(ctx: TenantContext, request: Request): void {
  const actor = requireRole(ctx, "associate");
  const shown = ctx.device ? request.headers.get("x-till-staff") : null;
  if (actor.locked || (shown !== null && shown !== actor.id)) throw conflict("locked", "Enter your PIN on the till first.");
}

/**
 * Only the owner, signed in on the computer that is to be the till. It signs them out there, which is the
 * point: the till that results can never reach the office pages.
 */
async function makeTill(ctx: TenantContext, request: Request, who: Authenticated | null, read: () => Promise<unknown>) {
  if (who?.via !== "session") throw new AppError(403, "forbidden", "Sign in to admin on the computer that is to be a till.");
  const owner = { ...ctx, actor: who.actor, current: who.current };
  const made = await trustTill(owner, await allowed(owner, "owner", read));
  await signOut(ctx, sessionToken(request) ?? "");
  return { made, cookies: [tillCookie(made.token), clearedCookie()] };
}

/** Adds the approver whose PIN a till sent. Nobody else can send one. */
async function withApprover(ctx: TenantContext, request: Request): Promise<TenantContext> {
  const pin = request.headers.get("x-approver-pin");
  if (!ctx.device || pin === null) return ctx;
  requireUnlocked(ctx, request);
  const approver = await approverFrom(ctx, pin);
  // The till may have locked or changed hands while the PIN was being checked.
  requireUnlocked(ctx, request);
  return { ...ctx, approver };
}

/** Till control and state work only while this computer is still a till, whatever person arrived signed in. */
function tillControl(ctx: TenantContext): TenantContext {
  if (!ctx.device) return ctx;
  const device = ctx.device;
  return {
    ...ctx,
    current: () => (stillTill(ctx) ? { id: device.id, name: device.name, role: "associate" } : null),
  };
}

async function api(ctx: TenantContext, request: Request, url: URL): Promise<Response> {
  const path = url.pathname.slice("/api".length);
  const posWrite = find(POS_WRITES, path);
  const restoreCopy = matchPath("/admin/backup/copies/:id/restore", path);
  checkMethod(request, find(READS, path), API_UPLOADS.includes(path) || TILL_POSTS.includes(path) ? EXACT : restoreCopy ? { params: restoreCopy } : posWrite ?? find(ACTION_TABLE, path), "That address");
  if (reading(request)) {
    const found = find(READS, path)!;
    // A locked till reads only what it needs to stay ready: no customers, receipts or drawer.
    if (ctx.device && path.startsWith("/pos/") && !LOCKED_READS.includes(path)) requireUnlocked(ctx, request);
    const readCtx = ctx.device && path === "/till/state" ? tillControl(ctx) : ctx;
    requireRole(readCtx, found.access);
    const result = await found.value(readCtx, found.params, url);
    const response = result instanceof Response ? result : json(result);
    const renewed = path === "/till/state" ? renewedTillCookie(request) : null;
    if (renewed) response.headers.append("set-cookie", renewed);
    return response;
  }
  if (TILL_POSTS.includes(path)) {
    const control = ctx.device ? tillControl(ctx) : ctx;
    const input = await allowed(control, "associate", () => readJson(request));
    return json(await (path === "/till/unlock" ? unlock(control, input) : path === "/till/pin" ? changePin(control, input) : lock(control, input)));
  }
  if (path === "/edi/inbound") {
    const result = await receive(ctx, await allowed(ctx, "manager", () => readBody(request, MAX_X12_BYTES)), url.searchParams.get("filename"));
    return json(result, result.duplicate ? 200 : 201);
  }
  if (path === "/pos/sales") {
    const requireTill = () => {
      if (!stillTill(ctx)) throw new AppError(401, "unauthorized", "This computer is no longer a till.");
    };
    const bytes = ctx.device
      ? await (async () => {
          requireTill();
          const body = await readBody(request, MAX_FORM_BYTES);
          requireTill();
          return body;
        })()
      : await allowed(ctx, "associate", () => readBody(request, MAX_FORM_BYTES));
    // A till may send a sale later, after someone else unlocked it: it says who rang it.
    const named = ctx.device && tillSettings(ctx).pins ? request.headers.get("x-till-staff") : null;
    const rung = named === null ? null : rungUnder(ctx, named);
    const acting = rung ?? (ctx.device ? ctx.actor : null);
    // Everything the sale writes goes under that one person, whoever is signed in by now.
    const { status, body } = await recordSale(
      acting ? { ...ctx, actor: acting, current: () => (stillTill(ctx) ? acting : null) } : ctx,
      request.headers.get("idempotency-key"),
      bytes,
    );
    return json(body, status);
  }
  if (path === "/pos/refunds") {
    const bytes = await allowed(ctx, "associate", () => readBody(request, MAX_FORM_BYTES));
    requireUnlocked(ctx, request);
    const acting = await withApprover(ctx, request);
    const { status, body } = await recordRefund(acting, request.headers.get("idempotency-key"), bytes);
    return json(body, status);
  }
  if (posWrite) {
    const input = await allowed(ctx, posWrite.access, () => readJson(request));
    requireUnlocked(ctx, request);
    const { status, body } = posWrite.value(await withApprover(ctx, request), posWrite.params.id ?? "", input);
    return json(body, status);
  }
  if (path === "/admin/backup/restore") {
    requireRole(ctx, "owner");
    const file = readPieces(request, MAX_BACKUP_BYTES);
    try {
      return json(await restoreBackup(ctx, file, { confirm: url.searchParams.get("confirm") }));
    } catch (error) {
      for await (const _ of file); // refused before it was read: see `readPieces`
      throw error;
    }
  }
  if (restoreCopy) {
    const input = await allowed(ctx, "owner", () => readJson(request));
    const confirm = typeof input === "object" && input !== null ? (input as { confirm?: unknown }).confirm : undefined;
    return json(await restoreStoredBackup(ctx, restoreCopy.id!, { confirm }));
  }
  if (path === "/import/preview") return json(await previewImport(ctx, await allowed(ctx, "owner", () => readImportForm(request))));
  const found = find(ACTION_TABLE, path)!;
  const input = await allowed(ctx, found.access, () => readJson(request));
  if (typeof input !== "object" || input === null || Array.isArray(input)) throw new AppError(400, "bad_json", "Send a JSON object.");
  const { result, status } = await found.value.run(ctx, found.params, input as Record<string, unknown>);
  return json(result, status);
}

const MAX_FIELD_BYTES = 10_000;

async function receive(ctx: TenantContext, bytes: Uint8Array, filename: string | null) {
  const result = await ingestFile(ctx, { bytes, filename: (filename || "upload.edi").replace(/[^\x20-\x7e]|[\\/]/g, "_").slice(0, 200), source: "upload" });
  if (!getSendHold(ctx)) await flushOutbound(ctx); // the 997 it just queued
  return result;
}

async function fieldText({ body }: FormPart): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of body) {
    size += chunk.length;
    if (size > MAX_FIELD_BYTES) throw new AppError(400, "bad_form", "The form could not be read.");
    chunks.push(chunk);
  }
  return new TextDecoder().decode(await new Blob(chunks as Uint8Array<ArrayBuffer>[]).arrayBuffer());
}

async function submit(ctx: TenantContext, request: Request, url: URL, path: string): Promise<Response> {
  if (path === "/edi/inbound") {
    const file = (await allowed(ctx, "manager", () => readForm(request, MAX_UPLOAD_BYTES))).get("file");
    if (file === null || typeof file === "string" || !file.size) return redirect("/admin/edi/inbound", "error", "Choose a file to upload.");
    const result = await receive(ctx, new Uint8Array(await file.arrayBuffer()), file.name);
    if (result.duplicate) return redirect(`/admin/edi/files/${result.file_id}`, "ok", "This exact file was already here, so nothing changed.");
    if (result.status === "held") return redirect(`/admin/edi/files/${result.file_id}`, "error", "The file is stored but was not processed. See why below.");
    if (result.status === "processed") {
      const heldDocs = getFile(ctx, result.file_id).transactions.filter((t) => t.status === "held").length;
      if (heldDocs > 0) {
        return redirect(
          `/admin/edi/files/${result.file_id}`,
          "error",
          `The file was read, but ${heldDocs === 1 ? "1 document is held and needs" : `${heldDocs} documents are held and need`} review below.`,
        );
      }
    }
    return redirect(`/admin/edi/files/${result.file_id}`, "ok", "The file is processed.");
  }
  if (path === "/backups/restore") {
    requireRole(ctx, "owner");
    let received: ReceivedBackup | null = null, problem: AppError | null = invalid("file", "Choose a backup file."), confirm = "";
    try {
      // The file comes before the store's name, so it is set aside until that is known.
      for await (const part of formParts(request, MAX_RESTORE_FORM_BYTES)) {
        if (part.name === "confirm") confirm = await fieldText(part);
        else if (part.name === "file" && part.filename && !received) {
          problem = null;
          try { received = await receiveBackup(ctx, part.body); } catch (error) {
            // One the page can show, unless there is no reading the rest of the form.
            if (!(error instanceof AppError) || error.code === "too_large" || error.code === "bad_form") throw error;
            problem = error;
          }
        }
      }
      try {
        if (problem) throw problem;
        putBack(ctx, received!, { confirm });
      } catch (error) {
        if (!(error instanceof AppError)) throw error;
        return page(await backups(ctx, shell(ctx, request, "/admin/backups"), { values: { confirm }, errors: error.fields, message: error.message }), error.status);
      }
    } finally {
      received?.file.discard();
    }
    return redirect("/admin/edi", "ok", "The backup is restored. Nothing goes to any supplier until you release the hold below.");
  }
  const restoreCopy = matchPath("/backups/copies/:id/restore", path);
  if (restoreCopy) {
    const form = await allowed(ctx, "owner", () => readForm(request, MAX_FORM_BYTES)), confirm = form.get("confirm");
    try {
      await restoreStoredBackup(ctx, restoreCopy.id!, { confirm });
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      const values = { confirm: typeof confirm === "string" ? confirm : "", copy_id: restoreCopy.id! };
      return page(await backups(ctx, shell(ctx, request, "/admin/backups"), { values, errors: error.fields, message: error.message }), error.status);
    }
    return redirect("/admin/edi", "ok", "The backup is restored. Nothing goes to any supplier until you release the hold below.");
  }
  const found = find(ACTION_TABLE, path);
  if (!found) throw notFound("That page");
  const form = await allowed(ctx, found.access, () => readForm(request));
  let values = formValues(form), tree = formTree(form);
  // Secret fields must never be written back into an HTML form when re-rendering after an error.
  for (const secretField of ["pin", "credential", "credential_key", "credential_passphrase", "secret"]) delete values[secretField];
  // An action with a screen at its own route is a form: it can be shown again with what was typed.
  const own = SCREENS.find(([pattern]) => pattern === found.value.path);
  const screen = own && find([own], path);
  const show = async (state: FormState, status: number): Promise<Response> => {
    const body = await screen!.value(ctx, shell(ctx, request, url.pathname), screen!.params, url, state);
    return body instanceof Response ? body : page(body, status);
  };
  let prepared: ReturnType<NonNullable<Action["prepare"]>> | null = null;
  try {
    prepared = found.value.prepare?.(ctx, values) ?? null;
    if (prepared) {
      const checking = values.step === "check";
      values = prepared.values;
      const next = new FormData();
      for (const [name, value] of Object.entries(values)) next.append(name, value);
      tree = formTree(next);
      if (checking) return await show(prepared, 200);
      if (prepared.errors.paste) return await show({ ...prepared, message: "Nothing was saved. Please fix the following" }, 422);
    }
    const input = found.value.form ? found.value.form(tree, found.params) : tree;
    const outcome = await found.value.run(ctx, found.params, input as Record<string, unknown>);
    if (outcome.page) return page(outcome.page(shell(ctx, request, url.pathname)));
    return redirect(outcome.next, "ok", outcome.notice);
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    if (error.status === 409 && found.value.onConflict) return redirect(found.value.onConflict, "error", error.message);
    // Actions without a form of their own are buttons.
    if (!screen || found.params.id === "owner" || (error.status === 404 && path !== "/catalogue/tax-class")) return redirect(path.startsWith("/setup") ? "/admin/setup/publish" : backTo(path), "error", error.message);
    const errors = found.value.formErrors?.(tree, error.fields, found.params) ?? error.fields;
    return show({ values, errors: { ...errors, ...prepared?.errors }, message: error.message, ...(prepared ? { notes: prepared.notes } : {}) }, error.status);
  }
}
/** Where a failed button came from: `/edi/outbound/x/release` -> its detail page. */
function backTo(path: string): string {
  const reorderRun = matchPath("/edi/reorder/runs/:id/lines", path) ?? matchPath("/edi/reorder/runs/:id/drafts", path);
  if (reorderRun) return `/admin/edi/reorder?run=${reorderRun.id}`;
  if (path.startsWith("/edi/reorder")) return "/admin/edi/reorder";
  if (path === "/approvals" || path === "/till-settings" || path.startsWith("/tills") || path.startsWith("/staff/owner/")) return "/admin/staff";
  const parent = path.split("/").slice(0, -1).join("/");
  return find(SCREENS, parent) ? `/admin${parent}` : parent.startsWith("/shop/orders") ? "/admin/shop/orders" : parent.startsWith("/books") ? "/admin/books" : parent.startsWith("/edi/orders") ? "/admin/edi/orders" : parent.startsWith("/edi/transactions") ? "/admin/edi/inbound" : "/admin/edi";
}

async function admin(ctx: TenantContext, request: Request, url: URL): Promise<Response> {
  const path = url.pathname.slice("/admin".length);
  const screen = find(SCREENS, path);
  const restoreCopy = matchPath("/backups/copies/:id/restore", path);
  const action = path === "/edi/inbound" || path === "/backups/restore" ? EXACT : restoreCopy ? { params: restoreCopy } : find(ACTION_TABLE, path);
  // A setup step that exists is spelled out on both sides, though the routes say `:step`.
  const step = SETUP_STEPS.includes(screen?.params.step as SetupStep);
  checkMethod(request, step || path === "" || path === "/" || path === "/setup" ? EXACT : screen, step && action ? EXACT : action, "That page");
  if ((path === "" || path === "/") && ctx.actor?.role !== "owner") return seeOther("/admin/edi");
  if (path === "" || path === "/") return seeOther(getSetup(ctx).published_at ? "/admin/edi" : `/admin/setup/${getSetup(ctx).current}`);
  if (path === "/setup") return seeOther(`/admin/setup/${getSetup(ctx).current}`);
  if (request.method === "POST") return submit(ctx, request, url, path);
  requireRole(ctx, screen!.access);
  const body = await screen!.value(ctx, shell(ctx, request, url.pathname), screen!.params, url, NO_FORM);
  if (body instanceof Response) return body;
  const response = page(body);
  if (readNotice(request)) response.headers.append("set-cookie", `${NOTICE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict`);
  return response;
}

const asset = (body: string, type: string): Response => new Response(body, { headers: { "content-type": `${type}; charset=utf-8`, "cache-control": "private, max-age=300" } });

/** The public store. It answers every path that is not the API's or the admin's, and signs nobody in. */
function shop(ctx: TenantContext, request: Request, url: URL): Response | Promise<Response> {
  if (readSetting(ctx.sql, "setup.published_at") === null) return page(closedStorePage(storeName(ctx)), url.pathname === "/" ? 200 : 404);
  return createStorefront({ source: storefrontSource(ctx, url.origin), orders: orderPort(ctx), now: () => ctx.now() }).fetch(request)
    .catch((error: unknown) => closedForTax(ctx, url.pathname, error));
}

export async function handleTenant(ctx: TenantContext, request: Request): Promise<Response> {
  const url = new URL(request.url);
  const isApi = url.pathname.startsWith("/api/");
  let tillId: string | null = null;
  const stamp = (response: Response): Response => {
    if (!isApi || !tillId) return response;
    response.headers.set("x-till-id", tillId);
    const seq = tillSeq(ctx, tillId);
    if (seq !== null) response.headers.set("x-till-seq", String(seq));
    return response;
  };
  try {
    if (url.pathname === "/admin/app.css" || url.pathname === "/admin/app.js") only(request, "GET", "HEAD");
    if (url.pathname === "/admin/app.css") return asset(`${ADMIN_CSS}\n${brandCss(readSetting<{ accent: string }>(ctx.sql, "setup.brand")?.accent ?? "#1f4b3f")}`, "text/css");
    if (url.pathname === "/admin/app.js") return asset(ADMIN_JS, "text/javascript");
    if (url.pathname === "/pos" || url.pathname.startsWith("/pos/")) return posApp(request);
    if (!isApi && url.pathname !== "/admin" && !url.pathname.startsWith("/admin/"))
      return await shop(ctx, request, url);

    const who = await authenticate(ctx, request);
    tillId = who?.device?.id ?? null;
    if (who?.via !== "key") assertSameOrigin(request);
    if ((url.pathname === "/api/tills" || url.pathname === "/admin/tills") && request.method === "POST") {
      const form = url.pathname === "/admin/tills";
      const { made, cookies } = await makeTill(ctx, request, who, async () => (form ? Object.fromEntries(await readForm(request)) : readJson(request)));
      const response = form ? seeOther("/pos/") : json({ id: made.id, name: made.name }, 201);
      for (const cookie of cookies) response.headers.append("set-cookie", cookie);
      return stamp(response);
    }
    if (url.pathname === "/admin/login") { only(request, "GET", "HEAD", "POST"); return await login(ctx, request, who !== null); }
    if (url.pathname === "/api/auth/sign-in") { only(request, "POST"); return stamp(await signInWithJson(ctx, request)); }
    if (!who) {
      if (isApi) throw new AppError(401, "unauthorized", "Sign in, or send a sign-in key as a bearer token.");
      return seeOther("/admin/login");
    }
    if (url.pathname === "/admin/logout") {
      only(request, "POST");
      await signOut(ctx, sessionToken(request) ?? "");
      const response = seeOther("/admin/login");
      response.headers.append("set-cookie", clearedCookie());
      return response;
    }
    const acting: TenantContext = { ...ctx, actor: who.actor, current: who.current, ...(who.device ? { device: who.device } : {}) };
    return stamp(await (isApi ? api(acting, request, url) : admin(acting, request, url)));
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    const response = failed(ctx, url, isApi, error);
    if (error instanceof MethodError) response.headers.set("allow", error.allow);
    if (error instanceof RateLimitError) response.headers.set("retry-after", String(error.retryAfterSeconds));
    return stamp(response);
  }
}

function failed(ctx: TenantContext, url: URL, isApi: boolean, error: AppError): Response {
  // The till reads `error` as a code and shows `message` to the cashier.
  if (url.pathname.startsWith("/api/pos/")) {
    const response = json({ error: error.code, message: error.message }, error.status);
    // A wrong approver PIN that starts a wait says how long.
    if (error.fields.seconds) response.headers.set("retry-after", error.fields.seconds);
    return response;
  }
  if (isApi) return errorJson(error);
  return page(errorPage({ status: error.status, title: error.status === 404 ? "Page not found" : "That did not work", message: error.message, store_name: storeName(ctx) }), error.status);
}

async function signInWithJson(ctx: TenantContext, request: Request): Promise<Response> {
  const { key } = (await readJson(request) ?? {}) as { key?: unknown };
  const { token, expires_at, actor } = await signIn(ctx, typeof key === "string" ? key.trim() : "");
  const response = json({ actor, expires_at });
  response.headers.append("set-cookie", sessionCookie(token, expires_at));
  return response;
}

async function login(ctx: TenantContext, request: Request, signedIn: boolean): Promise<Response> {
  // Only the literal `till`, never an address, so sign-in cannot be used to send someone elsewhere.
  const nextPage = (value: unknown) => (value === "till" ? { next: "till" as const } : {});
  const target = (next: { next?: "till" }) => (next.next ? "/pos/" : "/admin");
  if (request.method !== "POST") {
    const next = nextPage(new URL(request.url).searchParams.get("next"));
    return signedIn ? seeOther(target(next)) : page(loginPage({ store_name: storeName(ctx), ...next }));
  }
  const form = await readForm(request), key = form.get("key"), next = nextPage(form.get("next"));
  try {
    const { token, expires_at } = await signIn(ctx, typeof key === "string" ? key.trim() : "");
    const response = seeOther(target(next));
    response.headers.append("set-cookie", sessionCookie(token, expires_at));
    return response;
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    return page(loginPage({ store_name: storeName(ctx), error: error.message, ...next }), error.status);
  }
}
