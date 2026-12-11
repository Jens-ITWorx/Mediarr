import { afterEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import {
  IdentityRepository,
  MediaCollectionRepository,
  MetadataRepository,
  MovieRepository,
} from "@mediarr/domain";
import { MetadataOrchestrator } from "@mediarr/metadata";
import { refreshMediaCollection } from "./collectionRefresh.js";

let ctx: TestDbContext | undefined;
afterEach(async () => {
  await ctx?.cleanup();
  ctx = undefined;
});

describe("provider collection refresh", () => {
  it("creates unknown movies once, links aliases and reconciles membership without deleting media", async () => {
    ctx = await createSqliteTestDb();
    const db = ctx.handle.db;
    const collections = new MediaCollectionRepository(db);
    const identities = new IdentityRepository(db);
    const id = await collections.create({
      domain: "movie",
      title: "The Matrix Collection",
      provider: "tmdb",
      externalRef: "2344",
      monitored: true,
    });
    const metadata = new MetadataOrchestrator(db);
    metadata.register({
      key: "tmdb",
      domains: ["collection"],
      async fetch() {
        return {
          fields: {
            title: "The Matrix Collection",
            partCount: 2,
            partDetails: [
              { providerId: "603", title: "The Matrix", year: 1999 },
              { providerId: "604", title: "The Matrix Reloaded", year: 2003 },
            ],
          },
          aliases: [{ namespace: "collection", value: "2344" }],
        };
      },
    });

    const first = await refreshMediaCollection({ db, metadata, collectionId: id });
    expect(first).toMatchObject({ members: 2, created: 2, linked: 0 });
    expect((await db.selectFrom("movies").selectAll().execute())).toHaveLength(2);
    expect((await collections.get(id))!.members.map((member) => member.title)).toEqual([
      "The Matrix",
      "The Matrix Reloaded",
    ]);

    const second = await refreshMediaCollection({ db, metadata, collectionId: id });
    expect(second).toMatchObject({ members: 2, created: 0, linked: 2 });
    expect((await db.selectFrom("movies").selectAll().execute())).toHaveLength(2);
    expect(await identities.findByExternalAlias("tmdb", "movie", "603")).toHaveLength(1);
    expect((await collections.history(id)).filter((change) => change.operation === "refresh")).toHaveLength(2);
  });

  it("fails closed on provider outage and preserves the last membership snapshot", async () => {
    ctx = await createSqliteTestDb();
    const db = ctx.handle.db;
    const movies = new MovieRepository(db);
    const movieId = await movies.create({ title: "Existing" });
    const collections = new MediaCollectionRepository(db);
    const id = await collections.create({
      domain: "movie",
      title: "Protected Collection",
      provider: "tmdb",
      externalRef: "2344",
      members: [{ resourceRef: `movie:${movieId}`, title: "Existing" }],
    });
    const metadata = new MetadataOrchestrator(db);
    metadata.register({
      key: "tmdb",
      domains: ["collection"],
      async fetch() {
        throw new Error("TMDB unavailable");
      },
    });

    await expect(refreshMediaCollection({ db, metadata, collectionId: id })).rejects.toThrow(/TMDB unavailable/);
    expect((await collections.get(id))!.members).toMatchObject([{ resourceRef: `movie:${movieId}` }]);
    expect(await movies.get(movieId)).not.toBeNull();
  });

  it("rolls back newly materialized movies and aliases when cancellation interrupts member reconciliation", async () => {
    ctx = await createSqliteTestDb();
    const db = ctx.handle.db;
    const movies = new MovieRepository(db);
    const existingMovieId = await movies.create({ title: "Existing" });
    const collections = new MediaCollectionRepository(db);
    const identities = new IdentityRepository(db);
    const id = await collections.create({
      domain: "movie",
      title: "Atomic Collection",
      provider: "tmdb",
      externalRef: "2344",
      members: [{ resourceRef: `movie:${existingMovieId}`, title: "Existing" }],
    });
    const metadata = new MetadataOrchestrator(db);
    metadata.register({
      key: "tmdb",
      domains: ["collection"],
      async fetch() {
        return {
          fields: {
            title: "Atomic Collection",
            partCount: 2,
            partDetails: [
              { providerId: "603", title: "New one", year: 2001 },
              { providerId: "604", title: "New two", year: 2002 },
            ],
          },
          aliases: [{ namespace: "collection", value: "2344" }],
        };
      },
    });
    let checks = 0;
    const signal = {
      throwIfAborted() {
        checks++;
        if (checks === 2) throw new Error("fixture cancellation");
      },
    } as AbortSignal;

    await expect(
      refreshMediaCollection({ db, metadata, collectionId: id, signal })
    ).rejects.toThrow(/fixture cancellation/);
    expect(await db.selectFrom("movies").select("identity_id").execute()).toEqual([
      { identity_id: existingMovieId },
    ]);
    expect(await identities.findByExternalAlias("tmdb", "movie", "603")).toEqual([]);
    expect(await identities.findByExternalAlias("tmdb", "movie", "604")).toEqual([]);
    expect((await collections.get(id))!.members).toMatchObject([
      { resourceRef: `movie:${existingMovieId}` },
    ]);
  });

  it("repairs aliases and leaves provider fields stale when a collection changes during refresh", async () => {
    ctx = await createSqliteTestDb();
    const db = ctx.handle.db;
    const collections = new MediaCollectionRepository(db);
    const identities = new IdentityRepository(db);
    const fields = new MetadataRepository(db);
    const id = await collections.create({
      domain: "movie",
      title: "Concurrent Collection",
      provider: "tmdb",
      externalRef: "2344",
    });
    const metadata = new MetadataOrchestrator(db);
    metadata.register({
      key: "tmdb",
      domains: ["collection"],
      async fetch() {
        const beforeUpdate = await collections.get(id);
        await collections.update(id, { externalRef: "9999" }, null, beforeUpdate!.revision);
        return {
          fields: {
            partCount: 1,
            partDetails: [{ providerId: "603", title: "Stale member", year: 1999 }],
          },
          aliases: [{ namespace: "collection", value: "2344" }],
        };
      },
    });

    await expect(refreshMediaCollection({ db, metadata, collectionId: id })).rejects.toThrow(
      /changed while its provider membership/
    );
    expect(
      (await identities.listAliases(id))
        .filter((alias) => alias.namespace === "collection")
        .map((alias) => `${alias.provider}:${alias.value}`)
    ).toEqual(["tmdb:9999"]);
    expect((await fields.getField(id, "partDetails"))?.stale).toBe(true);
    expect((await collections.get(id))?.members).toEqual([]);
  });
});
