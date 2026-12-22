// The till app at /pos/, embedded in the Worker. It holds no store data, so it needs no sign-in and
// still opens when a session has expired.
import { POS_FILES, POS_VERSION } from "./pos-app.generated.ts";

const TYPES: Record<string, string> = {
  html: "text/html; charset=utf-8", js: "text/javascript; charset=utf-8", css: "text/css; charset=utf-8",
  svg: "image/svg+xml", webmanifest: "application/manifest+json",
};
// Sent on sw.js too: a service worker's own policy governs what it may fetch while installing.
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; manifest-src 'self'; worker-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'";
const HASHED = /-[0-9a-f]{10}\.\w+$/;
const ETAG = `"${POS_VERSION}"`;

const reply = (body: string | null, status: number, headers: Record<string, string> = {}): Response =>
  new Response(body, { status, headers: { "content-security-policy": CSP, "x-content-type-options": "nosniff", ...headers } });

const matches = (header: string | null): boolean =>
  header !== null && header.split(",").some((tag) => { const t = tag.trim().replace(/^W\//, ""); return t === "*" || t === ETAG; });

/** Answers `/pos` and everything under `/pos/`. */
export function posApp(request: Request): Response {
  if (request.method !== "GET" && request.method !== "HEAD") return reply("Method not allowed", 405, { allow: "GET, HEAD" });
  const { pathname } = new URL(request.url);
  if (pathname === "/pos") return reply(null, 308, { location: "/pos/" });
  // index.html is served as itself: the service worker precaches it, and a redirect cannot answer a navigation.
  const name = pathname.slice("/pos/".length) || "index.html";
  if (!pathname.startsWith("/pos/") || !Object.hasOwn(POS_FILES, name)) return reply("Not found", 404);
  const hashed = HASHED.test(name);
  const headers = {
    "content-type": TYPES[name.slice(name.lastIndexOf(".") + 1)]!,
    ...(hashed ? { "cache-control": "public, max-age=31536000, immutable" } : { "cache-control": "no-cache", etag: ETAG }),
  };
  if (!hashed && matches(request.headers.get("if-none-match"))) return reply(null, 304, headers);
  return reply(request.method === "HEAD" ? null : POS_FILES[name]!, 200, headers);
}
