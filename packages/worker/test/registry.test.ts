import { describe, expect, it } from "vitest";
import { Sql } from "../src/db/sql.ts";
import {
  addHostname, beginDeletion, createTenant, deleteTenant, getTenant, listTenants, migrateRegistry, removeHostname, resolveHost,
  setHostnameStatus, setTenantStatus,
} from "../src/tenancy/registry.ts";
import { NodeSqlDriver } from "./support/tenant.ts";

const now = "2026-12-21T15:00:00.000Z";
const registry = () => {
  const sql = new Sql(new NodeSqlDriver());
  migrateRegistry(sql);
  createTenant(sql, { id: "t_a", name: "Northern Leaf Books", now });
  createTenant(sql, { id: "t_b", name: "Maple Book Distribution", now });
  return sql;
};
const host = (tenant_id: string, hostname: string) => ({ tenant_id, hostname, status: "pending" as const, external_id: null, now });

describe("registry", () => {
  it("resolves a pending hostname with the tenant's status", () => {
    const sql = registry();
    migrateRegistry(sql);
    addHostname(sql, host("t_a", "books.example.com"));
    setTenantStatus(sql, "t_a", "suspended", now);
    expect(resolveHost(sql, "books.example.com")).toEqual({ tenant_id: "t_a", status: "suspended" });
    expect(resolveHost(sql, "other.example.com")).toBeNull();
  });
  it("never moves a hostname to another tenant", () => {
    const sql = registry();
    addHostname(sql, host("t_a", "books.example.com"));
    expect(() => addHostname(sql, host("t_b", "books.example.com"))).toThrow("already in use");
    expect(() => addHostname(sql, host("t_a", "books.example.com"))).toThrow("already in use");
    expect(resolveHost(sql, "books.example.com")?.tenant_id).toBe("t_a");
    expect(() => addHostname(sql, host("t_none", "x.example.com"))).toThrow("not found");
  });
  it("changes only the tenant's own hostnames", () => {
    const sql = registry();
    addHostname(sql, host("t_a", "books.example.com"));
    expect(() => removeHostname(sql, "t_b", "books.example.com")).toThrow("not found");
    expect(() => setHostnameStatus(sql, "t_b", "books.example.com", "active")).toThrow("not found");
    setHostnameStatus(sql, "t_a", "books.example.com", "active");
    expect(getTenant(sql, "t_a")?.hostnames).toMatchObject([{ hostname: "books.example.com", status: "active" }]);
    removeHostname(sql, "t_a", "books.example.com");
    expect(getTenant(sql, "t_a")?.hostnames).toEqual([]);
  });
  it("pages through tenants by id", () => {
    const sql = registry();
    const first = listTenants(sql, { limit: 1 });
    expect(first.items.map((t) => t.id)).toEqual(["t_b"]);
    const second = listTenants(sql, { limit: 1, cursor: first.next_cursor });
    expect(second.items.map((t) => t.id)).toEqual(["t_a"]);
    expect(second.next_cursor).toBeNull();
    expect(() => listTenants(sql, { limit: 0 })).toThrow("limit");
  });
  it("holds a tenant closed once its deletion has begun", () => {
    const sql = registry();
    expect(() => beginDeletion(sql, "t_a", now)).toThrow("Close the store");
    expect(() => beginDeletion(sql, "t_none", now)).toThrow("not found");
    setTenantStatus(sql, "t_a", "closed", now);
    beginDeletion(sql, "t_a", now);
    beginDeletion(sql, "t_a", now); // a repeated delete continues
    migrateRegistry(sql); // as after a restart
    for (const change of [() => setTenantStatus(sql, "t_a", "active", now), () => setTenantStatus(sql, "t_a", "suspended", now), () => addHostname(sql, host("t_a", "x.example.com"))])
      expect(change).toThrow("Repeat the delete");
    setTenantStatus(sql, "t_a", "closed", now);
    expect(getTenant(sql, "t_a")).toMatchObject({ status: "closed", deleting: true });
    addHostname(sql, host("t_b", "b.example.com"));
    expect(getTenant(sql, "t_b")).not.toHaveProperty("deleting");
    deleteTenant(sql, "t_a");
    expect(sql.all("SELECT tenant_id FROM deletions WHERE tenant_id = ?", "t_a")).toEqual([]);
  });
  it("deletes only a closed tenant, with its hostnames", () => {
    const sql = registry();
    addHostname(sql, host("t_a", "books.example.com"));
    expect(() => deleteTenant(sql, "t_a")).toThrow("Close the store");
    setTenantStatus(sql, "t_a", "closed", now);
    deleteTenant(sql, "t_a");
    expect(getTenant(sql, "t_a")).toBeNull();
    expect(resolveHost(sql, "books.example.com")).toBeNull();
    expect(() => deleteTenant(sql, "t_a")).toThrow("not found");
  });
});
