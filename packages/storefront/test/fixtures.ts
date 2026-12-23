import { createStorefront } from "../src/index.ts";
import type {
  OrderPort, OrderResult, OrderSubmission, StoreEvent, StorefrontSource, StoreProfile, Title,
} from "../src/types.ts";

/** Structurally valid, invented ISBN-13 for a small serial number. */
export function isbn(serial: number): string {
  const stem = `97800000${String(serial).padStart(4, "0")}`;
  let sum = 0;
  for (let i = 0; i < 12; i++) sum += Number(stem[i]) * (i % 2 === 0 ? 1 : 3);
  return `${stem}${(10 - (sum % 10)) % 10}`;
}

export const store: StoreProfile = {
  name: "Northern Leaf Books",
  tagline: { "en-CA": "An independent bookshop", "fr-CA": "Une librairie indépendante" },
  description: { "en-CA": "A made-up neighbourhood bookshop.", "fr-CA": "Une librairie de quartier imaginaire." },
  address: { street: "12 Example Lane", city: "Sampleton", province: "NS", postal_code: "B0B 0B0" },
  phone: "902-555-0142",
  email: "hello@example.com",
  hours: [{ day: "tue", opens: "10:00", closes: "18:00" }, { day: "sat", opens: "09:00", closes: "17:00" }],
  timezone: "America/Halifax",
  origin: "https://books.example.com",
  default_locale: "en-CA",
  locales: ["en-CA", "fr-CA"],
  brand: { accent: "#2f5d50" },
  features: { gift_cards: true, events: true, shipping: true },
  gift_card_denominations_cents: [2500, 5000, 10000],
  shipping_rate_cents: 1200,
};

const categories = [
  { slug: "fiction", name: { "en-CA": "Fiction", "fr-CA": "Romans" } },
  { slug: "poetry", name: { "en-CA": "Poetry", "fr-CA": "Poésie" } },
];

const NAMES = ["Marlowe Quillfeather", "Ines Vantablum", "Théodore Brisebois-Lune", "Priya Okonjo-Fable"];

const TITLES = [
  "The Lantern Ferry", "Salt Orchard", "A Field Guide to Imaginary Mosses", "Les marées de Sainte-Fable",
  "Night Bread", "The Cartographer’s Allotment", "Petit hibou cherche la lune", "Winter Ledger",
  "The Exceedingly Long and Frankly Unreasonable Account of How One Lighthouse Keeper Reorganized the Library",
  "Kettle Songs", "Fox Under the Stairs", "Poèmes du quai numéro neuf", "The Glass Allotment",
  "Seven Ways to Lose a Canoe", "Harbour Light Almanac of Unlikely Birds", "Moss and Mercy", "Small Weather",
  "Antidisestablishmentarianismologically Speaking", "Tidewrack", "Letters to a Beekeeper", "Northbound, Slowly",
];

/** Book 1 costs $20.00, book 2 has two copies, book 8 cannot be ordered; the others have three or more. */
export const titles: Title[] = TITLES.map((title, index) => {
  const serial = index + 1;
  const french = /^(Les|Petit|Poèmes) /.test(title);
  const availability: Title["availability"] =
    serial === 3 ? { status: "special_order" }
    : serial === 5 ? { status: "on_order" }
    : serial === 8 ? { status: "unavailable" }
    : { status: "in_stock", quantity: serial === 2 ? 2 : 3 + (serial % 5) };
  return {
    isbn13: isbn(serial),
    title,
    contributors: [{ name: NAMES[index % NAMES.length]!, role: "author" }],
    format: serial % 3 === 0 ? "hardcover" : "paperback",
    publisher: "Invented Press",
    publication_date: "2026-03-15",
    description: french ? "Un livre inventé pour les essais." : "An invented book for testing.",
    price_cents: serial === 1 ? 2000 : 1495 + serial * 100,
    tax_class: "book",
    availability,
    language: french ? "fr" : "en",
    ...(serial === 4 || serial === 9 ? {} : { cover: { url: `/covers/${isbn(serial)}.svg`, width: 400, height: 600 } }),
    categories: [categories[index % categories.length]!.slug],
  };
});

const events: StoreEvent[] = [
  {
    slug: "winter-reading-night",
    title: "Winter reading night",
    description: "Three invented authors read by the stove.",
    starts_at: "2027-01-14T19:00:00-04:00",
    language: "en-CA",
  },
];

export function createSource(overrides: { store?: Partial<StoreProfile>; titles?: Title[] } = {}): StorefrontSource {
  const profile: StoreProfile = { ...store, ...overrides.store };
  const books = overrides.titles ?? titles;
  return {
    getStore: async () => profile,
    async searchTitles({ query, page, page_size, category }) {
      const found = books.filter(
        (book) =>
          (!category || book.categories.includes(category)) && book.title.toLowerCase().includes(query.toLowerCase()),
      );
      return { items: found.slice((page - 1) * page_size, page * page_size), total: found.length };
    },
    getTitle: async (code) => books.find((book) => book.isbn13 === code) ?? null,
    getTitles: async (codes) => books.filter((book) => codes.includes(book.isbn13)),
    listEvents: async () => events,
    getEvent: async (slug) => events.find((event) => event.slug === slug) ?? null,
    listCategories: async () => categories,
    listSitemapEntries: async () => ({ isbn13: books.map((b) => b.isbn13), event_slugs: events.map((e) => e.slug) }),
  };
}

export function createOrders(result: OrderResult = { status: "accepted", reference: "NL-1001" }) {
  const submitted: OrderSubmission[] = [];
  const port: OrderPort = {
    async submit(order) {
      submitted.push(order);
      return result;
    },
  };
  return { port, submitted };
}

export function coverSvg(code: string): string | null {
  const index = titles.findIndex((book) => book.isbn13 === code);
  if (index < 0) return null;
  const hue = (index * 47) % 360;
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="600">` +
    `<rect width="400" height="600" fill="hsl(${hue} 35% 32%)"/></svg>`
  );
}

export const ORIGIN = "https://books.example.com";
export const NOW = new Date("2026-12-21T15:00:00Z");
export const FORM = { "content-type": "application/x-www-form-urlencoded" };

type Options = { store?: Partial<StoreProfile>; titles?: Title[]; result?: OrderResult; now?: Date };

export function setup(options: Options = {}) {
  const source = createSource(options);
  const orders = createOrders(options.result);
  const storefront = createStorefront({ source, orders: orders.port, now: () => options.now ?? NOW });
  const send = (path: string, init: RequestInit = {}) => storefront.fetch(new Request(`${ORIGIN}${path}`, init));
  const get = (path: string, headers: Record<string, string> = {}) => send(path, { headers });
  const text = async (path: string, cookie = "") => (await get(path, { cookie })).text();
  const post = (path: string, fields: Record<string, string>, headers: Record<string, string> = {}) =>
    send(path, {
      method: "POST",
      headers: { ...FORM, "sec-fetch-site": "same-origin", ...headers },
      body: new URLSearchParams(fields).toString(),
    });
  return { source, orders, send, get, text, post };
}

/** The "name=value" pair from Set-Cookie, ready to send back. */
export function cookieOf(response: Response): string {
  return (response.headers.get("set-cookie") ?? "").split(";")[0]!;
}

export function hidden(page: string, name: string): string {
  return new RegExp(`name="${name}" value="([^"]*)"`).exec(page)?.[1] ?? "";
}
