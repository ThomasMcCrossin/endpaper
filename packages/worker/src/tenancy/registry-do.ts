import { DurableObject } from "cloudflare:workers";
import { durableDriver } from "../db/durable-driver.ts";
import type { PageRequest } from "../db/store.ts";
import { Sql } from "../db/sql.ts";
import type { Env } from "../env.ts";
import { AppError } from "../errors.ts";
import type { Directory } from "./platform.ts";
import * as registry from "./registry.ts";

export const REGISTRY_NAME = "registry";

type Failure = { status: AppError["status"]; code: string; message: string; fields: Record<string, string> };
type Answer = { value: unknown } | { error: Failure };

const OPERATIONS = {
  resolveHost: (sql: Sql, hostname: string) => registry.resolveHost(sql, hostname),
  createTenant: (sql: Sql, input: Parameters<Directory["createTenant"]>[0]) => registry.createTenant(sql, input),
  getTenant: (sql: Sql, id: string) => registry.getTenant(sql, id),
  listTenants: (sql: Sql, request: PageRequest) => registry.listTenants(sql, request),
  addHostname: (sql: Sql, input: Parameters<Directory["addHostname"]>[0]) => registry.addHostname(sql, input),
  removeHostname: (sql: Sql, tenant: string, hostname: string) => registry.removeHostname(sql, tenant, hostname),
  setHostnameStatus: (sql: Sql, tenant: string, hostname: string, status: registry.HostnameStatus) => registry.setHostnameStatus(sql, tenant, hostname, status),
  setTenantStatus: (sql: Sql, id: string, status: registry.TenantStatus, now: string) => registry.setTenantStatus(sql, id, status, now),
  beginDeletion: (sql: Sql, id: string, now: string) => registry.beginDeletion(sql, id, now),
  deleteTenant: (sql: Sql, id: string) => registry.deleteTenant(sql, id),
};
type Operation = keyof typeof OPERATIONS;

/** Hostname to tenant id, and nothing else about a store. One object for the whole deployment. */
export class TenantRegistry extends DurableObject<Env> {
  private readonly sql: Sql;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = new Sql(durableDriver(ctx.storage));
    registry.migrateRegistry(this.sql);
  }

  /** An error class does not survive a call between objects, so expected errors travel as data. */
  async call(operation: Operation, args: unknown[]): Promise<string> {
    let answer: Answer;
    try {
      answer = { value: (OPERATIONS[operation] as (sql: Sql, ...rest: unknown[]) => unknown)(this.sql, ...args) ?? null };
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      answer = { error: { status: error.status, code: error.code, message: error.message, fields: error.fields } };
    }
    return JSON.stringify(answer);
  }
}

export function remoteDirectory(object: { call(operation: Operation, args: unknown[]): Promise<string> }): Directory {
  const call = async (operation: Operation, ...args: unknown[]): Promise<never> => {
    const answer = JSON.parse(await object.call(operation, args)) as Answer;
    if ("error" in answer) throw new AppError(answer.error.status, answer.error.code, answer.error.message, answer.error.fields);
    return answer.value as never;
  };
  return {
    resolveHost: (hostname) => call("resolveHost", hostname),
    createTenant: (input) => call("createTenant", input),
    getTenant: (id) => call("getTenant", id),
    listTenants: (request) => call("listTenants", request),
    addHostname: (input) => call("addHostname", input),
    removeHostname: (tenant, hostname) => call("removeHostname", tenant, hostname),
    setHostnameStatus: (tenant, hostname, status) => call("setHostnameStatus", tenant, hostname, status),
    setTenantStatus: (id, status, now) => call("setTenantStatus", id, status, now),
    beginDeletion: (id, now) => call("beginDeletion", id, now),
    deleteTenant: (id) => call("deleteTenant", id),
  };
}
