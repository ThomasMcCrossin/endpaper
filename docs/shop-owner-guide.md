# Getting started with Endpaper (for bookstore owners)

This guide is written for someone running an independent Canadian bookstore. It walks through what Endpaper does today, what is not built or connected yet, and how to set up a store, bring in books, place and receive your first supplier order, make your first sale, and keep backups.

All examples in this guide use made-up store, supplier, and book details (such as **Northern Leaf Books**, **Maple Book Distribution**, and **Harbour Press Distribution**).

> **Note:** This guide describes what the Endpaper software does. It does not give cost, legal, or tax advice. Check tax registration, tax classes, bookkeeping, and record-keeping questions with your own accountant or advisor.

---

## What Endpaper does today

- **Store setup and Canadian sales tax:** Guides you through setting up your store profile, Canadian sales tax for all 13 provinces and territories (including provincial rebates on printed books where applicable, and both GST/HST-registered and unregistered stores), online storefront branding, email, suppliers, and optional accounting export.
- **Supplier ordering and EDI:** Writes and sends X12 CBISAC 4010 purchase orders (850) and reads supplier confirmations (855), shipping notices (856), invoices (810), and receipts (997). Supports a built-in practice supplier for learning, **By hand** file download/upload, and **Automatic (SFTP)** exchange. Includes **Friday Reorder** for weekly reorder suggestions, **Close open copies** (closing short), and an **Overview** queue showing what needs attention.
- **Receiving deliveries into stock:** Counts books into stock against sent live purchase orders or as a **Delivery without an order**, tracks **Past counts**, and lets you cancel a mistaken count.
- **Browser till (`/pos/`):** Runs in a web browser at the counter, scans barcodes or searches by ISBN/SKU/title, allows manual item entry and line discounts, takes cash (with 5-cent cash rounding) and records card approval codes from a separate terminal, prints 80 mm receipts in English or French through your browser, and keeps selling when the internet drops, sending each sale once when you reconnect.
- **Online store (`/`):** Server-rendered public website in English and French that works without JavaScript. Holds in-stock copies for pickup, marks out-of-stock titles as special orders, and lists orders under **Online orders** in the admin.
- **Optional email notifications:** Using **Resend** or **Postmark**, sends a daily 8:00 AM summary email to your store when items need attention, plus order-received and ready-for-pickup emails for online orders.
- **Staff sign-in keys:** Gives each staff member their own sign-in key under **Staff** so orders, delivery counts, and sales record who did what.
- **Bookkeeping export (`Books`):** Builds a balanced daily journal of till sales for **BorealBooks**, downloadable as JSON or CSV.
- **Backups (`Backups`):** Downloads your whole store as one compressed file, restores from a backup file (stopping supplier sending until control numbers are confirmed), and keeps automatic daily copies if your host configured Cloudflare R2 backup storage.

---

## What Endpaper does not do yet

Endpaper is still being built. The items below are **not built or not connected yet**:

- **No cash drawer, gift card, or store credit screens exist today.** Neither the till nor the admin has screens for opening/closing/counting a cash drawer, or selling, redeeming, or managing gift cards or store credit. Refunds are made on the till (see [Refunding a sale](#refunding-a-sale)); the admin has no refund screen.
  - **Who may refund is set per person.** On the **Staff** page the owner gives or takes **may refund** and **may approve**. Everyone may refund to start with; owners and managers may approve.
- **Online payments are not connected yet.** In **Store setup**, **Stripe** and **Stripe Connect** show as **Not connected yet**. Online orders hold books for pickup and are paid at the shop; no money is taken online.
- **Card terminals are not connected to the till yet.** Take card payments on your standalone terminal and type the approval code into the till.
- **Shipping is not connected yet.** In **Store setup**, **Canada Post**, **Freightcom**, and **ClickShip** show as **Not connected yet**. The online store is pickup in store only, with no shipping rates or labels.
- **Only Resend and Postmark email work out of the box.** **Amazon SES** and **SMTP server** show as **Not connected yet** in **Store setup** unless whoever hosts your store adds them.
- **No web upload screen for CSV imports, and no ONIX feeds yet.** Choosing **Spreadsheet file (CSV)**, **Bookmanager export**, or **Publisher feeds (ONIX)** in **Store setup** only records your preference. Importing CSV files today uses a command-line dry-run tool and the store's owner API (which someone technical usually runs for you), and ONIX / BiblioShare feed loading is not built yet.
- **No catalogue editor screen yet.** There is no admin page to browse, edit, or delete all titles or adjust stock counts by hand. Books enter through CSV import or **Receive stock**, and items missing a tax class are settled on **Set sales tax**.
- **Other till features not built yet:** No separate void screen or refunds without a receipt; no customer accounts, deposits, or special orders on the till; no tax-exempt customer sales or out-of-province sales on the till; no stock levels shown on the till; no direct thermal printer commands (receipts use your browser's print dialogue, formatted for 80 mm paper); and the till interface is in English only (receipts can print in English or French).
- **Online store items not built yet:** No categories, events, book cover images, opening hours, gift cards, or customer accounts.
- **Other EDI networks and accounting tools:** Built-in automatic EDI uses **SFTP** only (no PubNet or AS2 adapters yet). Closing copies short updates Endpaper only and does not notify the supplier. Bookkeeping export under **Books** is built for **BorealBooks** (plus JSON/CSV download) and covers daily till sales rather than supplier invoices (810) or other accounting suites.

---

## What you need before starting

### 1. A running Endpaper store and your owner key

Someone technical needs to deploy Endpaper (or run it locally for testing) and create your store. Developer setup instructions are in [`packages/worker/README.md`](../packages/worker/README.md).

They will give you two things:

1. **Your store's web address** (for example, `https://books.example.com`, or `http://localhost:…` on a local copy).
2. **Your owner sign-in key**, which is shown only once when the store is created. Save it somewhere private, such as a password manager.

### 2. Your bookstore's details

Have these handy before opening **Store setup**:

- **Store name** and **Legal business name**
- **SAN (Standard Address Number):** your 7-character bookstore identifier used by book suppliers (for example, `100-0012`) and your **EDI mailbox ID** (usually `S` followed by your SAN, such as `S1000012`)
- **Province or territory** and **Time zone**
- **Street address**, **City or town**, **Postal code**, **Phone**, and **Contact email**
- **Sales tax details:** whether your store is registered for GST/HST, your **GST/HST number** if registered (for example, `123456782RT0001`), and any **Provincial tax number** (such as your QST number in Quebec)

### 3. Your suppliers' details (when ready for live orders)

- Each supplier's 7-character **SAN**, confirmed directly with them before sending real orders.
- If you will exchange files automatically by **SFTP**, ask the supplier for:
  - SFTP **Server address** and **Port** (usually `22`)
  - **Username** and either a **Password** or SSH public-key onboarding (where you send them a public key and paste the **Private key** into Endpaper)
  - Their **Server fingerprint** (`SHA256:…`) — or leave it blank and inspect it during **Test connection** on first use
  - Exact folder paths on their server: **Folder they send to you** (inbound), **Folder you send to them** (outbound), **Folder for finished files** (archive), and optionally **Folder for refused files** (rejected)

### 4. Optional accounts and files

- **CSV exports from your previous system** (catalogue, inventory, customers, store credit — exported as `.csv`, not `.xlsx`).
- **Resend** API key or **Postmark** server token (optional, for automatic emails). Endpaper sends from your **Contact email**, so your email service must be set up to send from that address.
- **BorealBooks** store identifier and legal entity reference (optional, if you use BorealBooks).

### 5. Counter equipment

- A computer or tablet with a modern web browser (your live store should use HTTPS so the browser till can install and work offline).
- A USB or Bluetooth barcode scanner if you use one (optional; you can also type ISBNs, SKUs, or titles).
- A standalone card payment terminal if you accept cards.
- A receipt printer supported by your browser if you print paper receipts (formatted for 80 mm paper).

---

## Step 1: Sign in and finish Store setup (in order)

Open `/admin/login` at your store's web address (for example, `https://books.example.com/admin/login`). Paste your owner key into **Sign-in key** and click **Sign in**.

On a new store, Endpaper opens **Store setup** at Step 1 of 9. Follow the steps in order. You can return to any step later by clicking **Store setup** in the left menu.

### 1. Store profile (`/admin/setup/profile`) — required

Enter your **Store name**, **Legal business name**, **SAN**, **EDI mailbox ID** (leave blank to default to `S` + your SAN), **Province or territory**, **Time zone**, optional address and phone fields (which appear on receipts and your online store), and **Contact email**. Click **Save and continue**.

- Once you prepare your first outgoing supplier file, your **SAN** and **EDI mailbox ID** cannot be changed on this screen because suppliers identify your store by them.
- If you change your **Province or territory** later, Endpaper clears the **Sales tax** step and closes the online store until you check and save **Sales tax** again.

### 2. Sales tax (`/admin/setup/tax`) — required

Endpaper displays **What customers in \<your province or territory\> will pay** with sample calculations for **A printed book** and **Other goods (cards, gifts)** under both headings:

- **If your store is registered for GST/HST**
- **If your store is not registered for GST/HST**

Review the sample amounts (and check with your accountant if anything looks wrong), then:

1. Choose **Registered for GST/HST** or **Not registered: charge no GST or HST**.
2. Enter your **GST/HST number** if registered, or leave it blank if not registered.
3. Enter your **Provincial tax number** if applicable. (In Quebec, if you are not registered for GST/HST, Endpaper charges QST only when a QST number is entered here.)
4. Tick **I have checked these taxes and they are right for my store** and click **Save and continue**.

Until this step is saved, the till cannot download its catalogue and the online store will not open.

### 3. Brand (`/admin/setup/brand`) — required

Enter **Name shown to customers**, an optional **Short line under the name (optional)**, and pick an **Accent colour**. Endpaper checks that the colour is dark enough to read clearly against white and asks for a darker one if it is too light. Click **Save and continue**.

### 4. Catalogue (`/admin/setup/catalogue`) — optional

Choose **Start empty**, **Spreadsheet file (CSV)**, **Bookmanager export**, or **Publisher feeds (ONIX)**, then click **Save and continue** (or **Skip for now**).

- **Important:** This step only saves your preference. There is no CSV upload screen here yet, and ONIX feeds are not built yet. See [Bringing in books and stock](#step-3-bringing-in-books-and-stock) below for how books actually enter Endpaper today.

### 5. Payments, email and shipping (`/admin/setup/providers`) — optional

Review the three sections and click **Save and continue** (or **Skip for now**):

- **Taking payments:** Leave **Practice payments (no money moves)** selected. **Stripe** and **Stripe Connect** are **Not connected yet**.
- **Sending email:** Choose **Practice email (nothing is sent)**, **Resend**, or **Postmark** (enter your API key or server token; keys are stored encrypted and never shown again). **Amazon SES** and **SMTP server** are **Not connected yet** unless your host added them.
- **Shipping parcels:** Leave **Practice shipping (no labels are bought)** selected. **Canada Post**, **Freightcom**, and **ClickShip** are **Not connected yet**.

If your host has not configured a credential key on the server, Endpaper displays a notice and allows only the practice choices until that key is set.

### 6. Suppliers (`/admin/setup/suppliers`) — required

Endpaper lists distributors from its built-in directory plus **A supplier not listed here** at the bottom.

1. Tick at least one supplier. To practice safely first, you can tick **A supplier not listed here**, enter a made-up name (such as `Maple Book Distribution`) and a valid SAN (such as `200-0024`), and leave **Mode** set to **Practice**.
2. Click **Save and continue**.

What happens when you save:

- A supplier added in **Practice** mode uses the **Built-in practice supplier** and is switched on automatically so you can test the whole ordering flow without sending real files.
- A supplier added in **Live** mode starts in **By hand** mode and stays off until you confirm their SAN (and test SFTP, if you switch them to **Automatic (SFTP)**) under **Suppliers**.

### 7. Accounting (`/admin/setup/accounting`) — optional

Choose **No export** or **BorealBooks** (entering **Store identifier in BorealBooks**, **Legal entity reference**, and **Export from this date**), then click **Save and continue** (or **Skip for now**).

When **BorealBooks** is turned on, the **Books** page in the left menu builds one balanced daily journal entry for each day's till sales.

### 8. Till PINs (`/admin/setup/pins`) — optional

Choose how a [trusted till](#trusted-tills-and-pins) knows who is using it, and pick your own PIN.

- **Staff type a PIN to use the till** is on for a new store.
- **PIN length:** **6 digits (recommended)** or **4 digits**. Everyone uses the same length.
- **Lock the till after this many quiet minutes:** 1 to 60.
- **Your own PIN:** type it here. Give other people theirs later on the **Staff** page.

### 9. Publish (`/admin/setup/publish`)

Check the setup checklist: every required step should show **Done**. Click **Publish my store**.

Endpaper shows **Done: Your store is published.** and **Published — Your online store is open.** Visitors to your store's web address now see your bilingual online store instead of the closed-store page.

---

## Step 2: Add staff (optional)

Open **Staff** in the left menu (`/admin/staff`) so each person who works in the shop has their own sign-in key instead of sharing the owner key.

1. Under **Add someone**, enter **Name**, **Email**, and **Role** (**Associate**, **Manager**, or **Owner**).
2. Click **Add and make their key**.
3. Endpaper shows their **Sign-in key** once (**Copy it now. It is not shown again.**). Give it to them privately. They sign in at `/admin/login`.
4. To edit someone, replace a lost key, or remove access later, click **Manage** beside their name. You can **Save changes**, **Make a new key** (which stops the old key immediately), or **Deactivate** them. Staff are deactivated rather than deleted so past records keep their name; someone reactivated needs a new key.

On the back-office screens that exist today:

- **Associate:** writes draft orders, counts deliveries, uses the till for sales, and handles online orders.
- **Manager:** everything an associate does, plus prepares/releases/retries/cancels supplier files, deals with held files and receipts owed, cancels delivery counts, and settles tax classes.
- **Owner:** everything a manager does, plus manages **Staff**, **Suppliers**, **Store setup**, imports, **Books**, and **Backups**, and releases the hold after a backup restore.

> **Refunds and approval:** On a person's page the owner can give or take **may refund** and **may approve**. Every role may refund to start with; owners and managers may approve. Asking for approval (refunds; gift cards and store credit; cash drawer) is off to start with. It can be switched on under **Approvals** on the **Staff** page once one person who may approve has a PIN.

### Trusted tills and PINs

A trusted till is a counter computer that works without anyone's sign-in key. It can sell and refund, and can never open the back office.

- **Make one:** sign in to the office on the till computer itself, open **Staff**, and under **Tills** press **Use this computer as a till**. You are signed out of the office there.
- **Give people PINs:** on the **Staff** page, type one for each person, or press **Make a PIN for them** (or **Make a PIN for me** for your own), which shows it once. No two people can have the same PIN.
- **Unlock the till:** when PINs are turned on, the till opens to a number pad with no name list. Enter your PIN (on the screen or a physical keyboard); it signs you in on the last digit and shows your name in the top bar. Who is signed in lives only in that page: reloading or reopening the till always starts locked, and nothing else can change the person on the page. Any open sale or kept refund carries on under whoever unlocks the till next.
- **Lock the till:** press **Lock** in the top bar. The till also locks itself after the quiet minutes you chose. **Lock** and the quiet-time lock are off while a refund request, a card step, or a part payment is open, and nothing waits to lock later. Whenever the till locks, including when the server forces a lock (for example the till, its PINs, or its settings changed elsewhere, or the till was removed), the page hides the till, sends the lock, and reloads at once. Anything already saved on the device comes back after the reload: the open sale, a kept refund, and unsent sales. If there is no connection and the page has no offline copy, the till shows **Locked. Reconnect to continue.** and reloads when the connection returns.
- **One window at a time:** the till runs in one browser window at a time. A second window shows **This till is open in another window. Use the other window.** and starts by itself when the first closes.
- **Change your PIN:** while signed in online, press **Change PIN** in the top bar, enter your current PIN, then enter your new PIN twice.
- **Working offline:** once a till has opened online, it keeps hashed copies of active PINs so staff can unlock it without the internet for **sales only**. Queued sales still carry who rang them and still send even while the till is locked. After reconnecting, an offline-signed-in page stays signed in and keeps its sales under that person, even if the till's change number moved; it reloads only if that person was removed or deactivated, their PIN changed or was taken away, PINs or PIN length changed, or the till was removed. Refunds and approvals need a connection; after an offline PIN, reconnect and enter your PIN online again before refunding or approving.
- **Approvals:** when approval is turned on for refunds, the till asks for an approver's PIN on the same number pad.
- **PINs off:** if you turn PINs off, the till shows no number pad and no Lock button and simply sells. If PINs are turned back on, the till locks and reloads to the number pad. A refund made while PINs are off is sent as the till itself, so it is refused once PINs are on and someone has unlocked.
- **Lost or stolen till:** remove it under **Tills**, then give everyone a new PIN. A till keeps what it needs to check PINs while the internet is down, so someone who can get into the computer itself could work them out. 6 digits is much harder than 4.
- **Wrong PINs:** after five in a row the till makes everyone wait before the next try (30 seconds, then 60 seconds for each further wrong try; more than 20 in an hour wait 60 seconds each). The same rule applies offline. Someone already signed in carries on.

---

## Step 3: Bringing in books and stock

Books enter Endpaper in two ways today: by counting them in through the admin screens, or by importing CSV files through the owner API. (ONIX / BiblioShare feeds are not built yet, and there is no CSV upload form in the admin yet.)

### Option A: Add books directly in the browser (`Delivery without an order`)

If you are starting with a small selection or testing Endpaper:

1. Click **Receive stock** in the left menu (`/admin/receiving`), then click **Delivery without an order** (`/admin/receiving/new`).
2. Under **Books**, fill in a row for each title:
   - **ISBN** (10- or 13-digit ISBN; Endpaper converts ISBN-10 to ISBN-13)
   - **Title**
   - **Copies**
   - **Sales tax:** choose **Book**, **Standard rate**, **Zero-rated**, or leave as **Not set**
   - **Selling price** (for example, `24.95`)
3. Fill in **Packing slip number or note (optional)** if you want a reference (for example, `Opening shelf count`).
4. Click **Add to stock**.

Endpaper shows the count receipt (`Counted delivery`) with **Added**, **On shelf**, **Held**, and **Free to sell**, and marks newly added books **New in catalogue**.

### Option B: Import CSV files from your old system

If you are moving an existing catalogue, stock counts, customers, or store credit balances from another bookstore system:

1. Export your files from the old system as **CSV** (not Excel `.xlsx`). Make sure ISBNs are saved as text so a spreadsheet does not turn them into scientific notation such as `9.78E+12`.
2. Ask whoever hosts or supports your Endpaper store to run a **preview** first, then **apply** the plan:
   - They can test the files locally without touching your store using `@endpaper/migration` ([`packages/migration/README.md`](../packages/migration/README.md)).
   - To load them into your live store, they call `/api/import/preview` (which reads the files, maps columns, reports any errors or warnings, and writes nothing) and then `/api/import/apply` with the preview's `plan_id` (see [`packages/worker/README.md`](../packages/worker/README.md#importing-a-catalogue)).
   - There is no admin screen to upload CSVs yet.

Keep these rules in mind before importing:

- **What is imported:** catalogue (titles, ISBN/SKU, authors, prices, format), inventory (opening stock counts, location, unit cost), customers, and store credit opening balances.
- **What is not imported:** sales history, past supplier orders, suppliers, special orders, gift cards, and loyalty points.
- **Size limit per import:** up to 4 MB and 25,000 lines per call. For larger catalogues, import in parts: titles before their stock, customers before their store credit, and all stock lines for one title in the same part.
- **Opening balances replace, not add:** stock and store credit imports set opening balances rather than adding to existing counts, and an applied import cannot be undone. **Download a backup first** if your store already has data.
- **Do not ring up sales between preview and apply:** if anything touched by the import changes after the preview, Endpaper refuses the apply so sales are never overwritten; preview again.

### Settling items that need a tax class (`Set sales tax`)

Some items (such as audiobooks or non-book items in a CSV, or books received with **Sales tax** left as **Not set**) cannot be assigned a sales tax class automatically.

- Those items are in stock, but **neither the till nor the online store will offer them** until their tax class is set.
- **Overview** flags them under **Needs you** as **Tax class needed** with a **Set sales tax** button, and a count receipt banner also links to **Set sales tax** (`/admin/catalogue/tax-review`).
- On **Set sales tax**, choose **Book**, **Standard rate**, or **Zero-rated** for each item and click **Save**.

---

## Step 4: Your first supplier order

### Practice first with a Practice supplier

If you added a **Practice** supplier during **Store setup** (such as `Maple Book Distribution`, SAN `200-0024`), run a practice order first to see every screen without ordering real books:

1. Click **Orders** in the left menu (`/admin/edi/orders`), then click **Write a new order** (`/admin/edi/orders/new`).
2. Choose your **Supplier** (it will show `(Practice)`).
3. Leave **PO number** blank to let Endpaper assign the next number automatically (starting at `PO-1001`), or type your own. Check **Order date**, **Currency** (`Canadian dollars` or `US dollars`), and **If a title is out of stock**.
4. Add books in either way:
   - Type into **Titles**: **ISBN-13**, **Title**, **Copies**, **Price type** (**List price** or **Net price**), and **Price each**.
   - Or paste ISBNs into **Paste a list**, one per line (for example, `9780000000019, 3`), and click **Check titles**. Endpaper fills in matching titles and Canadian list prices from your catalogue.
5. Click **Save draft**. Nothing is sent from this screen.
6. On the draft order page (`Order PO-1001`), review the lines and click **Prepare to send** (or go to **Orders**, pick **Drafts for \<Supplier\>**, tick several drafts to combine them, and click **Prepare to send**).
7. Endpaper freezes the 850 purchase order file and opens it under **Sent** (`Purchase order (850) to …`). Nothing has left yet. Click **Release practice order**.
8. With the built-in practice supplier, Endpaper sends the order and collects its 4 simulated replies (997 receipt, 855 confirmation, 856 shipping notice, and 810 invoice) right away, showing a banner such as `Done: 1 file sent. Collected 4 replies from Maple Book Distribution.`
9. Open the order again (and check **Shipments** and **Invoices** in the left menu) to see **Ordered**, **Confirmed**, **Shipped**, **Counted**, and **Billed** side by side, plus the **Paper trail** at the bottom.

### Setting up and ordering from a Live supplier

When you are ready to send real orders:

1. Open **Suppliers** in the left menu (`/admin/edi/partners`) and click **Add a supplier** (or click **Set up** next to a distributor in the **Distributor directory**).
2. Under **Who they are**, enter **Supplier name**, **Their SAN**, and **Mailbox ID** (leave blank for `S` + SAN), and select **Live** under **Practice or live**.
3. Under **How files travel**, choose how you will exchange files with this supplier:
   - **By hand:** You will download each prepared EDI file and upload it on the supplier's website, and upload their reply files on **Received** (`Upload a file a supplier gave you` → **Upload and read**).
   - **Automatic (SFTP):** Enter **Server address**, **Port** (usually `22`), **Username**, **Sign-in method** (**Password** or **Private key** plus optional **Key passphrase**), optional **Server fingerprint**, and the four folder paths (**Folder they send to you**, **Folder you send to them**, **Folder for finished files**, and optional **Folder for refused files**). Leave **Allow older SSH ciphers for this supplier** off unless a connection test tells you their server requires older encryption.
4. Under **What they handle**, check the documents you exchange, whether **They accept several orders in one file**, whether to **Send a receipt (997) as soon as their files arrive**, **Check their mailbox every (minutes)** (for SFTP), and optional **Minimum order, CAD (optional)** (shown on **Friday Reorder**).
5. Click **Add supplier** (or **Save changes**).
6. **If using Automatic (SFTP):**
   - Click **Test connection**. This is read-only and sends or deletes nothing. It checks four things: **Reached server**, **Fingerprint**, **Signed in**, and **Folders**.
   - If you left **Server fingerprint** blank, Endpaper stops before signing in (never sending your password or key), displays the server's `SHA256:…` fingerprint, and asks you to verify it with the supplier and click **Confirm this fingerprint and save**. Then click **Test connection** again to verify sign-in and folders.
   - If a server's fingerprint ever changes later, Endpaper stops before signing in and warns you. Confirm the change with the supplier before updating the fingerprint and re-entering your password or key.
7. Confirm the supplier's SAN directly with them, click **I confirmed SAN \<SAN\> with them**, and click **Switch this supplier on**.
8. Write a draft order on **Orders → Write a new order**, click **Save draft**, then **Prepare to send**.
9. On the prepared file under **Sent**, Endpaper warns **This is a real order. Once released, \<Supplier\> will ship and bill it.** Click **Send real order to \<Supplier\>**:
   - **Automatic (SFTP):** Endpaper sends the file automatically. Replies arrive on your polling schedule or when you click **Check their mailbox now** on the supplier's page.
   - **By hand:** Click **Download file**, upload that file on the supplier's portal, then return here and click **I uploaded it: mark delivered**.

### Helpful safeguards while ordering

- **Sending never guesses:** If a connection drops while uploading an order, Endpaper marks the file **May not have arrived** (`unknown`) and **never sends it again by itself**. Call or email the supplier with the interchange control number shown on the screen (`ISA13`) and PO number, then choose **Mark as delivered** or confirm they did not receive it and choose **Send it again**.
- **Emergency stop:** At the bottom of **Overview**, **Stop all sending** pauses all outgoing files across every supplier until you release it.
- **Weekly reorders (`Friday Reorder`):** Once you have sales and stock in Endpaper, open **Friday Reorder** (`/admin/edi/reorder`) and click **Start run** to see suggested reorder quantities grouped by supplier and turn a supplier's list into a draft order (**Make draft order for \<Supplier\>**). Nothing is sent until someone prepares and releases the draft.
- **Closing open copies short:** If a supplier will not ship the rest of an order, open the order and use **Close open copies** (or the banner button **Close … cancelled by supplier**). Closing short updates Endpaper only and **sends nothing to the supplier**, so contact them directly if they might still ship. You can undo a close under **Undo a close (reopen closed copies)**.

---

## Step 5: Receiving a delivery into stock

**Stock goes up only when someone counts the books.** A supplier's shipping notice (856) shows what should be in each box (under **Shipments**), but it never changes your shelf count.

Two things to know before you open **Receive stock**:

- **Practice orders do not appear here** because no real books arrive.
- **Live By hand orders appear here once you click `I uploaded it: mark delivered`** (and SFTP orders appear once sent).

When boxes arrive at the shop:

1. Click **Receive stock** in the left menu (`/admin/receiving`).
2. Click the **PO number** of the order you are unpacking.
   - The top of the screen shows **Ordered**, **On shipping notices**, **Counted**, and **Still to come**, plus links to **What is in each box** if a shipping notice arrived.
3. Count the physical copies in front of you and type the count into **Count now** beside each book. Leave a book blank if it has not arrived yet.
   - If a book on the order is new to your catalogue, check its **Title**, **Selling price**, and **Sales tax** fields right in that row before saving.
4. If extra or substitute books arrived that were not on the order, enter them under **Books that are not on the order** (Title, Sales tax, and Selling price are needed only for books new to your catalogue).
5. Fill in **Packing slip number or note (optional)** if you want a reference (for example, `Box 1`).
6. Click **Add to stock**.

Endpaper shows the count receipt (`Counted for order …`) listing **Added**, **On shelf**, **Held**, and **Free to sell**.

- **Tax not set:** If any newly added book was left with **Sales tax** as **Not set**, a banner links straight to **Set their sales tax** so you can make it available to the till and online store.
- **Mistaken count:** Click **Past counts** on **Receive stock** (or **Counts for this order** on the order page), open the count receipt, tick the confirmation box under **Counted by mistake?**, and click **Cancel this count** to take the copies back off stock and off the order. Then count the delivery again.

---

## Step 6: Your first sale

### Selling at the counter (`Till`)

1. Click **Till** in the left menu (or go straight to `/pos/` on your counter computer or tablet).
2. If you are not signed in on that device, click **Sign in** in the top bar, sign in with your **Sign-in key**, and Endpaper returns you to the till.
3. On first open, the till downloads your catalogue automatically (or click **Refresh catalogue**). Wait until you see **Prices from …** and **Scan an item to start a sale.**
   - Remember: the till requires **Store profile** and **Sales tax** to be saved first, and it will tell you instead of selling if you scan an item waiting for a tax class.
4. Add items to the sale:
   - Scan a barcode/ISBN with your scanner, or type an ISBN, SKU, or part of a title into **Scan or search** and click **Find**.
   - If an item is not in the catalogue, click **Enter an item by hand** (or fill in the manual entry form that opens after an unknown barcode scan): enter **Description**, **Price**, and **Tax class**, then click **Add to sale**.
5. On any line under **Sale**, use `−` and `+` to change quantity, click **Edit** to enter a **Percent off** or **Dollars off** discount or line note, or click **Remove**.
6. Click **Pay** to open **Payment**:
   - **Cash:** Click one of the quick buttons (`Exact $…` or a round bill amount), or enter **Other cash amount** and click **Take cash**. Endpaper calculates 5-cent cash rounding on the cash amount only.
   - **Card:** Take the payment on your separate card terminal. Under **Card**, check **Card amount**, type the **Approval code** from the terminal, and click **Card approved on terminal**.
   - **Split payment:** Record the card portion first (or cash first), then pay the remaining balance with the other method. Cash rounding applies only to the remaining cash part.
7. Once paid in full, the till shows **Sale saved**, the **Receipt** number, and **Change**.
   - Pick **English** or **Français** in the receipt language menu if needed (Quebec stores start in French; all other provinces and territories start in English).
   - Click **Print receipt** to print via your browser (formatted for 80 mm paper), then click **Next sale**.

**Offline sales and checking sync:**

- Once the till has downloaded your catalogue, it keeps working if the internet drops and sends each sale once when you reconnect.
- Click **Sales** in the top bar to open **Sales on this till**, where you can see whether each sale is **Sent**, **Waiting to send**, or **Needs attention**, click **Send now**, **Print** an earlier receipt, or click **Save a copy** / **Save all that need attention** if a sale is parked.
- Keep your device's clock accurate (if it is more than an hour behind the catalogue time, **Pay** is blocked until the clock is fixed), and **do not clear browser site data** while sales are waiting to send.

### Refunding a sale

1. Click **Refund** in the top bar of the till.
2. Find the sale: type or scan the receipt number, or pick it from **Latest sales on this till**. Finding a sale needs a connection to your store.
3. Choose what is coming back, or scan it. Mark any damaged copies so they do not go back on the shelf, and give a reason.
4. Check the amount, including tax, and click **Continue**.
5. Give the money back:
   - **Card:** Refund the card on your card terminal **first**, then type the approval code it shows and click **Card refunded on terminal**.
   - **Gift card or store credit:** What was paid that way usually goes back the same way first.
   - **Cash:** Click **Record refund**. Cash is rounded to 5 cents.
6. **Give the cash only after the screen says the refund is recorded.** The recorded screen shows the amount to give (for example **Give $12.50 cash**); print the refund receipt, then press **Finish**.

The till saves a refund as sent before it goes out, and keeps it saved until someone presses **Finish** on the recorded screen. An answer arriving does not clear it, and leaving that screen any other way (including a lock or reload) keeps it. After a reload the next person sees **Not confirmed yet** for that refund. Click **Check again**: it only asks the server whether the refund was recorded. If it was, the recorded refund and the amount to give are shown; if not yet, the till brings back the items, amount, reason, and payment details with the same refund number so you can record or cancel it. Do not give cash or refund the card again while it says **Not confirmed yet**. The same refund number is kept through edits in case the first try still arrives.

Cancelling a sent refund first asks the server whether it has that refund; only if the server does not have it does the till cancel it and remember that refund number for the sale, to reuse next time. Remembered cancelled refund numbers are checked with the server again on the next unlock, on starting with PINs off, and when **Refund** is opened. If one turns out to have been recorded, the till shows it on the recorded **Give cash** screen to **Finish** (one after another if there is more than one) before any kept refund carries on. Remembered numbers stay until **Finish** is pressed on that recorded screen. An offline-signed-in person is not interrupted for this on reconnect; the check waits for the next online unlock.

**Not on the till yet:** No screens exist today for cash drawer counts, gift cards, or store credit.

### Handling an online pickup order (`Online orders`)

Once you have published your store in **Store setup**, shoppers can browse your catalogue at your store's web address (in English or French), click **Add to cart**, and go to **Checkout**:

- Checkout states plainly: *In-stock copies are held for pickup. Pay at the shop when you collect — no payment is taken online.*
- The shopper enters **Full name**, **Email**, and optional **Phone**, clicks **Place order**, and gets a reference number (such as `W-1`).
- In-stock copies are held automatically so two online shoppers cannot both claim the last copy. Out-of-stock titles are marked as special orders.

In the admin, open **Online orders** (`/admin/shop/orders`):

1. Find the order (for example, `W-1`), pull the books from the shelf, and click **Ready for pickup**. If email is set up (**Resend** or **Postmark**), Endpaper emails the shopper in the language of the page they ordered from. (If no email service is set up, the screen displays a **No email service set up** notice.)
2. When the shopper comes in to pay, **ring up the sale at the Till first, then click `Collected` on the online order right away**. (In between, if no spare copy is left on the shelf, the order may briefly show as short of stock.)
3. To release held copies without a sale, click **Cancel order**.

Note that the till is never blocked from selling a held copy in the shop. If shelf stock drops below held copies, Endpaper flags the order with **Held copy sold** on **Overview** and **Online orders** (and flags orders waiting more than 7 days) without cancelling anything automatically.

---

## Step 7: Backups

Open **Backups** in the left menu (`/admin/backups`).

### Download a backup yourself

Under **Download a backup**, click **Download backup**. Your browser saves one compressed file (its name ends in `.json.gz`) containing your store's records (orders, catalogue, stock, sales, online orders, staff list, and settings).

- **What is left out:** Supplier passwords, API keys, and staff sign-in keys are never included in a backup file.
- **Keep it private:** The file does hold customer details, orders, and sales history, so store it somewhere private and secure.
- **Keep the file as it is:** There is no need to open or unpack it. Some computers unpack downloads by themselves and leave a file ending in `.json`; that one restores too, unless it is over 64 MB, and so do `.json` backups you downloaded before Endpaper compressed them.
- **Size limits:** A backup file can be up to 64 MB, and hold up to 200 MB once unpacked. A shop with 20,000 titles and 50,000 till sales makes a file of about 7 MB. The **Backups** page restores any backup Endpaper makes. If your store outgrows the limit, Endpaper says so and makes no file, so tell whoever hosts it.

### Automatic daily copies

Under **Scheduled copies**, Endpaper shows whether automatic copies are configured:

- If your host bound a private Cloudflare R2 bucket, **Where copies go** shows **Cloudflare R2**. Endpaper copies an active store about once a day when it has changed, keeps daily copies for 30 days and one per month for up to a year, and lists them under **Stored copies** with **Download** and **Restore this copy**.
- If no backup storage is configured, Endpaper shows **Not configured** (`This installation keeps no automatic copies, so download a backup regularly and keep it somewhere safe.`) and warns you on **Overview**.
- Even when automatic copies are turned on, download a manual backup to your own storage outside your hosting account periodically, so you still have a copy if you ever lose access to that hosting account.

### Restoring from a backup

**Restoring replaces everything in the store.** Anything recorded after the backup was made is lost, so download a fresh backup first if you can.

1. On **Backups**, either choose your file under **Restore from a backup** (or open **Restore this copy** on one of the **Stored copies**).
2. Type your **Store name** exactly into **Store name** to confirm.
3. Click **Replace everything with this backup** (or **Replace everything with this copy**).

**Right after restoring:**

1. Endpaper immediately stops all sending to suppliers and redirects you to **Overview** (`/admin/edi`), showing **Sending is stopped**.
2. Ask each supplier for the **last interchange control number (ISA13)** they received from your store (use `0` for a supplier that has never received a file from you).
3. On **Overview**, enter each supplier's number in **Last control number \<Supplier\> received** and click **Record numbers and start sending**.
4. If a supplier has files newer than your backup, Endpaper marks any affected drafts **May have been sent** so you can check with the supplier and avoid placing a duplicate order.
5. If you restored a backup onto a brand-new store, re-enter your supplier passwords/API keys under **Suppliers** (and email API keys under **Store setup**), and make new keys for your staff under **Staff**.

---

## Where to go next

- **Hosting, deploying, or running CSV imports:** [`packages/worker/README.md`](../packages/worker/README.md) and [`packages/migration/README.md`](../packages/migration/README.md)
- **Inspecting an EDI file offline without uploading it:** [`apps/playground/README.md`](../apps/playground/README.md)
- **Project overview:** [`README.md`](../README.md)
