import { gunzipSync } from "node:zlib";
import { type Backup, exportBackup } from "../../src/backup.ts";
import type { TenantContext } from "../../src/context.ts";

/** A backup read to its end: the gzipped file, in one piece, and the text it unpacks to. */
export async function takeBackup(ctx: TenantContext, make: (ctx: TenantContext) => Promise<Backup> = exportBackup) {
  const { filename, sha256, byte_length, stream } = await make(ctx);
  const file = new Uint8Array(await new Response(stream()).arrayBuffer());
  return { filename, sha256, byte_length, file, chunks: [file], text: gunzipSync(file).toString("utf8") };
}
