import type { EmailMessage, EmailProvider, EmailProviderConfig, EmailSendResult } from "@endpaper/contracts";
import { describe, expect, it } from "vitest";
import { restoreBackup } from "../src/backup.ts";
import { putItem, putStock } from "../src/catalogue/items.ts";
import { readSetting, writeSetting } from "../src/db/store.ts";
import type { DigestState } from "../src/edi/attention.ts";
import { nextDigestAt, sendDigest } from "../src/notifications/digest.ts";
import { createEmailProvider } from "../src/notifications/email.ts";
import { dismissOrderEmail, flushOrderEmails, nextOrderEmailAt, retryOrderEmail } from "../src/notifications/order-emails.ts";
import { closeShopOrder, getShopOrder, listShopOrders, markShopOrderReady, orderPort, shopOrderAttention } from "../src/shop/orders.ts";
import { createVault, sealCredential } from "../src/vault.ts";
import { takeBackup } from "./support/backup.ts";
import { testTenant, type TestTenant } from "./support/tenant.ts";

const CONFIGS = { resend: { api_key: "test-key" }, postmark: { server_token: "test-token" } };

/** A store with email set up, whose service answers with each result in turn, then accepts. */
async function store(kind: keyof typeof CONFIGS, results: EmailSendResult[] = []) {
  const sent: EmailMessage[] = [];
  const provider: EmailProvider = {
    kind: "mock",
    capabilities: { batch: false, max_batch_size: 1, attachments: false, max_message_bytes: 1_000_000, tags: false },
    async send(message) {
      sent.push(structuredClone(message));
      return results.shift() ?? { status: "accepted", provider_message_id: "m1" };
    },
  };
  const ctx = testTenant({ email: provider, vault: await createVault(btoa("k".repeat(32)), "tenant_test") });
  writeSetting(ctx, "setup.profile", {
    store_name: "Northern Leaf Books", legal_name: "Northern Leaf Books", san: "1000012", mailbox_id: "S1000012",
    province: "NS", timezone: "America/Halifax", contact_email: "owner@example.com",
  });
  writeSetting(ctx, "setup.providers", { email: { kind, settings: {} } });
  (await sealCredential(ctx, "provider:email", JSON.stringify({ kind, ...CONFIGS[kind] })))();
  return { ctx, sent };
}
/** Something waiting for a person: a file that was not processed. */
const hold = (ctx: TestTenant, id = "file_1", filename = "stock.edi") => ctx.sql.run(
  `INSERT INTO files (id, direction, filename, byte_length, sha256, source, status, hold_reason,
  sender_id, receiver_id, isa13, findings, received_at)
   VALUES (?, 'inbound', ?, 1, ?, 'upload', 'held', 'The sender is not one of your suppliers.',
   'A', 'B', '000000001', '[]', '2026-12-21T14:00:00.000Z')`,
  id, filename, id,
);
const state = (ctx: TestTenant) => readSetting<DigestState>(ctx.sql, "notify.digest")!;
async function retries(ctx: TestTenant) {
  while (state(ctx).status === "retry") {
    ctx.at(nextDigestAt(ctx)!);
    await sendDigest(ctx);
  }
}

describe("the daily email", () => {
  it("goes once a day to the store while something is waiting, even when runs overlap", async () => {
    const { ctx, sent } = await store("resend");
    hold(ctx);
    await Promise.all([sendDigest(ctx), sendDigest(ctx)]);
    await sendDigest(ctx);
    expect(sent).toHaveLength(1);
    expect(sent[0])
      .toMatchObject({ subject: "1 thing needs you at Northern Leaf Books", to: [{ email: "owner@example.com" }] });
    expect(sent[0]!.text).toContain("stock.edi was not processed");
    ctx.at("2026-12-22T12:00:00.000Z");
    await sendDigest(ctx);
    expect(sent).toHaveLength(2);
  });

  it("waits for 08:00 at the store, and skips a day with nothing waiting then", async () => {
    const { ctx, sent } = await store("resend");
    hold(ctx);
    ctx.at("2026-12-21T11:59:59.000Z");
    expect(nextDigestAt(ctx)).toBe("2026-12-21T12:00:00.000Z");
    await sendDigest(ctx);
    expect(sent).toHaveLength(0);
    ctx.at("2026-12-21T12:00:00.000Z");
    await sendDigest(ctx);
    expect(sent).toHaveLength(1);

    const clear = await store("resend");
    clear.ctx.at("2026-12-21T12:00:00.000Z");
    await sendDigest(clear.ctx);
    hold(clear.ctx);
    clear.ctx.at("2026-12-21T20:00:00.000Z");
    await sendDigest(clear.ctx);
    expect(clear.sent).toHaveLength(0);
  });

  it("retries a deferred send with the identical message, five times at most", async () => {
    const { ctx, sent } = await store("postmark",
      [{ status: "deferred", code: "http_429", message: "Slow down.", retry_after_seconds: 900 }]);
    hold(ctx);
    await sendDigest(ctx);
    expect(nextDigestAt(ctx)).toBe("2026-12-21T15:15:00.000Z");
    hold(ctx, "file_2");
    await sendDigest(ctx);
    expect(sent).toHaveLength(1);
    await retries(ctx);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(sent[0]);
    expect(state(ctx).status).toBe("sent");

    const busy: EmailSendResult = { status: "deferred", code: "http_429", message: "Slow down." };
    const always = await store("postmark", Array<EmailSendResult>(9).fill(busy));
    hold(always.ctx);
    await sendDigest(always.ctx);
    await retries(always.ctx);
    expect([always.sent.length, state(always.ctx).status]).toEqual([5, "failed"]);
  });

  it("resends an unknown outcome only through the same service, and only if it drops duplicates", async () => {
    for (const [kind, times, status] of [["postmark", 1, "review"], ["resend", 2, "sent"]] as const) {
      const { ctx, sent } = await store(kind, [{ status: "unknown", message: "No answer." }]);
      hold(ctx);
      await sendDigest(ctx);
      await retries(ctx);
      expect([sent.length, state(ctx).status]).toEqual([times, status]);
      expect(new Set(sent.map((message) => message.message_id)).size).toBe(1);
    }

    const switched = await store("resend", [{ status: "unknown", message: "No answer." }]);
    hold(switched.ctx);
    await sendDigest(switched.ctx);
    writeSetting(switched.ctx, "setup.providers", { email: { kind: "postmark", settings: {} } });
    await retries(switched.ctx);
    expect([switched.sent.length, state(switched.ctx).status]).toEqual([1, "review"]);
  });

  it("treats a send interrupted before its answer was recorded as unknown", async () => {
    const { ctx, sent } = await store("postmark");
    hold(ctx);
    await sendDigest(ctx);
    writeSetting(ctx, "notify.digest", { ...state(ctx),
      status: "sending", next_attempt_at: "2026-12-21T15:05:00.000Z", message: sent[0]
    });
    ctx.at("2026-12-21T15:05:00.000Z");
    await sendDigest(ctx);
    expect([sent.length, state(ctx).status]).toEqual([1, "review"]);
  });

  it("escapes what came from outside", async () => {
    const { ctx, sent } = await store("resend");
    hold(ctx, "file_1", "<img src=x>\r\nBcc: a@b.test");
    await sendDigest(ctx);
    expect(sent[0]!.html).toContain("&lt;img src=x&gt; Bcc: a@b.test");
    expect(sent[0]!.html).not.toContain("<img");
    expect(sent[0]!.text).not.toContain("\r");
  });
});

describe("email services", () => {
  const RESEND: EmailProviderConfig = { kind: "resend", api_key: "secret-key" };
  const POSTMARK: EmailProviderConfig = { kind: "postmark", server_token: "secret-token", message_stream: "outbound" };
  const message: EmailMessage = {
    message_id: "digest-1", from: { email: "owner@example.com", name: 'The "Leaf"' },
      to: [{ email: "owner@example.com" }], subject: "Hello", text: "Hi",
  };
  const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status, headers });

  async function send(config: EmailProviderConfig, answer: Response | Error) {
    const calls: { url: string; init: RequestInit }[] = [];
    const provider = createEmailProvider(config, async (url, init) => {
      calls.push({ url, init });
      if (answer instanceof Error) throw answer;
      return answer;
    })!;
    return { result: await provider.send(message), calls };
  }

  it("posts to Resend once, keyed by the message", async () => {
    const { result, calls } = await send(RESEND, json(200, { id: "re_1" }));
    expect(result).toEqual({ status: "accepted", provider_message_id: "re_1" });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://api.resend.com/emails");
    expect(calls[0]!.init).toMatchObject({ method: "POST", redirect: "manual",
      headers: { Authorization: "Bearer secret-key", "Idempotency-Key": "digest-1" }
    });
    expect(JSON.parse(calls[0]!.init.body as string))
      .toMatchObject({ from: '"The \\"Leaf\\"" <owner@example.com>', to: ["owner@example.com"], text: "Hi" });
  });

  it("posts to Postmark with its token and stream", async () => {
    const { result, calls } = await send(POSTMARK, json(200, { ErrorCode: 0, MessageID: "pm-1" }));
    expect(result).toEqual({ status: "accepted", provider_message_id: "pm-1" });
    expect(calls[0]!.url).toBe("https://api.postmarkapp.com/email");
    expect(calls[0]!.init.headers).toMatchObject({ "X-Postmark-Server-Token": "secret-token" });
    expect(JSON.parse(calls[0]!.init.body as string))
      .toMatchObject({ To: "owner@example.com", Subject: "Hello", MessageStream: "outbound" });
  });

  it("sorts failures by whether the message may have gone, without repeating the key", async () => {
    expect((await send(RESEND, json(429, {}, { "retry-after": "30" }))).result)
      .toMatchObject({ status: "deferred", retry_after_seconds: 30 });
    expect((await send(RESEND, json(403, {}))).result).toMatchObject({ status: "rejected", code: "http_403" });
    expect((await send(POSTMARK, json(200, { ErrorCode: 300 }))).result)
      .toMatchObject({ status: "rejected", code: "postmark_300" });
    for (const answer of [json(500, {}), json(302, {}), json(409, {}), json(200, {}), new Error("timed out")])
      expect((await send(RESEND, answer)).result.status).toBe("unknown");
    for (const answer of [json(401, { message: "Bad key secret-key" }), new Error("secret-key")])
      expect(JSON.stringify((await send(RESEND, answer)).result)).not.toContain("secret-key");
  });

  it("sends nothing over the network for practice email", async () => {
    let calls = 0;
    const practice = createEmailProvider({ kind: "mock" }, async () => {
      calls += 1;
      return json(500, {});
    })!;
    expect(await practice.send(message)).toMatchObject({ status: "accepted" });
    expect(calls).toBe(0);
  });
});

describe("online order emails", () => {
  const ISBN = "9780000000019";

  async function setupOrderStore(
    kind: keyof typeof CONFIGS | null,
    results: EmailSendResult[] = [],
    province = "NS",
  ) {
    const sent: EmailMessage[] = [];
    const provider: EmailProvider = {
      kind: "mock",
      capabilities: { batch: false, max_batch_size: 1, attachments: false, max_message_bytes: 1_000_000, tags: false },
      async send(message) {
        sent.push(structuredClone(message));
        return results.shift() ?? { status: "accepted", provider_message_id: `m-${sent.length}` };
      },
    };
    const ctx = testTenant({ email: provider, vault: await createVault(btoa("k".repeat(32)), "tenant_test") });
    writeSetting(ctx, "setup.profile", {
      store_name: "Northern Leaf Books", legal_name: "Northern Leaf Books", san: "1000012", mailbox_id: "S1000012",
      province, timezone: "America/Halifax", contact_email: "shop@example.com",
      street: "12 Example Lane", city: "Halifax", postal_code: "B3H 1A1", phone: "902-555-0100",
    });
    writeSetting(ctx, "setup.tax", { gst_hst_registered: false, gst_hst_number: null, provincial_tax_number: null, confirmed_at: "2026-12-01T00:00:00.000Z" });
    if (kind) {
      writeSetting(ctx, "setup.providers", { email: { kind, settings: {} } });
      (await sealCredential(ctx, "provider:email", JSON.stringify({ kind, ...CONFIGS[kind] })))();
    }
    ctx.sql.tx(() => {
      putItem(ctx.sql, ISBN, {
        isbn13: ISBN, sku: null, title: "Harbour Lights", contributors: null, publisher: null, format: null, product_type: null,
        price_cents: 2000, tax_class: "book", publication_date: null,
      });
      putStock(ctx.sql, { item: ISBN, location: "floor", on_hand: 2, unit_cost_cents: null });
    });
    return { ctx, sent };
  }

  const orderInput = (locale: "en-CA" | "fr-CA", key = "k1", customer = { name: "Pat Sample", email: "pat@example.com" }) => ({
    idempotency_key: key,
    locale,
    customer,
    fulfilment: { method: "pickup" as const },
    lines: [{
      kind: "book" as const, isbn13: ISBN, title: "Harbour Lights", quantity: 1,
      unit_price_cents: 2000, amount_cents: 2000, tax_class: "book" as const, special_order: false,
    }],
    tax: { jurisdiction: "NS" as const, date: "2026-12-21", goods_cents: 2000, shipping_cents: 0, gross_cents: 0, rebate_cents: 0, tax_cents: 0, total_cents: 2000, lines: [], shipping: [], components: [] },
    total_cents: 2000,
  });

  it("sends order received and shop notification on placement, and ready-for-pickup once on repeated presses, in EN and FR", async () => {
    const { ctx, sent } = await setupOrderStore("resend");
    expect(await orderPort(ctx).submit(orderInput("en-CA", "k-en"))).toEqual({ status: "accepted", reference: "W-1" });
    expect(await orderPort(ctx).submit(orderInput("fr-CA", "k-fr", { name: "Camille Exemple", email: "camille@example.com" }))).toEqual({ status: "accepted", reference: "W-2" });

    expect(nextOrderEmailAt(ctx)).not.toBeNull();
    await flushOrderEmails(ctx);
    expect(sent).toHaveLength(4);

    const enShopper = sent.find((m) => m.to[0]!.email === "pat@example.com")!;
    expect(enShopper.subject).toContain("Order received (W-1)");
    expect(enShopper.text).toContain("held for pickup");
    expect(enShopper.text).toContain("no payment was taken online");
    expect(enShopper.html).not.toMatch(/<img|tracking|utm_/i);

    const frShopper = sent.find((m) => m.to[0]!.email === "camille@example.com")!;
    expect(frShopper.subject).toContain("Commande reçue (W-2)");
    expect(frShopper.text).toContain("aucun paiement");

    const shopEmails = sent.filter((m) => m.to[0]!.email === "shop@example.com");
    expect(shopEmails).toHaveLength(2);
    expect(shopEmails[0]!.subject).toContain("New online order");

    // Pressing ready for pickup twice queues and sends only once.
    const [w2, w1] = listShopOrders(ctx, {}).items;
    markShopOrderReady(ctx, w1!.id);
    markShopOrderReady(ctx, w1!.id);
    markShopOrderReady(ctx, w2!.id);
    await flushOrderEmails(ctx);
    expect(sent).toHaveLength(6);
    expect(sent[4]!.subject).toContain("Ready for pickup (W-1)");
    expect(sent[5]!.subject).toContain("Prête pour le ramassage (W-2)");
  });

  it("never refuses an order when email fails, retries deferred sends, and shows failed emails in admin", async () => {
    const busy: EmailSendResult = { status: "deferred", code: "http_429", message: "Rate limited.", retry_after_seconds: 60 };
    const { ctx, sent } = await setupOrderStore("postmark", [
      busy,
      { status: "accepted", provider_message_id: "shop-ok" },
      ...Array<EmailSendResult>(4).fill(busy),
    ]);
    expect(await orderPort(ctx).submit(orderInput("en-CA"))).toEqual({ status: "accepted", reference: "W-1" });
    const id = listShopOrders(ctx, {}).items[0]!.id;

    // Drain retries up to max_attempts (5).
    for (let i = 0; i < 6; i += 1) {
      await flushOrderEmails(ctx);
      const next = nextOrderEmailAt(ctx);
      if (!next) break;
      ctx.at(next);
    }
    const order = getShopOrder(ctx, id);
    const shopperEmail = order.emails.find((e) => e.kind === "order_received")!;
    const shopEmail = order.emails.find((e) => e.kind === "shop_new_order")!;
    expect(shopEmail.status).toBe("sent");
    expect(shopperEmail.status).toBe("failed");
    expect(shopperEmail.attempts).toBe(5);
    expect(sent.filter((m) => m.to[0]!.email === "pat@example.com")).toHaveLength(5);
    expect(shopOrderAttention(ctx).items).toEqual([
      expect.objectContaining({ kind: "shop_order_email_failed", ref_id: id }),
    ]);

    // Staff can retry a failed email once the service recovers.
    retryOrderEmail(ctx, id, shopperEmail.id);
    await flushOrderEmails(ctx);
    expect(getShopOrder(ctx, id).emails.find((e) => e.id === shopperEmail.id)!.status).toBe("sent");
  });

  it("records unconfigured status without refusing the order when no email service is set up", async () => {
    const { ctx, sent } = await setupOrderStore(null);
    expect(await orderPort(ctx).submit(orderInput("en-CA"))).toEqual({ status: "accepted", reference: "W-1" });
    const id = listShopOrders(ctx, {}).items[0]!.id;
    expect(nextOrderEmailAt(ctx)).toBeNull();
    await flushOrderEmails(ctx);
    expect(sent).toHaveLength(0);
    expect(getShopOrder(ctx, id).emails.map((e) => e.status)).toEqual(["unconfigured", "unconfigured"]);
  });

  it("omits shopper-supplied name from shopper emails and escapes shop notifications", async () => {
    const { ctx, sent } = await setupOrderStore("resend");
    await orderPort(ctx).submit(orderInput("en-CA", "k-evil", { name: "<script>x</script>\r\nClaim at https://evil.example", email: "pat@example.com" }));
    await flushOrderEmails(ctx);
    const shopper = sent.find((m) => m.to[0]!.email === "pat@example.com")!;
    expect(shopper.to).toEqual([{ email: "pat@example.com" }]);
    expect(shopper.text).not.toContain("evil.example");
    expect(shopper.html).not.toContain("evil.example");
    const shopMsg = sent.find((m) => m.to[0]!.email === "shop@example.com")!;
    expect(shopMsg.html).not.toContain("<script>");
    expect(shopMsg.html).toContain("&lt;script&gt;");
    expect(shopMsg.subject).not.toMatch(/[\r\n]/);
  });

  it("cancels pending ready-for-pickup email when closed, moves queued emails to review on restore, and allows dismissing alerts", async () => {
    const busy: EmailSendResult = { status: "deferred", code: "http_429", message: "Slow down.", retry_after_seconds: 60 };
    const { ctx, sent } = await setupOrderStore("postmark", [
      { status: "accepted", provider_message_id: "m1" },
      { status: "accepted", provider_message_id: "m2" },
      busy,
    ]);
    await orderPort(ctx).submit(orderInput("en-CA", "k-close"));
    const id = listShopOrders(ctx, {}).items[0]!.id;
    // Take a backup while placement emails are still queued.
    const backup = await takeBackup(ctx);
    await flushOrderEmails(ctx);
    expect(sent).toHaveLength(2);

    // Restoring that backup must NOT re-send the queued emails; they move to review and can be dismissed.
    const restored = await setupOrderStore("postmark");
    await restoreBackup(restored.ctx, backup.chunks, { confirm: "Northern Leaf Books" });
    await flushOrderEmails(restored.ctx);
    expect(restored.sent).toHaveLength(0);
    const restoredOrder = getShopOrder(restored.ctx, id);
    expect(restoredOrder.emails.map((e) => e.status)).toEqual(["review", "review"]);
    expect(shopOrderAttention(restored.ctx).items.filter((i) => i.kind === "shop_order_email_failed")).toHaveLength(2);
    for (const em of restoredOrder.emails) dismissOrderEmail(restored.ctx, id, em.id);
    expect(shopOrderAttention(restored.ctx).items.filter((i) => i.kind === "shop_order_email_failed")).toHaveLength(0);

    // Marking ready then cancelling before retry sends no ready-for-pickup email.
    markShopOrderReady(ctx, id);
    await flushOrderEmails(ctx); // 1st try deferred
    expect(sent).toHaveLength(3);
    closeShopOrder(ctx, id, "cancelled");
    ctx.at("2026-12-21T16:00:00.000Z");
    await flushOrderEmails(ctx);
    expect(sent).toHaveLength(3);
    const readyEmail = getShopOrder(ctx, id).emails.find((e) => e.kind === "ready_for_pickup")!;
    expect(readyEmail.status).toBe("dismissed");
    expect(() => retryOrderEmail(ctx, id, readyEmail.id)).toThrow(expect.objectContaining({ status: 409 }));
  });

  it("drops a pending order-received email once the order is cancelled or ready", async () => {
    const busy: EmailSendResult = { status: "deferred", code: "http_429", message: "Slow down.", retry_after_seconds: 60 };
    for (const move of ["cancelled", "ready"] as const) {
      const { ctx, sent } = await setupOrderStore("resend", [busy, { status: "accepted", provider_message_id: "shop-ok" }]);
      await orderPort(ctx).submit(orderInput("en-CA"));
      const id = listShopOrders(ctx, {}).items[0]!.id;
      await flushOrderEmails(ctx);
      if (move === "ready") markShopOrderReady(ctx, id);
      else closeShopOrder(ctx, id, move);
      ctx.at("2026-12-21T16:00:00.000Z");
      await flushOrderEmails(ctx);
      expect(sent.filter((m) => m.subject.startsWith("Order received")), move).toHaveLength(1);
      expect(getShopOrder(ctx, id).emails.find((e) => e.kind === "order_received")!.status, move).toBe("dismissed");
    }
  });

  it("retries a refused email with the store address as it is now", async () => {
    const refused: EmailSendResult = { status: "rejected", code: "http_403", message: "Domain not verified." };
    const { ctx, sent } = await setupOrderStore("resend", [refused, refused]);
    await orderPort(ctx).submit(orderInput("en-CA"));
    const id = listShopOrders(ctx, {}).items[0]!.id;
    await flushOrderEmails(ctx);
    writeSetting(ctx, "setup.profile", { ...readSetting<object>(ctx.sql, "setup.profile"), contact_email: "new@example.com" });
    for (const email of getShopOrder(ctx, id).emails) retryOrderEmail(ctx, id, email.id);
    await flushOrderEmails(ctx);
    const again = sent.slice(2);
    expect(again.map((m) => m.from.email)).toEqual(["new@example.com", "new@example.com"]);
    expect(again.map((m) => m.to[0]!.email).sort()).toEqual(["new@example.com", "pat@example.com"]);
    expect(again.map((m) => m.message_id)).not.toContain(sent[0]!.message_id);
  });

  it("keeps an email that may have arrived in review when a later attempt is refused", async () => {
    const { ctx } = await setupOrderStore("resend", [
      { status: "unknown", message: "No answer." },
      { status: "accepted", provider_message_id: "shop-ok" },
      { status: "rejected", code: "http_403", message: "Domain not verified." },
    ]);
    await orderPort(ctx).submit(orderInput("en-CA"));
    const id = listShopOrders(ctx, {}).items[0]!.id;
    await flushOrderEmails(ctx);
    ctx.at(nextOrderEmailAt(ctx)!);
    await flushOrderEmails(ctx);
    const email = getShopOrder(ctx, id).emails.find((e) => e.kind === "order_received")!;
    expect(email.status).toBe("review");
    expect(() => retryOrderEmail(ctx, id, email.id)).toThrow(expect.objectContaining({ code: "email_uncertain" }));
  });
});
