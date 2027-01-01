import type { Role } from "@endpaper/admin";
import { describe, expect, it } from "vitest";
import { assertMayRefund, approvalFor, approvalsView, posPermissions, setApprovalSettings } from "../src/approvals.ts";
import { type Actor, OWNER, type TenantContext } from "../src/context.ts";
import { writeSetting } from "../src/db/store.ts";
import { createStaff, getStaff, setStaffPermissions, updateStaff } from "../src/staff.ts";
import { deploy, ok } from "./support/deployment.ts";
import { testTenant } from "./support/tenant.ts";

async function people() {
  const ctx = testTenant();
  const add = async (name: string, role: Role) => {
    const made = await createStaff(ctx, { name, email: `${name.toLowerCase()}@example.com`, role });
    const actor = { id: made.staff.id, name, role };
    return { key: made.sign_in_key, id: made.staff.id, actor, till: { ...ctx, actor } as TenantContext };
  };
  return { ctx, manager: await add("Sam", "manager"), cashier: await add("Kit", "associate"), other: await add("Robin", "associate") };
}
const AREAS = ["refunds", "stored_value", "drawer"] as const;
const needed = { status: 409, code: "approval_needed" };

const turnOn = (ctx: TenantContext, ...areas: (typeof AREAS)[number][]) => areas.forEach((area) => writeSetting(ctx, `approvals.${area}`, true));
const approvedAt = (till: TenantContext, other: Actor): TenantContext => ({ ...till, approver: () => other });

describe("approvalFor", () => {
  it("never stops anyone while the setting is off", async () => {
    const { cashier } = await people();
    for (const area of AREAS) expect(approvalFor(cashier.till, area)).toBeNull();
  });

  it("asks for someone who may approve, one area at a time, once its setting is on", async () => {
    const { ctx, cashier, manager, other } = await people();
    turnOn(ctx, "drawer");
    expect(approvalFor(cashier.till, "refunds")).toBeNull();
    expect(() => approvalFor(cashier.till, "drawer")).toThrow(expect.objectContaining({ ...needed, message: "This needs approval from someone who may approve." }));
    expect(approvalFor(manager.till, "drawer")).toEqual(manager.actor);
    expect(approvalFor(ctx, "drawer")).toEqual(OWNER);
    expect(approvalFor(approvedAt(cashier.till, manager.actor), "drawer")).toEqual(manager.actor);
    expect(() => approvalFor(approvedAt(cashier.till, other.actor), "drawer")).toThrow(expect.objectContaining(needed));
  });

  it("reads the permission when it writes, not when the request arrived", async () => {
    const { ctx, cashier, manager, other } = await people();
    turnOn(ctx, "refunds");
    setStaffPermissions(ctx, cashier.id, { may_approve: true });
    expect(approvalFor(cashier.till, "refunds")).toEqual(cashier.actor);
    const held = approvedAt(other.till, manager.actor);
    setStaffPermissions(ctx, manager.id, { may_approve: false });
    setStaffPermissions(ctx, cashier.id, { may_approve: false });
    for (const till of [held, cashier.till, manager.till]) expect(() => approvalFor(till, "refunds")).toThrow(expect.objectContaining(needed));
  });

  it("refuses refunds only to someone who may neither refund nor approve", async () => {
    const { ctx, cashier, manager } = await people();
    const refused = expect.objectContaining({ status: 409, code: "refund_not_allowed" });
    expect(() => assertMayRefund(cashier.till)).not.toThrow();
    for (const person of [cashier, manager]) setStaffPermissions(ctx, person.id, { may_refund: false });
    expect(() => assertMayRefund(cashier.till)).toThrow(refused);
    expect(() => assertMayRefund(manager.till)).not.toThrow();
    // A screen is told the same.
    expect(posPermissions(manager.till)).toMatchObject({ may_refund: true, may_approve: true });
    expect(posPermissions(cashier.till)).toMatchObject({ may_refund: false, may_approve: false });
  });
});

describe("permissions and settings", () => {
  const stored = (ctx: TenantContext, id: string) => ctx.sql.all("SELECT permission, allowed FROM staff_permissions WHERE staff_id = ?", id);

  it("follow the role unless the owner says otherwise, through promotion and demotion", async () => {
    const { ctx, cashier, manager } = await people();
    expect(getStaff(ctx, cashier.id)).toMatchObject({ may_refund: true, may_approve: false });
    expect(getStaff(ctx, manager.id)).toMatchObject({ may_refund: true, may_approve: true });
    setStaffPermissions(ctx, cashier.id, { may_refund: true, may_approve: false });
    expect(stored(ctx, cashier.id)).toEqual([]);
    expect(updateStaff(ctx, cashier.id, { role: "manager" })).toMatchObject({ may_approve: true });
    expect(updateStaff(ctx, cashier.id, { role: "associate" })).toMatchObject({ may_approve: false });
    setStaffPermissions(ctx, cashier.id, { may_approve: true });
    updateStaff(ctx, cashier.id, { role: "manager" });
    expect(stored(ctx, cashier.id)).toEqual([]);
  });

  it("always leave owners able to refund and approve", async () => {
    const { ctx, cashier } = await people();
    setStaffPermissions(ctx, cashier.id, { may_refund: false });
    expect(updateStaff(ctx, cashier.id, { role: "owner" })).toMatchObject({ may_refund: true, may_approve: true });
    expect(() => setStaffPermissions(ctx, cashier.id, { may_approve: false })).toThrow(expect.objectContaining({ code: "owner_permissions" }));
    expect(posPermissions(ctx)).toMatchObject({ may_refund: true, may_approve: true });
  });

  it("are changed by the owner alone", async () => {
    const { manager, cashier } = await people();
    for (const change of [
      () => setApprovalSettings(manager.till, { refunds: false }),
      () => setStaffPermissions(manager.till, cashier.id, { may_approve: true }),
      () => approvalsView(manager.till),
    ]) expect(change).toThrow("Only the owner");
  });

  it("turns no area on until someone who may approve has a PIN", async () => {
    const { ctx } = await people();
    expect(() => setApprovalSettings(ctx, { refunds: false, drawer: true }))
      .toThrow(expect.objectContaining({ status: 409, code: "pin_needed", message: "Set a PIN for someone who may approve first." }));
    expect(setApprovalSettings(ctx, { drawer: false })).toEqual({ refunds: false, stored_value: false, drawer: false });
  });

  it("record who changed what, and only what changed", async () => {
    const { ctx, cashier } = await people();
    turnOn(ctx, "refunds");
    setApprovalSettings(ctx, { refunds: false, drawer: false });
    setStaffPermissions(ctx, cashier.id, { may_refund: true, may_approve: true });
    updateStaff(ctx, cashier.id, { role: "manager" });
    updateStaff(ctx, cashier.id, { role: "associate" });
    const by = { actor_id: "owner", actor_name: "Owner", at: "2026-12-21T15:00:00.000Z" };
    const theirs = { ...by, subject_id: cashier.id, subject_name: "Kit", what: "may_approve" };
    expect(approvalsView(ctx).changes).toEqual([
      { ...theirs, old_value: true, new_value: false },
      { ...theirs, old_value: false, new_value: true },
      { ...by, subject_id: null, subject_name: null, what: "refunds", old_value: true, new_value: false },
    ]);
  });

  it("tell a screen what this person needs", async () => {
    const { ctx, cashier, manager } = await people();
    turnOn(ctx, "refunds", "drawer");
    const areas = (refunds: boolean, drawer: boolean) => ({ refunds: { needs_approval: refunds }, stored_value: { needs_approval: false }, drawer: { needs_approval: drawer } });
    expect(posPermissions(cashier.till)).toEqual({ may_refund: true, may_approve: false, areas: areas(true, true) });
    expect(posPermissions(manager.till)).toEqual({ may_refund: true, may_approve: true, areas: areas(false, false) });
  });
});

describe("over HTTP", () => {
  it("answers any staff member, and takes changes from the owner alone", async () => {
    const deployment = await deploy();
    try {
      const store = await deployment.store("Northern Leaf Books", "books.test");
      const made = ok(await store.post("/staff", { name: "Kit Example", email: "kit@example.com", role: "associate" }));
      const as = (path: string, method = "GET", body?: unknown) => deployment.fetch(`${store.origin}${path}`, {
        method, headers: { authorization: `Bearer ${made.sign_in_key}`, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}),
      });
      expect((await as("/api/pos/permissions")).body).toMatchObject({ may_refund: true, may_approve: false });
      for (const reply of [
        await as("/api/approvals"), await as("/api/approvals", "POST", { refunds: false }),
        await as(`/api/staff/${made.staff.id}/permissions`, "POST", { may_approve: true }),
        await as("/admin/approvals", "POST"), await as(`/admin/staff/${made.staff.id}/permissions`, "POST"),
      ]) expect(reply.status).toBe(403);
      expect((await store.post("/approvals", { refunds: true })).body.error.code).toBe("pin_needed");
      expect((await store.post("/approvals", { refunds: "yes" })).status).toBe(422);
      expect(ok(await store.post(`/staff/${made.staff.id}/permissions`, { may_approve: true }))).toMatchObject({ may_approve: true });
      expect((await as("/api/pos/permissions")).body).toMatchObject({ may_approve: true, areas: { refunds: { needs_approval: false } } });
    } finally {
      await deployment.dispose();
    }
  });
});
