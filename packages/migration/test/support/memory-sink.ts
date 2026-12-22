import type { ImportBatch, ImportSink } from "../../src/apply.ts";
import { emptySnapshot, entryKey, indexSnapshot, type Snapshot } from "../../src/snapshot.ts";

export class MemorySink implements ImportSink {
  snapshot: Snapshot;
  readonly batches: ImportBatch[] = [];
  private readonly keys = new Map<string, string[]>();
  /** Throw on the write after this many successful batches. */
  failAfter = Number.POSITIVE_INFINITY;

  constructor(initial: Snapshot = emptySnapshot()) {
    this.snapshot = structuredClone(initial);
  }

  async readSnapshot(): Promise<Snapshot> {
    return structuredClone(this.snapshot);
  }

  async appliedKeys(plan_id: string): Promise<readonly string[]> {
    return this.keys.get(plan_id) ?? [];
  }

  async writeBatch(batch: ImportBatch): Promise<void> {
    const keys = this.keys.get(batch.plan_id) ?? [];
    if (keys.includes(batch.idempotency_key)) return;
    if (this.batches.length >= this.failAfter) throw new Error("sink failed");
    const entries = indexSnapshot(this.snapshot, batch.entity) as Map<string, unknown>;
    for (const op of batch.operations) entries.set(entryKey[op.entity](op.after as never), structuredClone(op.after));
    (this.snapshot[batch.entity] as unknown[]) = [...entries.values()];
    this.batches.push(batch);
    this.keys.set(batch.plan_id, [...keys, batch.idempotency_key]);
  }
}
