import { describe, expect, it, vi } from "vitest";
import { HostCache, isLocalHost, normalizeHostname } from "../src/tenancy/hosts.ts";

describe("normalizeHostname", () => {
  it.each([
    ["Books.Example.COM", "books.example.com"],
    ["books.example.com.:8787", "books.example.com"],
    ["localhost:8787", "localhost"],
    ["xn--bcher-kva.example", "xn--bcher-kva.example"],
  ])("accepts %s", (input, expected) => expect(normalizeHostname(input)).toBe(expected));
  it.each([
    "", ".", "books", "books..example.com", "books.example.com..", "-a.example.com", "a-.example.com", "a_b.example.com",
    "bücher.example", "\u212A.example.com", "127.0.0.1", "127.1", "0x7f.0x1", "[::1]", "::1", "a.example.com/x",
    "user@example.com", " books.example.com", `${"a".repeat(64)}.com`, `${"a.".repeat(127)}com`,
  ])("rejects %j", (input) => expect(normalizeHostname(input)).toBeNull());
});

describe("isLocalHost", () => {
  it.each(["localhost", "books.localhost", "127.0.0.1", "[::1]"])("counts %s", (host) => expect(isLocalHost(host)).toBe(true));
  it.each(["localhost.example.com", "notlocalhost", "127.0.0.2", "127.0.0.1.example.com", "books.example.com", "[::2]"])(
    "does not count %s", (host) => expect(isLocalHost(host)).toBe(false));
});

describe("HostCache", () => {
  const found = { tenant_id: "t_a", status: "active" as const };

  it("keeps a found host for 60 s and a missing one for 10 s", async () => {
    let now = 0;
    const cache = new HostCache(() => now);
    const load = vi.fn(async (host: string) => (host === "a.example" ? found : null));
    await cache.resolve("a.example", load);
    await cache.resolve("b.example", load);
    now = 9_999;
    await cache.resolve("a.example", load);
    await cache.resolve("b.example", load);
    expect(load).toHaveBeenCalledTimes(2);
    now = 10_000;
    await cache.resolve("b.example", load);
    expect(load).toHaveBeenCalledTimes(3);
    now = 60_000;
    expect(await cache.resolve("a.example", load)).toEqual(found);
    expect(load).toHaveBeenCalledTimes(4);
  });
  it("drops the oldest entry past 1000 and forgets on request", async () => {
    const cache = new HostCache(() => 0);
    const load = vi.fn(async () => found);
    for (let i = 0; i <= 1000; i += 1) await cache.resolve(`h${i}`, load);
    load.mockClear();
    await cache.resolve("h1", load);
    expect(load).not.toHaveBeenCalled();
    await cache.resolve("h0", load);
    cache.clear();
    await cache.resolve("h1000", load);
    expect(load).toHaveBeenCalledTimes(2);
  });
  it("does not cache an answer loaded across a clear, or a failed load", async () => {
    const cache = new HostCache(() => 0);
    await cache.resolve("a.example", async () => { cache.clear(); return found; });
    await expect(cache.resolve("b.example", async () => { throw new Error("down"); })).rejects.toThrow("down");
    const load = vi.fn(async () => null);
    await cache.resolve("a.example", load);
    await cache.resolve("b.example", load);
    expect(load).toHaveBeenCalledTimes(2);
  });
});
