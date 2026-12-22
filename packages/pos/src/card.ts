import {
  applyCancelResult,
  applyCardResult,
  beginCardAttempt,
  type Cart,
  type CardResult,
} from "./sale.ts";

/**
 * An integrated card terminal. `attempt_id` is made on the till before the charge starts,
 * so `status` works even when the answer to `start` was lost.
 */
export interface CardTerminal {
  start(request: { attempt_id: string; amount_cents: number }): Promise<CardResult>;
  status(attempt_id: string): Promise<CardResult>;
  cancel(attempt_id: string): Promise<CardResult>;
}

/** Atomically reads, changes and saves the open cart. */
export type UpdateCart = (change: (cart: Cart) => Cart) => Promise<{ cart: Cart }>;

async function ask(call: () => Promise<CardResult>): Promise<CardResult> {
  try {
    return await call();
  } catch {
    return { status: "unknown" };
  }
}

/** Saves the attempt, then calls `start` once. Nothing here ever calls it a second time. */
export async function chargeCard(
  update: UpdateCart,
  terminal: CardTerminal,
  attempt_id: string,
  amount_cents: number,
): Promise<Cart> {
  await update((cart) => beginCardAttempt(cart, attempt_id, amount_cents));
  const result = await ask(() => terminal.start({ attempt_id, amount_cents }));
  return (await update((cart) => applyCardResult(cart, attempt_id, result))).cart;
}

export async function checkCard(
  update: UpdateCart,
  terminal: CardTerminal,
  attempt_id: string,
): Promise<Cart> {
  const result = await ask(() => terminal.status(attempt_id));
  return (await update((cart) => applyCardResult(cart, attempt_id, result))).cart;
}

export async function cancelCard(
  update: UpdateCart,
  terminal: CardTerminal,
  attempt_id: string,
): Promise<Cart> {
  const result = await ask(() => terminal.cancel(attempt_id));
  return (await update((cart) => applyCancelResult(cart, attempt_id, result))).cart;
}
