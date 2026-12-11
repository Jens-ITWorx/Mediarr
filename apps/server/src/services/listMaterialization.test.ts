import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { nowIso } from "@mediarr/database";
import { MovieRepository, BookRepository } from "@mediarr/domain";
import { ListSyncEngine, TombstoneService } from "@mediarr/metadata";
import { materializeListSource } from "./listMaterialization.js";

let ctx: TestDbContext;
beforeEach(async () => {
  ctx = await createSqliteTestDb();
});
afterEach(async () => {
  await ctx.cleanup();
});
async function source(domain = "movie", monitorMode = "all", filters = {}) {
  return new ListSyncEngine(ctx.handle.db).createSource({
    name: `Fixture list ${randomUUID()}`,
    kind: "url",
    domain,
    monitorMode,
    filters,
  });
}
async function snapshot(sourceId: string, title: string, year: number | null = 2026, key = title) {
  const id = randomUUID();
  await ctx.handle.db
    .insertInto("list_items")
    .values({
      id,
      source_id: sourceId,
      external_key: key,
      title,
      year,
      resolved_identity_id: null,
      first_seen_at: nowIso(),
      last_seen_at: nowIso(),
      absent_since: null,
    })
    .execute();
  return id;
}

describe("durable list snapshot materialization", () => {
  it("adds old unresolved snapshots and retries idempotently across repeated and concurrent sources", async () => {
    const first = await source();
    const second = await source();
    await snapshot(first, "Arrival", 2016);
    await snapshot(second, "Arrival", 2016);
    const results = await Promise.all([
      materializeListSource(ctx.handle.db, first),
      materializeListSource(ctx.handle.db, second),
    ]);
    expect(results.reduce((n, result) => n + result.added, 0)).toBe(1);
    const repeat = await materializeListSource(ctx.handle.db, first);
    expect(repeat.added).toBe(0);
    expect(repeat.existing).toBe(1);
    const movies = await ctx.handle.db.selectFrom("movies").selectAll().execute();
    expect(movies).toHaveLength(1);
    const items = await ctx.handle.db
      .selectFrom("list_items")
      .select(["resolved_identity_id"])
      .execute();
    expect(items.every((item) => item.resolved_identity_id === movies[0]!.identity_id)).toBe(true);
    expect(
      await ctx.handle.db
        .selectFrom("external_aliases")
        .selectAll()
        .where("provider", "=", "import-list")
        .execute()
    ).toHaveLength(2);
  });
  it("rechecks filters, exclusions and deliberate tombstones before adding", async () => {
    const id = await source("movie", "all", { minYear: 2020 });
    await snapshot(id, "Old", 2010);
    await snapshot(id, "Unknown year", null);
    await snapshot(id, "Deleted", 2026);
    await snapshot(id, "Excluded", 2026);
    await snapshot(id, "Allowed", 2026);
    await new TombstoneService(ctx.handle.db).record({
      title: "Deleted",
      reason: "manually_deleted",
    });
    await ctx.handle.db
      .insertInto("list_exclusions")
      .values({
        id: randomUUID(),
        source_id: id,
        external_key: "Excluded",
        title: "Excluded",
        year: null,
        reason: "operator",
        created_at: nowIso(),
        created_by: null,
      })
      .execute();
    const result = await materializeListSource(ctx.handle.db, id);
    expect(result.added).toBe(1);
    expect(result.skipped).toBe(4);
    expect(
      (await ctx.handle.db.selectFrom("movies").select(["title"]).execute()).map((row) => row.title)
    ).toEqual(["Allowed"]);
  });
  it("honors none and future-only monitoring without overriding existing monitoring", async () => {
    const none = await source("series", "none");
    await snapshot(none, "Unmonitored series");
    await materializeListSource(ctx.handle.db, none);
    expect(
      (await ctx.handle.db.selectFrom("series").select(["monitored"]).executeTakeFirstOrThrow())
        .monitored
    ).toBe(0);
    const future = await source("movie", "future-only");
    await snapshot(future, "Past", new Date().getUTCFullYear() - 1);
    await snapshot(future, "Future", new Date().getUTCFullYear() + 1);
    expect((await materializeListSource(ctx.handle.db, future)).added).toBe(1);
  });
  it("does not attach ambiguous names or cross-domain snapshot references", async () => {
    const id = await source();
    await new MovieRepository(ctx.handle.db).create({ title: "Duplicate", year: 2026 });
    await new MovieRepository(ctx.handle.db).create({ title: "Duplicate", year: 2026 });
    await snapshot(id, "Duplicate");
    const book = await new BookRepository(ctx.handle.db).createAuthor({ name: "Real author" });
    const corrupt = await snapshot(id, "Wrong domain");
    await ctx.handle.db
      .updateTable("list_items")
      .set({ resolved_identity_id: book })
      .where("id", "=", corrupt)
      .execute();
    const result = await materializeListSource(ctx.handle.db, id);
    expect(result.added).toBe(0);
    expect(result.errors).toHaveLength(2);
  });
  it("requires real author evidence for new books and can materialize an explicitly resolved author", async () => {
    const id = await source("book", "none");
    await snapshot(id, "Book without author");
    const blocked = await materializeListSource(ctx.handle.db, id);
    expect(blocked.errors[0]).toContain("AUTHOR_REQUIRED");
    expect(await ctx.handle.db.selectFrom("authors").selectAll().execute()).toHaveLength(0);
    const authorId = await new BookRepository(ctx.handle.db).createAuthor({
      name: "Verified Author",
    });
    const resolved = await materializeListSource(ctx.handle.db, id, {
      resolveBookAuthor: async () => authorId,
    });
    expect(resolved.added).toBe(1);
    const work = await ctx.handle.db.selectFrom("works").selectAll().executeTakeFirstOrThrow();
    expect(work.author_identity_id).toBe(authorId);
    expect(work.monitored).toBe(0);
  });
  it("requires review after a linked title changes, preserves identity, and respects later removal", async () => {
    const id = await source();
    const movieId = await new MovieRepository(ctx.handle.db).create({
      title: "Original name",
      year: 2026,
      monitored: false,
    });
    const itemId = await snapshot(id, "Original name");
    expect((await materializeListSource(ctx.handle.db, id)).monitored).toBe(1);
    await ctx.handle.db
      .updateTable("movies")
      .set({ title: "Operator corrected name", monitored: 0 })
      .where("identity_id", "=", movieId)
      .execute();
    const renamed = await materializeListSource(ctx.handle.db, id);
    expect(renamed.monitored).toBe(0);
    expect(renamed.errors[0]).toContain("IDENTITY_CONFLICT");
    expect(await ctx.handle.db.selectFrom("movies").selectAll().execute()).toHaveLength(1);
    await new TombstoneService(ctx.handle.db).record({
      title: "Different provider name",
      identityId: movieId,
      reason: "manually_deleted",
    });
    await ctx.handle.db
      .updateTable("movies")
      .set({ monitored: 0 })
      .where("identity_id", "=", movieId)
      .execute();
    const removed = await materializeListSource(ctx.handle.db, id);
    expect(removed.skipped).toBe(1);
    expect(removed.items[0]!.reason).toContain("TOMBSTONED");
    expect(
      (
        await ctx.handle.db
          .selectFrom("list_items")
          .select(["resolved_identity_id"])
          .where("id", "=", itemId)
          .executeTakeFirstOrThrow()
      ).resolved_identity_id
    ).toBe(movieId);
  });

  it("resolves repeated titles within one snapshot against earlier writes without duplicate identities", async () => {
    const id = await source("movie", "none");
    await snapshot(id, "Same snapshot movie", 2026, "first");
    await snapshot(id, "Same snapshot movie", 2026, "second");
    expect(await materializeListSource(ctx.handle.db, id)).toMatchObject({
      added: 1,
      existing: 1,
      errors: [],
    });
    await ctx.handle.db
      .updateTable("list_sources")
      .set({ monitor_mode: "all" })
      .where("id", "=", id)
      .execute();
    expect(await materializeListSource(ctx.handle.db, id)).toMatchObject({
      monitored: 1,
      existing: 1,
      added: 0,
      errors: [],
    });
    expect(await ctx.handle.db.selectFrom("movies").selectAll().execute()).toHaveLength(1);
  });

  it("commits default book targets atomically and preserves them when a none policy becomes all", async () => {
    const id = await source("book", "none");
    await snapshot(id, "Atomic book");
    const authorId = await new BookRepository(ctx.handle.db).createAuthor({
      name: "Atomic Author",
    });
    const options = { resolveBookAuthor: async () => authorId };
    await ctx.handle.db
      .updateTable("list_sources")
      .set({ tags: "{invalid" })
      .where("id", "=", id)
      .execute();
    await expect(materializeListSource(ctx.handle.db, id, options)).rejects.toThrow();
    expect(await ctx.handle.db.selectFrom("works").selectAll().execute()).toHaveLength(0);
    expect(
      await ctx.handle.db.selectFrom("book_format_targets").selectAll().execute()
    ).toHaveLength(0);
    await ctx.handle.db
      .updateTable("list_sources")
      .set({ tags: "[]" })
      .where("id", "=", id)
      .execute();
    expect((await materializeListSource(ctx.handle.db, id, options)).added).toBe(1);
    const targets = await ctx.handle.db.selectFrom("book_format_targets").selectAll().execute();
    expect(targets).toMatchObject([{ format: "epub", monitored: 1, state: "wanted" }]);
    expect(
      (await ctx.handle.db.selectFrom("works").selectAll().executeTakeFirstOrThrow()).monitored
    ).toBe(0);
    await ctx.handle.db
      .updateTable("list_sources")
      .set({ monitor_mode: "all" })
      .where("id", "=", id)
      .execute();
    expect((await materializeListSource(ctx.handle.db, id, options)).monitored).toBe(1);
    expect(await ctx.handle.db.selectFrom("book_format_targets").selectAll().execute()).toEqual(
      targets
    );
  });

  it("ignores absent snapshots and never applies a paused source", async () => {
    const id = await source();
    const itemId = await snapshot(id, "Absent movie");
    await ctx.handle.db
      .updateTable("list_items")
      .set({ absent_since: nowIso() })
      .where("id", "=", itemId)
      .execute();
    expect((await materializeListSource(ctx.handle.db, id)).items).toHaveLength(0);
    await snapshot(id, "Paused movie");
    await ctx.handle.db
      .updateTable("list_sources")
      .set({ enabled: 0 })
      .where("id", "=", id)
      .execute();
    expect((await materializeListSource(ctx.handle.db, id)).errors[0]).toContain("paused");
    expect(await ctx.handle.db.selectFrom("movies").selectAll().execute()).toHaveLength(0);
  });

  it("never calls the author provider for filtered or tombstoned books", async () => {
    const id = await source("book", "all", { minYear: 2020 });
    await snapshot(id, "Too old", 2010);
    await snapshot(id, "Removed book", 2026);
    await new TombstoneService(ctx.handle.db).record({
      title: "Removed book",
      reason: "manually_deleted",
    });
    let calls = 0;
    const result = await materializeListSource(ctx.handle.db, id, {
      resolveBookAuthor: async () => {
        calls++;
        return null;
      },
    });
    expect(calls).toBe(0);
    expect(result.skipped).toBe(2);
  });

  it("rotates a durable lookup budget so fifty ambiguous books cannot starve later resolvable books", async () => {
    const id = await source("book");
    // the lookup budget is under test here, not ST062's per-run addition limit (default 25)
    await ctx.handle.db
      .updateTable("list_sources")
      .set({ max_additions_per_run: 1000 })
      .where("id", "=", id)
      .execute();
    for (let index = 0; index < 80; index++) await snapshot(id, `Rotation book ${index}`);
    const ordered = await ctx.handle.db
      .selectFrom("list_items")
      .select(["id", "external_key"])
      .where("source_id", "=", id)
      .orderBy("id")
      .execute();
    const resolvable = new Set(ordered.slice(50).map((item) => item.external_key));
    const authorId = await new BookRepository(ctx.handle.db).createAuthor({
      name: "Rotation Author",
    });
    let calls = 0;
    const resolveBookAuthor = async (item: { externalKey: string }) => {
      calls++;
      return resolvable.has(item.externalKey) ? authorId : null;
    };
    expect((await materializeListSource(ctx.handle.db, id, { resolveBookAuthor })).added).toBe(0);
    expect(calls).toBe(50);
    expect(
      await ctx.handle.db
        .selectFrom("app_settings")
        .select("value")
        .where("key", "=", `internal.list-author-cursor:${id}`)
        .executeTakeFirstOrThrow()
    ).toEqual({ value: ordered[49]!.id });
    // A fresh invocation uses persisted state, including after a worker restart.
    expect((await materializeListSource(ctx.handle.db, id, { resolveBookAuthor })).added).toBe(30);
    expect(calls).toBe(100);
    expect(await ctx.handle.db.selectFrom("works").selectAll().execute()).toHaveLength(30);
  });

  it("advances a cancelled lookup batch and releases database locks before calling the provider", async () => {
    const id = await source("book");
    for (let index = 0; index < 51; index++) await snapshot(id, `Cancelled rotation ${index}`);
    const ordered = await ctx.handle.db
      .selectFrom("list_items")
      .select(["external_key"])
      .where("source_id", "=", id)
      .orderBy("id")
      .execute();
    const controller = new AbortController();
    await expect(
      materializeListSource(ctx.handle.db, id, {
        signal: controller.signal,
        resolveBookAuthor: async () => {
          // This separate transaction would block if source/global DB locks spanned provider I/O.
          await ctx.handle.db.transaction().execute(async (trx) => {
            await trx
              .updateTable("list_sources")
              .set({ name: "Source edited during lookup" })
              .where("id", "=", id)
              .execute();
          });
          controller.abort(new Error("operator cancelled lookup"));
          return null;
        },
      })
    ).rejects.toThrow("operator cancelled lookup");
    expect(await ctx.handle.db.selectFrom("works").selectAll().execute()).toHaveLength(0);
    const attempted: string[] = [];
    await materializeListSource(ctx.handle.db, id, {
      resolveBookAuthor: async (item) => {
        attempted.push(item.externalKey);
        return null;
      },
    });
    expect(attempted).toHaveLength(50);
    expect(attempted[0]).toBe(ordered[50]!.external_key);
  });

  it("refuses author evidence if its canonical name changes before materialization", async () => {
    const id = await source("book");
    await snapshot(id, "First identity check");
    await snapshot(id, "Second identity check");
    const authorId = await new BookRepository(ctx.handle.db).createAuthor({
      name: "Originally resolved author",
    });
    let calls = 0;
    const result = await materializeListSource(ctx.handle.db, id, {
      resolveBookAuthor: async () => {
        if (++calls === 1) return authorId;
        await ctx.handle.db
          .updateTable("authors")
          .set({ name: "Different author identity" })
          .where("identity_id", "=", authorId)
          .execute();
        return null;
      },
    });
    expect(result.added).toBe(0);
    expect(result.errors).toHaveLength(2);
    expect(await ctx.handle.db.selectFrom("works").selectAll().execute()).toHaveLength(0);
  });

  it("rolls back the whole materialization if persisted configuration is invalid", async () => {
    const id = await source();
    await snapshot(id, "No partial add");
    await ctx.handle.db
      .updateTable("list_sources")
      .set({ tags: "{broken" })
      .where("id", "=", id)
      .execute();
    await expect(materializeListSource(ctx.handle.db, id)).rejects.toThrow();
    expect(await ctx.handle.db.selectFrom("movies").selectAll().execute()).toHaveLength(0);
    expect(
      (
        await ctx.handle.db
          .selectFrom("list_items")
          .select(["resolved_identity_id"])
          .executeTakeFirstOrThrow()
      ).resolved_identity_id
    ).toBeNull();
  });
});

describe("ST062 per-run addition limit", () => {
  it("adds at most the limit per run and keeps the rest for the next run", async () => {
    const id = await source();
    await ctx.handle.db
      .updateTable("list_sources")
      .set({ max_additions_per_run: 2 })
      .where("id", "=", id)
      .execute();
    for (const title of ["Alpha", "Bravo", "Charlie"]) await snapshot(id, title);
    const firstRun = await materializeListSource(ctx.handle.db, id);
    expect(firstRun.added).toBe(2);
    expect(firstRun.held).toBe(1);
    const nextRun = await materializeListSource(ctx.handle.db, id);
    expect(nextRun.added).toBe(1);
    expect(nextRun.held).toBe(0);
    expect(await ctx.handle.db.selectFrom("movies").selectAll().execute()).toHaveLength(3);
  });
});
