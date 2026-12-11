import { useQuery, type UseQueryResult } from "@tanstack/react-query";
import { api } from "./api.js";

/**
 * One shared read of the runtime takeover/observe state and of the runtime mode (audits W4/W5/W6).
 *
 * - One query key per resource: every panel shares the cache entry, so a mode change invalidated
 *   anywhere is seen everywhere (there used to be `["operations-observe"]` AND
 *   `["operations", "observe"]`, and one panel cached a parsed boolean under the shared key).
 * - Freshness, not `isFetching`, gates actions: the background poll (15 s) refreshes well inside
 *   the freshness window (30 s), so buttons no longer flicker disabled on every poll; an explicit
 *   invalidation (a mode change) marks the data stale and closes the gate until it is re-read.
 * - Fail closed: unknown, errored, stale or malformed state never allows a mutation.
 * - Returning to the tab or reconnecting always rereads the authority state (regardless of the
 *   freshness window): Observe may have been switched while the operator was away.
 * - A failed read stays fail-closed and is re-polled every 3 s until it succeeds again.
 */
export const OBSERVE_QUERY_KEY = ["operations-observe"] as const;
export const RUNTIME_MODE_QUERY_KEY = ["ops-mode"] as const;
export const RUNTIME_STATE_POLL_MS = 15_000;
export const RUNTIME_STATE_STALE_MS = 30_000;
/** After a failed read the state is re-polled sooner, so a transient failure recovers quickly. */
export const RUNTIME_STATE_ERROR_POLL_MS = 3_000;

/** Reads fail fast (no retry) so an unknown state shows at once; the poll is the recovery path. */
const runtimeStatePoll = (query: { state: { status: string } }): number =>
  query.state.status === "error" ? RUNTIME_STATE_ERROR_POLL_MS : RUNTIME_STATE_POLL_MS;

export interface ObserveState {
  observe: boolean;
  since?: string | null;
  takeoverMode?: string;
}

export interface RuntimeModeState {
  semantics: {
    mode: string;
    /** what the mode still allows (optional: older servers send only the mode) */
    allowsNewAcquisition?: boolean;
    allowsBackground?: boolean;
    allowsDestructive?: boolean;
    allowsNewWork?: boolean;
  };
}

/**
 * SN117: in a special mode the bar says what still works and what stands still, from the flags the
 * server sends with the mode. Reading and searching always work. Null for an older server.
 */
export function modeCapabilities(semantics: RuntimeModeState["semantics"] | undefined): {
  works: ("read" | "acquire" | "background" | "changes")[];
  stopped: ("acquire" | "background" | "changes" | "newWork")[];
} | null {
  if (!semantics || typeof semantics.allowsDestructive !== "boolean") return null;
  const works: ("read" | "acquire" | "background" | "changes")[] = ["read"];
  const stopped: ("acquire" | "background" | "changes" | "newWork")[] = [];
  (semantics.allowsNewAcquisition ? works : stopped).push("acquire");
  (semantics.allowsBackground ? works : stopped).push("background");
  (semantics.allowsDestructive ? works : stopped).push("changes");
  if (semantics.allowsNewWork === false) stopped.push("newWork");
  return { works, stopped };
}

export interface RuntimeStateOptions {
  enabled?: boolean;
}

type Gate = {
  /** state was read successfully, is fresh and well-formed */
  known: boolean;
};

export type ObserveModeQuery = UseQueryResult<ObserveState> &
  Gate & {
    /** known and Observe is active (mutations are denied server-side) */
    observing: boolean;
    /** known and Observe is off: the only state in which an effectful action may be offered */
    mutationsAllowed: boolean;
  };

export type RuntimeModeQuery = UseQueryResult<RuntimeModeState> &
  Gate & {
    /** known runtime mode, or null while unknown */
    mode: string | null;
    /** known and the runtime is in `normal` mode */
    normal: boolean;
  };

/** Fresh successful read: what an action gate may rely on (never `isFetching`). */
export function isFreshRead(query: Pick<UseQueryResult, "isSuccess" | "isStale">): boolean {
  return query.isSuccess && !query.isStale;
}

export function observeGate(query: Pick<UseQueryResult<unknown>, "isSuccess" | "isStale" | "data">) {
  const value = (query.data as { observe?: unknown } | undefined)?.observe;
  const known = isFreshRead(query) && typeof value === "boolean";
  return { known, observing: known && value === true, mutationsAllowed: known && value === false };
}

export function useObserveMode(options: RuntimeStateOptions = {}): ObserveModeQuery {
  const enabled = options.enabled ?? true;
  const query = useQuery({
    queryKey: OBSERVE_QUERY_KEY,
    queryFn: () => api<ObserveState>("/operations/observe"),
    enabled,
    staleTime: RUNTIME_STATE_STALE_MS,
    refetchInterval: enabled ? runtimeStatePoll : false,
    refetchOnWindowFocus: "always",
    refetchOnReconnect: "always",
    retry: false,
  });
  return Object.assign(query, observeGate(query));
}

export function useRuntimeMode(options: RuntimeStateOptions = {}): RuntimeModeQuery {
  const enabled = options.enabled ?? true;
  const query = useQuery({
    queryKey: RUNTIME_MODE_QUERY_KEY,
    queryFn: () => api<RuntimeModeState>("/operations/mode"),
    enabled,
    staleTime: RUNTIME_STATE_STALE_MS,
    refetchInterval: enabled ? runtimeStatePoll : false,
    refetchOnWindowFocus: "always",
    refetchOnReconnect: "always",
    retry: false,
  });
  const raw = query.data?.semantics?.mode;
  const known = isFreshRead(query) && typeof raw === "string";
  const mode = known ? (raw as string) : null;
  return Object.assign(query, { known, mode, normal: mode === "normal" });
}
