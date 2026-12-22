import fc from "fast-check";

export const SEED = Number(process.env.EDI_STRESS_SEED ?? 20261221);
const RAISED = Number(process.env.EDI_STRESS_RUNS ?? 0);

export const runs = (usual: number): number => Math.max(usual, RAISED);

export function check<T>(property: fc.IProperty<T>, usual = 100): void {
  fc.assert(property, { seed: SEED, numRuns: runs(usual) });
}

export function elapsed(work: () => unknown): number {
  const started = performance.now();
  work();
  return performance.now() - started;
}
