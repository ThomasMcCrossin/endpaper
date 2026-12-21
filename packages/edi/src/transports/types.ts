// The transport contract every EDI mailbox implementation maps onto. Types only; no I/O.

/** X12 transaction sets a bookstore exchanges with a distributor. */
export type EdiDocumentType = "850" | "855" | "856" | "810" | "997";

export const EDI_DOCUMENT_TYPES: readonly EdiDocumentType[] = ["850", "855", "856", "810", "997"];

export type EdiEnvironment = "sandbox" | "production";

/** What a transport can carry. Callers read this instead of testing for a concrete adapter. */
export interface EdiTransportCapabilities {
  /** Whether one outbound interchange may carry more than one ST/SE transaction set. */
  readonly supportsMultiSt: boolean;
  /** Transaction sets this connection exchanges, in either direction. */
  readonly supportedDocuments: readonly EdiDocumentType[];
  /** Outbound interchanges must carry ISA15 `T` in sandbox and `P` in production. */
  readonly environment: EdiEnvironment;
}

export interface EdiTransportObject {
  id: string;
  filename: string;
  byte_length: number;
  received_at: string;
  direction: "inbound" | "outbound";
  /** Known only when the transport has read the file; one file holds one type of transaction set. */
  document_type?: string;
  metadata?: Record<string, string>;
}

export interface EdiPutInput {
  filename: string;
  payload: Uint8Array | string;
  metadata?: Record<string, string>;
}

export interface EdiPutResult {
  id: string;
  filename: string;
  byte_length: number;
  accepted_at: string;
}

export interface EdiSettleInput {
  outcome: "accepted" | "rejected" | "archived";
  note?: string;
}

export interface EdiTransport {
  readonly name: string;
  readonly capabilities: EdiTransportCapabilities;
  /** Inbound files waiting to be settled. */
  list(): Promise<EdiTransportObject[]>;
  /**
   * Deliver one file. Rejects before anything is sent when the file breaks the capabilities. After
   * a connection failure the outcome is unknown: check with the partner before sending again.
   */
  put(input: EdiPutInput): Promise<EdiPutResult>;
  /** The exact bytes received. Reading never settles. */
  get(id: string): Promise<Uint8Array>;
  /** Take one inbound file out of the inbox once its contents are safely stored. */
  settle(id: string, input: EdiSettleInput): Promise<void>;
}
