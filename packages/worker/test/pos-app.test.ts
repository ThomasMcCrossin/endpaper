import { describe, expect, it } from "vitest";
import { posApp } from "../src/pos-app.ts";
import { POS_FILES, POS_VERSION } from "../src/pos-app.generated.ts";

const get = (pathname: string, headers: Record<string, string> = {}) => posApp(new Request(
  `https://north.test${pathname}`, { headers },
));

describe("the till app", () => {
  it("serves only its own files, cached for good when the name is hashed and revalidated otherwise", async () => {
    expect(await get("/pos/").text()).toBe(POS_FILES["index.html"]);
    for (const address of [
      "/pos/constructor", "/pos/precache.json", "/pos//index.html",
    ]) expect(get(address).status, address).toBe(404);

    const script = Object.keys(POS_FILES).find((name) => name.endsWith(".js") && name !== "sw.js")!;
    expect(get(`/pos/${script}`).headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    const worker = get("/pos/sw.js");
    expect(worker.headers.get("cache-control")).toBe("no-cache");
    expect(worker.headers.get("etag")).toBe(`"${POS_VERSION}"`);
    expect(get("/pos/sw.js", { "if-none-match": `"${POS_VERSION}"` }).status).toBe(304);
    expect(get("/pos/sw.js", { "if-none-match": "\"old\"" }).status).toBe(200);
  });
});
