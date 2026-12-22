// ISBN helpers. Everything is stored as ISBN-13 digits.
const digits = (s: string) => s.replace(/[^0-9Xx]/g, "").toUpperCase();

export function isValidIsbn13(s: string): boolean {
  // 979-0 is ISMN (printed music), not ISBN.
  if (!/^(?:978\d|979[1-9])\d{9}$/.test(s)) return false;
  const sum = [...s].reduce((a, ch, i) => a + Number(ch) * (i % 2 ? 3 : 1), 0);
  return sum % 10 === 0;
}

export function isValidIsbn10(s: string): boolean {
  if (!/^\d{9}[\dX]$/.test(s)) return false;
  const sum = [...s].reduce((a, ch, i) => a + (ch === "X" ? 10 : Number(ch)) * (10 - i), 0);
  return sum % 11 === 0;
}

export function isbn10to13(s: string): string {
  const core = "978" + s.slice(0, 9);
  const sum = [...core].reduce((a, ch, i) => a + Number(ch) * (i % 2 ? 3 : 1), 0);
  return core + ((10 - (sum % 10)) % 10);
}

const isValidUpcA = (s: string) => [...s].reduce((a, ch, i) => a + Number(ch) * (i % 2 ? 1 : 3), 0) % 10 === 0;

// Strip an optional 2- or 5-digit EAN add-on suffix (e.g. "9780143127741 51700") before
// validating. Spaces and hyphens are ignored when measuring the compact form.
function stripEanAddon(raw: string): string {
  const compact = raw.trim().replace(/[\s-]/g, "").toUpperCase();
  const allDigits = (s: string) => /^\d*$/.test(s);
  if (compact.length === 18 && allDigits(compact)) return compact.slice(0, 13);
  if (compact.length === 15) {
    if (allDigits(compact) && isValidIsbn13(compact.slice(0, 13))) return compact.slice(0, 13);
    // A damaged 978/979 barcode must not become the ISBN-10 its first ten digits happen to spell.
    if (!/^97[89]/.test(compact) && allDigits(compact.slice(10)) && isValidIsbn10(compact.slice(0, 10))) return compact.slice(0, 10);
  }
  // Twelve unbroken digits that check out as a UPC-A are a UPC-A, and 978/979 is a cut-off barcode.
  const barcode = /^97[89]/.test(compact) || (/^\d{12}$/.test(raw.trim()) && isValidUpcA(compact));
  if (compact.length === 12 && !barcode && allDigits(compact.slice(10)) && isValidIsbn10(compact.slice(0, 10))) {
    return compact.slice(0, 10);
  }
  return compact;
}

// Returns the ISBN-13 for a typed or scanned ISBN-10/13 (hyphens and an optional EAN add-on
// allowed), or null.
export function normalizeIsbn(input: string): string | null {
  const d = digits(stripEanAddon(input));
  if (d.length === 13 && isValidIsbn13(d)) return d;
  if (d.length === 10 && isValidIsbn10(d)) return isbn10to13(d);
  return null;
}
