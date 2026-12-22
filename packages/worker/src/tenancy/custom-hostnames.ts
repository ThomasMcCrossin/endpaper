// Cloudflare for SaaS: each store's own domain is a custom hostname on the platform's zone.
import { z } from "zod";
import { AppError, conflict } from "../errors.ts";

export interface CustomHostnames {
  create(hostname: string): Promise<{ external_id: string; active: boolean }>;
  status(external_id: string): Promise<boolean>;
  remove(external_id: string): Promise<void>;
}

const Answer = z.object({ success: z.literal(true), result: z.object({ id: z.string().min(1), status: z.string() }) });
// Cloudflare's code for a hostname that already exists on a zone.
const DUPLICATE = 1406;

// The message carries only the HTTP status and Cloudflare's numeric codes, never the request.
const failed = (detail: string): AppError =>
  new AppError(503, "custom_hostname_failed", `Cloudflare could not update the custom hostname (${detail}). Try again in a few minutes.`);

export function cloudflareCustomHostnames(options: { zone_id: string; api_token: string; fetch: typeof fetch }): CustomHostnames {
  // Unbound, because the Workers fetch rejects being called as a method.
  const { zone_id, api_token, fetch: send } = options;
  const base = `https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(zone_id)}/custom_hostnames`;

  async function call(method: string, path: string, body?: unknown): Promise<{ status: number; ok: boolean; json: unknown; codes: number[] }> {
    let response: Response;
    try {
      response = await send(base + path, {
        method,
        headers: { authorization: `Bearer ${api_token}`, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch {
      throw failed("no response");
    }
    const json: unknown = await response.json().catch(() => null);
    const errors = z.object({ errors: z.array(z.object({ code: z.number() })) }).safeParse(json);
    return { status: response.status, ok: response.ok, json, codes: errors.success ? errors.data.errors.map((e) => e.code) : [] };
  }

  const detail = (answer: { status: number; codes: number[] }): string =>
    `HTTP ${answer.status}${answer.codes.length ? `, code ${answer.codes.join(", ")}` : ""}`;

  function read(answer: Awaited<ReturnType<typeof call>>): z.infer<typeof Answer>["result"] {
    const parsed = Answer.safeParse(answer.json);
    if (!answer.ok || !parsed.success) throw failed(detail(answer));
    return parsed.data.result;
  }

  return {
    async create(hostname) {
      const answer = await call("POST", "", { hostname, ssl: { method: "http", type: "dv" } });
      if (answer.codes.includes(DUPLICATE))
        throw conflict("hostname_taken", "That hostname is already registered with Cloudflare. Remove it there, or choose another.");
      const result = read(answer);
      return { external_id: result.id, active: result.status === "active" };
    },
    async status(external_id) {
      return read(await call("GET", `/${encodeURIComponent(external_id)}`)).status === "active";
    },
    async remove(external_id) {
      // Success is a bare {id}. Already gone is success, so a retry can finish.
      const answer = await call("DELETE", `/${encodeURIComponent(external_id)}`);
      if (!answer.ok && answer.status !== 404) throw failed(detail(answer));
    },
  };
}
