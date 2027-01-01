import { describe, expect, it, vi } from "vitest";
import { hidden, isbn, setup, titles } from "./fixtures.ts";

async function cssOf(shop: ReturnType<typeof setup>): Promise<string> {
  const href = /href="(\/assets\/app\.[0-9a-f]{16}\.css)"/.exec(await shop.text("/"))![1]!;
  return shop.text(href);
}

describe("storefront accessibility rules", () => {
  it("styles input placeholders with --muted at full opacity for dark-mode contrast", async () => {
    const css = await cssOf(setup());
    expect(css).toContain("::placeholder{color:var(--muted);opacity:1}");
  });

  it("wraps long unbreakable titles without horizontal overflow inside flex and tap targets", async () => {
    const css = await cssOf(setup());
    expect(css).toContain("overflow-wrap:anywhere");
    expect(css).toMatch(/\.tap\{[^}]*max-inline-size:100%/);
    expect(css).toMatch(/\.errors a\{[^}]*max-inline-size:100%/);
  });

  it("preserves button contrast on hover and active states instead of brightness filtering", async () => {
    const css = await cssOf(setup());
    expect(css).not.toContain("filter:brightness(");
    expect(css).toMatch(/button:hover,\.button:hover\{[^}]*text-decoration:underline/);
  });

  it("gives the skip link a visible boundary and keeps the focused main outline inside the viewport", async () => {
    const css = await cssOf(setup());
    expect(css).toMatch(/\.skip\{[^}]*border:1px solid var\(--accent-text\)/);
    expect(css).toContain("main:focus-visible{outline-offset:-2px}");
  });

  it("serves localized, semantic HTML for 500 errors even when the store profile fails to load", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});

    const brokenStore = setup();
    brokenStore.source.getStore = async () => Promise.reject(new Error("store failed"));
    for (const [path, lang, heading, home] of [
      ["/", "en-CA", "Something went wrong", "Home"],
      ["/fr", "fr-CA", "Une erreur s’est produite", "Accueil"],
    ] as const) {
      const response = await brokenStore.get(path);
      const body = await response.text();
      expect(response.status, path).toBe(500);
      expect(response.headers.get("content-type"), path).toContain("text/html");
      expect(body, path).toContain(`<html lang="${lang}">`);
      expect(body, path).toContain('<meta name="color-scheme" content="light dark">');
      expect(body, path).toContain(`<h1>${heading}</h1>`);
      expect(body, path).toContain(`>${home}</a>`);
      expect(body, path).not.toContain("store failed");
      const cssHref = /href="(\/assets\/app\.[0-9a-f]{16}\.css)"/.exec(body)?.[1];
      expect(cssHref, path).toBeTruthy();
      expect((await brokenStore.get(cssHref!)).status, path).toBe(200);
    }

    const brokenRoute = setup();
    brokenRoute.source.searchTitles = async () => Promise.reject(new Error("search failed"));
    const french = await brokenRoute.get("/fr/search");
    const frenchBody = await french.text();
    expect(french.status).toBe(500);
    expect(french.headers.get("content-type")).toContain("text/html");
    expect(frenchBody).toContain('<html lang="fr-CA">');
    expect(frenchBody).toContain("<h1>Une erreur s’est produite</h1>");
    expect(frenchBody).toContain("Veuillez réessayer dans un instant.");

    log.mockRestore();
  });

  it("serves localized, semantic HTML for 405 errors on shopper page routes", async () => {
    const shop = setup();
    for (const [path, lang, heading] of [
      ["/", "en-CA", "Method not allowed"],
      ["/fr", "fr-CA", "Méthode non autorisée"],
    ] as const) {
      const response = await shop.send(path, { method: "POST" });
      const body = await response.text();
      expect(response.status, path).toBe(405);
      expect(response.headers.get("allow"), path).toBe("GET, HEAD");
      expect(response.headers.get("content-type"), path).toContain("text/html");
      expect(body, path).toContain(`<html lang="${lang}">`);
      expect(body, path).toContain(`<h1>${heading}</h1>`);
    }
  });

  it("gives each cart Update button a distinct accessible name that includes its visible label", async () => {
    const shop = setup();
    const cookie = `ep_cart=${isbn(1)}:1.${isbn(4)}:1.g2500:1`;

    const enCart = await shop.text("/cart", cookie);
    expect(enCart).toContain('aria-label="Update quantity of The Lantern Ferry">Update</button>');
    expect(enCart).toContain('aria-label="Update quantity of Les marées de Sainte-Fable">Update</button>');
    expect(enCart).toContain('aria-label="Update quantity of Gift card, $25.00">Update</button>');

    const frCart = await shop.text("/fr/cart", cookie);
    expect(frCart).toContain('aria-label="Mettre à jour la quantité\u00a0: The Lantern Ferry">Mettre à jour</button>');
    expect(frCart).toContain('aria-label="Mettre à jour la quantité\u00a0: Les marées de Sainte-Fable">Mettre à jour</button>');
  });

  it("marks book titles and subtitles with their language across browse, search, book, cart and checkout", async () => {
    const frenchWithSubtitle = { ...titles[3]!, subtitle: "Un roman maritime" };
    const shop = setup({ titles: [titles[0]!, frenchWithSubtitle] });
    const cookie = `ep_cart=${isbn(1)}:1.${isbn(4)}:1`;

    const home = await shop.text("/");
    expect(home).toContain(`<a href="/books/${isbn(4)}" lang="fr">Les marées de Sainte-Fable</a>`);

    const search = await shop.text("/fr/search");
    expect(search).toContain(`<a href="/fr/books/${isbn(1)}" lang="en">The Lantern Ferry</a>`);

    const book = await shop.text(`/books/${isbn(4)}`);
    expect(book).toContain('<p class="subtitle" lang="fr">Un roman maritime</p>');

    const cart = await shop.text("/cart", cookie);
    expect(cart).toContain(`<a class="tap" href="/books/${isbn(4)}" lang="fr">Les marées de Sainte-Fable</a>`);

    const checkout = await shop.text("/fr/checkout", cookie);
    expect(checkout).toContain('<span lang="en">The Lantern Ferry</span>');
  });

  it("names and spaces the checkout error summary and prefixes the document title on validation errors", async () => {
    const shop = setup();
    const cookie = `ep_cart=${isbn(1)}:1`;

    for (const [path, titlePrefix] of [
      ["/checkout", "Error: Checkout — Northern Leaf Books"],
      ["/fr/checkout", "Erreur\u00a0: Caisse — Northern Leaf Books"],
    ] as const) {
      const formPage = await shop.text(path, cookie);
      const response = await shop.post(
        path,
        {
          key: hidden(formPage, "key"),
          total: hidden(formPage, "total"),
          cart: hidden(formPage, "cart"),
          name: "",
          email: "",
          phone: "",
          fulfilment: "pickup",
          intent: "order",
        },
        { cookie },
      );
      const body = await response.text();
      expect(response.status, path).toBe(422);
      expect(body, path).toContain(`<title>${titlePrefix}</title>`);
      expect(body, path).toContain('class="errors" role="alert" aria-labelledby="error-heading" tabindex="-1" autofocus');
      expect(body, path).toContain('<h2 id="error-heading">');
    }

    const css = await cssOf(shop);
    expect(css).toMatch(/\.errors\{[^}]*gap:/);
    expect(css).toMatch(/\.errors ul\{[^}]*gap:/);
  });

  it("marks the current site-nav page and active search category with aria-current", async () => {
    const shop = setup();

    const cartEn = await shop.text("/cart");
    expect(cartEn).toContain('<a href="/cart" aria-current="page">Cart</a>');
    expect(cartEn).not.toContain('<a href="/events" aria-current="page">');

    const eventsFr = await shop.text("/fr/events");
    expect(eventsFr).toContain('<a href="/fr/events" aria-current="page">Activités</a>');

    const giftCardsEn = await shop.text("/gift-cards");
    expect(giftCardsEn).toContain('<a href="/gift-cards" aria-current="page">Gift cards</a>');

    const searchEn = await shop.text("/search?category=fiction");
    expect(searchEn).toContain('<a href="/search?category=fiction" aria-current="page">Fiction</a>');
    expect(searchEn).toContain('<a href="/search?category=poetry">Poetry</a>');

    const searchFr = await shop.text("/fr/search?category=poetry");
    expect(searchFr).toContain('<a href="/fr/search?category=poetry" aria-current="page">Poésie</a>');

    const css = await cssOf(shop);
    expect(css).toMatch(/\[aria-current=page\]\{[^}]*font-weight:700/);
  });

  it("omits empty byline and tagline paragraphs when a book has no contributors or the store has no tagline", async () => {
    const anonymous = { ...titles[0]!, contributors: [] };
    const shop = setup({ titles: [anonymous], store: { tagline: { "en-CA": "", "fr-CA": "" } } });

    const home = await shop.text("/");
    expect(home).not.toContain('<p class="muted"></p>');
    expect(home).not.toContain('<p class="byline"></p>');

    const bookEn = await shop.text(`/books/${isbn(1)}`);
    expect(bookEn).not.toContain("<p>by </p>");

    const bookFr = await shop.text(`/fr/books/${isbn(1)}`);
    expect(bookFr).not.toContain("<p>de </p>");
  });
});
