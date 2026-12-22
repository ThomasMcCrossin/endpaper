import { describe, expect, it } from "vitest";
import { canonicalJson, sha256Hex, signWebhook, uuidV5, verifyWebhook } from "../src/crypto.ts";

describe("canonicalJson", () => {
  it("sorts keys at every depth, keeps array order, and drops undefined members", () => {
    expect(canonicalJson({ b: [2, 1, { z: null, a: "é" }], a: undefined, A: true })).toBe('{"A":true,"b":[2,1,{"a":"é","z":null}]}');
  });

  it.each([[Number.NaN], [Number.POSITIVE_INFINITY], [new Date(0)], [new Map()], [[undefined]], [1n]])("rejects %s", (value) => {
    expect(() => canonicalJson(value)).toThrow(TypeError);
  });
});

describe("hashes and ids", () => {
  it("matches published SHA-256 and UUIDv5 vectors", async () => {
    expect(await sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(await uuidV5("www.example.com", "6ba7b810-9dad-11d1-80b4-00c04fd430c8")).toBe("2ed6657d-e927-568b-95e1-2665a8aea6a2");
  });

  it("rejects a namespace that is not a UUID", async () => {
    await expect(uuidV5("x", "not-a-uuid")).rejects.toThrow(TypeError);
  });
});

describe("webhook signatures", () => {
  const body = '{"hello":"world"}';
  const now = 1_800_000_000;

  it("verifies the exact body inside the tolerance window", async () => {
    const header = await signWebhook(body, "secret", now);
    expect(await verifyWebhook(body, header, "secret", now + 300)).toBe(true);
    expect(await verifyWebhook(body, header, "secret", now + 301)).toBe(false);
    expect(await verifyWebhook(body, header, "secret", now - 301)).toBe(false);
    expect(await verifyWebhook(`${body} `, header, "secret", now)).toBe(false);
    expect(await verifyWebhook(body, header, "other", now)).toBe(false);
  });

  it("does not let the timestamp be changed", async () => {
    const header = await signWebhook(body, "secret", now);
    expect(await verifyWebhook(body, header.replace(`t=${now}`, `t=${now + 200}`), "secret", now + 400)).toBe(false);
  });

  it("accepts either signature while a secret is rotated", async () => {
    const [oldHeader, newHeader] = await Promise.all([signWebhook(body, "old", now), signWebhook(body, "new", now)]);
    const both = `${oldHeader},${newHeader.split(",")[1]}`;
    expect(await verifyWebhook(body, both, "old", now)).toBe(true);
    expect(await verifyWebhook(body, both, "new", now)).toBe(true);
  });

  it.each(["", "t=1800000000", "v1=00", "t=x,v1=00", "t=1800000000,t=1800000001,v1=00"])("rejects malformed header %j", async (header) => {
    expect(await verifyWebhook(body, header, "secret", now)).toBe(false);
  });

  it("fails closed on a NaN clock and refuses an empty secret", async () => {
    const header = await signWebhook(body, "secret", now);
    expect(await verifyWebhook(body, header, "secret", Number.NaN)).toBe(false);
    await expect(signWebhook(body, "", now)).rejects.toThrow(TypeError);
  });
});
