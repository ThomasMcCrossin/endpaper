import { describe, expect, it } from "vitest";
import {
  build850Body,
  bytesToLatin1,
  centsToX12,
  computeSanCheckDigit,
  inboundUsageAccepted,
  isbn10to13,
  isValidIsbn10,
  isValidIsbn13,
  isValidSan,
  normalizeIsbn,
  parse850,
  parseX12,
  PUBNET_DELIMITERS,
  render850,
  renderX12,
  transactionText,
  X12RenderError,
  x12DateTime,
  x12ToCents,
  type Edi850Line,
  type Edi850Order,
  type Edi850Parsed,
  type X12EnvelopeInput,
  type X12ParseResult,
} from "../src/index.ts";

const ISBN1 = "9780000000019";
const ISBN2 = "9780000000026";
const ISBN3 = "9780000000033";

const ORDER_SANS = {
  bill_to_san: "1000012",
  ship_to_san: "2000024",
  vendor_san: "3000036",
};

const BASE_ENVELOPE = {
  sender_id: "S1000012",
  receiver_id: "S2000024",
  isa13: 1001,
  gs06: 1001,
  usage: "T" as const,
  date: "20260115",
  time: "1030",
} satisfies Omit<X12EnvelopeInput, "functional_id" | "transaction">;

function renderWith(overrides: Partial<X12EnvelopeInput> = {}): string {
  return renderX12({
    ...BASE_ENVELOPE,
    functional_id: "PO",
    transaction: { st01: "850", st02: "0001", body: [["NTE", "HELLO"]] },
    ...overrides,
  });
}

function findingCodes(result: X12ParseResult): string[] {
  return result.findings.map((finding) => finding.code);
}

function envelopeLines(): { isa: string; gs: string; se: string; ge: string; iea: string } {
  const wire = renderWith();
  const lines = wire.split("\n");
  expect(lines.at(-1)).toBe("");
  const [isa, gs, , , se, ge, iea] = lines;
  return { isa: isa!, gs: gs!, se: se!, ge: ge!, iea: iea! };
}

function txLines(st01: string, st02: string, body: string[][] = []): string[] {
  const rows = [["ST", st01, st02], ...body];
  rows.push(["SE", String(rows.length + 1), st02]);
  return rows.map((row) => row.join("*"));
}

function joinSegments(segments: string[]): string {
  return segments.join("\n") + "\n";
}

function parseRaw(wire: string): X12ParseResult {
  return parseX12(wire);
}

describe("X12 framing", () => {
  it("round-trips the default newline envelope and exposes exact offsets", () => {
    const wire = renderWith();
    expect(wire.endsWith("\n")).toBe(true);

    const parsed = parseX12(wire);
    expect(parsed.ok).toBe(true);
    expect(parsed.findings).toEqual([]);
    expect(parsed.interchanges).toHaveLength(1);

    const interchange = parsed.interchanges[0]!;
    expect(interchange.delimiters).toEqual(PUBNET_DELIMITERS);
    expect(interchange.sender_qualifier).toBe("ZZ");
    expect(interchange.sender_id).toBe("S1000012");
    expect(interchange.receiver_qualifier).toBe("ZZ");
    expect(interchange.receiver_id).toBe("S2000024");
    expect(interchange.isa09).toBe("260115");
    expect(interchange.isa10).toBe("1030");
    expect(interchange.isa11).toBe("U");
    expect(interchange.isa12).toBe("00401");
    expect(interchange.isa13).toBe("000001001");
    expect(interchange.usage).toBe("T");
    expect(interchange.start).toBe(0);
    expect(interchange.end).toBe(wire.length);

    const group = interchange.groups[0]!;
    expect(group.gs01).toBe("PO");
    expect(group.gs02).toBe("S1000012");
    expect(group.gs03).toBe("S2000024");
    expect(group.gs06).toBe("1001");
    expect(group.gs07).toBe("X");
    expect(group.gs08).toBe("004010");
    expect(group.transactions).toHaveLength(1);

    const transaction = group.transactions[0]!;
    expect(transaction.st01).toBe("850");
    expect(transaction.st02).toBe("0001");
    expect(transaction.segments.map((seg) => seg.id)).toEqual(["ST", "NTE", "SE"]);

    const txText = transactionText(wire, transaction);
    expect(txText).toBe("ST*850*0001\nNTE*HELLO\nSE*3*0001\n");
    expect(wire.slice(transaction.start, transaction.end)).toBe(txText);
    expect(wire.slice(transaction.segments[0]!.start, transaction.segments[0]!.end)).toBe("ST*850*0001\n");
    expect(wire.slice(transaction.segments[1]!.start, transaction.segments[1]!.end)).toBe("NTE*HELLO\n");
    expect(wire.slice(transaction.segments[2]!.start, transaction.segments[2]!.end)).toBe("SE*3*0001\n");
  });

  it("round-trips tilde framing with CRLF line wrapping and keeps transaction offsets exact", () => {
    const delimiters = { element: "*", component: ">", segment: "~" };
    const wire = renderX12({
      ...BASE_ENVELOPE,
      functional_id: "PO",
      transaction: { st01: "850", st02: "0001", body: [["NTE", "HELLO"]] },
      delimiters,
    });
    expect(wire).not.toContain("\n");
    expect(wire.split("~")).toHaveLength(8);

    const parsed = parseX12(wire);
    expect(parsed.ok).toBe(true);
    expect(parsed.findings).toEqual([]);
    const interchange = parsed.interchanges[0]!;
    expect(interchange.delimiters).toEqual(delimiters);
    const tx = interchange.groups[0]!.transactions[0]!;
    const txText = transactionText(wire, tx);
    expect(txText).toBe("ST*850*0001~NTE*HELLO~SE*3*0001~");

    const crlf = wire.replaceAll("~", "~\r\n");
    const parsedCrlf = parseX12(crlf);
    expect(parsedCrlf.ok).toBe(true);
    expect(parsedCrlf.findings).toEqual([]);
    const txCrlf = parsedCrlf.interchanges[0]!.groups[0]!.transactions[0]!;
    expect(transactionText(crlf, txCrlf)).toBe("ST*850*0001~\r\nNTE*HELLO~\r\nSE*3*0001~");
    expect(txCrlf.segments[2]!.end - txCrlf.segments[2]!.start).toBe("SE*3*0001~".length);
  });

  it("converts bytes to latin1 and parses Uint8Array input with byte offsets intact", () => {
    expect(bytesToLatin1(Uint8Array.from([0x41, 0x00, 0xe9, 0xff]))).toBe("A\0éÿ");

    const big = Uint8Array.from({ length: 20_000 }, (_, i) => i % 256);
    const bigText = bytesToLatin1(big);
    expect(bigText).toHaveLength(20_000);
    for (const index of [0, 8191, 8192, 16_383, 16_384, 19_999]) {
      expect(bigText.charCodeAt(index)).toBe(index % 256);
    }

    const wire = renderWith({ transaction: { st01: "850", st02: "0001", body: [["NTE", "CAFE"]] } });
    const latinText = wire.replace("CAFE", "CAF\u00e9");
    const bytes = Uint8Array.from([...latinText].map((ch) => ch.charCodeAt(0)));
    const parsed = parseX12(bytes);
    expect(parsed.ok).toBe(true);
    const tx = parsed.interchanges[0]!.groups[0]!.transactions[0]!;
    expect(tx.segments[1]!.elements).toEqual(["CAFé"]);
    expect(transactionText(latinText, tx)).toBe(latinText.slice(tx.start, tx.end));
    expect(transactionText(latinText, tx)).toContain("CAFé");
  });

  it("rejects non-latin1 input with NOT_BYTES", () => {
    expect(findingCodes(parseX12("ISA...\u0100"))).toContain("NOT_BYTES");
    const emoji = parseX12("😀");
    expect(emoji.ok).toBe(false);
    expect(findingCodes(emoji)).toEqual(["NOT_BYTES"]);
  });

  it("warns on leading whitespace without failing the interchange", () => {
    const wire = renderWith();
    const parsed = parseX12("\r\n  " + wire);
    expect(parsed.ok).toBe(true);
    expect(parsed.findings).toEqual([
      { severity: "warning", code: "LEADING_WHITESPACE", message: "Whitespace before the first ISA.", offset: 0 },
    ]);
    expect(parsed.interchanges[0]!.start).toBe(4);

    const trailing = parseX12(wire + "\n\n");
    expect(trailing.ok).toBe(true);
    expect(trailing.findings).toEqual([]);
  });

  it("reports short, malformed and missing ISA segments", () => {
    expect(findingCodes(parseX12(""))).toEqual(["NO_ISA"]);
    expect(findingCodes(parseX12("NOPE"))).toEqual(["NO_ISA"]);
    expect(findingCodes(parseX12("ISA*00*"))).toEqual(["SHORT_ISA"]);

    const { isa, gs, ge, iea } = envelopeLines();
    // Keep the 106-byte length but add an extra element inside the ISA.
    const badIsa = isa.slice(0, 21) + "*" + isa.slice(22);
    expect(badIsa).toHaveLength(isa.length);
    const bad = parseRaw(joinSegments([badIsa, gs, ...txLines("850", "0001"), ge, iea]));
    expect(bad.ok).toBe(false);
    expect(findingCodes(bad)).toEqual(["BAD_ISA"]);
  });

  it("rejects duplicate or alphanumeric delimiters", () => {
    const tildeWire = renderX12({
      ...BASE_ENVELOPE,
      functional_id: "PO",
      transaction: { st01: "850", st02: "0001", body: [] },
      delimiters: { element: "*", component: ">", segment: "~" },
    });
    const alnumTerminator = tildeWire.replaceAll("~", "A");
    expect(findingCodes(parseX12(alnumTerminator))).toContain("BAD_DELIMITERS");
  });

  it("warns on a non-U ISA11 and flags a non-numeric ISA13", () => {
    const { isa, gs, ge, iea } = envelopeLines();
    const nonU = parseRaw(
      joinSegments([isa.replace("*U*00401*", "*X*00401*"), gs, ...txLines("850", "0001"), ge, iea]),
    );
    expect(nonU.ok).toBe(true);
    expect(nonU.findings).toHaveLength(1);
    expect(nonU.findings[0]).toMatchObject({ severity: "warning", code: "ISA11", offset: 0 });

    const badIsa13 = isa.replace("*000001001*", "*00000100A*");
    const badIea = iea.replace("*000001001", "*00000100A");
    const bad = parseRaw(joinSegments([badIsa13, gs, ...txLines("850", "0001"), ge, badIea]));
    expect(bad.ok).toBe(false);
    expect(findingCodes(bad)).toEqual(["ISA13"]);
  });

  it("reports duplicate GS06 and duplicate ST02 control numbers", () => {
    const { isa, gs, se, ge, iea } = envelopeLines();

    const duplicateGroupRaw = joinSegments([
      isa,
      gs,
      ...txLines("850", "0001"),
      ge,
      gs,
      ...txLines("850", "0002"),
      ge,
      "IEA*2*000001001",
    ]);
    expect(findingCodes(parseRaw(duplicateGroupRaw))).toContain("DUPLICATE_GS06");

    const duplicateTxRaw = joinSegments([
      isa,
      gs,
      ...txLines("850", "0001"),
      ...txLines("850", "0001"),
      "GE*2*1001",
      iea,
    ]);
    expect(findingCodes(parseRaw(duplicateTxRaw))).toEqual(["DUPLICATE_ST02"]);
    expect(se).toMatch(/^SE\*3\*0001$/);
  });

  it("reports mismatched SE, GE and IEA trailer counts and controls", () => {
    const { isa, gs, ge, iea } = envelopeLines();
    const body = txLines("850", "0001");

    const badSe02 = joinSegments([isa, gs, body[0]!, "SE*2*9999", ge, iea]);
    expect(findingCodes(parseRaw(badSe02))).toEqual(["SE02"]);

    const badSe01 = joinSegments([isa, gs, body[0]!, "SE*9*0001", ge, iea]);
    expect(findingCodes(parseRaw(badSe01))).toEqual(["SE01"]);

    const badGe02 = joinSegments([isa, gs, ...body, "GE*1*9999", iea]);
    expect(findingCodes(parseRaw(badGe02))).toEqual(["GE02"]);

    const badGe01 = joinSegments([isa, gs, ...body, "GE*2*1001", iea]);
    expect(findingCodes(parseRaw(badGe01))).toEqual(["GE01"]);

    const badIea02 = joinSegments([isa, gs, ...body, ge, "IEA*1*000009999"]);
    expect(findingCodes(parseRaw(badIea02))).toEqual(["IEA02"]);

    const badIea01 = joinSegments([isa, gs, ...body, ge, "IEA*2*000001001"]);
    expect(findingCodes(parseRaw(badIea01))).toEqual(["IEA01"]);
  });

  it("reports unclosed ST, unclosed GS, missing IEA and unterminated segments", () => {
    const { isa, gs, ge, iea } = envelopeLines();

    const unclosedSt = parseRaw(joinSegments([isa, gs, "ST*850*0001", gs]));
    expect(findingCodes(unclosedSt)).toEqual(["UNCLOSED_ST"]);

    const unclosedGs = parseRaw(joinSegments([isa, gs, ...txLines("850", "0001"), iea]));
    expect(findingCodes(unclosedGs)).toEqual(["UNCLOSED_GS"]);

    const noIea = parseRaw(joinSegments([isa, gs, ...txLines("850", "0001"), ge]));
    expect(findingCodes(noIea)).toEqual(["NO_IEA"]);

    const unterminated = parseRaw(renderWith().slice(0, -1));
    expect(findingCodes(unterminated)).toEqual(["UNTERMINATED"]);
  });

  it("reports segments outside transactions, group or interchange and missing group", () => {
    const { isa, gs, ge, iea } = envelopeLines();

    expect(findingCodes(parseRaw(joinSegments([isa, "NTE*X", gs, ...txLines("850", "0001"), ge, iea])))).toEqual([
      "OUTSIDE_ST",
    ]);
    expect(findingCodes(parseRaw(joinSegments([isa, ...txLines("850", "0001"), iea])))).toEqual([
      "ST_OUTSIDE_GS",
    ]);
    expect(findingCodes(parseRaw(joinSegments([isa, ge, iea])))).toEqual(["GE_OUTSIDE_GS"]);
    expect(findingCodes(parseRaw(joinSegments([isa, "IEA*0*000001001"])))).toEqual(["NO_GS"]);

    const badSegmentId = parseRaw(
      joinSegments([isa, gs, "ST*850*0001", "bad*x", "SE*3*0001", ge, iea]),
    );
    expect(findingCodes(badSegmentId)).toEqual(["BAD_SEGMENT_ID"]);
  });

  it("throws X12RenderError for delimiter injection, non-ASCII and control-field faults", () => {
    for (const value of ["A*B", "A>B", "A\nB", "A\rB"]) {
      expect(() =>
        renderWith({ transaction: { st01: "850", st02: "0001", body: [["NTE", value]] } }),
      ).toThrow(X12RenderError);
    }
    for (const value of ["Café", "\x01control", "\x7fdelete"]) {
      expect(() =>
        renderWith({ transaction: { st01: "850", st02: "0001", body: [["NTE", value]] } }),
      ).toThrow(X12RenderError);
    }

    let caught: unknown;
    try {
      renderWith({ transaction: { st01: "850", st02: "0001", body: [["NTE", "A*B"]] } });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(X12RenderError);
    expect((caught as Error).name).toBe("X12RenderError");
    expect((caught as Error).message).toContain("delimiter");

    for (const isa13 of [0, -1, 1_000_000_000, 1.5, Number.NaN]) {
      expect(() => renderWith({ isa13 })).toThrow(X12RenderError);
    }
    for (const gs06 of [0, -1, 1_000_000_000, 1.5]) {
      expect(() => renderWith({ gs06 })).toThrow(X12RenderError);
    }
    expect(() => renderWith({ date: "2026-01-15" })).toThrow(X12RenderError);
    expect(() => renderWith({ time: "10:30" })).toThrow(X12RenderError);
    expect(() => renderWith({ sender_id: "s1000012" })).toThrow(X12RenderError);
    expect(() => renderWith({ receiver_id: "S" })).toThrow(X12RenderError);
    expect(() => renderWith({ functional_id: "P1" })).toThrow(X12RenderError);
    expect(() => renderWith({ transaction: { st01: "85", st02: "0001", body: [] } })).toThrow(
      X12RenderError,
    );
    expect(() => renderWith({ transaction: { st01: "850", st02: "123", body: [] } })).toThrow(
      X12RenderError,
    );
    expect(() =>
      renderWith({ transaction: { st01: "850", st02: "0001", body: [["1AB", "x"]] } }),
    ).toThrow(X12RenderError);
  });

  it("drops trailing empty elements when rendering a segment", () => {
    const wire = renderWith({
      transaction: { st01: "850", st02: "0001", body: [["NTE", "A", "", ""]] },
    });
    expect(wire).toContain("NTE*A\n");
    const parsed = parseX12(wire);
    expect(parsed.ok).toBe(true);
    expect(parsed.interchanges[0]!.groups[0]!.transactions[0]!.segments[1]!.elements).toEqual(["A"]);
  });

  it("accepts inbound ISA15 usage per environment", () => {
    expect(inboundUsageAccepted("production", "P")).toBe(true);
    expect(inboundUsageAccepted("production", "T")).toBe(false);
    expect(inboundUsageAccepted("production", "X")).toBe(false);
    expect(inboundUsageAccepted("sandbox", "T")).toBe(true);
    expect(inboundUsageAccepted("sandbox", "P")).toBe(true);
    expect(inboundUsageAccepted("sandbox", "X")).toBe(false);
  });
});

describe("value and ISBN helpers", () => {
  it("computes and validates SAN check digits including X", () => {
    expect(computeSanCheckDigit("100001")).toBe("2");
    expect(computeSanCheckDigit("200002")).toBe("4");
    expect(computeSanCheckDigit("100008")).toBe("X");
    expect(computeSanCheckDigit("123456")).toBe("0");
    for (const bad of ["10000", "1000011", "ABCDEF", "10000A"]) {
      expect(() => computeSanCheckDigit(bad)).toThrow(X12RenderError);
    }

    for (const san of ["1000012", "2000024", "100008X"]) expect(isValidSan(san)).toBe(true);
    for (const san of ["1000013", "2000025", "1000080", "100008x", "100001", "10000120", "ABCDEFG"]) {
      expect(isValidSan(san)).toBe(false);
    }
  });

  it("converts cents to X12 decimals exactly and never rounds parsed fractions", () => {
    expect(centsToX12(0)).toBe("0.00");
    expect(centsToX12(5)).toBe("0.05");
    expect(centsToX12(9)).toBe("0.09");
    expect(centsToX12(10)).toBe("0.10");
    expect(centsToX12(2495)).toBe("24.95");
    expect(centsToX12(100000)).toBe("1000.00");
    for (const bad of [-1, -100, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53]) {
      expect(() => centsToX12(bad)).toThrow(X12RenderError);
    }

    expect(x12ToCents("24.95")).toBe(2495);
    expect(x12ToCents("9")).toBe(900);
    expect(x12ToCents("0")).toBe(0);
    expect(x12ToCents("0.5")).toBe(50);
    expect(x12ToCents("12.340")).toBe(1234);
    expect(x12ToCents("  24.95  ")).toBe(2495);
    for (const bad of ["12.345", "0.001", "-1.00", "1,00", "", ".", "abc", "12.3.4", "90071992547409.93"]) {
      expect(x12ToCents(bad)).toBeNull();
    }
  });

  it("formats UTC date and time for an instant", () => {
    expect(x12DateTime(new Date("2026-01-15T10:30:59.999Z"))).toEqual({
      date: "20260115",
      time: "1030",
    });
    expect(x12DateTime(new Date("2026-03-01T01:30:00+02:00"))).toEqual({
      date: "20260228",
      time: "2330",
    });
  });

  it("validates and normalizes ISBN-13 and ISBN-10 including X check digits", () => {
    for (const isbn of [ISBN1, ISBN2, ISBN3]) expect(isValidIsbn13(isbn)).toBe(true);
    for (const bad of ["9780000000018", "9770000000019", "978000000001", "978000000001A"]) {
      expect(isValidIsbn13(bad)).toBe(false);
    }

    for (const isbn10 of ["0000000019", "0000000027", "000000006X"]) {
      expect(isValidIsbn10(isbn10)).toBe(true);
    }
    for (const bad of ["0000000018", "0000000060", "000000006x", "000000001"]) {
      expect(isValidIsbn10(bad)).toBe(false);
    }

    expect(isbn10to13("0000000019")).toBe(ISBN1);
    expect(isbn10to13("000000006X")).toBe("9780000000064");

    expect(normalizeIsbn(ISBN1)).toBe(ISBN1);
    expect(normalizeIsbn("978-0-00-000001-9")).toBe(ISBN1);
    expect(normalizeIsbn("0-00-000001-9")).toBe(ISBN1);
    expect(normalizeIsbn("000000006X")).toBe("9780000000064");
    expect(normalizeIsbn("000000006x")).toBe("9780000000064");

    // Five- and two-digit EAN add-ons, with or without spaces and hyphens.
    expect(normalizeIsbn("9780000000019 51700")).toBe(ISBN1);
    expect(normalizeIsbn("978000000001951700")).toBe(ISBN1);
    expect(normalizeIsbn("978-0-00-000001-9 51700")).toBe(ISBN1);
    expect(normalizeIsbn("9780000000019 51")).toBe(ISBN1);
    expect(normalizeIsbn("9780000000019-51")).toBe(ISBN1);
    expect(normalizeIsbn("0000000019 51700")).toBe(ISBN1);

    for (const bad of ["", "9780000000018", "9780000000018 51700", "1234567890", "not-an-isbn"]) {
      expect(normalizeIsbn(bad)).toBeNull();
    }
  });
});

function baseOrder(overrides: Partial<Edi850Order> = {}): Edi850Order {
  return {
    po_number: "PO-12345",
    order_date: "20260115",
    currency: "CAD",
    backorder: "O",
    ...ORDER_SANS,
    promo_code: "SPRING-26",
    cancel_after: "20260215",
    lines: [
      {
        isbn13: ISBN1,
        qty: 3,
        price_basis: "SR",
        unit_price_cents: 2495,
        description: "Café * Spécial > 2026",
      },
      { isbn13: ISBN2, qty: 2, price_basis: "NT", unit_price_cents: 900 },
    ],
    ...overrides,
  };
}

const ENVELOPE_850 = { ...BASE_ENVELOPE, st02: "0001" };

function expectBuildError(order: Edi850Order, pattern?: RegExp): void {
  expect(() => build850Body(order)).toThrow(X12RenderError);
  if (pattern) expect(() => build850Body(order)).toThrow(pattern);
}

function parse850Body(body: string[][], st01 = "850"): Edi850Parsed {
  const wire = renderX12({
    ...BASE_ENVELOPE,
    functional_id: "PO",
    transaction: { st01, st02: "0001", body },
  });
  const framed = parseX12(wire);
  expect(framed.ok).toBe(true);
  const tx = framed.interchanges[0]!.groups[0]!.transactions[0]!;
  return parse850(tx);
}

function codesOf(parsed: Edi850Parsed): string[] {
  return parsed.findings.map((finding) => finding.code);
}

function mutateSegment(
  body: string[][],
  pick: (segment: string[]) => boolean,
  mutate: (segment: string[]) => void,
): string[][] {
  const copy = body.map((segment) => [...segment]);
  const segment = copy.find(pick);
  if (!segment) throw new Error("test segment not found");
  mutate(segment);
  return copy;
}

describe("850 purchase order", () => {
  it("builds the exact PRICAT/CBISAC profile segments for a multi-line order", () => {
    const body = build850Body(baseOrder());
    expect(body).toEqual([
      ["BEG", "00", "SA", "PO-12345", "", "20260115", "", "AC"],
      ["CUR", "SE", "CAD"],
      ["REF", "PD", "SPRING-26"],
      ["CSH", "O"],
      ["DTM", "001", "20260215"],
      ["N1", "BT", "", "15", "1000012"],
      ["N1", "ST", "", "15", "2000024"],
      ["N1", "VN", "", "15", "3000036"],
      ["PO1", "1", "3", "UN", "24.95", "SR", "EN", ISBN1],
      ["PID", "F", "", "", "", "CAFE SPECIAL 2026"],
      ["PO1", "2", "2", "UN", "9.00", "NT", "EN", ISBN2],
      ["CTT", "2", "5"],
    ]);
  });

  it("renders and parses an 850 round-trip", () => {
    const wire = render850(ENVELOPE_850, baseOrder());
    const framed = parseX12(wire);
    expect(framed.ok).toBe(true);
    expect(framed.findings).toEqual([]);
    const interchange = framed.interchanges[0]!;
    expect(interchange.usage).toBe("T");
    const group = interchange.groups[0]!;
    expect(group.gs01).toBe("PO");
    const tx = group.transactions[0]!;
    expect(tx.st01).toBe("850");
    expect(tx.st02).toBe("0001");

    expect(wire).toContain("BEG*00*SA*PO-12345**20260115**AC\n");
    expect(wire).toContain("CUR*SE*CAD\n");
    expect(wire).toContain("REF*PD*SPRING-26\n");
    expect(wire).toContain("CSH*O\n");
    expect(wire).toContain("DTM*001*20260215\n");
    expect(wire).toContain("N1*BT**15*1000012\n");
    expect(wire).toContain("N1*ST**15*2000024\n");
    expect(wire).toContain("N1*VN**15*3000036\n");
    expect(wire).toContain(`PO1*1*3*UN*24.95*SR*EN*${ISBN1}\n`);
    expect(wire).toContain("PID*F****CAFE SPECIAL 2026\n");
    expect(wire).toContain(`PO1*2*2*UN*9.00*NT*EN*${ISBN2}\n`);
    expect(wire).toContain("CTT*2*5\n");

    const parsed = parse850(tx);
    expect(parsed.findings).toEqual([]);
    expect(parsed).toMatchObject({
      po_number: "PO-12345",
      order_date: "20260115",
      currency: "CAD",
      backorder: "O",
      ...ORDER_SANS,
      promo_code: "SPRING-26",
      cancel_after: "20260215",
      ctt_lines: 2,
      ctt_units: 5,
      ctt_count: 2,
    });
    expect(parsed.lines).toHaveLength(2);
    expect(parsed.lines[0]).toMatchObject({
      line_number: 1,
      line_no: "1",
      qty: 3,
      uom: "UN",
      price_basis: "SR",
      price_cents: 2495,
      unit_price_cents: 2495,
      isbn13: ISBN1,
      isbn_qualifier: "EN",
      qualifiers: { price_basis: "SR", item_id: "EN" },
      identifiers: [{ qualifier: "EN", value: ISBN1 }],
      description: "CAFE SPECIAL 2026",
    });
    expect(parsed.lines[1]).toMatchObject({
      line_number: 2,
      line_no: "2",
      qty: 2,
      uom: "UN",
      price_basis: "NT",
      price_cents: 900,
      unit_price_cents: 900,
      isbn13: ISBN2,
      isbn_qualifier: "EN",
      identifiers: [{ qualifier: "EN", value: ISBN2 }],
      description: "",
    });
  });

  it("supports legacy net prices, omitted promo/cancel fields, and all backorder rules", () => {
    const legacyBody = build850Body(
      baseOrder({
        promo_code: null,
        cancel_after: null,
        lines: [{ isbn13: ISBN1, qty: 1, net_unit_cents: 1250 }],
      }),
    );
    expect(legacyBody.find((seg) => seg[0] === "PO1")).toEqual([
      "PO1",
      "1",
      "1",
      "UN",
      "12.50",
      "NT",
      "EN",
      ISBN1,
    ]);
    expect(legacyBody.some((seg) => seg[0] === "REF")).toBe(false);
    expect(legacyBody.some((seg) => seg[0] === "DTM")).toBe(false);

    for (const rule of ["O", "B", "Y", "N"] as const) {
      const body = build850Body(baseOrder({ backorder: rule, currency: "USD" }));
      expect(body.find((seg) => seg[0] === "CSH")).toEqual(["CSH", rule]);
      const parsed = parse850Body(body);
      expect(parsed.findings).toEqual([]);
      expect(parsed.backorder).toBe(rule);
      expect(parsed.currency).toBe("USD");
    }
  });

  it("folds PID descriptions to ASCII and caps them at 80 characters", () => {
    const body = build850Body(
      baseOrder({
        lines: [
          {
            isbn13: ISBN1,
            qty: 1,
            price_basis: "NT",
            unit_price_cents: 100,
            description: `  Ünïcödé *~^|> ${"x".repeat(100)}  `,
          },
        ],
      }),
    );
    const pid = body.find((seg) => seg[0] === "PID")!;
    expect(pid[5]).toHaveLength(80);
    expect(pid[5]!.startsWith("UNICODE ")).toBe(true);
    expect(pid[5]).not.toMatch(/[*~^|>]/);

    const blank = build850Body(
      baseOrder({
        lines: [{ isbn13: ISBN1, qty: 1, price_basis: "NT", unit_price_cents: 100, description: "   " }],
      }),
    );
    expect(blank.some((seg) => seg[0] === "PID")).toBe(false);
  });

  it("refuses duplicate ISBNs, invalid SANs, invalid ISBN-13 and empty lines", () => {
    expectBuildError(
      baseOrder({
        lines: [
          { isbn13: ISBN1, qty: 1, price_basis: "NT", unit_price_cents: 100 },
          { isbn13: ISBN1, qty: 2, price_basis: "NT", unit_price_cents: 100 },
        ],
      }),
      /already on this order/,
    );

    for (const sans of [
      { bill_to_san: "1000013" },
      { ship_to_san: "1234567" },
      { vendor_san: "1000080" },
    ]) {
      expectBuildError(baseOrder(sans), /is not a valid SAN/);
    }

    expectBuildError(
      baseOrder({
        lines: [{ isbn13: "9780000000018", qty: 1, price_basis: "NT", unit_price_cents: 100 }],
      }),
      /not a valid ISBN-13/,
    );
    expectBuildError(
      baseOrder({
        lines: [{ isbn13: "0000000019", qty: 1, price_basis: "NT", unit_price_cents: 100 }],
      }),
      /not a valid ISBN-13/,
    );

    expectBuildError(baseOrder({ lines: [] }), /at least one line/);
  });

  it("refuses zero, negative, null and fractional prices and bad line contracts", () => {
    const badPrices: Edi850Line[] = [
      { isbn13: ISBN1, qty: 1, price_basis: "SR", unit_price_cents: 0 },
      { isbn13: ISBN1, qty: 1, price_basis: "NT", unit_price_cents: -1 },
      { isbn13: ISBN1, qty: 1, price_basis: "SR", unit_price_cents: null },
      { isbn13: ISBN1, qty: 1, price_basis: "NT", unit_price_cents: 100.5 },
      { isbn13: ISBN1, qty: 1, net_unit_cents: 0 },
      { isbn13: ISBN1, qty: 1, net_unit_cents: null },
      { isbn13: ISBN1, qty: 1, net_unit_cents: -100 },
    ];
    for (const line of badPrices) {
      expectBuildError(baseOrder({ lines: [line] }), /positive known/);
    }

    const conflicting = {
      isbn13: ISBN1,
      qty: 1,
      price_basis: "SR",
      unit_price_cents: 100,
      net_unit_cents: 100,
    } as unknown as Edi850Line;
    expectBuildError(baseOrder({ lines: [conflicting] }), /specify an SR or NT price basis/);

    const badBasis = {
      isbn13: ISBN1,
      qty: 1,
      price_basis: "ZZ",
      unit_price_cents: 100,
    } as unknown as Edi850Line;
    expectBuildError(baseOrder({ lines: [badBasis] }), /specify an SR or NT price basis/);

    const missingBasis = {
      isbn13: ISBN1,
      qty: 1,
      unit_price_cents: 100,
    } as unknown as Edi850Line;
    expectBuildError(baseOrder({ lines: [missingBasis] }), /specify an SR or NT price basis/);
  });

  it("refuses PO numbers over the profile length limit and bad header fields", () => {
    expectBuildError(baseOrder({ po_number: "12345678901234", max_po_length: 13 }), /PO number/);
    expectBuildError(baseOrder({ po_number: "1".repeat(23) }), /PO number/);
    expectBuildError(baseOrder({ po_number: "PO#123" }), /PO number/);
    expectBuildError(baseOrder({ po_number: "" }), /PO number/);
    expectBuildError(baseOrder({ po_number: "PO-1", max_po_length: 0 }), /limit/);
    expectBuildError(baseOrder({ po_number: "PO-1", max_po_length: 23 }), /limit/);

    const maxLengthPo = "1".repeat(22);
    const atLimit = build850Body(baseOrder({ po_number: maxLengthPo }));
    expect(atLimit.find((seg) => seg[0] === "BEG")![3]).toBe(maxLengthPo);
    const customLimit = build850Body(baseOrder({ po_number: "1234567890123", max_po_length: 13 }));
    expect(customLimit.find((seg) => seg[0] === "BEG")![3]).toBe("1234567890123");

    expectBuildError(baseOrder({ order_date: "2026-01-15" }), /Order date/);
    expectBuildError(baseOrder({ cancel_after: "202602" }), /Cancel date/);
    expectBuildError(baseOrder({ promo_code: "BAD CODE" }), /promotion code/);
    expectBuildError(baseOrder({ promo_code: "X".repeat(31) }), /promotion code/);

    for (const qty of [0, -1, 1.5, 1_000_000_000, Number.NaN]) {
      expectBuildError(
        baseOrder({
          lines: [{ isbn13: ISBN1, qty, price_basis: "NT", unit_price_cents: 100 }],
        }),
        /quantity/,
      );
    }
  });

  it("parse850 flags non-850 transactions and mismatched or malformed CTT totals", () => {
    const valid = build850Body(baseOrder());
    const not850 = parse850Body(valid, "997");
    expect(codesOf(not850)).toEqual(["NOT_850"]);

    const badCount = mutateSegment(
      valid,
      (seg) => seg[0] === "CTT",
      (seg) => {
        seg[1] = "3";
      },
    );
    expect(codesOf(parse850Body(badCount))).toEqual(["CTT_COUNT"]);

    const badUnits = mutateSegment(
      valid,
      (seg) => seg[0] === "CTT",
      (seg) => {
        seg[2] = "9";
      },
    );
    expect(codesOf(parse850Body(badUnits))).toEqual(["CTT_UNITS"]);

    const nonNumeric = mutateSegment(
      valid,
      (seg) => seg[0] === "CTT",
      (seg) => {
        seg[1] = "x";
        seg[2] = "y";
      },
    );
    expect(codesOf(parse850Body(nonNumeric))).toEqual(["CTT01", "CTT02"]);
  });

  it("parse850 flags invalid SANs, bad party qualifiers and missing N1 parties", () => {
    const valid = build850Body(baseOrder());
    const badSan = mutateSegment(
      valid,
      (seg) => seg[0] === "N1" && seg[1] === "BT",
      (seg) => {
        seg[4] = "1000013";
      },
    );
    expect(codesOf(parse850Body(badSan))).toEqual(["N1_SAN"]);

    const badQualifier = mutateSegment(
      valid,
      (seg) => seg[0] === "N1" && seg[1] === "ST",
      (seg) => {
        seg[3] = "ZZ";
      },
    );
    expect(codesOf(parse850Body(badQualifier))).toEqual(["N1_QUALIFIER"]);

    for (const role of ["BT", "ST", "VN"]) {
      const missing = valid.filter((seg) => !(seg[0] === "N1" && seg[1] === role));
      expect(codesOf(parse850Body(missing))).toEqual(["PARTY_MISSING"]);
    }
  });

  it("parse850 flags invalid or conflicting item identifiers", () => {
    const valid = build850Body(baseOrder());

    const invalidEn = mutateSegment(
      valid,
      (seg) => seg[0] === "PO1",
      (seg) => {
        seg[7] = "9780000000018";
      },
    );
    const parsedEn = parse850Body(invalidEn);
    expect(codesOf(parsedEn)).toEqual(["ID_INVALID"]);
    expect(parsedEn.lines[0]!.isbn13).toBeNull();

    const invalidIb = mutateSegment(
      valid,
      (seg) => seg[0] === "PO1",
      (seg) => {
        seg[6] = "IB";
        seg[7] = "0000000018";
      },
    );
    expect(codesOf(parse850Body(invalidIb))).toEqual(["ID_INVALID"]);

    const invalidUk = mutateSegment(
      valid,
      (seg) => seg[0] === "PO1",
      (seg) => {
        seg[6] = "UK";
        seg[7] = `1${ISBN1}`;
      },
    );
    expect(codesOf(parse850Body(invalidUk))).toEqual(["ID_INVALID"]);

    const validIb = mutateSegment(
      valid,
      (seg) => seg[0] === "PO1",
      (seg) => {
        seg[6] = "IB";
        seg[7] = "000000006X";
      },
    );
    const parsedIb = parse850Body(validIb);
    expect(parsedIb.findings).toEqual([]);
    expect(parsedIb.lines[0]!.isbn13).toBe("9780000000064");
    expect(parsedIb.lines[0]!.isbn_qualifier).toBe("IB");
    expect(parsedIb.lines[0]!.identifiers).toEqual([{ qualifier: "IB", value: "000000006X" }]);

    const validUk = mutateSegment(
      valid,
      (seg) => seg[0] === "PO1",
      (seg) => {
        seg[6] = "UK";
        seg[7] = `0${ISBN3}`;
      },
    );
    const parsedUk = parse850Body(validUk);
    expect(parsedUk.findings).toEqual([]);
    expect(parsedUk.lines[0]!.isbn13).toBe(ISBN3);
    expect(parsedUk.lines[0]!.identifiers).toEqual([{ qualifier: "UK", value: `0${ISBN3}` }]);

    const conflict = mutateSegment(
      valid,
      (seg) => seg[0] === "PO1",
      (seg) => {
        seg.push("IB", "0000000027");
      },
    );
    const parsedConflict = parse850Body(conflict);
    expect(codesOf(parsedConflict)).toEqual(["ID_CONFLICT"]);
    expect(parsedConflict.lines[0]!.isbn13).toBeNull();

    const noIsbn = mutateSegment(
      valid,
      (seg) => seg[0] === "PO1",
      (seg) => {
        seg[6] = "UP";
        seg[7] = "SKU-1";
      },
    );
    const parsedNoIsbn = parse850Body(noIsbn);
    expect(codesOf(parsedNoIsbn)).toEqual(["NO_ISBN"]);
    expect(parsedNoIsbn.lines[0]!.isbn13).toBeNull();
    expect(parsedNoIsbn.lines[0]!.identifiers).toEqual([{ qualifier: "UP", value: "SKU-1" }]);
  });

  it("parse850 flags missing BEG, bad header fields and missing lines", () => {
    const valid = build850Body(baseOrder());

    const noBeg = valid.filter((seg) => seg[0] !== "BEG");
    const parsedNoBeg = parse850Body(noBeg);
    expect(codesOf(parsedNoBeg)).toEqual(["NO_BEG"]);
    expect(parsedNoBeg.po_number).toBe("");

    const badPo = mutateSegment(
      valid,
      (seg) => seg[0] === "BEG",
      (seg) => {
        seg[3] = "A".repeat(23);
      },
    );
    expect(codesOf(parse850Body(badPo))).toEqual(["BEG03"]);

    const badDate = mutateSegment(
      valid,
      (seg) => seg[0] === "BEG",
      (seg) => {
        seg[5] = "2026-01-15";
      },
    );
    expect(codesOf(parse850Body(badDate))).toEqual(["BEG05"]);

    const badCurrency = mutateSegment(
      valid,
      (seg) => seg[0] === "CUR",
      (seg) => {
        seg[1] = "BY";
        seg[2] = "EUR";
      },
    );
    expect(codesOf(parse850Body(badCurrency))).toEqual(["CURRENCY"]);

    const badBackorder = mutateSegment(
      valid,
      (seg) => seg[0] === "CSH",
      (seg) => {
        seg[1] = "Z";
      },
    );
    expect(codesOf(parse850Body(badBackorder))).toEqual(["CSH"]);

    const noLines = valid.filter((seg) => !["PO1", "PID", "CTT"].includes(seg[0]!));
    const parsedNoLines = parse850Body(noLines);
    expect(codesOf(parsedNoLines)).toEqual(["NO_LINES", "NO_CTT"]);
    expect(parsedNoLines.lines).toEqual([]);
  });

  it("parse850 flags malformed PO1 line fields", () => {
    const valid = build850Body(baseOrder());

    const cases: { field: number; value: string; expected: string[] }[] = [
      { field: 1, value: "0", expected: ["PO101"] },
      { field: 2, value: "0", expected: ["PO102", "CTT_UNITS"] },
      { field: 3, value: "CS", expected: ["PO103"] },
      { field: 4, value: "12.345", expected: ["PO104"] },
      { field: 5, value: "ZZ", expected: ["PO105"] },
    ];
    for (const { field, value, expected } of cases) {
      const body = mutateSegment(
        valid,
        (seg) => seg[0] === "PO1",
        (seg) => {
          seg[field] = value;
        },
      );
      expect(codesOf(parse850Body(body))).toEqual(expected);
    }
  });
});
