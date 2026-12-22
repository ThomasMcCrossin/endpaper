import { describe, expect, it } from "vitest";
import {
  assertSameOrigin, authenticate, clearedCookie, hashKey, sessionCookie, setOwnerKeyHash, signIn, signOut,
} from "../src/auth.ts";
import { OWNER } from "../src/context.ts";
import { testTenant } from "./support/tenant.ts";

const key = `epk_${"a".repeat(43)}`;
const other = `epk_${"b".repeat(43)}`;
const store = async () => {
  const ctx = testTenant();
  setOwnerKeyHash(ctx, await hashKey(key));
  return ctx;
};
const request = (headers: Record<string, string> = {}, method = "GET") => new Request("https://books.example.com/admin/x", { method, headers });
const withCookie = (token: string) => request({ cookie: `theme=dark; __Host-endpaper=${token}` });

describe("owner sign-in", () => {
  it("gives a 12 hour session and stores only its hash", async () => {
    const ctx = await store();
    const session = await signIn(ctx, key);
    expect(session.actor).toEqual(OWNER);
    expect(session.expires_at).toBe("2026-12-22T03:00:00.000Z");
    expect(ctx.sql.all("SELECT token_hash FROM sessions WHERE expires_at > ?", "")).toEqual([{ token_hash: await hashKey(session.token) }]);
    expect(await authenticate(ctx, withCookie(session.token))).toMatchObject({ via: "session", actor: OWNER });
    ctx.at(session.expires_at);
    expect(await authenticate(ctx, withCookie(session.token))).toBeNull();
  });
  it("refuses a wrong key, and any key before one is set", async () => {
    await expect(signIn(await store(), other)).rejects.toMatchObject({ status: 401 });
    await expect(signIn(testTenant(), key)).rejects.toMatchObject({ status: 401 });
  });
  it("clears expired sessions on the next sign-in", async () => {
    const ctx = await store();
    await signIn(ctx, key);
    ctx.at("2026-12-23T00:00:00.000Z");
    await signIn(ctx, key);
    expect(ctx.sql.all("SELECT token_hash FROM sessions WHERE expires_at > ?", "")).toHaveLength(1);
  });
  it("means nothing to another store", async () => {
    const session = await signIn(await store(), key);
    const elsewhere = testTenant();
    setOwnerKeyHash(elsewhere, await hashKey(other));
    expect(await authenticate(elsewhere, withCookie(session.token))).toBeNull();
    expect(await authenticate(elsewhere, request({ authorization: `Bearer ${key}` }))).toBeNull();
  });
  it("ends sessions on sign-out and on key rotation", async () => {
    const ctx = await store();
    const first = await signIn(ctx, key);
    const second = await signIn(ctx, key);
    await signOut(ctx, first.token);
    expect(await authenticate(ctx, withCookie(first.token))).toBeNull();
    expect(await authenticate(ctx, withCookie(second.token))).toMatchObject({ via: "session", actor: OWNER });
    setOwnerKeyHash(ctx, await hashKey(other));
    expect(await authenticate(ctx, withCookie(second.token))).toBeNull();
    expect(await authenticate(ctx, request({ authorization: `Bearer ${key}` }))).toBeNull();
    expect(await authenticate(ctx, request({ authorization: `Bearer ${other}` }))).toMatchObject({ via: "key", actor: OWNER });
    expect(await authenticate(ctx, request())).toBeNull();
  });
  it("sets and clears a locked-down cookie", () => {
    expect(sessionCookie("tok", "2026-12-22T03:00:00.000Z")).toBe(
      "__Host-endpaper=tok; Path=/; HttpOnly; Secure; SameSite=Strict; Expires=Tue, 22 Dec 2026 03:00:00 GMT",
    );
    expect(clearedCookie()).toContain("Max-Age=0");
  });
  it("requires the same origin for changes made with the cookie", () => {
    const post = (headers: Record<string, string>) => () => assertSameOrigin(request({ cookie: "__Host-endpaper=t", ...headers }, "POST"));
    expect(post({ origin: "https://books.example.com" })).not.toThrow();
    expect(post({ "sec-fetch-site": "same-origin" })).not.toThrow();
    for (const headers of <Record<string, string>[]>[
      {}, { origin: "https://evil.example" }, { origin: "null" }, { "sec-fetch-site": "same-site" },
      { origin: "http://books.example.com", "sec-fetch-site": "same-origin" },
    ]) expect(post(headers)).toThrow("another site");
    expect(() => assertSameOrigin(request({ cookie: "__Host-endpaper=t" }))).not.toThrow();
    expect(() => assertSameOrigin(request({ authorization: `Bearer ${key}` }, "POST"))).not.toThrow();
  });
});
