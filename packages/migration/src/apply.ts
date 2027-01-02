import { canonical } from "./canonical.ts";
import type { ImportKind } from "./finding.ts";
import { planId, type Operation, type Plan } from "./plan.ts";
import { entryKey, indexSnapshot, snapshotFingerprint, type Snapshot } from "./snapshot.ts";

export interface ImportBatch {
  plan_id: string;
  /** Stable for the same plan, so a sink can drop a repeat. */
  idempotency_key: string;
  entity: ImportKind;
  operations: Operation[];
}

export interface ImportSink {
  readSnapshot(): Promise<Snapshot>;
  /** Keys of this plan's batches that were already written. */
  appliedKeys(plan_id: string): Promise<readonly string[]>;
  /** Must write the whole batch and record its key atomically, and ignore a key it has seen. */
  writeBatch(batch: ImportBatch): Promise<void>;
}

export interface ApplyOptions {
  confirm_plan_id: string;
  /** Apply the good rows although some rows have errors. */
  skip_bad_rows?: boolean | undefined;
}

export type ApplyRefusal = "confirm_mismatch" | "plan_altered" | "file_errors" | "row_errors" | "snapshot_changed";

export class ApplyRefused extends Error {
  readonly code: ApplyRefusal;
  constructor(code: ApplyRefusal, message: string) {
    super(message);
    this.name = "ApplyRefused";
    this.code = code;
  }
}

export interface ApplyResult {
  batches_written: number;
  batches_skipped: number;
  operations_written: number;
}

export function planBatches(plan: Plan): ImportBatch[] {
  const batches: ImportBatch[] = [];
  let index = 0;
  for (let from = 0; from < plan.operations.length; ) {
    const entity = plan.operations[from]!.entity;
    let to = from + 1;
    while (to < plan.operations.length && to - from < plan.batch_size && plan.operations[to]!.entity === entity) to++;
    batches.push({ plan_id: plan.plan_id, idempotency_key: `${plan.plan_id}:${index++}`, entity, operations: plan.operations.slice(from, to) });
    from = to;
  }
  return batches;
}

/** The snapshot as it was before the applied batches, or null if their records no longer match. */
function rewind(snapshot: Snapshot, batches: readonly ImportBatch[]): Snapshot | null {
  const result = { ...snapshot };
  for (const kind of new Set(batches.map((b) => b.entity))) {
    const entries = indexSnapshot(snapshot, kind) as Map<string, unknown>;
    for (const batch of batches) {
      if (batch.entity !== kind) continue;
      for (const op of batch.operations) {
        const current = entries.get(op.key);
        if (current === undefined || entryKey[kind](current as never) !== op.key) return null;
        if (canonical(current) !== canonical(op.after)) return null;
        if (op.before) entries.set(op.key, op.before);
        else entries.delete(op.key);
      }
    }
    (result[kind] as unknown[]) = [...entries.values()];
  }
  return result;
}

export async function applyPlan(plan: Plan, sink: ImportSink, options: ApplyOptions): Promise<ApplyResult> {
  if (options.confirm_plan_id !== plan.plan_id) {
    throw new ApplyRefused("confirm_mismatch", "confirm_plan_id does not match this plan.");
  }
  if ((await planId(plan)) !== plan.plan_id) {
    throw new ApplyRefused("plan_altered", "The plan was changed after it was made.");
  }
  if (plan.findings.some((f) => f.fatal)) {
    throw new ApplyRefused("file_errors", "A whole file could not be imported. Fix it and plan again.");
  }
  // `blocked` is covered by the plan id; the error count alone is not.
  if ((plan.blocked.length > 0 || plan.error_count > 0) && options.skip_bad_rows !== true) {
    throw new ApplyRefused("row_errors", "Some rows have errors. Fix them, or choose to skip bad rows.");
  }

  const batches = planBatches(plan);
  const applied = new Set(await sink.appliedKeys(plan.plan_id));
  const done = batches.filter((b) => applied.has(b.idempotency_key));
  const before = rewind(await sink.readSnapshot(), done);
  if (!before || (await snapshotFingerprint(before)) !== plan.snapshot_fingerprint) {
    throw new ApplyRefused("snapshot_changed", "The data changed since the plan was made. Plan again.");
  }

  const result: ApplyResult = { batches_written: 0, batches_skipped: done.length, operations_written: 0 };
  for (const batch of batches) {
    if (applied.has(batch.idempotency_key)) continue;
    await sink.writeBatch(batch);
    result.batches_written++;
    result.operations_written += batch.operations.length;
  }
  return result;
}
