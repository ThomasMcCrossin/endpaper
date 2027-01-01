import { describe, expect, it } from "vitest";
import { errorResponse, unexpected } from "../src/http.ts";
import { rateLimitedResponse } from "../src/shop/rate-limit.ts";

describe("error pages a shopper can reach", () => {
  it("heads the error page in the address's language, in light or dark, with a way back", async () => {
    const french = await errorResponse("/fr/search", unexpected()).text();
    expect(french).toContain('<html lang="fr-CA">');
    expect(french).toContain("<h1>Une erreur s’est produite</h1>");
    expect(french).toContain('<p lang="en-CA">Something went wrong.');
    expect(french).toContain('<meta name="color-scheme" content="light dark">');
    expect(french).toContain('<a href="/fr">Retour à la boutique</a>');

    const english = await errorResponse("/", unexpected()).text();
    expect(english).toContain('<html lang="en-CA">');
    expect(english).toContain("<h1>Something went wrong</h1>");
    expect(english).toContain('<a href="/">Back to the shop</a>');
  });

  it("gives the rate-limit page no fixed text colour, and a way back", async () => {
    const page = await rateLimitedResponse(new Request("https://books.example.test/fr/search"), "/fr/search").text();
    expect(page).toContain('<html lang="fr-CA">');
    expect(page).toContain("<h1>Trop de demandes</h1>");
    expect(page).toContain('<meta name="color-scheme" content="light dark">');
    expect(page).not.toMatch(/[;{]color:/);
    expect(page).toContain('<a href="/fr">Retour à la boutique</a>');
  });
});
