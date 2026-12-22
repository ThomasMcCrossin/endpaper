/**
 * A second, deliberately separate reading of a one-interchange file: true when the envelope
 * nesting, trailer counts and control numbers all agree. Used to audit what `parseX12` calls ok.
 */
export function wellFormed(text: string): boolean {
  const element = text[3], terminator = text[105];
  if (!text.startsWith("ISA") || element === undefined || terminator === undefined) return false;
  const isa = text.slice(0, 105).split(element);
  if (isa.length !== 17) return false;
  // Whitespace between segments is not data, and where the terminator is whitespace neither is a blank line.
  const pieces = text.slice(106).split(terminator).map((p) => p.replace(/^[ \t\r\n]+/, ""));
  if (!/^[ \t\r\n]*$/.test(pieces.pop()!)) return false;
  const rows = pieces.filter((p) => p !== "" || !/[\t\r\n]/.test(terminator)).map((p) => p.split(element));
  let i = 0, groups = 0;
  const count = (value: string | undefined, n: number) => /^\d+$/.test(value ?? "") && Number(value) === n;
  while (rows[i]?.[0] === "GS") {
    const control = rows[i++]![6]!;
    let sets = 0;
    const seen = new Set<string>();
    while (rows[i]?.[0] === "ST") {
      const id = rows[i]![2]!;
      let size = 1;
      while (rows[++i] && rows[i]![0] !== "SE") {
        if (["ISA", "IEA", "GS", "GE", "ST"].includes(rows[i]![0]!)) return false;
        size++;
      }
      if (!rows[i] || !count(rows[i]![1], size + 1) || rows[i]![2] !== id || !/^\d{4,9}$/.test(id) || seen.has(id)) return false;
      seen.add(id);
      sets++;
      i++;
    }
    if (rows[i]?.[0] !== "GE" || !count(rows[i]![1], sets) || rows[i]![2] !== control || !/^\d{1,9}$/.test(control)) return false;
    groups++;
    i++;
  }
  return groups > 0 && rows[i]?.[0] === "IEA" && i === rows.length - 1 && count(rows[i]![1], groups) && rows[i]![2] === isa[13] && /^\d{9}$/.test(isa[13]!);
}
