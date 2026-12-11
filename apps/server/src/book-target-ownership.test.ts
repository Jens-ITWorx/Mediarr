import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { testDialects } from "@mediarr/database/testing";
import { nowIso } from "@mediarr/database";
import { BookRepository } from "@mediarr/domain";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { listWanted } from "./services/wanted.js";

for (const dialect of await testDialects()) {
  describe(`Book intent ownership [${dialect.name}]`, () => {
    it("refuses foreign/missing Edition intents without changing targets or jobs", async () => {
      const ctx = await dialect.create();
      const dir = mkdtempSync(path.join(tmpdir(), "mediarr-book-target-"));
      const db = ctx.handle.db;
      const runtime = createRuntime(db, { dataDir: dir });
      const app = await buildApp({
        config: loadConfig({
          MEDIARR_ENV: "test",
          MEDIARR_DATA_DIR: dir,
          MEDIARR_LOG_LEVEL: "error",
        }),
        dbHandle: ctx.handle,
        runtime,
        webDistDir: path.join(dir, "no-dist"),
      });
      try {
        await app.ready();
        const setup = await app.inject({
          method: "POST",
          url: "/api/v1/auth/setup",
          payload: { username: "admin", password: "correct-horse-battery" },
        });
        const cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
        const books = new BookRepository(db);
        const author = await books.createAuthor({ name: "Intent Author" });
        const a = await books.addWork(author, { title: "Work A" });
        const b = await books.addWork(author, { title: "Work B" });
        const editionA = await books.addEdition(a, { kind: "ebook", isbn: "9780306406157" });
        const editionB = await books.addEdition(b, { kind: "ebook", isbn: "9780765326355" });
        await runtime.bookMonitoring.setTargets(a, [{ format: "pdf" }]);
        const snapshot = async () => ({
          targets: await db.selectFrom("book_format_targets").selectAll().orderBy("id").execute(),
          jobs: await db.selectFrom("jobs").selectAll().orderBy("id").execute(),
          editions: await db.selectFrom("book_editions").selectAll().orderBy("id").execute(),
        });
        const before = await snapshot();
        const request = async (
          method: "PUT" | "POST",
          work: string,
          action: string,
          payload: Record<string, unknown>
        ) =>
          app.inject({
            method,
            url: `/api/v1/books/works/${work}/${action}`,
            headers: { cookie },
            payload:
              method === "PUT"
                ? {
                    expectedTargets: (await runtime.bookMonitoring.targetsFor(work)).map(
                      ({ id, format, editionId, requirement, monitored, qualityProfileId }) => ({
                        id,
                        format,
                        editionId,
                        requirement,
                        monitored,
                        qualityProfileId,
                      })
                    ),
                    ...payload,
                  }
                : payload,
          });
        for (const [editionId, expected] of [
          [editionB, 409],
          [randomUUID(), 404],
        ] as const) {
          const formats = await request("PUT", a, "formats", {
            formats: [
              { format: "pdf", qualityProfileId: null },
              { format: "epub", editionId, qualityProfileId: null },
            ],
          });
          expect(formats.statusCode, formats.body).toBe(expected);
          expect(await snapshot()).toEqual(before);
          const search = await request("POST", a, "search", { format: "epub", editionId });
          expect(search.statusCode, search.body).toBe(expected);
          expect(await snapshot()).toEqual(before);
          await expect(
            runtime.bookMonitoring.setTargets(a, [{ format: "epub", editionId }])
          ).rejects.toMatchObject({ statusCode: expected });
          expect(await snapshot()).toEqual(before);
        }
        const missingWork = randomUUID();
        expect((await request("POST", missingWork, "search", { format: "epub" })).statusCode).toBe(
          404
        );
        await expect(runtime.bookMonitoring.setTargets(missingWork, [])).rejects.toMatchObject({
          statusCode: 404,
        });
        expect(await snapshot()).toEqual(before);
        const validFormats = await request("PUT", a, "formats", {
          formats: [{ format: "epub", editionId: editionA, qualityProfileId: null }],
        });
        expect(validFormats.statusCode, validFormats.body).toBe(200);
        expect(validFormats.json().formats).toEqual([
          expect.objectContaining({ workIdentityId: a, editionId: editionA }),
        ]);
        const search = await request("POST", a, "search", {
          format: "epub",
          editionId: editionA,
          targetId: validFormats.json().formats[0].id,
        });
        expect(search.statusCode, search.body).toBe(202);
        expect(search.json().resourceRef).toBe(`book-edition:${editionA}`);
        const job = await db
          .selectFrom("jobs")
          .selectAll()
          .where("id", "=", search.json().jobId)
          .executeTakeFirstOrThrow();
        expect(JSON.parse(job.payload)).toMatchObject({
          resourceRef: `book-edition:${editionA}`,
          format: "epub",
        });
        const after = await snapshot();
        await db
          .updateTable("users")
          .set({ role: "user" })
          .where("username", "=", "admin")
          .execute();
        expect(
          (await request("POST", a, "search", { format: "epub", editionId: editionA })).statusCode
        ).toBe(403);
        await db
          .updateTable("users")
          .set({ role: "admin" })
          .where("username", "=", "admin")
          .execute();
        await app.inject({
          method: "PUT",
          url: "/api/v1/operations/observe",
          headers: { cookie },
          payload: { enabled: true },
        });
        expect(
          (await request("POST", a, "search", { format: "epub", editionId: editionA })).statusCode
        ).toBe(503);
        expect((await request("PUT", a, "formats", { formats: [] })).statusCode).toBe(503);
        expect(await snapshot()).toEqual(after);
      } finally {
        await runtime.stop();
        await app.close();
        await ctx.cleanup();
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("excludes persisted foreign or missing Edition targets from Hunt while preserving evidence", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        const books = new BookRepository(db);
        const author = await books.createAuthor({ name: "Legacy Intent Author" });
        const a = await books.addWork(author, { title: "Work A" });
        const b = await books.addWork(author, { title: "Work B" });
        const editionA = await books.addEdition(a, { kind: "ebook", isbn: "9780306406157" });
        const editionB = await books.addEdition(b, { kind: "ebook", isbn: "9780765326355" });
        for (const [format, edition] of [
          ["epub", editionA],
          ["pdf", editionB],
          ["mobi", randomUUID()],
          ["azw3", null],
        ] as const) {
          await db
            .insertInto("book_format_targets")
            .values({
              id: randomUUID(),
              work_identity_id: a,
              edition_id: edition,
              format,
              requirement: "required",
              monitored: 1,
              state: "wanted",
              fulfilled_asset_id: null,
              last_evaluated_at: null,
              created_at: nowIso(),
              updated_at: nowIso(),
            })
            .execute();
        }
        const before = await db
          .selectFrom("book_format_targets")
          .selectAll()
          .orderBy("id")
          .execute();
        const { BookMonitoringService } = await import("@mediarr/books");
        const wanted = await new BookMonitoringService(db).wanted();
        expect(wanted.map((t) => t.resourceRef).sort()).toEqual(
          [`book-edition:${editionA}`, `book-work:${a}`].sort()
        );
        expect(wanted.find((t) => t.editionId === editionA)).toMatchObject({
          workIdentityId: a,
          workTitle: "Work A",
          isbn: "9780306406157",
        });
        const generic = await listWanted(db, { state: "missing", domain: "book" });
        const item = generic.items.find((t) => t.id === a);
        expect(item?.reasons).toHaveLength(1);
        expect(
          item?.reasons[0]?.replace("Required formats missing: ", "").split(", ").sort()
        ).toEqual(["AZW3", "EPUB"]);
        expect(
          await db.selectFrom("book_format_targets").selectAll().orderBy("id").execute()
        ).toEqual(before);
      } finally {
        await ctx.cleanup();
      }
    });

    it("does not list a Work as missing solely because of a foreign Edition target", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        const books = new BookRepository(db);
        const author = await books.createAuthor({ name: "Wrong Scope Author" });
        const a = await books.addWork(author, { title: "Only invalid targets" });
        const b = await books.addWork(author, { title: "Edition owner" });
        const foreign = await books.addEdition(b, { kind: "ebook" });
        await db
          .insertInto("book_format_targets")
          .values({
            id: randomUUID(),
            work_identity_id: a,
            edition_id: foreign,
            format: "epub",
            requirement: "required",
            monitored: 1,
            state: "wanted",
            fulfilled_asset_id: null,
            last_evaluated_at: null,
            created_at: nowIso(),
            updated_at: nowIso(),
          })
          .execute();
        const result = await listWanted(db, { state: "missing", domain: "book" });
        expect(result.items.map((t) => t.id)).not.toContain(a);
      } finally {
        await ctx.cleanup();
      }
    });
  });
}
