import { PERIODIC_CONFIG_KEY, PERIODIC_PREFIX } from "./periodic-overview-core.js";
export async function overviewStore<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore, done: (value: T) => void) => void
): Promise<T | null> {
  if (typeof indexedDB === "undefined") return null;
  return new Promise((resolve) => {
    let settled = false,
      db: IDBDatabase | null = null;
    const finish = (value: T | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      db?.close();
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), 2000);
    try {
      const open = indexedDB.open("mediarr-cache", 1);
      open.onupgradeneeded = () => {
        if (!open.result.objectStoreNames.contains("snapshots"))
          open.result.createObjectStore("snapshots");
      };
      open.onerror = () => finish(null);
      open.onblocked = () => finish(null);
      open.onsuccess = () => {
        db = open.result;
        if (settled) {
          db.close();
          return;
        }
        const transaction = db.transaction("snapshots", mode);
        let value: T | null = null;
        transaction.oncomplete = () => finish(value);
        transaction.onerror = () => finish(null);
        transaction.onabort = () => finish(null);
        try {
          run(transaction.objectStore("snapshots"), (next) => {
            value = next;
          });
        } catch {
          transaction.abort();
        }
      };
    } catch {
      finish(null);
    }
  });
}
export function readOverviewRecord(key: string): Promise<unknown> {
  return overviewStore<unknown>("readonly", (store, done) => {
    const request = store.get(key);
    request.onsuccess = () => done(request.result);
  });
}
export function putOverviewRecord(
  key: string,
  value: unknown,
  allowed?: () => boolean
): Promise<boolean | null> {
  return overviewStore<boolean>("readwrite", (store, done) => {
    if (allowed && !allowed()) {
      done(false);
      return;
    }
    store.put(value, key);
    done(true);
  });
}
export function clearPeriodicOverviewStorage(): Promise<boolean | null> {
  return overviewStore<boolean>("readwrite", (store, done) => {
    const cursor = store.openCursor();
    cursor.onsuccess = () => {
      const next = cursor.result;
      if (!next) {
        done(true);
        return;
      }
      if (
        next.key === PERIODIC_CONFIG_KEY ||
        (typeof next.key === "string" && next.key.startsWith(PERIODIC_PREFIX))
      )
        next.delete();
      next.continue();
    };
  });
}
