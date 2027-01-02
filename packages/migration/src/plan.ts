import { classifyBookTax } from "@endpaper/domain";
import { canonical, compare, sha256Hex } from "./canonical.ts";
import { IMPORT_KINDS, type Finding, type ImportKind } from "./finding.ts";
import {
  collapseDuplicates,
  parseFile,
  parseIdentifier,
  unwrapCell,
  type CatalogueRecord,
  type CreditRecord,
  type CustomerRecord,
  type FileInput,
  type InventoryRecord,
  type ItemRef,
  type ParsedFile,
  type ParsedRow,
  type ParseOptions,
  type SourceTotals,
} from "./records.ts";
import {
  catalogueKey,
  emptySnapshot,
  indexSnapshot,
  inventoryKey,
  snapshotFingerprint,
  type CreditEntry,
  type EntryOf,
  type InventoryEntry,
  type Snapshot,
  type Wanted,
} from "./snapshot.ts";

export const MAX_BATCH_SIZE = 1000;

// The same characters parseIdentifier reads without removing a label or wrapper.
const PLAIN_ISBN = /^\d[\d\s-]*[\dXx]$/;

export interface PlanOptions extends ParseOptions {
  /** Let opening balances replace non-zero existing stock or credit. */
  allow_existing_balances?: boolean | undefined;
  batch_size?: number | undefined;
}

export interface PlanInput {
  files: Partial<Record<ImportKind, FileInput>>;
  /** Or a reader of just the records these files can match, for a store too large to hold whole. */
  existing?: Snapshot | ((wanted: Wanted) => Snapshot) | undefined;
  options?: PlanOptions | undefined;
}

export type Operation = {
  [K in ImportKind]: {
    entity: K;
    key: string;
    /** Source line. Not part of the plan id. */
    line: number;
  } & ({ action: "create"; before: null; after: EntryOf[K] } | { action: "update"; before: EntryOf[K]; after: EntryOf[K] });
}[ImportKind];

export interface Unchanged {
  entity: ImportKind;
  key: string;
}

export interface Blocked {
  entity: ImportKind;
  /** Empty when the row could not be read far enough to have one. */
  key: string;
  line: number;
  codes: string[];
  raw: string[];
}

export interface FileSummary
  extends Pick<ParsedFile, "kind" | "name" | "encoding" | "delimiter" | "header" | "mapped" | "unmapped" | "row_count"> {}

export interface Plan {
  plan_id: string;
  snapshot_fingerprint: string;
  batch_size: number;
  /** Creates and updates, in the order they are applied. */
  operations: Operation[];
  creates: Operation[];
  updates: Operation[];
  unchanged: Unchanged[];
  blocked: Blocked[];
  totals: SourceTotals;
  files: FileSummary[];
  findings: Finding[];
  error_count: number;
  warning_count: number;
}

export function changedFields(before: object, after: object): Record<string, { before: unknown; after: unknown }> {
  const changes: Record<string, { before: unknown; after: unknown }> = {};
  for (const [field, value] of Object.entries(after)) {
    const old = (before as Record<string, unknown>)[field] ?? null;
    if (canonical(old) !== canonical(value)) changes[field] = { before: old, after: value };
  }
  return changes;
}

/** A blank or absent value never erases what the store already has. */
function mergeProvided<T extends object>(before: T | undefined, incoming: T): T {
  if (!before) return { ...incoming };
  const merged: Record<string, unknown> = { ...(before as Record<string, unknown>) };
  for (const [field, value] of Object.entries(incoming)) {
    if (value !== null) merged[field] = value;
  }
  return merged as T;
}

// The classifier ignores case and separators, so a change in only those is no change.
const term = (value: string | null) => (value ?? "").toLowerCase().replace(/[ _-]+/g, "-");

/**
 * An export carries no tax class, so the one staff chose stands unless a stated format or product type
 * changes what the details give, and the stored class is what the old details gave.
 * `disagrees` is the class the new details suggest where the stored one is kept; `replaced` is the class given up.
 */
function keptTaxClass(
  before: CatalogueRecord,
  after: CatalogueRecord,
): { tax_class: CatalogueRecord["tax_class"]; disagrees?: string; replaced?: string } {
  const classify = (item: CatalogueRecord) => classifyBookTax({ isbn: item.isbn13, format: item.format, product_type: item.product_type });
  const stored = before.tax_class;
  const next = classify(after);
  if (stored === "needs_review") return { tax_class: next.tax_class };
  const differs = (["format", "product_type"] as const).filter((f) => term(before[f]) !== term(after[f]));
  if (differs.length === 0) return { tax_class: stored };
  const kept = { tax_class: stored, ...(next.tax_class !== stored ? { disagrees: next.tax_class } : {}) };
  // Filling in a blank is not a change.
  if (differs.every((f) => term(before[f]) === "")) return kept;
  const old = classify(before);
  if (old.tax_class === next.tax_class) {
    // Staff who chose a class for one unsettled reason have not judged another.
    return next.tax_class === "needs_review" && old.reason !== next.reason ? kept : { tax_class: stored };
  }
  return stored === old.tax_class ? { tax_class: next.tax_class, replaced: stored } : kept;
}

/** Every identifier the planner below looks a stored record up by, the ISBN cell's other readings included. */
function wantedBy(parsed: { [K in ImportKind]?: ParsedFile<K> }): Wanted {
  const items = new Set<string>(), customers = new Set<string>(), cards = new Set<string>();
  const add = (set: Set<string>, ...values: (string | null | undefined)[]) => {
    for (const value of values) if (value) set.add(value);
  };
  for (const { record, isbn_cell } of [...(parsed.catalogue?.rows ?? []), ...(parsed.inventory?.rows ?? [])]) {
    add(items, record.isbn13, record.sku);
    if (!isbn_cell) continue;
    const read = parseIdentifier(isbn_cell);
    add(items, isbn_cell, unwrapCell(isbn_cell), ...(read.ok ? [read.value.isbn13, read.value.sku] : []));
  }
  for (const { record } of parsed.customers?.rows ?? []) {
    add(customers, record.source_id);
    add(cards, record.card_code);
  }
  for (const { record } of parsed.store_credit?.rows ?? []) {
    add(customers, record.customer_id);
    add(cards, record.card_code);
  }
  return { items: [...items], customers: [...customers], cards: [...cards] };
}

export async function planImport({ files, existing: given = emptySnapshot(), options = {} }: PlanInput): Promise<Plan> {
  const batch_size = options.batch_size ?? 500;
  if (!Number.isInteger(batch_size) || batch_size < 1 || batch_size > MAX_BATCH_SIZE) {
    throw new RangeError(`batch_size must be an integer from 1 to ${MAX_BATCH_SIZE}`);
  }

  const parsed: { [K in ImportKind]?: ParsedFile<K> } = {};
  for (const kind of IMPORT_KINDS) {
    const input = files[kind];
    if (input) parsed[kind] = parseFile(kind, input, options) as never;
  }

  const existing = typeof given === "function" ? given(wantedBy(parsed)) : given;

  const findings: Finding[] = [];
  const operations: Operation[] = [];
  const unchanged: Unchanged[] = [];
  const blocked: Blocked[] = [];
  const totals: SourceTotals = { units_on_hand: 0, stock_value_cents: 0, rows_without_cost: 0, store_credit_cents: 0, rows_not_counted: 0 };

  for (const kind of IMPORT_KINDS) {
    const file = parsed[kind];
    if (!file) continue;
    for (const finding of file.findings) findings.push(finding);
    for (const row of file.rejected) blocked.push({ entity: kind, key: "", line: row.line, codes: row.codes, raw: row.raw });
    for (const name of Object.keys(totals) as (keyof SourceTotals)[]) totals[name] += file.totals[name];
  }

  const block = (entity: ImportKind, key: string, rows: readonly ParsedRow<unknown>[], code: string, message: string, fix: string) => {
    const lines = rows.map((r) => r.line).sort((a, b) => a - b);
    findings.push({ severity: "error", code, message, fix, file: entity, line: lines.at(-1)! });
    for (const row of rows) blocked.push({ entity, key, line: row.line, codes: [code], raw: row.raw });
  };

  const dedupe = <T>(entity: ImportKind, rows: readonly ParsedRow<T>[], keyOf: (r: T) => string, exact = false) => {
    const result = collapseDuplicates(rows, keyOf, exact);
    for (const d of result.duplicates) {
      const [first, second] = [d.kept, d.dropped].sort((a, b) => a - b);
      findings.push({
        severity: "warning",
        code: "duplicate_row",
        message: d.identical
          ? `Lines ${first} and ${second} are identical and were counted once.`
          : `Lines ${first} and ${second} differ only in columns that are not imported and were counted once.`,
        fix: "Remove the repeated row.",
        file: entity,
        line: second!,
      });
    }
    for (const group of result.conflicts) {
      const lines = group.map((r) => r.line).sort((a, b) => a - b);
      const named = `${lines.slice(0, 10).join(", ")}${lines.length > 10 ? ` and ${lines.length - 10} more` : ""}`;
      block(entity, keyOf(group[0]!.record), group, "conflicting_rows", `Lines ${named} describe the same record differently.`, "Keep one row.");
    }
    return result.unique;
  };

  const commit = <K extends ImportKind>(entity: K, key: string, line: number, before: EntryOf[K] | undefined, after: EntryOf[K]) => {
    if (!before) operations.push({ entity, key, line, action: "create", before: null, after } as Operation);
    else if (Object.keys(changedFields(before, after)).length === 0) unchanged.push({ entity, key });
    else operations.push({ entity, key, line, action: "update", before, after } as Operation);
  };

  // Items already known, by both identifiers.
  const byIsbn = new Map<string, string>();
  const bySku = new Map<string, string>();
  const sharedSkus = new Set<string>();
  const isbnOf = new Map<string, string | null>();
  const remember = (key: string, ref: ItemRef) => {
    isbnOf.set(key, ref.isbn13);
    if (ref.isbn13) byIsbn.set(ref.isbn13, key);
    if (ref.sku) {
      if ((bySku.get(ref.sku) ?? key) !== key) sharedSkus.add(ref.sku);
      bySku.set(ref.sku, key);
    }
  };
  const existingItems = indexSnapshot(existing, "catalogue");
  for (const [key, item] of existingItems) remember(key, item);

  /** The key of the known item a reference points to, null if unknown, false if its two identifiers disagree. */
  const resolveItem = (ref: ItemRef): string | null | false => {
    const isbnHit = ref.isbn13 ? byIsbn.get(ref.isbn13) : undefined;
    if (ref.sku && sharedSkus.has(ref.sku) && isbnHit === undefined) return false;
    const skuHit = ref.sku && !sharedSkus.has(ref.sku) ? bySku.get(ref.sku) : undefined;
    if (isbnHit !== undefined && skuHit !== undefined && isbnHit !== skuHit) return false;
    // A SKU match must not move an unknown ISBN onto another book.
    if (ref.isbn13 && skuHit !== undefined && (isbnOf.get(skuHit) ?? ref.isbn13) !== ref.isbn13) return false;
    return isbnHit ?? skuHit ?? null;
  };

  /**
   * An earlier import may have stored an ISBN cell it could not read (label, wrapper or other dashes) as a SKU,
   * or have ignored it beside a SKU. Such a row is that item, under its stored identifiers.
   * Blocks and returns null if another item also matches.
   */
  const adopt = <T extends ItemRef>(entity: ImportKind, row: ParsedRow<T>, silent = false): ParsedRow<T> | null => {
    const { record, isbn_cell } = row;
    if (!isbn_cell) return row;
    const cell = unwrapCell(isbn_cell);
    const read = parseIdentifier(isbn_cell);
    const holdsIsbn = read.ok && read.value.isbn13 !== null;
    // Without an ISBN in it, the cell names the item only if it is the row's one identifier. "N/A" beside a SKU or ISBN does not.
    if (!holdsIsbn && (record.isbn13 !== null || record.sku !== cell)) return row;
    // Digits and hyphens were always read as an ISBN, so another item's equal SKU is a coincidence.
    const plain = holdsIsbn && PLAIN_ISBN.test(cell);
    const rawPlain = plain && cell === isbn_cell.trim();
    // A plain ISBN in the catalogue must not silently replace a SKU-only item's key; it is blocked as a re-key below.
    if (rawPlain && entity === "catalogue") return row;
    const warn = (code: string, message: string, fix: string) => {
      if (!silent) findings.push({ severity: "warning", code, message, fix, file: entity, line: row.line });
    };

    const hit = resolveItem(record);
    const written = (plain ? (rawPlain ? [] : [isbn_cell]) : [isbn_cell, cell]).find((sku) => sku !== record.isbn13 && sku !== record.sku && bySku.has(sku));
    if (written === undefined) {
      if (record.isbn13 === null || typeof hit !== "string" || isbnOf.get(hit) !== null) return row;
      warn("isbn_not_added", `This item is stored without an ISBN, so the row was matched by its SKU and ${record.isbn13} was not added.`, "Add the ISBN to the item.");
      return { ...row, record: { ...record, isbn13: null } };
    }
    const key = bySku.get(written)!;
    if (hit === key) return row;
    const isbn13 = isbnOf.get(key) ?? null;
    if (hit !== null || sharedSkus.has(written) || (isbn13 !== null && record.isbn13 !== null && isbn13 !== record.isbn13)) {
      if (!silent) block(entity, catalogueKey(record), [row], "identifier_conflict", "This ISBN and SKU are tied to different items.", "Make each SKU and ISBN point to one item.");
      return null;
    }
    if (record.isbn13 === null) {
      warn("sku_as_written", "This item's SKU is stored as the cell is written, so the row was matched to it.", "Correct the item's SKU.");
    } else {
      const dropped = record.sku === null ? "" : ` The row's own SKU, ${JSON.stringify(record.sku)}, was not stored.`;
      warn("sku_holds_isbn", `This item's SKU holds an ISBN, so the row was matched to it.${dropped}`, "Correct the item's SKU.");
    }
    return { ...row, record: { ...record, isbn13, sku: written } };
  };
  const adoptAll = <T extends ItemRef>(entity: ImportKind, rows: readonly ParsedRow<T>[]) => rows.flatMap((row) => adopt(entity, row) ?? []);

  /** The stored item key a row belongs to when it names a stored SKU-only item, else its own key. */
  const conflictKey = <T extends ItemRef>(row: ParsedRow<T>): string => {
    if (row.record.isbn13 !== null) {
      const hit = resolveItem(row.record);
      if (typeof hit === "string" && isbnOf.get(hit) === null) return hit;
    }
    return catalogueKey(row.record);
  };

  /** ISBNs a row offers for a stored SKU-only item, whether its ISBN was dropped on adoption or left on a plain row. */
  const isbnsByStoredKey = <T extends ItemRef>(rows: readonly ParsedRow<T>[]): Map<string, Set<string>> => {
    const isbns = new Map<string, Set<string>>();
    for (const row of rows) {
      if (!row.isbn_cell) continue;
      const read = parseIdentifier(row.isbn_cell);
      if (!read.ok || read.value.isbn13 === null) continue;
      if (row.record.isbn13 !== null) {
        const hit = resolveItem(row.record);
        if (typeof hit !== "string" || isbnOf.get(hit) !== null) continue;
      }
      const key = conflictKey(row);
      const set = isbns.get(key) ?? new Set<string>();
      isbns.set(key, set);
      set.add(read.value.isbn13);
    }
    return isbns;
  };

  const dropIsbnNotAdded = (entity: ImportKind, lines: ReadonlySet<number>) => {
    for (let i = findings.length - 1; i >= 0; i--) {
      const f = findings[i]!;
      if (f.file === entity && f.code === "isbn_not_added" && f.line !== undefined && lines.has(f.line)) {
        findings.splice(i, 1);
      }
    }
  };

  const blockedCatalogueKeys = new Set<string>();
  const separateConflictingIsbns = <T extends ItemRef>(
    entity: ImportKind,
    adopted: readonly ParsedRow<T>[],
    sharedConflicts: ReadonlySet<string> = new Set(),
  ): ParsedRow<T>[] => {
    // A row matched by its SKU alone drops its labelled ISBN, so different ISBNs on one stored SKU would fold into one item.
    const isbnsByKey = isbnsByStoredKey(adopted);
    const conflicted = new Set(sharedConflicts);
    for (const [key, set] of isbnsByKey) if (set.size > 1) conflicted.add(key);
    if (conflicted.size === 0) return [...adopted];
    const kept: ParsedRow<T>[] = [];
    const blockedByKey = new Map<string, ParsedRow<T>[]>();
    for (const row of adopted) {
      const key = conflictKey(row);
      if (!conflicted.has(key)) { kept.push(row); continue; }
      blockedByKey.set(key, [...(blockedByKey.get(key) ?? []), row]);
    }
    const blockedLines = new Set<number>();
    for (const [key, group] of blockedByKey) {
      for (const row of group) blockedLines.add(row.line);
      if (entity === "catalogue") blockedCatalogueKeys.add(key);
      block(entity, key, group, "identifier_conflict", "These rows give the same stored SKU different ISBNs.", "Keep one row, or correct the ISBNs.");
    }
    // Remove misleading sku-match warnings emitted for rows that are now blocked as conflicts.
    dropIsbnNotAdded(entity, blockedLines);
    return kept;
  };

  const catalogueAdopted = parsed.catalogue ? adoptAll("catalogue", parsed.catalogue.rows) : [];
  const inventoryProbe = parsed.inventory
    ? parsed.inventory.rows.flatMap((row) => adopt("inventory", row, true) ?? [])
    : [];
  const catalogueIsbns = isbnsByStoredKey(catalogueAdopted);
  const inventoryProbeIsbns = isbnsByStoredKey(inventoryProbe);
  const combinedIsbns = new Map<string, Set<string>>();
  for (const source of [catalogueIsbns, inventoryProbeIsbns]) {
    for (const [key, set] of source) {
      const combined = combinedIsbns.get(key) ?? new Set<string>();
      combinedIsbns.set(key, combined);
      for (const isbn of set) combined.add(isbn);
    }
  }
  const catalogueLocalConflictKeys = new Set([...catalogueIsbns].filter(([, set]) => set.size > 1).map(([key]) => key));
  const sharedConflictKeys = new Set([...combinedIsbns].filter(([, set]) => set.size > 1).map(([key]) => key));
  // Rows for keys already blocked as catalogue conflicts are blocked by the inventory loop with the catalogue message.
  const inventorySharedConflicts = new Set([...sharedConflictKeys].filter((key) => !catalogueLocalConflictKeys.has(key)));

  if (parsed.catalogue) {
    const kept = separateConflictingIsbns("catalogue", catalogueAdopted, sharedConflictKeys);
    const rows = dedupe<CatalogueRecord>("catalogue", kept, catalogueKey);
    const skuUses = new Map<string, Set<string>>();
    for (const { record } of rows) {
      if (record.sku) skuUses.set(record.sku, (skuUses.get(record.sku) ?? new Set()).add(catalogueKey(record)));
    }
    // Rows with different identifiers can still name the same existing item.
    const targets = new Map<string, number>();
    for (const { record } of rows) {
      const hit = resolveItem(record);
      if (typeof hit === "string") targets.set(hit, (targets.get(hit) ?? 0) + 1);
    }
    for (const row of rows) {
      const record = row.record;
      const hit = resolveItem(record);
      const before = typeof hit === "string" ? existingItems.get(hit) : undefined;
      // A different ISBN on a known SKU would re-key the item.
      const rekeys = before !== undefined && record.isbn13 !== null && record.isbn13 !== before.isbn13;
      const contested = typeof hit === "string" && targets.get(hit)! > 1;
      if (hit === false || rekeys || contested || (record.sku && skuUses.get(record.sku)!.size > 1)) {
        block("catalogue", catalogueKey(record), [row], "identifier_conflict", "This ISBN and SKU are tied to different items.", "Make each SKU and ISBN point to one item.");
        continue;
      }
      const after = mergeProvided<CatalogueRecord>(before, record);
      if (before) {
        const { tax_class, disagrees, replaced } = keptTaxClass(before, after);
        after.tax_class = tax_class;
        if (disagrees) {
          findings.push({
            severity: "warning",
            code: "tax_class_kept",
            message: `Line ${row.line}: these details suggest "${disagrees}", but the stored class "${tax_class}" was kept.`,
            fix: "Decide which class is right and set it on the item.",
            file: "catalogue",
            line: row.line,
          });
        }
        if (replaced) {
          findings.push({
            severity: "warning",
            code: "tax_class_changed",
            message: `Line ${row.line}: the format or product type changed, so the tax class changed from "${replaced}" to "${tax_class}".`,
            fix: "Check the item's tax class.",
            file: "catalogue",
            line: row.line,
          });
        }
      }
      commit("catalogue", before ? catalogueKey(before) : catalogueKey(record), row.line, before, after);
    }
    // Index again after planning, so one file row never matches another and replaced SKUs are forgotten.
    const planned = new Map(existingItems);
    for (const op of operations) if (op.entity === "catalogue") planned.set(op.key, op.after);
    byIsbn.clear();
    bySku.clear();
    sharedSkus.clear();
    isbnOf.clear();
    for (const [key, item] of planned) remember(key, item);
  }

  const existingCustomers = indexSnapshot(existing, "customers");
  const customers = new Set(existingCustomers.keys());
  const cards = new Map<string, string>();
  const sharedCards = new Set<string>();
  const indexCards = (people: Iterable<CustomerRecord>) => {
    cards.clear();
    sharedCards.clear();
    for (const { card_code, source_id } of people) {
      if (!card_code) continue;
      if (cards.has(card_code)) sharedCards.add(card_code);
      cards.set(card_code, source_id);
    }
  };
  indexCards(existingCustomers.values());

  if (parsed.customers) {
    const rows = dedupe<CustomerRecord>("customers", parsed.customers.rows, (c) => c.source_id);
    const cardUses = new Map<string, number>();
    for (const { record } of rows) if (record.card_code) cardUses.set(record.card_code, (cardUses.get(record.card_code) ?? 0) + 1);
    for (const row of rows) {
      const record = row.record;
      const before = existingCustomers.get(record.source_id);
      const owner = record.card_code && record.card_code !== before?.card_code ? cards.get(record.card_code) : undefined;
      if (record.card_code && (cardUses.get(record.card_code)! > 1 || owner !== undefined)) {
        block("customers", record.source_id, [row], "card_code_conflict", "This card code belongs to more than one customer.", "Give each customer their own card code.");
        continue;
      }
      const after = mergeProvided<CustomerRecord>(before, record);
      after.marketing_consent ??= false;
      commit("customers", record.source_id, row.line, before, after);
    }
    const planned = new Map(existingCustomers);
    for (const op of operations) if (op.entity === "customers") planned.set(op.key, op.after);
    for (const id of planned.keys()) customers.add(id);
    indexCards(planned.values());
  }

  const allow = options.allow_existing_balances === true;
  const blockBalance = (entity: ImportKind, key: string, row: ParsedRow<unknown>) =>
    block(
      entity,
      key,
      [row],
      "existing_balance",
      "A non-zero balance already exists, and this opening balance does not match it.",
      "Remove the row, or allow existing balances to replace it.",
    );

  if (parsed.inventory) {
    const resolved: ParsedRow<InventoryEntry>[] = [];
    for (const row of separateConflictingIsbns("inventory", adoptAll("inventory", parsed.inventory.rows), inventorySharedConflicts)) {
      const record: InventoryRecord = row.record;
      const item = resolveItem(record);
      if (item === null || item === false || blockedCatalogueKeys.has(item)) {
        const blockedByCatalogue = typeof item === "string" && blockedCatalogueKeys.has(item);
        block(
          "inventory",
          catalogueKey(record),
          [row],
          item === false || blockedByCatalogue ? "identifier_conflict" : "unknown_title",
          item === false
            ? "This ISBN and SKU are tied to different items."
            : blockedByCatalogue
              ? "The catalogue rows for this SKU give conflicting ISBNs."
              : "No title with this identifier is in the catalogue file or the existing data, or its catalogue row has errors.",
          item === false ? "Make each SKU and ISBN point to one item." : "Fix the catalogue first.",
        );
        if (item === false || blockedByCatalogue) dropIsbnNotAdded("inventory", new Set([row.line]));
        continue;
      }
      const { on_hand, location, unit_cost_cents } = record;
      resolved.push({ ...row, record: { item, location, on_hand, unit_cost_cents } });
    }
    const rows = dedupe<InventoryEntry>("inventory", resolved, (e) => inventoryKey(e.item, e.location), true);
    const before = indexSnapshot(existing, "inventory");
    const imported = new Set(rows.map((r) => inventoryKey(r.record.item, r.record.location)));
    // Stock held at locations the file does not mention would be counted twice.
    const elsewhere = new Set<string>();
    for (const [key, entry] of before) if (entry.on_hand !== 0 && !imported.has(key)) elsewhere.add(entry.item);
    for (const row of rows) {
      const record = row.record;
      const key = inventoryKey(record.item, record.location);
      const old = before.get(key);
      const changesStock = record.on_hand !== (old?.on_hand ?? 0);
      const onTop = old && old.on_hand !== 0 ? changesStock : elsewhere.has(record.item) && record.on_hand !== 0;
      if (onTop && !allow) blockBalance("inventory", key, row);
      else commit("inventory", key, row.line, old, mergeProvided<InventoryEntry>(old, record));
    }
  }

  if (parsed.store_credit) {
    const resolved: ParsedRow<CreditEntry>[] = [];
    for (const row of parsed.store_credit.rows) {
      const record: CreditRecord = row.record;
      const byId = record.customer_id && customers.has(record.customer_id) ? record.customer_id : undefined;
      const shared = record.card_code !== null && sharedCards.has(record.card_code);
      if (shared && record.customer_id === null) {
        block("store_credit", "", [row], "card_code_conflict", "This card code belongs to more than one customer.", "Name the customer id.");
        continue;
      }
      const byCard = record.card_code && !shared ? cards.get(record.card_code) : undefined;
      const mismatch = record.customer_id !== null && byCard !== undefined && byCard !== record.customer_id;
      const customer = record.customer_id !== null ? byId : byCard;
      if (mismatch || customer === undefined) {
        block(
          "store_credit",
          "",
          [row],
          mismatch ? "customer_mismatch" : "unknown_customer",
          mismatch
            ? "The customer id and card code belong to different customers."
            : "No matching customer is in the customers file or the existing data, or their row has errors.",
          "Fix the customer first.",
        );
        continue;
      }
      resolved.push({ ...row, record: { customer, balance_cents: record.balance_cents } });
    }
    const before = indexSnapshot(existing, "store_credit");
    for (const row of dedupe<CreditEntry>("store_credit", resolved, (e) => e.customer, true)) {
      const record = row.record;
      const old = before.get(record.customer);
      // Block overwriting any existing store-credit account whose balance differs — even when $0.00,
      // because a zero balance may mean previously imported credit was fully spent.
      if (old && old.balance_cents !== record.balance_cents && !allow) {
        blockBalance("store_credit", record.customer, row);
      } else commit("store_credit", record.customer, row.line, old, record);
    }
  }

  const order = (kind: ImportKind) => IMPORT_KINDS.indexOf(kind);
  const byKey = (a: { entity: ImportKind; key: string }, b: { entity: ImportKind; key: string }) =>
    order(a.entity) - order(b.entity) || compare(a.key, b.key);
  operations.sort(byKey);
  unchanged.sort(byKey);
  blocked.sort((a, b) => order(a.entity) - order(b.entity) || a.line - b.line);
  findings.sort(
    (a, b) =>
      (a.file ? order(a.file) : -1) - (b.file ? order(b.file) : -1) ||
      (a.line ?? 0) - (b.line ?? 0) ||
      compare(a.code, b.code) ||
      compare(a.column ?? "", b.column ?? "") ||
      compare(a.message, b.message),
  );

  const plan: Plan = {
    plan_id: "",
    snapshot_fingerprint: await snapshotFingerprint(existing),
    batch_size,
    operations,
    creates: operations.filter((op) => op.action === "create"),
    updates: operations.filter((op) => op.action === "update"),
    unchanged,
    blocked,
    totals,
    files: IMPORT_KINDS.flatMap((kind) => {
      const file = parsed[kind];
      if (!file) return [];
      const { name, encoding, delimiter, header, mapped, unmapped, row_count } = file;
      return [{ kind, name, encoding, delimiter, header, mapped, unmapped, row_count }];
    }),
    findings,
    error_count: findings.filter((f) => f.severity === "error").length,
    warning_count: findings.filter((f) => f.severity === "warning").length,
  };
  plan.plan_id = await planId(plan);
  return plan;
}

/** Covers what would be written and what was refused, but no line numbers or file order. */
export function planId(plan: Plan): Promise<string> {
  return sha256Hex(
    canonical({
      version: 1,
      snapshot_fingerprint: plan.snapshot_fingerprint,
      batch_size: plan.batch_size,
      operations: plan.operations.map(({ entity, key, action, before, after }) => ({ entity, key, action, before, after })),
      unchanged: plan.unchanged,
      blocked: plan.blocked.map(({ entity, key, codes, raw }) => canonical({ entity, key, codes: [...codes].sort(compare), raw })).sort(compare),
      totals: plan.totals,
      fatal: plan.findings.filter((f) => f.fatal).map((f) => canonical({ file: f.file, code: f.code })).sort(compare),
    }),
  );
}
