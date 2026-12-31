import { describe, expect, it } from "vitest";
import {
  MAX_X12_BYTES, NotSentError, renderX12Group, SftpEdiTransport,
  type SftpClient, type SftpConnect, type SftpEdiTransportConfig, type SftpEntry,
} from "../src/index.ts";

const KNOWN = `SHA256:${"A".repeat(43)}`;
const FOLDERS = { inbound: "/in", outbound: "/out", archive: "/archive", rejected: "/rejected" };

const encode = (text: string) => new TextEncoder().encode(text);
const entry = (filename: string, byte_length = 1, type: SftpEntry["type"] = "file"): SftpEntry =>
  ({ filename, byte_length, modified_at: "2026-10-15T10:00:00Z", type });

class FakeServer implements SftpClient {
  files = new Map<string, Uint8Array>();
  listing: SftpEntry[] | null = null;
  log: string[] = [];
  written: string[] = [];
  failOn = "";

  private record(op: string, detail: string) {
    this.log.push(`${op} ${detail}`.trim());
    if (op === this.failOn) throw new Error(`${op} failed`);
  }

  async list(directory: string) {
    this.record("list", directory);
    return this.listing ?? [...this.files]
      .filter(([path]) => path.startsWith(`${directory}/`))
      .map(([path, bytes]) => entry(path.slice(directory.length + 1), bytes.length));
  }

  async read(path: string) {
    this.record("read", path);
    return this.files.get(path)!;
  }

  async write(path: string, bytes: Uint8Array) {
    this.record("write", path);
    this.written.push(path);
    this.files.set(path, bytes);
  }

  async exists(path: string) {
    this.record("exists", path);
    return this.files.has(path);
  }

  async rename(from: string, to: string) {
    this.record("rename", `${from} ${to}`);
    if (this.files.has(to)) throw new Error("destination exists");
    this.files.set(to, this.files.get(from)!);
    this.files.delete(from);
  }

  async close() {
    this.record("close", "");
  }

  text(path: string) {
    return new TextDecoder().decode(this.files.get(path));
  }
}

const connector = (server: FakeServer, fingerprint: string | null = KNOWN): SftpConnect => async (connection) => {
  if (fingerprint !== null) connection.verifyHost(fingerprint);
  return server;
};

function transport(connect: SftpConnect, over: Partial<SftpEdiTransportConfig> = {}) {
  return new SftpEdiTransport({
    host: "sftp.example.com",
    username: "edi",
    folders: FOLDERS,
    knownHostFingerprint: KNOWN,
    capabilities: { supportsMultiSt: false, supportedDocuments: ["850"], environment: "sandbox" },
    ...over,
  }, connect);
}

const order = (po = "PO-1", usage: "T" | "P" = "T", st01 = "850", count = 1) => renderX12Group({
  sender_id: "S1000012", receiver_id: "S2000024", isa13: 1, gs06: 1, usage, date: "20261015", time: "1430",
  functional_id: "PO",
  transactions: Array.from({ length: count }, (_, i) => ({ st01, st02: `000${i + 1}`, body: [["BEG", "00", "SA", po]] })),
});

const failure = (promise: Promise<unknown>): Promise<Error> =>
  promise.then(() => { throw new Error("expected a failure"); }, (error: Error) => error);

describe("sending over SFTP", () => {
  it("writes under its own hidden partial name, then renames it into place", async () => {
    const server = new FakeServer();
    await transport(connector(server)).put({ filename: "order.edi", payload: order() });
    const partial = server.written[0]!;
    expect(partial).toMatch(/^\/out\/order\.edi\..+\.partial$/);
    expect(server.log).toEqual([
      "exists /out/order.edi", `write ${partial}`, `rename ${partial} /out/order.edi`, "close",
    ]);
    expect([...server.files.keys()]).toEqual(["/out/order.edi"]);
    expect(server.text("/out/order.edi")).toBe(order());

    const shared = new FakeServer();
    const mailbox = transport(connector(shared));
    const results = await Promise.allSettled(
      ["PO-1", "PO-2"].map((po) => mailbox.put({ filename: "order.edi", payload: order(po) })),
    );
    expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(new Set(shared.written).size).toBe(2);
  });

  it("never overwrites a file already on the server", async () => {
    const server = new FakeServer();
    server.files.set("/out/order.edi", encode("earlier"));
    const error = await failure(transport(connector(server)).put({ filename: "order.edi", payload: order() }));
    expect(error).toBeInstanceOf(NotSentError);
    expect(error.message).toBe("Outbound file 'order.edi' already exists.");
    expect(server.log).toEqual(["exists /out/order.edi", "close"]);
  });

  it("says NotSentError only when the partner certainly has nothing", async () => {
    const send = (connect: SftpConnect) => failure(transport(connect).put({ filename: "order.edi", payload: order() }));
    expect(await send(async () => { throw new Error("refused"); })).toBeInstanceOf(NotSentError);
    for (const failOn of ["exists", "write", "rename"]) {
      const server = new FakeServer();
      server.failOn = failOn;
      const error = await send(connector(server));
      expect(error.message).toBe(`${failOn} failed`);
      expect(error instanceof NotSentError).toBe(failOn !== "rename");
    }
  });

  it("counts a delivered file as sent even if the connection fails to close", async () => {
    const server = new FakeServer();
    server.failOn = "close";
    await expect(transport(connector(server)).put({ filename: "order.edi", payload: order() })).resolves.toMatchObject({ filename: "order.edi" });
  });

  it("leaves nothing visible when told to stop before the rename", async () => {
    for (const [allowed, ops] of [[0, ["close"]], [1, ["exists", "write", "close"]]] as const) {
      const server = new FakeServer();
      let asked = 0;
      const mayGo = () => asked++ < allowed;
      const error = await failure(transport(connector(server)).put({ filename: "order.edi", payload: order(), mayGo }));
      expect(error).toBeInstanceOf(NotSentError);
      expect(server.log.map((line) => line.split(" ")[0])).toEqual(ops);
      expect(server.files.has("/out/order.edi")).toBe(false);
    }
  });

  it("refuses a payload the partner settings do not allow, before connecting", async () => {
    let connected = 0;
    const mailbox = transport(async () => { connected += 1; return new FakeServer(); });
    const refusals: [string, RegExp][] = [
      [order("PO-1", "P"), /ISA15/],
      [order("PO-1", "T", "810"), /does not carry 810/],
      [order("PO-1", "T", "850", 2), /one transaction/],
      ["not EDI", /Invalid X12/],
    ];
    for (const [payload, why] of refusals) await expect(mailbox.put({ filename: "a.edi", payload })).rejects.toThrow(why);
    expect(connected).toBe(0);
  });
});

describe("the SFTP session", () => {
  it("connects to the partner's own port", async () => {
    const ports: number[] = [];
    const connect: SftpConnect = (connection) => (ports.push(connection.port), connector(new FakeServer())(connection));
    await transport(connect, { port: 2222 }).list();
    await transport(connect).list();
    expect(ports).toEqual([2222, 22]);
  });

  it("touches no file unless the host key is verified, and always closes", async () => {
    for (const fingerprint of [`SHA256:${"B".repeat(43)}`, null]) {
      const server = new FakeServer();
      const mailbox = transport(connector(server, fingerprint));
      await expect(mailbox.list()).rejects.toThrow(/fingerprint/);
      await expect(mailbox.put({ filename: "order.edi", payload: order() })).rejects.toThrow(NotSentError);
      expect(server.log).toEqual(["close", "close"]);
    }
    const failing = new FakeServer();
    failing.failOn = "list";
    await expect(transport(connector(failing)).list()).rejects.toThrow("list failed");
    expect(failing.log).toEqual(["list /in", "close"]);
  });
});

describe("collecting over SFTP", () => {
  it("lists only collectable files and reports the ones it cannot use", async () => {
    const server = new FakeServer();
    server.listing = [
      entry("good.edi"), entry(".hidden"), entry("half.partial"), entry("folder", 0, "directory"),
      entry("facture_décembre.edi"), entry("bad\\name.edi"), entry(`${"x".repeat(201)}.edi`),
    ];
    const skipped: string[] = [];
    const files = await transport(connector(server)).list((name) => skipped.push(name));
    expect(files.map((file) => file.id)).toEqual(["in:good.edi"]);
    expect(skipped).toEqual(["facture_décembre.edi", "bad\\name.edi", `${"x".repeat(201)}.edi`]);
  });

  it("returns the exact bytes and refuses an oversized file, however the server lists it", async () => {
    const server = new FakeServer();
    server.files.set("/in/a.edi", Uint8Array.from([0, 1, 255, 10]));
    server.files.set("/in/big.edi", new Uint8Array(MAX_X12_BYTES + 1));
    const mailbox = transport(connector(server));
    expect([...await mailbox.get("in:a.edi")]).toEqual([0, 1, 255, 10]);
    server.log = [];
    await expect(mailbox.get("in:big.edi")).rejects.toThrow(/exceeds/);
    expect(server.log).toEqual(["list /in", "close"]);
    server.listing = [entry("big.edi", 10)];
    await expect(mailbox.get("in:big.edi")).rejects.toThrow(/exceeds/);
  });

  it("refuses path-like names in every direction", async () => {
    const server = new FakeServer();
    const mailbox = transport(connector(server));
    for (const name of ["../evil.edi", "a/b.edi", "a\\b.edi", ".hidden", "x.partial"]) {
      await expect(mailbox.get(`in:${name}`)).rejects.toThrow(/Unsafe/);
      await expect(mailbox.settle(`in:${name}`, { outcome: "accepted" })).rejects.toThrow(/Unsafe/);
      await expect(mailbox.put({ filename: name, payload: order() })).rejects.toThrow(/Unsafe/);
    }
    expect(server.log).toEqual([]);
  });

  it("settles into archive or rejected without overwriting", async () => {
    const server = new FakeServer();
    for (const name of ["a.edi", "b.edi"]) server.files.set(`/in/${name}`, encode(`new ${name}`));
    server.files.set("/archive/a.edi", encode("old"));
    server.files.set("/archive/a.edi.1", encode("older"));
    const mailbox = transport(connector(server));
    await mailbox.settle("in:a.edi", { outcome: "accepted" });
    await mailbox.settle("in:b.edi", { outcome: "rejected" });
    expect(server.text("/archive/a.edi")).toBe("old");
    expect(server.text("/archive/a.edi.1")).toBe("older");
    expect(server.text("/archive/a.edi.2")).toBe("new a.edi");
    expect(server.text("/rejected/b.edi")).toBe("new b.edi");
    await expect(mailbox.settle("in:a.edi", { outcome: "accepted" })).rejects.toThrow(/already settled/);

    // A partner with no rejected folder gets it in the archive.
    const { rejected: _, ...folders } = FOLDERS;
    server.files.set("/in/c.edi", encode("new c.edi"));
    await transport(connector(server), { folders }).settle("in:c.edi", { outcome: "rejected" });
    expect(server.text("/archive/c.edi")).toBe("new c.edi");
  });

  it("refuses bad configuration", () => {
    const bad: [Partial<SftpEdiTransportConfig>, RegExp][] = [
      [{ host: " " }, /host/],
      [{ username: "" }, /username/],
      [{ port: 65536 }, /port/],
      [{ knownHostFingerprint: `MD5:${"A".repeat(43)}` }, /fingerprint/],
      [{ folders: { ...FOLDERS, inbound: "" } }, /non-empty/],
      [{ folders: { ...FOLDERS, archive: "/in/" } }, /differ/],
      [{ folders: { ...FOLDERS, archive: "/a/../in" } }, /must not contain/],
      [{ filenamePrefix: "../" }, /filenamePrefix/],
    ];
    for (const [over, why] of bad) expect(() => transport(connector(new FakeServer()), over)).toThrow(why);
  });
});
