// The capability check every transport runs before it sends a file. Pure; no I/O.
import { parseX12, type X12ParseResult } from "../x12.ts";
import type { EdiTransportCapabilities } from "./types.ts";

/** A copy of the payload as bytes; text is encoded as UTF-8. */
export function payloadBytes(payload: Uint8Array | string): Uint8Array {
  return typeof payload === "string" ? new TextEncoder().encode(payload) : new Uint8Array(payload);
}

/**
 * Parse an outbound file and throw unless this connection may carry it: sound framing, exactly one
 * interchange, the environment's ISA15, supported transaction sets, and one ST unless multi-ST is on.
 */
export function assertOutbound(bytes: Uint8Array, capabilities: EdiTransportCapabilities): X12ParseResult {
  const parsed = parseX12(bytes);
  if (!parsed.ok) {
    const message = parsed.findings
      .filter((finding) => finding.severity === "error")
      .map((finding) => `${finding.code}: ${finding.message}`)
      .join("; ");
    throw new Error(`Invalid X12 framing: ${message || "unparseable interchange"}`);
  }
  if (parsed.interchanges.length !== 1) {
    throw new Error(`Expected one outbound interchange per file, found ${parsed.interchanges.length}.`);
  }
  const interchange = parsed.interchanges[0]!;
  const usage = capabilities.environment === "production" ? "P" : "T";
  if (interchange.usage !== usage) {
    throw new Error(`ISA15 is '${interchange.usage}', but the ${capabilities.environment} environment sends '${usage}'.`);
  }
  const transactions = interchange.groups.flatMap((group) => group.transactions);
  if (!transactions.length) throw new Error("The outbound interchange carries no transaction.");
  const unsupported = transactions.find((tx) => !(capabilities.supportedDocuments as readonly string[]).includes(tx.st01));
  if (unsupported) throw new Error(`This transport does not carry ${unsupported.st01} transactions.`);
  if (transactions.length > 1 && !capabilities.supportsMultiSt) {
    throw new Error(`This transport carries one transaction per interchange, found ${transactions.length}.`);
  }
  return parsed;
}
