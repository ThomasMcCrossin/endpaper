export const CART_COOKIE = "ep_cart";
export const MAX_ENTRIES = 30;
export const MAX_QUANTITY = 99;
const MAX_COOKIE_LENGTH = 1024;

/** Keys are an ISBN-13 or "g<cents>" for a gift card. */
export type Cart = Map<string, number>;

const ENTRY = /^(\d{13}|g[1-9]\d{0,6}):([1-9]\d?)$/;

export function isCartKey(key: string): boolean {
  return /^(\d{13}|g[1-9]\d{0,6})$/.test(key);
}

export function parseCart(cookieHeader: string | null): Cart {
  const cart: Cart = new Map();
  const value = cookieHeader
    ?.split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${CART_COOKIE}=`))
    ?.slice(CART_COOKIE.length + 1);
  if (!value || value.length > MAX_COOKIE_LENGTH) return cart;
  for (const entry of value.split(".")) {
    const match = ENTRY.exec(entry);
    if (match && cart.size < MAX_ENTRIES) cart.set(match[1]!, Number(match[2]));
  }
  return cart;
}

export function cartCookie(cart: Cart, requestUrl: URL): string {
  const value = [...cart].map(([key, quantity]) => `${key}:${quantity}`).join(".");
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(requestUrl.hostname);
  const maxAge = cart.size === 0 ? 0 : 60 * 60 * 24 * 30;
  return `${CART_COOKIE}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${local ? "" : "; Secure"}`;
}
