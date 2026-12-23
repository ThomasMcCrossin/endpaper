import { describe, expect, it } from "vitest";
import { matchesFiledJournal, parseJournalFiledWebhook } from "../src/accounting.ts";
import type { PostingBatch } from "../src/accounting.ts";
import { canonicalJson, sha256Hex, signWebhook, uuidV5, verifyWebhook } from "../src/crypto.ts";

const body = '{"hello":"world"}';
const now = 1_800_000_000;

describe("hashing", () => {
  it("matches the published SHA-256 and UUIDv5 vectors", async () => {
    expect(await sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(await uuidV5("www.example.com", "6ba7b810-9dad-11d1-80b4-00c04fd430c8")).toBe(
      "2ed6657d-e927-568b-95e1-2665a8aea6a2",
    );
  });

  it("refuses values that canonical JSON would silently change", () => {
    for (const value of [[undefined], { a: Number.NaN }, { a: new Date(0) }]) {
      expect(() => canonicalJson(value)).toThrow(TypeError);
    }
  });
});

describe("webhook signatures", () => {
  it("verifies the exact body and timestamp within five minutes", async () => {
    const header = await signWebhook(body, "secret", now);
    expect(await verifyWebhook(body, header, "secret", now + 300)).toBe(true);
    expect(await verifyWebhook(body, header, "secret", now - 300)).toBe(true);
    expect(await verifyWebhook(body, header, "secret", now + 301)).toBe(false);
    expect(await verifyWebhook(body, header, "secret", now - 301)).toBe(false);
    expect(await verifyWebhook(`${body} `, header, "secret", now)).toBe(false);
    expect(await verifyWebhook(body, header.replace(`t=${now}`, `t=${now + 1}`), "secret", now)).toBe(false);
    expect(await verifyWebhook(body, header, "other", now)).toBe(false);
  });

  it("refuses a malformed header, a broken clock and an empty secret", async () => {
    const header = await signWebhook(body, "secret", now);
    const mac = header.split(",")[1]!;
    for (const bad of ["", `t=${now}`, mac, `t=1.8e9,${mac}`, `t=${now},t=${now + 1},${mac}`]) {
      expect(await verifyWebhook(body, bad, "secret", now), bad).toBe(false);
    }
    expect(await verifyWebhook(body, header, "secret", Number.NaN)).toBe(false);
    await expect(signWebhook(body, "", now)).rejects.toThrow(TypeError);
    await expect(verifyWebhook(body, header, "", now)).rejects.toThrow(TypeError);
  });

  it("accepts either secret while one is being rotated", async () => {
    const oldHeader = await signWebhook(body, "old", now);
    const newHeader = await signWebhook(body, "new", now);
    const both = `${oldHeader},${newHeader.split(",")[1]}`;
    expect(await verifyWebhook(body, both, "old", now)).toBe(true);
    expect(await verifyWebhook(body, both, "new", now)).toBe(true);
  });
});

describe("journal.filed webhook", () => {
  const event = {
    event: "journal.filed",
    tenant: "example-books",
    legal_entity_ref: "le_example",
    business_date: "2026-01-15",
    revision: 1,
    batch_id: "ed8c0fe5-77f3-56f0-aba3-6b6fd19ac92b",
    payload_sha256: "a".repeat(64),
  } as const;

  const receive = async (rawBody: string, signedWith = "secret") =>
    parseJournalFiledWebhook({
      rawBody,
      signatureHeader: await signWebhook(rawBody, signedWith, now),
      secret: "secret",
      nowSeconds: now,
    });

  it("parses the event only after the signature verifies", async () => {
    expect(await receive(JSON.stringify(event))).toEqual({ ok: true, event });
    expect(await receive(JSON.stringify(event), "forged")).toMatchObject({ ok: false, reason: "invalid_signature" });
    expect(await receive("{not json", "forged")).toMatchObject({ reason: "invalid_signature" });
    expect(await receive("{not json")).toMatchObject({ reason: "invalid_payload" });
    expect(await receive(JSON.stringify({ ...event, extra: 1 }))).toMatchObject({ reason: "invalid_payload" });
  });

  it("matches a filed event to its own batch only", () => {
    const batch = { ...event, source: { system: "endpaper", tenant: event.tenant } } as unknown as PostingBatch;
    expect(matchesFiledJournal(event, batch)).toBe(true);
    for (const other of [
      { tenant: "other-books" },
      { legal_entity_ref: "le_other" },
      { business_date: "2026-01-16" },
      { batch_id: "00000000-0000-5000-8000-000000000000" },
      { payload_sha256: "b".repeat(64) },
    ]) {
      expect(matchesFiledJournal({ ...event, ...other }, batch), JSON.stringify(other)).toBe(false);
    }
  });
});
