// Turning what a person opened or pasted into the bytes to check.
import { MAX_X12_BYTES } from "@endpaper/edi";

export const TOO_LARGE = `That file is larger than ${MAX_X12_BYTES / 1_000_000} MB, the most this page reads.`;
export const tooLarge = (size: number): boolean => size > MAX_X12_BYTES;

export interface Pasted {
  bytes: Uint8Array;
  /** What was changed, for the page to say. */
  notes: string[];
}

/**
 * Pasted text as UTF-8 bytes. A text box hands back plain line breaks whatever was pasted, so the
 * caller says whether the clipboard held carriage returns.
 */
export function pastedBytes(text: string, hadCarriageReturns = false): Pasted {
  const notes: string[] = [];
  let plain = text.replace(/\r\n?/g, "\n");
  if (hadCarriageReturns || plain !== text)
    notes.push("The paste used Windows or old Mac line endings. They were changed to plain line breaks, so byte positions may differ from your file.");
  if (/[^\x00-\x7f]/.test(plain))
    notes.push("The paste has accented or other special characters. Pasting hides how the file stores them, so open the file itself to check that part.");
  const isa = plain.search(/\S/);
  // When the line break ends each segment, copying often drops the last one.
  if (isa >= 0 && plain.startsWith("ISA", isa) && plain[isa + 105] === "\n" && !plain.endsWith("\n")) {
    plain += "\n";
    notes.push("A line break was added after the last line, because this file ends each line with one.");
  }
  return { bytes: new TextEncoder().encode(plain), notes };
}
