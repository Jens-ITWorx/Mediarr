import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import type { LibraryTagsSnapshot } from "@mediarr/contracts";
import {
  buildCreateLibraryTagRequest,
  buildSaveLibraryTagsRequest,
  compareLibraryTagCatalog,
  isLibraryTagsSnapshot,
  isMatchingLibraryTagCreatedAcknowledgment,
  isMatchingLibraryTagsSaveAcknowledgment,
  libraryTagsRecoveryState,
  libraryTagsRefreshTargets,
  refreshLibraryTagsRelatedQueries,
} from "./edit-library-tags.js";

const identityId = "10000000-0000-4000-8000-000000000001";
const revision = "a".repeat(64);
const nextRevision = "b".repeat(64);

const snapshot: LibraryTagsSnapshot = {
  domain: "movie",
  identityId,
  selectedTagIds: [4],
  revision,
  catalog: [
    { id: 4, label: "Drama" },
    { id: 9, label: "Classic" },
  ],
  catalogTruncated: false,
};

describe("Edit library tags", () => {
  it("accepts complete coherent snapshots and rejects truncated or corrupt catalogs", () => {
    expect(isLibraryTagsSnapshot(snapshot, "movie", identityId)).toBe(true);
    expect(isLibraryTagsSnapshot(snapshot, "series", identityId)).toBe(false);
    expect(isLibraryTagsSnapshot({ ...snapshot, revision: "short" }, "movie", identityId)).toBe(
      false
    );
    expect(
      isLibraryTagsSnapshot({ ...snapshot, catalogTruncated: true }, "movie", identityId)
    ).toBe(false);
    expect(
      isLibraryTagsSnapshot({ ...snapshot, selectedTagIds: [4, 77] }, "movie", identityId)
    ).toBe(false);
    expect(
      isLibraryTagsSnapshot(
        { ...snapshot, catalog: [...snapshot.catalog, { id: 4, label: "Duplicate ID" }] },
        "movie",
        identityId
      )
    ).toBe(false);
    expect(
      isLibraryTagsSnapshot({ ...snapshot, catalog: [{ id: 4, label: "  " }] }, "movie", identityId)
    ).toBe(false);
    expect(
      isLibraryTagsSnapshot(
        {
          ...snapshot,
          catalog: [
            { id: 4, label: " Legacy label " },
            { id: 9, label: "Classic" },
          ],
        },
        "movie",
        identityId
      )
    ).toBe(true);
    expect(
      isLibraryTagsSnapshot(
        {
          ...snapshot,
          catalog: Array.from({ length: 1001 }, (_, index) => ({
            id: index + 1,
            label: `Tag ${index + 1}`,
          })),
        },
        "movie",
        identityId
      )
    ).toBe(false);
  });

  it("pins assignment saves to the reviewed revision, sorts IDs, and blocks no-op or unknown values", () => {
    const request = buildSaveLibraryTagsRequest(snapshot, [9, 4]);
    expect(request).toEqual({
      expectedRevision: revision,
      tagIds: [4, 9],
    });
    expect(
      isMatchingLibraryTagsSaveAcknowledgment(
        { ...snapshot, revision: nextRevision, selectedTagIds: [4, 9] },
        "movie",
        identityId,
        snapshot,
        request
      )
    ).toBe(true);
    expect(
      isMatchingLibraryTagsSaveAcknowledgment(
        { ...snapshot, revision: nextRevision, selectedTagIds: [4] },
        "movie",
        identityId,
        snapshot,
        request
      )
    ).toBe(false);
    expect(() => buildSaveLibraryTagsRequest(snapshot, [4])).toThrow("noChanges");
    expect(() => buildSaveLibraryTagsRequest(snapshot, [4, 77])).toThrow("invalidSelection");
    expect(() => buildSaveLibraryTagsRequest(snapshot, [4, 4])).toThrow("invalidSelection");
  });

  it("trims a new label while keeping the reviewed revision, and validates its length", () => {
    expect(buildCreateLibraryTagRequest(snapshot, "  Film Club  ")).toEqual({
      expectedRevision: revision,
      label: "Film Club",
    });
    expect(() => buildCreateLibraryTagRequest(snapshot, "  ")).toThrow("labelInvalid");
    expect(() => buildCreateLibraryTagRequest(snapshot, "x".repeat(101))).toThrow("labelInvalid");
  });

  it("accepts only a new catalog entry that preserves the assignment and previous labels", () => {
    const request = buildCreateLibraryTagRequest(snapshot, "Festival");
    const created = {
      ...snapshot,
      revision: nextRevision,
      catalog: [...snapshot.catalog, { id: 12, label: "Festival" }],
      createdTagId: 12,
    };
    expect(
      isMatchingLibraryTagCreatedAcknowledgment(created, "movie", identityId, snapshot, request)
    ).toBe(true);
    expect(
      isMatchingLibraryTagCreatedAcknowledgment(
        { ...created, selectedTagIds: [4, 12] },
        "movie",
        identityId,
        snapshot,
        request
      )
    ).toBe(false);
    expect(
      isMatchingLibraryTagCreatedAcknowledgment(
        { ...created, catalog: [{ id: 4, label: "Renamed" }, ...created.catalog.slice(1)] },
        "movie",
        identityId,
        snapshot,
        request
      )
    ).toBe(false);
    expect(
      isMatchingLibraryTagCreatedAcknowledgment(
        { ...created, createdTagId: 4 },
        "movie",
        identityId,
        snapshot,
        request
      )
    ).toBe(false);
  });

  it("accepts the server's idempotent acknowledgment for an existing exact label", () => {
    const request = buildCreateLibraryTagRequest(snapshot, "Drama");
    const existing = { ...snapshot, createdTagId: 4 };
    expect(
      isMatchingLibraryTagCreatedAcknowledgment(existing, "movie", identityId, snapshot, request)
    ).toBe(true);
    expect(
      isMatchingLibraryTagCreatedAcknowledgment(
        { ...existing, selectedTagIds: [4, 9] },
        "movie",
        identityId,
        snapshot,
        request
      )
    ).toBe(false);
    expect(
      isMatchingLibraryTagCreatedAcknowledgment(
        { ...existing, revision: nextRevision },
        "movie",
        identityId,
        snapshot,
        request
      )
    ).toBe(false);
  });

  it("reports catalog changes without changing the assignment draft", () => {
    const current: LibraryTagsSnapshot = {
      ...snapshot,
      revision: nextRevision,
      selectedTagIds: [9],
      catalog: [
        { id: 4, label: "Drama & Comedy" },
        { id: 12, label: "Festival" },
      ],
    };
    expect(compareLibraryTagCatalog(snapshot, current)).toEqual({
      added: [{ id: 12, label: "Festival" }],
      removed: [{ id: 9, label: "Classic" }],
      renamed: [{ id: 4, before: "Drama", after: "Drama & Comedy" }],
    });
  });

  it("invalidates detail, overview, paged lists, home, and restriction scopes only on catalog changes", () => {
    const withoutCatalog = libraryTagsRefreshTargets("movie", identityId);
    const withCatalog = libraryTagsRefreshTargets("series", identityId, true);
    expect(withoutCatalog).toContainEqual({ queryKey: ["movies", "list"], exact: false });
    expect(withoutCatalog).toContainEqual({ queryKey: ["movie", identityId], exact: true });
    expect(withoutCatalog).not.toContainEqual({
      queryKey: ["release-restriction-scopes"],
      exact: true,
    });
    expect(withCatalog).toContainEqual({
      queryKey: ["release-restriction-scopes"],
      exact: true,
    });

    const queryClient = new QueryClient();
    const pagedMovie = ["movies", "list", "q=arrival"];
    const otherMovieDetail = ["movie", `${identityId}-other`];
    for (const key of [
      ["movie", identityId],
      ["movies", "overview"],
      ["movies", "list", ""],
      pagedMovie,
      ["home", "recent-movies"],
      ["release-restriction-scopes"],
      ["library-tag-catalog"],
      otherMovieDetail,
      ["movies", "not-an-overview"],
      ["home", "recent-series"],
    ]) {
      queryClient.setQueryData(key, { retained: true });
    }
    return refreshLibraryTagsRelatedQueries(queryClient, "movie", identityId, true).then(() => {
      for (const key of [
        ["movie", identityId],
        ["movies", "overview"],
        ["movies", "list", ""],
        pagedMovie,
        ["home", "recent-movies"],
        ["release-restriction-scopes"],
        ["library-tag-catalog"],
      ]) {
        expect(queryClient.getQueryState(key)?.isInvalidated).toBe(true);
      }
      for (const key of [
        otherMovieDetail,
        ["movies", "not-an-overview"],
        ["home", "recent-series"],
      ]) {
        expect(queryClient.getQueryState(key)?.isInvalidated).toBe(false);
      }
      queryClient.clear();
    });
  });

  it("surfaces a failed refresh of an active detail query instead of treating it as saved", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    let reads = 0;
    const refreshFailure = new Error("synthetic active detail refresh failure");
    const observer = new QueryObserver(queryClient, {
      queryKey: ["movie", identityId],
      queryFn: async () => {
        reads += 1;
        if (reads > 1) throw refreshFailure;
        return { title: "Arrival" };
      },
      retry: false,
    });
    const unsubscribe = observer.subscribe(() => undefined);
    await observer.refetch();
    await expect(refreshLibraryTagsRelatedQueries(queryClient, "movie", identityId)).rejects.toBe(
      refreshFailure
    );
    unsubscribe();
    queryClient.clear();
  });

  it("recognizes an active refetch when the system clock stays in the same millisecond", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-01T12:00:00.000Z"));
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    let reads = 0;
    const observer = new QueryObserver(queryClient, {
      queryKey: ["movie", identityId],
      queryFn: async () => (reads++ === 0 ? "initial detail" : "refreshed detail"),
      retry: false,
    });
    const unsubscribe = observer.subscribe(() => undefined);
    try {
      await observer.refetch();
      const before = queryClient.getQueryState(["movie", identityId]);
      expect(before?.dataUpdatedAt).toBe(Date.parse("2026-10-01T12:00:00.000Z"));
      await refreshLibraryTagsRelatedQueries(queryClient, "movie", identityId);
      const after = queryClient.getQueryState(["movie", identityId]);
      expect(after?.dataUpdatedAt).toBe(before?.dataUpdatedAt);
      expect(after?.dataUpdateCount).toBe((before?.dataUpdateCount ?? 0) + 1);
      expect(queryClient.getQueryData(["movie", identityId])).toBe("refreshed detail");
    } finally {
      unsubscribe();
      queryClient.clear();
      vi.useRealTimers();
    }
  });

  it("requires an explicit reload after stale writes or missing items, but preserves retry state for other errors", () => {
    expect(libraryTagsRecoveryState(409)).toBe("reload");
    expect(libraryTagsRecoveryState(404)).toBe("reload");
    expect(libraryTagsRecoveryState(400)).toBe("ready");
    expect(libraryTagsRecoveryState(503)).toBe("ready");
    expect(libraryTagsRecoveryState(undefined)).toBe("ready");
  });
});
