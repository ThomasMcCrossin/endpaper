import { afterEach, describe, expect, it } from "vitest";
import { checkRateLimit, classifyRateLimit, normalizeVisitorAddress } from "../../src/shop/rate-limit.ts";
import { deploy, type Deployment, ok, PROFILE } from "../support/deployment.ts";

let deployment: Deployment | null = null;
afterEach(async () => {
  await deployment?.dispose();
  deployment = null;
});

describe("edge rate limiting", () => {
  it("classifies checkout, search and sitemap in English and French and hashes visitor addresses", async () => {
    expect(classifyRateLimit("POST", "/checkout")).toBe("checkout");
    expect(classifyRateLimit("POST", "/fr/checkout")).toBe("checkout");
    expect(classifyRateLimit("POST", "/fr//checkout")).toBe("checkout");
    expect(classifyRateLimit("POST", "/fr///checkout/")).toBe("checkout");
    expect(classifyRateLimit("POST", "/en/checkout")).toBe("checkout");
    expect(classifyRateLimit("GET", "/checkout")).toBeNull();
    expect(classifyRateLimit("GET", "/search")).toBe("search");
    expect(classifyRateLimit("GET", "/fr/search")).toBe("search");
    expect(classifyRateLimit("HEAD", "/en/search")).toBe("search");
    expect(classifyRateLimit("GET", "/sitemap.xml")).toBe("sitemap");
    expect(classifyRateLimit("GET", "/")).toBeNull();

    // IPv6 addresses in the same /64 share one rate-limit key.
    expect(normalizeVisitorAddress("2001:db8:1:2::1")).toBe("2001:0db8:0001:0002::/64");
    expect(normalizeVisitorAddress("2001:0db8:0001:0002:aaaa:bbbb:cccc:dddd")).toBe("2001:0db8:0001:0002::/64");

    const seenKeys: string[] = [];
    const req = new Request("https://books.example.com/fr/search?q=test", {
      headers: { "cf-connecting-ip": "203.0.113.42" },
    });
    const res = await checkRateLimit(req, new URL(req.url), "t1", {
      LIMIT_SEARCH: {
        async limit({ key }) {
          seenKeys.push(key);
          return { success: false };
        },
      },
    });
    expect(seenKeys).toHaveLength(1);
    expect(seenKeys[0]).not.toContain("203.0.113.42");
    expect(seenKeys[0]).toMatch(/^t1:search:[0-9a-f]{32}$/);
    expect(res!.status).toBe(429);
    expect(res!.headers.get("retry-after")).toBe("60");
    expect(await res!.text()).toContain("Trop de demandes");
  });

  it("stops floods on checkout, search and sitemap in Miniflare before waking the Durable Object", async () => {
    deployment = await deploy({ rateLimits: { checkout: 2, search: 2, sitemap: 1 } });
    const store = await deployment.store("Northern Leaf Books", "books.test");
    ok(await store.post("/setup/profile", PROFILE));
    ok(await store.post("/setup/tax", { gst_hst_registered: false, gst_hst_number: null, provincial_tax_number: null, confirmed: true }));
    ok(await store.post("/setup/brand", { display_name: "Northern Leaf Books", tagline: "", accent: "#1f4e5f" }));
    ok(await store.post("/setup/suppliers", { partners: [{ name: "Practice Books", san: "1000012", environment: "sandbox", transport: { kind: "virtual" } }] }));
    ok(await store.post("/setup/publish", {}));

    const ip = { "cf-connecting-ip": "198.51.100.7" };

    // Sitemap: 1 allowed, 2nd -> 429 with 0 DO rows read.
    const s1 = await deployment.fetch(`${store.origin}/sitemap.xml`, { headers: ip });
    expect(s1.status).toBe(200);
    const s2 = await deployment.fetch(`${store.origin}/sitemap.xml`, { headers: ip });
    expect(s2.status).toBe(429);
    expect(s2.headers.get("retry-after")).toBe("60");
    expect(s2.rowsRead).toBe(0);
    expect(s2.text).toContain("Too many requests");

    // Search across EN and FR shares the search bucket for that visitor.
    expect((await deployment.fetch(`${store.origin}/search?q=a`, { headers: ip })).status).toBe(200);
    expect((await deployment.fetch(`${store.origin}/fr/search?q=b`, { headers: ip })).status).toBe(200);
    const frSearchBlocked = await deployment.fetch(`${store.origin}/fr/search?q=c`, { headers: ip });
    expect(frSearchBlocked.status).toBe(429);
    expect(frSearchBlocked.rowsRead).toBe(0);
    expect(frSearchBlocked.text).toContain("Trop de demandes");

    // A different visitor is unaffected.
    const otherIp = { "cf-connecting-ip": "198.51.100.8" };
    expect((await deployment.fetch(`${store.origin}/search?q=a`, { headers: otherIp })).status).toBe(200);

    // Checkout POST across EN and FR shares the checkout bucket; 3rd -> 429 before DO.
    const postCheckout = (path: string) => deployment!.fetch(`${store.origin}${path}`, {
      method: "POST",
      headers: { ...ip, "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "same-origin" },
      body: "",
    });
    expect((await postCheckout("/checkout")).status).toBe(303);
    expect((await postCheckout("/fr/checkout")).status).toBe(303);
    const checkoutBlocked = await postCheckout("/fr/checkout");
    expect(checkoutBlocked.status).toBe(429);
    expect(checkoutBlocked.rowsRead).toBe(0);
    expect(checkoutBlocked.text).toContain("Trop de demandes");
  });
});
