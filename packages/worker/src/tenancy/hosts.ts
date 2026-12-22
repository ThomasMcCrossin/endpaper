// Turns a request's host into the key the registry stores, and remembers recent answers.
import type { ResolvedHost } from "./registry.ts";

const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

export function normalizeHostname(input: string): string | null {
  // Checked before lowercasing, which folds some non-ASCII letters into ASCII ones.
  if (!/^[\x21-\x7e]+$/.test(input)) return null;
  const host = input.toLowerCase().replace(/:\d{1,5}$/, "").replace(/\.$/, "");
  if (host === "localhost") return host;
  if (host.length > 253) return null;
  const labels = host.split(".");
  if (labels.length < 2 || !labels.every((label) => LABEL.test(label))) return null;
  // A numeric last label means an IPv4 address in one of its spellings.
  return /^(\d+|0x[0-9a-f]*)$/.test(labels[labels.length - 1]!) ? null : host;
}

/** This machine, where there is no certificate and nothing crosses a network. */
export const isLocalHost = (hostname: string): boolean => /^((.*\.)?localhost|127\.0\.0\.1|\[::1\])$/.test(hostname);

const MAX_ENTRIES = 1000;
const FOUND_MS = 60_000;
const MISSING_MS = 10_000;

/** Per isolate. A change made elsewhere is seen when the entry expires. */
export class HostCache {
  private readonly entries = new Map<string, { value: ResolvedHost | null; expires: number }>();
  private cleared = 0;

  constructor(private readonly now: () => number = Date.now) {}

  async resolve(host: string, load: (host: string) => Promise<ResolvedHost | null>): Promise<ResolvedHost | null> {
    const hit = this.entries.get(host);
    if (hit && hit.expires > this.now()) return hit.value;
    const epoch = this.cleared;
    const value = await load(host);
    // A clear while loading means this answer may already be old.
    if (epoch !== this.cleared) return value;
    this.entries.delete(host);
    if (this.entries.size >= MAX_ENTRIES) this.entries.delete(this.entries.keys().next().value!);
    this.entries.set(host, { value, expires: this.now() + (value ? FOUND_MS : MISSING_MS) });
    return value;
  }

  clear(): void {
    this.cleared += 1;
    this.entries.clear();
  }
}
