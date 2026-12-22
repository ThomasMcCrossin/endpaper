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

/** The locale served without a prefix: the store's primary language, if it is offered. */
export function rootLocale(store: StoreProfile): Locale {
  if (store.locales.includes(store.default_locale)) return store.default_locale;
  return store.locales[0] ?? store.default_locale;
}

/** The prefix a language has whenever it is not the root one. */
export function languagePrefix(locale: Locale): "/en" | "/fr" {
  return locale === "fr-CA" ? "/fr" : "/en";
}

/** What goes in front of a route to serve it in `locale`. */
export function localePrefix(store: StoreProfile, locale: Locale): string {
  return locale === rootLocale(store) ? "" : languagePrefix(locale);
}

export function createPage(
  input: Pick<Page, "store" | "locale" | "now" | "route" | "url" | "assets">,
): Page {
  const { store, locale } = input;
  return {
    ...input,
    t: locale === "fr-CA" ? fr : en,
    text: (value) => value[locale] ?? value["en-CA"],
    money: (cents) => fmtCad(cents, locale),
    href(path, target = locale) {
      const prefix = localePrefix(store, target);
      if (prefix === "") return path;
      const rest = path === "/" ? "" : path.startsWith("/?") ? path.slice(1) : path;
      return `${prefix}${rest}`;
    },
  };
}
