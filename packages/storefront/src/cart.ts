export const CART_COOKIE = "ep_cart";
export const MAX_ENTRIES = 30;
export const MAX_QUANTITY = 99;
const MAX_COOKIE_LENGTH = 1024;

/** The order key: a lower-case UUID, as the checkout form sends it. */
export const ORDER_KEY = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** Keys are an ISBN-13 or "g<cents>" for a gift card. */
export type Cart = Map<string, number>;

const ENTRY = /^(\d{13}|g[1-9]\d{0,6}):([1-9]\d?)$/;

export function isCartKey(key: string): boolean {
  return /^(\d{13}|g[1-9]\d{0,6})$/.test(key);
}

function cookieEntries(cookieHeader: string | null): string[] {
  const value = cookieHeader
    ?.split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${CART_COOKIE}=`))
    ?.slice(CART_COOKIE.length + 1);
  return !value || value.length > MAX_COOKIE_LENGTH ? [] : value.split(".");
}

export function parseCart(cookieHeader: string | null): Cart {
  const cart: Cart = new Map();
  for (const entry of cookieEntries(cookieHeader)) {
    const match = ENTRY.exec(entry);
    if (match && cart.size < MAX_ENTRIES) cart.set(match[1]!, Number(match[2]));
  }
  return cart;
}

/** The order key kept with the cart, or null when there is none or it is not a UUID. */
export function cartOrderKey(cookieHeader: string | null): string | null {
  const keys = cookieEntries(cookieHeader).filter((entry) => entry.startsWith("k"));
  return keys.map((entry) => entry.slice(1)).find((key) => ORDER_KEY.test(key)) ?? null;
}

/** An empty cart clears the cookie, order key included. */
export function cartCookie(cart: Cart, requestUrl: URL, orderKey: string | null): string {
  const entries = [...cart].map(([key, quantity]) => `${key}:${quantity}`);
  const value = (orderKey && cart.size > 0 ? [`k${orderKey}`, ...entries] : entries).join(".");
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(requestUrl.hostname);
  const maxAge = cart.size === 0 ? 0 : 60 * 60 * 24 * 30;
  return `${CART_COOKIE}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${local ? "" : "; Secure"}`;
}
