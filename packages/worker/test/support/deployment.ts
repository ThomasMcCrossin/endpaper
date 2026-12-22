// The whole Worker in the real Workers runtime: bundled as it deploys, run by Miniflare. No network.
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";

export const PLATFORM_TOKEN = "test-platform-token";

export interface Reply { status: number; body: any; text: string; headers: Headers; rowsRead: number }
export interface Store {
  tenant_id: string;
  owner_key: string;
  origin: string;
  /** A JSON API call with the owner key. */
  get(path: string): Promise<Reply>;
  post(path: string, body?: unknown): Promise<Reply>;
  upload(bytes: Uint8Array | string, filename: string): Promise<Reply>;
}
export interface Deployment {
  fetch(url: string, init?: RequestInit): Promise<Reply>;
  platform(method: string, path: string, body?: unknown): Promise<Reply>;
  store(name: string, hostname: string): Promise<Store>;
  /** Run SQL inside one store's database, or `ALARM` to fire its alarm now. Test build only. */
  sql(store: Store, query: string, ...bindings: (string | number | null)[]): Promise<Record<string, unknown>[]>;
  dispose(): Promise<void>;
}

const ENTRY = `
import { DurableObject } from "cloudflare:workers";
import worker, { BusinessDO as Base, TenantRegistry } from "./index.ts";
export { TenantRegistry };
export class BusinessDO extends Base {
  taken = [];
  snapshots = SNAPSHOTS ? async ({ chunks, ...about }) => { this.taken.push({ ...about, text: await new Blob(chunks).text() }); } : null;
  async testSql(query, bindings) {
    if (query === "SNAPSHOTS") return this.taken;
    if (query === "PURGE") { await this.purge(); return []; }
    if (query === "ALARM") { const at = await this.ctx.storage.getAlarm(); await this.alarm(); return [{ at }]; }
    return this.ctx.storage.sql.exec(query, ...bindings).toArray();
  }
}
export default {
  async fetch(request, env, ctx) {
    if (new URL(request.url).hostname !== "sql.test") return worker.fetch(request, env, ctx);
    const { tenant_id, query, bindings } = await request.json();
    const ns = ctx.exports.BusinessDO;
    return Response.json(await ns.get(ns.idFromName(tenant_id)).testSql(query, bindings));
  },
};`;

/** `snapshots` keeps scheduled backups in memory; read them with the query `SNAPSHOTS`. `credentialKey` replaces the good one. */
export async function deploy(options: { snapshots?: boolean; credentialKey?: string } = {}): Promise<Deployment> {
  const src = fileURLToPath(new URL("../../src/", import.meta.url));
  const bundle = await build({
    define: { SNAPSHOTS: String(options.snapshots ?? false) },
    stdin: { contents: ENTRY, resolveDir: src, loader: "ts" },
    bundle: true, write: false, format: "esm", target: "es2022", conditions: ["workerd", "worker", "browser"], external: ["cloudflare:workers"],
  });
  const text = (value: string) => ({ type: "text" as const, value });
  const mf = new Miniflare({
    workers: [{
      config: {
        name: "endpaper",
        compatibilityDate: "2026-12-01",
        manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents: bundle.outputFiles[0]!.text } } },
        env: { PLATFORM_ADMIN_TOKEN: text(PLATFORM_TOKEN), PLATFORM_HOSTNAME: text("platform.test"), CREDENTIAL_KEY: text(options.credentialKey ?? Buffer.alloc(32, 7).toString("base64")) },
        exports: { BusinessDO: { type: "durable-object", storage: "sqlite" }, TenantRegistry: { type: "durable-object", storage: "sqlite" } },
      },
    }],
  });
  await mf.ready;

  const send = async (url: string, init: RequestInit = {}): Promise<Reply> => {
    const response = await mf.dispatchFetch(url, { redirect: "manual", ...init } as never) as unknown as Response;
    const text = await response.text();
    let body: unknown = null;
    if (response.headers.get("content-type")?.startsWith("application/json")) body = JSON.parse(text);
    return { status: response.status, body, text, headers: response.headers, rowsRead: Number(response.headers.get("x-endpaper-rows-read") ?? 0) };
  };
  const platform = (method: string, path: string, body?: unknown) => send(`https://platform.test/platform${path}`, {
    method, headers: { authorization: `Bearer ${PLATFORM_TOKEN}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return {
    fetch: send,
    platform,
    async store(name, hostname) {
      const made = await platform("POST", "/tenants", { name, hostname });
      if (made.status !== 201) throw new Error(`Provisioning failed: ${made.text}`);
      const origin = `https://${hostname}`, owner_key = made.body.owner_key as string;
      const headers = { authorization: `Bearer ${owner_key}` };
      return {
        tenant_id: made.body.tenant.id, owner_key, origin,
        get: (path) => send(`${origin}/api${path}`, { headers }),
        post: (path, body = {}) => send(`${origin}/api${path}`, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body) }),
        upload: (bytes, filename) => send(`${origin}/api/edi/inbound?filename=${encodeURIComponent(filename)}`, { method: "POST", headers, body: bytes as BodyInit }),
      };
    },
    async sql(store, query, ...bindings) {
      return (await send("https://sql.test/", { method: "POST", body: JSON.stringify({ tenant_id: store.tenant_id, query, bindings }) })).body;
    },
    dispose: () => mf.dispose(),
  };
}
