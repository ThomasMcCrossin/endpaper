import type {
  Category,
  OrderPort,
  OrderResult,
  OrderSubmission,
  StoreEvent,
  StorefrontSource,
  StoreProfile,
  Title,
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
  description: {
    "en-CA": "Northern Leaf Books is a made-up neighbourhood bookshop with fiction, poetry, children’s books and a shelf in French.",
    "fr-CA": "Northern Leaf Books est une librairie de quartier imaginaire : romans, poésie, livres jeunesse et un rayon en français.",
  },
  address: { street: "12 Example Lane", city: "Sampleton", province: "NS", postal_code: "B0B 0B0" },
  phone: "902-555-0142",
  email: "hello@example.com",
  hours: [
    { day: "tue", opens: "10:00", closes: "18:00" },
    { day: "wed", opens: "10:00", closes: "18:00" },
    { day: "thu", opens: "10:00", closes: "20:00" },
    { day: "fri", opens: "10:00", closes: "20:00" },
    { day: "sat", opens: "09:00", closes: "17:00" },
  ],
  timezone: "America/Halifax",
  origin: "https://books.example.com",
  default_locale: "en-CA",
  locales: ["en-CA", "fr-CA"],
  brand: { accent: "#2f5d50" },
  features: { gift_cards: true, events: true, shipping: true },
  gift_card_denominations_cents: [2500, 5000, 10000],
  shipping_rate_cents: 1200,
};

export const categories: Category[] = [
  { slug: "fiction", name: { "en-CA": "Fiction", "fr-CA": "Romans" } },
  { slug: "poetry", name: { "en-CA": "Poetry", "fr-CA": "Poésie" } },
  { slug: "children", name: { "en-CA": "Children", "fr-CA": "Jeunesse" } },
  { slug: "nature", name: { "en-CA": "Nature", "fr-CA": "Nature" } },
];

const NAMES = [
  "Marlowe Quillfeather",
  "Ines Vantablum",
  "Théodore Brisebois-Lune",
  "Priya Okonjo-Fable",
  "Wren Halloway",
  "Oskar Pennywhistle",
];

const TITLES = [
  "The Lantern Ferry",
  "Salt Orchard",
  "A Field Guide to Imaginary Mosses",
  "Les marées de Sainte-Fable",
  "Night Bread",
  "The Cartographer’s Allotment",
  "Petit hibou cherche la lune",
  "Winter Ledger",
  "The Exceedingly Long and Frankly Unreasonable Account of How One Small Lighthouse Keeper Reorganized the Entire Municipal Library Over a Single Weekend in November",
  "Kettle Songs",
  "Fox Under the Stairs",
  "Poèmes du quai numéro neuf",
  "The Glass Allotment",
  "Seven Ways to Lose a Canoe",
  "Harbour Light Almanac of Unlikely Birds",
  "La bibliothèque des choses perdues et retrouvées, suivie de quelques réflexions sur l’art très délicat de ranger les dictionnaires",
  "Moss and Mercy",
  "The Paper Orchardist",
  "Small Weather",
  "Ours polaire et les bottes rouges",
  "Antidisestablishmentarianismologically Speaking",
  "Tidewrack",
  "Letters to a Beekeeper",
  "Northbound, Slowly",
];

const CATEGORY_CYCLE = ["fiction", "poetry", "nature", "children"];

export const titles: Title[] = TITLES.map((title, index) => {
  const serial = index + 1;
  const french = /^(Les|Petit|Poèmes|La|Ours) /.test(title);
  const availability: Title["availability"] =
    serial === 3 ? { status: "special_order" }
    : serial === 5 ? { status: "on_order" }
    : serial === 8 ? { status: "unavailable" }
    : serial === 2 ? { status: "in_stock", quantity: 2 }
    : { status: "in_stock", quantity: 3 + (serial % 5) };
  return {
    isbn13: isbn(serial),
    title,
    ...(serial === 1 ? { subtitle: "A novel" } : {}),
    contributors: [
      { name: NAMES[index % NAMES.length]!, role: "author" },
      ...(serial % 7 === 0 ? [{ name: "Juniper Ashdown", role: "illustrator" as const }] : []),
    ],
    format: serial % 7 === 0 ? "board_book" : serial % 3 === 0 ? "hardcover" : "paperback",
    publisher: "Invented Press",
    publication_date: `2026-${String((index % 12) + 1).padStart(2, "0")}-15`,
    description: french
      ? "Un livre inventé pour les essais.\n\nIl a un deuxième paragraphe que personne n’a jamais écrit."
      : "An invented book for testing.\n\nIt has a second paragraph, and nobody has ever written it.",
    price_cents: serial === 1 ? 2000 : 1495 + serial * 100,
    tax_class: "book",
    availability,
    language: french ? "fr" : "en",
    ...(serial === 4 || serial === 9
      ? {}
      : { cover: { url: `/covers/${isbn(serial)}.svg`, width: 400, height: 600 } }),
    categories: [CATEGORY_CYCLE[index % CATEGORY_CYCLE.length]!],
  };
});

export const events: StoreEvent[] = [
  {
    slug: "winter-reading-night",
    title: "Winter reading night",
    description: "Three invented authors read by the stove.\n\nHot cider provided.",
    starts_at: "2027-01-14T19:00:00-04:00",
    ends_at: "2027-01-14T21:00:00-04:00",
    language: "en-CA",
  },
  {
    slug: "heure-du-conte",
    title: "Heure du conte en français",
    description: "Une matinée de contes pour les petits.",
    starts_at: "2027-01-23T10:30:00-04:00",
    language: "fr-CA",
  },
];

export const NOW = new Date("2026-12-21T15:00:00Z");

export function createSource(
  overrides: { store?: Partial<StoreProfile>; titles?: Title[]; events?: StoreEvent[] } = {},
): StorefrontSource {
  const profile: StoreProfile = { ...store, ...overrides.store };
  const books = overrides.titles ?? titles;
  const happenings = overrides.events ?? events;
  const fold = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
  return {
    getStore: async () => profile,
    async searchTitles({ query, page, page_size, category }) {
      const words = fold(query).split(/\s+/).filter(Boolean);
      const found = books.filter((book) => {
        const text = fold(`${book.title} ${book.contributors.map((c) => c.name).join(" ")}`);
        return (!category || book.categories.includes(category)) && words.every((w) => text.includes(w));
      });
      return { items: found.slice((page - 1) * page_size, page * page_size), total: found.length };
    },
    getTitle: async (code) => books.find((book) => book.isbn13 === code) ?? null,
    getTitles: async (codes) => books.filter((book) => codes.includes(book.isbn13)),
    listEvents: async ({ from }) =>
      happenings.filter((event) => Date.parse(event.starts_at) >= Date.parse(from)),
    getEvent: async (slug) => happenings.find((event) => event.slug === slug) ?? null,
    listCategories: async () => categories,
    listSitemapEntries: async ({ limit }) => ({
      isbn13: books.slice(0, limit).map((book) => book.isbn13),
      event_slugs: happenings.slice(0, limit).map((event) => event.slug),
    }),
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
  const initials = titles[index]!.title.split(/\s+/).slice(0, 3).map((word) => word[0]).join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="600" viewBox="0 0 400 600"><rect width="400" height="600" fill="hsl(${hue} 35% 32%)"/><rect x="24" y="24" width="352" height="552" fill="none" stroke="hsl(${hue} 40% 80%)" stroke-width="3"/><circle cx="200" cy="${200 + (index % 4) * 60}" r="${50 + (index % 3) * 25}" fill="hsl(${(hue + 40) % 360} 55% 68%)"/><text x="200" y="500" text-anchor="middle" font-family="Georgia, serif" font-size="64" fill="hsl(${hue} 40% 92%)">${initials}</text></svg>`;
}
