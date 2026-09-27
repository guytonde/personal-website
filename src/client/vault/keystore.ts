/**
 * Device-local key storage.
 *
 * IndexedDB can structured-clone a `CryptoKey`, including a non-extractable
 * one. That is the whole reason this uses IndexedDB rather than localStorage:
 * the device identity keys are persisted as opaque handles whose bytes never
 * exist in the JavaScript heap, so script running on this origin can *use* the
 * device identity but cannot copy it elsewhere.
 *
 * Epoch keys are the deliberate exception — see `putEpochKey`.
 */

const DB_NAME = 'vault';
const DB_VERSION = 1;

const STORE_DEVICE = 'device';
const STORE_EPOCH = 'epochs';

export interface StoredDevice {
  readonly id: 'self';
  readonly deviceId: string;
  readonly accountId: string;
  readonly familyId: string;
  /** X25519. Non-extractable. */
  readonly kemPrivate: CryptoKey;
  readonly kemPublicRaw: Uint8Array;
  /** Ed25519. Non-extractable. */
  readonly sigPrivate: CryptoKey;
  readonly sigPublicRaw: Uint8Array;
  readonly enrolledAt: number;
  readonly label: string;
}

export interface StoredEpochKey {
  readonly epoch: number;
  /**
   * Extractable on purpose. An epoch key must be re-wrappable to a newly
   * enrolled device, which requires reading its bytes. This is a real
   * trade-off, not an oversight: script execution on this origin can read an
   * epoch key. It could equally just decrypt every blob, so the extra exposure
   * is bounded. Device identity keys, which grant *future* access, stay sealed.
   */
  readonly key: CryptoKey;
  readonly receivedAt: number;
  /** Set when the key should be erased locally (retention / forward secrecy). */
  readonly expiresAt: number | null;
}

let dbPromise: Promise<IDBDatabase> | null = null;

function open(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_DEVICE)) db.createObjectStore(STORE_DEVICE, { keyPath: 'id' });
      if (!db.objectStoreNames.contains(STORE_EPOCH)) db.createObjectStore(STORE_EPOCH, { keyPath: 'epoch' });
    };
    req.onsuccess = () => {
      req.result.onversionchange = () => {
        req.result.close();
        dbPromise = null;
      };
      resolve(req.result);
    };
    req.onerror = () => reject(req.error ?? new Error('failed to open key store'));
    req.onblocked = () => reject(new Error('key store upgrade blocked by another tab'));
  });
  // A failed open is not cached. Otherwise one transient failure (another tab
  // holding an upgrade, a storage hiccup) would break the vault until reload.
  dbPromise.catch(() => {
    dbPromise = null;
  });
  return dbPromise;
}

/**
 * One request in one transaction.
 *
 * Writes resolve on the transaction's `complete`, not the request's
 * `success`. A request can succeed and its transaction still fail to commit
 * (quota exceeded is the usual cause); resolving early would report a device
 * key as stored when it never reached disk, and that key is non-extractable,
 * so it could not be recovered afterwards.
 */
function tx<T>(store: string, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return open().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const t = db.transaction(store, mode);
        const req = fn(t.objectStore(store));
        let result: T;
        req.onsuccess = () => {
          result = req.result;
          if (mode === 'readonly') resolve(result);
        };
        req.onerror = () => reject(req.error ?? new Error('key store operation failed'));
        t.oncomplete = () => resolve(result);
        t.onabort = () => reject(t.error ?? req.error ?? new Error('key store transaction aborted'));
        t.onerror = () => reject(t.error ?? new Error('key store transaction failed'));
      })
  );
}

// ------------------------------------------------------------------- device

export async function getDevice(): Promise<StoredDevice | null> {
  const row = await tx<StoredDevice | undefined>(STORE_DEVICE, 'readonly', (s) => s.get('self'));
  return row ?? null;
}

export async function putDevice(device: Omit<StoredDevice, 'id'>): Promise<void> {
  await tx(STORE_DEVICE, 'readwrite', (s) => s.put({ ...device, id: 'self' }));
}

// ------------------------------------------------------------------- epochs

export async function getEpochKey(epoch: number): Promise<StoredEpochKey | null> {
  const row = await tx<StoredEpochKey | undefined>(STORE_EPOCH, 'readonly', (s) => s.get(epoch));
  return row ?? null;
}

export async function listEpochKeys(): Promise<StoredEpochKey[]> {
  const rows = await tx<StoredEpochKey[]>(STORE_EPOCH, 'readonly', (s) => s.getAll());
  return rows.sort((a, b) => b.epoch - a.epoch);
}

export async function putEpochKey(entry: StoredEpochKey): Promise<void> {
  await tx(STORE_EPOCH, 'readwrite', (s) => s.put(entry));
}

/**
 * Erase epoch keys past their retention window.
 *
 * This is what makes the forward-secrecy claim in docs/ZERO-KNOWLEDGE.md
 * meaningful: once the key is gone from every member's device, the ciphertext
 * still sitting in R2 is unreadable by anyone, including its author. Call it
 * on every app start.
 */
export async function pruneExpiredEpochKeys(now = Date.now()): Promise<number> {
  const all = await listEpochKeys();
  const doomed = all.filter((e) => e.expiresAt !== null && e.expiresAt <= now);
  for (const e of doomed) {
    await tx(STORE_EPOCH, 'readwrite', (s) => s.delete(e.epoch));
  }
  return doomed.length;
}

/**
 * Remove everything. Used on sign-out and on "this device is lost" from
 * another device's perspective is *not* enough — revocation must also happen
 * server-side, because a lost device will never run this code.
 */
export async function wipe(): Promise<void> {
  const db = await open();
  await Promise.all(
    [STORE_DEVICE, STORE_EPOCH].map(
      (name) =>
        new Promise<void>((resolve, reject) => {
          const t = db.transaction(name, 'readwrite');
          t.objectStore(name).clear();
          // Settled by the transaction, so an abort rejects instead of
          // leaving this promise pending forever.
          t.oncomplete = () => resolve();
          t.onabort = () => reject(t.error ?? new Error('key store wipe aborted'));
          t.onerror = () => reject(t.error ?? new Error('key store wipe failed'));
        })
    )
  );
}
