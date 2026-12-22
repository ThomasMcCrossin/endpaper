export interface StatusInput {
  online: boolean;
  blocked: "sign_in" | "unreachable" | null;
  pending: number;
  parked: number;
}

const sales = (n: number) => (n === 1 ? "1 sale" : `${n} sales`);

/** The always-visible connection and unsent-sale line. */
export function statusLine({ online, blocked, pending, parked }: StatusInput): string {
  const parts: string[] = [];
  if (!online) parts.push("Offline.");
  else if (blocked === "sign_in") parts.push("Sign in to send sales.");
  else if (blocked === "unreachable" && pending > 0) parts.push("Server not reachable.");
  else parts.push("Online.");
  parts.push(pending === 0 ? "No sales waiting to send." : `${sales(pending)} waiting to send.`);
  if (parked > 0) parts.push(`${sales(parked)} ${parked === 1 ? "needs" : "need"} attention.`);
  return parts.join(" ");
}
