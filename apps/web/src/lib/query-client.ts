import { MutationCache, QueryCache, QueryClient, type QueryKey } from "@tanstack/react-query";
import { ApiRequestError } from "./api.js";
import { isReadAccessRefusal } from "./cached-read.js";
import { setApiMutationScope } from "./mutation-intents.js";

/**
 * Default freshness window for reads (audit W3). Reads stay "stale immediately" by default: editor
 * dialogs, proof flows and detail panels rely on the remount, window-focus and reconnect rereads to
 * detect background changes (identity drift, concurrent edits, authority changes) before a review
 * or write, so a global window would silently suppress those freshness checks. The costly case W3
 * named, the library infinite lists that refetched every loaded page, carries its own explicit
 * window (`LIST_STALE_TIME_MS`, `maxPages`), and the shared Observe/runtime-mode reads have theirs.
 */
export const DEFAULT_QUERY_STALE_TIME_MS = 0;

const SESSION_KEY: QueryKey = ["session"];
/** Keys that answer "who is signed in / is setup complete" and must survive a session loss. */
const AUTH_KEYS = new Set(["session", "setup-status"]);

const isAuthKey = (key: QueryKey): boolean => typeof key[0] === "string" && AUTH_KEYS.has(key[0]);
const revalidatingSessions = new WeakSet<QueryClient>();

/** Resource permission changes invalidate the old role immediately, then verify it once. */
export function revalidateSessionAfterReadRefusal(client: QueryClient, error: unknown, key: QueryKey): void {
  if (!isReadAccessRefusal(error) || isAuthKey(key) || revalidatingSessions.has(client)) return;
  const session = client.getQueryCache().find({ queryKey: SESSION_KEY, exact: true });
  if (!session || session.state.data === null) return;
  revalidatingSessions.add(client);
  setApiMutationScope(undefined);
  session.setState({ data: undefined, status: "error", error: error as Error, errorUpdatedAt: Date.now(), isInvalidated: true });
  void client.refetchQueries({ queryKey: SESSION_KEY, exact: true, type: "active" })
    .finally(() => revalidatingSessions.delete(client));
}

/** A request refused because the browser session is gone (expired, revoked, signed out elsewhere). */
export function isSessionLossError(error: unknown): boolean {
  return (
    error instanceof ApiRequestError &&
    error.status === 401 &&
    error.apiError.code === "UNAUTHENTICATED"
  );
}

/**
 * Global 401 handling (audit W9): the first query or mutation refused with UNAUTHENTICATED marks the
 * session signed out, so the shell renders the sign-in page instead of every panel showing its own
 * error. Cached data of the lost session is dropped once the pages have unmounted, so a different
 * account signing in on this tab never sees it.
 */
export function handleSessionLoss(client: QueryClient, error: unknown, key?: QueryKey): void {
  if (!isSessionLossError(error)) return;
  if (key && isAuthKey(key)) return;
  if (client.getQueryData(SESSION_KEY) === null) return;
  client.setQueryData(SESSION_KEY, null);
  setTimeout(() => {
    client.removeQueries({ predicate: (query) => !isAuthKey(query.queryKey) });
  }, 0);
}

/** Client errors (4xx) are answers, not transient failures: retrying them only delays the error. */
export function retryTransient(failureCount: number, error: unknown): boolean {
  if (error instanceof ApiRequestError && error.status >= 400 && error.status < 500) return false;
  return failureCount < 3;
}

/**
 * Mutation results are UI events, not durable client state. In particular, credential-bearing
 * requests must disappear as soon as their observer unmounts; sensitive hooks additionally avoid
 * putting their payload in mutation variables at all.
 */
export function createAppQueryClient(): QueryClient {
  const client: QueryClient = new QueryClient({
    queryCache: new QueryCache({
      onError: (error, query) => {
        handleSessionLoss(client, error, query.queryKey);
        revalidateSessionAfterReadRefusal(client, error, query.queryKey);
      },
    }),
    mutationCache: new MutationCache({
      onError: (error) => handleSessionLoss(client, error),
    }),
    defaultOptions: {
      queries: { staleTime: DEFAULT_QUERY_STALE_TIME_MS, retry: retryTransient },
      mutations: { gcTime: 0, retry: false },
    },
  });
  return client;
}
