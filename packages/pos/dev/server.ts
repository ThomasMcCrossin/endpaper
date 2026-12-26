import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { syntheticCatalogue } from "../test/support/catalogue.ts";
import { createReceiver } from "../test/support/receiver.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
};

export function build(out: string): void {
  execFileSync(process.execPath, [path.join(root, "build.mjs"), out], { stdio: "pipe" });
}

export function createDevServer(dist: string): Server {
  const receiver = createReceiver();
  return createServer(async (req, res) => {
    const { pathname } = new URL(req.url ?? "/", "http://local");
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify(body));
    };
    if (pathname === "/api/pos/catalogue" && req.method === "GET") {
      return json(200, { ...syntheticCatalogue(), generated_at: new Date().toISOString() });
    }
    if (pathname === "/api/pos/sales" && req.method === "POST") {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += (chunk as Buffer).length;
        if (size > 1_000_000) return json(413, { error: "too_large" });
        chunks.push(chunk as Buffer);
      }
      const reply = receiver.receive({
        headers: { "Idempotency-Key": String(req.headers["idempotency-key"] ?? "") },
        body: Buffer.concat(chunks).toString("utf8"),
      });
      return json(reply.status, reply.body);
    }
    // Only plain file names from dist are served.
    const name = pathname === "/" ? "index.html" : pathname.slice(1);
    if (!/^[\w-]+(\.[\w-]+)+$/.test(name)) return json(404, { error: "not_found" });
    try {
      const content = await readFile(path.join(dist, name));
      res.writeHead(200, { "Content-Type": TYPES[path.extname(name)] ?? "application/octet-stream", "Cache-Control": "no-cache" });
      res.end(content);
    } catch {
      json(404, { error: "not_found" });
    }
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const dist = path.join(root, "dist");
  build(dist);
  const server = createDevServer(dist);
  server.listen(Number(process.env.PORT ?? 0), "127.0.0.1", () => {
    const address = server.address();
    if (typeof address === "object" && address) console.log(`Till: http://localhost:${address.port}/`);
  });
}
