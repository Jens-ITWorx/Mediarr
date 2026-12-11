import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { ComicCollectionRepository, ComicRepository } from "@mediarr/comics";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { createUser } from "./services/users.js";

let app: FastifyInstance;
let ctx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let adminCookie: string;
let issueId: string;
let seriesId: string;
let viewerCookie: string;

function cookieFrom(response: { cookies: { name: string; value: string }[] }): string {
  const session = response.cookies.find((entry) => entry.name === "mediarr_session");
  if (!session) throw new Error("session cookie missing");
  return `mediarr_session=${session.value}`;
}

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-comic-reading-lists-"));
  ctx = await createSqliteTestDb();
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tmp,
    MEDIARR_LOG_LEVEL: "error",
  });
  runtime = createRuntime(ctx.handle.db, { pollMs: 25, dataDir: tmp, appConfig: config });
  await ctx.handle.db
    .insertInto("app_settings")
    .values({ key: "runtime.denyAllSideEffects", value: "0", updated_at: new Date().toISOString() })
    .onConflict((conflict) => conflict.column("key").doUpdateSet({ value: "0" }))
    .execute();
  app = await buildApp({
    config,
    dbHandle: ctx.handle,
    runtime,
    webDistDir: path.join(tmp, "no-dist"),
  });
  await app.ready();
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "reading-lists-api-test" },
  });
  expect(setup.statusCode, setup.body).toBe(200);
  adminCookie = cookieFrom(setup);
  await createUser(ctx.handle.db, {
    username: "reading-list-viewer",
    password: "reading-list-viewer-test",
    role: "user",
  });
  const viewerLogin = await app.inject({
    method: "POST",
    url: "/api/v1/auth/login",
    payload: { username: "reading-list-viewer", password: "reading-list-viewer-test" },
  });
  expect(viewerLogin.statusCode, viewerLogin.body).toBe(200);
  viewerCookie = cookieFrom(viewerLogin);

  const comics = new ComicRepository(ctx.handle.db);
  seriesId = await comics.createSeries({ title: "Synthetic Reading Order" });
  issueId = await comics.upsertIssue(seriesId, {
    issueIdentifier: "Annual 1",
    title: "First Annual",
  });
  const collections = new ComicCollectionRepository(ctx.handle.db);
  const imported = await collections.importCbl(
    '<ReadingList><Name>Imported Court</Name><Books><Book Series="  Raw Series  " Number="Annual 01"/></Books></ReadingList>'
  );
  await collections.setReadingListItems(imported.listId, [
    { seriesTitle: "  Raw Series  ", issueIdentifier: "Annual 01" },
  ]);
});

afterAll(async () => {
  await runtime?.stop();
  await app?.close();
  await ctx?.cleanup();
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

describe("Comic reading-list operator API", () => {
  it("pages existing CBL lists and returns a raw, revision-bound metadata snapshot", async () => {
    const index = await app.inject({
      method: "GET",
      url: "/api/v1/comics/reading-lists?limit=1&offset=0",
      headers: { cookie: adminCookie },
    });
    expect(index.statusCode, index.body).toBe(200);
    expect(index.json()).toMatchObject({
      lists: [expect.objectContaining({ name: "Imported Court", source: "cbl", memberCount: 1 })],
      pagination: { limit: 1, offset: 0, hasMore: false },
    });

    const id = index.json().lists[0].id as string;
    const snapshot = await app.inject({
      method: "GET",
      url: `/api/v1/comics/reading-lists/${id}/metadata`,
      headers: { cookie: adminCookie },
    });
    expect(snapshot.statusCode, snapshot.body).toBe(200);
    expect(snapshot.json()).toMatchObject({
      id,
      name: "Imported Court",
      source: "cbl",
      revision: expect.stringMatching(/^[a-f0-9]{64}$/),
      items: [
        {
          position: 0,
          seriesTitle: "  Raw Series  ",
          issueIdentifier: "Annual 01",
          issueIdentityId: null,
        },
      ],
    });
  });

  it("archives and restores through reviewed lifecycle CAS while legacy reads and comic evidence stay intact", async () => {
    const index = await app.inject({
      method: "GET",
      url: "/api/v1/comics/reading-lists?limit=50&offset=0",
      headers: { cookie: adminCookie },
    });
    const id = index.json().lists.find((entry: { name: string }) => entry.name === "Imported Court")
      .id as string;
    const reviewed = await app.inject({
      url: `/api/v1/comics/reading-lists/${id}/metadata`,
      headers: { cookie: adminCookie },
    });
    const before = reviewed.json();
    const legacyItems = await app.inject({
      url: `/api/v1/comics/reading-lists/${id}`,
      headers: { cookie: adminCookie },
    });
    const issuesBefore = await ctx.handle.db.selectFrom("comic_issues").selectAll().execute();
    const assetsBefore = await ctx.handle.db.selectFrom("file_assets").selectAll().execute();
    const jobsBefore = await ctx.handle.db.selectFrom("jobs").selectAll().execute();

    const archived = await app.inject({
      method: "POST",
      url: `/api/v1/comics/reading-lists/${id}/lifecycle`,
      headers: { cookie: adminCookie },
      payload: { expectedRevision: before.revision, archived: true },
    });
    expect(archived.statusCode, archived.body).toBe(200);
    expect(archived.json()).toMatchObject({
      id,
      archivedAt: expect.any(String),
      items: before.items,
    });
    const archivedList = await app.inject({
      url: "/api/v1/comics/reading-lists?state=archived",
      headers: { cookie: adminCookie },
    });
    expect(archivedList.json().lists.map((entry: { id: string }) => entry.id)).toContain(id);
    expect(
      (
        await app.inject({
          url: `/api/v1/comics/reading-lists/${id}/metadata`,
          headers: { cookie: adminCookie },
        })
      ).statusCode
    ).toBe(200);
    expect(
      (
        await app.inject({
          url: `/api/v1/comics/reading-lists/${id}`,
          headers: { cookie: adminCookie },
        })
      ).json()
    ).toEqual(legacyItems.json());
    const refusedEdit = await app.inject({
      method: "PUT",
      url: `/api/v1/comics/reading-lists/${id}/metadata`,
      headers: { cookie: adminCookie },
      payload: { expectedRevision: archived.json().revision, name: "Refused archived edit" },
    });
    expect(refusedEdit.statusCode).toBe(409);

    const restored = await app.inject({
      method: "POST",
      url: `/api/v1/comics/reading-lists/${id}/lifecycle`,
      headers: { cookie: adminCookie },
      payload: { expectedRevision: archived.json().revision, archived: false },
    });
    expect(restored.statusCode, restored.body).toBe(200);
    expect(restored.json()).toMatchObject({ id, archivedAt: null, items: before.items });
    expect(await ctx.handle.db.selectFrom("comic_issues").selectAll().execute()).toEqual(
      issuesBefore
    );
    expect(await ctx.handle.db.selectFrom("file_assets").selectAll().execute()).toEqual(
      assetsBefore
    );
    expect(await ctx.handle.db.selectFrom("jobs").selectAll().execute()).toEqual(jobsBefore);
  });

  it("denies lifecycle writes without current admin authority, in Observe, and for invalid or stale reviews", async () => {
    const created = await app.inject({
      method: "POST",
      url: "/api/v1/comics/reading-lists",
      headers: { cookie: adminCookie },
      payload: { name: "Lifecycle authority" },
    });
    const snapshot = await app.inject({
      url: `/api/v1/comics/reading-lists/${created.json().id}/metadata`,
      headers: { cookie: adminCookie },
    });
    const id = snapshot.json().id as string;
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/v1/comics/reading-lists/${id}/lifecycle`,
          payload: { expectedRevision: snapshot.json().revision, archived: true },
        })
      ).statusCode
    ).toBe(401);
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/v1/comics/reading-lists/${id}/lifecycle`,
          headers: { cookie: adminCookie },
          payload: { expectedRevision: "invalid", archived: true },
        })
      ).statusCode
    ).toBe(400);
    await runtime.mode.setObserve(true);
    const observe = await app.inject({
      method: "POST",
      url: `/api/v1/comics/reading-lists/${id}/lifecycle`,
      headers: { cookie: adminCookie },
      payload: { expectedRevision: snapshot.json().revision, archived: true },
    });
    await runtime.mode.setObserve(false);
    expect(observe.statusCode).toBe(503);
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/v1/comics/reading-lists/${id}/lifecycle`,
          headers: { cookie: adminCookie },
          payload: { expectedRevision: snapshot.json().revision, archived: true },
        })
      ).statusCode
    ).toBe(200);
    const stale = await app.inject({
      method: "POST",
      url: `/api/v1/comics/reading-lists/${id}/lifecycle`,
      headers: { cookie: adminCookie },
      payload: { expectedRevision: snapshot.json().revision, archived: false },
    });
    expect(stale.statusCode).toBe(409);
  });

  it("creates, reviews, edits and reorders exact linked or unresolved members without side effects", async () => {
    const beforeIssues = await ctx.handle.db.selectFrom("comic_issues").selectAll().execute();
    const beforeAssets = await ctx.handle.db.selectFrom("file_assets").selectAll().execute();
    const beforeJobs = await ctx.handle.db.selectFrom("jobs").selectAll().execute();

    const create = await app.inject({
      method: "POST",
      url: "/api/v1/comics/reading-lists",
      headers: { cookie: adminCookie },
      payload: { name: "Operator order", description: "Keep this description" },
    });
    expect(create.statusCode, create.body).toBe(201);
    const id = create.json().id as string;

    const reviewed = await app.inject({
      method: "GET",
      url: `/api/v1/comics/reading-lists/${id}/metadata`,
      headers: { cookie: adminCookie },
    });
    expect(reviewed.statusCode, reviewed.body).toBe(200);
    const revision = reviewed.json().revision as string;
    const picker = await app.inject({
      method: "GET",
      url: "/api/v1/comics/reading-lists/operator/issues?q=Synthetic&limit=25&offset=0",
      headers: { cookie: adminCookie },
    });
    expect(picker.statusCode, picker.body).toBe(200);
    const expectedIssueRevision = picker
      .json()
      .issues.find((issue: { id: string }) => issue.id === issueId).revision as string;

    const save = await app.inject({
      method: "PUT",
      url: `/api/v1/comics/reading-lists/${id}/metadata`,
      headers: { cookie: adminCookie },
      payload: {
        expectedRevision: revision,
        name: "Reviewed order",
        items: [
          { kind: "issue", issueId, expectedIssueRevision },
          { kind: "descriptor", seriesTitle: "Future Series", issueIdentifier: "Special 2" },
        ],
      },
    });
    expect(save.statusCode, save.body).toBe(200);
    expect(save.json()).toMatchObject({
      id,
      name: "Reviewed order",
      description: "Keep this description",
      source: "manual",
      items: [
        {
          position: 0,
          issueIdentityId: issueId,
          seriesTitle: "Synthetic Reading Order",
          issueIdentifier: "Annual 1",
        },
        {
          position: 1,
          issueIdentityId: null,
          seriesTitle: "Future Series",
          issueIdentifier: "Special 2",
        },
      ],
    });

    const stale = await app.inject({
      method: "PUT",
      url: `/api/v1/comics/reading-lists/${id}/metadata`,
      headers: { cookie: adminCookie },
      payload: { expectedRevision: revision, name: "Stale overwrite" },
    });
    expect(stale.statusCode, stale.body).toBe(409);

    const legacyId = (
      await ctx.handle.db
        .selectFrom("comic_reading_lists")
        .select("id")
        .where("source", "=", "cbl")
        .executeTakeFirstOrThrow()
    ).id;
    const legacy = await app.inject({
      method: "GET",
      url: `/api/v1/comics/reading-lists/${legacyId}`,
      headers: { cookie: adminCookie },
    });
    expect(legacy.statusCode, legacy.body).toBe(200);
    expect(legacy.json().items[0]).toMatchObject({
      seriesTitle: "  Raw Series  ",
      issueIdentifier: "Annual 01",
    });
    expect(await ctx.handle.db.selectFrom("comic_issues").selectAll().execute()).toEqual(
      beforeIssues
    );
    expect(await ctx.handle.db.selectFrom("file_assets").selectAll().execute()).toEqual(
      beforeAssets
    );
    expect(await ctx.handle.db.selectFrom("jobs").selectAll().execute()).toEqual(beforeJobs);
  });

  it("preserves the legacy unbounded items endpoint for CBL lists larger than the new editor bound", async () => {
    const collections = new ComicCollectionRepository(ctx.handle.db);
    const id = await collections.createReadingList({ name: "Large legacy CBL", source: "cbl" });
    const members = Array.from({ length: 501 }, (_, position) => ({
      seriesTitle: `Legacy series ${position}`,
      issueIdentifier: `Issue ${position}`,
    }));
    await collections.setReadingListItems(id, members);

    const legacy = await app.inject({
      method: "GET",
      url: `/api/v1/comics/reading-lists/${id}`,
      headers: { cookie: adminCookie },
    });
    expect(legacy.statusCode, legacy.body).toBe(200);
    expect(legacy.json().items).toHaveLength(501);
    expect(legacy.json().items[0]).toEqual({
      position: 0,
      seriesTitle: "Legacy series 0",
      issueIdentifier: "Issue 0",
      issueIdentityId: null,
    });
    expect(Object.keys(legacy.json().items[0]).sort()).toEqual(
      ["issueIdentityId", "issueIdentifier", "position", "seriesTitle"].sort()
    );

    const index = await app.inject({
      method: "GET",
      url: "/api/v1/comics/reading-lists?limit=10&offset=0",
      headers: { cookie: adminCookie },
    });
    expect(index.json().lists).toContainEqual(
      expect.objectContaining({ id, oversized: true, selectable: true })
    );
    const boundedEditor = await app.inject({
      method: "GET",
      url: `/api/v1/comics/reading-lists/${id}/metadata`,
      headers: { cookie: adminCookie },
    });
    expect(boundedEditor.statusCode, boundedEditor.body).toBe(413);
  });

  it("preserves legacy non-UUID and missing-parent GET behavior", async () => {
    const id = "legacy-reading-list-key";
    await ctx.handle.db
      .insertInto("comic_reading_lists")
      .values({
        id,
        name: "Legacy key",
        description: null,
        source: "cbl",
        created_at: "old",
        updated_at: "old",
      })
      .execute();
    await ctx.handle.db
      .insertInto("comic_reading_list_items")
      .values({
        list_id: id,
        position: 0,
        series_title: "Raw",
        issue_identifier: "01",
        issue_identity_id: null,
      })
      .execute();
    const legacy = await app.inject({
      method: "GET",
      url: `/api/v1/comics/reading-lists/${id}`,
      headers: { cookie: adminCookie },
    });
    expect(legacy.statusCode, legacy.body).toBe(200);
    expect(legacy.json()).toEqual({
      items: [{ position: 0, seriesTitle: "Raw", issueIdentifier: "01", issueIdentityId: null }],
    });
    const missing = await app.inject({
      method: "GET",
      url: "/api/v1/comics/reading-lists/unknown-legacy-key",
      headers: { cookie: adminCookie },
    });
    expect(missing.statusCode, missing.body).toBe(200);
    expect(missing.json()).toEqual({ items: [] });
    await ctx.handle.db
      .updateTable("comic_reading_list_items")
      .set({ position: 900 })
      .where("list_id", "=", id)
      .execute();
    const metadata = await app.inject({
      method: "GET",
      url: `/api/v1/comics/reading-lists/${id}/metadata`,
      headers: { cookie: adminCookie },
    });
    expect(metadata.statusCode, metadata.body).toBe(200);
    const renamed = await app.inject({
      method: "PUT",
      url: `/api/v1/comics/reading-lists/${id}/metadata`,
      headers: { cookie: adminCookie },
      payload: { expectedRevision: metadata.json().revision, name: "Legacy metadata edit" },
    });
    expect(renamed.statusCode, renamed.body).toBe(200);
    expect(renamed.json()).toMatchObject({
      source: "cbl",
      createdAt: "old",
      items: metadata.json().items,
    });
    const reordered = await app.inject({
      method: "PUT",
      url: `/api/v1/comics/reading-lists/${id}/metadata`,
      headers: { cookie: adminCookie },
      payload: {
        expectedRevision: renamed.json().revision,
        items: [
          { kind: "descriptor", seriesTitle: "New", issueIdentifier: "2" },
          {
            kind: "existing",
            position: 900,
            seriesTitle: "Raw",
            issueIdentifier: "01",
            issueIdentityId: null,
          },
        ],
      },
    });
    expect(reordered.statusCode, reordered.body).toBe(200);
    expect(reordered.json().items[1]).toMatchObject({
      position: 1,
      seriesTitle: "Raw",
      issueIdentifier: "01",
      issueIdentityId: null,
    });
  });

  it("preserves the legacy list named issues instead of reserving its GET for the picker", async () => {
    const headers = { cookie: adminCookie };
    const missing = await app.inject({ url: "/api/v1/comics/reading-lists/issues", headers });
    expect(missing.statusCode, missing.body).toBe(200);
    expect(missing.json()).toEqual({ items: [] });
    await ctx.handle.db
      .insertInto("comic_reading_lists")
      .values({
        id: "issues",
        name: "Legacy issue list",
        source: "cbl",
        description: null,
        created_at: "old",
        updated_at: "old",
      })
      .execute();
    await ctx.handle.db
      .insertInto("comic_reading_list_items")
      .values({
        list_id: "issues",
        position: 0,
        series_title: "Original",
        issue_identifier: "Annual 01",
        issue_identity_id: null,
      })
      .execute();
    const existing = await app.inject({ url: "/api/v1/comics/reading-lists/issues", headers });
    expect(existing.statusCode, existing.body).toBe(200);
    expect(existing.json()).toEqual({
      items: [
        {
          position: 0,
          seriesTitle: "Original",
          issueIdentifier: "Annual 01",
          issueIdentityId: null,
        },
      ],
    });
  });

  it.each(["number", "parent", "title"])(
    "returns 409 without writes when a picker issue's %s changes",
    async (drift) => {
      const comics = new ComicRepository(ctx.handle.db);
      const series = await comics.createSeries({ title: `Picker ${drift}` });
      const other = await comics.createSeries({ title: `Other ${drift}` });
      const issue = await comics.upsertIssue(series, { issueIdentifier: "1" });
      const picker = await app.inject({
        method: "GET",
        url: `/api/v1/comics/reading-lists/operator/issues?q=${encodeURIComponent(`Picker ${drift}`)}`,
        headers: { cookie: adminCookie },
      });
      expect(picker.statusCode, picker.body).toBe(200);
      const selected = picker.json().issues[0];
      const create = await app.inject({
        method: "POST",
        url: "/api/v1/comics/reading-lists",
        headers: { cookie: adminCookie },
        payload: { name: `Picker drift ${drift}` },
      });
      expect(create.statusCode, create.body).toBe(201);
      const id = create.json().id as string;
      const snapshot = await app.inject({
        method: "GET",
        url: `/api/v1/comics/reading-lists/${id}/metadata`,
        headers: { cookie: adminCookie },
      });
      await ctx.handle.db
        .updateTable("comic_issues")
        .set(
          drift === "number"
            ? { issue_identifier: "2" }
            : drift === "title"
              ? { title: "Changed title" }
              : { series_identity_id: other }
        )
        .where("identity_id", "=", issue)
        .execute();
      const save = await app.inject({
        method: "PUT",
        url: `/api/v1/comics/reading-lists/${id}/metadata`,
        headers: { cookie: adminCookie },
        payload: {
          expectedRevision: snapshot.json().revision,
          items: [{ kind: "issue", issueId: issue, expectedIssueRevision: selected.revision }],
        },
      });
      expect(save.statusCode, save.body).toBe(409);
      const after = await app.inject({
        method: "GET",
        url: `/api/v1/comics/reading-lists/${id}/metadata`,
        headers: { cookie: adminCookie },
      });
      expect(after.json()).toEqual(snapshot.json());
    }
  );

  it("requires a current administrator and rejects Observe, unknown fields and unreviewed writes", async () => {
    const noSession = await app.inject({
      method: "POST",
      url: "/api/v1/comics/reading-lists",
      payload: { name: "No session" },
    });
    expect(noSession.statusCode).toBe(401);

    const unknown = await app.inject({
      method: "POST",
      url: "/api/v1/comics/reading-lists",
      headers: { cookie: adminCookie },
      payload: { name: "Unknown field", source: "cbl" },
    });
    expect(unknown.statusCode).toBe(400);

    const viewerCanRead = await app.inject({
      method: "GET",
      url: "/api/v1/comics/reading-lists?limit=10&offset=0",
      headers: { cookie: viewerCookie },
    });
    expect(viewerCanRead.statusCode).toBe(200);
    const viewerCannotWrite = await app.inject({
      method: "POST",
      url: "/api/v1/comics/reading-lists",
      headers: { cookie: viewerCookie },
      payload: { name: "Viewer write" },
    });
    expect(viewerCannotWrite.statusCode).toBe(403);

    await runtime.mode.setObserve(true);
    const observed = await app.inject({
      method: "POST",
      url: "/api/v1/comics/reading-lists",
      headers: { cookie: adminCookie },
      payload: { name: "Observe must deny" },
    });
    expect(observed.statusCode, observed.body).toBe(503);
    await runtime.mode.setObserve(false);
  });

  it("revalidates session authority after the asynchronous database grant and rolls creation back", async () => {
    const originalGrant = runtime.authorizeDatabaseMutation.bind(runtime);
    const spy = vi
      .spyOn(runtime, "authorizeDatabaseMutation")
      .mockImplementation(async (trx, operation) => {
        const grant = await originalGrant(trx, operation);
        await trx
          .updateTable("users")
          .set({ role: "user" })
          .where("username", "=", "admin")
          .execute();
        return grant;
      });
    try {
      const response = await app.inject({
        method: "POST",
        url: "/api/v1/comics/reading-lists",
        headers: { cookie: adminCookie },
        payload: { name: "Grant-time role drift" },
      });
      expect(response.statusCode, response.body).toBe(403);
      expect(
        await ctx.handle.db
          .selectFrom("comic_reading_lists")
          .selectAll()
          .where("name", "=", "Grant-time role drift")
          .execute()
      ).toEqual([]);
      expect(
        await ctx.handle.db
          .selectFrom("users")
          .select("role")
          .where("username", "=", "admin")
          .executeTakeFirst()
      ).toEqual({ role: "admin" });
    } finally {
      spy.mockRestore();
    }
  });

  it.each(
    ["create", "edit"].flatMap((operation) =>
      (operation === "create" ? [1, 2] : [1, 2, 3]).flatMap((grant) =>
        ["role", "session", "observe"].map((drift) => ({ operation, grant, drift }))
      )
    )
  )(
    "rolls back $operation after $drift changes at grant $grant",
    async ({ operation, grant, drift }) => {
      const collections = new ComicCollectionRepository(ctx.handle.db);
      const id = await collections.createReadingList({ name: "Grant boundary" });
      const before = await app.inject({
        url: `/api/v1/comics/reading-lists/${id}/metadata`,
        headers: { cookie: adminCookie },
      });
      expect(before.statusCode).toBe(200);
      const admin = await ctx.handle.db
        .selectFrom("users")
        .select("id")
        .where("username", "=", "admin")
        .executeTakeFirstOrThrow();
      const original = runtime.authorizeDatabaseMutation.bind(runtime);
      let grants = 0;
      const spy = vi
        .spyOn(runtime, "authorizeDatabaseMutation")
        .mockImplementation(async (trx, name) => {
          const capability = await original(trx, name);
          if (++grants === grant) {
            if (drift === "role")
              await trx
                .updateTable("users")
                .set({ role: "user" })
                .where("id", "=", admin.id)
                .execute();
            if (drift === "session")
              await trx.deleteFrom("sessions").where("user_id", "=", admin.id).execute();
            if (drift === "observe")
              await trx
                .updateTable("app_settings")
                .set({ value: "1" })
                .where("key", "=", "runtime.denyAllSideEffects")
                .execute();
          }
          return capability;
        });
      try {
        const response = await app.inject({
          method: operation === "create" ? "POST" : "PUT",
          url:
            operation === "create"
              ? "/api/v1/comics/reading-lists"
              : `/api/v1/comics/reading-lists/${id}/metadata`,
          headers: { cookie: adminCookie },
          payload: {
            name: "Must not persist",
            ...(operation === "edit" ? { expectedRevision: before.json().revision } : {}),
          },
        });
        expect(response.statusCode, response.body).toBe(403);
        expect(grants).toBe(grant);
      } finally {
        spy.mockRestore();
      }
      expect(
        (
          await app.inject({
            url: `/api/v1/comics/reading-lists/${id}/metadata`,
            headers: { cookie: adminCookie },
          })
        ).json()
      ).toEqual(before.json());
      expect(
        await ctx.handle.db
          .selectFrom("comic_reading_lists")
          .select("id")
          .where("name", "=", "Must not persist")
          .execute()
      ).toEqual([]);
      expect(
        (await app.inject({ url: "/api/v1/auth/session", headers: { cookie: adminCookie } })).json()
          .user.role
      ).toBe("admin");
      expect(
        (
          await ctx.handle.db
            .selectFrom("app_settings")
            .select("value")
            .where("key", "=", "runtime.denyAllSideEffects")
            .executeTakeFirstOrThrow()
        ).value
      ).toBe("0");
    }
  );
});
