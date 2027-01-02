# @endpaper/worker

The Endpaper server: one Cloudflare Worker for any number of bookstores, with one SQLite Durable Object per store. It holds the EDI control plane, the setup wizard, the catalogue and its stock, the till's server side, the online store and the operator API. The admin pages come from [`@endpaper/admin`](../../apps/admin/README.md) and the shop's from [`@endpaper/storefront`](../storefront/README.md).

A bookstore that hosts itself runs the same Worker with one store in it.

## Run it locally

Needs Node.js 22.19 or newer. Run `npm install` (or `npm ci`) from the repository root first.

```bash
cd packages/worker
cat > .env <<EOF
PLATFORM_ADMIN_TOKEN=$(openssl rand -hex 32)
CREDENTIAL_KEY=$(openssl rand -base64 32)
EOF
npm run dev
```

`npm run dev` stays running on `http://localhost:8787`. In a second terminal in `packages/worker`, load the token from `.env` and create a store with `localhost` as its hostname:

```bash
source .env
curl http://localhost:8787/platform/tenants \
  -H "authorization: Bearer $PLATFORM_ADMIN_TOKEN" -H "content-type: application/json" \
  -d '{"name": "Northern Leaf Books", "hostname": "localhost"}'
```

Sign in with the returned owner key at `http://localhost:8787/admin`.

## Deploy

The first deploy creates the Worker, and must bring both secrets with it in a file. `.env.deploy` is ignored by git. Create the private R2 bucket for automatic daily backups once before deploying:

```bash
cd packages/worker
npx cf r2 buckets create --name endpaper-backups
(umask 077; cat > .env.deploy <<EOF
PLATFORM_ADMIN_TOKEN=$(openssl rand -hex 32)
CREDENTIAL_KEY=$(openssl rand -base64 32)
EOF
)
npm run check     # builds and stops before uploading
npm run deploy -- --secrets-file .env.deploy
```

Keep the values somewhere safe. A `$` in this kind of file is expanded, and a variable of the same name set in your shell wins over the file; the values generated above have no `$`. Later deploys are `npm run deploy`, and keep the secrets. To change one:

```bash
npx cf workers secrets update PLATFORM_ADMIN_TOKEN --worker endpaper --type secret_text
```

| Setting | Needed | What it does |
|---|---|---|
| `PLATFORM_ADMIN_TOKEN` | to create stores | Bearer token for `/platform/*`. The operator API is off without it. |
| `CREDENTIAL_KEY` | to store passwords and API keys | 32 random bytes in base64. Seals each store's credentials with a key of its own. Keep a copy: without it the stored credentials cannot be read. A value in any other shape is logged and treated as missing. |
| `PLATFORM_HOSTNAME` | recommended | Serves `/platform/*` on this hostname only. |
| `SAAS_ZONE_ID`, `SAAS_API_TOKEN` | for stores with their own domains | Registers hostnames through Cloudflare for SaaS. Without them, route each hostname to the Worker yourself. |
| `BACKUPS` (R2 bucket) | recommended | Bound in `cloudflare.config.ts` to `endpaper-backups`. Keeps automatic daily copies of each active store. |

Set the optional ones as secrets with `cf workers secrets update`, after the first deploy.

To roll back, deploy the previous version, unless the newer one added a database migration (`src/db/migrations.ts`). Each store applies migrations the next time it wakes, and older code refuses to open a store that already has a newer schema. In that case deploy a fix instead.

## Stores

Creating a store is one request. The store starts empty; nothing is seeded.

```bash
curl https://platform.example.com/platform/tenants \
  -H "authorization: Bearer $PLATFORM_ADMIN_TOKEN" -H "content-type: application/json" \
  -d '{"name": "Northern Leaf Books", "hostname": "books.example.com"}'
```

The answer holds the store's owner key, shown once. The owner signs in with it at `https://books.example.com/admin`.

Use HTTPS. Except on localhost, a plain HTTP read is redirected to HTTPS and anything else is refused (the health check at `/healthz` answers either way), and HTTPS answers send `strict-transport-security`.

| Request | What it does |
|---|---|
| `GET /platform/tenants`, `GET /platform/tenants/:id` | List stores, or read one |
| `POST /platform/tenants/:id/suspend`, `/resume`, `/close` | Change its state. A store that is not active serves nothing and sends nothing. |
| `POST /platform/tenants/:id/rotate-owner-key` | Issue a new owner key and sign everyone out |
| `POST /platform/tenants/:id/hostnames` | Add a hostname |
| `POST /platform/tenants/:id/hostnames/:host/refresh` | Ask Cloudflare whether a pending hostname is ready |
| `DELETE /platform/tenants/:id/hostnames/:host` | Remove a hostname |
| `DELETE /platform/tenants/:id` | Delete a closed store and all its data, including its automatic copies in R2 (download one first if it may be needed). The body must repeat its name: `{"confirm": "Northern Leaf Books"}`. |

Once a delete has begun, reading the store shows `"deleting": true`, and resuming, suspending or adding a hostname answers 409 `tenant_deleting`. If the delete fails part way, send it again to finish.

The Worker looks up the hostname, then passes the request to that store's object. The object checks that it is the store the Worker named, and has no way to address another. The Worker remembers a hostname for up to a minute, so allow that long after moving one between stores.

## Staff

The owner adds people under **Staff** in the admin. Each gets a personal sign-in key, shown once, for `/admin/login` and the till. Only its hash is stored.

| Role | May |
|---|---|
| `associate` | Read orders, files, deliveries and supplier settings, never passwords; write draft orders; count deliveries and read past counts; use the till (sales, receipt lookup, refunds, the cash drawer and count corrections, gift card sales/top-ups/redemptions/lookups, manual stored value and balance corrections ([subject to approval](#approval) when turned on), named customer lookup/creation, Quebec small-balance cash-out); close online orders; stop all sending |
| `manager` | Also prepare, release, retry and cancel files, start sending again, deal with held files and receipts owed, settle tax classes, cancel delivery counts, list till sales, refunds, cash drawers and stored-value accounts/summary/flagged adjustments, see what an open drawer should hold, replace lost gift cards, and resolve post-restore stored-value holds |
| `owner` | Also staff, adding and changing suppliers, setup, imports, bookkeeping, backups, releasing the hold after a restore, and acknowledging a stored-value restore warning |

A request beyond someone's role answers 403. A route that names no role is the owner's alone. The key from the operator API always works as an owner, and issuing a new one signs everyone out.

| Request | What it does |
|---|---|
| `POST /api/auth/sign-in` | Takes `{"key": "…"}`, sets the session cookie and returns who signed in |
| `GET /api/staff`, `POST /api/staff` | List people, or add one with `name`, `email` and `role`. Adding returns `sign_in_key`. |
| `POST /api/staff/:id` | Change a name, email or role |
| `POST /api/staff/:id/{reset-key,deactivate,activate}` | Issue a new key, or end and restore access. Someone reactivated needs a new key. |
| `POST /api/staff/:id/permissions` | Set `may_refund` or `may_approve` (true or false) |
| `GET /api/approvals`, `POST /api/approvals` | Read the approval settings and recent changes, or turn `refunds`, `stored_value`, `drawer` off |

A role change or deactivation applies to the person's next request. People are deactivated, never deleted.

Every purchase order, delivery count, till sale and refund stores `actor_id` and `actor_name`: who made it, with their name at the time. They are returned with orders, count receipts, `GET /api/pos/sales`, and refunds. They are null on records from before staff sign-in. A till sale carries whoever was signed in when it reached the server, so on a shared till that was offline this can be someone other than the cashier.

### Approvals

Each area (refunds, gift cards and store credit, cash drawer) has one store setting, off by default, so its actions go straight through. Approval is an approver's PIN, so a setting can be turned on only once someone who may approve has a PIN (`409 pin_needed`). See [Trusted tills and PINs](#trusted-tills-and-pins).

Apart from their role, each person may or may not refund and approve. Unless the owner says otherwise, everyone may refund, and owners and managers may approve. Owners always may do both. Only the owner changes settings and permissions, and each change is kept with who made it. Restoring a backup does not replace the permissions of people already in the store, or approval choices made there.

`GET /api/pos/permissions` tells any signed-in person `may_refund`, `may_approve` and, for each area, `areas.<area>.needs_approval`. The type is `PosPermissions` in `@endpaper/pos`.

## Trusted tills and PINs

A trusted till is a browser the owner made one. It holds an `HttpOnly` device cookie that works only on `/api/pos/*` and `/api/till/*`, never admin, until the owner removes the till. Requests made with it must come from the store's own address.

Staff type a PIN on the till and nothing else; each PIN belongs to one active person, the owner included. The server holds who is signed in until the till is locked. A locked till can still send sales and read the catalogue and permissions; other till reads, and anything else that moves money or stock, answer `409 locked`. That includes a sale rung before the lock, with gift card or store credit tenders, that was waiting in the till's send queue. The till screen cannot ring gift card or store credit sales yet. A request that moves money or stock is refused if the till locks or changes hands while it is arriving. `GET /api/till/state`, `POST /api/till/unlock`, `POST /api/till/lock` and `POST /api/till/pin` need only that the computer is still a till, not that the person signed in when the request arrived still is; changing a PIN still needs the right old PIN. A sale sent later carries the id of the person it was rung under in `X-Till-Staff`.

Each till has a change number (`seq`, starting at `0`) and remembers the `seq` of its last successful unlock (`unlock_seq`). `seq` goes up on lock, unlock, and removal for that till, and on all tills when till settings change, a PIN is set, changed, or removed, someone is deactivated or reactivated, someone's name, role, or permissions change, or the owner key changes. Till state answers (`GET /api/till/state`, `POST /api/till/unlock`, `POST /api/till/lock`) include `till_id` and `seq`, and every `/api/*` response authenticated as a trusted till (errors included) carries `x-till-id` and `x-till-seq`. `POST /api/till/lock` takes `{seq}`: if `unlock_seq > seq`, the server leaves the till unchanged and answers with the current state; if `seq` is missing or not a non-negative integer, it locks.

PINs are on in a new store and off in one that existed before them. The store picks 6 digits or 4 for everyone; changing the length removes every PIN. With PINs off a till sells with nobody signed in, under the till's own name. The till locks itself after `lock_minutes` quiet minutes; the till screen keeps that time.

A refund, stored value or drawer request that needs approval carries an approver's PIN in `X-Approver-PIN`. It counts only from a trusted till.

PINs are found by an HMAC under a key of the store's own, then checked against a salted PBKDF2-SHA256 hash. Neither the key nor any PIN row is in a backup; restoring one keeps the tills and PINs in place. No PIN is stored readably or logged.

Wrong PINs are counted per till before they are checked. Every PIN change at a till counts too, refused or not, since each one tells whether someone else has the new PIN. After five in a row the pad waits 30 seconds, and one minute after each further one; a right PIN starts that count again. After 20 in an hour, which a right PIN does not clear, each further wrong one waits a minute. Every wrong PIN gets `409 pin_wrong`, which says how long the wait is when it starts one; waiting gets `429 pin_wait`. Whoever is signed in carries on.

So that a till can open while offline, `GET /api/till/state` gives it the salt and slow hash of each active PIN. Anyone who can read that browser's storage can work the PINs out by trying them all.

| Route | What it does |
|---|---|
| `POST /api/tills` `{name}` | Owner, signed in on that computer: make it a till and sign out there |
| `GET /api/tills`, `POST /api/tills/:id/remove` | Owner: list and remove tills |
| `GET /api/till/state` | Till: its settings, who is signed in, and the offline hashes |
| `POST /api/till/unlock` `{pin}` | Till: sign in |
| `POST /api/till/lock` `{seq?}` | Till: lock (ignored if a newer unlock happened since `seq`) |
| `POST /api/till/pin` `{old_pin, pin}` | Till: change your own PIN |
| `POST /api/till-settings` `{pins?, pin_length?, lock_minutes?, confirm_new_pins?}` | Owner |
| `POST /api/staff/:id/pin` `{pin}`, `.../pin/make`, `.../pin/reset` | Owner: set, make (returned once) or remove a PIN (`:id` is `owner` for the owner) |

## Backups

`GET /api/admin/backup/export`, or **Backups** in the admin, downloads the whole store as one gzipped JSON file (`.json.gz`). The same data always unpacks to the same bytes. The last line holds the SHA-256 of everything before it, also sent as `x-endpaper-sha256`. Both are of the unpacked JSON, so to check a file by hand, unpack it first.

Supplier passwords, API keys and everyone's sign-in keys are left out. The file does hold customers' details and sales, so keep it somewhere private.

| Limit | Size | Why |
|---|---|---|
| The file, as sent and kept | 64 MB | Under the 100 MB Cloudflare takes in one request, and any backup made before they were gzipped still fits |
| What it unpacks to | 200 MB | Restoring this much takes about half of the 30 seconds of processor time a Durable Object has for one request |

A store past either gets `413 backup_too_large` and no file, never part of one. For scale, 20,000 titles, 50,000 till sales, 500 supplier orders and 5,000 customers make a 6.5 MB file that unpacks to 70 MB. `npx tsx scripts/benchmark-full-shop.ts` measures it.

A backup being made or restored is set aside a piece at a time in the store's own database, in a `backup_work` table that no backup includes, so the file is never whole in memory. For that moment the store needs free room for the unpacked size, or a little more than that.

```bash
curl "https://books.example.com/api/admin/backup/restore?confirm=Northern%20Leaf%20Books" \
  -H "authorization: Bearer $OWNER_KEY" --data-binary @endpaper-backup-2026-12-22.json.gz
```

- Restoring replaces everything in the store, so `confirm` must be the store's name. The admin page takes files as large as the API does.
- Send the file as it was downloaded. An uncompressed `.json` backup, from before they were gzipped or unpacked since, restores too: the file's first bytes say which it is, not its name. An uncompressed file over 64 MB has to be gzipped again first. To restore a gzipped file into a version of Endpaper from before this, unpack it.
- A backup says which store its records are from. For another store's, as when a lost store is set up again under a new one, `confirm` must be `<store name> from another store`; the name alone is refused with 409 `other_store`. A backup from before this was recorded needs `<store name> from this store` or `<store name> from another store`, or is refused with 409 `store_unknown`. After another store's backup is restored, the records count as that store's, so its later backups need only the name.
- The file is checked before anything changes, and it is all restored or none of it is. One that is damaged, cut short or not a backup is refused with `422 bad_backup`, and one that unpacks past the limit with `413 backup_too_large`. A backup from an older version is brought up to date; one from a newer version is refused.
- All sending stops in the same step. See [After restoring a backup](#after-restoring-a-backup).
- Current sign-in keys, control numbers, used PO numbers, the last online order number, the last refund, cash drawer and stored-value numbers (`GC-N`, `SC-N`, ledger sequence) and, for this store's own backup, [filed journals](#books) are kept. Note that restoring an older backup replaces sales and refunds recorded after that backup was taken, so copies refunded after the backup become refundable again unless re-checked; the refund counter still moves forward so no `R-N` number is repeated. Restoring an older backup never silently brings spent stored value back: any gift card or store credit whose balance went up or whose replaced card became active again is flagged (`restore_flagged`; store credit is matched by customer), blocked from spending (`409 restore_review_required`), and reported in `stored_value_warning` until a manager resolves each account and the owner acknowledges the warning. Restoring open stored-value balances onto another store also records a plain warning to check recent sales. An order sent since the backup comes back as sent, without its file. Where that is not certain, it comes back as a draft that will not go out until you have asked the supplier and given it a new PO number. So are stored passwords and API keys, except where the backup changes the server or service they are for; enter those again. People found only in the backup come back deactivated, so an old backup never restores access that was taken away.
- In a new store, enter supplier passwords and API keys again and issue new staff keys.

### Automatic daily backups (Cloudflare R2)

`cloudflare.config.ts` binds a private R2 bucket named `endpaper-backups` as `BACKUPS`, so a store set up with this guide gets automatic daily copies without writing any code:

1. Enable R2 in your Cloudflare account and create the bucket once: `npx cf r2 buckets create --name endpaper-backups`. Leave public access off.
2. If you choose a different bucket name, update `BACKUPS: bindings.r2({ name: "…" })` in `packages/worker/cloudflare.config.ts`.
3. Deploy (`npm run deploy`), then open **Backups** in the admin to confirm that copies go to Cloudflare R2.

To deploy without R2, remove the `BACKUPS` line in `cloudflare.config.ts`, because R2 needs a payment method on file. The overview page then warns that no backups are kept.

- **Schedule and retention:** a store in use is copied about once a day, and an idle one not at all. Every daily copy is kept for 30 days, then one copy per calendar month (UTC) for up to a year. The newest good copy is never deleted, and a failed upload never deletes anything. A copy that fails is tried again an hour later; a store too large for one file is tried again only after it changes, at most once a day.
- **Visibility and restore:** **Backups** shows where copies go, when the last good copy was made, its size, and the list of stored copies so the owner can download (`GET /api/admin/backup/copies/:id`) or restore (`POST /api/admin/backup/copies/:id/restore`) one directly. Copies are gzipped like a download. Uncompressed ones from before that stay listed, restore the same way and expire on the same schedule. Restoring a stored copy uses the same store-name confirmation, send hold, and protections for refunds, cash drawers, and gift cards as uploading a file. The overview page warns the owner when no backup storage is configured, or when changes have gone more than two days without a good copy.
- **Cost (Cloudflare R2 Standard storage):** Cloudflare R2 requires a payment method on file, and includes a permanent monthly free tier of **10 GB-month** storage, **1 million Class A operations** (writes and lists), **10 million Class B operations** (reads), and **$0 egress** (downloads are free). Beyond the free tier, Standard storage is **$0.0185 / GB-month** (effective 2027; previously $0.015 / GB-month), **$4.50 per million** Class A operations, and **$0.36 per million** Class B operations. Under the 30-day + 12-month rule (~42 files per store), even a store whose file is 20 MB uses under 1 GB and a few dozen operations a month — **$0/month** for a single store.
- **Who can read the copies:** inside Endpaper, only the store **owner** can list, download, or restore copies; managers, associates, and the public cannot, and each store is restricted to its own `<tenant_id>/` prefix. Outside Endpaper, anyone with access to your Cloudflare account or an R2 API token for that bucket can read every store's copies in it. Because copies hold customer details and sales history, never enable R2 public access or attach a public domain to the bucket.
- **Same-account risk:** a backup in an R2 bucket inside the same Cloudflare account protects against mistakes and bad imports, but does **not** protect against losing access to that Cloudflare account (compromise, billing suspension, or accidental account/bucket deletion). Download a backup periodically to storage outside Cloudflare, or send copies to another destination using the code hook below.

To send scheduled copies somewhere other than R2, subclass the store object and override `snapshots` (which takes precedence over `BACKUPS`, and leaves retention and browsing to your destination):

```ts
export class BusinessDO extends Base {
  protected override snapshots: SnapshotStore = async ({ tenant_id, created_at, filename, stream }) => {
    const response = await fetch(`https://backups.example.com/${tenant_id}/${created_at}-${filename}`, {
      method: "PUT",
      body: stream(), // the gzipped file, once; its length is sent as Content-Length
    });
    // `fetch` resolves on a refused upload too. Throw, or it counts as a good copy.
    if (!response.ok) throw new Error(`The backup destination answered ${response.status}.`);
  };
}
```

## EDI control plane

The admin pages and the JSON API under `/api` run the same actions. The API takes the owner key, or a [staff key](#staff), as a bearer token.

| Area | Endpoints |
|---|---|
| Overview and queue of work for a person | `GET /api/edi/overview` |
| Suppliers | `/api/edi/partners`, `/api/edi/directory`; `POST /api/edi/partners/:id/{confirm-san,confirm-fingerprint,test,activate,pause,poll}` |
| Orders | `/api/edi/orders`; `POST /api/edi/orders/freeze` turns drafts into an 850 file |
| Friday Reorder | `GET /api/edi/reorder`; `POST /api/edi/reorder/runs`; `POST /api/edi/reorder/runs/:id/{lines,drafts}`; `GET/POST /api/edi/reorder/rules` |
| Entering orders | `GET /api/edi/lookup/:isbn`; `POST /api/edi/orders/preview` with `{text, currency?}` reads a pasted list and writes nothing |
| Sending | `/api/edi/outbound`; `POST /api/edi/outbound/:id/{release,cancel,retry,delivered,resolve}`; `POST /api/edi/flush` |
| Receiving files | `POST /api/edi/inbound?filename=` with the raw file; `GET /api/edi/inbound` |
| Reading a file | `GET /api/edi/files/:id`, `/raw`, and `/inspect?offset=&limit=` for its segments |
| Held files and documents | `POST /api/edi/files/:id/{reprocess,dismiss}`, `POST /api/edi/transactions/:id/{apply,dismiss}` |
| Receipts owed (997) | `POST /api/edi/acks/:id/{send,waive}` |
| Shipments and invoices | `/api/edi/shipments`, `/api/edi/sscc/:sscc`, `/api/edi/invoices` |
| Stop and restart sending | `POST /api/edi/hold`, `POST /api/edi/hold/release`; after a restore, `POST /api/edi/restore-hold/release` |

A new order may leave `po_number` out or blank: the last number used is counted on by one (`NL-2001`, then `NL-2002`). It answers 201. Give it a `command_id` (the same rule as a count's) and sending the same order again answers 200 with the order already made, as it is now; a different order under the same id is refused (409 `idempotency_conflict`), and so is one whose order was since deleted (409 `order_deleted`). The order screens also take a pasted list, one ISBN per line with the number of copies, and fill in titles and Canadian list prices from the catalogue.

### Sending never guesses

- Freezing fixes the file's bytes and control numbers. A cancelled file's numbers are not used again.
- Nothing leaves until a person releases it.
- A failure before the upload starts is retried, with longer waits each time. If the connection drops once an upload has started, the file may have arrived, so it is marked `unknown` and waits for a person. It is never sent again by itself.
- A partner's reply to an order proves the order arrived.
- An `unknown` file that is sent again may already be with the supplier from the first try. It shows `may_have_arrived`. Cancelling it then needs `{"confirm_not_received": true}`: ask the supplier first. Without it the answer is 409 `may_have_arrived`.
- A send that has no answer after two minutes becomes `unknown`, and the files behind it wait for the next wake.

### After restoring a backup

A restored store has old control numbers, and may believe that orders it already sent are still waiting. So [restoring a backup](#backups) stops all sending until an owner releases it. If you put data back some other way, place the same hold yourself:

```bash
curl https://books.example.com/api/edi/hold -H "authorization: Bearer $OWNER_KEY" \
  -H "content-type: application/json" -d '{"reason": "restore", "note": "Restored from Tuesday"}'
```

Ask each supplier for the last interchange control number (ISA13) they received from you. `POST /api/edi/restore-hold/release` asks for those numbers, as `{"last_control_numbers": {"<supplier id>": 1042}}`, for every supplier, with 0 for one that has received nothing, and continues after them. The overview page has the same form. Until then nobody can download a file for a supplier, or cancel one, either. Any unsent file with a number the supplier has already seen becomes `unknown`. If you added a supplier after the backup was taken, add and activate it again before you release the hold, so that it is asked about too.

A supplier who names a higher number than the store knows has files the backup does not. Any order the backup has as a draft, prepared, sent or rejected may be in one of them, so it shows `may_have_been_sent`, and preparing it answers 409 `may_have_been_sent`. Ask the supplier, then delete it, or add `"confirm_not_received": true` to `POST /api/edi/orders/freeze`. Sending an `unknown` file again asks the same about its orders.

### What gets held

A file is stored before it is read. It is held, with the reason, when the sender is unknown, it is addressed to another store, or its envelope is damaged or cut short. Inside a good file, a damaged transaction is rejected in the 997 and its siblings are still filed. Credit memos and documents that name no known order also wait for a person.

A document is dropped as a repeat only when its content is the same. These also wait for a person:

- a different document under a control number already used
- a shipping notice that replaces or cancels an earlier one
- an acknowledgement whose envelope or addresses do not fit the store and supplier, or that comes in a file with several groups
- a file from one supplier in another's mailbox, until its own supplier's mailbox, or an upload, brings it
- a receipt that could answer both a live and a practice file. Processing it again files it under the live one
- an older invoice, shipping notice or receipt, once a later one is filed. If it was already waiting, accepting it asks once more

Tax printed under an 810's freight charge is read as part of the invoice's tax of the same type, not as an extra amount. Check it against the supplier's paper invoice before you rely on the total.

### Transports

| Kind | Use |
|---|---|
| `virtual` | A practice supplier that answers orders with an 855, 856, 810 and 997. Nothing leaves the store. |
| `manual` | You download the file and upload it to the supplier yourself, and upload what they send back. |
| `sftp` | Automatic exchange with the supplier's SFTP server, built into the Worker. No separate process or code to write. |

#### Built-in SFTP (why it runs inside the Worker)

Endpaper connects directly from each store's Durable Object to the supplier's SFTP server using [`ssh2`](https://github.com/mscdex/ssh2) (MIT licence, compatible with AGPL-3.0) over Cloudflare Workers outbound TCP sockets (`node:net` backed by `cloudflare:sockets` and `node:crypto`, enabled by `compatibilityDate: "2026-12-01"`). Workers permit outbound TCP to port 22 and custom SFTP ports while blocking private networks, `localhost`, and Cloudflare IP ranges at the Cloudflare egress layer; the Worker also refuses IP literals and local hostnames up front (and checks resolved IPs on Node.js runtimes).

We chose `ssh2` directly inside the Worker over a separate sidecar process or a minimal Workers-only SSH library because:

- **One deployment:** a self-hosted bookstore deploys the Worker and has working SFTP with no companion daemon or container to keep alive.
- **Real-world compatibility:** `ssh2` supports password, keyboard-interactive, and OpenSSH/PEM private keys (including encrypted keys with a passphrase), defaults to strong modern SSH algorithms only (Curve25519/ECDH/DH-SHA256, AES-GCM/AES-CTR, HMAC-SHA2, Ed25519/ECDSA/RSA-SHA2), and allows the owner to opt a specific legacy supplier into older algorithms (DH-group14-SHA1, AES-CBC, HMAC-SHA1, `ssh-rsa`) without weakening other suppliers.
- **Within Worker limits:** the full Worker bundle with `ssh2` stays under 3 MiB uncompressed (~600 KiB gzipped), well inside Cloudflare's 64 MiB Worker limit, and every session closes its TCP socket promptly with strict timeouts so idle Durable Objects are never pinned in memory.

#### Setting up an SFTP supplier

Only the store **owner** can configure SFTP connections, confirm fingerprints, or run connection tests.

**What to ask the supplier for before you start:**

1. **Their SAN and EDI mailbox ID** (plus whether they want a test/sandbox account before live orders, and whether they accept multiple orders in one file).
2. **SFTP server address and port** (a public domain name such as `sftp.example.com`, usually port `22`).
3. **Username and sign-in method:** either a password, or SSH public-key onboarding (where you generate an Ed25519 or RSA key pair, send them the `.pub` public key, and paste the private key—and optional passphrase—into Endpaper).
4. **Server host key fingerprint** in OpenSSH `SHA256:...` format. If they do not send one up front, leave the field blank and inspect it with **Test connection** on first use.
5. **Exact folder paths** on their server:
   - the folder they put files in for you to collect (**inbound**),
   - the folder you upload purchase orders and 997s into (**outbound**),
   - the folder finished inbound files are moved to (**archive**), and
   - optionally a folder for unreadable or refused inbound files (**rejected**; otherwise archive is used).
6. **Encryption compatibility:** ask only if **Test connection** reports that the server could not agree on modern SSH encryption; if they run an older server, turn on **Allow older SSH ciphers for this supplier**.

**Connecting and testing:**

1. Open **Suppliers → Add a supplier** (or pick the distributor from the directory), choose **Automatic (SFTP)**, enter the server, port, username, password or private key, and folders, and save. Passwords, private keys, and passphrases are sealed in the store's encrypted credential vault (`CREDENTIAL_KEY`) and never appear in logs, errors, backups, or pages.
2. Click **Test connection** (`POST /api/edi/partners/:id/test`). It sends and deletes nothing and checks four things in plain words: reached the server, server fingerprint, signed in, and can see every configured folder.
3. **First-use fingerprint confirmation:** if you left the server fingerprint blank, **Test connection** stops before signing in (never sending your password or key), shows the server's `SHA256:...` fingerprint, and asks you to verify it with the supplier and click **Confirm this fingerprint and save** (`POST /api/edi/partners/:id/confirm-fingerprint`). Then click **Test connection** again to verify sign-in and folders.
4. **Changed fingerprints:** if a server's fingerprint ever changes later, Endpaper stops before signing in and warns you. Confirm the change with the supplier, then update the saved fingerprint and re-enter the password or private key in the supplier's settings.
5. For live suppliers, confirm the supplier's SAN, then click **Switch this supplier on**.

**File and network safety:**

- Outbound files are uploaded to a unique `.partial` name, verified for exact byte length after closing, and moved into place with non-overwriting SFTP v3 `RENAME`; a failure before rename is retried safely, while a drop during rename marks the file `unknown` so an order is never sent twice automatically.
- Inbound files are checked against the 8 MB limit before reading, checked for premature truncation (half-read detection), and committed to the store's database before being moved out of the inbox.
- Directory listings are bounded (each check stops after 2,000 files to collect or 10,000 entries scanned), and every connect and file operation enforces a timeout so a slow server or giant folder cannot hang the store.

#### Bringing your own SFTP connector

Hosts that want to route SFTP through their own proxy or library can still subclass `BusinessDO` and override `sftp` (or set it to `null` to turn SFTP off):

```ts
import worker, { BusinessDO as Base, TenantRegistry, type SftpIdentity } from "@endpaper/worker";

export class BusinessDO extends Base {
  protected override sftp = (identity: SftpIdentity) => connectFor(identity); // returns an SftpConnect
}
export { TenantRegistry };
export default worker;
```

Any custom connector must verify the server's host fingerprint before authenticating, refuse private network addresses, and enforce timeouts so restores do not wait forever.

## Importing a catalogue

Two calls, both for the owner. The first shows what would change and writes nothing; the second applies exactly what was shown.

```bash
curl https://books.example.com/api/import/preview -H "authorization: Bearer $OWNER_KEY" \
  -F profile=bookmanager -F catalogue=@titles.csv -F inventory=@stock.csv -F customers=@customers.csv -F store_credit=@credit.csv

curl https://books.example.com/api/import/apply -H "authorization: Bearer $OWNER_KEY" \
  -H "content-type: application/json" -d '{"plan_id": "…from the preview…"}'
```

- Any of the four files may be left out. One import may be up to 4 MB and 25,000 lines, not counting headings. Send a larger catalogue in parts: titles before their stock, customers before their credit, and all of one title's stock lines in the same part.
- Other preview fields: `locale`, `date_order`, `delimiter`, `allow_existing_balances`, and `map.<file>.<field>` to choose a column, where `<file>` is `catalogue`, `inventory`, `customers` or `store_credit`. They mean what they do in [`@endpaper/migration`](../migration/README.md).
- Rows with errors stop the import. Fix them, or add `"skip_bad_rows": true` to the second call.
- Repeating the second call changes nothing. If it is interrupted, repeat it and it finishes.
- If anything the files touch changed since the preview, a till sale included, the import is refused and nothing sold is overwritten. Preview again. That includes stock of an imported title at a location the files do not name, so a count made meanwhile is not added twice.
- Only the latest preview is kept, and only one preview or import runs at a time.

Some items cannot be given a tax class from the file, such as audiobooks. Neither the till nor the shop offers them until someone decides: `GET /api/catalogue/review` lists them, and `POST /api/catalogue/tax-class` with `{"key": "…", "tax_class": "book"}` (or `standard`, `zero`) settles one. In the admin, a manager or the owner does this at `/admin/catalogue/tax-review`, reached from the overview and from a count's receipt.

## Till

`GET /api/pos/catalogue` and `POST /api/pos/sales` follow the contract in [`@endpaper/pos`](../pos/README.md). Anyone on the staff can sign in to it. The catalogue needs the store's profile and the answer to whether it is registered for GST/HST. A registered store's number is printed on receipts; a store that is not registered charges no GST or HST, nor QST in Quebec unless it entered a QST number. Items waiting for a tax class are listed apart, so the till can say why it will not sell them.

- A sale is stored once for its `Idempotency-Key`, with the exact bytes the till sent, and its copies leave the shelf in the same transaction.
- The server works out the tax and the 5-cent cash rounding again. A sale that matches only the rates it states itself, as from a till still on the rates from before a correction, is recorded with `flag: "own_rates"`. If it carries a GST/HST number, its books and standard goods must still bear at least the lowest GST or HST that any rule puts on them. A sale that does not add up is refused, and the till keeps it for a person.
- A sale that adds up is recorded with `flag: "store_settings"` if it names another province than the store's, has no number while the store is not recorded as unregistered, or has one while it is, as from a till that has not refreshed its catalogue. In Quebec a QST number counts too, for a store with no GST/HST number. This takes the place of `own_rates`.
- A sale dated more than an hour after the server's time, as from a till whose clock is ahead, is recorded with `flag: "future_dated"`. This takes the place of the other two flags. It is booked to the day it says, so it is in no journal until that day.
- A sale is never refused because a price has changed, a title is unknown or stock has run out. The customer already has the book, so stock may go below zero. An item whose stock was never counted stays uncounted.

The Worker serves the till app at `/pos/`; there is nothing else to host. The page opens without a sign-in, because it holds no store data and must load after a session has expired. When the server asks for one, the till links to `/admin/login?next=till`, which comes back to `/pos/`. The catalogue and the sales waiting to be sent stay on the device.

### Refunds

Refunds are online only and always reference a stored sale. Any signed-in staff member can look up a receipt (`GET /api/pos/sales/lookup?receipt_number=…`), record a refund (`POST /api/pos/refunds` with `Idempotency-Key`, naming the till as `register_id`), and read a refund by ID or refund number (`GET /api/pos/refunds/:id`). Managers and owners can list refunds (`GET /api/pos/refunds`).

- Each refund gets a monotonic store-wide number (`R-1`, `R-2`, …) that never repeats across a backup restore, and records the original sale's receipt number, who processed it, when, and why.
- Amounts come from what was actually paid on that sale (with its discount and that day's tax rates, not today's prices or rates). Returning a sale in pieces always adds up to the exact original total.
- Cash refunds apply 5-cent rounding only to the non-card remainder; card refunds record the terminal approval reference and can never exceed what that card paid on the original sale.
- The till guides card money back to the card, but cash is allowed, for a lost or cancelled card. The refund records how much in `card_money_as_cash_cents` (and `stored_value_as_cash_cents` for stored value).
- Refunding needs the `may_refund` or `may_approve` permission, else `409 refund_not_allowed`. While the refunds approval setting is off (the default) nothing else is asked. While it is on, someone who may not approve gets `409 approval_needed`, and the refund records `approved_by_id` and `approved_by_name`.
- Returned copies go back on the fullest shelf only for `restock_quantity`; damaged copies stay off the shelf. Uncounted items remain uncounted.
- Validation and insertion run in one SQLite transaction: replaying the same `Idempotency-Key` returns `200 already_accepted`, while two tills racing on the last copy let one succeed (`201`) and return `409` with a clear message to the other. A mistaken sale is undone by refunding all copies.

The app is embedded in `src/pos-app.generated.ts`, which is committed. After changing anything it is built from (`packages/pos`, or what that imports), run `npm run build:till --workspace @endpaper/worker` and commit the result; a test fails until you do. `npm run dev`, `check` and `deploy` run it first.

### Cash drawer

A till has one drawer, named by the `register_id` on its sales. Counting is optional: selling and refunding never need an open drawer. There is no screen for it yet.

Expected cash is the starting cash, plus cash kept from sales (after change, 5-cent rounded), less cash refunded, plus cash in, less cash out. Card money never counts. All amounts are whole cents in multiples of 5.

| Request | Body | Who |
|---|---|---|
| `POST /api/pos/drawers` | `command_id`, `register_id`, `at`, `opening_cents`, `note?` | staff |
| `POST /api/pos/drawers/:id/movements` | `command_id`, `kind` (`in` or `out`), `amount_cents`, `reason` | staff |
| `POST /api/pos/drawers/:id/close` | `command_id`, `at`, `counted_cents`, `left_cents`, `note?` | staff |
| `POST /api/pos/drawers/:id/corrections` | `command_id`, `counted_cents`, `left_cents`, `opening_cents?`, `reason` | staff (approval when on) |
| `GET /api/pos/drawers/current?register_id=` | the open drawer, or what the last close left | staff |
| `GET /api/pos/drawers/:id` | one drawer | staff |
| `GET /api/pos/drawers` | drawers, newest first | manager, owner |
| `GET /api/pos/drawers/uncounted?date=` | that day's cash that is in no drawer | manager, owner |

- `at` is the till's clock, the same one that stamps its sales. A drawer's `id` is the `command_id` that opened it, and it is numbered `D-1`, `D-2`, … for good. An opening or closing time more than 10 minutes ahead of the server is treated as the server's time and flagged `clock_off`.
- A sale belongs to the drawer of its till that was open when it was rung up. A sale the server received before the drawer was opened is never in it, even if it is dated later; so the till sends an open as soon as it is made, ahead of any sale rung after it. One that reaches the server after the close keeps the count, changes the difference and flags the drawer `late_sales`. A sale the server already holds at the close is in that drawer, even if the close is dated before it, unless the sale is dated more than an hour ahead of the server or was received before the drawer was opened. So a close is sent when the cash is counted: one that failed and is sent later takes in the sales received since, and the drawer should be counted again.
- A refund comes out of the drawer open on its `register_id` when the server records it. Refunds from before tills were named are listed as uncounted, with `till_not_recorded`.
- While a drawer is open, an associate is not told what it should hold. The close answers with `expected_cents` and `difference_cents` (counted less expected).
- A correction keeps the first count and flags the drawer `corrected`. Any signed-in staff member can correct a count. With the `drawer` approval setting on, it needs someone who may approve (`409 approval_needed`), and the count records `approved_by`.
- Repeating a `command_id` answers `200 already_accepted`. A second close of one drawer gets `409 drawer_closed`, naming who closed it.
- `flags` says why a manager should look: `difference`, `late_sales`, `opening_difference` (starting cash is not what was left), `clock_off` (more than 10 minutes from the server), `refund_of_uncounted_sale` and `corrected`.

A till screen needs: a `command_id` kept across retries; the open, cash in/out and close forms; no prefilled expected amount before the count; the answer's difference; and `register_id` on refunds. A manager's admin page needs the drawer list with its flags, one drawer with its movements and counts, the correction form and the uncounted list. Both need a connection.

### Gift cards and store credit

One append-only ledger holds both gift cards (`GC-N`) and named customer store credit (`SC-N`). Every change records who, when, why, and the sale or refund behind it; a balance is the sum of its ledger rows and can never go below zero, even when two tills spend the same card at once. There are no screens for it yet.

| Request | Body / Query | Who |
|---|---|---|
| `POST /api/pos/stored-value/lookup` | `{code}` (rate-limited; returns single-use `code_token`) or `{customer_id}` | staff |
| `GET /api/pos/stored-value/accounts/:id` | one account and its ledger history (associates: store credit only; managers: any account) | staff / manager |
| `GET /api/pos/customers`, `GET /api/pos/customers/:id` | search (`?q=`) or read a customer and their store credit | staff |
| `POST /api/pos/customers` | `command_id?`, `name`, `email?`, `phone?`, … | staff |
| `POST /api/pos/stored-value/issue` | `command_id`, `kind`, `amount_cents`, `reason`, `customer_id?` (flagged) | staff (approval when on) |
| `POST /api/pos/stored-value/:id/adjust` | `command_id`, `delta_cents`, `reason` (flagged) | staff (approval when on) |
| `POST /api/pos/stored-value/:id/replace` | `command_id`, `reason` | manager, owner |
| `POST /api/pos/stored-value/:id/cash-out` | `command_id`, `register_id`, `code` or `code_token`, `reason?` (Quebec `<= $5.00` only) | staff |
| `POST /api/pos/stored-value/:id/resolve-restore` | `command_id`, `delta_cents?`, `reason` (flagged active accounts only) | manager, owner |
| `GET /api/stored-value/accounts` | `?kind=&open_only=&restore_flagged=` | manager, owner |
| `GET /api/stored-value/summary` | total owed by kind, flagged counts, and any restore warning | manager, owner |
| `GET /api/stored-value/flagged` | flagged manual issuances and balance corrections | manager, owner |
| `POST /api/stored-value/restore-warning/acknowledge` | `{}` (once no accounts remain restore-flagged) | owner |

- **Selling and topping up:** a sale line with `stored_value: {action: "issue" | "top_up", account_id?}` carries `tax_class: "zero"`, quantity 1, at least `$1.00`, no discount, no expiry, and no fees, and cannot be paid with stored value (`409 stored_value_cannot_buy_gift_card`). `POST /api/pos/sales` mints an 80-bit Crockford Base32 card code (`XXXX-XXXX-XXXX-XXXX`), stores only its SHA-256 hash and last 4 characters, and returns the full code once in `issued_cards` for the card's own slip (`giftCardSlipModel`). Full codes never appear in lists, logs, errors, backups, or sale/refund receipts.
- **Manual value and corrections:** adding value with no sale and correcting a balance need a reason and are flagged. With the `stored_value` approval setting on, they need someone who may approve (`409 approval_needed`), and the ledger entry records `approved_by`.
- **Spending:** `stored_value` tenders work alongside cash and card in exact cents (5-cent rounding stays for cash only) and require a connection. Spending a gift card requires the single-use, actor-bound `code_token` minted by `POST /api/pos/stored-value/lookup` (`409 card_code_required`). Two tills racing on the same balance are serialized in one SQLite transaction: one gets `201` and the other gets `409 insufficient_balance`.
- **Refunds and no cash-out loopholes:** stored value paid on a sale returns to stored value first (card refunds cannot displace it: `409 stored_value_first`; cash is allowed and recorded as `stored_value_as_cash_cents`). Returning an unused gift card goes back the way it was paid for and never for more than is left on it (`409 gift_card_used` once spent). Any customer may choose store credit in place of cash or card.
- **Lost cards and wrong guesses:** wrong card code lookups are limited (5 per staff member / 20 store-wide in 15 minutes -> `429 too_many_attempts` with `Retry-After`). Replacing a lost card moves the exact balance to a fresh code and stops the old code (`409 card_replaced`).
- **Quebec small-balance rule:** under Quebec's *Consumer Protection Act* (CQLR c P-40.1, s. 187.5; Regulation r. 3, s. 79.5), a Quebec store may cash out a gift card with a remaining balance of $5.00 or less upon request (`POST /api/pos/stored-value/:id/cash-out`, requiring the card code or lookup token). Any signed-in staff member may do it, however the card was paid for, with no approval, because the customer is owed it. Other Canadian provinces and territories have no statutory small-balance cash-out mandate and refuse this route (`409 cash_out_not_allowed`).
- **Customers and migration:** store credit reuses the existing `customers` table and requires a non-empty customer name. Store credit imported through `@endpaper/migration` writes into the same ledger.

A till screen needs: online-only checks for stored-value sales and lookups, the card lookup modal (POST body, never query string), the printable gift card slip (`giftCardSlipHtml`) shown once on issue/replace, customer picker/quick-create for store credit returns, and the Quebec ≤ $5 cash-out button when `store.province === "QC"`. An admin screen needs: the liability summary, account list and ledger history, flagged adjustments review queue, manual issue/adjust/replace forms, and the post-restore warning banner with per-account resolution.

## Receiving deliveries

Stock goes up only when someone counts the books. A supplier's shipping notice (856) shows what should be in the box; it never changes stock.

| Request | What it does |
|---|---|
| `GET /api/receiving/open?limit=&cursor=` | Sent orders with copies still to count, newest first |
| `GET /api/receiving/open/:id` | One order, book by book: ordered, expected from shipping notices, counted and outstanding |
| `POST /api/receiving` | Add a count to stock |
| `GET /api/receiving/receipts?order_id=&limit=&cursor=` | Past counts, newest first, for one order or all. Also **Past counts** in the admin |
| `GET /api/receiving/receipts/:id` | What one count added |
| `POST /api/receiving/receipts/:id/void` | Cancel a count. A manager or the owner |

```bash
curl https://books.example.com/api/receiving -H "authorization: Bearer $OWNER_KEY" -H "content-type: application/json" \
  -d '{"command_id": "count-0001", "order_id": "…", "reference": "Packing slip 12", "lines": [{"isbn13": "9780000000019", "quantity": 2}]}'
```

- A practice (`sandbox`) supplier sends no books, so its orders are not listed here and cannot be counted (409 `practice_order`).
- `command_id` names one count. It answers 201 when recorded. Sending the same count again answers 200 with the same receipt and adds nothing; a different count under the same id is refused.
- Leave out `order_id` for a delivery with no purchase order, including extra copies for a finished order.
- Books that are not on the order, such as extras and substitutes, can be counted against it.
- More copies of an ordered book than are due is a difference on the order (`COUNTED_OVER_ORDER`). It keeps the order from completing unless the supplier's shipping notices (856) say that many shipped.
- Cancelling a count takes its copies off stock and off the order, which may then need counting again. It happens once; a repeat answers 200 and changes nothing. If a stock file was imported since the count, the request must say `"stock": "take"` (take the copies off) or `"stock": "keep"` (leave stock as the import set it), or it is refused with 409 `stock_imported`; otherwise `stock` may be left out and means `take`. Stock goes below zero if copies were sold since, and a book the count added stays in the catalogue. Its `command_id` stays used.
- A book already in the catalogue keeps its details. A `price_cents` or `tax_class` that differs from the item's is refused; leave it out. A manager or the owner can give a `tax_class` to an item that is waiting for one. A different `title` is ignored, since supplier and store titles rarely match.
- An item with no ISBN whose SKU is the counted ISBN, in its 10 or 13 digit form, is that book: the count gives it the ISBN and keeps its SKU. If two items share it, nothing is added until the catalogue is fixed.
- Copies go to the location that holds the most. An item that was never counted becomes counted.
- A book missing from the catalogue is added to it. Its title and price come from the line (`title`, `price_cents`), or from the order when it has a description and a Canadian list price. Without a `tax_class` (`book`, `standard` or `zero`), the till and shop leave it out until you [settle one](#importing-a-catalogue).
- One problem in any line means nothing is added.

## Online store

Publishing in the setup wizard opens the shop at `/`, in English and French. Before that, visitors see a closed page. It lists every item with an ISBN and a settled tax class. Items with none free on the shelf are shown as special orders. A store that is not registered for GST/HST charges neither, nor QST in Quebec unless it entered a QST number. While the sales tax step is unanswered, a published shop is closed and says so. Sending a checkout again returns the first order, or says it was already placed if the customer or the items differ or that order is already collected or cancelled.

There is no payment adapter yet, so in-stock copies are held for pickup, paid at the shop, and no payment is taken online. Placing an order holds its in-stock copies in one transaction so two shoppers cannot both claim the last copy; a second shopper is told plainly before placing and can order it as a special order. The till is never blocked from selling a held copy: if shelf stock drops below held copies, the online order is flagged on Overview and on its order page without being cancelled automatically, and active orders still waiting after 7 days are pointed out. Marking an order ready holds any special-order copies that have come in, and is refused while a counted copy is not free on the shelf. A title never counted is held too, so its first count does not offer that copy again. Collecting or cancelling an order ends its hold. Ring up the sale, then mark the order collected right away: in between it may show as short of stock if no spare copy is left. Orders appear under **Online orders** in the admin, or `GET /api/shop/orders` and `GET /api/shop/orders/:id`; any signed-in staff member can mark one ready for pickup (`POST /api/shop/orders/:id/ready`) or close it (`POST /api/shop/orders/:id/close` with `{"outcome": "collected"}` or `"cancelled"`).

Online orders use the store's email setup to send **order received** and (when staff press Ready for pickup) **ready for pickup** to the shopper in English or French matching their page, and **new online order** to the store. Emails are plain text plus simple HTML with no tracking. An order is never refused or delayed if email fails or is not set up: deliveries run asynchronously, retry with backoff, and surface failures in admin (with a retry button for failed sends); pressing Ready twice sends once, and admin says when no email service is set up.

Public storefront endpoints are rate-limited in the Worker out of the box across English and French (`/checkout` POST at 20/min, `/search` at 60/min, `/sitemap.xml` at 10/min), returning a plain 429 page with `Retry-After: 60` and storing no full visitor IP addresses (visitor keys are one-way SHA-256 hashes of `cf-connecting-ip` scoped per store and endpoint). We chose Cloudflare's native Workers Rate Limiting bindings (`bindings.rateLimit` in `cloudflare.config.ts`) rather than Durable Object counters or WAF rules because the binding is generally available on both the Workers Free and Paid plans at $0 extra charge (counting only as normal Worker invocations), runs at the edge before `BusinessDO` so refused requests never reach `BusinessDO` (finding the store by hostname comes first, and on a cache miss reads the tenant registry), and needs no extra zone or dashboard setup; its per-edge-location counters are approximate rather than globally strict, which is the right trade-off for abuse protection on public browse and checkout routes.

Categories, events, shipping, cover images and opening hours are not stored yet, and gift cards are not yet offered online, so the shop leaves them out.

## Books

With the BorealBooks export turned on in the setup wizard, each day's till sales and refunds become one balanced `books.posting_batch/1` journal. The owner checks and files it under **Books** in the admin, and BorealBooks collects it with the owner key, or the key of someone with the owner role.

| Request | What it does |
|---|---|
| `GET /api/books/journal?date=YYYY-MM-DD` | The latest filed revision, or 404 when nothing is filed |
| `…&revision=N` | One filed revision |
| `…&draft=1` | What filing now would contain |
| `…&format=csv` or `&format=envelope` | As a spreadsheet, or as `{status, revision, filed_at, reason, payload_sha256, batch}` |
| `GET /api/books/journal/revisions?date=` | Every filing of that day, newest first |
| `POST /api/books/journal/file` | File a day: `{"date", "reason", "command_id"}`. Add the draft's `payload_sha256` as `"draft_sha256"` to file only what you looked at. |
| `POST /api/books/journal/notify` | Send the notice for `{"date", "revision"}` again |
| `POST /api/books/webhook` | `{"url", "secret"}` for signed `journal.filed` notices. A blank `url` turns them off. |

- The plain answer is the contract's batch and nothing else, because a reader checks its hash and refuses unknown fields. Its `final` field is true only when filed. The `x-journal-status`, `x-journal-revision` and `x-journal-payload-sha256` headers say the same, and `format=envelope` puts the status in the JSON in words.
- A filed revision never changes. If a till that was offline sends a sale later, or a refund, a cash drawer change or a gift card or store credit correction or cash-out is recorded for a day already filed, the page says so, as does the overview's list once that day is over, and filing again adds the next revision.
- Refunds on a day appear on that day's journal with reversed debit/credit signs for revenue, each tax component, POS rebates, cash, card, and cash rounding.
- A filed day cannot be filed again under a different store identifier or legal entity, because BorealBooks would count it twice.
- Repeating a filing with the same `command_id` returns the first answer. Filing before the day is over needs `"confirm_provisional": true`.
- Lines name what the money is, such as `till_cash` or `tax_component`. BorealBooks decides which accounts they go to.
- Tax that the current rules do not reproduce is not split by class. It is listed as `mixed`, on a separate line for each rate, with a rule such as `NS@15%`.
- [Cash drawers](#cash-drawer) add the day's cash in (`till_cash` against `cash_drop`), cash out (`cash_paid_out`) and the over or short of drawers counted that day (`cash_over_short`). A day already filed is listed to be filed again when cash in or out, a late cash sale, or a close or correction that changes the over or short alters its figures.
- [Gift cards and store credit](#gift-cards-and-store-credit) post gift card sales and top-ups as `stored_value_issue` credit (not revenue), redemptions as `stored_value_redeem` debit, refunds to stored value as `stored_value_issue` credit, returned unused gift cards as `stored_value_issue` debit, manual adjustments against `stored_value_adjustment`, and Quebec small-balance cash-outs against `till_cash` and `rounding`. A manual issue, adjustment or cash-out recorded for a day already filed lists that day to be filed again.
- Online orders are paid at the till, so their money is in the till sales. They are not posted a second time.
- A notice is sent once when a day is filed. If it fails, the filing stands, and the page offers to send the notice again.

## Daily email

At 8:00 store time, a store with something waiting gets one email at its contact address: held files, orders with no reply after three days, books not counted two weeks after the last document or count (for up to three months), items that need a tax class, and the rest of the overview's list. On a clear day nothing is sent.

It uses the email service chosen in the setup wizard, and the contact address is also the sender, so the service must be allowed to send from it. Resend and Postmark are built in. For SES or SMTP, override `email` in your own `BusinessDO`, as for SFTP. An email that is refused shows up in the overview. One that may have arrived is not sent again unless the service removes duplicates, as Resend does.

## Setup wizard

Eight steps: store profile, sales tax, brand, catalogue, services, suppliers, bookkeeping and publish. Tax examples come from `@endpaper/domain`, for all 13 provinces and territories. Service settings are checked against `@endpaper/contracts`, and secrets are sealed and never shown again.

The sales tax step asks whether the store is registered for GST/HST. Changing the province asks that step again. The store stays published, but the shop is closed until the step is saved.

The wizard saves the choices. The adapters that take payments and ship parcels are not part of this package.

## What it costs to run

Durable Objects bill each SQLite row visited. Lists and most shop pages read one page from an index, the list of orders to count also reads each listed order's lines, a shop search visits its matches, the work queue reads only open items, a journal reads one day's sales and refunds, and a store with nothing due has no alarm. One with an email service wakes at least once a day. An import preview, an import and a till catalogue download each read the whole catalogue. Answers from an active store carry `x-endpaper-rows-read`; the health check, the operator API, redirects to HTTPS and answers for an unknown, suspended or closed store do not. The tests fail a query that scans a table that grows.

## Tests

`npm test` runs the services on Node's SQLite, and the bundled Worker in the Workers runtime through Miniflare. Neither uses the network.
