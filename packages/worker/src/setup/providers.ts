// What the setup screen asks for, per provider kind. The contracts schemas decide what is valid; this
// adds the labels and says which values are secret. A test fails if the two drift apart.
import type { ProviderField, ProviderOption, ProviderOptions } from "@endpaper/admin";
import { EmailProviderConfig, PaymentProviderConfig, ShippingProviderConfig } from "@endpaper/contracts";

type Extra = { optional?: boolean; options?: string[] };
const text = (name: string, label: string, extra: Extra = {}): ProviderField =>
  ({ name, label, secret: false, required: !extra.optional, ...(extra.options ? { options: extra.options } : {}) });
const secret = (name: string, label: string, extra: Extra = {}): ProviderField => ({ ...text(name, label, extra), secret: true });
const environment = text("environment", "Environment", { options: ["sandbox", "production"] });

export const PROVIDER_OPTIONS: ProviderOptions = {
  payments: [
    { kind: "mock", label: "Practice payments (no money moves)", fields: [] },
    { kind: "stripe", label: "Stripe", fields: [
      secret("secret_key", "Secret key"),
      secret("webhook_secret", "Webhook signing secret"),
      text("publishable_key", "Publishable key", { optional: true }),
    ] },
    { kind: "stripe_connect", label: "Stripe Connect", fields: [
      secret("platform_secret_key", "Platform secret key"),
      secret("webhook_secret", "Webhook signing secret"),
      text("connected_account_id", "Connected account id"),
      text("application_fee_bp", "Application fee (basis points)", { optional: true }),
    ] },
  ],
  email: [
    { kind: "mock", label: "Practice email (nothing is sent)", fields: [] },
    { kind: "resend", label: "Resend", fields: [secret("api_key", "API key")] },
    { kind: "ses", label: "Amazon SES", fields: [
      text("region", "AWS region"),
      secret("access_key_id", "Access key id"),
      secret("secret_access_key", "Secret access key"),
      secret("session_token", "Session token", { optional: true }),
      text("configuration_set", "Configuration set", { optional: true }),
    ] },
    { kind: "smtp", label: "SMTP server", fields: [
      text("host", "Server name"),
      text("port", "Port"),
      text("security", "Security", { options: ["tls", "starttls", "none"] }),
      text("username", "Username", { optional: true }),
      secret("password", "Password", { optional: true }),
    ] },
    { kind: "postmark", label: "Postmark", fields: [
      secret("server_token", "Server token"),
      text("message_stream", "Message stream", { optional: true }),
    ] },
  ],
  shipping: [
    { kind: "mock", label: "Practice shipping (no labels are bought)", fields: [] },
    { kind: "canada_post", label: "Canada Post", fields: [
      secret("username", "API username"),
      secret("password", "API password"),
      text("customer_number", "Customer number"),
      text("contract_id", "Contract number", { optional: true }),
      environment,
    ] },
    { kind: "freightcom", label: "Freightcom", fields: [secret("api_key", "API key"), environment] },
    { kind: "clickship", label: "ClickShip", fields: [secret("api_key", "API key"), environment] },
  ],
};

export const PROVIDER_SCHEMAS = { payments: PaymentProviderConfig, email: EmailProviderConfig, shipping: ShippingProviderConfig } as const;
export type ProviderArea = keyof typeof PROVIDER_SCHEMAS;
export const PROVIDER_AREAS = Object.keys(PROVIDER_SCHEMAS) as ProviderArea[];
/** Forms send strings; these are numbers in the contracts. */
export const NUMBER_FIELDS: ReadonlySet<string> = new Set(["port", "application_fee_bp"]);

export const providerOption = (area: ProviderArea, kind: unknown): ProviderOption | undefined =>
  PROVIDER_OPTIONS[area].find((option) => option.kind === kind);
