import { randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { loadConfig } from "@mediarr/config";
import { AudiobookRepository } from "@mediarr/audiobooks";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";

async function fixture() {
  const ctx = await createSqliteTestDb();
  const db = ctx.handle.db;
  const parent = await realpath(tmpdir());
  const dir = await mkdtemp(path.join(parent, "mediarr-publication-date-api-"));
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
    payload: { username: "admin", password: "synthetic-publication-date" },
  });
  expect(setup.statusCode).toBe(200);
  const cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
  const repo = new AudiobookRepository(db);
  const author = await repo.findOrCreateAuthor({ name: "Publication Date Author" });
  const work = await repo.findOrCreateWork(author, {
    title: "Publication Date Work",
    firstPublishedYear: 1970,
  });
  const edition = await repo.createEdition({
    workIdentityId: work,
    publicationDate: "Spring 2001",
    narrators: ["Reader"],
  });
  const sibling = await repo.createEdition({ workIdentityId: work, publicationDate: "1999" });
  await repo.setManualLocks(edition, ["narrators"]);
  await db
    .insertInto("app_settings")
    .values({ key: "runtime.denyAllSideEffects", value: "0", updated_at: nowIso() })
    .onConflict((c) => c.column("key").doUpdateSet({ value: "0" }))
    .execute();
  const endpoint = `/api/v1/audiobooks/${edition}/publication-date-metadata`;
  const get = () => app.inject({ url: endpoint, headers: { cookie } });
  const put = (expectedRevision: string, publicationDate: unknown) =>
    app.inject({
      method: "PUT",
      url: endpoint,
      headers: { cookie },
      payload: { expectedRevision, changes: { publicationDate } },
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
        !path.basename(dir).startsWith("mediarr-publication-date-api-")
      )
        throw new Error("Unsafe fixture cleanup");
      await rm(dir, { recursive: true, force: true });
    },
  };
}

it("reviews bounded legacy text, persists each precision and explicit clear without changing Work or sibling", async () => {
  const f = await fixture();
  try {
    const work = await f.repo.getWork(f.work),
      sibling = await f.repo.getEditionRow(f.sibling);
    const first = await f.get();
    expect(first.statusCode, first.body).toBe(200);
    expect(Object.keys(first.json()).sort()).toEqual(
      ["editionId", "workIdentityId", "publicationDate", "locked", "revision"].sort()
    );
    expect(first.json()).toMatchObject({ publicationDate: "Spring 2001", locked: false });
    let current = first.json();
    for (const value of ["2001", "2001-02", "2000-02-29", null]) {
      const response = await f.put(current.revision, value);
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).toMatchObject({
        editionId: f.edition,
        publicationDate: value,
        locked: true,
      });
      expect((await f.get()).json()).toEqual(response.json());
      current = response.json();
    }
    expect((await f.put(first.json().revision, "2020")).statusCode).toBe(409);
    const before = await f.repo.getEditionRow(f.edition);
    expect((await f.put(current.revision, null)).statusCode).toBe(200);
    expect(await f.repo.getEditionRow(f.edition)).toEqual(before);
    expect(JSON.parse(before!.manual_locks)).toEqual(["narrators", "publicationDate"]);
    expect(await f.repo.getWork(f.work)).toEqual(work);
    expect(await f.repo.getEditionRow(f.sibling)).toEqual(sibling);
    for (const table of [
      "jobs",
      "import_plans",
      "file_operations",
      "file_assets",
      "audiobook_import_fulfillments",
    ] as const)
      expect(await f.db.selectFrom(table).selectAll().execute()).toEqual([]);
  } finally {
    await f.close();
  }
});

it("refuses malformed values, missing or extra fields without normalizing date strings", async () => {
  const f = await fixture();
  try {
    const initial = await f.get();
    expect(initial.statusCode, initial.body).toBe(200);
    const before = await f.repo.getEditionRow(f.edition);
    for (const value of [
      undefined,
      "",
      " 2001",
      "2001 ",
      "2001-2",
      "2001-02-29",
      "1900-02-29",
      "0000",
      "2001-04-31",
      "2001-01-01T00:00:00Z",
      "Spring 2001",
      2001,
      {},
      false,
    ])
      expect((await f.put(initial.json().revision, value)).statusCode).toBe(400);
    for (const payload of [
      { changes: { publicationDate: "2001" } },
      { expectedRevision: initial.json().revision },
      { expectedRevision: initial.json().revision, changes: {} },
      { expectedRevision: "invalid", changes: { publicationDate: "2001" } },
      { expectedRevision: "A".repeat(64), changes: { publicationDate: "2001" } },
      {
        expectedRevision: initial.json().revision,
        changes: { publicationDate: "2001", publisher: "other" },
      },
      {
        expectedRevision: initial.json().revision,
        changes: { publicationDate: "2001" },
        extra: true,
      },
    ])
      expect(
        (
          await f.app.inject({
            method: "PUT",
            url: f.endpoint,
            headers: { cookie: f.cookie },
            payload,
          })
        ).statusCode
      ).toBe(400);
    for (const method of ["GET", "PUT"] as const)
      expect(
        (
          await f.app.inject({
            method,
            url: `${f.endpoint}?extra=true`,
            headers: { cookie: f.cookie },
            ...(method === "PUT"
              ? {
                  payload: {
                    expectedRevision: initial.json().revision,
                    changes: { publicationDate: "2001" },
                  },
                }
              : {}),
          })
        ).statusCode
      ).toBe(400);
    expect(await f.repo.getEditionRow(f.edition)).toEqual(before);
  } finally {
    await f.close();
  }
});

it("rechecks the signed administrator and Observe state at both real grants and rolls back their writes", async () => {
  const f = await fixture();
  try {
    const initial = await f.get();
    expect(initial.statusCode, initial.body).toBe(200);
    const before = await f.repo.getEditionRow(f.edition);
    const authorize = f.runtime.authorizeDatabaseMutation;
    for (const grant of [1, 2])
      for (const loss of ["role", "disabled", "Observe"] as const) {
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
            else
              await trx
                .updateTable("users")
                .set(loss === "role" ? { role: "user" } : { disabled_at: nowIso() })
                .execute();
          }
          return capability;
        };
        expect((await f.put(initial.json().revision, "2001-02")).statusCode).toBe(403);
        expect(calls).toBe(grant);
        expect(await f.repo.getEditionRow(f.edition)).toEqual(before);
      }
    f.runtime.authorizeDatabaseMutation = authorize;
    expect(
      (
        await f.app.inject({
          method: "PUT",
          url: f.endpoint,
          payload: {
            expectedRevision: initial.json().revision,
            changes: { publicationDate: "2001" },
          },
        })
      ).statusCode
    ).toBe(401);
    expect(
      (
        await f.app.inject({
          url: `/api/v1/audiobooks/${randomUUID()}/publication-date-metadata`,
          headers: { cookie: f.cookie },
        })
      ).statusCode
    ).toBe(404);
  } finally {
    await f.close();
  }
});
