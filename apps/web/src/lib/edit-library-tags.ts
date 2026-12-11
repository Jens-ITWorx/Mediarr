import { t } from "../i18n/messages.js";
import type { QueryClient } from "@tanstack/react-query";
import type { LibraryTagCreated, LibraryTagsSnapshot } from "@mediarr/contracts";

export type LibraryTagsDomain = "movie" | "series";

export interface SaveLibraryTagsRequest {
  expectedRevision: string;
  tagIds: number[];
}

export interface CreateLibraryTagRequest {
  expectedRevision: string;
  label: string;
}

export interface LibraryTagsRefreshTarget {
  queryKey: readonly string[];
  exact: boolean;
}

export type LibraryTagsRecoveryState = "ready" | "reload" | "review";

export type LibraryTagsDraftErrorCode =
  "labelInvalid" | "noChanges" | "invalidSelection" | "tooManySelected";

export class LibraryTagsDraftError extends Error {
  constructor(readonly code: LibraryTagsDraftErrorCode) {
    super(code);
    this.name = "LibraryTagsDraftError";
  }
}

const REVISION_PATTERN = /^[a-f0-9]{64}$/;
const MAX_TAGS = 1000;
const MAX_LABEL_LENGTH = 100;

function isPositiveSafeId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function sortedUniqueIds(ids: readonly number[]): number[] {
  return [...ids].sort((left, right) => left - right);
}

function sameIds(left: readonly number[], right: readonly number[]): boolean {
  const sortedLeft = sortedUniqueIds(left);
  const sortedRight = sortedUniqueIds(right);
  return (
    sortedLeft.length === sortedRight.length &&
    sortedLeft.every((id, index) => id === sortedRight[index])
  );
}

export function isLibraryTagsSnapshot(
  value: unknown,
  expectedDomain: LibraryTagsDomain,
  expectedIdentityId: string
): value is LibraryTagsSnapshot {
  if (!value || typeof value !== "object") return false;
  const snapshot = value as Partial<LibraryTagsSnapshot>;
  if (
    snapshot.domain !== expectedDomain ||
    snapshot.identityId !== expectedIdentityId ||
    typeof snapshot.revision !== "string" ||
    !REVISION_PATTERN.test(snapshot.revision) ||
    snapshot.catalogTruncated !== false ||
    !Array.isArray(snapshot.catalog) ||
    snapshot.catalog.length > MAX_TAGS ||
    !Array.isArray(snapshot.selectedTagIds) ||
    snapshot.selectedTagIds.length > MAX_TAGS
  ) {
    return false;
  }

  const catalogIds = new Set<number>();
  for (const tag of snapshot.catalog) {
    if (
      !tag ||
      typeof tag !== "object" ||
      !isPositiveSafeId(tag.id) ||
      typeof tag.label !== "string" ||
      tag.label.trim().length === 0 ||
      tag.label.length > MAX_LABEL_LENGTH ||
      catalogIds.has(tag.id)
    ) {
      return false;
    }
    catalogIds.add(tag.id);
  }

  const selectedIds = new Set<number>();
  for (const id of snapshot.selectedTagIds) {
    if (!isPositiveSafeId(id) || !catalogIds.has(id) || selectedIds.has(id)) return false;
    selectedIds.add(id);
  }
  return true;
}

export function buildSaveLibraryTagsRequest(
  snapshot: LibraryTagsSnapshot,
  selectedTagIds: readonly number[]
): SaveLibraryTagsRequest {
  if (selectedTagIds.length > MAX_TAGS) throw new LibraryTagsDraftError("tooManySelected");
  if (
    selectedTagIds.some((id) => !isPositiveSafeId(id)) ||
    new Set(selectedTagIds).size !== selectedTagIds.length
  ) {
    throw new LibraryTagsDraftError("invalidSelection");
  }
  const catalogIds = new Set(snapshot.catalog.map((tag) => tag.id));
  if (selectedTagIds.some((id) => !catalogIds.has(id))) {
    throw new LibraryTagsDraftError("invalidSelection");
  }
  if (sameIds(snapshot.selectedTagIds, selectedTagIds)) {
    throw new LibraryTagsDraftError("noChanges");
  }
  return {
    expectedRevision: snapshot.revision,
    tagIds: sortedUniqueIds(selectedTagIds),
  };
}

export function buildCreateLibraryTagRequest(
  snapshot: LibraryTagsSnapshot,
  label: string
): CreateLibraryTagRequest {
  const clean = label.trim();
  if (!clean || clean.length > MAX_LABEL_LENGTH) {
    throw new LibraryTagsDraftError("labelInvalid");
  }
  return { expectedRevision: snapshot.revision, label: clean };
}

export function isMatchingLibraryTagsSaveAcknowledgment(
  value: unknown,
  domain: LibraryTagsDomain,
  identityId: string,
  previous: LibraryTagsSnapshot,
  request: SaveLibraryTagsRequest
): value is LibraryTagsSnapshot {
  if (
    !isLibraryTagsSnapshot(value, domain, identityId) ||
    value.revision === request.expectedRevision ||
    !sameIds(value.selectedTagIds, request.tagIds) ||
    value.catalog.length !== previous.catalog.length
  ) {
    return false;
  }
  const currentById = new Map(value.catalog.map((tag) => [tag.id, tag.label]));
  return previous.catalog.every((tag) => currentById.get(tag.id) === tag.label);
}

export function isMatchingLibraryTagCreatedAcknowledgment(
  value: unknown,
  domain: LibraryTagsDomain,
  identityId: string,
  previous: LibraryTagsSnapshot,
  request: CreateLibraryTagRequest
): value is LibraryTagCreated {
  if (!value || typeof value !== "object") return false;
  const created = value as Partial<LibraryTagCreated>;
  const createdTagId = created.createdTagId;
  if (
    !isLibraryTagsSnapshot(created, domain, identityId) ||
    !isPositiveSafeId(createdTagId) ||
    request.expectedRevision !== previous.revision ||
    !sameIds(created.selectedTagIds, previous.selectedTagIds)
  ) {
    return false;
  }

  const createdTag = created.catalog.find((tag) => tag.id === createdTagId);
  if (createdTag?.label !== request.label) return false;
  const nextById = new Map(created.catalog.map((tag) => [tag.id, tag.label]));
  const previousLabelsPreserved = previous.catalog.every(
    (tag) => nextById.get(tag.id) === tag.label
  );
  if (!previousLabelsPreserved) return false;

  const existing = previous.catalog.find((tag) => tag.label === request.label);
  if (existing) {
    return (
      createdTagId === existing.id &&
      created.revision === previous.revision &&
      created.catalog.length === previous.catalog.length
    );
  }
  return (
    created.revision !== previous.revision &&
    created.catalog.length === previous.catalog.length + 1 &&
    !previous.catalog.some((tag) => tag.id === createdTagId)
  );
}

export interface LibraryTagCatalogDiff {
  added: { id: number; label: string }[];
  removed: { id: number; label: string }[];
  renamed: { id: number; before: string; after: string }[];
}

export function compareLibraryTagCatalog(
  previous: LibraryTagsSnapshot,
  current: LibraryTagsSnapshot
): LibraryTagCatalogDiff {
  const previousById = new Map(previous.catalog.map((tag) => [tag.id, tag.label]));
  const currentById = new Map(current.catalog.map((tag) => [tag.id, tag.label]));
  const added = current.catalog.filter((tag) => !previousById.has(tag.id));
  const removed = previous.catalog.filter((tag) => !currentById.has(tag.id));
  const renamed = current.catalog.flatMap((tag) => {
    const before = previousById.get(tag.id);
    return before === undefined || before === tag.label
      ? []
      : [{ id: tag.id, before, after: tag.label }];
  });
  return { added, removed, renamed };
}

export function libraryTagsRecoveryState(status: number | undefined): LibraryTagsRecoveryState {
  return status === 404 || status === 409 ? "reload" : "ready";
}

export function libraryTagsRefreshTargets(
  domain: LibraryTagsDomain,
  identityId: string,
  catalogChanged = false
): readonly LibraryTagsRefreshTarget[] {
  const plural = domain === "movie" ? "movies" : "series";
  const detail = domain === "movie" ? "movie" : "series";
  const recent = domain === "movie" ? "recent-movies" : "recent-series";
  return [
    { queryKey: [detail, identityId], exact: true },
    { queryKey: [plural, "overview"], exact: true },
    { queryKey: [plural, "list"], exact: false },
    { queryKey: ["home", recent], exact: true },
    ...(catalogChanged
      ? ([
          { queryKey: ["release-restriction-scopes"], exact: true },
          { queryKey: ["library-tag-catalog"], exact: true },
        ] as const)
      : []),
  ];
}

/** Invalidate and await only active related queries, surfacing any refresh failure to the editor. */
export async function refreshLibraryTagsRelatedQueries(
  queryClient: QueryClient,
  domain: LibraryTagsDomain,
  identityId: string,
  catalogChanged = false
): Promise<void> {
  await Promise.all(
    libraryTagsRefreshTargets(domain, identityId, catalogChanged).map(
      async ({ queryKey, exact }) => {
        const activeQueries = queryClient
          .getQueryCache()
          .findAll({ queryKey, exact })
          .filter((query) => query.getObserversCount() > 0);
        const updateCountBefore = new Map(
          activeQueries.map((query) => [query.queryHash, query.state.dataUpdateCount])
        );
        await queryClient.invalidateQueries(
          { queryKey, exact, refetchType: "active" },
          { throwOnError: true }
        );
        for (const query of activeQueries) {
          const state = queryClient.getQueryState(query.queryKey);
          if (state?.status === "error") throw state.error;
          if (!state || state.dataUpdateCount <= (updateCountBefore.get(query.queryHash) ?? 0)) {
            throw new Error(t("residual.an_active_related_view_did_not_refresh_bf5dcf"));
          }
        }
      }
    )
  );
}
