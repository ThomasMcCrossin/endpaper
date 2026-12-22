export type Route = "bypass" | "shell" | "asset";

/**
 * How the service worker treats a request. `/api/` is never cached or answered from cache.
 * `files` are the precached paths relative to the worker's scope.
 */
export function routeRequest(
  request: { url: string; method: string; mode: string },
  scope: string,
  files: readonly string[],
): Route {
  const url = new URL(request.url);
  const base = new URL(scope);
  if (request.method !== "GET" || url.origin !== base.origin) return "bypass";
  if (url.pathname.startsWith("/api/") || !url.pathname.startsWith(base.pathname)) return "bypass";
  const path = url.pathname.slice(base.pathname.length);
  if (request.mode === "navigate") return path === "" || path === "index.html" ? "shell" : "bypass";
  return files.includes(path) ? "asset" : "bypass";
}
