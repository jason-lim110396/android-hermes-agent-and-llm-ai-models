// IndexedDB guard and session persistence vault for mobile storage.
// Provides a high-capacity, non-blocking storage tier (hundreds of MBs/GBs)
// preventing data loss when localStorage 5MB quota is exceeded on mobile devices.

export function hasIndexedDb(): boolean {
  if (typeof indexedDB === 'undefined') return false;
  return true;
}

const IDB_NAME = 'hermes_sessions_db';
const IDB_VERSION = 1;
const IDB_STORE = 'sessions_vault';
const SNAPSHOT_KEY = 'latest_snapshot';

function closeQuietly(db: IDBDatabase): void {
  try {
    db.close();
  } catch (_) {}
}

function openDatabase(): Promise<IDBDatabase | null> {
  if (!hasIndexedDb()) return Promise.resolve(null);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (db: IDBDatabase | null) => {
      if (settled) {
        // A late success after onblocked still yields an open connection.
        if (db) closeQuietly(db);
        return;
      }
      settled = true;
      resolve(db);
    };

    try {
      const request = indexedDB.open(IDB_NAME, IDB_VERSION);
      request.onupgradeneeded = (event) => {
        const db = (event.target as IDBOpenDBRequest).result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE);
        }
      };
      request.onsuccess = () => finish(request.result);
      request.onerror = () => finish(null);
      request.onblocked = () => finish(null);
    } catch (_) {
      finish(null);
    }
  });
}

/**
 * Asynchronously persists the untruncated sessions snapshot into IndexedDB.
 * Resolves true only after the transaction commits. Never throws.
 */
export async function saveSessionsToIndexedDb(snapshot: unknown): Promise<boolean> {
  try {
    const db = await openDatabase();
    if (!db) return false;
    return await new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        closeQuietly(db);
        resolve(ok);
      };

      try {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        tx.oncomplete = () => finish(true);
        tx.onerror = () => finish(false);
        tx.onabort = () => finish(false);
        const store = tx.objectStore(IDB_STORE);
        const record = {
          id: SNAPSHOT_KEY,
          timestamp: Date.now(),
          data: snapshot,
        };
        // Request errors bubble to the transaction and abort it, which settles
        // this promise through tx.onabort.
        store.put(record, SNAPSHOT_KEY);
      } catch (_) {
        finish(false);
      }
    });
  } catch (_) {
    return false;
  }
}

/**
 * Asynchronously loads the latest persisted sessions snapshot from IndexedDB.
 * Returns the value only after the read transaction completes.
 * Returns null if not found, corrupted, or the transaction aborts.
 */
export async function loadSessionsFromIndexedDb(): Promise<unknown | null> {
  try {
    const db = await openDatabase();
    if (!db) return null;
    return await new Promise<unknown | null>((resolve) => {
      let settled = false;
      let result: unknown | null = null;
      const finish = (value: unknown | null) => {
        if (settled) return;
        settled = true;
        closeQuietly(db);
        resolve(value);
      };

      try {
        const tx = db.transaction(IDB_STORE, 'readonly');
        tx.oncomplete = () => finish(result);
        tx.onerror = () => finish(null);
        tx.onabort = () => finish(null);
        const store = tx.objectStore(IDB_STORE);
        const getReq = store.get(SNAPSHOT_KEY);
        getReq.onsuccess = () => {
          const res = getReq.result;
          result = res?.data ?? null;
        };
      } catch (_) {
        finish(null);
      }
    });
  } catch (_) {
    return null;
  }
}

/**
 * Clears the persisted sessions vault from IndexedDB.
 * Resolves true only after the delete transaction commits.
 */
export async function clearIndexedDbSessions(): Promise<boolean> {
  try {
    const db = await openDatabase();
    if (!db) return false;
    return await new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        closeQuietly(db);
        resolve(ok);
      };

      try {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        tx.oncomplete = () => finish(true);
        tx.onerror = () => finish(false);
        tx.onabort = () => finish(false);
        const store = tx.objectStore(IDB_STORE);
        store.delete(SNAPSHOT_KEY);
      } catch (_) {
        finish(false);
      }
    });
  } catch (_) {
    return false;
  }
}
