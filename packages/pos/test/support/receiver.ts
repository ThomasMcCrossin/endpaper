/** The server side of the idempotency contract, in memory. */
export interface ReceiverRequest {
  headers: Record<string, string>;
  body: string;
}

export interface ReceiverReply {
  status: number;
  body: { sale_id?: string; status?: "accepted" | "already_accepted"; error?: string; message?: string };
}

export function createReceiver() {
  const sales = new Map<string, string>();

  return {
    sales,
    receive(request: ReceiverRequest): ReceiverReply {
      const header = Object.entries(request.headers).find(([name]) => name.toLowerCase() === "idempotency-key");
      const key = header?.[1];
      let doc: { schema?: unknown; sale_id?: unknown };
      try {
        doc = JSON.parse(request.body);
      } catch {
        return { status: 400, body: { error: "bad_json", message: "The body is not JSON." } };
      }
      if (!key || doc.schema !== "endpaper.pos_sale/1" || doc.sale_id !== key) {
        return { status: 422, body: { error: "bad_sale", message: "Not an endpaper.pos_sale/1 for this key." } };
      }
      const stored = sales.get(key);
      if (stored === undefined) {
        sales.set(key, request.body);
        return { status: 201, body: { sale_id: key, status: "accepted" } };
      }
      return stored === request.body
        ? { status: 200, body: { sale_id: key, status: "already_accepted" } }
        : { status: 409, body: { error: "idempotency_conflict", message: "This key already holds a different sale." } };
    },
  };
}

export type Receiver = ReturnType<typeof createReceiver>;

/** A `fetch` that talks to the receiver directly. */
export function receiverFetch(receiver: Receiver): typeof fetch {
  return async (_url, init) => {
    const reply = receiver.receive({
      headers: init?.headers as Record<string, string>,
      body: String(init?.body),
    });
    return Response.json(reply.body, { status: reply.status });
  };
}
