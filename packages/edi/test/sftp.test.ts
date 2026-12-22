import { describe, expect, it } from "vitest";
import { MAX_X12_BYTES, renderX12, renderX12Group } from "../src/x12.ts";
import {
  SftpEdiTransport,
  type SftpClient,
  type SftpConnect,
  type SftpConnection,
  type SftpEdiTransportConfig,
  type SftpEntry,
  type SftpFolders,
} from "../src/transports/sftp.ts";
import { type EdiTransportCapabilities, NotSentError } from "../src/transports/types.ts";

const KNOWN = `SHA256:${"A".repeat(43)}`;
const WRONG = `SHA256:${"B".repeat(43)}`;
const FIXED_NOW = new Date("2026-10-15T14:30:00Z");
const FOLDERS: SftpFolders = { inbound: "/inbound", outbound: "/outbound", archive: "/archive", rejected: "/rejected" };
const SANDBOX: EdiTransportCapabilities = {
  supportsMultiSt: false,
  supportedDocuments: ["850", "855", "856", "810", "997"],
  environment: "sandbox",
};

interface Node {
  type: "file" | "directory" | "other";
  bytes?: Uint8Array;
  modified_at: string;
}

const encode = (value: string | Uint8Array): Uint8Array =>
  typeof value === "string" ? new TextEncoder().encode(value) : new Uint8Array(value);

class FakeSftpClient implements SftpClient {
  readonly nodes = new Map<string, Node>();
  readonly log: string[] = [];
  readonly written: string[] = [];
  readonly listings = new Map<string, SftpEntry[]>();
  closed = 0;
  failClose = false;
  failOn: string | null = null;

  private record(op: string): void {
    this.log.push(op);
    if (this.failOn && op.startsWith(this.failOn)) throw new Error(`fake ${op} failed`);
  }

  addFile(path: string, bytes: string | Uint8Array, modified_at = "2026-10-15T10:00:00Z"): void {
    this.nodes.set(path, { type: "file", bytes: encode(bytes), modified_at });
  }

  addNode(path: string, node: Node): void {
    this.nodes.set(path, node);
  }

  async list(directory: string): Promise<SftpEntry[]> {
    this.record(`list ${directory}`);
    const preset = this.listings.get(directory);
    if (preset) return preset.map((entry) => ({ ...entry }));
    const prefix = `${directory.replace(/\/+$/, "")}/`;
    const entries: SftpEntry[] = [];
    for (const [path, node] of this.nodes) {
      if (!path.startsWith(prefix)) continue;
      const rest = path.slice(prefix.length);
      if (!rest || rest.includes("/")) continue;
      entries.push({ filename: rest, byte_length: node.bytes?.length ?? 0, modified_at: node.modified_at, type: node.type });
    }
    return entries;
  }

  async read(path: string): Promise<Uint8Array> {
    this.record(`read ${path}`);
    const node = this.nodes.get(path);
    if (!node || node.type !== "file" || !node.bytes) throw new Error(`No such file: ${path}`);
    return new Uint8Array(node.bytes);
  }

  async write(path: string, bytes: Uint8Array): Promise<void> {
    this.record(`write ${path} ${bytes.length}`);
    this.written.push(path);
    this.nodes.set(path, { type: "file", bytes: new Uint8Array(bytes), modified_at: FIXED_NOW.toISOString() });
  }

  async exists(path: string): Promise<boolean> {
    this.record(`exists ${path}`);
    return this.nodes.has(path);
  }

  async rename(from: string, to: string): Promise<void> {
    this.record(`rename ${from} ${to}`);
    const node = this.nodes.get(from);
    if (!node) throw new Error(`No such file: ${from}`);
    if (this.nodes.has(to)) throw new Error(`Destination exists: ${to}`);
    this.nodes.delete(from);
    this.nodes.set(to, node);
  }

  async close(): Promise<void> {
    this.log.push("close");
    this.closed += 1;
    if (this.failClose) throw new Error("close failed");
  }
}

function verifyingConnector(client: FakeSftpClient, fingerprint = KNOWN, seen: SftpConnection[] = []): SftpConnect {
  return async (connection) => {
    seen.push(connection);
    connection.verifyHost(fingerprint);
    return client;
  };
}

function unverifiedConnector(client: FakeSftpClient, seen: SftpConnection[] = []): SftpConnect {
  return async (connection) => {
    seen.push(connection);
    return client;
  };
}

function makeTransport(connect: SftpConnect, overrides: Partial<SftpEdiTransportConfig> = {}): SftpEdiTransport {
  return new SftpEdiTransport({
    host: "sftp.example.com",
    username: "edi",
    folders: FOLDERS,
    knownHostFingerprint: KNOWN,
    capabilities: SANDBOX,
    now: () => FIXED_NOW,
    ...overrides,
  }, connect);
}

function payload(options: {
  usage?: "P" | "T";
  st01?: string;
  functional_id?: string;
  transactions?: { st01: string; st02: string; body: string[][] }[];
} = {}): string {
  const usage: "P" | "T" = options.usage ?? "T";
  const envelope = {
    sender_id: "S1000012",
    receiver_id: "S2000024",
    isa13: 1,
    gs06: 1,
    usage,
    date: "20261015",
    time: "1430",
    functional_id: options.functional_id ?? "PO",
  };
  const transactions = options.transactions ?? [{
    st01: options.st01 ?? "850",
    st02: "0001",
    body: [["BEG", "00", "SA", "PO-1", "20261015"]],
  }];
  return transactions.length === 1
    ? renderX12({ ...envelope, transaction: transactions[0]! })
    : renderX12Group({ ...envelope, transactions });
}

describe("SftpEdiTransport constructor", () => {
  it("applies defaults and passes host, port and username to the connector without credentials", async () => {
    const fake = new FakeSftpClient();
    const seen: SftpConnection[] = [];
    const transport = makeTransport(verifyingConnector(fake, KNOWN, seen));
    expect(transport.name).toBe("sftp");
    expect(transport.capabilities).toBe(SANDBOX);
    expect(await transport.list()).toEqual([]);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.host).toBe("sftp.example.com");
    expect(seen[0]!.port).toBe(22);
    expect(seen[0]!.username).toBe("edi");
    expect(seen[0]!.verifyHost(KNOWN)).toBe(true);
    expect(fake.closed).toBe(1);

    const custom = new FakeSftpClient();
    const customSeen: SftpConnection[] = [];
    const customTransport = makeTransport(verifyingConnector(custom, KNOWN, customSeen), { port: 2222, name: "partner-sftp" });
    expect(customTransport.name).toBe("partner-sftp");
    await customTransport.list();
    expect(customSeen[0]!.port).toBe(2222);
  });

  it("accepts a fingerprint with or without trailing padding", async () => {
    const fake = new FakeSftpClient();
    const transport = makeTransport(verifyingConnector(fake, `${KNOWN}=`));
    expect(await transport.list()).toEqual([]);
    expect(fake.closed).toBe(1);
  });

  it("rejects invalid configuration before connecting", () => {
    const fake = new FakeSftpClient();
    const connect = verifyingConnector(fake);
    expect(() => makeTransport(connect, { host: "" })).toThrow(/host/);
    expect(() => makeTransport(connect, { host: "   " })).toThrow(/host/);
    expect(() => makeTransport(connect, { username: "" })).toThrow(/username/);
    expect(() => makeTransport(connect, { username: "  " })).toThrow(/username/);
    for (const port of [0, 65536, 22.5, Number.NaN]) {
      expect(() => makeTransport(connect, { port })).toThrow(/port/);
    }
    for (const fingerprint of [
      `SHA256:${"A".repeat(42)}`,
      `SHA256:${"A".repeat(44)}`,
      `SHA256:${"A".repeat(43)}==`,
      `MD5:${"A".repeat(43)}`,
      `SHA256:${"A".repeat(42)}!`,
    ]) {
      expect(() => makeTransport(connect, { knownHostFingerprint: fingerprint })).toThrow(/fingerprint/);
    }
    expect(() => makeTransport(connect, { folders: { ...FOLDERS, inbound: "" } })).toThrow(/non-empty/);
    expect(() => makeTransport(connect, { folders: { ...FOLDERS, outbound: "out\n" } })).toThrow(/control/);
    expect(() => makeTransport(connect, { folders: { ...FOLDERS, archive: "/a/../b" } })).toThrow(/\.\./);
    for (const archive of ["/in/.", "//in", "./in", "\\..\\in"]) {
      expect(() => makeTransport(connect, { folders: { ...FOLDERS, archive } })).toThrow(/must not contain/);
    }
    expect(() => makeTransport(connect, { folders: { inbound: "/in", outbound: "/in/", archive: "/arc" } })).toThrow(/differ/);
    expect(() => makeTransport(connect, { folders: { inbound: "/in", outbound: "/out", archive: "/arc", rejected: "/arc/" } })).toThrow(/differ/);
    expect(() => makeTransport(connect, { filenamePrefix: ".prefix" })).toThrow(/filenamePrefix/);
    expect(() => makeTransport(connect, { filenamePrefix: "a/b" })).toThrow(/filenamePrefix/);
    expect(() => makeTransport(connect, { filenamePrefix: "a b" })).toThrow(/filenamePrefix/);
    expect(fake.log).toEqual([]);
  });
});

describe("SftpEdiTransport list", () => {
  it("lists inbound files only, skips unsafe names, partials and non-files, and sorts by time then code unit", async () => {
    const fake = new FakeSftpClient();
    fake.listings.set("/inbound", [
      { filename: "a.edi", byte_length: 20, modified_at: "2026-10-15T10:00:00Z", type: "file" },
      { filename: "B.edi", byte_length: 10, modified_at: "2026-10-15T10:00:00Z", type: "file" },
      { filename: "space name.edi", byte_length: 5, modified_at: "2026-10-15T10:00:00Z", type: "file" },
      { filename: "early.edi", byte_length: 30, modified_at: "2026-10-15T09:00:00Z", type: "file" },
      { filename: ".hidden.edi", byte_length: 1, modified_at: "2026-10-15T08:00:00Z", type: "file" },
      { filename: "half.partial", byte_length: 1, modified_at: "2026-10-15T08:00:00Z", type: "file" },
      { filename: "folder", byte_length: 0, modified_at: "2026-10-15T08:00:00Z", type: "directory" },
      { filename: "pipe", byte_length: 0, modified_at: "2026-10-15T08:00:00Z", type: "other" },
      { filename: "bad/name.edi", byte_length: 1, modified_at: "2026-10-15T08:00:00Z", type: "file" },
      { filename: "bad\\name.edi", byte_length: 1, modified_at: "2026-10-15T08:00:00Z", type: "file" },
    ]);
    const transport = makeTransport(verifyingConnector(fake));
    const objects = await transport.list();
    expect(objects).toEqual([
      { id: "in:early.edi", filename: "early.edi", byte_length: 30, received_at: "2026-10-15T09:00:00Z", direction: "inbound" },
      { id: "in:B.edi", filename: "B.edi", byte_length: 10, received_at: "2026-10-15T10:00:00Z", direction: "inbound" },
      { id: "in:a.edi", filename: "a.edi", byte_length: 20, received_at: "2026-10-15T10:00:00Z", direction: "inbound" },
      { id: "in:space name.edi", filename: "space name.edi", byte_length: 5, received_at: "2026-10-15T10:00:00Z", direction: "inbound" },
    ]);
    for (const object of objects) expect("document_type" in object).toBe(false);
    expect(fake.log).toEqual(["list /inbound", "close"]);
    expect(fake.closed).toBe(1);
  });
});

describe("SftpEdiTransport put and get", () => {
  it("writes a .partial then renames it into place, returning the accepted result", async () => {
    const fake = new FakeSftpClient();
    const seen: SftpConnection[] = [];
    const transport = makeTransport(verifyingConnector(fake, KNOWN, seen), { filenamePrefix: "edi-" });
    const body = payload();
    const result = await transport.put({ filename: "order.edi", payload: body });
    const bytes = encode(body);
    const partial = fake.written[0]!;
    expect(result).toEqual({
      id: "out:edi-order.edi",
      filename: "edi-order.edi",
      byte_length: bytes.length,
      accepted_at: FIXED_NOW.toISOString(),
    });
    expect(fake.log).toEqual([
      "exists /outbound/edi-order.edi",
      `write ${partial} ${bytes.length}`,
      `rename ${partial} /outbound/edi-order.edi`,
      "close",
    ]);
    expect(partial).toMatch(/^\/outbound\/edi-order\.edi\.[0-9a-f-]{36}\.partial$/);
    expect(fake.nodes.has(partial)).toBe(false);
    expect(Array.from(fake.nodes.get("/outbound/edi-order.edi")?.bytes ?? [])).toEqual(Array.from(bytes));
    expect(seen).toHaveLength(1);
    expect(fake.closed).toBe(1);
  });

  it("gives each send its own temporary file, so two at once cannot mix contents", async () => {
    const fake = new FakeSftpClient();
    const transport = makeTransport(verifyingConnector(fake));
    const payloads = ["PO-1", "PO-2"].map((po) => payload({ transactions: [{ st01: "850", st02: "0001", body: [["BEG", "00", "SA", po, "20261015"]] }] }));
    const results = await Promise.allSettled(payloads.map((text) => transport.put({ filename: "order.edi", payload: text })));
    expect(new Set(fake.written).size).toBe(2);
    const winner = results.findIndex((result) => result.status === "fulfilled");
    expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(fake.nodes.get("/outbound/order.edi")!.bytes).toEqual(encode(payloads[winner]!));
  });

  it("does not add the prefix twice when the filename already has it", async () => {
    const fake = new FakeSftpClient();
    const transport = makeTransport(verifyingConnector(fake), { filenamePrefix: "edi-" });
    const result = await transport.put({ filename: "edi-order.edi", payload: payload() });
    expect(result.id).toBe("out:edi-order.edi");
    expect(result.filename).toBe("edi-order.edi");
    expect(fake.log).toContain(`rename ${fake.written[0]} /outbound/edi-order.edi`);
  });

  it("refuses to overwrite an existing outbound file and leaves it untouched", async () => {
    const fake = new FakeSftpClient();
    fake.addFile("/outbound/order.edi", "existing");
    const transport = makeTransport(verifyingConnector(fake));
    await expect(transport.put({ filename: "order.edi", payload: payload() })).rejects.toThrow(/already exists/);
    expect(fake.log).toEqual(["exists /outbound/order.edi", "close"]);
    expect(new TextDecoder().decode(fake.nodes.get("/outbound/order.edi")?.bytes)).toBe("existing");
    expect(fake.closed).toBe(1);
  });

  it("reads exact inbound bytes and rejects unknown, oversized or unsafe ids", async () => {
    const fake = new FakeSftpClient();
    const raw = Uint8Array.from([0, 1, 255, 42, 10]);
    fake.addFile("/inbound/invoice.edi", raw);
    const seen: SftpConnection[] = [];
    const transport = makeTransport(verifyingConnector(fake, KNOWN, seen));
    const got = await transport.get("in:invoice.edi");
    expect(Array.from(got)).toEqual(Array.from(raw));
    expect(got).not.toBe(raw);
    expect(fake.log).toEqual(["list /inbound", "read /inbound/invoice.edi", "close"]);
    expect(fake.closed).toBe(1);

    const big = new FakeSftpClient();
    big.addFile("/inbound/big.edi", new Uint8Array(MAX_X12_BYTES + 1));
    const bigSeen: SftpConnection[] = [];
    const bigTransport = makeTransport(verifyingConnector(big, KNOWN, bigSeen));
    await expect(bigTransport.get("in:big.edi")).rejects.toThrow(/exceeds/);
    expect(big.closed).toBe(1);
    expect(bigSeen).toHaveLength(1);

    const badSeen: SftpConnection[] = [];
    const badTransport = makeTransport(verifyingConnector(new FakeSftpClient(), KNOWN, badSeen));
    for (const id of ["out:order.edi", "in:", "in:../evil.edi", "in:a/b.edi", "in:.hidden", "in:x.partial", `in:${"x".repeat(201)}`]) {
      await expect(badTransport.get(id)).rejects.toThrow(/inbound|Unsafe/);
      await expect(badTransport.settle(id, { outcome: "accepted" })).rejects.toThrow(/inbound|Unsafe/);
    }
    expect(badSeen).toEqual([]);
  });

  it("fails on an invalid clock before anything is delivered", async () => {
    const fake = new FakeSftpClient();
    const transport = makeTransport(verifyingConnector(fake), { now: () => new Date(NaN) });
    await expect(transport.put({ filename: "po.edi", payload: payload() })).rejects.toThrow(/valid Date/);
    expect(fake.log).toEqual([]);
  });

  it("refuses unsafe put filenames before connecting", async () => {
    const fake = new FakeSftpClient();
    const seen: SftpConnection[] = [];
    const transport = makeTransport(verifyingConnector(fake, KNOWN, seen));
    for (const filename of ["", ".", "..", "../evil.edi", "a/b.edi", "a\\b.edi", ".hidden.edi", "x.partial", "x".repeat(201)]) {
      await expect(transport.put({ filename, payload: payload() })).rejects.toThrow(/Unsafe/);
    }
    expect(seen).toEqual([]);
    expect(fake.log).toEqual([]);

    const longest = `${"x".repeat(196)}.edi`;
    expect(longest).toHaveLength(200);
    const result = await transport.put({ filename: longest, payload: payload() });
    expect(result.filename).toBe(longest);
    expect(seen).toHaveLength(1);
  });
});

describe("SftpEdiTransport outbound capability checks", () => {
  it("refuses ISA15, multi-ST and unsupported-document payloads with no connection made", async () => {
    const fake = new FakeSftpClient();
    const seen: SftpConnection[] = [];
    const transport = makeTransport(verifyingConnector(fake, KNOWN, seen));
    await expect(transport.put({ filename: "a.edi", payload: payload({ usage: "P" }) })).rejects.toThrow(/ISA15/);
    await expect(transport.put({
      filename: "a.edi",
      payload: payload({
        transactions: [
          { st01: "850", st02: "0001", body: [["BEG", "00", "SA", "PO-1", "20261015"]] },
          { st01: "850", st02: "0002", body: [["BEG", "00", "SA", "PO-2", "20261015"]] },
        ],
      }),
    })).rejects.toThrow(/one transaction/);
    await expect(transport.put({ filename: "a.edi", payload: payload({ st01: "999", functional_id: "XX" }) }))
      .rejects.toThrow(/does not carry 999/);
    expect(seen).toEqual([]);
    expect(fake.log).toEqual([]);

    const multiFake = new FakeSftpClient();
    const multiTransport = makeTransport(verifyingConnector(multiFake), {
      capabilities: { ...SANDBOX, supportsMultiSt: true },
    });
    await multiTransport.put({
      filename: "multi.edi",
      payload: payload({
        transactions: [
          { st01: "850", st02: "0001", body: [["BEG", "00", "SA", "PO-1", "20261015"]] },
          { st01: "850", st02: "0002", body: [["BEG", "00", "SA", "PO-2", "20261015"]] },
        ],
      }),
    });
    expect(multiFake.nodes.has("/outbound/multi.edi")).toBe(true);
  });
});

describe("SftpEdiTransport host verification and session closing", () => {
  it("closes the session and throws before any file operation when verifyHost was never called", async () => {
    const fake = new FakeSftpClient();
    const seen: SftpConnection[] = [];
    const transport = makeTransport(unverifiedConnector(fake, seen));
    await expect(transport.put({ filename: "order.edi", payload: payload() })).rejects.toThrow(/did not verify/);
    expect(seen).toHaveLength(1);
    expect(fake.log).toEqual(["close"]);
    expect(fake.closed).toBe(1);
  });

  it("closes the session and throws before any file operation when verifyHost returned false", async () => {
    const fake = new FakeSftpClient();
    const seen: SftpConnection[] = [];
    const transport = makeTransport(verifyingConnector(fake, WRONG, seen));
    await expect(transport.list()).rejects.toThrow(/fingerprint/);
    expect(seen).toHaveLength(1);
    expect(fake.log).toEqual(["close"]);
    expect(fake.closed).toBe(1);
  });

  it("closes the session after errors and lets a close failure mask neither result nor error", async () => {
    const failing = new FakeSftpClient();
    failing.addFile("/inbound/doc.edi", "abc");
    failing.failOn = "read";
    const failingTransport = makeTransport(verifyingConnector(failing));
    await expect(failingTransport.get("in:doc.edi")).rejects.toThrow(/read \/inbound\/doc.edi failed/);
    expect(failing.log).toEqual(["list /inbound", "read /inbound/doc.edi", "close"]);
    expect(failing.closed).toBe(1);

    const successful = new FakeSftpClient();
    successful.failClose = true;
    const successTransport = makeTransport(verifyingConnector(successful));
    const result = await successTransport.put({ filename: "order.edi", payload: payload() });
    expect(result.id).toBe("out:order.edi");
    expect(successful.closed).toBe(1);

    const failingWrite = new FakeSftpClient();
    failingWrite.failOn = "write";
    failingWrite.failClose = true;
    const writeTransport = makeTransport(verifyingConnector(failingWrite));
    await expect(writeTransport.put({ filename: "order.edi", payload: payload() })).rejects.toThrow(/write .* failed/);
    expect(failingWrite.closed).toBe(1);
  });
});

describe("SftpEdiTransport settle", () => {
  it("moves accepted files to archive, ignores note, and refuses a second settle", async () => {
    const fake = new FakeSftpClient();
    fake.addFile("/inbound/doc.edi", "abc");
    const transport = makeTransport(verifyingConnector(fake));
    await transport.settle("in:doc.edi", { outcome: "accepted", note: "stored in books" });
    expect(fake.nodes.has("/inbound/doc.edi")).toBe(false);
    expect(new TextDecoder().decode(fake.nodes.get("/archive/doc.edi")?.bytes)).toBe("abc");
    expect(fake.log).toEqual([
      "exists /inbound/doc.edi",
      "exists /archive/doc.edi",
      "rename /inbound/doc.edi /archive/doc.edi",
      "close",
    ]);
    expect(fake.closed).toBe(1);

    await expect(transport.settle("in:doc.edi", { outcome: "archived" })).rejects.toThrow(/already settled or unknown/);
    expect(fake.closed).toBe(2);
    expect(fake.log.at(-1)).toBe("close");
  });

  it("moves rejected files to rejected, falling back to archive when rejected is not configured", async () => {
    const fake = new FakeSftpClient();
    fake.addFile("/inbound/bad.edi", "xyz");
    const transport = makeTransport(verifyingConnector(fake));
    await transport.settle("in:bad.edi", { outcome: "rejected" });
    expect(fake.nodes.has("/rejected/bad.edi")).toBe(true);
    expect(fake.nodes.has("/archive/bad.edi")).toBe(false);

    const fallbackFake = new FakeSftpClient();
    fallbackFake.addFile("/inbound/bad.edi", "xyz");
    const fallback = makeTransport(verifyingConnector(fallbackFake), {
      folders: { inbound: "/inbound", outbound: "/outbound", archive: "/archive" },
    });
    await fallback.settle("in:bad.edi", { outcome: "rejected" });
    expect(fallbackFake.nodes.has("/archive/bad.edi")).toBe(true);
  });

  it("suffixes archive collisions .1 through .99 without overwriting", async () => {
    const fake = new FakeSftpClient();
    fake.addFile("/inbound/doc.edi", "new");
    fake.addFile("/archive/doc.edi", "old");
    fake.addFile("/archive/doc.edi.1", "old1");
    fake.addFile("/archive/doc.edi.2", "old2");
    const transport = makeTransport(verifyingConnector(fake));
    await transport.settle("in:doc.edi", { outcome: "accepted" });
    expect(fake.nodes.has("/inbound/doc.edi")).toBe(false);
    expect(new TextDecoder().decode(fake.nodes.get("/archive/doc.edi")?.bytes)).toBe("old");
    expect(new TextDecoder().decode(fake.nodes.get("/archive/doc.edi.3")?.bytes)).toBe("new");
    expect(fake.log).toContain("rename /inbound/doc.edi /archive/doc.edi.3");

    const full = new FakeSftpClient();
    full.addFile("/inbound/doc.edi", "new");
    full.addFile("/archive/doc.edi", "base");
    for (let index = 1; index <= 99; index += 1) full.addFile(`/archive/doc.edi.${index}`, "taken");
    const fullTransport = makeTransport(verifyingConnector(full));
    await expect(fullTransport.settle("in:doc.edi", { outcome: "accepted" })).rejects.toThrow(/No free/);
    expect(full.nodes.has("/inbound/doc.edi")).toBe(true);
    expect(full.closed).toBe(1);
  });
});

const thrown = (promise: Promise<unknown>): Promise<Error> =>
  promise.then(() => { throw new Error("expected a failure"); }, (error: Error) => error);

describe("SftpEdiTransport put says whether the partner can have the file", () => {
  const send = (connect: SftpConnect, mayGo?: () => boolean) =>
    thrown(makeTransport(connect).put({ filename: "order.edi", payload: payload(), ...(mayGo ? { mayGo } : {}) }));

  it("is NotSentError, with the original message, for every failure before the rename", async () => {
    const refused = await send(async () => { throw new Error("connection refused"); });
    expect(refused).toBeInstanceOf(NotSentError);
    expect(refused.message).toBe("connection refused");

    for (const connect of [verifyingConnector(new FakeSftpClient(), WRONG), unverifiedConnector(new FakeSftpClient())]) {
      expect(await send(connect)).toBeInstanceOf(NotSentError);
    }
    for (const failOn of ["exists", "write"]) {
      const fake = new FakeSftpClient();
      fake.failOn = failOn;
      fake.failClose = true;
      const error = await send(verifyingConnector(fake));
      expect(error).toBeInstanceOf(NotSentError);
      expect(error.message).toMatch(new RegExp(`fake ${failOn} .* failed`));
    }
    const taken = new FakeSftpClient();
    taken.addFile("/outbound/order.edi", "existing");
    const exists = await send(verifyingConnector(taken));
    expect(exists).toBeInstanceOf(NotSentError);
    expect(exists.message).toBe("Outbound file 'order.edi' already exists.");
  });

  it("stays an ordinary error when the rename fails, since it may have happened", async () => {
    const fake = new FakeSftpClient();
    fake.failOn = "rename";
    const error = await send(verifyingConnector(fake), () => true);
    expect(error).not.toBeInstanceOf(NotSentError);
    expect(error.message).toMatch(/fake rename .* failed/);
  });

  it("stops before any file operation when mayGo says no", async () => {
    const fake = new FakeSftpClient();
    const error = await send(verifyingConnector(fake), () => false);
    expect(error).toBeInstanceOf(NotSentError);
    expect(error.message).toBe("The send was stopped before the partner could see the file.");
    expect(fake.log).toEqual(["close"]);
  });

  it("asks mayGo again before the rename, and leaves the file unseen when it says no", async () => {
    const fake = new FakeSftpClient();
    const seen: string[][] = [];
    const error = await send(verifyingConnector(fake), () => seen.push([...fake.log]) === 1);
    expect(error).toBeInstanceOf(NotSentError);
    expect(seen.map((log) => log.map((op) => op.split(" ")[0]))).toEqual([[], ["exists", "write"]]);
    expect(fake.log.some((op) => op.startsWith("rename"))).toBe(false);
    expect(fake.nodes.has("/outbound/order.edi")).toBe(false);
  });
});

describe("SftpEdiTransport files it cannot collect", () => {
  const file = (filename: string, type: SftpEntry["type"] = "file"): SftpEntry =>
    ({ filename, byte_length: 1, modified_at: "2026-10-15T10:00:00Z", type });

  it("reports unusable names with a reason, and stays silent about hidden or unfinished files", async () => {
    const fake = new FakeSftpClient();
    const unusable = ["facture_décembre.edi", "bad\\name.edi", "bad/name.edi", "tab\there.edi", `${"x".repeat(201)}.edi`];
    fake.listings.set("/inbound", [
      ...unusable.map((name) => file(name)),
      ...["good.edi", ".hidden", ".caché", "half.partial", "décembre.partial"].map((name) => file(name)),
      file("dossié", "directory"),
      file("pipé", "other"),
    ]);
    const skipped: [string, string][] = [];
    const objects = await makeTransport(verifyingConnector(fake)).list((name, reason) => skipped.push([name, reason]));
    expect(objects.map((object) => object.filename)).toEqual(["good.edi"]);
    expect(skipped.map(([name]) => name)).toEqual(unusable);
    for (const [, reason] of skipped) expect(reason).toMatch(/^Its name .* Ask the partner/);
    expect(skipped.at(-1)![1]).toMatch(/longer than 200/);
  });

  it("refuses an oversized file without reading it, and still checks what it did read", async () => {
    const big = new FakeSftpClient();
    big.addFile("/inbound/big.edi", new Uint8Array(MAX_X12_BYTES + 1));
    await expect(makeTransport(verifyingConnector(big)).get("in:big.edi")).rejects.toThrow(/exceeds/);
    expect(big.log).toEqual(["list /inbound", "close"]);

    const lying = new FakeSftpClient();
    lying.addFile("/inbound/big.edi", new Uint8Array(MAX_X12_BYTES + 1));
    lying.listings.set("/inbound", [file("big.edi")]);
    await expect(makeTransport(verifyingConnector(lying)).get("in:big.edi")).rejects.toThrow(/exceeds/);
    expect(lying.log).toEqual(["list /inbound", "read /inbound/big.edi", "close"]);
  });
});
