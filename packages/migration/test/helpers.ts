import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  applyPlan,
  emptySnapshot,
  entryKey,
  indexSnapshot,
  planImport,
  type ImportBatch,
  type ImportKind,
  type ImportSink,
  type Plan,
  type PlanOptions,
  type ProfileName,
  type Snapshot,
} from "../src/index.ts";

export const BOOK_A = "9780000000019";
export const BOOK_B = "9780000000026";
export const BOOK_C = "9780000000033";
export const BOOK_D = "9780000000040";
export const BOOK_E = "9780000000057";
export const BOOK_F = "9780000000095";

export const fixturePath = (profile: string, name: string) =>
  fileURLToPath(new URL(`./fixtures/${profile}/${name}.csv`, import.meta.url));

export function fixtureFiles(profile: ProfileName) {
  const data = (name: string) => ({ data: new Uint8Array(readFileSync(fixturePath(profile, name))) });
  return {
    catalogue: data("catalogue"),
    inventory: data("inventory"),
    customers: data("customers"),
    store_credit: data("credit"),
  };
}

export function plan(files: Partial<Record<ImportKind, string>>, existing?: Snapshot, options?: PlanOptions) {
  const inputs = Object.fromEntries(Object.entries(files).map(([kind, data]) => [kind, { data }]));
  return planImport({ files: inputs, existing, options });
}

export const errorCodes = (p: Plan) => p.findings.filter((f) => f.severity === "error").map((f) => f.code);

export const apply = (p: Plan, store: MemoryStore, skip_bad_rows = false) =>
  applyPlan(p, store, { confirm_plan_id: p.plan_id, skip_bad_rows });

export class MemoryStore implements ImportSink {
  snapshot: Snapshot;
  readonly batches: ImportBatch[] = [];
  /** Writes fail once this many batches are in. */
  failAfter = Infinity;

  constructor(initial: Snapshot = emptySnapshot()) {
    this.snapshot = structuredClone(initial);
  }

  async readSnapshot() {
    return structuredClone(this.snapshot);
  }

  async appliedKeys(plan_id: string) {
    return this.batches.filter((b) => b.plan_id === plan_id).map((b) => b.idempotency_key);
  }

  async writeBatch(batch: ImportBatch) {
    if (this.batches.some((b) => b.idempotency_key === batch.idempotency_key)) return;
    if (this.batches.length >= this.failAfter) throw new Error("write failed");
    const entries = indexSnapshot(this.snapshot, batch.entity) as Map<string, unknown>;
    for (const op of batch.operations) entries.set(entryKey[op.entity](op.after as never), structuredClone(op.after));
    (this.snapshot[batch.entity] as unknown[]) = [...entries.values()];
    this.batches.push(batch);
  }
}

/** A store holding what these files import. */
export async function storeWith(files: Partial<Record<ImportKind, string>>) {
  const store = new MemoryStore();
  await apply(await plan(files), store);
  return store;
}
