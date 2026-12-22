// The word of a supplier that they do not have a file, from the API and from the admin's forms.
import { orderPage, ordersPage, outboundDetailPage, type Shell } from "@endpaper/admin";
import { describe, expect, it } from "vitest";
import { writeSetting } from "../src/db/store.ts";
import { placeSendHold, releaseSendHold } from "../src/edi/holds.ts";
import { createOrder, getOrder, listOrders } from "../src/edi/orders.ts";
import { freezeOrders, getOutbound, noteMayHaveReached } from "../src/edi/outbound.ts";
import { activatePartner, createPartner } from "../src/edi/partners.ts";
import { formTree } from "../src/http.ts";
import { ACTIONS } from "../src/tenant/actions.ts";
import { testTenant, type TestTenant } from "./support/tenant.ts";

const shell: Shell = { store_name: "Northern Leaf Books", path: "/admin/edi", published: true, attention_count: 0, actor: { name: "Owner", role: "owner" } };

async function setup() {
  const ctx = testTenant();
  writeSetting(ctx, "setup.profile", {
    store_name: "Northern Leaf Books", legal_name: "Northern Leaf Books", san: "1000012", mailbox_id: "S1000012",
    province: "NS", timezone: "America/Halifax", contact_email: "orders@example.com",
  });
  const made = await createPartner(ctx, { name: "Maple Book Distribution", san: "2000024", environment: "sandbox", transport: { kind: "manual" } });
  const partner = activatePartner(ctx, made.id);
  const { id } = createOrder(ctx, { partner_id: partner.id, po_number: "PO-1", lines: [{ isbn13: "9780000000019", qty: 1, unit_price_cents: 2000 }] });
  return { ctx, partner, id };
}

/** Run an action with what the API sends, or with the fields a page's form holds once its boxes are ticked or not. */
const api = async (ctx: TestTenant, path: string, params: Record<string, string>, body: object) =>
  ACTIONS.find((action) => action.path === path)!.run(ctx, params, body as Record<string, unknown>);
function submit(ctx: TestTenant, page: string, target: string, path: string, params: Record<string, string>, tick: boolean) {
  const form = [...page.matchAll(/<form method="post" action="([^"]+)"[^>]*>(.*?)<\/form>/gs)].find(([, action]) => action === target);
  expect(form, target).toBeDefined();
  const fields = new FormData();
  for (const [input] of form![2]!.matchAll(/<input [^>]*>/g)) {
    const at = (name: string) => new RegExp(` ${name}="([^"]*)"`).exec(input)?.[1];
    if (at("type") !== "checkbox" || at("name") !== "confirm_not_received" || tick) fields.append(at("name")!, at("value")!);
  }
  const action = ACTIONS.find((entry) => entry.path === path)!;
  const tree = formTree(fields);
  return (async () => action.run(ctx, params, action.form ? action.form(tree, params) : tree))();
}

describe("cancelling a file the supplier may have", () => {
  async function doubted() {
    const made = await setup();
    const [out] = await freezeOrders(made.ctx, { partner_id: made.partner.id, order_ids: [made.id] });
    noteMayHaveReached(made.ctx, out!.id);
    return { ...made, out: out!.id };
  }
  const PATH = "/edi/outbound/:id/cancel";

  it("needs the box on the page ticked", async () => {
    const { ctx, out } = await doubted();
    const page = outboundDetailPage(shell, getOutbound(ctx, out), null);
    const target = `/admin/edi/outbound/${out}/cancel`;
    await expect(submit(ctx, page, target, PATH, { id: out }, false)).rejects.toMatchObject({ code: "may_have_arrived" });
    await submit(ctx, page, target, PATH, { id: out }, true);
    expect(getOutbound(ctx, out)).toMatchObject({ status: "cancelled", may_have_arrived: false });
  });

  it("needs true from the API, and nothing that merely looks like it", async () => {
    const { ctx, out } = await doubted();
    for (const body of [{}, { confirm_not_received: false }, { confirm_not_received: "no" }])
      await expect(api(ctx, PATH, { id: out }, body)).rejects.toMatchObject({ code: "may_have_arrived" });
    await expect(api(ctx, PATH, { id: out }, { confirm_not_received: 1 })).rejects.toMatchObject({ status: 422 });
    await api(ctx, PATH, { id: out }, { confirm_not_received: true });
    expect(getOutbound(ctx, out).status).toBe("cancelled");
  });
});

describe("preparing an order the supplier may have", () => {
  const PATH = "/edi/orders/freeze";
  async function asked() {
    const made = await setup();
    placeSendHold(made.ctx, { reason: "restore", note: "Restored" });
    releaseSendHold(made.ctx, { last_control_numbers: { [made.partner.id]: 3 } });
    return made;
  }

  it.each(["order", "list"])("needs the box on the %s page ticked", async (which) => {
    const { ctx, partner, id } = await asked();
    const page = which === "order" ? orderPage(shell, getOrder(ctx, id)) : ordersPage(shell, listOrders(ctx, {}), { partner_id: partner.id }, [partner]);
    await expect(submit(ctx, page, "/admin/edi/orders/freeze", PATH, {}, false)).rejects.toMatchObject({ code: "may_have_been_sent" });
    await submit(ctx, page, "/admin/edi/orders/freeze", PATH, {}, true);
    expect(getOrder(ctx, id)).toMatchObject({ status: "frozen", may_have_been_sent: false });
  });

  it("needs true from the API", async () => {
    const { ctx, partner, id } = await asked();
    const body = { partner_id: partner.id, order_ids: [id] };
    await expect(api(ctx, PATH, {}, body)).rejects.toMatchObject({ code: "may_have_been_sent" });
    await api(ctx, PATH, {}, { ...body, confirm_not_received: true });
    expect(getOrder(ctx, id).status).toBe("frozen");
  });
});
