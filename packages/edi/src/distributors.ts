// Public directory of distributors that supply Canadian bookstores. Data and pure lookup; no I/O.
//
// Rules for an entry:
// - Every SAN and document list cites the public page it came from. What no public page confirms is
//   null, which means "ask the distributor", never "not supported".
// - A US parent company's SAN is not its Canadian company's SAN and is never filled in as one.
// - No prices, discounts, account numbers or contacts: those belong to each store's own settings.
//
// A SAN here helps set up a trading partner. Confirm it with the distributor before the first live
// order; suppliers change mailboxes.
import type { EdiDocumentType } from "./transports/types.ts";
import { isValidSan } from "./x12.ts";

export interface CanadianDistributor {
  readonly id: string;
  readonly name: string;
  /** Other names seen on orders and invoices, already in `normalizeDistributorName` form. */
  readonly aliases: readonly string[];
  /** The SAN that receives electronic orders, without its mailbox `S` prefix. */
  readonly san: string | null;
  /** Transaction sets a public page says it exchanges with bookstores. */
  readonly documents: readonly EdiDocumentType[] | null;
  /** Public pages for the two fields above; present exactly when the field is not null. */
  readonly sources: { readonly san?: string; readonly documents?: string };
}

const unconfirmed = { san: null, documents: null, sources: {} } as const;
/** An ordering SAN published for electronic orders is evidence for the 850 and nothing more. */
const orders = (san: string, source: string) => ({ san, documents: ["850"], sources: { san: source, documents: source } }) as const;

export const CANADIAN_DISTRIBUTORS: readonly CanadianDistributor[] = [
  {
    id: "raincoast", name: "Raincoast Books",
    aliases: ["raincoast", "raincoast book distribution"],
    ...orders("1150871", "https://gilesltd.com/sales-and-distribution"),
  },
  {
    id: "penguin-random-house-canada", name: "Penguin Random House Canada",
    aliases: ["prh canada", "prhc", "penguin random house of canada", "random house of canada", "penguin canada"],
    san: null,
    documents: ["850", "855", "856", "810"],
    sources: { documents: "https://www.penguinrandomhouse.biz/vendors/edi/bookstore.html" },
  },
  {
    id: "harpercollins-canada", name: "HarperCollins Canada",
    aliases: ["harper collins canada", "harpercollins publishers canada"],
    ...unconfirmed,
  },
  {
    id: "hachette-canada", name: "Hachette Book Group Canada",
    aliases: ["hachette canada", "hbg canada", "hbgc"],
    ...unconfirmed,
  },
  {
    id: "simon-schuster-canada", name: "Simon & Schuster Canada",
    aliases: ["simon schuster canada", "s and s canada", "simon and schuster of canada"],
    ...orders("1154788", "https://oneworld-publications.com/about/international-sales-distributors/"),
  },
  {
    id: "scholastic-canada", name: "Scholastic Canada",
    aliases: ["scholastic book fairs canada"],
    ...unconfirmed,
  },
  {
    id: "utp-distribution", name: "University of Toronto Press Distribution",
    aliases: ["utp", "utp distribution", "university of toronto press", "u of t press", "u of t press distribution"],
    ...orders("1151134", "https://www.dundurn.com/resources/retailers/sales-and-distribution"),
  },
  {
    // Ingram Publisher Services has its own SAN and is deliberately not an alias.
    id: "ingram", name: "Ingram Content Group",
    aliases: ["ingram", "ingram book", "ingram book group"],
    ...orders("1697978", "https://info.pubnet.org/assets/images/US_Supplier_List.pdf"),
  },
  {
    id: "litdistco", name: "LitDistCo",
    aliases: ["lit dist co", "lit distco"],
    ...unconfirmed,
  },
  {
    id: "nimbus", name: "Nimbus Publishing",
    aliases: ["nimbus"],
    ...unconfirmed,
  },
  {
    id: "formac-lorimer", name: "Formac Lorimer Books",
    aliases: ["formac", "formac lorimer", "formac publishing", "lorimer", "james lorimer", "james lorimer and"],
    ...unconfirmed,
  },
  {
    id: "goose-lane", name: "Goose Lane Editions",
    aliases: ["goose lane"],
    ...unconfirmed,
  },
  {
    // Raincoast's wholesale division: it publishes the Raincoast SAN for electronic orders.
    id: "book-express", name: "Book Express",
    aliases: ["bookexpress", "raincoast book express", "raincoast bookexpress"],
    ...orders("1150871", "https://services.raincoast.com/pdf/BXCatalogueCover.pdf"),
  },
];

/**
 * The comparison form of a distributor name: no accents, case or punctuation, `&` as "and", and no
 * trailing legal suffix such as Inc. or Ltd.
 */
export function normalizeDistributorName(name: string): string {
  const words = name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replaceAll("&", " and ")
    .replace(/['\u2019.]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(" ");
  while (words.length > 1 && /^(?:inc|incorporated|ltd|limited|corp|corporation|company|llc|ulc)$/.test(words[words.length - 1])) words.pop();
  return words.join(" ");
}

const byName = new Map<string, CanadianDistributor>();
for (const distributor of CANADIAN_DISTRIBUTORS) {
  if (distributor.san !== null && !isValidSan(distributor.san)) throw new Error(`${distributor.id}: '${distributor.san}' is not a valid SAN.`);
  for (const name of [normalizeDistributorName(distributor.name), ...distributor.aliases]) {
    if (byName.has(name)) throw new Error(`Distributor name '${name}' is listed twice.`);
    byName.set(name, distributor);
  }
}

/**
 * The distributor with exactly this name or alias after normalization, or null. It never guesses: a
 * partial name, or a US parent such as "Simon & Schuster", does not match its Canadian company.
 */
export function matchCanadianDistributor(nameOrAlias: string): CanadianDistributor | null {
  return byName.get(normalizeDistributorName(nameOrAlias)) ?? null;
}
