import { t } from "../i18n/messages.js";
import type { LibraryTagCatalog } from "@mediarr/contracts";
import type { QueryClient } from "@tanstack/react-query";

const REVISION_PATTERN = /^[a-f0-9]{64}$/;
const MAX_TAGS = 1000;
const MAX_LABEL_LENGTH = 100;

export interface AddLibraryTagFields {
  tagIds: number[];
  expectedTagCatalogRevision: string;
}

export interface LibraryTagCatalogDiff {
  added: { id: number; label: string }[];
  removed: { id: number; label: string }[];
  renamed: { id: number; before: string; after: string }[];
}

export interface AddLibraryRefreshTarget {
  queryKey: readonly string[];
  exact: boolean;
}

export type AddLibraryTagsErrorCode = "catalogInvalid" | "invalidSelection" | "tooManySelected";
export type AddLibraryTagsOutcome = "applied" | "notApplied" | "unknown" | "notRequested";

export class AddLibraryTagsError extends Error {
  constructor(readonly code: AddLibraryTagsErrorCode) {
    super(code);
    this.name = "AddLibraryTagsError";
  }
}

function isPositiveSafeId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function isLibraryTagCatalog(value: unknown): value is LibraryTagCatalog {
  if (!value || typeof value !== "object") return false;
  const catalog = value as Partial<LibraryTagCatalog>;
  if (
    typeof catalog.revision !== "string" ||
    !REVISION_PATTERN.test(catalog.revision) ||
    catalog.catalogTruncated !== false ||
    !Array.isArray(catalog.catalog) ||
    catalog.catalog.length > MAX_TAGS
  ) {
    return false;
  }

  const seenIds = new Set<number>();
  return catalog.catalog.every((tag) => {
    if (
      !tag ||
      typeof tag !== "object" ||
      !isPositiveSafeId(tag.id) ||
      typeof tag.label !== "string" ||
      tag.label.trim().length === 0 ||
      tag.label.length > MAX_LABEL_LENGTH ||
      seenIds.has(tag.id)
    ) {
      return false;
    }
    seenIds.add(tag.id);
    return true;
  });
}

export function buildAddLibraryTagFields(
  catalog: LibraryTagCatalog,
  selectedTagIds: readonly number[]
): AddLibraryTagFields {
  if (!isLibraryTagCatalog(catalog)) throw new AddLibraryTagsError("catalogInvalid");
  if (selectedTagIds.length > MAX_TAGS) throw new AddLibraryTagsError("tooManySelected");
  if (
    selectedTagIds.some((id) => !isPositiveSafeId(id)) ||
    new Set(selectedTagIds).size !== selectedTagIds.length
  ) {
    throw new AddLibraryTagsError("invalidSelection");
  }

  const knownIds = new Set(catalog.catalog.map((tag) => tag.id));
  if (selectedTagIds.some((id) => !knownIds.has(id))) {
    throw new AddLibraryTagsError("invalidSelection");
  }
  return {
    tagIds: [...selectedTagIds].sort((left, right) => left - right),
    expectedTagCatalogRevision: catalog.revision,
  };
}

export function compareLibraryTagCatalog(
  previous: LibraryTagCatalog,
  current: LibraryTagCatalog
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

export function isAddLibraryTagCatalogConflict(
  status: number | undefined,
  message: string
): boolean {
  if (status !== 409) return false;
  const normalized = message.toLowerCase();
  return normalized.includes("tag catalog") || normalized.includes("catalog changed");
}

export function classifyAddLibraryTagsOutcome(
  requested: boolean,
  existed: boolean,
  tagsApplied: boolean | undefined
): AddLibraryTagsOutcome {
  if (!requested) return "notRequested";
  if (existed && tagsApplied === false) return "notApplied";
  if (!existed && tagsApplied === true) return "applied";
  return "unknown";
}

export function addLibraryRefreshTargets(
  domain: "movie" | "series",
  identityId: string
): readonly AddLibraryRefreshTarget[] {
  const plural = domain === "movie" ? "movies" : "series";
  const recent = domain === "movie" ? "recent-movies" : "recent-series";
  return [
    { queryKey: [plural], exact: false },
    ...(domain === "movie" ? [{ queryKey: ["movie", identityId], exact: true }] : []),
    { queryKey: ["home", recent], exact: true },
    { queryKey: ["library-search"], exact: false },
  ];
}

/** Refresh active library surfaces after Add and fail when a visible view remains stale. */
export async function refreshAddedLibraryQueries(
  queryClient: QueryClient,
  domain: "movie" | "series",
  identityId: string
): Promise<void> {
  await Promise.all(
    addLibraryRefreshTargets(domain, identityId).map(async ({ queryKey, exact }) => {
      const activeQueries = queryClient
        .getQueryCache()
        .findAll({ queryKey, exact })
        .filter((query) => query.isActive());
      const countsBefore = new Map(
        activeQueries.map((query) => [query.queryHash, query.state.dataUpdateCount])
      );
      await queryClient.invalidateQueries(
        { queryKey, exact, refetchType: "active" },
        { throwOnError: true }
      );
      for (const query of activeQueries) {
        const state = queryClient.getQueryState(query.queryKey);
        if (state?.status === "error") throw state.error;
        if (!state || state.dataUpdateCount <= (countsBefore.get(query.queryHash) ?? 0)) {
          throw new Error(t("residual.an_active_library_view_did_not_refresh_6ea448"));
        }
      }
    })
  );
}
