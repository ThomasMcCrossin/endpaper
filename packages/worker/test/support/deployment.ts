// The whole Worker in the real Workers runtime: bundled as it deploys, run by Miniflare. No network.
import type { CatalogueSnapshot } from "@endpaper/pos/catalogue";
import {
  addCashTender, addItem, buildSale, cartTotals, emptyCart, settle, storeDate, type SaleDocument,
} from "@endpaper/pos/sale";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";

export const PLATFORM_TOKEN = "test-platform-token";
export const PROFILE = {
  store_name: "Northern Leaf Books", legal_name: "Northern Leaf Books Ltd.", san: "1000012", mailbox_id: "S1000012",
  province: "NS", timezone: "America/Halifax", contact_email: "owner@northern-leaf.test",
  street: "12 Example Lane", city: "Halifax", postal_code: "B3H 1A1",
};

/** The body of a reply that succeeded. */
export function ok(reply: Reply): any {
  if (reply.status >= 300) throw new Error(`${reply.status} ${reply.text}`);
  return reply.body;
}

/** One title paid in cash, as the till builds it. */
export function ringUp(catalogue: CatalogueSnapshot, isbn: string): SaleDocument {
  const item = catalogue.items.find((i) => i.isbn === isbn)!, { store } = catalogue;
  const { sku, title, price_cents, tax_class } = item;
  const line = { sku, isbn, barcode: item.barcode ?? null, title, unit_cents: price_cents, tax_class };
  const cart = addItem(emptyCart(), line), sold_at = new Date("2026-12-21T16:00:00.000Z");
  const total = cartTotals(cart, store.province, storeDate(sold_at, store.time_zone)).total_cents;
  const tendered = addCashTender(cart, settle(total, [{ kind: "cash", tendered_cents: 0 }]).cash_due_cents);
  const built = buildSale(tendered, { sale_id: crypto.randomUUID(), register_id: "R1", receipt_number: "R1-1", sold_at, store });
  if (!built.ok) throw new Error(JSON.stringify(built.error));
  return built.sale;
}

export interface Reply { status: number; body: any; text: string; bytes: Uint8Array<ArrayBuffer>; headers: Headers; rowsRead: number }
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
  /** Run SQL inside one store's database, `ALARM` to fire its alarm now, `UNSET` to drop it. Test build only. */
  sql(store: Store, query: string, ...bindings: (string | number | null)[]): Promise<Record<string, unknown>[]>;
  dispose(): Promise<void>;
}

const ENTRY = `
import { DurableObject } from "cloudflare:workers";
import worker, { BusinessDO as Base, TenantRegistry } from "./index.ts";
import { createBuiltinSftp } from "./edi/sftp-client.ts";
export { TenantRegistry };
export class BusinessDO extends Base {
  taken = [];
  snapshots = SNAPSHOTS ? async ({ stream, ...about }) => {
    this.taken.push({ ...about, text: await new Response(stream().pipeThrough(new DecompressionStream("gzip"))).text() });
  } : null;
  sftp = ALLOW_LOOPBACK_SFTP
    ? (identity) => {
        const inner = createBuiltinSftp(identity, { allowLoopbackForTest: true });
        return (conn) => inner(conn.host === "sftp.localtest.invalid" ? { ...conn, host: "127.0.0.1" } : conn);
      }
    : ((identity) => createBuiltinSftp(identity));
  async testSql(query, bindings) {
    if (query === "SNAPSHOTS") return this.taken;
    if (query === "UNSET") { await this.ctx.storage.deleteAlarm(); return []; }
    if (query === "COPIES") return (await this.env.BACKUPS.list()).objects.map((object) => object.key);
    if (query === "UNZIP_COPIES") { // as they were before backups were compressed
      const bucket = this.env.BACKUPS;
      for (const { key } of (await bucket.list()).objects.filter(({ key }) => key.endsWith(".gz"))) {
        const { body, customMetadata: about } = await bucket.get(key);
        const plain = await new Response(body.pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
        await bucket.put(key.slice(0, -3), plain, { customMetadata: { ...about, filename: about.filename.slice(0, -3) } });
        await bucket.delete(key);
      }
      return [];
    }
    if (query === "SLOW_UPLOADS") {
      const bucket = this.env.BACKUPS;
      this.env = { ...this.env, BACKUPS: {
        put: async (...args) => { await new Promise((done) => setTimeout(done, 2000)); return bucket.put(...args); },
        list: (options) => bucket.list(options), get: (key) => bucket.get(key), delete: (keys) => bucket.delete(keys),
      } };
      return [];
    }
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

const NODE_BUILTINS = [
  "assert", "buffer", "child_process", "crypto", "dns", "events", "fs", "http", "https",
  "net", "os", "path", "process", "stream", "string_decoder", "timers", "tls", "tty", "url", "util", "zlib",
];

const bundleCache = new Map<string, Promise<string>>();

function getBundleText(snapshots: boolean, allowLoopbackSftp: boolean): Promise<string> {
  const key = `${snapshots}:${allowLoopbackSftp}`;
  let cached = bundleCache.get(key);
  if (!cached) {
    const src = fileURLToPath(new URL("../../src/", import.meta.url));
    cached = build({
      define: {
        SNAPSHOTS: String(snapshots),
        ALLOW_LOOPBACK_SFTP: String(allowLoopbackSftp),
      },
      stdin: { contents: ENTRY, resolveDir: src, loader: "ts" },
      bundle: true, write: false, format: "esm", target: "es2022", conditions: ["workerd", "worker", "browser"],
      banner: { js: 'import { createRequire as __cr } from "node:module"; const require = __cr(import.meta.url);' },
      external: ["cloudflare:workers", "cloudflare:sockets", "node:*", ...NODE_BUILTINS],
      plugins: [{
        name: "stub-optional-native-addons",
        setup(b) {
          b.onResolve({ filter: /(cpu-features|\.node$)/ }, (args) => ({ path: args.path, namespace: "native-stub" }));
          b.onLoad({ filter: /.*/, namespace: "native-stub" }, () => ({ contents: "throw new Error('native bindings disabled in Workers');", loader: "js" }));
        },
      }],
    }).then((bundle) => bundle.outputFiles[0]!.text);
    bundleCache.set(key, cached);
  }
  return cached;
}

/** `snapshots` keeps scheduled backups in memory; `r2` binds a real Miniflare R2 bucket (`BACKUPS`); `rateLimits` binds Miniflare rate limiters. */
export async function deploy(options: {
  snapshots?: boolean;
  r2?: boolean;
  credentialKey?: string;
  rateLimits?: { checkout: number; search: number; sitemap: number };
  allowLoopbackSftp?: boolean;
  /** Keep every store in this directory, so that another deployment can be started on it. */
  directory?: string;
} = {}): Promise<Deployment> {
  const contents = await getBundleText(options.snapshots ?? false, options.allowLoopbackSftp ?? false);
  const text = (value: string) => ({ type: "text" as const, value });
  const rateLimit = (namespace: string, limit: number) => ({ type: "rate-limit" as const, namespace, simple: { limit, period: 60 as const } });
  const mf = new Miniflare({
    ...(options.directory ? { resourcePersistencePath: options.directory } : {}),
    workers: [{
      config: {
        name: "endpaper",
        compatibilityDate: "2026-12-01",
        manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents } } },
        env: {
          PLATFORM_ADMIN_TOKEN: text(PLATFORM_TOKEN),
          PLATFORM_HOSTNAME: text("platform.test"),
          CREDENTIAL_KEY: text(options.credentialKey ?? Buffer.alloc(32, 7).toString("base64")),
          ...(options.r2 ? { BACKUPS: { type: "r2" as const, name: "endpaper-backups" } } : {}),
          ...(options.rateLimits ? {
            LIMIT_CHECKOUT: rateLimit("1001", options.rateLimits.checkout),
            LIMIT_SEARCH: rateLimit("1002", options.rateLimits.search),
            LIMIT_SITEMAP: rateLimit("1003", options.rateLimits.sitemap),
          } : {}),
        },
        exports: { BusinessDO: { type: "durable-object", storage: "sqlite" }, TenantRegistry: { type: "durable-object", storage: "sqlite" } },
      },
    }],
  });
  await mf.ready;

  const send = async (url: string, init: RequestInit = {}): Promise<Reply> => {
    const response = await mf.dispatchFetch(url, { redirect: "manual", ...init } as never) as unknown as Response;
    const bytes = new Uint8Array(await response.arrayBuffer()), text = new TextDecoder().decode(bytes);
    let body: unknown = null;
    if (text && response.headers.get("content-type")?.startsWith("application/json")) body = JSON.parse(text);
    return { status: response.status, body, text, bytes, headers: response.headers, rowsRead: Number(response.headers.get("x-endpaper-rows-read") ?? 0) };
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
