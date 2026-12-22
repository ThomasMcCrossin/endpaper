import { describe, expect, it } from "vitest";
import { authenticate, hashKey, hasRole, requireRole, setOwnerKeyHash, signIn } from "../src/auth.ts";
import { type Actor, OWNER, type TenantContext } from "../src/context.ts";
import { createStaff, getStaff, listStaff, resetStaffKey, setStaffActive, updateStaff } from "../src/staff.ts";
import { createVault, hasCredential, sealCredential } from "../src/vault.ts";
import { testTenant } from "./support/tenant.ts";

const ownerKey = `epk_${"a".repeat(43)}`;
const robin = { name: "Robin Example", email: "robin@example.com", role: "manager" };
const request = (headers: Record<string, string>) => new Request("https://books.example.com/admin/x", { headers });
const withCookie = (token: string) => request({ cookie: `__Host-endpaper=${token}` });
const withKey = (key: string) => request({ authorization: `Bearer ${key}` });
const as = (ctx: TenantContext, actor: Actor | null): TenantContext => ({ ...ctx, actor });
const badKey = { status: 401, code: "bad_key", fields: { key: "Not recognised." } };

describe("staff sign-in", () => {
  it("signs in with their own key, stored only as a hash", async () => {
    const ctx = testTenant();
    const { staff, sign_in_key } = await createStaff(ctx, robin);
    expect(sign_in_key).toMatch(/^eps_[A-Za-z0-9_-]{43}$/);
    expect(staff).not.toHaveProperty("key_hash");
    expect(ctx.sql.get("SELECT key_hash FROM staff WHERE id = ?", staff.id)).toEqual({ key_hash: await hashKey(sign_in_key) });
    const actor = { id: staff.id, name: "Robin Example", role: "manager" };
    const session = await signIn(ctx, sign_in_key);
    expect(session.actor).toEqual(actor);
    expect(await authenticate(ctx, withCookie(session.token))).toMatchObject({ via: "session", actor });
    expect(await authenticate(ctx, withKey(sign_in_key))).toMatchObject({ via: "key", actor });
    expect(listStaff(ctx)[0]!.last_sign_in_at).toBe("2026-12-21T15:00:00.000Z");
  });
  it("refuses a wrong, reset or deactivated key, and ends their sessions", async () => {
    const ctx = testTenant();
    const { staff, sign_in_key } = await createStaff(ctx, robin);
    await expect(signIn(ctx, `eps_${"x".repeat(43)}`)).rejects.toMatchObject(badKey);
    await expect(signIn(ctx, "eps_short")).rejects.toMatchObject(badKey);
    const first = await signIn(ctx, sign_in_key);
    const reset = await resetStaffKey(ctx, staff.id);
    await expect(signIn(ctx, sign_in_key)).rejects.toMatchObject(badKey);
    expect(await authenticate(ctx, withKey(sign_in_key))).toBeNull();
    expect(await authenticate(ctx, withCookie(first.token))).toBeNull();
    const second = await signIn(ctx, reset.sign_in_key);
    expect((await setStaffActive(ctx, staff.id, false)).active).toBe(false);
    await expect(signIn(ctx, reset.sign_in_key)).rejects.toMatchObject(badKey);
    expect(await authenticate(ctx, withKey(reset.sign_in_key))).toBeNull();
    expect(await authenticate(ctx, withCookie(second.token))).toBeNull();
    await expect(resetStaffKey(ctx, staff.id)).rejects.toMatchObject({ status: 409, code: "staff_inactive" });
    expect((await setStaffActive(ctx, staff.id, true)).active).toBe(true);
    await expect(signIn(ctx, reset.sign_in_key)).rejects.toMatchObject(badKey);
    expect(await authenticate(ctx, withCookie(second.token))).toBeNull();
  });
  it("applies a new role to an existing session on the next request", async () => {
    const ctx = testTenant();
    const { staff, sign_in_key } = await createStaff(ctx, robin);
    const session = await signIn(ctx, sign_in_key);
    updateStaff(ctx, staff.id, { role: "associate" });
    expect((await authenticate(ctx, withCookie(session.token)))!.actor.role).toBe("associate");
  });
  it("ends staff sessions when the owner key is rotated, and keeps an owner session the owner's", async () => {
    const ctx = testTenant();
    setOwnerKeyHash(ctx, await hashKey(ownerKey));
    const { sign_in_key } = await createStaff(ctx, robin);
    const owner = await signIn(ctx, ownerKey), staff = await signIn(ctx, sign_in_key);
    expect(await authenticate(ctx, withCookie(owner.token))).toMatchObject({ via: "session", actor: OWNER });
    setOwnerKeyHash(ctx, await hashKey(ownerKey));
    expect(await authenticate(ctx, withCookie(staff.token))).toBeNull();
  });
});

describe("staff accounts", () => {
  it("checks details, keeps emails unique and lists active people first", async () => {
    const ctx = testTenant();
    const first = await createStaff(ctx, { ...robin, name: "  Alex Example " });
    expect(first.staff.name).toBe("Alex Example");
    const second = await createStaff(ctx, { ...robin, email: "sam@example.com", name: "Sam Example" });
    await expect(createStaff(ctx, { ...robin, email: "ROBIN@example.com" })).rejects.toMatchObject({ status: 422, fields: { email: expect.any(String) } });
    expect(() => updateStaff(ctx, second.staff.id, { email: "Robin@Example.com" })).toThrow("already uses");
    expect(updateStaff(ctx, first.staff.id, { email: "ROBIN@example.com" }).email).toBe("ROBIN@example.com");
    await expect(createStaff(ctx, { name: " ", email: "nobody", role: "boss" })).rejects
      .toMatchObject({ status: 422, fields: { name: expect.any(String), email: expect.any(String), role: expect.any(String) } });
    expect(() => updateStaff(ctx, "staff_none", {})).toThrow("not found");
    expect(getStaff(ctx, second.staff.id)).toEqual(second.staff);
    expect(() => getStaff(ctx, "staff_none")).toThrow("not found");
    await setStaffActive(ctx, first.staff.id, false);
    expect(listStaff(ctx).map((person) => person.name)).toEqual(["Sam Example", "Alex Example"]);
  });
  it("stops at 200 people", async () => {
    const ctx = testTenant();
    for (let i = 0; i < 200; i += 1) await createStaff(ctx, { ...robin, email: `person${i}@example.com` });
    await expect(createStaff(ctx, robin)).rejects.toMatchObject({ status: 409 });
  });
  it("is for owners only", async () => {
    const ctx = testTenant();
    const { staff } = await createStaff(ctx, robin);
    for (const actor of [null, { ...staff }, { ...staff, role: "associate" as const }]) {
      const other = as(ctx, actor);
      expect(() => listStaff(other)).toThrow("Only the owner");
      expect(() => getStaff(other, staff.id)).toThrow("Only the owner");
      expect(() => updateStaff(other, staff.id, {})).toThrow("Only the owner");
      await expect(createStaff(other, robin)).rejects.toMatchObject({ status: 403, code: "forbidden" });
      await expect(setStaffActive(other, staff.id, false)).rejects.toMatchObject({ status: 403 });
      await expect(resetStaffKey(other, staff.id)).rejects.toMatchObject({ status: 403 });
    }
    expect(hasRole(null, "associate")).toBe(false);
    expect(hasRole(staff, "associate")).toBe(true);
    expect(() => requireRole(as(ctx, staff), "owner")).toThrow("Only the owner can do this.");
    expect(() => requireRole(as(ctx, null), "manager")).toThrow("Only a manager or the owner can do this.");
    expect(requireRole(as(ctx, staff), "manager")).toBe(staff);
  });
  it("stops a staff owner deactivating or demoting themselves", async () => {
    const ctx = testTenant();
    const { staff } = await createStaff(ctx, { ...robin, role: "owner" });
    const self = as(ctx, staff);
    await expect(setStaffActive(self, staff.id, false)).rejects.toMatchObject({ status: 409, code: "staff_self" });
    expect(() => updateStaff(self, staff.id, { role: "manager" })).toThrow("your own role");
    expect(updateStaff(self, staff.id, { name: "Robin E.", role: "owner" }).name).toBe("Robin E.");
    expect(listStaff(self)[0]).toMatchObject({ active: true, role: "owner" });
  });

  it("does not store a password from someone whose access has ended", async () => {
    const ctx = testTenant({ vault: await createVault(btoa("k".repeat(32)), "tenant_test") });
    let signedIn = true;
    const store = await sealCredential({ ...ctx, current: () => (signedIn ? ctx.actor : null) }, "partner:a", "example");
    signedIn = false;
    expect(store).toThrow(expect.objectContaining({ status: 401 }));
    expect(hasCredential(ctx, "partner:a")).toBe(false);
  });

  it("stops a change already under way when access is taken away", async () => {
    const ctx = testTenant();
    const { staff, sign_in_key } = await createStaff(ctx, { name: "Alex Example", email: "alex@example.com", role: "owner" });
    const found = (await authenticate(ctx, new Request("https://books.example.com/api/staff", { headers: { authorization: `Bearer ${sign_in_key}` } })))!;
    const adding = createStaff({ ...ctx, actor: found.actor, current: found.current }, { name: "Jo Example", email: "jo@example.com", role: "owner" });
    const refused = expect(adding).rejects.toMatchObject({ status: 401 });
    await setStaffActive(ctx, staff.id, false);
    await refused;
    expect(listStaff(ctx)).toHaveLength(1);
  });
});
