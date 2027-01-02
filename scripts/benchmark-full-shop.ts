// Full-size synthetic bookshop benchmark (not part of npm test).
// Seeds 20,000 titles, 50,000 till sales, 500 supplier orders, and 5,000 customers
// into a real Worker + SQLite Durable Object via Miniflare, then times user-facing operations
// with real Durable Object `rowsRead` counts and response byte sizes.
//
// Backup and restore are timed last, each in a Workers runtime started for it alone, with the most memory
// that process used above what it held when idle (Linux only). That counts SQLite and garbage not yet
// collected along with what was needed, and the runtime here enforces no limit, so read it as an upper
// bound to compare between versions, not as the 128 MB a deployed Worker may use.
//
// Run: npx tsx scripts/benchmark-full-shop.ts [--quick] [--json]
import { performance } from "node:perf_hooks";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { parseCatalogue } from "../packages/pos/src/catalogue.ts";
import {
  addCashTender,
  addItem,
  addStandaloneCardTender,
  buildSale,
  cartTotals,
  emptyCart,
  settle,
  storeDate,
  type SaleDocument,
} from "../packages/pos/src/sale.ts";
import { parseScan } from "../packages/pos/src/scan.ts";
import { openStore } from "../packages/pos/src/store.ts";
import { MAX_BACKUP_BYTES } from "../packages/worker/src/backup.ts";
import { Browser } from "../packages/worker/test/support/browser.ts";
import { deploy, PROFILE, type Deployment, type Reply, type Store } from "../packages/worker/test/support/deployment.ts";

const require = createRequire(import.meta.url);
const { IDBFactory, IDBKeyRange } = require("fake-indexeddb") as { IDBFactory: new () => IDBFactory; IDBKeyRange: typeof globalThis.IDBKeyRange };
globalThis.IDBKeyRange ??= IDBKeyRange;

// Deterministic PRNG (Mulberry32) so every run uses the exact same synthetic shop.
function makeRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const rng = makeRng(84_2026);
const pick = <T>(arr: readonly T[]): T => arr[Math.floor(rng() * arr.length)]!;
const randInt = (min: number, max: number): number => min + Math.floor(rng() * (max - min + 1));

function synthIsbn13(seq: number): string {
  const core = `9780${String(seq).padStart(8, "0")}`;
  let sum = 0;
  for (let i = 0; i < 12; i += 1) sum += Number(core[i]) * (i % 2 === 0 ? 1 : 3);
  return core + ((10 - (sum % 10)) % 10);
}

function synthSan(sixDigits: string): string {
  let sum = 0;
  for (let i = 0; i < 6; i += 1) sum += Number(sixDigits[i]) * (7 - i);
  const rem = (11 - (sum % 11)) % 11;
  return sixDigits + (rem === 10 ? "X" : String(rem));
}

function shiftDate(date: string, deltaDays: number): string {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + deltaDays)).toISOString().slice(0, 10);
}

function localToday(timezone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const get = (t: string) => parts.find((p) => p.type === t)!.value;
  return `${get("year")}-${get("month")}-${get("day")}`;
}

const ADJECTIVES = [
  "Northern", "Coastal", "Quiet", "Autumn", "Silver", "Cedar", "Winter", "Harbour", "Prairie", "Copper",
  "Distant", "Golden", "Hidden", "Wild", "Broken", "Bright", "Cold", "First", "Last", "Gentle",
  "Maple", "Iron", "Blue", "Crimson", "Paper", "Glass", "Stone", "River", "Forest", "Salt",
] as const;
const NOUNS = [
  "Harbour", "Lantern", "River", "Atlas", "Orchard", "Almanac", "Garden", "Beacon", "Compass", "Meadow",
  "Voyage", "Chronicle", "Valley", "Island", "Bridge", "Canyon", "Mirror", "Shadow", "Timber", "Horizon",
  "Notebook", "Station", "Trail", "Glacier", "Tide", "Cabin", "Field", "Market", "Shore", "Birch",
] as const;
const FRENCH_TITLES = [
  "Les Jardins de l'Hiver", "La Rivière Claire", "Étoiles du Nord", "Mémoires d'Érable", "Le Phare Silencieux",
] as const;
const FIRST_NAMES = [
  "Claire", "David", "Amélie", "Noah", "Priya", "Martin", "Sophie", "Owen", "Nadia", "Liam",
  "Hélène", "Samuel", "Maya", "Lucas", "Farah", "Thomas", "Céline", "Ethan", "Keiko", "Daniel",
] as const;
const LAST_NAMES = [
  "Tremblay", "Fraser", "Roy", "Bouchard", "Campbell", "Gagnon", "Patel", "MacLeod", "Lavoie", "Chen",
  "Bélanger", "Stewart", "Morin", "Reid", "Côté", "Murray", "Gauthier", "Grant", "Pelletier", "Sato",
] as const;
const PUBLISHERS = [
  "Maple Press", "Harbour House Books", "Cedarline Publishing", "Northstar Editions", "Boreal Imprint",
  "Silver Birch Press", "Prairie Ink", "Beacon Literary", "Granite Books", "Tidewater Press",
] as const;
const CITIES = ["Halifax", "Dartmouth", "Sydney", "Truro", "Wolfville", "Lunenburg", "Antigonish", "Yarmouth"] as const;
const FORMATS = ["paperback", "hardcover", "trade paperback", "board book", "audiobook"] as const;
const SUPPLIERS = [
  { name: "Maple Book Distribution", code: "200001" },
  { name: "Harbour Wholesale Books", code: "200002" },
  { name: "Northstar Press Group", code: "200003" },
  { name: "Cedarline Distribution", code: "200004" },
  { name: "Boreal Literary Agency", code: "200005" },
] as const;

interface TimingRow {
  operation: string;
  ms: number;
  rowsRead: number | null;
  bytes: number;
  status: number | string;
  note?: string | undefined;
}

const args = process.argv.slice(2);
const QUICK = args.includes("--quick");
const JSON_OUT = args.includes("--json");

const COUNTS = QUICK
  ? { titles: 2_000, sales: 2_500, orders: 50, customers: 500, busyDaySales: 60 }
  : { titles: 20_000, sales: 50_000, orders: 500, customers: 5_000, busyDaySales: 300 };

async function checkedSql(dep: Deployment, store: Store, query: string, ...bindings: (string | number | null)[]) {
  const res = await dep.sql(store, query, ...bindings);
  if (res === null || (typeof res === "object" && !Array.isArray(res))) {
    throw new Error(`SQL failed: ${JSON.stringify(res)}\nQuery prefix: ${query.slice(0, 120)}`);
  }
  return res;
}

async function execBatch(
  dep: Deployment,
  store: Store,
  statements: { query: string; bindings?: (string | number | null)[] }[],
): Promise<void> {
  // Batch via multi-row INSERTs inside the DO helper.
  for (const s of statements) {
    await checkedSql(dep, store, s.query, ...(s.bindings ?? []));
  }
}

function sqlLiteral(value: string | number | null): string {
  if (value === null) return "NULL";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "NULL";
  return `'${value.replaceAll("'", "''")}'`;
}

async function execBulkInsert(
  dep: Deployment,
  store: Store,
  prefix: string,
  rows: readonly (readonly (string | number | null)[])[],
  chunkSize = 200,
): Promise<void> {
  const maxBytes = 60_000;
  let i = 0;
  while (i < rows.length) {
    const parts: string[] = [];
    let size = prefix.length + 10;
    while (i < rows.length && parts.length < chunkSize) {
      const tuple = `(${rows[i]!.map(sqlLiteral).join(",")})`;
      if (parts.length > 0 && size + tuple.length + 1 > maxBytes) break;
      parts.push(tuple);
      size += tuple.length + 1;
      i += 1;
    }
    await checkedSql(dep, store, `${prefix} VALUES ${parts.join(",")}`);
  }
}

async function seedShop(dep: Deployment, store: Store, today: string, busyDate: string) {
  const seedStart = performance.now();

  // Configure store via real API so settings are 100% authentic.
  const profRes = await store.post("/setup/profile", PROFILE);
  if (profRes.status >= 300) throw new Error(`setup/profile: ${profRes.status} ${profRes.text}`);

  const taxRes = await store.post("/setup/tax", {
    gst_hst_registered: true,
    gst_hst_number: "123456782RT0001",
    confirmed: true,
  });
  if (taxRes.status >= 300) throw new Error(`setup/tax: ${taxRes.status} ${taxRes.text}`);

  const brandRes = await store.post("/setup/brand", {
    display_name: "Northern Leaf Books",
    tagline: "Independent bookselling on the coast.",
    accent: "#1f4e5f",
  });
  if (brandRes.status >= 300) throw new Error(`setup/brand: ${brandRes.status} ${brandRes.text}`);

  const acctRes = await store.post("/setup/accounting", {
    export: "borealbooks",
    source_tenant: "northern-leaf-books",
    legal_entity_ref: "northern-leaf-ltd",
    start_date: shiftDate(today, -400),
  });
  if (acctRes.status >= 300) throw new Error(`setup/accounting: ${acctRes.status} ${acctRes.text}`);

  // Create 5 live manual suppliers.
  const partnerIds: string[] = [];
  for (let i = 0; i < SUPPLIERS.length; i += 1) {
    const sup = SUPPLIERS[i]!;
    const san = synthSan(sup.code);
    const made = await store.post("/edi/partners/new", {
      name: sup.name,
      san,
      mailbox_id: `M${sup.code}`,
      environment: "production",
      transport: { kind: "manual" },
      supports_multi_st: true,
      documents: ["850", "855", "856", "810", "997"],
      auto_997: true,
    });
    if (made.status >= 300) throw new Error(`partner ${sup.name}: ${made.status} ${made.text}`);
    const pid = made.body.id as string;
    await store.post(`/edi/partners/${pid}/confirm-san`, { confirmed: true });
    await store.post(`/edi/partners/${pid}/activate`, {});
    partnerIds.push(pid);
  }

  const pubRes = await store.post("/setup/publish", {});
  if (pubRes.status >= 300) throw new Error(`publish: ${pubRes.status} ${pubRes.text}`);

  // --- 1. Titles (20,000) + FTS5 + Inventory ---
  const titles: {
    id: number;
    isbn13: string;
    sku: string;
    title: string;
    author: string;
    publisher: string;
    price_cents: number;
    tax_class: "book" | "standard" | "zero" | "needs_review";
    pub_date: string;
    on_hand: number | null;
  }[] = [];

  const rareTitle = "Quicksilver Astrolabe of Lunenburg";
  const rareAuthor = "Élodie Marchessault";

  const catRows: (string | number | null)[][] = [];
  const ftsRows: (string | number | null)[][] = [];
  const invRows: (string | number | null)[][] = [];
  let listedCount = 0;

  for (let i = 1; i <= COUNTS.titles; i += 1) {
    const isbn13 = synthIsbn13(i);
    const sku = `NL-${String(i).padStart(5, "0")}`;
    const isRare = i === 1234;
    const isFrench = !isRare && i % 20 === 0;
    const title = isRare
      ? rareTitle
      : isFrench
        ? `${pick(FRENCH_TITLES)} ${i}`
        : `${pick(ADJECTIVES)} ${pick(NOUNS)} ${i}`;
    const author = isRare ? rareAuthor : `${pick(FIRST_NAMES)} ${pick(LAST_NAMES)}`;
    const publisher = pick(PUBLISHERS);
    const format = pick(FORMATS);
    const roll = rng();
    const tax_class: "book" | "standard" | "zero" | "needs_review" =
      i <= 250 && i % 25 === 0
        ? "needs_review"
        : roll < 0.0125
          ? "needs_review"
          : roll < 0.025
            ? "zero"
            : roll < 0.075
              ? "standard"
              : "book";
    const price_cents = tax_class === "standard" ? randInt(899, 4999) : randInt(1299, 4499);
    const daysAgo = randInt(10, 1800);
    const pub_date = shiftDate(today, -daysAgo);
    const uncounted = rng() < 0.05;
    const on_hand = uncounted ? null : rng() < 0.2 ? 0 : rng() < 0.03 ? -1 : randInt(1, 18);

    titles.push({ id: i, isbn13, sku, title, author, publisher, price_cents, tax_class, pub_date, on_hand });
    catRows.push([
      i,
      isbn13,
      isbn13,
      sku,
      title,
      JSON.stringify([author]),
      publisher,
      format,
      tax_class === "book" ? "book" : "merchandise",
      price_cents,
      tax_class,
      pub_date,
      on_hand,
      0,
      `${shiftDate(today, -randInt(5, 365))}T12:00:00.000Z`,
    ]);
    if (tax_class !== "needs_review") {
      listedCount += 1;
      ftsRows.push([i, title, author, publisher]);
    }
    if (on_hand !== null) {
      const unitCost = Math.round(price_cents * 0.6);
      if (i % 5 === 0 && on_hand > 2) {
        const back = 1;
        invRows.push([isbn13, "floor", on_hand - back, unitCost]);
        invRows.push([isbn13, "backroom", back, unitCost]);
      } else {
        invRows.push([isbn13, "floor", on_hand, unitCost]);
      }
    }
  }

  await execBulkInsert(
    dep,
    store,
    "INSERT INTO catalogue_items (id, key, isbn13, sku, title, contributors, publisher, format, product_type, price_cents, tax_class, publication_date, on_hand, held, created_at)",
    catRows,
    120,
  );
  await execBulkInsert(
    dep,
    store,
    "INSERT INTO catalogue_search (rowid, title, contributors, publisher)",
    ftsRows,
    250,
  );
  await execBulkInsert(
    dep,
    store,
    "INSERT INTO inventory (item, location, on_hand, unit_cost_cents)",
    invRows,
    300,
  );
  await execBatch(dep, store, [
    {
      query: "INSERT INTO counters (name, value) VALUES ('catalogue:listed', ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value",
      bindings: [listedCount],
    },
  ]);

  // --- 2. Customers (5,000) + store credit accounts (~500) ---
  const custRows: (string | number | null)[][] = [];
  const svAcctRows: (string | number | null)[][] = [];
  const svEntryRows: (string | number | null)[][] = [];
  let svOpen = 0;
  let svBalance = 0;
  let svActive = 0;

  for (let i = 1; i <= COUNTS.customers; i += 1) {
    const cid = `cust-${String(i).padStart(5, "0")}`;
    const first = pick(FIRST_NAMES);
    const last = pick(LAST_NAMES);
    const name = `${first} ${last}`;
    const email = `reader${i}@example.test`;
    const city = pick(CITIES);
    custRows.push([
      cid,
      `CARD-${String(i).padStart(5, "0")}`,
      name,
      email,
      `902-555-${String(i % 10000).padStart(4, "0")}`,
      `${randInt(1, 999)} Example St`,
      city,
      "NS",
      `B3H ${randInt(1, 9)}A${randInt(1, 9)}`,
      i % 2,
    ]);
    if (i % 10 === 0) {
      const bal = randInt(500, 10000);
      svActive += 1;
      svOpen += 1;
      svBalance += bal;
      const acctId = `sv_sc_${i}`;
      const ts = `${shiftDate(today, -randInt(10, 300))}T15:00:00.000Z`;
      svAcctRows.push([acctId, `SC-${svActive}`, "store_credit", "active", cid, null, null, bal, null, null, 0, ts, ts]);
      svEntryRows.push([`sve_sc_${i}`, svActive, `seed-sc-${i}`, 0, acctId, "store_credit", "import", bal, bal, ts.slice(0, 10), ts, null, null, "Imported store credit balance"]);
    }
  }
  await execBulkInsert(
    dep,
    store,
    "INSERT INTO customers (source_id, card_code, name, email, phone, address, city, province, postal_code, marketing_consent)",
    custRows,
    180,
  );
  await execBulkInsert(
    dep,
    store,
    "INSERT INTO stored_value_accounts (id, account_number, kind, status, customer_id, code_hash, code_last4, balance_cents, replaced_by, replaces_id, restore_flagged, created_at, updated_at)",
    svAcctRows,
    150,
  );
  await execBulkInsert(
    dep,
    store,
    "INSERT INTO stored_value_entries (id, seq, command_id, entry_index, account_id, kind, entry_type, delta_cents, balance_after_cents, business_date, created_at, actor_id, actor_name, reason)",
    svEntryRows,
    150,
  );
  await execBatch(dep, store, [
    {
      query: "UPDATE stored_value_summary SET active_count = ?, open_count = ?, balance_cents = ? WHERE kind = 'store_credit'",
      bindings: [svActive, svOpen, svBalance],
    },
    { query: "INSERT INTO counters (name, value) VALUES ('sv_store_credit', ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value", bindings: [svActive] },
    { query: "INSERT INTO counters (name, value) VALUES ('sv_entry', ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value", bindings: [svActive] },
  ]);

  // --- 3. Supplier orders (500) + order_lines + received + facts + receipts ---
  const sellableTitles = titles.filter((t) => t.tax_class !== "needs_review");
  const orderRows: (string | number | null)[][] = [];
  const orderLineRows: (string | number | null)[][] = [];
  const orderReceivedRows: (string | number | null)[][] = [];
  const receiptRows: (string | number | null)[][] = [];
  const txRows: (string | number | null)[][] = [];
  const txOrderRows: (string | number | null)[][] = [];
  const fileRows: (string | number | null)[][] = [];
  const factRows: (string | number | null)[][] = [];
  const invDocRows: (string | number | null)[][] = [];

  let openOrderId = "";
  let openOrderIsbn = "";

  for (let i = 1; i <= COUNTS.orders; i += 1) {
    const id = `po_seed_${String(i).padStart(5, "0")}`;
    const partnerId = partnerIds[(i - 1) % partnerIds.length]!;
    const poNumber = `NL-${2000 + i}`;
    const daysAgo = Math.floor(((COUNTS.orders - i) / COUNTS.orders) * 350);
    const orderDate = shiftDate(today, -daysAgo);
    const createdAt = `${orderDate}T14:00:00.000Z`;
    const isOpen = i > COUNTS.orders - Math.max(4, Math.floor(COUNTS.orders * 0.08));
    const isDraft = i === COUNTS.orders;
    const status = isDraft
      ? "draft"
      : isOpen
        ? i % 3 === 0
          ? "invoiced"
          : i % 3 === 1
            ? "shipping"
            : "sent"
        : i % 10 === 0
          ? "closed"
          : "complete";
    const counted = status === "complete" || status === "closed" ? 1 : 0;
    const lineCount = randInt(8, 16);
    let unitCount = 0;

    const chosenLines: { lineNo: number; title: (typeof titles)[number]; qty: number; netCents: number }[] = [];
    const seenIsbn = new Set<string>();
    for (let l = 1; l <= lineCount; l += 1) {
      let t = pick(sellableTitles);
      while (seenIsbn.has(t.isbn13)) t = pick(sellableTitles);
      seenIsbn.add(t.isbn13);
      const qty = randInt(1, 5);
      unitCount += qty;
      const netCents = Math.max(100, Math.round(t.price_cents * 0.6));
      chosenLines.push({ lineNo: l, title: t, qty, netCents });
      orderLineRows.push([id, l, t.isbn13, t.title.slice(0, 120), qty, "NT", netCents]);
    }

    if (isOpen && !isDraft && status === "sent" && !openOrderId) {
      openOrderId = id;
      openOrderIsbn = chosenLines[0]!.title.isbn13;
    }

    orderRows.push([
      id,
      partnerId,
      poNumber,
      orderDate,
      "CAD",
      "O",
      null,
      null,
      status,
      lineCount,
      unitCount,
      0,
      "[]",
      null,
      null,
      null,
      createdAt,
      createdAt,
      counted,
    ]);

    if (status === "complete" || status === "closed") {
      for (const ln of chosenLines) {
        orderReceivedRows.push([id, ln.title.isbn13, ln.qty]);
      }
      if (daysAgo <= 60) {
        const rcId = `rc_seed_${String(i).padStart(5, "0")}`;
        const rcLines = chosenLines.slice(0, 4).map((ln) => ({
          isbn13: ln.title.isbn13,
          title: ln.title.title,
          quantity: ln.qty,
          on_hand: Math.max(1, ln.title.on_hand ?? ln.qty),
          held: 0,
          free: Math.max(1, ln.title.on_hand ?? ln.qty),
          on_order: true,
          added: false,
          needs_review: false,
        }));
        const rcResult = {
          id: rcId,
          command_id: `cmd_${rcId}`,
          order_id: id,
          po_number: poNumber,
          order_status: status,
          reference: `Box ${i}`,
          unit_count: rcLines.reduce((s, l) => s + l.quantity, 0),
          lines: rcLines,
          received_at: createdAt,
          actor_id: null,
          actor_name: null,
          voided_at: null,
          voided_by_id: null,
          voided_by_name: null,
        };
        receiptRows.push([rcId, `cmd_${rcId}`, id, "{}", JSON.stringify(rcResult), createdAt]);
      }
    }

    // Add applied 810 invoice facts on ~half of completed orders so Friday Reorder checks order_facts realistically.
    if (status === "complete" && i % 2 === 0) {
      const fid = `file_inv_${i}`;
      const tid = `tx_inv_${i}`;
      const invNum = `INV-${10000 + i}`;
      fileRows.push([fid, "inbound", partnerId, `${invNum}.edi`, 1024, `sha_${i}`.padEnd(64, "0"), "upload", null, "processed", null, "SUP", "STORE", String(i), "[]", createdAt]);
      txRows.push([tid, fid, partnerId, `wk_${i}`, "810", "0001", String(i), "applied", null, invNum, JSON.stringify([poNumber]), "[]", createdAt]);
      txOrderRows.push([id, tid]);
      let totalCents = 0;
      chosenLines.forEach((ln, idx) => {
        totalCents += ln.netCents * ln.qty;
        factRows.push([id, tid, idx + 1, "810", ln.title.isbn13, 0, 0, 0, 0, 0, ln.qty, String(ln.netCents), "100", String(ln.title.price_cents), "100", "CAD"]);
      });
      invDocRows.push([tid, partnerId, invNum, orderDate, "CAD", JSON.stringify([poNumber]), totalCents, 0, "matched", createdAt]);
    }
  }

  await execBulkInsert(
    dep,
    store,
    "INSERT INTO orders (id, partner_id, po_number, order_date, currency, backorder, promo_code, cancel_after, status, line_count, unit_count, exception_count, exceptions, outbound_id, st02, ack_result, created_at, updated_at, counted)",
    orderRows,
    120,
  );
  await execBulkInsert(
    dep,
    store,
    "INSERT INTO order_lines (order_id, line_no, isbn13, description, qty, price_basis, unit_price_cents)",
    orderLineRows,
    250,
  );
  await execBulkInsert(
    dep,
    store,
    "INSERT INTO order_received (order_id, isbn13, received)",
    orderReceivedRows,
    300,
  );
  if (receiptRows.length) {
    await execBulkInsert(
      dep,
      store,
      "INSERT INTO receipts (id, command_id, order_id, body, result, received_at)",
      receiptRows,
      80,
    );
  }
  await execBulkInsert(
    dep,
    store,
    "INSERT INTO files (id, direction, partner_id, filename, byte_length, sha256, source, transport_object_id, status, hold_reason, sender_id, receiver_id, isa13, findings, received_at)",
    fileRows,
    100,
  );
  await execBulkInsert(
    dep,
    store,
    "INSERT INTO transactions (id, file_id, partner_id, wire_key, st01, st02, gs06, status, hold_reason, reference, po_numbers, findings, received_at)",
    txRows,
    100,
  );
  await execBulkInsert(
    dep,
    store,
    "INSERT INTO transaction_orders (order_id, transaction_id)",
    txOrderRows,
    300,
  );
  await execBulkInsert(
    dep,
    store,
    "INSERT INTO order_facts (order_id, transaction_id, ordinal, st01, isbn13, shipping, backordered, cancelled, substituted, shipped, invoiced, net_numerator, net_denominator, list_numerator, list_denominator, currency)",
    factRows,
    200,
  );
  await execBulkInsert(
    dep,
    store,
    "INSERT INTO invoices (transaction_id, partner_id, invoice_number, invoice_date, currency, po_numbers, total_cents, residual_cents, match, received_at)",
    invDocRows,
    150,
  );
  await execBatch(dep, store, [
    { query: "INSERT INTO settings (key, value, updated_at) VALUES ('orders.last_po_number', ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", bindings: [JSON.stringify(`NL-${2000 + COUNTS.orders}`), `${today}T12:00:00.000Z`] },
  ]);

  // --- 4. Till sales (50,000) across 365 days, plus a busy day (`busyDate`) with a closed drawer ---
  const storeProfile = {
    name: PROFILE.store_name,
    address: [PROFILE.street, `${PROFILE.city}, ${PROFILE.province}  ${PROFILE.postal_code}`],
    gst_hst_number: "123456782RT0001",
    province: "NS" as const,
    time_zone: PROFILE.timezone,
  };

  // Precompute real SaleDocument helper via `buildSale` for exact tax accuracy.
  const makeRealSale = (seq: number, soldAtIso: string, linesInput: (typeof titles)[number][], cash: boolean): SaleDocument => {
    let cart = emptyCart();
    for (const t of linesInput) {
      cart = addItem(cart, {
        sku: t.sku,
        isbn: t.isbn13,
        barcode: null,
        title: t.title,
        unit_cents: t.price_cents,
        tax_class: t.tax_class as "book" | "standard" | "zero",
      });
    }
    const sold_at = new Date(soldAtIso);
    const totals = cartTotals(cart, storeProfile.province, storeDate(sold_at, storeProfile.time_zone), storeProfile.gst_hst_number);
    const tendered = cash
      ? addCashTender(cart, settle(totals.total_cents, [{ kind: "cash", tendered_cents: 0 }]).cash_due_cents)
      : addStandaloneCardTender(cart, totals.total_cents, `AP${String(seq).padStart(6, "0")}`);
    const built = buildSale(tendered, {
      sale_id: `sale-${String(seq).padStart(6, "0")}`,
      register_id: seq % 2 === 0 ? "R1" : "R2",
      receipt_number: `${seq % 2 === 0 ? "R1" : "R2"}-${String(seq).padStart(6, "0")}`,
      sold_at,
      store: storeProfile,
    });
    if (!built.ok) throw new Error(`buildSale failed: ${JSON.stringify(built.error)}`);
    return built.sale;
  };

  // Cache single-line SaleDocument tax math template (verified via buildSale) for super-fast 50k generation.
  const saleRows: (string | number | null)[][] = [];
  const busyStartIso = `${busyDate}T13:00:00.000Z`;
  const busyEndIso = `${shiftDate(busyDate, 1)}T01:00:00.000Z`;

  // Closed drawer on busyDate for R1 so `buildJournal` also exercises `drawerDay` / `cashOf`.
  await execBatch(dep, store, [
    {
      query: "INSERT INTO drawers (id, drawer_number, register_id, starts_at, ends_at, opening_cents, counted_cents, left_cents, business_date, previous_id, clock_off, late_at) VALUES (?, 'D-1', 'R1', ?, ?, 20000, 20000, 20000, ?, NULL, 0, NULL)",
      bindings: ["dr_busy_r1", busyStartIso, busyEndIso, busyDate],
    },
    {
      query: "INSERT INTO drawer_events (command_id, drawer_id, kind, cents, left_cents, opening_cents, reason, business_date, received_at, actor_id, actor_name, request) VALUES ('dr_open_1', 'dr_busy_r1', 'open', 20000, NULL, NULL, 'Morning open', ?, ?, NULL, NULL, '{}')",
      bindings: [busyDate, busyStartIso],
    },
  ]);

  let seq = 0;
  // Busy day sales (all real buildSale calls!)
  for (let i = 0; i < COUNTS.busyDaySales; i += 1) {
    seq += 1;
    const minuteOffset = Math.floor((i / COUNTS.busyDaySales) * 660);
    const soldAt = new Date(Date.parse(busyStartIso) + (minuteOffset + 1) * 60_000).toISOString();
    const numLines = i % 5 === 0 ? 3 : i % 2 === 0 ? 2 : 1;
    const chosen: (typeof titles)[number][] = [];
    for (let k = 0; k < numLines; k += 1) chosen.push(pick(sellableTitles));
    const sale = makeRealSale(seq, soldAt, chosen, i % 3 === 0);
    saleRows.push([
      sale.sale_id,
      sale.register_id,
      sale.receipt_number,
      sale.sold_at,
      sale.business_date,
      sale.totals.tax_cents,
      sale.totals.total_cents,
      JSON.stringify(sale),
      sale.sold_at,
    ]);
  }

  // Remaining historical sales across 364 days using fast exact NS 2026 rates (verified against buildSale once).
  const refSale = makeRealSale(999_999, `${shiftDate(today, -10)}T16:00:00.000Z`, [
    { ...sellableTitles[0]!, tax_class: "book", price_cents: 2000 },
  ], false);
  const bookComp = refSale.totals.tax_components[0]!;
  const stdRefSale = makeRealSale(999_998, `${shiftDate(today, -10)}T16:00:00.000Z`, [
    { ...sellableTitles[0]!, tax_class: "standard", price_cents: 2000 },
  ], false);
  const stdComp = stdRefSale.totals.tax_components[0]!;
  const applyRate = (cents: number, rateTenthsBp: number): number => Math.floor((cents * rateTenthsBp + 50_000) / 100_000);
  const roundCash = (cents: number): number => {
    const mod = cents % 5;
    return mod === 0 ? 0 : mod <= 2 ? -mod : 5 - mod;
  };

  // Bias a ~20% "bestsellers" pool so Friday Reorder sees realistic repeat sales (1,000–2,000 suggested titles).
  const bestsellerPool = sellableTitles.slice(0, Math.min(1_200, sellableTitles.length));
  const historicalCount = COUNTS.sales - COUNTS.busyDaySales;
  for (let i = 0; i < historicalCount; i += 1) {
    seq += 1;
    const daysAgo = 2 + Math.floor((i / historicalCount) * 362);
    const bDate = shiftDate(today, -daysAgo);
    const hour = 13 + (i % 10);
    const min = i % 60;
    const soldAt = `${bDate}T${String(hour).padStart(2, "0")}:${String(min).padStart(2, "0")}:00.000Z`;
    const t = rng() < 0.55 ? pick(bestsellerPool) : pick(sellableTitles);
    const price = t.price_cents;
    const cash = i % 3 === 0;
    let taxCents = 0;
    let components: SaleDocument["totals"]["tax_components"] = [];
    if (t.tax_class === "book") {
      const gross = applyRate(price, bookComp.rate_tenths_bp);
      const rebate = bookComp.rebate_cents > 0 ? Math.floor((price * (bookComp.rate_tenths_bp - 50_000) + 50_000) / 100_000) : 0;
      const collected = gross - rebate;
      taxCents = collected;
      components = [{ kind: bookComp.kind, jurisdiction: bookComp.jurisdiction, rate_tenths_bp: bookComp.rate_tenths_bp, base_cents: price, gross_cents: gross, rebate_cents: rebate, collected_cents: collected }];
    } else if (t.tax_class === "standard") {
      const gross = applyRate(price, stdComp.rate_tenths_bp);
      taxCents = gross;
      components = [{ kind: stdComp.kind, jurisdiction: stdComp.jurisdiction, rate_tenths_bp: stdComp.rate_tenths_bp, base_cents: price, gross_cents: gross, rebate_cents: 0, collected_cents: gross }];
    }
    const total = price + taxCents;
    const cashRounding = cash ? roundCash(total) : 0;
    const reg = i % 2 === 0 ? "R1" : "R2";
    const saleId = `sale-${String(seq).padStart(6, "0")}`;
    const receiptNo = `${reg}-${String(seq).padStart(6, "0")}`;
    const body: SaleDocument = {
      schema: "endpaper.pos_sale/1",
      sale_id: saleId,
      register_id: reg,
      receipt_number: receiptNo,
      sold_at: soldAt,
      business_date: bDate,
      currency: "CAD",
      store: storeProfile,
      lines: [{
        line_id: "L1",
        sku: t.sku,
        isbn: t.isbn13,
        barcode: null,
        title: t.title,
        unit_cents: price,
        tax_class: t.tax_class as "book" | "standard" | "zero",
        quantity: 1,
        discount: null,
        discount_cents: 0,
        net_cents: price,
        tax_cents: taxCents,
        note: "",
      }],
      totals: {
        subtotal_cents: price,
        discount_cents: 0,
        tax_cents: taxCents,
        total_cents: total,
        cash_rounding_cents: cashRounding,
        tax_components: components,
      },
      tenders: cash
        ? [{ kind: "cash", tendered_cents: total + cashRounding }]
        : [{ kind: "card", amount_cents: total, approval_ref: `AP${String(seq).padStart(6, "0")}`, terminal: "standalone" }],
      change_cents: 0,
      note: "",
    };
    saleRows.push([saleId, reg, receiptNo, soldAt, bDate, taxCents, total, JSON.stringify(body), soldAt]);

    if (saleRows.length >= 250) {
      await execBulkInsert(
        dep,
        store,
        "INSERT INTO sales (command_id, register_id, receipt_number, sold_at, business_date, tax_cents, total_cents, body, received_at)",
        saleRows,
        250,
      );
      saleRows.length = 0;
    }
  }
  if (saleRows.length) {
    await execBulkInsert(
      dep,
      store,
      "INSERT INTO sales (command_id, register_id, receipt_number, sold_at, business_date, tax_cents, total_cents, body, received_at)",
      saleRows,
      250,
    );
  }

  const seedMs = Math.round(performance.now() - seedStart);
  if (!JSON_OUT) {
    console.log(
      `Seeded ${COUNTS.titles} titles, ${COUNTS.sales} sales, ${COUNTS.orders} orders, ${COUNTS.customers} customers in ${(seedMs / 1000).toFixed(1)}s`,
    );
  }

  return {
    titles,
    rareTitle,
    rareAuthor,
    openOrderId,
    openOrderIsbn,
    needsReviewKey: titles.find((t) => t.tax_class === "needs_review")!.isbn13,
    storeProfile,
    partnerIds,
  };
}

/** The Workers runtime this process started, or null where there is no /proc to find it in. */
function runtimePid(): string | null {
  try {
    return readdirSync("/proc").filter((name) => /^\d+$/.test(name)).find((pid) => {
      try {
        const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
        return stat.includes("(workerd)") && stat.split(") ")[1]!.split(" ")[1] === String(process.pid);
      } catch { return false; }
    }) ?? null;
  } catch { return null; }
}

/** Runs one operation and says how far the runtime's memory rose above where it started, and how long it kept a processor busy. */
async function watched<T>(run: () => Promise<T>): Promise<{ result: T; ms: number; used: string }> {
  const pid = runtimePid();
  const memory = (field: string): number => Number(new RegExp(`${field}:\\s+(\\d+)`).exec(readFileSync(`/proc/${pid}/status`, "utf8"))![1]) * 1024 / 1e6;
  const busy = (): number => {
    const fields = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]!.split(" ");
    return (Number(fields[11]) + Number(fields[12])) / 100;
  };
  if (pid) writeFileSync(`/proc/${pid}/clear_refs`, "5"); // forget the highest so far
  const idle = pid ? memory("VmRSS") : 0, before = pid ? busy() : 0;
  const t0 = performance.now();
  const result = await run();
  const ms = performance.now() - t0;
  const used = pid ? `memory +${Math.round(memory("VmHWM") - idle)} MB over ${Math.round(idle)} MB idle, ${(busy() - before).toFixed(1)} s processor` : "memory not measured";
  return { result, ms, used };
}

/** Backs the shop up and puts it back every way an owner can, each in a fresh runtime over the same files. */
async function benchBackups(directory: string, shop: Store, empty: Store): Promise<TimingRow[]> {
  const rows: TimingRow[] = [];
  const step = async (operation: string, run: (dep: Deployment) => Promise<Reply>, note: (reply: Reply) => string = () => ""): Promise<Reply> => {
    const dep = await deploy({ r2: true, directory });
    try {
      // Wakes both stores, so that opening them is not counted.
      for (const store of [shop, empty]) await dep.fetch(`${store.origin}/`);
      const { result, ms, used } = await watched(() => run(dep));
      rows.push({
        operation, ms: Math.round(ms * 10) / 10, rowsRead: result.rowsRead, bytes: result.bytes.length, status: result.status,
        note: [result.status >= 400 ? result.body?.error?.message ?? result.text.slice(0, 200) : note(result), used].filter(Boolean).join("; "),
      });
      return result;
    } finally { await dep.dispose(); }
  };
  const api = (dep: Deployment, store: Store, path: string, body?: Uint8Array | string) => dep.fetch(`${store.origin}/api/admin/backup${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { authorization: `Bearer ${store.owner_key}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: body as BodyInit }),
  });
  const anyStore = encodeURIComponent(`${PROFILE.store_name} from another store`);
  const unpacked = (file: Uint8Array): Buffer => gunzipSync(file);

  const made = await step("Backup: export (GET /api/admin/backup/export)", (dep) => api(dep, shop, "/export"), (file) => `unpacks to ${unpacked(file.bytes).length.toLocaleString("en-CA")} bytes`);
  if (made.status !== 200) return rows;
  await step("Backup: restore into an empty store (POST /api/admin/backup/restore)", (dep) => api(dep, empty, `/restore?confirm=${anyStore}`, made.bytes));
  const same = (file: Reply) => file.headers.get("x-endpaper-sha256") === made.headers.get("x-endpaper-sha256");
  const again = await step("Backup: export the restored store", async (dep) => {
    // A restore adds its hold, and a warning to check open gift cards and store credit. Nothing else may differ.
    await dep.sql(empty, "DELETE FROM settings WHERE key IN ('send_hold', 'stored_value.restore_warning')");
    return api(dep, empty, "/export");
  }, (file) => (same(file) ? "same checksum as the original" : "DIFFERENT from the original"));
  if (!same(again)) process.exitCode = 1;
  await step("Backup: restore through the Backups page", async (dep) => {
    const owner = new Browser(dep, empty.origin);
    await owner.signIn(empty.owner_key);
    await owner.visit("/admin/backups");
    return owner.upload("/admin/backups/restore", "backup.json.gz", made.bytes, { confirm: PROFILE.store_name });
  });
  const plain = unpacked(made.bytes);
  // A file from before backups were compressed was never larger than this.
  if (plain.length <= MAX_BACKUP_BYTES)
    await step("Backup: restore the same file uncompressed", (dep) => api(dep, empty, `/restore?confirm=${encodeURIComponent(PROFILE.store_name)}`, plain));

  const status = async (dep: Deployment) => api(dep, shop, "");
  const copied = await step("Backup: scheduled copy to R2", async (dep) => {
    await dep.sql(shop, "DELETE FROM settings WHERE key = 'backup.schedule'");
    const changed = await dep.fetch(`${shop.origin}/api/edi/hold`, { method: "POST", headers: { authorization: `Bearer ${shop.owner_key}`, "content-type": "application/json" }, body: "{}" });
    if (changed.status >= 300) return changed;
    await dep.sql(shop, "UNSET"); // only the alarm fired below takes the copy
    await dep.sql(shop, "ALARM");
    return status(dep);
  }, (reply) => reply.body.last_error ?? `${reply.body.last_size_bytes.toLocaleString("en-CA")} bytes stored`);
  const copy = copied.body?.copies?.[0]?.id as string | undefined;
  if (copy) await step("Backup: restore the stored copy", (dep) => api(dep, shop, `/copies/${copy}/restore`, JSON.stringify({ confirm: PROFILE.store_name })));
  return rows;
}

async function runBench() {
  const today = localToday(PROFILE.timezone);
  const busyDate = shiftDate(today, -1);
  const directory = mkdtempSync(join(tmpdir(), "endpaper-bench-"));
  const dep = await deploy({ r2: true, directory });
  const results: TimingRow[] = [];

  try {
    const store = await dep.store("Northern Leaf Books", "books.example.test");
    const seeded = await seedShop(dep, store, today, busyDate);

    // 1. Load catalogue on the till (server)
    let catJson: any = null;
    {
      const t0 = performance.now();
      const res = await store.get("/pos/catalogue");
      const ms = performance.now() - t0;
      catJson = res.body;
      results.push({
        operation: "Till: load catalogue (server GET /api/pos/catalogue)",
        ms: Math.round(ms * 10) / 10,
        rowsRead: res.rowsRead,
        bytes: Buffer.byteLength(res.text, "utf8"),
        status: res.status,
      });
    }

    // 2. Load catalogue on the till (client parse + IndexedDB replaceCatalogue)
    const idbFactory = new IDBFactory();
    const posStore = await openStore({ factory: idbFactory, name: "bench-pos" });
    {
      const snapshot = parseCatalogue(catJson);
      const t0 = performance.now();
      await posStore.replaceCatalogue(snapshot);
      const ms = performance.now() - t0;
      results.push({
        operation: "Till: load catalogue (client IndexedDB replaceCatalogue)",
        ms: Math.round(ms * 10) / 10,
        rowsRead: null,
        bytes: Buffer.byteLength(JSON.stringify(catJson), "utf8"),
        status: "ok",
        note: `${snapshot.items.length} items (fake-indexeddb in Node)`,
      });
    }

    // 3. Till: find by title (rare + common)
    {
      const t0 = performance.now();
      const found = await posStore.search("Quicksilver Astrolabe");
      const ms = performance.now() - t0;
      results.push({
        operation: "Till: find book by title (rare: 'Quicksilver Astrolabe')",
        ms: Math.round(ms * 10) / 10,
        rowsRead: null,
        bytes: Buffer.byteLength(JSON.stringify(found), "utf8"),
        status: "ok",
        note: `${found.length} match`,
      });
    }
    {
      const t0 = performance.now();
      const found = await posStore.search("Northern Harbour");
      const ms = performance.now() - t0;
      results.push({
        operation: "Till: find book by title (common: 'Northern Harbour')",
        ms: Math.round(ms * 10) / 10,
        rowsRead: null,
        bytes: Buffer.byteLength(JSON.stringify(found), "utf8"),
        status: "ok",
        note: `${found.length} matches`,
      });
    }

    // 4. Till: find by scan (ISBN-13)
    {
      const targetIsbn = seeded.titles[1233]!.isbn13;
      const t0 = performance.now();
      const found = await posStore.findByCode(parseScan(targetIsbn));
      const ms = performance.now() - t0;
      results.push({
        operation: "Till: find book by scan (ISBN-13)",
        ms: Math.round(ms * 10) / 10,
        rowsRead: null,
        bytes: Buffer.byteLength(JSON.stringify(found), "utf8"),
        status: "ok",
        note: `${found.length} match`,
      });
    }
    posStore.close();

    // 5. Saving a sale (POST /api/pos/sales)
    {
      const t = seeded.titles[500]!;
      const cart = addItem(emptyCart(), {
        sku: t.sku,
        isbn: t.isbn13,
        barcode: null,
        title: t.title,
        unit_cents: t.price_cents,
        tax_class: t.tax_class as "book" | "standard" | "zero",
      });
      const soldAt = new Date();
      const totals = cartTotals(cart, seeded.storeProfile.province, storeDate(soldAt, seeded.storeProfile.time_zone), seeded.storeProfile.gst_hst_number);
      const tendered = addCashTender(cart, settle(totals.total_cents, [{ kind: "cash", tendered_cents: 0 }]).cash_due_cents);
      const built = buildSale(tendered, {
        sale_id: "bench-sale-001",
        register_id: "R1",
        receipt_number: "R1-BENCH-1",
        sold_at: soldAt,
        store: seeded.storeProfile,
      });
      if (!built.ok) throw new Error(JSON.stringify(built.error));
      const payload = JSON.stringify(built.sale);
      const t0 = performance.now();
      const res = await dep.fetch(`${store.origin}/api/pos/sales`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${store.owner_key}`,
          "content-type": "application/json",
          "idempotency-key": built.sale.sale_id,
        },
        body: payload,
      });
      const ms = performance.now() - t0;
      results.push({
        operation: "Till: save a sale (POST /api/pos/sales)",
        ms: Math.round(ms * 10) / 10,
        rowsRead: res.rowsRead,
        bytes: Buffer.byteLength(res.text, "utf8"),
        status: res.status,
      });
    }

    // 5b. Saving a barcode-only sale (no sku/isbn — exercises isbnItemsBySku full catalogue scan)
    {
      const cart = addItem(emptyCart(), {
        sku: null,
        isbn: null,
        barcode: "036000291452",
        title: "Hand-typed Barcode Item",
        unit_cents: 1299,
        tax_class: "standard",
      });
      const soldAt = new Date();
      const totals = cartTotals(cart, seeded.storeProfile.province, storeDate(soldAt, seeded.storeProfile.time_zone), seeded.storeProfile.gst_hst_number);
      const tendered = addCashTender(cart, settle(totals.total_cents, [{ kind: "cash", tendered_cents: 0 }]).cash_due_cents);
      const built = buildSale(tendered, {
        sale_id: "bench-sale-barcode-001",
        register_id: "R1",
        receipt_number: "R1-BENCH-BC-1",
        sold_at: soldAt,
        store: seeded.storeProfile,
      });
      if (!built.ok) throw new Error(JSON.stringify(built.error));
      const payload = JSON.stringify(built.sale);
      const t0 = performance.now();
      const res = await dep.fetch(`${store.origin}/api/pos/sales`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${store.owner_key}`,
          "content-type": "application/json",
          "idempotency-key": built.sale.sale_id,
        },
        body: payload,
      });
      const ms = performance.now() - t0;
      results.push({
        operation: "Till: save barcode-only sale (POST /api/pos/sales)",
        ms: Math.round(ms * 10) / 10,
        rowsRead: res.rowsRead,
        bytes: Buffer.byteLength(res.text, "utf8"),
        status: res.status,
      });
    }

    // 6. Friday Reorder preview (GET /api/edi/reorder)
    {
      const t0 = performance.now();
      const res = await store.get("/edi/reorder");
      const ms = performance.now() - t0;
      results.push({
        operation: "Admin: Friday Reorder (GET /api/edi/reorder)",
        ms: Math.round(ms * 10) / 10,
        rowsRead: res.rowsRead,
        bytes: Buffer.byteLength(res.text, "utf8"),
        status: res.status,
        note: res.body?.run ? `${res.body.run.total_active_titles} suggested titles, ${res.body.run.sales_count} sales in window` : undefined,
      });
    }

    // 7. Orders list (GET /api/edi/orders)
    {
      const t0 = performance.now();
      const res = await store.get("/edi/orders");
      const ms = performance.now() - t0;
      results.push({
        operation: "Admin: orders list (GET /api/edi/orders)",
        ms: Math.round(ms * 10) / 10,
        rowsRead: res.rowsRead,
        bytes: Buffer.byteLength(res.text, "utf8"),
        status: res.status,
      });
    }

    // 8. Receiving open orders (GET /api/receiving/open)
    {
      const t0 = performance.now();
      const res = await store.get("/receiving/open");
      const ms = performance.now() - t0;
      results.push({
        operation: "Admin: receiving open orders (GET /api/receiving/open)",
        ms: Math.round(ms * 10) / 10,
        rowsRead: res.rowsRead,
        bytes: Buffer.byteLength(res.text, "utf8"),
        status: res.status,
      });
    }

    // 9. Receiving a delivery (POST /api/receiving)
    {
      const t0 = performance.now();
      const res = await store.post("/receiving", {
        command_id: "bench-count-001",
        order_id: seeded.openOrderId,
        reference: "Bench Packing Slip 1",
        lines: [{ isbn13: seeded.openOrderIsbn, quantity: 1 }],
      });
      const ms = performance.now() - t0;
      results.push({
        operation: "Admin: receive a delivery (POST /api/receiving)",
        ms: Math.round(ms * 10) / 10,
        rowsRead: res.rowsRead,
        bytes: Buffer.byteLength(res.text, "utf8"),
        status: res.status,
      });
    }

    // 10. Set sales tax list & save
    {
      const t0 = performance.now();
      const res = await store.get("/catalogue/review");
      const ms = performance.now() - t0;
      results.push({
        operation: "Admin: Set sales tax list (GET /api/catalogue/review)",
        ms: Math.round(ms * 10) / 10,
        rowsRead: res.rowsRead,
        bytes: Buffer.byteLength(res.text, "utf8"),
        status: res.status,
      });
    }
    {
      const t0 = performance.now();
      const res = await store.post("/catalogue/tax-class", { key: seeded.needsReviewKey, tax_class: "book" });
      const ms = performance.now() - t0;
      results.push({
        operation: "Admin: Set sales tax save (POST /api/catalogue/tax-class)",
        ms: Math.round(ms * 10) / 10,
        rowsRead: res.rowsRead,
        bytes: Buffer.byteLength(res.text, "utf8"),
        status: res.status,
      });
    }

    // 11. Online shop: browse & search
    {
      const t0 = performance.now();
      const res = await dep.fetch(`${store.origin}/`);
      const ms = performance.now() - t0;
      results.push({
        operation: "Shop: browse home (GET /)",
        ms: Math.round(ms * 10) / 10,
        rowsRead: res.rowsRead,
        bytes: Buffer.byteLength(res.text, "utf8"),
        status: res.status,
      });
    }
    {
      const t0 = performance.now();
      const res = await dep.fetch(`${store.origin}/search`);
      const ms = performance.now() - t0;
      results.push({
        operation: "Shop: browse all (GET /search)",
        ms: Math.round(ms * 10) / 10,
        rowsRead: res.rowsRead,
        bytes: Buffer.byteLength(res.text, "utf8"),
        status: res.status,
      });
    }
    {
      const t0 = performance.now();
      const res = await dep.fetch(`${store.origin}/search?q=Quicksilver+Astrolabe`);
      const ms = performance.now() - t0;
      results.push({
        operation: "Shop: search rare title (GET /search?q=Quicksilver+Astrolabe)",
        ms: Math.round(ms * 10) / 10,
        rowsRead: res.rowsRead,
        bytes: Buffer.byteLength(res.text, "utf8"),
        status: res.status,
      });
    }
    {
      const t0 = performance.now();
      const res = await dep.fetch(`${store.origin}/search?q=Northern`);
      const ms = performance.now() - t0;
      results.push({
        operation: "Shop: search common word (GET /search?q=Northern)",
        ms: Math.round(ms * 10) / 10,
        rowsRead: res.rowsRead,
        bytes: Buffer.byteLength(res.text, "utf8"),
        status: res.status,
      });
    }
    {
      const t0 = performance.now();
      const res = await dep.fetch(`${store.origin}/sitemap.xml`);
      const ms = performance.now() - t0;
      results.push({
        operation: "Shop: sitemap (GET /sitemap.xml)",
        ms: Math.round(ms * 10) / 10,
        rowsRead: res.rowsRead,
        bytes: Buffer.byteLength(res.text, "utf8"),
        status: res.status,
      });
    }

    // 12. Bookkeeping entry for a busy day
    {
      const t0 = performance.now();
      const res = await store.get(`/books/journal?date=${busyDate}&draft=1`);
      const ms = performance.now() - t0;
      results.push({
        operation: `Books: busy day journal (${COUNTS.busyDaySales} sales, draft=1)`,
        ms: Math.round(ms * 10) / 10,
        rowsRead: res.rowsRead,
        bytes: Buffer.byteLength(res.text, "utf8"),
        status: res.status,
      });
    }

    // 13. Import catalogue (preview + apply): 2,000-row batch (500 updates + 1,500 new)
    {
      const header = "isbn,title,author,publisher,price,tax_class\n";
      const lines: string[] = [];
      for (let i = 1; i <= 500; i += 1) {
        const t = seeded.titles[i - 1]!;
        lines.push(`${t.isbn13},"${t.title}","${t.author}","${t.publisher}",${((t.price_cents + 100) / 100).toFixed(2)},${t.tax_class === "needs_review" ? "book" : t.tax_class}`);
      }
      for (let i = 1; i <= 1500; i += 1) {
        const isbn = synthIsbn13(COUNTS.titles + i);
        lines.push(`${isbn},"Imported Book ${i}","Author ${i}","Maple Press",24.95,book`);
      }
      const csv = header + lines.join("\n") + "\n";
      const form = new FormData();
      form.append("profile", "generic");
      form.append("catalogue", new File([csv], "catalogue.csv", { type: "text/csv" }));
      const encoded = new Response(form);
      const contentType = encoded.headers.get("content-type")!;
      const bodyBytes = await encoded.arrayBuffer();

      const t0 = performance.now();
      const prev = await dep.fetch(`${store.origin}/api/import/preview`, {
        method: "POST",
        headers: { authorization: `Bearer ${store.owner_key}`, "content-type": contentType },
        body: bodyBytes,
      });
      const prevMs = performance.now() - t0;
      results.push({
        operation: "Import: preview 2,000-row catalogue CSV",
        ms: Math.round(prevMs * 10) / 10,
        rowsRead: prev.rowsRead,
        bytes: Buffer.byteLength(prev.text, "utf8"),
        status: prev.status,
        note: prev.status >= 400 ? prev.text.slice(0, 120) : undefined,
      });

      const planId = prev.body?.plan_id as string | undefined;
      if (prev.status === 200 && planId) {
        const t1 = performance.now();
        const app = await store.post("/import/apply", { plan_id: planId });
        const appMs = performance.now() - t1;
        results.push({
          operation: "Import: apply 2,000-row catalogue CSV",
          ms: Math.round(appMs * 10) / 10,
          rowsRead: app.rowsRead,
          bytes: Buffer.byteLength(app.text, "utf8"),
          status: app.status,
        });
      }
    }

    // 14. Backup and restore
    {
      const empty = await dep.store(PROFILE.store_name, "second.example.test");
      await empty.post("/setup/profile", PROFILE);
      await dep.dispose();
      results.push(...await benchBackups(directory, store, empty));
    }

    if (JSON_OUT) {
      console.log(JSON.stringify({ counts: COUNTS, results }, null, 2));
    } else {
      console.log("\n| Operation | Status | Time (ms) | Rows read | Size (bytes) | Note |");
      console.log("|---|---:|---:|---:|---:|---|");
      for (const r of results) {
        console.log(
          `| ${r.operation} | ${r.status} | ${r.ms.toFixed(1)} | ${r.rowsRead ?? "n/a"} | ${r.bytes.toLocaleString("en-CA")} | ${r.note ?? ""} |`,
        );
      }
    }
  } finally {
    await dep.dispose();
    rmSync(directory, { recursive: true, force: true });
  }
}

runBench().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
