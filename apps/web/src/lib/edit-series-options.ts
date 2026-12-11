import { isCurrentMixedReadScope } from "../auth.js";
import { t } from "../i18n/messages.js";
import type { QueryClient } from "@tanstack/react-query";
import type { SeriesOptionsSnapshot } from "@mediarr/contracts";

export type SeriesOptionsPolicyState = SeriesOptionsSnapshot["policyState"];
export type EditableSeriesType = NonNullable<SeriesOptionsSnapshot["seriesType"]>;
export type StoredSeriesMonitorMode = SeriesOptionsSnapshot["storedMonitorMode"];
export type EditableSeriesMonitorMode = Exclude<StoredSeriesMonitorMode, null>;

export interface SeriesOptionsDraft {
  seriesType: EditableSeriesType;
  storedMonitorMode?: EditableSeriesMonitorMode;
  /** absent when the server does not report it */
  seasonFolder?: boolean;
}

export interface SaveSeriesOptionsRequest {
  expectedRevision: string;
  seriesType: EditableSeriesType;
  storedMonitorMode?: EditableSeriesMonitorMode;
  seasonFolder?: boolean;
}

export interface SeriesOptionsRefreshTarget {
  queryKey: readonly string[];
  exact: boolean;
}

export type SeriesOptionsRecoveryState = "ready" | "reload" | "review";

export class SeriesOptionsDraftError extends Error {
  constructor(readonly code: "notEditable" | "invalidType" | "invalidMonitorMode" | "noChanges") {
    super(code);
    this.name = "SeriesOptionsDraftError";
  }
}

const REVISION_PATTERN = /^[a-f0-9]{64}$/;
const SERIES_TYPES: readonly EditableSeriesType[] = ["standard", "daily", "anime"];
const MONITOR_MODES: readonly EditableSeriesMonitorMode[] = [
  "all",
  "future",
  "missing",
  "existing",
  "recent",
  "pilot",
  "firstSeason",
  "lastSeason",
  "none",
];

function isSeriesType(value: unknown): value is EditableSeriesType {
  return SERIES_TYPES.some((seriesType) => seriesType === value);
}

function isMonitorMode(value: unknown): value is EditableSeriesMonitorMode {
  return MONITOR_MODES.some((monitorMode) => monitorMode === value);
}

/** Reject incomplete or contradictory responses instead of creating an editable baseline. */
export function isSeriesOptionsSnapshot(
  value: unknown,
  expectedIdentityId: string
): value is SeriesOptionsSnapshot {
  if (!value || typeof value !== "object") return false;
  const snapshot = value as Partial<SeriesOptionsSnapshot>;
  if (
    snapshot.domain !== "series" ||
    snapshot.identityId !== expectedIdentityId ||
    !expectedIdentityId ||
    typeof snapshot.revision !== "string" ||
    !REVISION_PATTERN.test(snapshot.revision) ||
    !(
      snapshot.policyState === "options" ||
      snapshot.policyState === "default" ||
      snapshot.policyState === "legacy" ||
      snapshot.policyState === "invalid"
    ) ||
    typeof snapshot.editable !== "boolean" ||
    !(snapshot.seasonFolder === undefined || typeof snapshot.seasonFolder === "boolean") ||
    !(snapshot.storedMonitorMode === null || isMonitorMode(snapshot.storedMonitorMode))
  ) {
    return false;
  }

  if (snapshot.policyState === "default") {
    return (
      snapshot.editable && snapshot.seriesType === "standard" && snapshot.storedMonitorMode === null
    );
  }
  if (snapshot.policyState === "options") {
    return snapshot.editable && isSeriesType(snapshot.seriesType);
  }
  return !snapshot.editable && snapshot.seriesType === null && snapshot.storedMonitorMode === null;
}

export function createSeriesOptionsDraft(snapshot: SeriesOptionsSnapshot): SeriesOptionsDraft {
  if (!snapshot.editable || !snapshot.seriesType) throw new SeriesOptionsDraftError("notEditable");
  return {
    seriesType: snapshot.seriesType,
    ...(snapshot.storedMonitorMode === null
      ? {}
      : { storedMonitorMode: snapshot.storedMonitorMode }),
    ...(snapshot.seasonFolder === undefined ? {} : { seasonFolder: snapshot.seasonFolder }),
  };
}

export function buildSaveSeriesOptionsRequest(
  snapshot: SeriesOptionsSnapshot,
  draft: SeriesOptionsDraft
): SaveSeriesOptionsRequest {
  if (!snapshot.editable || !snapshot.seriesType) throw new SeriesOptionsDraftError("notEditable");
  if (!isSeriesType(draft.seriesType)) throw new SeriesOptionsDraftError("invalidType");
  if (draft.storedMonitorMode !== undefined && !isMonitorMode(draft.storedMonitorMode)) {
    throw new SeriesOptionsDraftError("invalidMonitorMode");
  }
  const monitorModeChanged =
    draft.storedMonitorMode !== undefined && draft.storedMonitorMode !== snapshot.storedMonitorMode;
  const seasonFolderChanged =
    draft.seasonFolder !== undefined && draft.seasonFolder !== (snapshot.seasonFolder ?? true);
  if (draft.seriesType === snapshot.seriesType && !monitorModeChanged && !seasonFolderChanged) {
    throw new SeriesOptionsDraftError("noChanges");
  }
  return {
    expectedRevision: snapshot.revision,
    seriesType: draft.seriesType,
    ...(monitorModeChanged ? { storedMonitorMode: draft.storedMonitorMode } : {}),
    ...(seasonFolderChanged ? { seasonFolder: draft.seasonFolder! } : {}),
  };
}

/** Require a changed revision and verify the server changed only the requested options. */
export function isMatchingSeriesOptionsAcknowledgment(
  value: unknown,
  expectedIdentityId: string,
  previous: SeriesOptionsSnapshot,
  request: SaveSeriesOptionsRequest
): value is SeriesOptionsSnapshot {
  const requestedMode = request.storedMonitorMode;
  const requestedModeIsValid = requestedMode === undefined || isMonitorMode(requestedMode);
  const typeChanged = request.seriesType !== previous.seriesType;
  const monitorModeChanged =
    requestedMode !== undefined && requestedMode !== previous.storedMonitorMode;
  const seasonFolderChanged =
    request.seasonFolder !== undefined && request.seasonFolder !== (previous.seasonFolder ?? true);
  return (
    requestedModeIsValid &&
    (typeChanged || monitorModeChanged || seasonFolderChanged) &&
    isSeriesOptionsSnapshot(value, expectedIdentityId) &&
    value.revision !== request.expectedRevision &&
    request.expectedRevision === previous.revision &&
    value.policyState === "options" &&
    value.editable &&
    value.seriesType === request.seriesType &&
    value.storedMonitorMode === (requestedMode ?? previous.storedMonitorMode) &&
    (value.seasonFolder ?? true) === (request.seasonFolder ?? previous.seasonFolder ?? true)
  );
}

export function seriesOptionsRecoveryState(status: number | undefined): SeriesOptionsRecoveryState {
  return status === 404 || status === 409 ? "reload" : "ready";
}

export function seriesOptionsRefreshTargets(
  identityId: string
): readonly SeriesOptionsRefreshTarget[] {
  return [
    { queryKey: ["series", identityId], exact: true },
    { queryKey: ["library-series-options", identityId, "hero"], exact: false },
    { queryKey: ["series", "overview"], exact: true },
    { queryKey: ["series", "list"], exact: false },
    { queryKey: ["home", "recent-series"], exact: false },
  ];
}

/** Await active related views and treat any failed or cancelled refresh as incomplete. */
export async function refreshSeriesOptionsRelatedQueries(
  queryClient: QueryClient,
  identityId: string
): Promise<void> {
  await Promise.all(
    seriesOptionsRefreshTargets(identityId).map(async ({ queryKey, exact }) => {
      const filter = {
        queryKey, exact,
        ...(queryKey[0] === "home" ? { predicate: (query: { queryKey: readonly unknown[] }) => {
          const key = query.queryKey;
          return key.length === 4 && typeof key[2] === "string" && typeof key[3] === "boolean" &&
            isCurrentMixedReadScope(queryClient, [key[2], key[3]]);
        } } : {}),
      };
      const activeQueries = queryClient
        .getQueryCache()
        .findAll(filter)
        .filter((query) => query.getObserversCount() > 0);
      const updateCountsBefore = new Map(
        activeQueries.map((query) => [query.queryHash, query.state.dataUpdateCount])
      );
      await queryClient.invalidateQueries(
        { ...filter, refetchType: "active" },
        { throwOnError: true }
      );
      for (const query of activeQueries) {
        const state = queryClient.getQueryState(query.queryKey);
        if (state?.status === "error") throw state.error;
        if (!state || state.dataUpdateCount <= (updateCountsBefore.get(query.queryHash) ?? 0)) {
          throw new Error(t("residual.an_active_series_view_did_not_refresh_3f8776"));
        }
      }
    })
  );
}
