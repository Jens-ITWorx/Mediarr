import { describe, expect, it } from "vitest";
import type { LibraryTagCatalog } from "@mediarr/contracts";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import {
  addLibraryRefreshTargets,
  buildAddLibraryTagFields,
  compareLibraryTagCatalog,
  classifyAddLibraryTagsOutcome,
  isAddLibraryTagCatalogConflict,
  isLibraryTagCatalog,
  refreshAddedLibraryQueries,
} from "./add-library-tags.js";

const revision = "a".repeat(64);
const catalog: LibraryTagCatalog = {
  catalog: [
    { id: 1, label: "Drama" },
    { id: 4, label: " Legacy label " },
  ],
  revision,
  catalogTruncated: false,
};

describe("Add library tags", () => {
  it("accepts a complete catalog without rewriting legacy labels and rejects unsafe catalogs", () => {
    expect(isLibraryTagCatalog(catalog)).toBe(true);
    expect(isLibraryTagCatalog({ ...catalog, catalogTruncated: true })).toBe(false);
    expect(isLibraryTagCatalog({ ...catalog, revision: "short" })).toBe(false);
    expect(isLibraryTagCatalog({ ...catalog, catalog: [{ id: 1, label: "  " }] })).toBe(false);
    expect(
      isLibraryTagCatalog({
        ...catalog,
        catalog: [...catalog.catalog, { id: 1, label: "Duplicate" }],
      })
    ).toBe(false);
    expect(
      isLibraryTagCatalog({
        ...catalog,
        catalog: Array.from({ length: 1001 }, (_, index) => ({
          id: index + 1,
          label: `Tag ${index + 1}`,
        })),
      })
    ).toBe(false);
    expect(catalog.catalog[1]?.label).toBe(" Legacy label ");
  });

  it("pins sorted tag IDs and the reviewed catalog revision, including an explicit empty selection", () => {
    expect(buildAddLibraryTagFields(catalog, [4, 1])).toEqual({
      tagIds: [1, 4],
      expectedTagCatalogRevision: revision,
    });
    expect(buildAddLibraryTagFields(catalog, [])).toEqual({
      tagIds: [],
      expectedTagCatalogRevision: revision,
    });
    expect(() => buildAddLibraryTagFields(catalog, [1, 9])).toThrow("invalidSelection");
    expect(() => buildAddLibraryTagFields(catalog, [1, 1])).toThrow("invalidSelection");
    expect(() =>
      buildAddLibraryTagFields(
        catalog,
        Array.from({ length: 1001 }, (_, i) => i + 1)
      )
    ).toThrow("tooManySelected");
  });

  it("describes catalog additions, removals, and renames by stable ID", () => {
    expect(
      compareLibraryTagCatalog(catalog, {
        ...catalog,
        revision: "b".repeat(64),
        catalog: [
          { id: 1, label: "Drama & Comedy" },
          { id: 9, label: "Festival" },
        ],
      })
    ).toEqual({
      added: [{ id: 9, label: "Festival" }],
      removed: [{ id: 4, label: " Legacy label " }],
      renamed: [{ id: 1, before: "Drama", after: "Drama & Comedy" }],
    });
  });

  it("recognizes a stale tag-catalog conflict without swallowing setup conflicts", () => {
    expect(
      isAddLibraryTagCatalogConflict(
        409,
        "Tag catalog changed; review the current tags before adding"
      )
    ).toBe(true);
    expect(
      isAddLibraryTagCatalogConflict(409, "Representation setup changed; reload before adding.")
    ).toBe(false);
    expect(isAddLibraryTagCatalogConflict(503, "Tag catalog changed")).toBe(false);
  });

  it("reports applied, not-applied, or ambiguous tag outcomes from the Add acknowledgment", () => {
    expect(classifyAddLibraryTagsOutcome(true, false, true)).toBe("applied");
    expect(classifyAddLibraryTagsOutcome(true, true, false)).toBe("notApplied");
    expect(classifyAddLibraryTagsOutcome(true, false, undefined)).toBe("unknown");
    expect(classifyAddLibraryTagsOutcome(true, false, false)).toBe("unknown");
    expect(classifyAddLibraryTagsOutcome(true, true, true)).toBe("unknown");
    expect(classifyAddLibraryTagsOutcome(false, false, undefined)).toBe("notRequested");
  });

  it("awaits current Add-related views and leaves other library domains untouched", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const counts = new Map<string, number>();
    const keys = [
      ["movie", "item-1"],
      ["movies", "overview"],
      ["movies", "list", "q=arrival"],
      ["home", "recent-movies"],
      ["library-search", "movie", "arrival"],
    ] as const;
    const observers = keys.map((queryKey) => {
      const hash = JSON.stringify(queryKey);
      const observer = new QueryObserver(queryClient, {
        queryKey,
        queryFn: async () => {
          const count = (counts.get(hash) ?? 0) + 1;
          counts.set(hash, count);
          return `${hash}:${count}`;
        },
        retry: false,
      });
      const unsubscribe = observer.subscribe(() => undefined);
      return { observer, unsubscribe, queryKey, hash };
    });
    const unrelated = ["series", "list", "q=arrival"];
    queryClient.setQueryData(unrelated, "unrelated");

    try {
      await Promise.all(observers.map(({ observer }) => observer.refetch()));
      await refreshAddedLibraryQueries(queryClient, "movie", "item-1");
      for (const { queryKey, hash } of observers) {
        expect(counts.get(hash)).toBe(2);
        expect(queryClient.getQueryData(queryKey)).toBe(`${hash}:2`);
      }
      expect(addLibraryRefreshTargets("movie", "item-1")).toContainEqual({
        queryKey: ["movies"],
        exact: false,
      });
      expect(queryClient.getQueryState(unrelated)?.isInvalidated).toBe(false);
    } finally {
      observers.forEach(({ unsubscribe }) => unsubscribe());
      queryClient.clear();
    }
  });

  it("surfaces an active view refresh failure after the Add is confirmed", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    let reads = 0;
    const failure = new Error("synthetic Add-related view failure");
    const observer = new QueryObserver(queryClient, {
      queryKey: ["movies", "overview"],
      queryFn: async () => {
        reads += 1;
        if (reads > 1) throw failure;
        return { items: [] };
      },
      retry: false,
    });
    const unsubscribe = observer.subscribe(() => undefined);
    try {
      await observer.refetch();
      await expect(refreshAddedLibraryQueries(queryClient, "movie", "item-1")).rejects.toBe(
        failure
      );
    } finally {
      unsubscribe();
      queryClient.clear();
    }
  });
});
