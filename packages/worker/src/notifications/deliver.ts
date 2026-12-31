// Shared email setup lookup and delivery helper for the daily digest and online order emails.
import type { ProviderSettings, StoreProfile } from "@endpaper/admin";
import { type EmailMessage, EmailProviderConfig, type EmailSendResult } from "@endpaper/contracts";
import type { TenantContext } from "../context.ts";
import { readSetting } from "../db/store.ts";
import { AppError } from "../errors.ts";
import { readCredential } from "../vault.ts";

export interface EmailSetup {
  profile: StoreProfile;
  kind: string;
  settings: Record<string, string>;
}

/** Current store profile and configured email service, or null when email is not set up. */
export function readEmailSetup(ctx: TenantContext): EmailSetup | null {
  const profile = readSetting<StoreProfile>(ctx.sql, "setup.profile");
  const email = readSetting<ProviderSettings>(ctx.sql, "setup.providers")?.email;
  return profile && email ? { profile, kind: email.kind, settings: email.settings } : null;
}

export const emailConfigured = (ctx: TenantContext): boolean => readEmailSetup(ctx) !== null;

const refusal = (message: string): EmailSendResult => ({ status: "rejected", code: "not_sent", message });

/** Never throws for a credential or provider problem: the outcome is what gets recorded. */
export async function deliverEmail(ctx: TenantContext, { kind, settings }: EmailSetup, message: EmailMessage): Promise<EmailSendResult> {
  let provider;
  try {
    const sealed = await readCredential(ctx, "provider:email");
    const config = EmailProviderConfig.safeParse(sealed === null ? { kind, ...settings } : JSON.parse(sealed));
    if (!config.success) return refusal("The saved email settings are incomplete. Enter them again in setup.");
    provider = ctx.email(config.data);
  } catch (error) {
    return refusal(error instanceof AppError ? error.message : "The email settings could not be used. Enter them again in setup.");
  }
  if (!provider) return refusal("This kind of email service is not supported yet. Choose Resend, Postmark or practice email in setup.");
  try {
    return await provider.send(message);
  } catch {
    return { status: "unknown", message: "The email service failed unexpectedly." };
  }
}
