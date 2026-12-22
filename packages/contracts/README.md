# @endpaper/contracts

TypeScript interfaces and Zod schemas for every external integration. No adapters, no network calls, no Node-only APIs. The only runtime dependency is `zod`.

| Module | Contract | Rule callers can rely on |
| --- | --- | --- |
| `payments` | `PaymentProvider`, `runPaymentAttempt` | An attempt is persisted before the provider is called. An unknown outcome is reconciled (`getStatus`, or `findByIdempotencyKey` without a provider reference), never repeated. |
| `email` | `EmailProvider`, `nextOutboxAction` | Adapters try once. The outbox owns retries and deduplication. |
| `shipping` | `ShippingProvider`, `isPoBoxAddress` | Courier-only services can be filtered out for PO box, rural route, and general delivery addresses. |
| `catalogue-feeds` | `CatalogueFeedProvider`, `SalesDataExporter` | Endpoints come from configuration. Missing feed fields stay missing. |
| `ai` | `LlmProvider`, `receiveBackgroundIntake` | Off by default. Intake can only stage a proposal. |
| `entitlements` | `EntitlementProvider`, `SelfHostedEntitlements` | Self-hosted installs have everything unlocked. |
| `accounting` | `books.posting_batch/1`, `JournalFiledWebhook` | Lines carry posting roles, never account codes. Ids and hashes are deterministic. |

## Accounting export

`buildPostingBatch` turns integer-cent drafts into a batch. `batch_id` and each line `key` are UUIDv5 values, and `payload_sha256` covers the canonical JSON of every other member (sorted keys, no whitespace). A receiver calls `verifyPostingBatch`, then `assertPostable`, and maps each role to its own account.

Federal and provincial taxes are separate lines. `canadianTaxDrafts` produces them, along with any point-of-sale rebate. Amounts come from the caller; this package does not calculate tax. Every `tax_component` and `pos_rebate` line carries its tax detail. A zero-rated export keeps a `0.00` `tax_component` line so its base is recorded.

## Webhooks

`journal.filed` and background intake deliveries carry `x-endpaper-signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">`. Verify the raw bytes before parsing. The default tolerance is five minutes.

## Development

```sh
npm install
npm run typecheck
npm test
```
