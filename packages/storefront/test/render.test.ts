import { describe, expect, it } from "vitest";
import { contrast, parseAccent, themeCss } from "../src/assets.ts";
import { html, raw, safeUrl } from "../src/html.ts";
import { en } from "../src/i18n/en.ts";
import { fr } from "../src/i18n/fr.ts";
import { events, isbn, store, titles } from "./fixtures.ts";
import { jsonLdOf, ORIGIN, setup } from "./helpers.ts";

const EVIL = `</script><img src=x onerror="alert('x')">&`;

describe("escaping", () => {
  it("escapes every interpolation unless marked raw", () => {
    const out = html`<a title="${EVIL}">${[EVIL, raw("<br>"), null, false, 0]}</a>`.value;
    expect(out).not.toContain("<img");
    expect(out).not.toContain('onerror="');
    expect(out).toContain("<br>0</a>");
  });

  it("keeps hostile catalogue text inert in markup and JSON-LD", async () => {
    const hostile = { ...titles[0]!, title: EVIL, description: EVIL, publisher: EVIL };
    const { get } = setup({ titles: [hostile] });
    for (const path of ["/", `/books/${hostile.isbn13}`, `/search?q=${encodeURIComponent('"><img src=x>')}`]) {
      expect(await (await get(path)).text(), path).not.toContain("<img src=x");
    }
    const page = await (await get(`/books/${hostile.isbn13}`)).text();
    expect(jsonLdOf(page)[0]!.name).toBe(EVIL);
  });

  it("allows only https or same-origin paths", () => {
    expect(safeUrl("https://img.example.com/a.jpg")).toBe("https://img.example.com/a.jpg");
    expect(safeUrl("/covers/a.svg")).toBe("/covers/a.svg");
    for (const url of ["http://x.example.com", "javascript:alert(1)", "data:image/png;base64,AA", "//x.example.com", "/\\x.example.com", "/\t/x.example.com", "covers/a.svg"]) {
      expect(safeUrl(url), url).toBeNull();
    }
  });

  it("drops an unsafe cover and shows the placeholder", async () => {
    const bad = { ...titles[0]!, cover: { url: "javascript:alert(1)", width: 4, height: 6 } };
    const body = await (await setup({ titles: [bad] }).get("/")).text();
    expect(body).not.toContain("javascript:");
    expect(body).toContain("cover placeholder");
  });
});

describe("pages", () => {
  it("gives every image dimensions and uses no inline style or handlers", async () => {
    const { get } = setup({ store: { brand: { accent: "#2f5d50", logo: { url: "/logo.svg", width: 40, height: 40 } } } });
    for (const path of ["/", "/search", `/books/${isbn(1)}`, "/cart"]) {
      const body = await (await get(path)).text();
      for (const tag of body.match(/<img[^>]*>/g) ?? []) expect(tag).toMatch(/width="\d+" height="\d+"/);
      expect(body).not.toMatch(/\sstyle=|<style|\son\w+=/);
    }
  });

  it("has canonical, hreflang and Open Graph on a book page", async () => {
    const body = await (await setup().get(`/fr/books/${isbn(1)}`)).text();
    const path = `/books/${isbn(1)}`;
    expect(body).toContain(`<link rel="canonical" href="${ORIGIN}/fr${path}">`);
    expect(body).toContain(`hreflang="en-CA" href="${ORIGIN}${path}"`);
    expect(body).toContain(`hreflang="fr-CA" href="${ORIGIN}/fr${path}"`);
    expect(body).toContain(`hreflang="x-default" href="${ORIGIN}${path}"`);
    expect(body).toContain(`property="og:image" content="${ORIGIN}/covers/${isbn(1)}.svg"`);
    expect(body).toContain(`<a href="${path}" lang="en-CA" hreflang="en-CA">English</a>`);
  });

  it("describes the store, books and events in JSON-LD", async () => {
    const { get } = setup();
    const data = async (path: string) => jsonLdOf(await (await get(path)).text());
    expect((await data("/"))[0]!["@type"]).toBe("BookStore");
    const [book, crumbs] = await data(`/books/${isbn(1)}`);
    expect(book).toMatchObject({ "@type": "Book", isbn: isbn(1), offers: { "@type": "Offer", price: "20.00", priceCurrency: "CAD" } });
    expect(crumbs!["@type"]).toBe("BreadcrumbList");
    expect((await data(`/events/${events[0]!.slug}`))[0]!["@type"]).toBe("Event");
  });

  it("writes French money, names and messages", async () => {
    const body = await (await setup().get(`/fr/books/${isbn(1)}`)).text();
    expect(body).toContain("Ajouter au panier");
    expect(body).toMatch(/20,00\s\$/u);
    expect(Object.keys(fr).sort()).toEqual(Object.keys(en).sort());
  });

  it("serves French without a prefix when it is the only language", async () => {
    const { get } = setup({ store: { locales: ["fr-CA"], default_locale: "fr-CA" } });
    const body = await (await get("/")).text();
    expect(body).toContain('<html lang="fr-CA">');
    expect(body).not.toContain("hreflang");
    expect((await get("/fr")).status).toBe(404);
  });
});

describe("a store with blank details", () => {
  const footerOf = (page: string) => /<footer[\s\S]*<\/footer>/.exec(page)![0];

  it("leaves a full profile's footer as it was", async () => {
    const body = await (await setup().get("/")).text();
    expect(footerOf(body)).toContain(`<address>12 Example Lane<br>Sampleton, NS B0B 0B0
<a href="tel:9025550142">902-555-0142</a><a href="mailto:hello@example.com">hello@example.com</a></address></div>
<div class="flow"><h2>`);
    expect(body).toContain("<title>Northern Leaf Books — An independent bookshop</title>");
    expect(jsonLdOf(body)[0]!.address).toMatchObject({ streetAddress: "12 Example Lane", addressLocality: "Sampleton", postalCode: "B0B 0B0" });
  });

  it("prints no stray commas, empty links or empty blocks", async () => {
    const blank = {
      address: { street: "", city: "", province: "NS" as const, postal_code: "" },
      phone: "", hours: [], tagline: { "en-CA": "", "fr-CA": "" },
    };
    const body = await (await setup({ store: blank }).get("/")).text();
    const footer = footerOf(body);
    expect(footer).toContain('<address>NS\n<a href="mailto:');
    expect(footer).not.toContain("tel:");
    expect(footer).not.toContain("hours");
    expect(footer.match(/<h2>/g)).toHaveLength(1);
    expect(body).toContain("<title>Northern Leaf Books</title>");
    const data = jsonLdOf(body)[0]!;
    expect(data).not.toHaveProperty("telephone");
    expect(data.address).toEqual({ "@type": "PostalAddress", addressRegion: "NS", addressCountry: "CA" });
  });

  it("joins only the address parts it has", async () => {
    const address = { street: "", city: "Sampleton", province: "NS" as const, postal_code: "" };
    expect(footerOf(await (await setup({ store: { address } }).get("/")).text())).toContain("<address>Sampleton, NS\n");
  });
});

describe("theme", () => {
  it.each(["#2f5d50", "#ffee00", "#000", "#fff", "#777777", "#0000ff"])("stays readable for %s", (accent) => {
    const css = themeCss(accent);
    const value = (name: string) => parseAccent(new RegExp(`${name}:(#\\w{6})`).exec(css)![1]!)!;
    expect(contrast(value("--accent"), value("--on-accent"))).toBeGreaterThanOrEqual(4.5);
    const [light, dark] = /light-dark\((#\w{6}),(#\w{6})\)/.exec(css)!.slice(1).map((c) => parseAccent(c)!);
    // The real page backgrounds, approximately: warm white and warm near-black.
    expect(contrast(light!, [250, 248, 242])).toBeGreaterThanOrEqual(4.5);
    expect(contrast(dark!, [22, 19, 17])).toBeGreaterThanOrEqual(4.5);
  });

  it("never lets an unvalidated accent into CSS", () => {
    expect(themeCss("red}body{display:none")).toBe(themeCss(store.brand.accent));
  });
});
