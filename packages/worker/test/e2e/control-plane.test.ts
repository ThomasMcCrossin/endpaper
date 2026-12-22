// The whole trade, through the HTTP API, in the Workers runtime: order, send, collect, reconcile.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { deploy, type Deployment, type Reply, type Store } from "../support/deployment.ts";

const PROFILE = {
  store_name: "Northern Leaf Books", legal_name: "Northern Leaf Books Ltd.", san: "1000012", mailbox_id: "S1000012",
  province: "NS", timezone: "America/Halifax", contact_email: "owner@northern-leaf.test",
};
const PARTNER = { name: "Maple Book Distribution", san: "2000024", environment: "sandbox", transport: { kind: "virtual" } };
const LINES = [
  { isbn13: "9780000000019", description: "Tides of Fundy", qty: 5, price_basis: "SR", unit_price_cents: 2495 },
  { isbn13: "9780000000026", description: "Snowbound", qty: 2, price_basis: "SR", unit_price_cents: 1999 },
];
const ok = (reply: Reply): any => { if (reply.status >= 300) throw new Error(`${reply.status} ${reply.text}`); return reply.body; };

describe("EDI control plane in the Workers runtime", () => {
  let app: Deployment, store: Store, partner: string;
  beforeAll(async () => {
    app = await deploy();
    store = await app.store("Northern Leaf Books", "north.test");
    ok(await store.post("/setup/profile", PROFILE));
    partner = ok(await store.post("/edi/partners/new", PARTNER)).id;
    ok(await store.post(`/edi/partners/${partner}/activate`));
  }, 60_000);
  afterAll(() => app?.dispose());

  let orders: string[] = [], outbound: string;
  it("freezes two orders into one interchange with fixed bytes", async () => {
    for (const po_number of ["NL-1001", "NL-1002"])
      orders.push(ok(await store.post("/edi/orders/new", { partner_id: partner, po_number, order_date: "2026-12-21", lines: LINES })).id);
    const { items } = ok(await store.post("/edi/orders/freeze", { partner_id: partner, order_ids: orders }));
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "850", status: "frozen", isa13: 1, references: ["NL-1001", "NL-1002"] });
    outbound = items[0].id;
    const wire = (await store.get(`/edi/files/${items[0].file_id}/raw`)).text;
    // The envelope carries the moment it was frozen; everything else is golden.
    expect(wire.replace(/\*\d{6}\*\d{4}\*U/, "*YYMMDD*HHMM*U").replace(/\*\d{8}\*\d{4}\*1\*X/, "*CCYYMMDD*HHMM*1*X")).toMatchInlineSnapshot(`
      "ISA*00*          *00*          *ZZ*S1000012       *ZZ*S2000024       *YYMMDD*HHMM*U*00401*000000001*0*T*>
      GS*PO*S1000012*S2000024*CCYYMMDD*HHMM*1*X*004010
      ST*850*0001
      BEG*00*SA*NL-1001**20261221**AC
      CUR*SE*CAD
      CSH*O
      N1*BT**15*1000012
      N1*ST**15*1000012
      N1*VN**15*2000024
      PO1*1*5*UN*24.95*SR*EN*9780000000019
      PID*F****TIDES OF FUNDY
      PO1*2*2*UN*19.99*SR*EN*9780000000026
      PID*F****SNOWBOUND
      CTT*2*7
      SE*13*0001
      ST*850*0002
      BEG*00*SA*NL-1002**20261221**AC
      CUR*SE*CAD
      CSH*O
      N1*BT**15*1000012
      N1*ST**15*1000012
      N1*VN**15*2000024
      PO1*1*5*UN*24.95*SR*EN*9780000000019
      PID*F****TIDES OF FUNDY
      PO1*2*2*UN*19.99*SR*EN*9780000000026
      PID*F****SNOWBOUND
      CTT*2*7
      SE*13*0002
      GE*2*1
      IEA*1*000000001
      "
    `);
    const again = await store.post("/edi/orders/freeze", { partner_id: partner, order_ids: orders });
    expect(again.status).toBe(409);
  });

  it("sends once released, collects the replies and matches both orders", async () => {
    expect(ok(await store.post(`/edi/outbound/${outbound}/release`)).status).toMatch(/queued|sent/);
    expect(ok(await store.get(`/edi/outbound/${outbound}`))).toMatchObject({ status: "sent", attempts: 1, ack_status: "none" });
    expect((await store.post(`/edi/outbound/${outbound}/release`)).status).toBe(409);

    expect(ok(await store.post(`/edi/partners/${partner}/poll`))).toMatchObject({ fetched: 4, held: 0, errors: [] });
    expect(ok(await store.get(`/edi/outbound/${outbound}`)).ack_status).toBe("accepted");
    for (const id of orders) {
      const order = ok(await store.get(`/edi/orders/${id}`));
      expect(order).toMatchObject({ status: "invoiced", exceptions: [] }); // open until counted
      expect(order.lines[0]).toMatchObject({ ordered: 5, acknowledged: 5, shipped: 5, invoiced: 5 });
      expect(order.documents.map((d: any) => d.st01).sort()).toEqual(["810", "855", "856", "997"]);
    }
    const invoices = ok(await store.get("/edi/invoices")).items;
    expect(invoices).toHaveLength(2);
    expect(invoices.every((invoice: any) => invoice.match === "matched" && invoice.residual_cents === 0)).toBe(true);
    const shipments = ok(await store.get("/edi/shipments")).items;
    expect(shipments).toHaveLength(2);
    const shipment = ok(await store.get(`/edi/shipments/${shipments[0].transaction_id}`));
    const carton = shipment.packs.find((pack: any) => pack.sscc);
    expect(ok(await store.get(`/edi/sscc/${carton.sscc}`)).items[0].transaction_id).toBe(shipments[0].transaction_id);
  });

  it("answered every business file with a 997 and sent it", async () => {
    const sent = ok(await store.get("/edi/outbound")).items.filter((row: any) => row.kind === "997");
    expect(sent).toHaveLength(3);
    expect(sent.every((row: any) => row.status === "sent")).toBe(true);
    expect(new Set(ok(await store.get("/edi/outbound")).items.map((row: any) => row.isa13)).size).toBe(4);
    expect(ok(await store.get("/edi/overview")).attention).toEqual([]);
  });

  it("changes nothing when a file arrives twice", async () => {
    const files = ok(await store.get("/edi/inbound")).items;
    const invoiceFile = files.find((f: any) => /810/.test(f.filename)) ?? files[0];
    const bytes = (await store.get(`/edi/files/${invoiceFile.id}/raw`)).text;
    expect(ok(await store.upload(bytes, "again.edi"))).toMatchObject({ duplicate: true, file_id: invoiceFile.id });
    expect(ok(await store.get("/edi/invoices")).items).toHaveLength(2);
  });

  it("holds a file from an unknown sender, and reads it once the supplier exists", async () => {
    const bytes = (await store.get(`/edi/files/${ok(await store.get("/edi/inbound")).items[0].id}/raw`)).text;
    const held = ok(await store.upload(bytes.replaceAll("S2000024", "S3000008"), "stranger.edi"));
    expect(held).toMatchObject({ duplicate: false, status: "held" });
    expect(ok(await store.get("/edi/overview")).attention).toEqual([expect.objectContaining({ kind: "file_held", ref_id: held.file_id })]);
    expect(ok(await store.get(`/edi/files/${held.file_id}`))).toMatchObject({ transactions: [], obligations: [] });
    ok(await store.post(`/edi/files/${held.file_id}/dismiss`));
    expect(ok(await store.get("/edi/overview")).attention).toEqual([]);
  });

  it("stores junk instead of failing, and shows it in the inspector", async () => {
    const junk = ok(await store.upload("not x12 <script>alert(1)</script>", "../../junk.edi"));
    expect(junk.status).toBe("held");
    expect(ok(await store.get(`/edi/files/${junk.file_id}/inspect`))).toMatchObject({ ok: false, segments: [] });
    expect((await store.upload("", "empty.edi")).status).toBe(400);
    ok(await store.post(`/edi/files/${junk.file_id}/dismiss`));
  });

  it("sends nothing under a hold, and needs last-seen control numbers after a restore", async () => {
    const order = ok(await store.post("/edi/orders/new", { partner_id: partner, po_number: "NL-1003", lines: LINES })).id;
    const row = ok(await store.post("/edi/orders/freeze", { partner_id: partner, order_ids: [order] })).items[0];
    const draft = ok(await store.post("/edi/orders/new", { partner_id: partner, po_number: "NL-1005", lines: LINES })).id;
    ok(await store.post("/edi/hold", { reason: "restore", note: "Restored from yesterday" }));
    expect((await store.post("/edi/orders/freeze", { partner_id: partner, order_ids: [draft] })).body.error.code).toBe("restore_hold");
    ok(await store.post(`/edi/outbound/${row.id}/release`));
    expect(ok(await store.get(`/edi/outbound/${row.id}`)).status).toBe("queued");
    await app.sql(store, "ALARM");
    expect(ok(await store.get(`/edi/outbound/${row.id}`)).status).toBe("queued");
    expect((await store.post("/edi/hold/release")).status).toBe(422);
    ok(await store.post("/edi/hold/release", { last_control_numbers: { [partner]: 500 } }));
    // The supplier has seen this number, so it may already have the order: a person decides.
    expect(ok(await store.get(`/edi/outbound/${row.id}`)).status).toBe("unknown");
    expect(ok(await store.get("/edi/overview")).attention).toEqual([expect.objectContaining({ kind: "send_unknown", ref_id: row.id })]);
    expect((await store.post(`/edi/outbound/${row.id}/resolve`, { outcome: "resend" })).body.error.code).toBe("may_have_been_sent");
    ok(await store.post(`/edi/outbound/${row.id}/resolve`, { outcome: "resend", confirm_not_received: true }));
    expect(ok(await store.get(`/edi/outbound/${row.id}`)).status).toBe("sent");
    const next = ok(await store.post("/edi/orders/new", { partner_id: partner, po_number: "NL-1004", lines: LINES })).id;
    expect(ok(await store.post("/edi/orders/freeze", { partner_id: partner, order_ids: [next] })).items[0].isa13).toBeGreaterThan(500);
  });

  it("checks a mailbox from the alarm and then sleeps until the next check", async () => {
    ok(await store.post(`/edi/partners/${partner}`, { ...PARTNER, poll_minutes: 15 }));
    ok(await store.post(`/edi/partners/${partner}/activate`));
    const [{ at }] = await app.sql(store, "ALARM") as [{ at: number }];
    expect(at).toBeGreaterThan(0);
    expect(ok(await store.get("/edi/orders")).items.find((o: any) => o.po_number === "NL-1003").status).toBe("invoiced");
  });

  it("reads a bounded number of rows however much history there is", async () => {
    await app.sql(store, `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 5000)
      INSERT INTO orders (id, partner_id, po_number, order_date, currency, backorder, status, line_count, unit_count, created_at, updated_at)
      SELECT printf('po_0%08d', i), ?, printf('OLD-%d', i), '2025-01-01', 'CAD', 'O', 'complete', 1, 1, '2025-01-01', '2025-01-01' FROM n`, partner);
    await app.sql(store, `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 5000)
      INSERT INTO outbound (id, partner_id, kind, environment, file_id, filename, byte_length, sha256, isa13, gs06, refs, sent_group, status, ack_status, created_at, sent_at)
      SELECT printf('out_0%08d', i), ?, '850', 'sandbox', 'x', 'x', 1, 'x', 100000 + i, 100000 + i, '["OLD"]', '{}', 'sent', 'accepted', '2025-01-01', '2025-01-01' FROM n`, partner);
    await app.sql(store, `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 5000)
      INSERT INTO files (id, direction, partner_id, filename, byte_length, sha256, source, status, sender_id, receiver_id, isa13, findings, received_at)
      SELECT printf('file_0%08d', i), 'inbound', ?, 'x', 1, printf('sha%d', i), 'upload', 'processed', 'x', 'x', 'x', '[]', '2025-01-01' FROM n`, partner);
    const reads: Record<string, number> = {};
    for (const path of ["/edi/overview", "/edi/orders", `/edi/orders?partner_id=${partner}`, "/edi/orders?status=complete", "/edi/orders?exceptions", "/edi/outbound", "/edi/inbound", "/edi/invoices", "/edi/shipments", `/edi/orders/${orders[0]}`, `/edi/outbound/${outbound}`]) {
      const reply = await store.get(path);
      ok(reply);
      reads[path] = reply.rowsRead;
    }
    for (const [path, rows] of Object.entries(reads)) expect(rows, path).toBeLessThan(250);
    const cursor = ok(await store.get("/edi/orders?limit=100")).next_cursor;
    expect((await store.get(`/edi/orders?limit=100&cursor=${cursor}`)).rowsRead).toBeLessThan(250);
    const poll = await store.post(`/edi/partners/${partner}/poll`);
    expect(poll.rowsRead).toBeLessThan(250);
  });
});
