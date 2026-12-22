import { isValidIsbn } from "@endpaper/domain";

/** ISBN-13 for any valid ISBN-10 or ISBN-13, hyphenated or spaced; else null. */
export function toIsbn13(input: string): string | null {
  const compact = input.replace(/[-\s]/g, "").toUpperCase();
  if (compact.length > 13 || !isValidIsbn(compact)) return null;
  if (compact.length === 13) return compact;
  const stem = `978${compact.slice(0, 9)}`;
  let sum = 0;
  for (let i = 0; i < 12; i++) sum += Number(stem[i]) * (i % 2 === 0 ? 1 : 3);
  return `${stem}${(10 - (sum % 10)) % 10}`;
}
