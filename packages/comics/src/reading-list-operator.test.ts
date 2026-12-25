import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { sql, type Db } from "@mediarr/database";
import { createSqliteTestDb, testDialects, type TestDbContext } from "@mediarr/database/testing";
import { ComicCollectionRepository } from "./collections.js";
import { ComicRepository } from "./repository.js";
import { ComicReadingListOperator, COMIC_READING_LIST_LIMITS } from "./reading-list-operator.js";

describe.each(await testDialects())("reading-list member pages [$name]", ({ create, name }) => {
  let ctx: TestDbContext;
  let db: Db;
  let operator: ComicReadingListOperator;
  let collections: ComicCollectionRepository;
  beforeEach(async () => {
    ctx = await create();
    db = ctx.handle.db;
    operator = new ComicReadingListOperator(db);
    collections = new ComicCollectionRepository(db);
  });
  afterEach(async () => ctx.cleanup());

  const state = async () =>
    Promise.all([
      db.selectFrom("comic_reading_lists").selectAll().orderBy("id").execute(),
      db.selectFrom("comic_reading_list_items").selectAll().orderBy("position").execute(),
      db.selectFrom("comic_issues").selectAll().execute(),
      db.selectFrom("comic_series").selectAll().execute(),
      db.selectFrom("media_identities").selectAll().execute(),
      db.selectFrom("file_assets").selectAll().execute(),
      db.selectFrom("jobs").selectAll().execute(),
      db.selectFrom("events").selectAll().execute(),
      db.selectFrom("ownership_claims").selectAll().execute(),
    ]);

  it("pages 513 sparse-position descriptors past the editor bound without writes", async () => {
    const id = await collections.createReadingList({ name: "Large CBL", source: "cbl" });
    for (let start = 0; start < 513; start += 50)
      await db
        .insertInto("comic_reading_list_items")
        .values(
          Array.from({ length: Math.min(50, 513 - start) }, (_, i) => ({
            list_id: id,
            position: (start + i) * 3,
            series_title: "Raw series",
            issue_identifier: `Annual ${start + i}`,
            issue_identity_id: null,
          }))
        )
        .execute();
    const before = await state();
    const first = await operator.members(id, { limit: 50, offset: 0 });
    const second = await operator.members(id, { limit: 50, offset: 50 });
    const last = await operator.members(id, { limit: 50, offset: 500 });
    const terminal = await operator.members(id, { limit: 50, offset: 513 });
    expect(first.list).toEqual({
      id,
      name: "Large CBL",
      source: "cbl",
      updatedAt: expect.any(String),
      archivedAt: null,
    });
    expect(Object.keys(first).sort()).toEqual(["items", "list", "pagination"]);
    expect(first.pagination).toEqual({ limit: 50, offset: 0, hasMore: true });
    expect(first.items).toHaveLength(50);
    expect(second.items[0]).toEqual({
      position: 150,
      seriesTitle: "Raw series",
      issueIdentifier: "Annual 50",
      issueIdentityId: null,
      linkedIssue: null,
    });
    expect(second.pagination.hasMore).toBe(true);
    expect(last.items).toHaveLength(13);
    expect(last.items.at(-1)?.position).toBe(1536);
    expect(last.pagination.hasMore).toBe(false);
    expect(terminal.items).toEqual([]);
    expect(terminal.pagination.hasMore).toBe(false);
    await expect(operator.getSnapshot(id)).rejects.toMatchObject({ statusCode: 413 });
    expect(await state()).toEqual(before);
  });

  it("distinguishes an empty archived list from a missing parent", async () => {
    const id = await collections.createReadingList({ name: "Empty" });
    const archivedAt = "2026-10-19T00:00:00.000Z";
    await db
      .updateTable("comic_reading_lists")
      .set({ archived_at: archivedAt })
      .where("id", "=", id)
      .execute();
    expect(await operator.members(id, { limit: 1, offset: 100000 })).toMatchObject({
      list: { id, archivedAt },
      items: [],
      pagination: { limit: 1, offset: 100000, hasMore: false },
    });
    await expect(operator.members("missing", { limit: 50, offset: 0 })).rejects.toMatchObject({
      statusCode: 404,
    });
  });

  it.each([
    [0, 0],
    [51, 0],
    [1.5, 0],
    [NaN, 0],
    [50, -1],
    [50, 100001],
    [50, 0.5],
    [50, Infinity],
  ])("refuses invalid page boundaries %s/%s", async (limit, offset) => {
    await expect(operator.members("missing", { limit, offset })).rejects.toMatchObject({
      statusCode: 400,
    });
  });

  it("inspects only the requested member window and rejects invalid identities", async () => {
    const id = await collections.createReadingList({ name: "Window" });
    await collections.setReadingListItems(
      id,
      Array.from({ length: 3 }, (_, i) => ({
        seriesTitle: i === 2 ? "x".repeat(513) : "Safe",
        issueIdentifier: String(i),
      }))
    );
    const before = await state();
    expect((await operator.members(id, { limit: 1, offset: 0 })).items).toHaveLength(1);
    await expect(operator.members(id, { limit: 1, offset: 2 })).rejects.toMatchObject({
      statusCode: 413,
    });
    for (const invalid of ["", "x".repeat(65)])
      await expect(operator.members(invalid, { limit: 1, offset: 0 })).rejects.toMatchObject({
        statusCode: 400,
      });
    expect(await state()).toEqual(before);
  });

  it.each([
    "name",
    "source",
    "updated_at",
    "archived_at",
    "series_title",
    "issue_identifier",
  ] as const)("refuses oversized %s before hydration", async (column) => {
    const id = await collections.createReadingList({ name: "Bounded" });
    await collections.setReadingListItems(id, [{ seriesTitle: "Series", issueIdentifier: "1" }]);
    const secret = `private-${column}:` + "x".repeat(5000);
    const parent = ["name", "source", "updated_at", "archived_at"].includes(column);
    await sql`update ${sql.table(parent ? "comic_reading_lists" : "comic_reading_list_items")} set ${sql.ref(column)} = ${secret}`.execute(
      db
    );
    const before = await state();
    await expect(operator.members(id, { limit: 50, offset: 0 })).rejects.toMatchObject({
      statusCode: 413,
    });
    expect(await state()).toEqual(before);
  });

  if (name === "sqlite")
    it.each([
      "name",
      "source",
      "updated_at",
      "archived_at",
      "series_title",
      "issue_identifier",
      "position",
      "linked title",
    ])("refuses non-text/corrupt SQLite %s before raw hydration", async (column) => {
      const comics = new ComicRepository(db);
      const series = await comics.createSeries({ title: "Linked" });
      const issue = await comics.upsertIssue(series, { issueIdentifier: "1" });
      const id = await collections.createReadingList({ name: "Binary" });
      await collections.setReadingListItems(id, [
        { seriesTitle: "Linked", issueIdentifier: "1", issueIdentityId: issue },
      ]);
      const secret = Buffer.from("private-binary-cell");
      const table = ["name", "source", "updated_at", "archived_at"].includes(column)
        ? "comic_reading_lists"
        : column === "linked title"
          ? "comic_issues"
          : "comic_reading_list_items";
      await sql`update ${sql.table(table)} set ${sql.ref(column === "linked title" ? "title" : column)} = ${secret}`.execute(
        db
      );
      const before = await state();
      const observed: unknown[] = [];
      const reader = new ComicReadingListOperator(
        observeSelectedRows(db, table, (rows) => observed.push(rows))
      );
      await expect(reader.members(id, { limit: 50, offset: 0 })).rejects.toMatchObject({
        statusCode: 413,
      });
      expect(JSON.stringify(observed)).not.toContain("private-binary-cell");
      expect(JSON.stringify(observed)).not.toContain(JSON.stringify(secret));
      expect(await state()).toEqual(before);
    });

  it("hydrates current linked evidence and leaves all rows unchanged", async () => {
    const comics = new ComicRepository(db);
    const series = await comics.createSeries({ title: "Current series" });
    const issue = await comics.upsertIssue(series, { issueIdentifier: "1" });
    const id = await collections.createReadingList({ name: "Linked" });
    await collections.setReadingListItems(id, [
      { seriesTitle: "Original descriptor", issueIdentifier: "Annual", issueIdentityId: issue },
    ]);
    await db
      .updateTable("comic_issues")
      .set({ issue_identifier: "2" })
      .where("identity_id", "=", issue)
      .execute();
    const before = await state();
    expect((await operator.members(id, { limit: 50, offset: 0 })).items[0]).toMatchObject({
      seriesTitle: "Original descriptor",
      issueIdentifier: "Annual",
      linkedIssue: {
        state: "valid",
        identityId: issue,
        seriesTitle: "Current series",
        issueIdentifier: "2",
      },
    });
    expect(await state()).toEqual(before);
  });

  it("refuses oversized linked evidence before hydration and marks changed identities invalid", async () => {
    const comics = new ComicRepository(db);
    const series = await comics.createSeries({ title: "Linked boundary" });
    const issue = await comics.upsertIssue(series, { issueIdentifier: "1" });
    const id = await collections.createReadingList({ name: "Linked boundary" });
    await collections.setReadingListItems(id, [
      { seriesTitle: "Descriptor", issueIdentifier: "1", issueIdentityId: issue },
    ]);
    await db
      .updateTable("media_identities")
      .set({ kind: "comic-series" })
      .where("id", "=", issue)
      .execute();
    expect(
      (await operator.members(id, { limit: 50, offset: 0 })).items[0]?.linkedIssue
    ).toMatchObject({ identityId: issue, state: "invalid" });
    const secret = "private-linked:" + "x".repeat(513);
    await db
      .updateTable("comic_issues")
      .set({ title: secret })
      .where("identity_id", "=", issue)
      .execute();
    const before = await state();
    const observed: unknown[] = [];
    const reader = new ComicReadingListOperator(
      db.withPlugin({
        transformQuery: ({ node }) => node,
        async transformResult({ result }) {
          observed.push(result.rows);
          return result;
        },
      })
    );
    await expect(reader.members(id, { limit: 50, offset: 0 })).rejects.toMatchObject({
      statusCode: 413,
    });
    expect(JSON.stringify(observed)).not.toContain(secret);
    expect(await state()).toEqual(before);
  });

  if (name === "postgres")
    it("keeps one repeatable-read view across concurrent linked drift", async () => {
      const comics = new ComicRepository(db);
      const series = await comics.createSeries({ title: "Before drift" });
      const issue = await comics.upsertIssue(series, { issueIdentifier: "1" });
      const id = await collections.createReadingList({ name: "Coherent" });
      await collections.setReadingListItems(id, [
        { seriesTitle: "Descriptor", issueIdentifier: "1", issueIdentityId: issue },
      ]);
      let reads = 0;
      const reader = new ComicReadingListOperator(
        db.withPlugin({
          transformQuery: ({ node }) => node,
          async transformResult({ result }) {
            if (++reads === 1)
              await db
                .updateTable("comic_series")
                .set({ title: "After drift" })
                .where("identity_id", "=", series)
                .execute();
            return result;
          },
        })
      );
      expect(
        (await reader.members(id, { limit: 50, offset: 0 })).items[0]?.linkedIssue?.seriesTitle
      ).toBe("Before drift");
      expect(
        (await operator.members(id, { limit: 50, offset: 0 })).items[0]?.linkedIssue?.seriesTitle
      ).toBe("After drift");
    });
});

function growBetweenReads(db: Db, table: string, mutate: () => Promise<unknown>): Db {
  let reads = 0;
  const wrapQuery = (query: object): object =>
    new Proxy(query, {
      get(target, property) {
        const value = Reflect.get(target, property, target);
        if (typeof value !== "function") return value;
        if (["execute", "executeTakeFirst", "executeTakeFirstOrThrow"].includes(String(property)))
          return async (...args: unknown[]) => {
            reads++;
            if (reads === 2) await mutate();
            return Reflect.apply(value, target, args);
          };
        return (...args: unknown[]) => wrapQuery(Reflect.apply(value, target, args) as object);
      },
    });
  const wrappedDb = new Proxy(db, {
    get(target, property) {
      if (property === "transaction")
        return () => ({
          execute: (callback: (trx: Db) => Promise<unknown>) => callback(wrappedDb),
        });
      if (property === "selectFrom")
        return (source: string) => {
          const query = target.selectFrom(source as never);
          return source === table ? wrapQuery(query) : query;
        };
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as Db;
  return wrappedDb;
}

function observeSelectedRows(db: Db, table: string, onRows: (rows: unknown) => void): Db {
  const wrapQuery = (query: object): object =>
    new Proxy(query, {
      get(target, property) {
        const value = Reflect.get(target, property, target);
        if (typeof value !== "function") return value;
        if (["execute", "executeTakeFirst", "executeTakeFirstOrThrow"].includes(String(property)))
          return async (...args: unknown[]) => {
            const rows = await Reflect.apply(value, target, args);
            onRows(rows);
            return rows;
          };
        return (...args: unknown[]) => wrapQuery(Reflect.apply(value, target, args) as object);
      },
    });
  const wrappedDb = new Proxy(db, {
    get(target, property) {
      if (property === "transaction")
        return () => ({
          execute: (callback: (trx: Db) => Promise<unknown>) => callback(wrappedDb),
        });
      if (property === "selectFrom")
        return (source: string) => {
          const query = target.selectFrom(source as never);
          return source === table ? wrapQuery(query) : query;
        };
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as Db;
  return wrappedDb;
}

describe("ComicReadingListOperator", () => {
  let ctx: TestDbContext;
  let operator: ComicReadingListOperator;
  let collections: ComicCollectionRepository;
  let comics: ComicRepository;
  const authorize = async () => undefined;

  beforeEach(async () => {
    ctx = await createSqliteTestDb();
    operator = new ComicReadingListOperator(ctx.handle.db);
    collections = new ComicCollectionRepository(ctx.handle.db);
    comics = new ComicRepository(ctx.handle.db);
  });

  afterEach(async () => {
    await ctx.cleanup();
  });

  it.each(["number", "parent", "parent title", "issue title"])(
    "refuses a selected issue whose %s changed since the picker without changing the list",
    async (drift) => {
      const series = await comics.createSeries({ title: "Reviewed picker" });
      const otherSeries = await comics.createSeries({ title: "Other parent" });
      const issueId = await comics.upsertIssue(series, { issueIdentifier: "1" });
      const picked = (await operator.searchIssues({ query: "Reviewed", limit: 25, offset: 0 }))
        .issues[0]!;
      const before = await operator.create({ name: "Picker drift" }, authorize);
      if (drift === "parent title")
        await ctx.handle.db
          .updateTable("comic_series")
          .set({ title: "Renamed parent" })
          .where("identity_id", "=", series)
          .execute();
      else if (drift === "issue title")
        await ctx.handle.db
          .updateTable("comic_issues")
          .set({ title: "Changed after picker review" })
          .where("identity_id", "=", issueId)
          .execute();
      else
        await ctx.handle.db
          .updateTable("comic_issues")
          .set(drift === "number" ? { issue_identifier: "2" } : { series_identity_id: otherSeries })
          .where("identity_id", "=", issueId)
          .execute();
      await expect(
        operator.update(
          before.id,
          before.revision,
          {
            items: [{ kind: "issue", issueId, expectedIssueRevision: picked.revision }],
          },
          authorize
        )
      ).rejects.toMatchObject({ statusCode: 409 });
      expect(await operator.getSnapshot(before.id)).toEqual(before);
    }
  );

  it.each(
    [1, 2, 3].flatMap((grant) =>
      ["parent", "member", "selected"].map((drift) => ({ grant, drift }))
    )
  )("rolls back $drift drift at update grant $grant", async ({ grant, drift }) => {
    const series = await comics.createSeries({ title: "Final grant" });
    const issueId = await comics.upsertIssue(series, { issueIdentifier: "1" });
    const picked = (await operator.searchIssues({ query: "Final grant", limit: 25, offset: 0 }))
      .issues[0]!;
    const created = await operator.create({ name: "Before final grant" }, authorize);
    const before = await operator.update(
      created.id,
      created.revision,
      { items: [{ kind: "descriptor", seriesTitle: "Existing", issueIdentifier: "1" }] },
      authorize
    );
    let grants = 0;
    await expect(
      operator.update(
        before.id,
        before.revision,
        {
          name: "Reviewed name",
          items: [{ kind: "issue", issueId, expectedIssueRevision: picked.revision }],
        },
        async (trx) => {
          if (++grants !== grant) return;
          if (drift === "parent")
            await trx
              .updateTable("comic_reading_lists")
              .set({ name: "Grant changed" })
              .where("id", "=", before.id)
              .execute();
          if (drift === "member")
            await trx
              .updateTable("comic_reading_list_items")
              .set({ issue_identifier: "Grant changed" })
              .where("list_id", "=", before.id)
              .execute();
          if (drift === "selected")
            await trx
              .updateTable("comic_issues")
              .set({ issue_identifier: "Grant changed" })
              .where("identity_id", "=", issueId)
              .execute();
        }
      )
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(grants).toBe(grant);
    expect(await operator.getSnapshot(before.id)).toEqual(before);
    expect(
      (
        await ctx.handle.db
          .selectFrom("comic_issues")
          .select("issue_identifier")
          .where("identity_id", "=", issueId)
          .executeTakeFirstOrThrow()
      ).issue_identifier
    ).toBe("1");
  });

  it("rereads creation after the final grant and rolls back a changed manual list", async () => {
    let grants = 0;
    await expect(
      operator.create({ name: "Reviewed create" }, async (trx) => {
        if (++grants === 2)
          await trx.updateTable("comic_reading_lists").set({ source: "cbl" }).execute();
      })
    ).rejects.toMatchObject({ statusCode: 409 });
    expect((await operator.list({ limit: 50, offset: 0 })).lists).toEqual([]);
  });

  it("archives and restores a reviewed list without changing members or linked issue evidence", async () => {
    const series = await comics.createSeries({ title: "Lifecycle Series" });
    const issueId = await comics.upsertIssue(series, { issueIdentifier: "1" });
    const picked = (await operator.searchIssues({ query: "Lifecycle", limit: 25, offset: 0 }))
      .issues[0]!;
    const created = await operator.create({ name: "Lifecycle" }, authorize);
    const before = await operator.update(
      created.id,
      created.revision,
      { items: [{ kind: "issue", issueId, expectedIssueRevision: picked.revision }] },
      authorize
    );
    const members = await ctx.handle.db
      .selectFrom("comic_reading_list_items")
      .selectAll()
      .where("list_id", "=", before.id)
      .execute();
    const issue = await ctx.handle.db
      .selectFrom("comic_issues")
      .selectAll()
      .where("identity_id", "=", issueId)
      .executeTakeFirstOrThrow();

    const archived = await operator.setArchived(before.id, before.revision, true, authorize);
    expect(archived.archivedAt).toEqual(expect.any(String));
    expect(archived.revision).not.toBe(before.revision);
    await expect(
      operator.update(archived.id, archived.revision, { name: "No" }, authorize)
    ).rejects.toMatchObject({ statusCode: 409 });

    const restored = await operator.setArchived(before.id, archived.revision, false, authorize);
    expect(restored.archivedAt).toBeNull();
    expect(restored.items).toEqual(before.items);
    expect(
      await ctx.handle.db
        .selectFrom("comic_reading_list_items")
        .selectAll()
        .where("list_id", "=", before.id)
        .execute()
    ).toEqual(members);
    expect(
      await ctx.handle.db
        .selectFrom("comic_issues")
        .selectAll()
        .where("identity_id", "=", issueId)
        .executeTakeFirstOrThrow()
    ).toEqual(issue);
  });

  it("permanently removes only a reviewed archived list and records its server-owned actor", async () => {
    const created = await operator.create({ name: "Permanent removal" }, authorize);
    const saved = await operator.update(
      created.id,
      created.revision,
      {
        items: [
          { kind: "descriptor", seriesTitle: "Unresolved series", issueIdentifier: "Annual 1" },
        ],
      },
      authorize
    );
    const archived = await operator.setArchived(saved.id, saved.revision, true, authorize);
    const actorId = randomUUID();

    await expect(
      operator.deleteArchived(archived.id, archived.revision, archived.name, actorId, authorize)
    ).resolves.toEqual({ id: archived.id, previousRevision: archived.revision, memberCount: 1 });
    await expect(operator.getSnapshot(archived.id)).rejects.toMatchObject({ statusCode: 404 });
    expect(
      await ctx.handle.db
        .selectFrom("comic_reading_list_items")
        .selectAll()
        .where("list_id", "=", archived.id)
        .execute()
    ).toEqual([]);
    const event = await ctx.handle.db
      .selectFrom("events")
      .selectAll()
      .where("resource_ref", "=", `comic-reading-list:${archived.id}`)
      .executeTakeFirstOrThrow();
    expect(event.type).toBe("comics.reading-list.deleted");
    expect(JSON.parse(event.payload)).toEqual({
      actorId,
      previousRevision: archived.revision,
      memberCount: 1,
      source: "manual",
      archivedAt: archived.archivedAt,
    });
  });

  it("refuses active, stale, misnamed, unknown and oversized removal snapshots", async () => {
    const active = await operator.create({ name: "Still active" }, authorize);
    await expect(
      operator.deleteArchived(active.id, active.revision, active.name, randomUUID(), authorize)
    ).rejects.toMatchObject({ statusCode: 409 });
    await expect(
      operator.deleteArchived("missing-list", "a".repeat(64), "Missing", randomUUID(), authorize)
    ).rejects.toMatchObject({ statusCode: 404 });

    const archived = await operator.setArchived(active.id, active.revision, true, authorize);
    await expect(
      operator.deleteArchived(
        archived.id,
        archived.revision,
        `${archived.name} `,
        randomUUID(),
        authorize
      )
    ).rejects.toMatchObject({ statusCode: 409 });
    await expect(
      operator.deleteArchived(archived.id, "f".repeat(64), archived.name, randomUUID(), authorize)
    ).rejects.toMatchObject({ statusCode: 409 });

    await ctx.handle.db
      .insertInto("comic_reading_list_items")
      .values(
        Array.from({ length: COMIC_READING_LIST_LIMITS.maxItems + 1 }, (_, position) => ({
          list_id: archived.id,
          position,
          issue_identity_id: null,
          series_title: "Too many members",
          issue_identifier: String(position),
        }))
      )
      .execute();
    await expect(
      operator.deleteArchived(
        archived.id,
        archived.revision,
        archived.name,
        randomUUID(),
        authorize
      )
    ).rejects.toMatchObject({ statusCode: 413 });
    expect(
      await ctx.handle.db
        .selectFrom("comic_reading_lists")
        .select("id")
        .where("id", "=", archived.id)
        .execute()
    ).toHaveLength(1);
  });

  it("refuses deletion when a current linked issue snapshot is ambiguous", async () => {
    const seriesId = await comics.createSeries({ title: "Ambiguous linked identity" });
    const issueId = await comics.upsertIssue(seriesId, { issueIdentifier: "1" });
    const picked = (
      await operator.searchIssues({ query: "Ambiguous linked", limit: 10, offset: 0 })
    ).issues[0]!;
    const created = await operator.create({ name: "Ambiguous snapshot" }, authorize);
    const saved = await operator.update(
      created.id,
      created.revision,
      { items: [{ kind: "issue", issueId, expectedIssueRevision: picked.revision }] },
      authorize
    );
    const archived = await operator.setArchived(saved.id, saved.revision, true, authorize);
    await ctx.handle.db
      .updateTable("media_identities")
      .set({ kind: "movie" })
      .where("id", "=", issueId)
      .execute();
    const current = await operator.getSnapshot(archived.id);
    expect(current.items[0]?.linkedIssue?.state).toBe("invalid");
    await expect(
      operator.deleteArchived(current.id, current.revision, current.name, randomUUID(), authorize)
    ).rejects.toMatchObject({ statusCode: 409 });
  });

  it.each(["member", "source"] as const)(
    "rolls back a %s change detected before archived-list deletion",
    async (drift) => {
      const created = await operator.create({ name: "Pre-delete drift" }, authorize);
      const withMember = await operator.update(
        created.id,
        created.revision,
        { items: [{ kind: "descriptor", seriesTitle: "Before", issueIdentifier: "1" }] },
        authorize
      );
      const archived = await operator.setArchived(
        withMember.id,
        withMember.revision,
        true,
        authorize
      );
      let calls = 0;
      const lateChange = async (trx: Db) => {
        calls++;
        if (calls !== 2) return;
        if (drift === "member")
          await trx
            .updateTable("comic_reading_list_items")
            .set({ issue_identifier: "Changed" })
            .where("list_id", "=", archived.id)
            .execute();
        else
          await trx
            .updateTable("comic_reading_lists")
            .set({ source: "cbl" })
            .where("id", "=", archived.id)
            .execute();
      };
      await expect(
        operator.deleteArchived(
          archived.id,
          archived.revision,
          archived.name,
          randomUUID(),
          lateChange
        )
      ).rejects.toMatchObject({ statusCode: 409 });
      expect(await operator.getSnapshot(archived.id)).toEqual(archived);
      expect(
        await ctx.handle.db
          .selectFrom("events")
          .selectAll()
          .where("resource_ref", "=", `comic-reading-list:${archived.id}`)
          .execute()
      ).toEqual([]);
    }
  );

  it("rolls back list, members and audit when authority fails after deletion", async () => {
    const created = await operator.create({ name: "Late grant" }, authorize);
    const saved = await operator.update(
      created.id,
      created.revision,
      { items: [{ kind: "descriptor", seriesTitle: "Retain", issueIdentifier: "2" }] },
      authorize
    );
    const archived = await operator.setArchived(saved.id, saved.revision, true, authorize);
    let calls = 0;
    await expect(
      operator.deleteArchived(
        archived.id,
        archived.revision,
        archived.name,
        randomUUID(),
        async () => {
          if (++calls === 3) throw new Error("late authority denied");
        }
      )
    ).rejects.toThrow("late authority denied");
    expect(await operator.getSnapshot(archived.id)).toEqual(archived);
    expect(
      await ctx.handle.db
        .selectFrom("events")
        .selectAll()
        .where("resource_ref", "=", `comic-reading-list:${archived.id}`)
        .execute()
    ).toEqual([]);
  });

  it("rolls back a deleted list when its audit insert fails", async () => {
    const created = await operator.create({ name: "Audit failure" }, authorize);
    const archived = await operator.setArchived(created.id, created.revision, true, authorize);
    await sql`CREATE TRIGGER reject_comic_list_delete_audit BEFORE INSERT ON events
      WHEN NEW.type = 'comics.reading-list.deleted'
      BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END`.execute(ctx.handle.db);
    await expect(
      operator.deleteArchived(
        archived.id,
        archived.revision,
        archived.name,
        randomUUID(),
        authorize
      )
    ).rejects.toThrow("audit unavailable");
    expect(await operator.getSnapshot(archived.id)).toEqual(archived);
  });

  it("deletes an imported CBL list while retaining its original source in the audit", async () => {
    const imported = await collections.importCbl(
      '<ReadingList><Name>Imported source</Name><Books><Book Series="Future" Number="Annual 3"/></Books></ReadingList>'
    );
    const created = await operator.getSnapshot(imported.listId);
    const archived = await operator.setArchived(created.id, created.revision, true, authorize);
    await operator.deleteArchived(
      archived.id,
      archived.revision,
      archived.name,
      randomUUID(),
      authorize
    );
    const event = await ctx.handle.db
      .selectFrom("events")
      .selectAll()
      .where("resource_ref", "=", `comic-reading-list:${archived.id}`)
      .executeTakeFirstOrThrow();
    expect(JSON.parse(event.payload)).toMatchObject({ source: "cbl", memberCount: 1 });
  });

  it("rolls back post-delete parent resurrection and its audit event", async () => {
    const created = await operator.create({ name: "Resurrection guard" }, authorize);
    const saved = await operator.update(
      created.id,
      created.revision,
      { items: [{ kind: "descriptor", seriesTitle: "Keep row", issueIdentifier: "3" }] },
      authorize
    );
    const archived = await operator.setArchived(saved.id, saved.revision, true, authorize);
    let calls = 0;
    const resurrection = async (trx: Db) => {
      if (++calls !== 3) return;
      await trx
        .insertInto("comic_reading_lists")
        .values({
          id: archived.id,
          name: archived.name,
          description: archived.description,
          source: archived.source,
          created_at: archived.createdAt,
          updated_at: archived.updatedAt,
          archived_at: archived.archivedAt,
        })
        .execute();
      await trx
        .insertInto("comic_reading_list_items")
        .values(
          archived.items.map((item) => ({
            list_id: archived.id,
            position: item.position,
            issue_identity_id: item.issueIdentityId,
            series_title: item.seriesTitle,
            issue_identifier: item.issueIdentifier,
          }))
        )
        .execute();
    };
    await expect(
      operator.deleteArchived(
        archived.id,
        archived.revision,
        archived.name,
        randomUUID(),
        resurrection
      )
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(await operator.getSnapshot(archived.id)).toEqual(archived);
    expect(
      await ctx.handle.db
        .selectFrom("events")
        .selectAll()
        .where("resource_ref", "=", `comic-reading-list:${archived.id}`)
        .execute()
    ).toEqual([]);
  });

  it("requires fresh authority and revision for idempotent lifecycle requests", async () => {
    const created = await operator.create({ name: "Lifecycle CAS" }, authorize);
    const archived = await operator.setArchived(created.id, created.revision, true, authorize);
    await expect(
      operator.setArchived(created.id, created.revision, true, authorize)
    ).rejects.toMatchObject({ statusCode: 409 });
    let grants = 0;
    const unchanged = await operator.setArchived(archived.id, archived.revision, true, async () => {
      grants++;
    });
    expect(grants).toBe(1);
    expect(unchanged).toEqual(archived);
    await expect(
      operator.setArchived(created.id, "invalid", false, authorize)
    ).rejects.toMatchObject({ statusCode: 400 });
    await expect(
      operator.setArchived("missing-list", "a".repeat(64), true, authorize)
    ).rejects.toMatchObject({ statusCode: 404 });
  });

  it("uses state-filtered pages and keeps oversized or corrupt lists review-only", async () => {
    const active = await operator.create({ name: "Active lifecycle" }, authorize);
    const archived = await operator.create({ name: "Archived lifecycle" }, authorize);
    await operator.setArchived(archived.id, archived.revision, true, authorize);
    expect(
      (await operator.list({ limit: 50, offset: 0 })).lists.map((item) => item.id)
    ).not.toContain(archived.id);
    expect(
      (await operator.list({ limit: 50, offset: 0, state: "archived" })).lists.map(
        (item) => item.id
      )
    ).toContain(archived.id);
    expect(
      (await operator.list({ limit: 50, offset: 0, state: "all" })).lists.map((item) => item.id)
    ).toEqual(expect.arrayContaining([active.id, archived.id]));
    await ctx.handle.db
      .insertInto("comic_reading_list_items")
      .values(
        Array.from({ length: COMIC_READING_LIST_LIMITS.maxItems + 1 }, (_, position) => ({
          list_id: archived.id,
          position,
          issue_identity_id: null,
          series_title: "Too large",
          issue_identifier: String(position),
        }))
      )
      .execute();
    await expect(
      operator.setArchived(archived.id, "a".repeat(64), false, authorize)
    ).rejects.toMatchObject({ statusCode: 413 });
  });

  it("creates and reviews exact linked issues and unresolved descriptors, then reorders and clears deliberately", async () => {
    const seriesId = await comics.createSeries({ title: "Exact Series" });
    const issueId = await comics.upsertIssue(seriesId, {
      issueIdentifier: "Annual 1",
      title: "Exact Annual",
    });
    const picked = (await operator.searchIssues({ query: "Exact Series", limit: 25, offset: 0 }))
      .issues[0]!;
    const created = await operator.create(
      { name: "Operator order", description: "Keep" },
      authorize
    );
    expect(created).toMatchObject({
      name: "Operator order",
      description: "Keep",
      source: "manual",
      items: [],
    });

    const saved = await operator.update(
      created.id,
      created.revision,
      {
        items: [
          { kind: "issue", issueId, expectedIssueRevision: picked.revision },
          { kind: "descriptor", seriesTitle: "Future Series", issueIdentifier: "Special 2" },
        ],
      },
      authorize
    );
    expect(saved.items).toEqual([
      expect.objectContaining({
        position: 0,
        issueIdentityId: issueId,
        seriesTitle: "Exact Series",
        issueIdentifier: "Annual 1",
        linkedIssue: expect.objectContaining({ state: "valid", identityId: issueId }),
      }),
      expect.objectContaining({
        position: 1,
        issueIdentityId: null,
        seriesTitle: "Future Series",
        issueIdentifier: "Special 2",
        linkedIssue: null,
      }),
    ]);
    expect(saved.description).toBe("Keep");

    const reordered = await operator.update(
      saved.id,
      saved.revision,
      {
        items: [
          {
            kind: "existing",
            position: 1,
            issueIdentityId: null,
            seriesTitle: "Future Series",
            issueIdentifier: "Special 2",
          },
          {
            kind: "existing",
            position: 0,
            issueIdentityId: issueId,
            seriesTitle: "Exact Series",
            issueIdentifier: "Annual 1",
          },
        ],
      },
      authorize
    );
    expect(
      reordered.items.map((item) => [
        item.position,
        item.seriesTitle,
        item.issueIdentifier,
        item.issueIdentityId,
      ])
    ).toEqual([
      [0, "Future Series", "Special 2", null],
      [1, "Exact Series", "Annual 1", issueId],
    ]);

    const cleared = await operator.update(
      reordered.id,
      reordered.revision,
      { items: [] },
      authorize
    );
    expect(cleared.items).toEqual([]);
    expect(cleared.name).toBe("Operator order");
  });

  it("keeps manga volume identity through reordering, delayed lookup and repeated import", async () => {
    const first = await comics.createSeries({ title: "物語", startYear: 2001 });
    const firstId = await comics.upsertIssue(first, { issueIdentifier: "1" });
    const xml = `<ReadingList><Name>Runs</Name><Books>
      <Book Series="物語" Number="1" Volume="2020" Year="2021"/>
      <Book Series="物語" Number="1" Volume="2001"/>
      <Book Series="物語" Number="1" Volume="2"/>
    </Books></ReadingList>`;
    const { listId } = await collections.importCbl(xml);
    const before = await operator.getSnapshot(listId);
    expect(before.items.map(item => item.issueIdentityId)).toEqual([null, firstId, null]);
    await operator.update(listId, before.revision, {
      items: [...before.items].reverse().map(({ position, seriesTitle, issueIdentifier, issueIdentityId }) =>
        ({ kind: "existing" as const, position, seriesTitle, issueIdentifier, issueIdentityId })),
    }, authorize);
    const later = await comics.createSeries({ title: "物語", startYear: 2020 });
    const laterId = await comics.upsertIssue(later, { issueIdentifier: "1" });
    expect(await collections.resolveReadingListItems(listId)).toBe(1);
    expect(await collections.resolveReadingListItems(listId)).toBe(0);
    expect((await operator.getSnapshot(listId)).items.map(item => item.issueIdentityId))
      .toEqual([null, firstId, laterId]);
    const again = await collections.importCbl(xml);
    expect((await operator.getSnapshot(again.listId)).items.map(item => item.issueIdentityId))
      .toEqual([laterId, firstId, null]);
    const ambiguous = await collections.importCbl(
      '<ReadingList><Name>Ambiguous</Name><Books><Book Series="物語" Number="1"/></Books></ReadingList>'
    );
    expect((await operator.getSnapshot(ambiguous.listId)).items[0]?.issueIdentityId).toBeNull();
  });

  it("preserves raw CBL descriptors and omitted membership during metadata edits", async () => {
    const imported = await collections.importCbl(
      '<ReadingList><Name>CBL list</Name><Books><Book Series="First" Number="1"/></Books></ReadingList>'
    );
    await collections.setReadingListItems(imported.listId, [
      { seriesTitle: "  Raw Legacy Series  ", issueIdentifier: "Annual 01" },
      { seriesTitle: "  Raw Legacy Series  ", issueIdentifier: "Annual 01" },
    ]);
    const before = await operator.getSnapshot(imported.listId);
    const edited = await operator.update(
      imported.listId,
      before.revision,
      { name: "Renamed CBL list" },
      authorize
    );
    expect(edited.source).toBe("cbl");
    expect(
      edited.items.map(({ seriesTitle, issueIdentifier, issueIdentityId }) => [
        seriesTitle,
        issueIdentifier,
        issueIdentityId,
      ])
    ).toEqual([
      ["  Raw Legacy Series  ", "Annual 01", null],
      ["  Raw Legacy Series  ", "Annual 01", null],
    ]);
  });

  it("keeps legacy membership replacement usable with a bounded opaque parent timestamp", async () => {
    const id = await collections.createReadingList({ name: "Legacy timestamp", source: "cbl" });
    await ctx.handle.db
      .updateTable("comic_reading_lists")
      .set({ updated_at: "legacy-timestamp" })
      .where("id", "=", id)
      .execute();
    await collections.setReadingListItems(id, [{ seriesTitle: " Raw ", issueIdentifier: "01" }]);
    expect(await collections.listReadingListItems(id)).toEqual([
      { position: 0, seriesTitle: " Raw ", issueIdentifier: "01", issueIdentityId: null },
    ]);
    expect((await operator.getSnapshot(id)).source).toBe("cbl");
  });

  it("rejects stale parent or linked-issue revisions and refuses a rebound current identity", async () => {
    const seriesId = await comics.createSeries({ title: "Changing Series" });
    const issueId = await comics.upsertIssue(seriesId, { issueIdentifier: "1" });
    const picked = (await operator.searchIssues({ query: "Changing Series", limit: 25, offset: 0 }))
      .issues[0]!;
    const created = await operator.create({ name: "Drift check" }, authorize);
    const linked = await operator.update(
      created.id,
      created.revision,
      { items: [{ kind: "issue", issueId, expectedIssueRevision: picked.revision }] },
      authorize
    );

    await ctx.handle.db
      .updateTable("comic_issues")
      .set({ issue_identifier: "2" })
      .where("identity_id", "=", issueId)
      .execute();
    await expect(
      operator.update(linked.id, linked.revision, { name: "Stale" }, authorize)
    ).rejects.toMatchObject({ statusCode: 409 });

    const current = await operator.getSnapshot(linked.id);
    await ctx.handle.db
      .updateTable("media_identities")
      .set({ kind: "movie" })
      .where("id", "=", issueId)
      .execute();
    const rebound = await operator.getSnapshot(linked.id);
    expect(rebound.revision).not.toBe(current.revision);
    await expect(
      operator.update(
        rebound.id,
        rebound.revision,
        {
          items: [
            {
              kind: "existing",
              position: 0,
              issueIdentityId: issueId,
              seriesTitle: "Changing Series",
              issueIdentifier: "1",
            },
          ],
        },
        authorize
      )
    ).rejects.toMatchObject({ statusCode: 409 });
  });

  it("rolls back parent and membership when a replacement trigger aborts", async () => {
    const created = await operator.create({ name: "Before trigger" }, authorize);
    const before = await operator.update(
      created.id,
      created.revision,
      { items: [{ kind: "descriptor", seriesTitle: "Keep", issueIdentifier: "1" }] },
      authorize
    );
    await sql`
      create trigger fail_comic_reading_list_item_insert
      before insert on comic_reading_list_items
      begin select raise(abort, 'injected member failure'); end
    `.execute(ctx.handle.db);
    try {
      await expect(
        operator.update(
          before.id,
          before.revision,
          {
            name: "Must roll back",
            items: [
              {
                kind: "existing",
                position: 0,
                issueIdentityId: null,
                seriesTitle: "Keep",
                issueIdentifier: "1",
              },
              { kind: "descriptor", seriesTitle: "New", issueIdentifier: "2" },
            ],
          },
          authorize
        )
      ).rejects.toThrow("injected member failure");
      const after = await operator.getSnapshot(before.id);
      expect(after).toEqual(before);
    } finally {
      await sql`drop trigger if exists fail_comic_reading_list_item_insert`.execute(ctx.handle.db);
    }
  });

  it("detects trigger-induced parent drift and rolls the entire save back", async () => {
    const created = await operator.create({ name: "Before drift" }, authorize);
    const before = await operator.update(
      created.id,
      created.revision,
      { items: [{ kind: "descriptor", seriesTitle: "Keep", issueIdentifier: "1" }] },
      authorize
    );
    await sql`
      create trigger drift_comic_reading_list_parent
      after insert on comic_reading_list_items
      begin update comic_reading_lists set name = 'trigger drift' where id = new.list_id; end
    `.execute(ctx.handle.db);
    try {
      await expect(
        operator.update(
          before.id,
          before.revision,
          {
            name: "Reviewed name",
            items: [
              {
                kind: "existing",
                position: 0,
                issueIdentityId: null,
                seriesTitle: "Keep",
                issueIdentifier: "1",
              },
              { kind: "descriptor", seriesTitle: "New", issueIdentifier: "2" },
            ],
          },
          authorize
        )
      ).rejects.toMatchObject({ statusCode: 409 });
      expect(await operator.getSnapshot(before.id)).toEqual(before);
    } finally {
      await sql`drop trigger if exists drift_comic_reading_list_parent`.execute(ctx.handle.db);
    }
  });

  it("bounds list summaries and selected membership in SQL before returning raw rows", async () => {
    const created = await collections.createReadingList({ name: "Oversized members" });
    const oversized = Array.from(
      { length: COMIC_READING_LIST_LIMITS.maxItems + 1 },
      (_, position) => ({
        list_id: created,
        position,
        issue_identity_id: null,
        series_title: `Series ${position}`,
        issue_identifier: String(position),
      })
    );
    await ctx.handle.db.insertInto("comic_reading_list_items").values(oversized).execute();
    const page = await operator.list({ limit: 10, offset: 0 });
    expect(page.lists[0]).toMatchObject({
      id: created,
      oversized: true,
      memberCount: COMIC_READING_LIST_LIMITS.maxItems + 1,
    });
    await expect(operator.getSnapshot(created)).rejects.toMatchObject({ statusCode: 413 });
  });

  it.each([false, true])(
    "never hydrates an oversized SQLite position cell (growth: %s)",
    async (growth) => {
      const id = await collections.createReadingList({ name: "Position evidence" });
      await collections.setReadingListItems(id, [{ seriesTitle: "Stored", issueIdentifier: "1" }]);
      const oversized = "private-position:" + "x".repeat(513);
      const mutate = () =>
        sql`update comic_reading_list_items set position = ${oversized} where list_id = ${id}`.execute(
          ctx.handle.db
        );
      let leaked = false;
      const observed = ctx.handle.db.withPlugin({
        transformQuery: ({ node }) => node,
        async transformResult({ result }) {
          if (result.rows.some((row) => Object.values(row).includes(oversized))) leaked = true;
          return result;
        },
      });
      if (!growth) await mutate();
      const reader = new ComicReadingListOperator(
        growth ? growBetweenReads(observed, "comic_reading_list_items", mutate) : observed
      );
      await expect(reader.getSnapshot(id)).rejects.toMatchObject({
        statusCode: growth ? 409 : 413,
      });
      expect(leaked).toBe(false);
    }
  );

  it("byte-admits summary IDs and timestamps before returning either raw cell", async () => {
    const longId = "i".repeat(COMIC_READING_LIST_LIMITS.maxIdentityIdBytes + 1);
    const longTimestampId = await collections.createReadingList({ name: "Long timestamp" });
    await ctx.handle.db
      .insertInto("comic_reading_lists")
      .values({
        id: longId,
        name: "Long identity",
        description: null,
        source: "manual",
        created_at: "2000-01-01T00:00:00.000Z",
        updated_at: "2000-01-01T00:00:00.000Z",
      })
      .execute();
    const tooLongTimestamp = "t".repeat(COMIC_READING_LIST_LIMITS.maxIssueEvidenceCellBytes + 1);
    await ctx.handle.db
      .updateTable("comic_reading_lists")
      .set({ updated_at: tooLongTimestamp })
      .where("id", "=", longTimestampId)
      .execute();

    const rawParentReads: unknown[] = [];
    const inspectingOperator = new ComicReadingListOperator(
      observeSelectedRows(ctx.handle.db, "comic_reading_lists", (rows) => rawParentReads.push(rows))
    );
    const summaries = (await inspectingOperator.list({ limit: 50, offset: 0 })).lists;
    const longIdentity = summaries.find((item) => item.name === "Long identity");
    const longTimestamp = summaries.find((item) => item.name === "Long timestamp");
    expect(longIdentity).toMatchObject({
      id: "",
      updatedAt: "2000-01-01T00:00:00.000Z",
      oversized: true,
      selectable: false,
    });
    expect(longTimestamp).toMatchObject({ updatedAt: "", oversized: true, selectable: true });
    const listQueryRows = rawParentReads.find(Array.isArray) as
      Array<Record<string, unknown>> | undefined;
    expect(listQueryRows?.find((row) => row.name === "Long identity")).toMatchObject({ id: "" });
    expect(listQueryRows?.find((row) => row.name === "Long timestamp")).toMatchObject({
      updated_at: "",
    });

    const hydratedParents: Record<string, unknown>[] = [];
    const inspectingSnapshots = new ComicReadingListOperator(
      observeSelectedRows(ctx.handle.db, "comic_reading_lists", (rows) => {
        if (!Array.isArray(rows) && rows && typeof rows === "object" && "name" in rows)
          hydratedParents.push(rows as Record<string, unknown>);
      })
    );
    await expect(inspectingSnapshots.getSnapshot(longId)).rejects.toMatchObject({
      statusCode: 413,
    });
    await expect(inspectingSnapshots.getSnapshot(longTimestampId)).rejects.toMatchObject({
      statusCode: 413,
    });
    expect(hydratedParents).toEqual([]);
  });

  it("rejects parent, membership and linked-issue growth before raw hydration", async () => {
    const parent = await operator.create({ name: "Growth parent" }, authorize);
    const badTimestamp = "g".repeat(COMIC_READING_LIST_LIMITS.maxIssueEvidenceCellBytes + 1);
    const parentReader = new ComicReadingListOperator(
      growBetweenReads(ctx.handle.db, "comic_reading_lists", () =>
        ctx.handle.db
          .updateTable("comic_reading_lists")
          .set({ updated_at: badTimestamp })
          .where("id", "=", parent.id)
          .execute()
      )
    );
    await expect(parentReader.getSnapshot(parent.id)).rejects.toMatchObject({ statusCode: 409 });
    await ctx.handle.db
      .updateTable("comic_reading_lists")
      .set({ updated_at: parent.updatedAt })
      .where("id", "=", parent.id)
      .execute();

    const memberList = await operator.create({ name: "Growth member" }, authorize);
    await operator.update(
      memberList.id,
      memberList.revision,
      { items: [{ kind: "descriptor", seriesTitle: "Before growth", issueIdentifier: "1" }] },
      authorize
    );
    const oversizedSeries = "s".repeat(COMIC_READING_LIST_LIMITS.maxSeriesTitleBytes + 1);
    const memberReader = new ComicReadingListOperator(
      growBetweenReads(ctx.handle.db, "comic_reading_list_items", () =>
        ctx.handle.db
          .updateTable("comic_reading_list_items")
          .set({ series_title: oversizedSeries })
          .where("list_id", "=", memberList.id)
          .execute()
      )
    );
    await expect(memberReader.getSnapshot(memberList.id)).rejects.toMatchObject({
      statusCode: 409,
    });
    await ctx.handle.db
      .updateTable("comic_reading_list_items")
      .set({ series_title: "Before growth" })
      .where("list_id", "=", memberList.id)
      .execute();

    const seriesId = await comics.createSeries({ title: "Linked growth" });
    const issueId = await comics.upsertIssue(seriesId, { issueIdentifier: "1" });
    const picked = (await operator.searchIssues({ query: "Linked growth", limit: 25, offset: 0 }))
      .issues[0]!;
    const linkedList = await operator.create({ name: "Growth linked issue" }, authorize);
    const withLinked = await operator.update(
      linkedList.id,
      linkedList.revision,
      { items: [{ kind: "issue", issueId, expectedIssueRevision: picked.revision }] },
      authorize
    );
    const oversizedIdentifier = "i".repeat(COMIC_READING_LIST_LIMITS.maxIssueIdentifierBytes + 1);
    const linkedReader = new ComicReadingListOperator(
      growBetweenReads(ctx.handle.db, "comic_issues", () =>
        ctx.handle.db
          .updateTable("comic_issues")
          .set({ issue_identifier: oversizedIdentifier })
          .where("identity_id", "=", issueId)
          .execute()
      )
    );
    await expect(linkedReader.getSnapshot(withLinked.id)).rejects.toMatchObject({
      statusCode: 409,
    });
    await ctx.handle.db
      .updateTable("comic_issues")
      .set({ issue_identifier: "1" })
      .where("identity_id", "=", issueId)
      .execute();
  });

  it("pages the bounded issue picker and never resolves a matching descriptor implicitly", async () => {
    const seriesId = await comics.createSeries({ title: "Picker Series" });
    const issueIds: string[] = [];
    for (let number = 1; number <= 26; number++)
      issueIds.push(await comics.upsertIssue(seriesId, { issueIdentifier: `Special ${number}` }));
    const results = await operator.searchIssues({ query: "special", limit: 25, offset: 0 });
    expect(results.issues).toHaveLength(25);
    expect(results.pagination.hasMore).toBe(true);
    const next = await operator.searchIssues({ query: "special", limit: 25, offset: 25 });
    expect(next.issues).toHaveLength(1);
    expect(new Set([...results.issues, ...next.issues].map((issue) => issue.id))).toEqual(
      new Set(issueIds)
    );

    const created = await operator.create({ name: "Still unresolved" }, authorize);
    const saved = await operator.update(
      created.id,
      created.revision,
      {
        items: [{ kind: "descriptor", seriesTitle: "Picker Series", issueIdentifier: "Special 1" }],
      },
      authorize
    );
    expect(saved.items[0]?.issueIdentityId).toBeNull();
  });

  it("refuses aggregate linked-evidence growth in SQL before any raw evidence is returned", async () => {
    const series = await comics.createSeries({ title: "Aggregate evidence" });
    const issue = await comics.upsertIssue(series, { issueIdentifier: "1" });
    const template = await ctx.handle.db
      .selectFrom("comic_issues")
      .selectAll()
      .where("identity_id", "=", issue)
      .executeTakeFirstOrThrow();
    const ids = Array.from({ length: 300 }, () => randomUUID());
    await ctx.handle.db
      .insertInto("media_identities")
      .values(
        ids.map((id) => ({
          id,
          kind: "comic-issue" as const,
          created_at: template.created_at,
          updated_at: template.updated_at,
        }))
      )
      .execute();
    await ctx.handle.db
      .insertInto("comic_issues")
      .values(
        ids.map((id, i) => ({
          ...template,
          identity_id: id,
          issue_identifier: String(i + 2),
          issue_sort_key: String(i + 2),
        }))
      )
      .execute();
    const list = await collections.createReadingList({ name: "Aggregate growth" });
    await collections.setReadingListItems(
      list,
      ids.map((id) => ({
        seriesTitle: "Stored",
        issueIdentifier: "1",
        issueIdentityId: id,
      }))
    );
    const raw: unknown[] = [];
    const bounded = observeSelectedRows(ctx.handle.db, "comic_issues", (rows) => {
      if (Array.isArray(rows)) raw.push(...rows.filter((row) => "issue_identifier" in row));
    });
    const reader = new ComicReadingListOperator(
      growBetweenReads(bounded, "comic_issues", async () => {
        const long = "t".repeat(512);
        await ctx.handle.db
          .updateTable("media_identities")
          .set({ created_at: long, updated_at: long })
          .where("id", "in", [...ids, series])
          .execute();
        await ctx.handle.db
          .updateTable("comic_series")
          .set({ title: "s".repeat(512), updated_at: long })
          .where("identity_id", "=", series)
          .execute();
        await ctx.handle.db
          .updateTable("comic_issues")
          .set({ updated_at: long })
          .where("identity_id", "in", ids)
          .execute();
      })
    );
    await expect(reader.getSnapshot(list)).rejects.toMatchObject({ statusCode: 409 });
    expect(raw).toEqual([]);
    await expect(operator.getSnapshot(list)).rejects.toMatchObject({ statusCode: 413 });
  });

  it("excludes over-limit current issue picker cells in SQL before returning them", async () => {
    const seriesId = await comics.createSeries({ title: "Oversized picker title" });
    const issueId = await comics.upsertIssue(seriesId, {
      issueIdentifier: "1",
      title: "Current issue",
    });
    const oversizedTitle = `Oversized picker ${"s".repeat(COMIC_READING_LIST_LIMITS.maxSeriesTitleBytes)}`;
    await ctx.handle.db
      .updateTable("comic_series")
      .set({ title: oversizedTitle })
      .where("identity_id", "=", seriesId)
      .execute();
    const results = await operator.searchIssues({
      query: "Oversized picker",
      limit: 10,
      offset: 0,
    });
    expect(results.issues.some((item) => item.id === issueId)).toBe(false);

    const list = await operator.create({ name: "Oversized linked evidence" }, authorize);
    await ctx.handle.db
      .insertInto("comic_reading_list_items")
      .values({
        list_id: list.id,
        position: 0,
        issue_identity_id: issueId,
        series_title: "Stored descriptor",
        issue_identifier: "1",
      })
      .execute();
    await expect(operator.getSnapshot(list.id)).rejects.toMatchObject({ statusCode: 413 });
  });

  it.each([
    ["comic_issues", "title", "issue"],
    ["comic_issues", "updated_at", "issue"],
    ["comic_series", "title", "series"],
    ["comic_series", "updated_at", "series"],
    ["media_identities", "kind", "issue"],
    ["media_identities", "created_at", "issue"],
    ["media_identities", "updated_at", "issue"],
    ["media_identities", "kind", "series"],
    ["media_identities", "created_at", "series"],
    ["media_identities", "updated_at", "series"],
  ] as const)("admits %s.%s (%s) again at hydration after sizing", async (table, cell, target) => {
    const series = await comics.createSeries({ title: "Cell growth" });
    const issue = await comics.upsertIssue(series, { issueIdentifier: "1", title: "Reviewed" });
    const list = await collections.createReadingList({ name: "Cell admission" });
    await collections.setReadingListItems(list, [
      {
        seriesTitle: "Stored",
        issueIdentifier: "1",
        issueIdentityId: issue,
      },
    ]);
    const secret = "private-oversized-cell:" + "x".repeat(513);
    let leaked = false;
    const observed = ctx.handle.db.withPlugin({
      transformQuery: ({ node }) => node,
      async transformResult({ result }) {
        if (result.rows.some((row) => Object.values(row).includes(secret))) leaked = true;
        return result;
      },
    });
    const reader = new ComicReadingListOperator(
      growBetweenReads(observed, "comic_issues", () =>
        sql`update ${sql.table(table)} set ${sql.ref(cell)} = ${secret}
        where ${sql.ref(table === "media_identities" ? "id" : "identity_id")} = ${target === "issue" ? issue : series}`.execute(
          ctx.handle.db
        )
      )
    );
    await expect(reader.getSnapshot(list)).rejects.toMatchObject({ statusCode: 409 });
    expect(leaked).toBe(false);
  });

  it("rolls back a create when commit-time authority drifts", async () => {
    let calls = 0;
    await expect(
      operator.create({ name: "Denied at commit" }, async () => {
        calls++;
        if (calls === 2) throw new Error("authority drift");
      })
    ).rejects.toThrow("authority drift");
    expect(await ctx.handle.db.selectFrom("comic_reading_lists").selectAll().execute()).toEqual([]);
  });
});
