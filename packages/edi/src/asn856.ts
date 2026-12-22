// Canadian CBISAC 004010 856 advance ship notice (ASN) facts. Pure; no I/O or receiving commands.
import { isbn10to13, isValidIsbn10, isValidIsbn13 } from "./isbn.ts";
import { isX12Date, type X12Finding, type X12Segment, type X12Transaction } from "./x12.ts";

export const ASN_LIMITS = { hl: 10000, items: 2000, depth: 32, findings: 200, evidence_bytes: 2_000_000 } as const;
export interface AsnReference { qualifier: string; value: string; elements: string[]; offset: number }
export interface AsnAlias {
  qualifier: string;
  value: string; // a valid SSCC in its 18-digit form; anything else as sent
  raw: string; // as sent
  interpretation: "opaque" | "sscc";
  sscc_valid: boolean | null; offset: number; pair: 1 | 2;
}
export interface AsnNode {
  occurrence: number; id: string; parent_id: string; level: string; start: number; end: number;
  segments: { id: string; elements: string[]; start: number; end: number }[];
  aliases: AsnAlias[]; references: AsnReference[]; po_references: string[];
  items: AsnItem[];
}
export interface AsnItem {
  hl_occurrence: number; line_no: string; identifiers: { qualifier: string; value: string }[];
  isbn13: string | null; po_overrides: string[]; po_number: string | null;
  announced_qty: number | null; uom: string; unit_cost_cents: null; tax_code: null;
}
export interface AsnPack {
  // Shipment-local grouping only: every raw occurrence and alias remains on nodes.
  key: string; kind: "pallet" | "carton"; hl_occurrences: number[]; item_occurrences: number[];
}
export interface Edi856 {
  bsn: string[][]; dates: AsnReference[]; references: AsnReference[];
  nodes: AsnNode[]; items: AsnItem[]; packs: AsnPack[];
  ctt: { hl_count: number | null; quantity: number | null } | null;
  findings: X12Finding[]; complete: boolean;
}
const uint = (s: string): number | null => /^\d{1,10}$/.test(s) && Number.isSafeInteger(Number(s)) ? Number(s) : null;
const goodPo = (s: string) => /^[\x21-\x7e](?:[\x20-\x7e]{0,20}[\x21-\x7e])?$/.test(s);
/** Exactly 18 digits with a valid check digit; no application identifier. */
export function isValidSscc(s: string): boolean {
  if (!/^\d{18}$/.test(s)) return false;
  const sum = [...s.slice(0,17)].reduce((n,c,i) => n + Number(c) * (i % 2 === 0 ? 3 : 1), 0);
  return Number(s[17]) === (10 - sum % 10) % 10;
}

/** The 18-digit SSCC in a value sent bare, or with its application identifier (20 digits starting 00); otherwise null. */
export function normalizeSscc(value: string): string | null {
  const bare = value.length === 20 && value.startsWith("00") ? value.slice(2) : value;
  return isValidSscc(bare) ? bare : null;
}

/** The X12 framer supplies byte-per-character elements; decode values without changing offsets. */
export function parse856(tx: X12Transaction, profile: { ca_is_sscc?: boolean } = {}): Edi856 {
  const out: Edi856 = { bsn: [], dates: [], references: [], nodes: [], items: [], packs: [], ctt: null, findings: [], complete: true };
  let overflow = false;
  const issue = (code: string, message: string, offset: number | null = null) => {
    if (out.findings.length < ASN_LIMITS.findings - 1) out.findings.push({ severity: "error", code, message, offset });
    else if (code.endsWith("_LIMIT") && overflow) { out.findings[out.findings.length - 2] = { severity: "error", code, message, offset }; }
    else if (!overflow) { overflow = true; out.findings.push({ severity: "error", code: "TOO_MANY_ISSUES", message: "Further findings remain in the retained source; evidence is held.", offset }); }
  };
  const decode = (s: string, offset: number) => {
    try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Uint8Array.from(s, c => c.charCodeAt(0))); }
    catch { issue("ENCODING", "Non UTF-8 element; retain original bytes for manual handling.", offset); return s; }
  };
  if (tx.st01 !== "856") issue("UNSUPPORTED_TRANSACTION", "Only 856 is mapped; retain this transaction without conversion.", tx.start);
  if (tx.end - tx.start > ASN_LIMITS.evidence_bytes) {
    issue("EVIDENCE_LIMIT", "Transaction exceeds the bounded packing evidence limit; original bytes are required.", tx.start);
    out.complete = false; return out;
  }
  let node: AsnNode | null = null, item: AsnItem | null = null, closed = false;
  let sn1Sum = 0, sn1Valid = true;
  const seen = new Map<string, AsnNode>(), repeated = new Set<string>();
  const nodeSegments = new Map<number, { lin: number; sn1: number }>();
  for (const raw of tx.segments) {
    const s: X12Segment = { ...raw, elements: raw.elements.map(v => decode(v, raw.start)) };
    const e = (n: number) => s.elements[n-1] ?? "";
    if (s.elements.some(v => v.includes("\0"))) issue("NUL", "NUL in source evidence.", s.start);
    if (s.id === "ST" || s.id === "SE") {
      if (s.elements.slice(2).some(v => v !== "")) issue("UNMAPPED_ELEMENT", `${s.id} has populated fields outside the supported 4010 map.`, s.start);
      continue;
    }
    if (closed) issue("AFTER_CTT", "Only SE may follow CTT.", s.start);
    if (s.id === "HL") {
      if (out.nodes.length >= ASN_LIMITS.hl) { issue("HL_LIMIT", "Too many HL occurrences; no partial acceptance.", s.start); out.complete = false; break; }
      node = { occurrence: out.nodes.length, id: e(1), parent_id: e(2), level: e(3), start: s.start, end: s.end, segments: [], aliases: [], references: [], po_references: [], items: [] };
      out.nodes.push(node); item = null; nodeSegments.set(node.occurrence, { lin: 0, sn1: 0 });
      if (!/^\d{1,12}$/.test(node.id) || (node.parent_id && !/^\d{1,12}$/.test(node.parent_id))) issue("HL_ID", "HL identifiers must be 1–12 digits as sent.", s.start);
      if (seen.has(node.id)) { repeated.add(node.id); issue("DUPLICATE_HL", "HL id repeats; occurrences remain separate.", s.start); }
      else seen.set(node.id, node);
      if (!["S", "O", "T", "P", "I"].includes(node.level)) issue("UNSUPPORTED_HIERARCHY", "Unknown HL level retained for manual handling.", s.start);
    }
    if (node && s.id !== "CTT") { node.segments.push(s); node.end = s.end; }
    const ref = (): AsnReference => ({ qualifier: e(1), value: e(2), elements: s.elements, offset: s.start });
    switch (s.id) {
      case "HL": break;
      case "BSN":
        out.bsn.push(s.elements);
        if (out.nodes.length || out.bsn.length !== 1 || e(1) !== "00" || !/^[\x21-\x7e]{2,30}$/.test(e(2)) || !isX12Date(e(3)) || !/^(?:[01]\d|2[0-3])[0-5]\d$/.test(e(4)) || e(5) !== "0001") issue("BSN", "Expected one original BSN, valid reference/date/time and structure 0001 before HL.", s.start);
        break;
      case "DTM":
        out.dates.push(ref());
        if (node || !out.bsn.length) issue("DATE_CONTEXT", "Shipment DTM must follow BSN before HL.", s.start);
        if (!isX12Date(e(2))) issue("DATE", "DTM date is not a calendar YYYYMMDD.", s.start);
        break;
      case "REF":
        (node?.references ?? out.references).push(ref());
        if (!e(1).trim() || !e(2).trim()) issue("REFERENCE", "Incomplete REF retained.", s.start);
        break;
      case "PRF":
        if (!node || node.level !== "O") issue("PRF_CONTEXT", "PRF outside order HL.", s.start);
        node?.po_references.push(e(1));
        if (!goodPo(e(1)) || (e(4) && !isX12Date(e(4)))) issue("PO_REFERENCE", "Invalid PO reference or PO date.", s.start);
        break;
      case "MAN": {
        if (!node) { issue("MAN_CONTEXT", "MAN without HL.", s.start); break; }
        for (const pair of [1, 2] as const) {
          const q = e(pair === 1 ? 1 : 4), v = e(pair === 1 ? 2 : 5);
          if (pair === 2 && !q && !v) continue;
          const sscc = q === "GM" || q === "AA" || (q === "CA" && profile.ca_is_sscc === true);
          const normalized = sscc ? normalizeSscc(v) : null;
          node.aliases.push({ qualifier: q, value: normalized ?? v, raw: v, interpretation: sscc ? "sscc" : "opaque", sscc_valid: sscc ? normalized !== null : null, offset: s.start, pair });
          if (!q.trim() || !v.trim() || v.length > 48) issue("MAN", "Incomplete or oversized MAN alias.", s.start);
          if (sscc && normalized === null) issue("SSCC", "A carton code must be 18 digits with a valid check digit, or those 18 digits after 00.", s.start);
          if (!["AA", "CA", "CP", "GM"].includes(q)) issue("MAN_QUALIFIER", "Unknown alias qualifier retained as opaque.", s.start);
        }
        if (!["P", "T", "S"].includes(node.level) || e(3) || e(6)) issue("MAN_CONTEXT", "Unsupported MAN level or range retained; no carton is inferred.", s.start);
        break;
      }
      case "LIN": {
        if (!node || node.level !== "I") { issue("ITEM_CONTEXT", "LIN must be in item HL.", s.start); break; }
        if (out.items.length >= ASN_LIMITS.items) { issue("ITEM_LIMIT", "Too many items; no partial acceptance.", s.start); out.complete = false; break; }
        nodeSegments.get(node.occurrence)!.lin++;
        item = { hl_occurrence: node.occurrence, line_no: e(1), identifiers: [], isbn13: null, po_overrides: [], po_number: null, announced_qty: null, uom: "", unit_cost_cents: null, tax_code: null };
        node.items.push(item); out.items.push(item);
        if (e(1).length > 20) issue("LINE_NUMBER", "LIN line number exceeds 20 characters.", s.start);
        const books = new Set<string>();
        for (let i = 2; i <= s.elements.length; i += 2) {
          const q = e(i), v = e(i+1);
          item.identifiers.push({ qualifier: q, value: v });
          if (!q.trim() || !v.trim()) issue("IDENTIFIER_PAIR", "Incomplete LIN identifier pair.", s.start);
          if (q === "PO") { item.po_overrides.push(v); if (!goodPo(v)) issue("PO_REFERENCE", "Invalid LIN PO override.", s.start); }
          else if (q === "EN" && isValidIsbn13(v)) books.add(v);
          else if (q === "IB" && isValidIsbn10(v)) books.add(isbn10to13(v)!);
          else if (q === "UK" && /^0\d{13}$/.test(v) && isValidIsbn13(v.slice(1))) books.add(v.slice(1));
          else if (!["VN", "MG"].includes(q)) issue("IDENTIFIER", "Unsupported or invalid book identifier retained.", s.start);
        }
        if (books.size !== 1) issue("BOOK_IDENTITY", "Item must identify exactly one checksum-valid book.", s.start);
        else item.isbn13 = [...books][0]!;
        if (new Set(item.po_overrides).size > 1) issue("PO_CONFLICT", "LIN contains conflicting PO overrides.", s.start);
        break;
      }
      case "SN1": {
        const qty = uint(e(2));
        if (qty === null || !Number.isSafeInteger(sn1Sum + qty)) { sn1Valid = false; issue("QUANTITY", "SN1 quantity is not a bounded integer copy count.", s.start); }
        else sn1Sum += qty;
        if (!node || node.level !== "I" || !item) { issue("QUANTITY_CONTEXT", "SN1 without its item LIN.", s.start); break; }
        nodeSegments.get(node.occurrence)!.sn1++;
        item.announced_qty = qty; item.uom = e(3);
        if (!["UN", "EA"].includes(e(3))) issue("UNIT", "Only single-copy UN/EA units are supported.", s.start);
        break;
      }
      case "CTT":
        if (out.ctt) issue("DUPLICATE_CTT", "Repeated CTT is not resolved by guessing.", s.start);
        out.ctt = { hl_count: uint(e(1)), quantity: uint(e(2)) }; closed = true; break;
      case "N1":
        if (e(1) === "FS") issue("CROSS_DOCK", "Cross-dock N1 FS is retained and held.", s.start);
        if (!node || node.level !== "S" || !["ST", "SF"].includes(e(1))) issue("PARTY_CONTEXT", "Unsupported N1 role or context.", s.start);
        break;
      // Retained shipment transport and item description facts; no operational interpretation.
      case "TD1": case "TD5": case "PID":
        if (!node || (s.id === "PID" ? node.level !== "I" : node.level !== "S")) issue("SEGMENT_CONTEXT", "Segment outside supported hierarchy context.", s.start);
        break;
      default: issue("UNSUPPORTED_SEGMENT", "Unmapped segment remains in source and node evidence.", s.start);
    }
  }
  if (out.bsn.length !== 1) issue("MISSING_BSN", "Exactly one BSN is required.");
  if (!out.dates.some(d => d.qualifier === "011")) issue("MISSING_SHIP_DATE", "Shipped date DTM 011 is required.");
  const roots = out.nodes.filter(n => !n.parent_id);
  if (roots.length !== 1 || roots[0]?.level !== "S") issue("HL_ROOT", "Exactly one shipment root is required.");
  // A repeated number does not say which HL a child belongs to, so no order or pack is read through it.
  const unique = new Map([...seen].filter(([id]) => !repeated.has(id)));
  // When every order HL names the same single PO there is no doubt which one an item is on.
  const orders = out.nodes.filter(n => n.level === "O");
  const orderPos = new Set(orders.flatMap(n => n.po_references));
  const unresolved = new Set<string>();
  const onlyPo = orders.every(n => n.po_references.length) && orderPos.size === 1 ? [...orderPos] : [];
  for (const n of out.nodes) {
    if (n.level !== "S" && !n.parent_id) issue("DISCONNECTED_HL", "Non-shipment HL has no parent.", n.start);
    const parent = seen.get(n.parent_id);
    if (n.parent_id && !parent) issue("MISSING_PARENT", "HL parent does not exist.", n.start);
    if (parent && !({ O: ["S"], T: ["O"], P: ["O", "T"], I: ["O", "T", "P"] } as Record<string, string[]>)[n.level]?.includes(parent.level)) issue("HL_STRUCTURE", "Unsupported parent/child hierarchy.", n.start);
    const ancestors = new Set<string>(); let current: AsnNode | undefined = n;
    while (current) {
      if (ancestors.has(current.id)) { issue("CYCLIC_HL", "HL cycle retained for manual handling.", n.start); break; }
      if (ancestors.size >= ASN_LIMITS.depth) { issue("HL_DEPTH", "HL hierarchy exceeds supported depth.", n.start); break; }
      ancestors.add(current.id);
      if (!current.parent_id) { if (current !== roots[0]) issue("DISCONNECTED_HL", "HL does not connect to the shipment root.", n.start); break; }
      current = seen.get(current.parent_id);
    }
    if (n.level === "O" && !n.po_references.length) issue("MISSING_PO", "Order HL requires PRF.", n.start);
    if (["P", "T"].includes(n.level) && !n.aliases.length) issue("MISSING_MAN", "Pack HL requires MAN alias evidence.", n.start);
    if (n.level === "I") {
      const counts = nodeSegments.get(n.occurrence)!;
      if (counts.lin !== 1 || counts.sn1 !== 1) issue("ITEM_STRUCTURE", "Each item HL requires exactly one LIN and SN1.", n.start);
      for (const i of n.items) {
        let order: AsnNode | undefined = n; let depth = 0, ambiguous: string | null = null;
        while (order && order.level !== "O" && depth++ < ASN_LIMITS.depth) { if (repeated.has(order.parent_id)) ambiguous = order.parent_id; order = unique.get(order.parent_id); }
        const pos = new Set(i.po_overrides.length ? i.po_overrides : ambiguous !== null ? onlyPo : order?.po_references ?? []);
        if (pos.size !== 1 && ambiguous !== null && !i.po_overrides.length) {
          // Once for each repeated number: hundreds of items under it must not crowd out other findings.
          if (!unresolved.has(ambiguous)) issue("UNRESOLVED_PO", `HL ${ambiguous} repeats, so the PO of the items under it is not known; no default is guessed.`, n.start);
          unresolved.add(ambiguous);
        } else if (pos.size !== 1) issue("UNRESOLVED_PO", "Item PO context is ambiguous or missing; no default is guessed.", n.start);
        else i.po_number = [...pos][0]!;
      }
    }
  }
  if (!out.nodes.length || !out.items.length) issue("EMPTY_ASN", "Shipment hierarchy and items are required.");
  if (!out.ctt || out.ctt.hl_count !== out.nodes.length || !sn1Valid || out.ctt.quantity !== sn1Sum) issue("CTT", "CTT01 must count HL occurrences and CTT02 must sum every SN1 quantity.");
  out.packs = groupPacks(out.nodes, unique, issue);
  return out;
}

function groupPacks(nodes: AsnNode[], byId: Map<string, AsnNode>, issue: (c: string, m: string, o?: number | null) => void): AsnPack[] {
  const packs = nodes.filter(n => ["P", "T"].includes(n.level));
  const parent = new Map(packs.map(n => [n.occurrence, n.occurrence]));
  const root = (n: number): number => { let r = n; while (parent.get(r) !== r) r = parent.get(r)!; while (parent.get(n) !== n) { const next = parent.get(n)!; parent.set(n, r); n = next; } return r; };
  const aliases = new Map<string, number>();
  for (const n of packs) for (const a of n.aliases) {
    if (!a.value.trim() || (a.interpretation === "sscc" && !a.sscc_valid)) continue;
    // An SSCC names one carton whichever qualifier carried it.
    const key = JSON.stringify([n.level, a.interpretation === "sscc" ? "SSCC" : a.qualifier, a.value]);
    const prior = aliases.get(key);
    if (prior === undefined) aliases.set(key, n.occurrence);
    else if (prior !== n.occurrence) { parent.set(root(n.occurrence), root(prior)); issue("REUSED_PACK_ALIAS", "Repeated pack alias grouped within this shipment; verify physical carton identity.", n.start); }
  }
  const grouped = new Map<number, AsnPack>();
  for (const n of packs) {
    const r = root(n.occurrence);
    if (!grouped.has(r)) grouped.set(r, { key: `pack:${r}`, kind: n.level === "T" ? "pallet" : "carton", hl_occurrences: [], item_occurrences: [] });
    grouped.get(r)!.hl_occurrences.push(n.occurrence);
  }
  for (const n of nodes.filter(n => n.level === "I")) {
    let p = byId.get(n.parent_id), depth = 0;
    const groups = new Set<number>();
    while (p && depth++ < ASN_LIMITS.depth) {
      if (parent.has(p.occurrence)) groups.add(root(p.occurrence));
      p = byId.get(p.parent_id);
    }
    for (const r of groups) grouped.get(r)!.item_occurrences.push(n.occurrence);
  }
  return [...grouped.values()];
}
