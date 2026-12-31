// Turning a pasted list of ISBNs into order lines, with what the catalogue and the directory know.
import { matchCanadianDistributor, MAX_850_LINES, normalizeIsbn } from "@endpaper/edi";
import { z } from "zod";
import { getItem } from "../catalogue/items.ts";
import type { TenantContext } from "../context.ts";
import { AppError } from "../errors.ts";
import { nextPoNumber } from "./orders.ts";
import { invalid, parseInput } from "./partners.ts";
import { closedCopies, lineProgress, openLineCopies, receivedCopies } from "./reconcile.ts";

const MAX_COPIES = 999_999;
const TOO_MANY = `An order can have at most ${MAX_850_LINES} titles.`;

export interface ListLine { isbn13: string; qty: number }
export interface ListProblem { text: string; message: string }

/** An ISBN alone. Anything else, such as a price add-on after a space, is not stripped to make it one. */
function isbnOf(typed: string): string | null {
  const compact = typed.replace(/[\s-]/g, "");
  // Eighteen unbroken digits are a scanned barcode with its add-on.
  return /^(\d{9}[\dXx]|\d{13})$/.test(compact) || /^\d{18}$/.test(typed) ? normalizeIsbn(compact) : null;
}

const NOT_ISBN = "This is not a valid ISBN.";
const BAD_COPIES = `Copies must be a whole number from 1 to ${MAX_COPIES}.`;

/** One line as its ISBN and copies, or what is wrong with it. */
function readLine(line: string): ListLine | string {
  const cells = line.split(/[,;\t]/).map((cell) => cell.trim().replace(/^"(.*)"$/, "$1").trim());
  let isbn13: string | null, copies: string;
  if (cells.slice(1).some(Boolean)) {
    // A third cell is never ignored: `1,000` must not order one copy.
    if (cells.slice(2).some(Boolean)) return "Use one title per line: the ISBN, then the copies, such as 9780000000019, 3.";
    isbn13 = isbnOf(cells[0]!);
    copies = cells[1] || "1";
  } else {
    const whole = isbnOf(cells[0]!);
    if (whole) return { isbn13: whole, qty: 1 };
    const [, head, times, last] = /^(.*?\S)\s+(?:([x×])\s*)?(\S+)$/i.exec(cells[0]!) ?? [];
    if (head === undefined) return NOT_ISBN;
    // A 978 number cut to ten digits is a mistyped ISBN-13, not an ISBN-10 followed by copies.
    isbn13 = /^97[89]\d{7}[\dX]$/i.test(head.replace(/[\s-]/g, "")) ? null : isbnOf(head);
    if (isbn13 && !times && /^\d{5}$/.test(last!)) return "Five digits after an ISBN read as a price code. For that many copies, put a comma before the number.";
    copies = last!;
  }
  if (!isbn13) return NOT_ISBN;
  const qty = /^\d+$/.test(copies) ? Number(copies) : 0;
  return qty >= 1 && qty <= MAX_COPIES ? { isbn13, qty } : BAD_COPIES;
}

export function parseIsbnList(text: string): { lines: ListLine[]; problems: ListProblem[]; merged: ListLine[] } {
  const found = new Map<string, ListLine>(), repeated = new Set<ListLine>(), problems: ListProblem[] = [];
  let first = true;
  for (const line of text.split(/\r\n?|\n/)) {
    if (!line.trim()) continue;
    // Only a line that names its column is a heading, such as `ISBN13, Qty`. A title typed by mistake is a problem.
    const heading = first && /^\W*(?:isbn|ean|barcode)(?:\W?1[03])?(?!\w)\D*$/i.test(line);
    first = false;
    if (heading) continue;
    const read = readLine(line.trim());
    if (typeof read === "string") { problems.push({ text: line, message: read }); continue; }
    const before = found.get(read.isbn13);
    if (!before) found.set(read.isbn13, read);
    else if (before.qty + read.qty > MAX_COPIES) problems.push({ text: line, message: `This title adds up to more than ${MAX_COPIES} copies.` });
    else { before.qty += read.qty; repeated.add(before); }
  }
  return { lines: [...found.values()], problems, merged: [...repeated] };
}

export interface IsbnLookup {
  isbn13: string;
  in_catalogue: boolean;
  title: string | null;
  contributors: string[] | null;
  publisher: string | null;
  price_cents: number | null;
  on_hand: number | null;
  held: number;
  free: number | null;
  /** Copies currently on open live supplier orders (excluding received, substituted and closed short). */
  on_order: number;
  /** Only when the publisher's name is exactly a directory name: the directory holds no ISBNs. */
  distributor: { id: string; name: string } | null;
  partner_ids: string[];
}

/** Copies still on the way for this ISBN across open live supplier orders. */
export function onOrderCopies(ctx: TenantContext, isbn13: string): number {
  const rows = ctx.sql.all<{ id: string; ordered: number }>(
    `SELECT o.id, sum(l.qty) AS ordered
     FROM order_lines l INDEXED BY order_lines_isbn
     JOIN orders o ON o.id = l.order_id
     JOIN partners p ON p.id = o.partner_id
     WHERE l.isbn13 = ? AND o.counted = 0 AND o.status IN ('sent', 'acknowledged', 'shipping', 'invoiced') AND p.environment <> 'sandbox'
     GROUP BY o.id`,
    isbn13,
  );
  let total = 0;
  for (const row of rows) {
    const p = lineProgress(ctx, row.id).get(isbn13);
    const rec = receivedCopies(ctx, row.id).get(isbn13) ?? 0;
    const cl = closedCopies(ctx, row.id).get(isbn13) ?? 0;
    total += openLineCopies(row.ordered, p?.substituted ?? 0, rec, cl);
  }
  return total;
}

export function lookupIsbn(ctx: TenantContext, isbn13: string): IsbnLookup {
  const item = getItem(ctx.sql, isbn13);
  const distributor = item?.publisher ? matchCanadianDistributor(item.publisher) : null;
  return {
    isbn13, in_catalogue: item !== null, title: item?.title ?? null, contributors: item?.contributors ?? null,
    publisher: item?.publisher ?? null, price_cents: item?.price_cents ?? null, on_hand: item?.on_hand ?? null,
    held: item?.held ?? 0, free: item?.free ?? null,
    on_order: onOrderCopies(ctx, isbn13),
    distributor: distributor && { id: distributor.id, name: distributor.name },
    partner_ids: distributor ? ctx.sql.all<{ id: string }>("SELECT id FROM partners WHERE distributor_id = ? ORDER BY id", distributor.id).map((row) => row.id) : [],
  };
}

const previewSchema = z.object({
  text: z.string({ error: "Paste a list of ISBNs." }),
  currency: z.enum(["CAD", "USD"], { error: "Choose CAD or USD." }).default("CAD"),
});

export function previewOrder(ctx: TenantContext, input: unknown) {
  const { text, currency } = parseInput(previewSchema, input);
  const { lines, problems, merged } = parseIsbnList(text);
  if (lines.length > MAX_850_LINES) throw invalid("text", TOO_MANY);
  return {
    // Catalogue prices are Canadian.
    lines: lines.map(({ isbn13, qty }) => {
      const known = lookupIsbn(ctx, isbn13);
      return { ...known, qty, price_cents: currency === "CAD" ? known.price_cents : null };
    }),
    problems,
    merged,
  };
}

/** The number the new-order screen offers, when one can be chosen. */
export function suggestedPoNumber(ctx: TenantContext, partnerId?: string): string | undefined {
  const partner = partnerId ? ctx.sql.get<{ max_po_length: number }>("SELECT max_po_length FROM partners WHERE id = ?", partnerId) : null;
  try {
    return nextPoNumber(ctx, partner?.max_po_length);
  } catch (error) {
    if (error instanceof AppError) return undefined;
    throw error;
  }
}

export interface PreparedForm {
  values: Record<string, string>;
  errors: Record<string, string>;
  notes: string[];
}

const count = (n: number, one: string): string => `${n} ${one}${n === 1 ? "" : "s"}`;
const copiesOf = (n: number): string => `${n} ${n === 1 ? "copy" : "copies"}`;
const short = (text: string): string => (text.length > 60 ? `${text.slice(0, 60)}…` : text);

/** Add the pasted titles to the order form's rows and fill what the catalogue knows. Saves nothing. */
export function prepareOrderForm(ctx: TenantContext, posted: Record<string, string>): PreparedForm {
  const values = { ...posted }, errors: Record<string, string> = {}, notes: string[] = [];
  const at = (row: number, field: string) => `lines.${row}.${field}`;
  const typed = (row: number, field: string) => values[at(row, field)]?.trim() ?? "";
  const used = (row: number) => ["isbn13", "qty", "unit_price", "description"].some((field) => typed(row, field));
  const rows = () => [...new Set(Object.keys(values).flatMap((key) => /^lines\.(\d{1,4})\./.exec(key)?.[1] ?? []))]
    .map(Number).filter(used).sort((a, b) => a - b);

  const { lines, problems, merged } = parseIsbnList(values.paste ?? "");
  const onForm = new Map<string, number>();
  for (const row of rows()) {
    const isbn13 = normalizeIsbn(typed(row, "isbn13"));
    if (isbn13 && !onForm.has(isbn13)) onForm.set(isbn13, row);
  }
  if (rows().length + lines.filter((line) => !onForm.has(line.isbn13)).length > MAX_850_LINES) {
    errors.paste = `${TOO_MANY} Nothing from the list was added.`;
  } else {
    let added = 0, free = 0;
    for (const { isbn13, qty } of lines) {
      const row = onForm.get(isbn13);
      if (row === undefined) {
        while (used(free)) free += 1;
        Object.assign(values, { [at(free, "isbn13")]: isbn13, [at(free, "qty")]: String(qty), [at(free, "price_basis")]: typed(free, "price_basis") || "SR" });
        added += 1;
        continue;
      }
      const before = typed(row, "qty");
      const sum = before === "" ? qty : /^\d+$/.test(before) && Number(before) >= 1 ? Number(before) + qty : 0;
      if (sum >= 1 && sum <= MAX_COPIES) values[at(row, "qty")] = String(sum);
      else problems.push({ text: `${isbn13}, ${qty}`, message: `This title is already on line ${row + 1}. Correct the copies there.` });
    }
    // Only what could not be added stays in the box.
    values.paste = problems.map((problem) => problem.text).join("\n");
    if (problems.length) {
      const shown = problems.slice(0, 5).map((problem) => `“${short(problem.text)}”: ${problem.message}`).join(" ");
      errors.paste = `Fix or remove ${problems.length === 1 ? "this line" : "these lines"}. ${shown}${problems.length > 5 ? ` And ${problems.length - 5} more.` : ""}`;
    }
    if (added) notes.push(`Added ${count(added, "title")} from your list.`);
    if (merged.length) notes.push(`Listed more than once and added together: ${merged.map((line) => `${line.isbn13} (${copiesOf(line.qty)})`).join(", ")}.`);
  }

  const known: IsbnLookup[] = [];
  for (const row of rows()) {
    const isbn13 = normalizeIsbn(typed(row, "isbn13"));
    if (!isbn13) continue;
    const book = lookupIsbn(ctx, isbn13);
    known.push(book);
    if (!typed(row, "description") && book.title) values[at(row, "description")] = book.title.slice(0, 200);
    if (typed(row, "unit_price")) continue;
    const net = typed(row, "price_basis") === "NT", foreign = (values.currency || "CAD") !== "CAD";
    if (!net && !foreign && book.price_cents !== null && book.price_cents > 0) values[at(row, "unit_price")] = (book.price_cents / 100).toFixed(2);
    else {
      errors[at(row, "unit_price")] = !book.in_catalogue ? "Not in your catalogue. Enter the price."
        : net ? "Enter your net price. The catalogue only has list prices."
        : foreign ? "Catalogue prices are in Canadian dollars. Enter the price."
        : "Your catalogue has no price for this title. Enter the price.";
    }
  }

  const distributed = known.filter((book) => book.distributor);
  const titles = new Map<string, number>();
  for (const book of distributed) titles.set(book.distributor!.name, (titles.get(book.distributor!.name) ?? 0) + 1);
  if (titles.size) notes.push(`Distributors found: ${[...titles].map(([name, n]) => `${name} (${count(n, "title")})`).join(", ")}.`);

  if (values.step === "check") {
    const partnerId = distributed[0]?.partner_ids[0];
    if (!values.partner_id?.trim() && partnerId && distributed.every((book) => book.partner_ids.length === 1 && book.partner_ids[0] === partnerId)) {
      values.partner_id = partnerId;
      const { name } = ctx.sql.get<{ name: string }>("SELECT name FROM partners WHERE id = ?", partnerId)!;
      notes.push(`Supplier set to ${name}, your supplier for the distributor found.`);
    }
    notes.push("Nothing is saved yet.");
  }
  return { values, errors, notes };
}
