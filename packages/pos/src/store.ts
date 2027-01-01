import {
  parseCatalogue,
  searchWords,
  type CatalogueItem,
  type CatalogueSnapshot,
  type NeedsReviewItem,
} from "./catalogue.ts";
import { clockProblem } from "./clock.ts";
import {
  buildSale,
  emptyCart,
  type Cart,
  type SaleDocument,
  type SaleError,
  type StoreProfile,
} from "./sale.ts";
import type { OpenRefund } from "./refund-desk.ts";
import {
  LAST_ACTIVITY_KEY,
  LOCK_EPOCH_KEY,
  LOCK_UNSENT_KEY,
  OFFLINE_TRIES_KEY,
  TILL_STATE_KEY,
  type OfflinePinTries,
} from "./pin-pad.ts";
import type { ScanResult } from "./scan.ts";
import type { TillState } from "./till-state.ts";

export const DB_NAME = "endpaper-pos";

export type Migration = (db: IDBDatabase, tx: IDBTransaction) => void;

/** One entry per schema version, applied in order. Append only. */
export const MIGRATIONS: readonly Migration[] = [
  (db) => {
    db.createObjectStore("meta");
    db.createObjectStore("cart");
    db.createObjectStore("sales", { keyPath: "sale_id" });
    const outbox = db.createObjectStore("outbox", { keyPath: "sale_id" });
    outbox.createIndex("state_seq", ["state", "seq"]);
    outbox.createIndex("seq", "seq");
    const items = db.createObjectStore("items", { keyPath: "sku" });
    items.createIndex("isbn", "isbn");
    items.createIndex("barcode", "barcode");
    items.createIndex("words", "words", { multiEntry: true });
  },
];

export interface OutboxEntry {
  sale_id: string;
  seq: number;
  receipt_number: string;
  state: "pending" | "parked" | "synced";
  attempts: number;
  next_attempt_at: number;
  /** When that wait was set, to notice a clock that has since moved. */
  waiting_since?: number;
  synced_at: number | null;
  /** Why the last try failed or why the sale is parked. */
  problem: string | null;
  /** The person signed in when this sale was rung up on a trusted till. Sent as X-Till-Staff. */
  staff_id?: string | null;
}

export interface StoredSale extends OutboxEntry {
  /** The exact bytes to send. Never rebuilt. */
  body: string;
}

export interface SyncState {
  /** No request before this time, from a Retry-After. */
  hold_until: number;
  held_since?: number;
  blocked: "sign_in" | "unreachable" | null;
}

export type CompleteResult =
  | { ok: true; sale: SaleDocument }
  | { ok: false; error: SaleError | { kind: "cart_changed" | "no_catalogue" | "clock_behind" } | NotSaved };

export interface NotSaved {
  kind: "not_saved";
  reason: string;
  advice: "free_storage" | "reload" | "retry";
}

function notSaved(error: unknown): NotSaved {
  const name = error instanceof Error || error instanceof DOMException ? error.name : "";
  if (name === "QuotaExceededError") {
    return { kind: "not_saved", reason: "The device is out of storage.", advice: "free_storage" };
  }
  // The database was upgraded by a newer till, which only a reload can pick up.
  if (name === "VersionError") {
    return { kind: "not_saved", reason: "A newer version of the till is on this device.", advice: "reload" };
  }
  return { kind: "not_saved", reason: "The device could not write it.", advice: "retry" };
}

export interface OpenCart {
  cart: Cart;
  /** Goes up with every saved change, so a stale tab cannot complete a sale it is not showing. */
  rev: number;
}

export interface StoreOptions {
  factory?: IDBFactory;
  name?: string;
  migrations?: readonly Migration[];
  /** Runs after a sale's writes are queued and before commit. Tests use it to force failures. */
  beforeSaleCommit?: (tx: IDBTransaction) => void;
}

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function finished(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new DOMException("The transaction was aborted", "AbortError"));
  });
}

function open(options: StoreOptions): Promise<IDBDatabase> {
  const factory = options.factory ?? indexedDB;
  const migrations = options.migrations ?? MIGRATIONS;
  return new Promise((resolve, reject) => {
    const req = factory.open(options.name ?? DB_NAME, migrations.length);
    req.onupgradeneeded = (event) => {
      for (const migrate of migrations.slice(event.oldVersion)) migrate(req.result, req.transaction!);
    };
    req.onsuccess = () => {
      // Let a newer tab upgrade instead of blocking it.
      req.result.onversionchange = () => req.result.close();
      resolve(req.result);
    };
    req.onerror = () => reject(req.error);
  });
}

function newRegisterId(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  return Array.from(crypto.getRandomValues(new Uint8Array(4)), (b) => alphabet[b % alphabet.length]).join("");
}

export async function requestPersistence(storage: StorageManager | undefined): Promise<boolean> {
  try {
    return (await storage?.persist?.()) === true;
  } catch {
    return false;
  }
}

export async function openStore(options: StoreOptions = {}) {
  let db = await open(options);
  let closed = false;

  /** A browser can close the connection under us. Nothing has run yet, so starting again is safe. */
  async function begin(stores: string[], mode: IDBTransactionMode): Promise<IDBTransaction> {
    const start = () => db.transaction(stores, mode, mode === "readwrite" ? { durability: "strict" } : {});
    const stale = db;
    try {
      return start();
    } catch (error) {
      if (closed || (error as Error).name !== "InvalidStateError") throw error;
      const fresh = await open(options);
      // Another call may have reopened it first.
      if (db === stale && !closed) db = fresh;
      else fresh.close();
      return start();
    }
  }

  /** Runs `work` in one transaction and resolves only after it has committed. */
  async function transact<T>(
    stores: string[],
    mode: IDBTransactionMode,
    work: (tx: IDBTransaction) => Promise<T>,
  ): Promise<T> {
    const tx = await begin(stores, mode);
    const done = finished(tx);
    done.catch(() => {});
    let value: T;
    try {
      value = await work(tx);
    } catch (error) {
      try {
        tx.abort();
      } catch {
        // Already aborted by the failing request.
      }
      throw error;
    }
    await done;
    return value;
  }

  const readCart = async (tx: IDBTransaction): Promise<OpenCart> =>
    ((await request(tx.objectStore("cart").get("open"))) as OpenCart | undefined) ?? {
      cart: emptyCart(),
      rev: 0,
    };

  const getMeta = <T>(tx: IDBTransaction, key: string) =>
    request(tx.objectStore("meta").get(key)) as Promise<T | undefined>;

  return {
    close: () => {
      closed = true;
      db.close();
    },

    loadCart: () => transact(["cart"], "readonly", readCart),

    updateCart(change: (cart: Cart) => Cart): Promise<OpenCart> {
      return transact(["cart"], "readwrite", async (tx) => {
        const current = await readCart(tx);
        const next = { cart: change(current.cart), rev: current.rev + 1 };
        tx.objectStore("cart").put(next, "open");
        return next;
      });
    },

    /** Writes the sale, its outbox entry, the receipt number and the cleared cart together. */
    async completeSale(input: { rev: number; sale_id: string; sold_at: Date; staff_id?: string | null }): Promise<CompleteResult> {
      try {
        return await transact(
          ["cart", "sales", "outbox", "meta"],
          "readwrite",
          async (tx): Promise<CompleteResult> => {
            const current = await readCart(tx);
            if (current.rev !== input.rev) return { ok: false, error: { kind: "cart_changed" } };
            const profile = await getMeta<StoreProfile>(tx, "profile");
            if (!profile) return { ok: false, error: { kind: "no_catalogue" } };
            const register = (await getMeta<string>(tx, "register")) ?? newRegisterId();
            const seq = ((await getMeta<number>(tx, "seq")) ?? 0) + 1;
            // An old date could pick an old tax rate.
            if (clockProblem(input.sold_at, await getMeta<string>(tx, "catalogue_at"))) {
              return { ok: false, error: { kind: "clock_behind" } };
            }
            const built = buildSale(current.cart, {
              sale_id: input.sale_id,
              register_id: register,
              receipt_number: `${register}-${String(seq).padStart(6, "0")}`,
              sold_at: input.sold_at,
              store: profile,
            });
            if (!built.ok) return built;
            const entry: OutboxEntry = {
              sale_id: input.sale_id,
              seq,
              receipt_number: built.sale.receipt_number,
              state: "pending",
              attempts: 0,
              next_attempt_at: 0,
              synced_at: null,
              problem: null,
              ...(input.staff_id ? { staff_id: input.staff_id } : {}),
            };
            tx.objectStore("sales").add({ sale_id: input.sale_id, body: JSON.stringify(built.sale) });
            tx.objectStore("outbox").add(entry);
            tx.objectStore("meta").put(register, "register");
            tx.objectStore("meta").put(seq, "seq");
            tx.objectStore("cart").put({ cart: emptyCart(), rev: current.rev + 1 }, "open");
            options.beforeSaleCommit?.(tx);
            return { ok: true, sale: built.sale };
          },
        );
      } catch (error) {
        return { ok: false, error: notSaved(error) };
      }
    },

    /** Oldest first. */
    outbox(state: OutboxEntry["state"]): Promise<OutboxEntry[]> {
      return transact(["outbox"], "readonly", (tx) =>
        request(
          tx.objectStore("outbox").index("state_seq").getAll(IDBKeyRange.bound([state, 0], [state, Infinity])),
        ),
      );
    },

    getSale(sale_id: string): Promise<StoredSale | undefined> {
      return transact(["sales", "outbox"], "readonly", async (tx) => {
        const entry: OutboxEntry | undefined = await request(tx.objectStore("outbox").get(sale_id));
        const sale: { body: string } | undefined = await request(tx.objectStore("sales").get(sale_id));
        return entry && sale ? { ...entry, body: sale.body } : undefined;
      });
    },

    /** Newest first, for reprints. */
    recentSales(limit: number): Promise<OutboxEntry[]> {
      return transact(["outbox"], "readonly", (tx) => {
        const found: OutboxEntry[] = [];
        const cursor = tx.objectStore("outbox").index("seq").openCursor(null, "prev");
        return new Promise((resolve, reject) => {
          cursor.onerror = () => reject(cursor.error);
          cursor.onsuccess = () => {
            const at = cursor.result;
            if (!at || found.length >= limit) return resolve(found);
            found.push(at.value as OutboxEntry);
            at.continue();
          };
        });
      });
    },

    /** Changes an entry only while it is still pending, so a late failure cannot undo an acknowledgement. */
    updatePending(sale_id: string, change: Partial<OutboxEntry>): Promise<void> {
      return transact(["outbox"], "readwrite", async (tx) => {
        const entry: OutboxEntry | undefined = await request(tx.objectStore("outbox").get(sale_id));
        if (entry?.state === "pending") tx.objectStore("outbox").put({ ...entry, ...change });
      });
    },

    /** An acknowledgement wins over a park made by another tab. */
    markSynced(sale_id: string, at: number): Promise<void> {
      return transact(["outbox"], "readwrite", async (tx) => {
        const entry: OutboxEntry | undefined = await request(tx.objectStore("outbox").get(sale_id));
        if (entry && entry.state !== "synced") {
          tx.objectStore("outbox").put({ ...entry, state: "synced", synced_at: at, problem: null });
        }
      });
    },

    /** Puts a parked sale back in the queue, with the same bytes and key. */
    requeue(sale_id: string): Promise<void> {
      return transact(["outbox"], "readwrite", async (tx) => {
        const entry: OutboxEntry | undefined = await request(tx.objectStore("outbox").get(sale_id));
        if (entry?.state === "parked") {
          tx.objectStore("outbox").put({ ...entry, state: "pending", attempts: 0, next_attempt_at: 0 });
        }
      });
    },

    /** Removes acknowledged sales synced before `before`. Nothing else is ever deleted. */
    prune(before: number): Promise<number> {
      return transact(["outbox", "sales"], "readwrite", async (tx) => {
        const synced: OutboxEntry[] = await request(
          tx.objectStore("outbox").index("state_seq").getAll(IDBKeyRange.bound(["synced", 0], ["synced", Infinity])),
        );
        const old = synced.filter((entry) => entry.synced_at !== null && entry.synced_at < before);
        for (const entry of old) {
          tx.objectStore("outbox").delete(entry.sale_id);
          tx.objectStore("sales").delete(entry.sale_id);
        }
        return old.length;
      });
    },

    syncState(): Promise<SyncState> {
      return transact(["meta"], "readonly", async (tx) =>
        (await getMeta<SyncState>(tx, "sync")) ?? { hold_until: 0, blocked: null },
      );
    },

    setSyncState(state: SyncState): Promise<void> {
      return transact(["meta"], "readwrite", async (tx) => {
        tx.objectStore("meta").put(state, "sync");
      });
    },

    /** All or nothing: any failure leaves the previous catalogue as it was. */
    async replaceCatalogue(download: CatalogueSnapshot): Promise<void> {
      // Validates and normalizes codes, so lookups match what parseScan returns.
      const snapshot = parseCatalogue(download);
      return transact(["items", "meta"], "readwrite", async (tx) => {
        const items = tx.objectStore("items");
        items.clear();
        for (const item of snapshot.items) {
          items.add({ ...item, words: searchWords(`${item.title} ${item.author ?? ""}`) });
        }
        tx.objectStore("meta").put(snapshot.store, "profile");
        tx.objectStore("meta").put(snapshot.generated_at, "catalogue_at");
        tx.objectStore("meta").put(snapshot.needs_review ?? [], "needs_review");
      });
    },

    /** The id this till's sales and refunds carry. Made here if it has not sold anything yet. */
    registerId(): Promise<string> {
      return transact(["meta"], "readwrite", async (tx) => {
        const register = (await getMeta<string>(tx, "register")) ?? newRegisterId();
        tx.objectStore("meta").put(register, "register");
        return register;
      });
    },

    loadRefund: () => transact(["meta"], "readonly", (tx) => getMeta<OpenRefund>(tx, "refund")),

    /** One refund at a time on a device, and never over a newer save from another window. */
    saveRefund(next: OpenRefund): Promise<OpenRefund> {
      return transact(["meta"], "readwrite", async (tx) => {
        const current = await getMeta<OpenRefund>(tx, "refund");
        if (current && current.refund_id !== next.refund_id) {
          throw new Error("Another refund is open on this till. Finish or cancel it first.");
        }
        if ((current?.rev ?? 0) !== next.rev) throw new Error("The refund changed in another window. Check it and try again.");
        const saved = { ...next, rev: next.rev + 1 };
        tx.objectStore("meta").put(saved, "refund");
        return saved;
      });
    },

    clearRefund(refund_id: string): Promise<void> {
      return transact(["meta"], "readwrite", async (tx) => {
        if ((await getMeta<OpenRefund>(tx, "refund"))?.refund_id === refund_id) tx.objectStore("meta").delete("refund");
      });
    },

    profile: () => transact(["meta"], "readonly", (tx) => getMeta<StoreProfile>(tx, "profile")),

    catalogueAt: () => transact(["meta"], "readonly", (tx) => getMeta<string>(tx, "catalogue_at")),

    loadTillState: () => transact(["meta"], "readonly", (tx) => getMeta<TillState>(tx, TILL_STATE_KEY)),

    saveTillState: (state: TillState): Promise<void> =>
      transact(["meta"], "readwrite", async (tx) => {
        tx.objectStore("meta").put(state, TILL_STATE_KEY);
      }),

    clearTillState: (): Promise<void> =>
      transact(["meta"], "readwrite", async (tx) => {
        const meta = tx.objectStore("meta");
        meta.delete(TILL_STATE_KEY);
        meta.delete(OFFLINE_TRIES_KEY);
        meta.delete(LAST_ACTIVITY_KEY);
        meta.delete(LOCK_UNSENT_KEY);
        // Never delete or reset the counter: in-flight requests from before removal must stay stale.
        const epoch = (await getMeta<number>(tx, LOCK_EPOCH_KEY)) ?? 0;
        meta.put(epoch + 1, LOCK_EPOCH_KEY);
      }),

    loadLockUnsent: async (): Promise<boolean> =>
      (await transact(["meta"], "readonly", (tx) => getMeta<boolean>(tx, LOCK_UNSENT_KEY))) === true,

    /** The lock epoch and unsent flag, read together so a caller sees one consistent state. */
    loadLockStatus: (): Promise<{ epoch: number; lockUnsent: boolean }> =>
      transact(["meta"], "readonly", async (tx) => ({
        epoch: (await getMeta<number>(tx, LOCK_EPOCH_KEY)) ?? 0,
        lockUnsent: (await getMeta<boolean>(tx, LOCK_UNSENT_KEY)) === true,
      })),

    loadLockEpoch: async (): Promise<number> =>
      (await transact(["meta"], "readonly", (tx) => getMeta<number>(tx, LOCK_EPOCH_KEY))) ?? 0,

    bumpLockEpoch: (): Promise<void> =>
      transact(["meta"], "readwrite", async (tx) => {
        const meta = tx.objectStore("meta");
        const epoch = (await getMeta<number>(tx, LOCK_EPOCH_KEY)) ?? 0;
        meta.put(epoch + 1, LOCK_EPOCH_KEY);
      }),

    bumpLockEpochIfEpoch: (expectedEpoch: number): Promise<boolean> =>
      transact(["meta"], "readwrite", async (tx) => {
        const meta = tx.objectStore("meta");
        const epoch = (await getMeta<number>(tx, LOCK_EPOCH_KEY)) ?? 0;
        if (epoch !== expectedEpoch) return false;
        meta.put(epoch + 1, LOCK_EPOCH_KEY);
        return true;
      }),

    saveLockUnsent: (unsent: boolean): Promise<void> =>
      transact(["meta"], "readwrite", async (tx) => {
        const meta = tx.objectStore("meta");
        if (unsent) meta.put(true, LOCK_UNSENT_KEY);
        else meta.delete(LOCK_UNSENT_KEY);
        const epoch = (await getMeta<number>(tx, LOCK_EPOCH_KEY)) ?? 0;
        meta.put(epoch + 1, LOCK_EPOCH_KEY);
      }),

    saveLockUnsentIfEpoch: (expectedEpoch: number, unsent: boolean): Promise<boolean> =>
      transact(["meta"], "readwrite", async (tx) => {
        const meta = tx.objectStore("meta");
        const epoch = (await getMeta<number>(tx, LOCK_EPOCH_KEY)) ?? 0;
        if (epoch !== expectedEpoch) return false;
        if (unsent) meta.put(true, LOCK_UNSENT_KEY);
        else meta.delete(LOCK_UNSENT_KEY);
        meta.put(epoch + 1, LOCK_EPOCH_KEY);
        return true;
      }),

    clearLockUnsentIfEpoch: (
      expectedEpoch: number,
      state?: TillState,
      shouldBump: (prev: TillState | undefined) => boolean = () => true,
    ): Promise<{ applied: boolean; bumped: boolean }> =>
      transact(["meta"], "readwrite", async (tx) => {
        const meta = tx.objectStore("meta");
        const epoch = (await getMeta<number>(tx, LOCK_EPOCH_KEY)) ?? 0;
        if (epoch !== expectedEpoch) return { applied: false, bumped: false };
        const prev = await getMeta<TillState>(tx, TILL_STATE_KEY);
        meta.delete(LOCK_UNSENT_KEY);
        if (state) meta.put(state, TILL_STATE_KEY);
        if (shouldBump(prev)) {
          meta.put(epoch + 1, LOCK_EPOCH_KEY);
          return { applied: true, bumped: true };
        }
        return { applied: true, bumped: false };
      }),

    saveTillStateIfEpoch: (
      state: TillState,
      expectedEpoch: number,
      shouldBump: (prev: TillState | undefined) => boolean,
    ): Promise<{ applied: boolean; bumped: boolean }> =>
      transact(["meta"], "readwrite", async (tx) => {
        const meta = tx.objectStore("meta");
        const epoch = (await getMeta<number>(tx, LOCK_EPOCH_KEY)) ?? 0;
        if (epoch !== expectedEpoch) return { applied: false, bumped: false };
        const prev = await getMeta<TillState>(tx, TILL_STATE_KEY);
        meta.put(state, TILL_STATE_KEY);
        if (shouldBump(prev)) {
          meta.put(epoch + 1, LOCK_EPOCH_KEY);
          return { applied: true, bumped: true };
        }
        return { applied: true, bumped: false };
      }),

    loadOfflinePinTries: () =>
      transact(["meta"], "readonly", (tx) => getMeta<OfflinePinTries>(tx, OFFLINE_TRIES_KEY)),

    saveOfflinePinTries: (tries: OfflinePinTries): Promise<void> =>
      transact(["meta"], "readwrite", async (tx) => {
        tx.objectStore("meta").put(tries, OFFLINE_TRIES_KEY);
      }),

    loadLastActivity: () =>
      transact(["meta"], "readonly", (tx) => getMeta<number>(tx, LAST_ACTIVITY_KEY)),

    saveLastActivity: (atMs: number): Promise<void> =>
      transact(["meta"], "readwrite", async (tx) => {
        tx.objectStore("meta").put(atMs, LAST_ACTIVITY_KEY);
      }),

    /** An item waiting for a tax decision, so a scan can say so. It is not for sale. */
    findHeld(scan: ScanResult): Promise<NeedsReviewItem | undefined> {
      return transact(["meta"], "readonly", async (tx) => {
        const held = (await getMeta<NeedsReviewItem[]>(tx, "needs_review")) ?? [];
        return held.find(
          (item) =>
            (scan.kind === "isbn" && item.isbn === scan.isbn) ||
            (scan.kind === "ean" && item.barcode === scan.ean) ||
            (scan.kind === "sku" && item.sku === scan.sku),
        );
      });
    },

    findByCode(scan: ScanResult): Promise<CatalogueItem[]> {
      return transact(["items"], "readonly", async (tx) => {
        const items = tx.objectStore("items");
        if (scan.kind === "isbn") return request(items.index("isbn").getAll(scan.isbn, 10));
        if (scan.kind === "ean") return request(items.index("barcode").getAll(scan.ean, 10));
        if (scan.kind === "sku") return request(items.getAll(scan.sku, 1));
        return [];
      });
    },

    /** Every query word must start a title or author word. Reads at most `scan` index rows. */
    search(query: string, limit = 20, scan = 2000): Promise<CatalogueItem[]> {
      const words = searchWords(query);
      // The longest word is the most selective one to walk.
      const lead = [...words].sort((a, b) => b.length - a.length)[0];
      if (lead === undefined) return Promise.resolve([]);
      return transact(["items"], "readonly", (tx) => {
        const found = new Map<string, CatalogueItem>();
        let read = 0;
        const cursor = tx
          .objectStore("items")
          .index("words")
          .openCursor(IDBKeyRange.bound(lead, `${lead}\uffff`));
        return new Promise<CatalogueItem[]>((resolve, reject) => {
          cursor.onerror = () => reject(cursor.error);
          cursor.onsuccess = () => {
            const at = cursor.result;
            if (!at || found.size >= limit || read >= scan) return resolve([...found.values()]);
            read += 1;
            const item = at.value as CatalogueItem & { words: string[] };
            if (words.every((word) => item.words.some((have) => have.startsWith(word)))) {
              found.set(item.sku, item);
            }
            at.continue();
          };
        });
      });
    },
  };
}

export type PosStore = Awaited<ReturnType<typeof openStore>>;
