import { createServer, type IncomingMessage, type Server } from "node:http";
import { pathToFileURL } from "node:url";
import { createStorefront } from "../src/index.ts";
import { coverSvg, createOrders, createSource, store } from "../test/fixtures.ts";

async function body(request: IncomingMessage): Promise<ArrayBuffer | undefined> {
  if (request.method === "GET" || request.method === "HEAD") return undefined;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > 65536) break;
    chunks.push(chunk as Buffer);
  }
  return new Uint8Array(Buffer.concat(chunks)).buffer;
}

export async function startDevServer(port = 0): Promise<{ server: Server; url: string }> {
  let origin = "";
  const source = createSource();
  const storefront = createStorefront({
    source: { ...source, getStore: async () => ({ ...store, origin }) },
    orders: createOrders().port,
    now: () => new Date(),
  });
  const server = createServer(async (incoming, outgoing) => {
    try {
      const url = new URL(incoming.url ?? "/", origin);
      const cover = /^\/covers\/(\d{13})\.svg$/.exec(url.pathname);
      if (cover) {
        const svg = coverSvg(cover[1]!);
        outgoing.writeHead(svg ? 200 : 404, { "content-type": "image/svg+xml" });
        outgoing.end(svg ?? "");
        return;
      }
      const headers = new Headers();
      for (const [name, value] of Object.entries(incoming.headers)) {
        if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(", ") : value);
      }
      const requestBody = await body(incoming);
      const response = await storefront.fetch(
        new Request(url, {
          method: incoming.method ?? "GET",
          headers,
          ...(requestBody ? { body: requestBody } : {}),
        }),
      );
      outgoing.writeHead(response.status, Object.fromEntries(response.headers));
      outgoing.end(Buffer.from(await response.arrayBuffer()));
    } catch (error) {
      console.error(error);
      outgoing.writeHead(400).end();
    }
  });
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  const address = server.address();
  origin = `http://localhost:${typeof address === "object" && address ? address.port : port}`;
  return { server, url: origin };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const { url } = await startDevServer(Number(process.env.PORT) || 0);
  console.log(`Northern Leaf Books (synthetic) at ${url}`);
}
