import { readFileSync } from "node:fs";
import { planImport, type ImportKind, type PlanOptions, type ProfileName, type Snapshot } from "../src/index.ts";

export const fixtureUrl = (profile: string, name: string) => new URL(`./fixtures/${profile}/${name}.csv`, import.meta.url);

const NAMES: [ImportKind, string][] = [
  ["catalogue", "catalogue"],
  ["inventory", "inventory"],
  ["customers", "customers"],
  ["store_credit", "credit"],
];

export const fixtureFiles = (profile: ProfileName) =>
  Object.fromEntries(NAMES.map(([kind, name]) => [kind, { data: new Uint8Array(readFileSync(fixtureUrl(profile, name))) }]));

/** Plan from CSV text. */
export function plan(files: Partial<Record<ImportKind, string>>, options?: PlanOptions, existing?: Snapshot) {
  return planImport({
    files: Object.fromEntries(Object.entries(files).map(([kind, data]) => [kind, { data: data! }])),
    options,
    existing,
  });
}

/** A structurally valid, invented ISBN-13. */
export function isbn(n: number): string {
  const core = `978000${String(n).padStart(6, "0")}`;
  const sum = [...core].reduce((a, ch, i) => a + Number(ch) * (i % 2 ? 3 : 1), 0);
  return core + ((10 - (sum % 10)) % 10);
}

/** Seeded, so a failing loop can be replayed. */
export function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function shuffle<T>(items: readonly T[], next: () => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}
