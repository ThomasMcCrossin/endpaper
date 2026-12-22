// Telling BorealBooks that a day was filed. The notice carries no amounts; the receiver pulls the journal.
import type { JournalNotice } from "@endpaper/admin";
import { type JournalFiledWebhook, type PostingBatch, signWebhook, WEBHOOK_SIGNATURE_HEADER } from "@endpaper/contracts";
import { z } from "zod";
import { nowIso, type TenantContext } from "../context.ts";
import { deleteSetting, readSetting, writeSetting } from "../db/store.ts";
import { invalid, parseInput } from "../edi/partners.ts";
import { AppError, notFound } from "../errors.ts";
import { deleteCredential, hasCredential, readCredential, sealCredential } from "../vault.ts";
import { readFiled } from "./filing.ts";

const KEY = "books.webhook";
const TIMEOUT_MS = 10_000;

const webhookSchema = z.object({
  url: z.string({ error: "Enter the address, or leave it blank." }).trim().max(2000, "This address is too long."),
  secret: z.string({ error: "Enter the signing secret." }).trim().default(""),
});

export function webhookUrl(ctx: TenantContext): string | null {
  return readSetting<{ url: string }>(ctx.sql, KEY)?.url ?? null;
}

function secureUrl(value: string): URL {
  const url = URL.canParse(value) ? new URL(value) : null;
  if (!url || url.protocol !== "https:" || url.username || url.password || value.includes("#")) {
    throw invalid("url", "Enter a web address that starts with https://, with no user name, password or # in it.");
  }
  return url;
}

export async function saveWebhook(ctx: TenantContext, input: unknown): Promise<void> {
  const { url: typed, secret } = parseInput(webhookSchema, input);
  if (!typed) {
    ctx.sql.tx(() => {
      deleteSetting(ctx.sql, KEY);
      deleteCredential(ctx, KEY);
    });
    return;
  }
  const url = secureUrl(typed);
  let store: (() => void) | null = null;
  if (secret) {
    if (!/^[^\u0000-\u001f\u007f]{16,200}$/.test(secret)) throw invalid("secret", "Use a signing secret of 16 to 200 characters.");
    store = await sealCredential(ctx, KEY, secret);
  } else {
    // A secret saved for one server must never sign notices to another.
    const before = webhookUrl(ctx);
    if (!before || new URL(before).origin !== url.origin || !hasCredential(ctx, KEY)) {
      throw invalid("secret", "Enter the signing secret for this address.");
    }
  }
  ctx.sql.tx(() => {
    store?.();
    writeSetting(ctx, KEY, { url: url.href });
  });
}

/** Null when delivered, else what to tell the owner. Never names the address, the secret or the reply. */
async function deliver(ctx: TenantContext, url: string, body: string): Promise<string | null> {
  try {
    const secret = await readCredential(ctx, KEY);
    if (!secret) return "The signing secret is missing. Enter it again.";
    const signature = await signWebhook(body, secret, Math.floor(ctx.now().getTime() / 1000));
    const response = await ctx.fetch(url, {
      method: "POST", body, redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { "content-type": "application/json", [WEBHOOK_SIGNATURE_HEADER]: signature },
    });
    await response.body?.cancel().catch(() => {});
    return response.ok ? null : `BorealBooks did not accept the notice (status ${response.status}). Check the address and secret.`;
  } catch (error) {
    return error instanceof AppError ? error.message : "BorealBooks could not be reached. Try again later.";
  }
}

/** A failed delivery is recorded, not thrown: the filing already stands and the receiver can pull it. */
export async function sendNotice(ctx: TenantContext, date: string, revision: number): Promise<JournalNotice | null> {
  const url = webhookUrl(ctx);
  if (!url) return null;
  const filed = readFiled(ctx, date, revision);
  if (!filed) throw notFound("That filed journal");
  const batch = JSON.parse(filed.body) as PostingBatch;
  const event: JournalFiledWebhook = {
    event: "journal.filed", tenant: batch.source.tenant, legal_entity_ref: batch.legal_entity_ref,
    business_date: date, revision, batch_id: batch.batch_id, payload_sha256: batch.payload_sha256,
  };
  const error = await deliver(ctx, url, JSON.stringify(event));
  const notice: JournalNotice = { status: error === null ? "sent" : "failed", at: nowIso(ctx), error };
  ctx.sql.run(
    "INSERT INTO journal_notices (business_date, revision, status, at, error) VALUES (?, ?, ?, ?, ?) ON CONFLICT (business_date, revision) DO UPDATE SET status = excluded.status, at = excluded.at, error = excluded.error",
    date, revision, notice.status, notice.at, notice.error,
  );
  return notice;
}
