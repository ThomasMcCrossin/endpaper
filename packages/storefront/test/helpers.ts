import { createStorefront } from "../src/index.ts";
import type { OrderResult, StoreProfile, Title } from "../src/types.ts";
import { createOrders, createSource, NOW } from "./fixtures.ts";

export const ORIGIN = "https://books.example.com";

export function setup(
  options: { store?: Partial<StoreProfile>; titles?: Title[]; result?: OrderResult } = {},
) {
  const source = createSource(options);
  const orders = createOrders(options.result);
  const storefront = createStorefront({ source, orders: orders.port, now: () => NOW });
  const get = (path: string, headers: Record<string, string> = {}) =>
    storefront.fetch(new Request(`${ORIGIN}${path}`, { headers }));
  const post = (path: string, fields: Record<string, string>, headers: Record<string, string> = {}) =>
    storefront.fetch(
      new Request(`${ORIGIN}${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "sec-fetch-site": "same-origin",
          ...headers,
        },
        body: new URLSearchParams(fields).toString(),
      }),
    );
  return { storefront, source, orders, get, post };
}

/** The "name=value" pair from Set-Cookie, ready to send back. */
export function cookieOf(response: Response): string {
  return (response.headers.get("set-cookie") ?? "").split(";")[0]!;
}

export function hidden(page: string, name: string): string {
  return new RegExp(`name="${name}" value="([^"]*)"`).exec(page)?.[1] ?? "";
}

export function jsonLdOf(page: string): Record<string, any>[] {
  return [...page.matchAll(/<script type="application\/ld\+json">(.*?)<\/script>/gs)].map((m) =>
    JSON.parse(m[1]!),
  );
}
