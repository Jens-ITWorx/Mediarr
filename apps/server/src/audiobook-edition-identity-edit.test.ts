import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { loadConfig } from "@mediarr/config";
import { AudiobookRepository } from "@mediarr/audiobooks";
import { nowIso, createSqliteDb, sql } from "@mediarr/database";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";

async function fixture() {
  const ctx = await createSqliteTestDb();
  const db = ctx.handle.db;
  const parent = await realpath(tmpdir());
  const dir = await mkdtemp(path.join(parent, "mediarr-edition-identity-api-"));
  const runtime = createRuntime(db, { dataDir: dir });
  const app = await buildApp({
    config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: dir, MEDIARR_LOG_LEVEL: "error" }),
    dbHandle: ctx.handle,
    runtime,
    webDistDir: path.join(dir, "none"),
  });
  await app.ready();
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "synthetic-edition-identity" },
  });
  expect(setup.statusCode).toBe(200);
  const cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
  const repo = new AudiobookRepository(db);
  const author = await repo.findOrCreateAuthor({ name: "Edition Identity Author" });
  const work = await repo.findOrCreateWork(author, {
    title: "Edition Identity Work",
    firstPublishedYear: 1970,
  });
  const edition = await repo.createEdition({
    workIdentityId: work,
    publicationDate: "Spring 2001",
    narrators: ["Reader"],
  });
  const sibling = await repo.createEdition({ workIdentityId: work, publicationDate: "1999" });
  await repo.setManualLocks(edition, ["subtitle", "publicationDate"]);
  await db
    .insertInto("app_settings")
    .values({ key: "runtime.denyAllSideEffects", value: "0", updated_at: nowIso() })
    .onConflict((c) => c.column("key").doUpdateSet({ value: "0" }))
    .execute();
  const endpoint = `/api/v1/audiobooks/${edition}/edition-identity-metadata`;
  const get = () => app.inject({ url: endpoint, headers: { cookie } });
  const put = (expectedRevision: string, changes: unknown) =>
    app.inject({
      method: "PUT",
      url: endpoint,
      headers: { cookie },
      payload: { expectedRevision, changes },
    });
  return {
    db,
    repo,
    runtime,
    app,
    edition,
    sibling,
    work,
    endpoint,
    dir,
    cookie,
    get,
    put,
    async close() {
      vi.restoreAllMocks();
      await runtime.stop();
      await app.close();
      await ctx.cleanup();
      if (
        path.dirname(dir) !== parent ||
        !path.basename(dir).startsWith("mediarr-edition-identity-api-")
      )
        throw new Error("Unsafe fixture cleanup");
      await rm(dir, { recursive: true, force: true });
    },
  };
}

it("reviews and updates one Edition identity tuple with deliberate per-field manual locks", async () => {
  const f = await fixture();
  try {
    const first = await f.get();
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json()).toMatchObject({
      editionId: f.edition,
      narrators: ["Reader"],
      language: null,
      abridged: null,
      locks: { narrators: false, language: false, abridged: false },
    });
    const saved = await f.put(first.json().revision, {
      narrators: ["Second", "Reader"],
      language: "en",
      abridged: false,
    });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json()).toMatchObject({
      narrators: ["Second", "Reader"],
      language: "en",
      abridged: false,
      locks: { narrators: true, language: true, abridged: true },
    });
    expect((await f.get()).json()).toEqual(saved.json());
    expect(JSON.parse((await f.repo.getEditionRow(f.edition))!.manual_locks)).toEqual([
      "subtitle",
      "publicationDate",
      "narrators",
      "language",
      "abridged",
    ]);
  } finally {
    await f.close();
  }
});

it("refuses malformed requests and preserves omitted legacy fields, Work, aliases and siblings", async () => {
  const f = await fixture();
  try {
    await f.db
      .updateTable("audiobook_editions")
      .set({ language: " legacy language " })
      .where("identity_id", "=", f.edition)
      .execute();
    const initial = (await f.get()).json(),
      work = await f.repo.getWork(f.work),
      sibling = await f.repo.getEditionRow(f.sibling);
    const aliases = await f.db.selectFrom("external_aliases").selectAll().execute();
    for (const changes of [
      {},
      { narrators: null },
      { narrators: [""] },
      { narrators: ["A", "a"] },
      { language: " en" },
      { language: "English" },
      { abridged: 1 },
      { abridged: "false" },
      { publisher: "other" },
    ])
      expect((await f.put(initial.revision, changes)).statusCode).toBe(400);
    const saved = await f.put(initial.revision, { abridged: false });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json()).toMatchObject({
      language: " legacy language ",
      narrators: ["Reader"],
      abridged: false,
      locks: { narrators: false, language: false, abridged: true },
    });
    expect((await f.put(initial.revision, { language: null })).statusCode).toBe(409);
    expect(
      (await f.app.inject({ url: f.endpoint + "?extra=true", headers: { cookie: f.cookie } }))
        .statusCode
    ).toBe(400);
    expect(
      (
        await f.app.inject({
          method: "PUT",
          url: f.endpoint,
          headers: { cookie: f.cookie },
          payload: {
            expectedRevision: saved.json().revision,
            changes: { language: null },
            extra: true,
          },
        })
      ).statusCode
    ).toBe(400);
    expect(await f.repo.getWork(f.work)).toEqual(work);
    expect(await f.repo.getEditionRow(f.sibling)).toEqual(sibling);
    expect(await f.db.selectFrom("external_aliases").selectAll().execute()).toEqual(aliases);
    for (const table of [
      "jobs",
      "import_plans",
      "file_operations",
      "audiobook_import_fulfillments",
      "file_assets",
    ] as const)
      expect(await f.db.selectFrom(table).selectAll().execute()).toEqual([]);
  } finally {
    await f.close();
  }
});

it.each(["missing", "Observe"])(
  "refuses Add/Edit before granting writes with %s policy",
  async (policy) => {
    const f = await fixture();
    try {
      const initial = (await f.get()).json();
      if (policy === "missing")
        await f.db
          .deleteFrom("app_settings")
          .where("key", "=", "runtime.denyAllSideEffects")
          .execute();
      else await f.runtime.mode.setObserve(true);
      const authorize = vi.spyOn(f.runtime, "authorizeDatabaseMutation");
      const tables = [
        "media_identities",
        "authors",
        "works",
        "audiobook_editions",
        "audiobook_narrators",
        "external_aliases",
        "jobs",
      ] as const;
      const before = new Map<string, unknown>();
      for (const table of tables)
        before.set(table, await f.db.selectFrom(table).selectAll().execute());
      const responses = [
        await f.put(initial.revision, { language: "en" }),
        await f.app.inject({
          method: "POST",
          url: "/api/v1/audiobooks",
          headers: { cookie: f.cookie },
          payload: { author: "Denied Author", title: "Denied Work", narrators: ["Denied Reader"] },
        }),
      ];
      for (const response of responses)
        expect(response.statusCode, response.body).toBe(policy === "missing" ? 403 : 503);
      expect(authorize).not.toHaveBeenCalled();
      expect((await f.get()).json()).toEqual(initial);
      for (const table of tables)
        expect(await f.db.selectFrom(table).selectAll().execute()).toEqual(before.get(table));
    } finally {
      await f.close();
    }
  }
);

it("rechecks signed authority at both Add/Edit grants", async () => {
  const f = await fixture();
  try {
    const initial = (await f.get()).json(),
      before = await f.repo.getEditionRow(f.edition),
      authorize = f.runtime.authorizeDatabaseMutation;
    for (const path of ["edit", "add"])
      for (const grant of [1, 2])
        for (const loss of ["role", "disabled", "Observe", "session"]) {
          let calls = 0;
          f.runtime.authorizeDatabaseMutation = async (trx, operation) => {
            const capability = await authorize(trx, operation);
            if (++calls === grant) {
              if (loss === "Observe")
                await trx
                  .updateTable("app_settings")
                  .set({ value: "1" })
                  .where("key", "=", "runtime.denyAllSideEffects")
                  .execute();
              else if (loss === "session") await trx.deleteFrom("sessions").execute();
              else
                await trx
                  .updateTable("users")
                  .set(loss === "role" ? { role: "user" } : { disabled_at: nowIso() })
                  .execute();
            }
            return capability;
          };
          const response =
            path === "edit"
              ? await f.put(initial.revision, { language: "en" })
              : await f.app.inject({
                  method: "POST",
                  url: "/api/v1/audiobooks",
                  headers: { cookie: f.cookie },
                  payload: {
                    author: "Grant Author",
                    title: "Grant Work",
                    narrators: ["Grant Reader"],
                  },
                });
          expect(response.statusCode, response.body).toBe(403);
          expect(calls).toBe(grant);
          expect(await f.repo.getEditionRow(f.edition)).toEqual(before);
          expect(
            await f.db
              .selectFrom("works")
              .select("title")
              .where("title", "=", "Grant Work")
              .execute()
          ).toEqual([]);
        }
    f.runtime.authorizeDatabaseMutation = authorize;
    expect(
      (
        await f.app.inject({
          method: "PUT",
          url: f.endpoint,
          payload: { expectedRevision: initial.revision, changes: { language: null } },
        })
      ).statusCode
    ).toBe(401);
  } finally {
    await f.close();
  }
});

it("Add shares structural comparison, literal language and explicit unknown without adopting ambiguous duplicates", async () => {
  const f = await fixture();
  const add = (narrators: unknown, language: unknown = null, abridged: unknown = null) =>
    f.app.inject({
      method: "POST",
      url: "/api/v1/audiobooks",
      headers: { cookie: f.cookie },
      payload: {
        author: "Edition Identity Author",
        title: "Edition Identity Work",
        narrators,
        language,
        abridged,
      },
    });
  try {
    const a = await add(["A|B"]),
      b = await add(["A", "B"]);
    expect(a.statusCode, a.body).toBe(201);
    expect(b.statusCode, b.body).toBe(201);
    expect(a.json().editionId).not.toBe(b.json().editionId);
    expect((await add(["b", "a"])).json()).toMatchObject({
      editionId: b.json().editionId,
      duplicate: true,
    });
    for (const [language, abridged] of [
      ["EN", false],
      ["en", false],
      ["en", true],
      ["en", null],
    ])
      expect((await add(["A", "B"], language, abridged)).statusCode).toBe(201);
    await f.repo.createEdition({ workIdentityId: f.work, narrators: ["a", "b"] });
    expect((await add(["B", "A"])).statusCode).toBe(409);
    const before = await f.db.selectFrom("audiobook_editions").selectAll().execute();
    for (const payload of [
      [null, null, null],
      [[" "], null, null],
      [["A", "a"], null, null],
      [[], " en", null],
      [[], null, 0],
    ])
      expect((await add(...(payload as [unknown, unknown, unknown]))).statusCode).toBe(400);
    expect(await f.db.selectFrom("audiobook_editions").selectAll().execute()).toEqual(before);
  } finally {
    await f.close();
  }
});

it("serializes competing Add/Edit and Edit/Edit requests on separate SQLite connections", async () => {
  const f = await fixture(),
    files = await sql<{ name: string; file: string }>`pragma database_list`.execute(f.db);
  const second = createSqliteDb(files.rows.find((r) => r.name === "main")!.file),
    runtime = createRuntime(second.db, { dataDir: f.dir });
  const app = await buildApp({
    config: loadConfig({
      MEDIARR_ENV: "test",
      MEDIARR_DATA_DIR: f.dir,
      MEDIARR_LOG_LEVEL: "error",
    }),
    dbHandle: second,
    runtime,
    webDistDir: path.join(f.dir, "none"),
  });
  try {
    await app.ready();
    const first = (await f.get()).json();
    const pair = await Promise.all([
      f.put(first.revision, { narrators: ["Race"], language: "en", abridged: false }),
      app.inject({
        method: "POST",
        url: "/api/v1/audiobooks",
        headers: { cookie: f.cookie },
        payload: {
          author: "Edition Identity Author",
          title: "Edition Identity Work",
          narrators: ["Race"],
          language: "en",
          abridged: false,
        },
      }),
    ]);
    expect(
      pair.map((r) => r.statusCode),
      pair.map((r) => r.body).join("\n")
    ).not.toContain(500);
    expect(pair.some((r) => [200, 201].includes(r.statusCode))).toBe(true);
    expect(
      await f.db
        .selectFrom("audiobook_editions")
        .select("identity_id")
        .where("language", "=", "en")
        .where("abridged", "=", 0)
        .execute()
    ).toHaveLength(1);
    const a = (await f.get()).json(),
      sibling = await f.repo.createEdition({ workIdentityId: f.work, narrators: ["Other"] }),
      endpoint = `/api/v1/audiobooks/${sibling}/edition-identity-metadata`;
    const b = (await app.inject({ url: endpoint, headers: { cookie: f.cookie } })).json();
    const edits = await Promise.all([
      f.put(a.revision, { narrators: ["Final"] }),
      app.inject({
        method: "PUT",
        url: endpoint,
        headers: { cookie: f.cookie },
        payload: {
          expectedRevision: b.revision,
          changes: { narrators: ["Final"], language: a.language, abridged: a.abridged },
        },
      }),
    ]);
    expect(edits.map((r) => r.statusCode).sort()).toEqual([200, 409]);
  } finally {
    await runtime.stop();
    await app.close();
    await second.destroy();
    await f.close();
  }
}, 30_000);
