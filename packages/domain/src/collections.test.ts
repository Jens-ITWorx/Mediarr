import { describe, expect, it } from "vitest";
import { testDialects } from "@mediarr/database/testing";
import {
  IdentityRepository,
  MediaCollectionConflictError,
  MediaCollectionRepository,
  MovieRepository,
  SeriesRepository,
} from "./index.js";

const dialects = await testDialects();

describe.each(dialects)("MediaCollectionRepository [$name]", ({ create }) => {
  it("keeps collection membership independent, provider aliases stable and edits undoable", async () => {
    const { handle, cleanup } = await create();
    try {
      const movies = new MovieRepository(handle.db);
      const identities = new IdentityRepository(handle.db);
      const movieA = await movies.create({ title: "The Matrix", year: 1999 });
      const movieB = await movies.create({ title: "The Matrix Reloaded", year: 2003 });
      const repository = new MediaCollectionRepository(handle.db);

      const id = await repository.create({
        domain: "movie",
        title: "The Matrix Collection",
        provider: "tmdb",
        externalRef: "2344",
        monitored: true,
        members: [{ resourceRef: `movie:${movieA}`, title: "The Matrix", year: 1999 }],
      });
      expect((await identities.findByExternalAlias("tmdb", "collection", "2344"))).toEqual([id]);
      expect((await repository.get(id))!.members).toMatchObject([
        { resourceRef: `movie:${movieA}`, title: "The Matrix", year: 1999 },
      ]);
      expect((await repository.list()).items[0]).toMatchObject({ identityId: id, memberCount: 1 });

      await repository.update(id, { title: "Matrix films", externalRef: "9999" }, "operator");
      expect(await identities.findByExternalAlias("tmdb", "collection", "2344")).toEqual([]);
      expect(await identities.findByExternalAlias("tmdb", "collection", "9999")).toEqual([id]);

      await repository.replaceMembers(
        id,
        [{ resourceRef: `movie:${movieB}`, title: "The Matrix Reloaded", year: 2003 }],
        { createdBy: "operator" }
      );
      expect((await repository.get(id))!.members[0]!.resourceRef).toBe(`movie:${movieB}`);
      expect(await repository.undoLast(id, "operator")).toBe(true);
      expect((await repository.get(id))!.members[0]!.resourceRef).toBe(`movie:${movieA}`);

      // The undo snapshot contains the original provider identity as well as members. Restoring
      // only the collection row would leave provider lookup on the abandoned external reference.
      expect(await repository.undoLast(id, "operator")).toBe(true);
      expect(await identities.findByExternalAlias("tmdb", "collection", "9999")).toEqual([]);
      expect(await identities.findByExternalAlias("tmdb", "collection", "2344")).toEqual([id]);

      expect(await repository.softDelete(id, "operator")).toBe(true);
      expect(await repository.get(id)).toBeNull();
      expect((await repository.get(id, { includeDeleted: true }))!.deletedAt).not.toBeNull();
      expect(await repository.undoLast(id, "operator")).toBe(true);
      expect((await repository.get(id))!.deletedAt).toBeNull();

      expect(await movies.get(movieA)).not.toBeNull();
      expect(await movies.get(movieB)).not.toBeNull();
      expect((await repository.history(id)).filter((change) => change.undoneAt === null)).toHaveLength(0);
    } finally {
      await cleanup();
    }
  });

  it("rejects cross-domain and duplicate membership before writing an invalid aggregate", async () => {
    const { handle, cleanup } = await create();
    try {
      const movies = new MovieRepository(handle.db);
      const series = new SeriesRepository(handle.db);
      const movieId = await movies.create({ title: "Dune" });
      const seriesId = await series.create({ title: "Dune: Prophecy" });
      const repository = new MediaCollectionRepository(handle.db);

      await expect(
        repository.create({
          domain: "series",
          title: "Invalid",
          members: [{ resourceRef: `movie:${movieId}`, title: "Dune" }],
        })
      ).rejects.toThrow(/series members/);
      await expect(
        repository.create({
          domain: "movie",
          title: "Duplicate",
          members: [
            { resourceRef: `movie:${movieId}`, title: "Dune" },
            { resourceRef: `movie:${movieId}`, title: "Dune again" },
          ],
        })
      ).rejects.toThrow(/duplicate/);
      await expect(
        repository.create({ domain: "movie", title: "Bad ref", members: [{ resourceRef: `series:${seriesId}`, title: "Dune: Prophecy" }] })
      ).rejects.toThrow(/movie members/);
      await expect(
        repository.create({ domain: "movie", title: "Unknown ref", members: [{ resourceRef: `movie:00000000-0000-0000-0000-000000000000`, title: "Missing" }] })
      ).rejects.toThrow(/unknown movie member/);
      expect(await handle.db.selectFrom("media_collections").selectAll().execute()).toHaveLength(0);
    } finally {
      await cleanup();
    }
  });

  it("rejects a stale aggregate write instead of overwriting a later collection edit", async () => {
    const { handle, cleanup } = await create();
    try {
      const repository = new MediaCollectionRepository(handle.db);
      const id = await repository.create({ domain: "movie", title: "Concurrent collection" });
      const initial = await repository.get(id);
      expect(initial?.revision).toBe(0);

      const first = await repository.update(
        id,
        { title: "First editor wins" },
        "first",
        initial!.revision
      );
      expect(first?.revision).toBe(1);
      await expect(
        repository.update(id, { title: "Stale editor" }, "second", initial!.revision)
      ).rejects.toBeInstanceOf(MediaCollectionConflictError);
      await expect(
        repository.recordRefresh(id, "stale provider outage", initial!.revision)
      ).rejects.toBeInstanceOf(MediaCollectionConflictError);

      const current = await repository.get(id);
      expect(current).toMatchObject({
        title: "First editor wins",
        revision: 1,
        lastRefreshError: null,
      });
      expect(
        (await repository.history(id)).filter((change) => change.undoneAt === null)
      ).toHaveLength(1);
    } finally {
      await cleanup();
    }
  });
});
