import { fmtCad } from "@endpaper/domain";
import type { Messages } from "../i18n/en.ts";
import { en } from "../i18n/en.ts";
import { fr } from "../i18n/fr.ts";
import type { Locale, LocalizedText, StoreProfile } from "../types.ts";

export interface Page {
  store: StoreProfile;
  locale: Locale;
  t: Messages;
  now: Date;
  /** The request's route without the language prefix, e.g. "/books/…". */
  route: string;
  url: URL;
  assets: { css: string; js: string };
  text(value: LocalizedText): string;
  money(cents: number): string;
  /** A path in `locale` (default: the page's own). */
  href(path: string, locale?: Locale): string;
}

/** The locale served without a prefix. */
export function rootLocale(store: StoreProfile): Locale {
  return store.locales.includes("en-CA") ? "en-CA" : "fr-CA";
}

export function createPage(
  input: Pick<Page, "store" | "locale" | "now" | "route" | "url" | "assets">,
): Page {
  const { store, locale } = input;
  const root = rootLocale(store);
  return {
    ...input,
    t: locale === "fr-CA" ? fr : en,
    text: (value) => value[locale] ?? value["en-CA"],
    money: (cents) => fmtCad(cents, locale),
    href(path, target = locale) {
      if (target === root) return path;
      const rest = path === "/" ? "" : path.startsWith("/?") ? path.slice(1) : path;
      return `/fr${rest}`;
    },
  };
}
