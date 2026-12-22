export type ImportKind = "catalogue" | "inventory" | "customers" | "store_credit";

/** Dependency order: later kinds refer to earlier ones. */
export const IMPORT_KINDS: readonly ImportKind[] = ["catalogue", "customers", "inventory", "store_credit"];

export interface Finding {
  severity: "error" | "warning";
  code: string;
  message: string;
  fix: string;
  file?: ImportKind;
  line?: number;
  column?: string;
  /** Set when the problem stops the whole file, so skipping bad rows cannot get past it. */
  fatal?: boolean;
}
