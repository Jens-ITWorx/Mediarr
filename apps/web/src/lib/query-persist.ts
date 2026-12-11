import { t } from "../i18n/messages.js";
import {
  overviewScopeSchema,
  publicOverviewScope,
  sameOverviewScope,
  type OverviewScope,
} from "./periodic-overview-core.js";
import { clearPeriodicOverviewStorage } from "./periodic-overview-store.js";
import { previewRole, subscribePreviewRole } from "./view-as-role.js";
import {
  dehydrate,
  hydrate,
  type DehydratedState,
  type QueryClient,
  type QueryKey,
} from "@tanstack/react-query";

/**
 * MA012 — after a matching fresh session the installed app shows the last known Start, Downloads, Wanted,
 * Calendar and library lists at once and refreshes them in the background, instead of three to
 * seven seconds of empty panels. Only these read-only overviews are kept (never settings,
 * credentials, detail editors or mutations), only for the account that read them, in this
 * browser's IndexedDB. Restored data is always marked stale so it is re-read on first use.
 */
export const PERSIST_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
export const PERSIST_MAX_BYTES = 2_000_000;
const DB_NAME = "mediarr-cache";
const STORE = "snapshots";
const RECORD = "overview";

const ROOTS = new Set(["home", "wanted", "calendar", "downloads"]);
const LIST_ROOTS = new Set(["movies", "series"]);

export function isPersistableKey(key: QueryKey): boolean {
  const root = key[0];
  if (typeof root !== "string") return false;
  // a mixed read scoped with Adult permission ([actor, true]) may hold private items: never kept
  if (key.includes(true)) return false;
  if (ROOTS.has(root)) return true;
  return LIST_ROOTS.has(root) && key[1] === "list";
}

export interface CacheSnapshot {
  userId: string;
  scope: OverviewScope;
  savedAt: number;
  state: DehydratedState;
}

export function usableSnapshot(value: unknown, now: number = Date.now()): CacheSnapshot | null {
  if (!value || typeof value !== "object") return null;
  try {
    if (new TextEncoder().encode(JSON.stringify(value)).byteLength > PERSIST_MAX_BYTES) return null;
  } catch {
    return null;
  }
  const v = value as Partial<CacheSnapshot>;
  if (typeof v.userId !== "string" || !v.userId) return null;
  const owner = overviewScopeSchema.safeParse(v.scope);
  if (!owner.success || owner.data.userId !== v.userId) return null;
  if (
    typeof v.savedAt !== "number" ||
    !Number.isSafeInteger(v.savedAt) ||
    v.savedAt < 0 ||
    now - v.savedAt > PERSIST_MAX_AGE_MS ||
    v.savedAt > now + 60_000
  )
    return null;
  if (!v.state || !Array.isArray(v.state.queries)) return null;
  return {
    userId: v.userId,
    scope: owner.data,
    savedAt: v.savedAt,
    state: {
      mutations: [],
      // only overview keys, and every one stale so it refetches when a page mounts it
      queries: v.state.queries
        .filter(
          (q) =>
            q &&
            typeof q === "object" &&
            Array.isArray(q.queryKey) &&
            q.state &&
            typeof q.state === "object" &&
            q.state.status === "success" &&
            q.state.data !== undefined &&
            isPersistableKey(q.queryKey)
        )
        .map((q) => ({ ...q, state: { ...q.state, dataUpdatedAt: 0, isInvalidated: true } })),
    },
  };
}

/** MA114: when the restored snapshot was written (null when nothing was restored this load). */
let restoredSnapshotAt: number | null = null;

/**
 * MA114: the moment the data on screen dates from while it still comes from the saved snapshot
 * (restored queries carry dataUpdatedAt 0 until their first real read). Null once everything shown
 * has been read fresh.
 */
export function restoredStandAt(
  queries: readonly { observers: number; hasData: boolean; updatedAt: number }[],
  savedAt: number | null
): number | null {
  if (savedAt === null) return null;
  return queries.some((query) => query.observers > 0 && query.hasData && query.updatedAt === 0)
    ? savedAt
    : null;
}

export function shownSnapshotAt(client: QueryClient): number | null {
  return restoredStandAt(
    client
      .getQueryCache()
      .getAll()
      .map((query) => ({
        observers: query.getObserversCount(),
        hasData: query.state.data !== undefined,
        updatedAt: query.state.dataUpdatedAt,
      })),
    restoredSnapshotAt
  );
}

function openDb(): Promise<IDBDatabase | null> {
  return new Promise((resolve) => {
    try {
      const request = indexedDB.open(DB_NAME, 1);
      request.onupgradeneeded = () => request.result.createObjectStore(STORE);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
      request.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function withStore<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>
): Promise<T | null> {
  const db = await openDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const request = run(db.transaction(STORE, mode).objectStore(STORE));
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
    } catch {
      resolve(null);
    } finally {
      // the connection closes once the transaction completes
      db.close();
    }
  });
}

/** Removes the stored snapshot (sign-out, another account, or a stored payload we refuse). */
export function clearPersistedQueries(): Promise<unknown> {
  return Promise.all([
    withStore("readwrite", (store) => store.delete(RECORD)),
    clearPeriodicOverviewStorage(),
  ]);
}

/**
 * Restores the last snapshot into the cache (bounded wait, so a slow IndexedDB never delays the
 * first paint by more than `waitMs`) and keeps it current while the app runs.
 */
/** A restored public overview remains visibly dated until its normal route read succeeds. */
export function noteOverviewRestored(savedAt: number): void {
  restoredSnapshotAt = savedAt;
}

export async function startQueryPersistence(client: QueryClient, waitMs = 250): Promise<void> {
  if (typeof indexedDB === "undefined" || navigator.webdriver) return;
  const stored = await Promise.race([
    withStore<unknown>("readonly", (store) => store.get(RECORD)),
    new Promise<null>((resolve) => setTimeout(() => resolve(null), waitMs)),
  ]);
  if (stored !== null && stored !== undefined && !usableSnapshot(stored))
    void clearPersistedQueries();
  let waiting = usableSnapshot(stored),
    owner: OverviewScope | null = null,
    observedSession: string | undefined;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const freshScope = () => {
    const state = client.getQueryState(["session"]);
    return state?.status === "success" &&
      state.fetchStatus === "idle" &&
      !state.isInvalidated &&
      previewRole() === null
      ? publicOverviewScope(state.data)
      : null;
  };
  const save = () => {
    timer = null;
    const current = freshScope();
    if (!current || !sameOverviewScope(current, owner)) return;
    const state = dehydrate(client, {
      shouldDehydrateQuery: (query) =>
        query.state.status === "success" && isPersistableKey(query.queryKey),
    });
    try {
      if (new TextEncoder().encode(JSON.stringify(state)).byteLength > PERSIST_MAX_BYTES) return;
    } catch {
      return;
    }
    void withStore("readwrite", (store) => {
      if (!sameOverviewScope(freshScope(), current)) throw new Error(t("overview.scopeChanged"));
      return store.put(
        {
          userId: current.userId,
          scope: current,
          savedAt: Date.now(),
          state,
        } satisfies CacheSnapshot,
        RECORD
      );
    });
  };
  const sessionChanged = () => {
    const state = client.getQueryState(["session"]);
    if (state?.status !== "success" || state.fetchStatus !== "idle" || state.isInvalidated) return;
    const current = freshScope(),
      raw = client.getQueryData<{
        user?: { id?: string; role?: string };
        features?: { adult?: boolean };
      } | null>(["session"]);
    const key = JSON.stringify([
      raw?.user?.id ?? null,
      raw?.user?.role ?? null,
      raw?.features?.adult === true,
      !!current,
    ]);
    const changed = observedSession !== undefined && observedSession !== key;
    const mismatch = waiting !== null && !sameOverviewScope(waiting.scope, current);
    observedSession = key;
    if (changed || mismatch) {
      if (timer !== null) clearTimeout(timer);
      timer = null;
      waiting = null;
      restoredSnapshotAt = null;
      client.removeQueries({ predicate: (query) => isPersistableKey(query.queryKey) });
      void clearPersistedQueries();
    }
    owner = current;
    if (waiting && current && previewRole() === null) {
      const snapshot = waiting;
      waiting = null;
      hydrate(client, snapshot.state);
      restoredSnapshotAt = snapshot.savedAt;
    }
  };
  client.getQueryCache().subscribe((event) => {
    if (event.query.queryKey[0] === "session" && event.type === "updated") {
      sessionChanged();
      return;
    }
    if (
      event.type === "updated" &&
      isPersistableKey(event.query.queryKey) &&
      timer === null &&
      freshScope()
    )
      timer = setTimeout(save, 2000);
  });
  subscribePreviewRole(() => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    sessionChanged();
  });
  sessionChanged();
}
