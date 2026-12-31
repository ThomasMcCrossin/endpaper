import { describe, expect, it } from "vitest";
import { assertSameOrigin, authenticate, hashKey, sessionCookie, setOwnerKeyHash, signIn, signOut } from "../src/auth.ts";
import { type Actor, OWNER, type TenantContext } from "../src/context.ts";
import { createStaff, getStaff, listStaff, resetStaffKey, setStaffActive, updateStaff } from "../src/staff.ts";
import { testTenant } from "./support/tenant.ts";

const key = `epk_${"a".repeat(43)}`;
const other = `epk_${"b".repeat(43)}`;
const robin = { name: "Robin Example", email: "robin@example.com", role: "manager" };
const store = async () => {
  const ctx = testTenant();
  setOwnerKeyHash(ctx, await hashKey(key));
  return ctx;
};
const request = (headers: Record<string, string> = {}, method = "GET") => new Request("https://books.example.com/admin/x", { method, headers });
const withCookie = (token: string) => request({ cookie: `theme=dark; __Host-endpaper=${token}` });
const withKey = (value: string) => request({ authorization: `Bearer ${value}` });
const as = (ctx: TenantContext, actor: Actor | null): TenantContext => ({ ...ctx, actor });
const badKey = { status: 401, code: "bad_key" };

describe("sign-in", () => {
  it("refuses a wrong key, and gives the right one a 12 hour session stored only as a hash", async () => {
    const ctx = await store();
    await expect(signIn(ctx, other)).rejects.toMatchObject(badKey);
    expect(await authenticate(ctx, withKey(other))).toBeNull();
    const session = await signIn(ctx, key);
    expect(session.expires_at).toBe("2026-12-22T03:00:00.000Z");
    expect(ctx.sql.all("SELECT token_hash FROM sessions WHERE expires_at > ?", "")).toEqual([{ token_hash: await hashKey(session.token) }]);
    expect(await authenticate(ctx, withCookie(session.token))).toMatchObject({ via: "session", actor: OWNER });
    expect(sessionCookie(session.token, session.expires_at)).toBe(
      `__Host-endpaper=${session.token}; Path=/; HttpOnly; Secure; SameSite=Strict; Expires=Tue, 22 Dec 2026 03:00:00 GMT`,
    );
    ctx.at("2026-12-22T03:00:00.000Z");
    expect(await authenticate(ctx, withCookie(session.token))).toBeNull();
  });

  it("ends a session on sign-out, and all of them when the owner key is rotated", async () => {
    const ctx = await store();
    const first = await signIn(ctx, key), second = await signIn(ctx, key);
    await signOut(ctx, first.token);
    expect(await authenticate(ctx, withCookie(first.token))).toBeNull();
    expect(await authenticate(ctx, withCookie(second.token))).toMatchObject({ actor: OWNER });
    setOwnerKeyHash(ctx, await hashKey(other));
    expect(await authenticate(ctx, withCookie(second.token))).toBeNull();
    expect(await authenticate(ctx, withKey(key))).toBeNull();
  });

  it("gives sessions and keys that mean nothing to another store", async () => {
    const session = await signIn(await store(), key);
    const elsewhere = testTenant();
    setOwnerKeyHash(elsewhere, await hashKey(other));
    expect(await authenticate(elsewhere, withCookie(session.token))).toBeNull();
    expect(await authenticate(elsewhere, withKey(key))).toBeNull();
  });

  it("requires the same origin for changes made with the cookie", () => {
    const post = (headers: Record<string, string>) => () => assertSameOrigin(request({ cookie: "__Host-endpaper=t", ...headers }, "POST"));
    expect(post({ origin: "https://books.example.com" })).not.toThrow();
    expect(post({ "sec-fetch-site": "same-origin" })).not.toThrow();
    expect(post({})).toThrow("another site");
    expect(post({ "sec-fetch-site": "same-site" })).toThrow("another site");
    expect(post({ origin: "http://books.example.com", "sec-fetch-site": "same-origin" })).toThrow("another site");
  });
});

describe("staff", () => {
  it("sign in with their own key, and have a new role applied on the next request", async () => {
    const ctx = testTenant();
    const { staff, sign_in_key } = await createStaff(ctx, robin);
    expect(sign_in_key).toMatch(/^eps_[A-Za-z0-9_-]{43}$/);
    expect(ctx.sql.get("SELECT key_hash FROM staff WHERE id = ?", staff.id)).toEqual({ key_hash: await hashKey(sign_in_key) });
    const actor = { id: staff.id, name: "Robin Example", role: "manager" };
    const session = await signIn(ctx, sign_in_key);
    expect(await authenticate(ctx, withCookie(session.token))).toMatchObject({ via: "session", actor });
    expect(await authenticate(ctx, withKey(sign_in_key))).toMatchObject({ via: "key", actor });
    updateStaff(ctx, staff.id, { role: "associate" });
    expect((await authenticate(ctx, withCookie(session.token)))!.actor.role).toBe("associate");
  });

  it("lose their old key and sessions when it is reset or they are deactivated", async () => {
    const ctx = testTenant();
    const { staff, sign_in_key } = await createStaff(ctx, robin);
    const first = await signIn(ctx, sign_in_key);
    const reset = await resetStaffKey(ctx, staff.id);
    await expect(signIn(ctx, sign_in_key)).rejects.toMatchObject(badKey);
    expect(await authenticate(ctx, withCookie(first.token))).toBeNull();
    const second = await signIn(ctx, reset.sign_in_key);
    await setStaffActive(ctx, staff.id, false);
    expect(await authenticate(ctx, withKey(reset.sign_in_key))).toBeNull();
    await expect(resetStaffKey(ctx, staff.id)).rejects.toMatchObject({ code: "staff_inactive" });
    // Reactivating brings back neither the key nor the session.
    await setStaffActive(ctx, staff.id, true);
    await expect(signIn(ctx, reset.sign_in_key)).rejects.toMatchObject(badKey);
    expect(await authenticate(ctx, withCookie(second.token))).toBeNull();
  });

  it("cannot finish a change already under way once deactivated", async () => {
    const ctx = testTenant();
    const { staff, sign_in_key } = await createStaff(ctx, { ...robin, role: "owner" });
    const found = (await authenticate(ctx, withKey(sign_in_key)))!;
    const adding = createStaff({ ...ctx, actor: found.actor, current: found.current }, { name: "Jo", email: "jo@example.com", role: "owner" });
    const refused = expect(adding).rejects.toMatchObject({ status: 401 });
    await setStaffActive(ctx, staff.id, false);
    await refused;
    expect(listStaff(ctx)).toHaveLength(1);
  });

  it("are managed by owners only", async () => {
    const ctx = testTenant();
    const { staff } = await createStaff(ctx, robin);
    const manager = as(ctx, { ...staff });
    for (const change of [() => listStaff(manager), () => getStaff(manager, staff.id), () => updateStaff(manager, staff.id, { role: "owner" })])
      expect(change).toThrow("Only the owner");
    for (const change of [() => createStaff(manager, robin), () => setStaffActive(manager, staff.id, false), () => resetStaffKey(manager, staff.id)])
      await expect(change()).rejects.toMatchObject({ status: 403 });
  });

  it("who are owners cannot lock themselves out", async () => {
    const ctx = testTenant();
    const { staff } = await createStaff(ctx, { ...robin, role: "owner" });
    const self = as(ctx, staff);
    await expect(setStaffActive(self, staff.id, false)).rejects.toMatchObject({ status: 409, code: "staff_self" });
    expect(() => updateStaff(self, staff.id, { role: "manager" })).toThrow("your own role");
    expect(listStaff(self)[0]).toMatchObject({ active: true, role: "owner" });
  });

  it("each have their own email address, whatever its case", async () => {
    const ctx = testTenant();
    await createStaff(ctx, robin);
    const { staff } = await createStaff(ctx, { ...robin, email: "sam@example.com" });
    await expect(createStaff(ctx, { ...robin, email: "ROBIN@example.com" })).rejects.toMatchObject({ status: 422, fields: { email: expect.any(String) } });
    expect(() => updateStaff(ctx, staff.id, { email: "Robin@Example.com" })).toThrow("already uses");
  });
});
