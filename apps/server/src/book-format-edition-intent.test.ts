import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { testDialects } from "@mediarr/database/testing";
import { BookRepository, FileAssetRepository } from "@mediarr/domain";
import { BookMonitoringService } from "@mediarr/books";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";

for (const dialect of await testDialects()) {
  describe(`Book edition intent [${dialect.name}]`, () => {
    async function fixture() {
      const ctx = await dialect.create();
      const dir = mkdtempSync(path.join(tmpdir(), "mediarr-book-edition-intent-"));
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
      await app.ready();
      const setup = await app.inject({
        method: "POST",
        url: "/api/v1/auth/setup",
        payload: { username: "admin", password: "correct-horse-battery" },
      });
      const cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
      const books = new BookRepository(db);
      const author = await books.createAuthor({ name: "Edition Intent Author" });
      const work = await books.addWork(author, { title: "Edition Intent Work" });
      const foreignWork = await books.addWork(author, { title: "Other Work" });
      const first = await books.addEdition(work, { kind: "ebook", isbn: "9780306406157" });
      const second = await books.addEdition(work, { kind: "ebook", isbn: "9780765326355" });
      const foreign = await books.addEdition(foreignWork, { kind: "ebook", isbn: "9780441013593" });
      const targets = await runtime.bookMonitoring.setTargets(work, [
        { format: "epub", requirement: "optional", monitored: false },
        { format: "pdf", requirement: "required", monitored: true, editionId: second },
      ]);
      const target = targets.find((row) => row.format === "epub")!;
      const snapshot = async () => ({
        targets: await db.selectFrom("book_format_targets").selectAll().orderBy("id").execute(),
        jobs: await db.selectFrom("jobs").selectAll().orderBy("id").execute(),
        editions: await db.selectFrom("book_editions").selectAll().orderBy("id").execute(),
        files: await db.selectFrom("file_assets").selectAll().orderBy("id").execute(),
        assets: await db
          .selectFrom("edition_format_assets")
          .selectAll()
          .orderBy("edition_id")
          .orderBy("file_asset_id")
          .execute(),
      });
      const put = (payload: Record<string, unknown>, workId = work, format = "epub") =>
        app.inject({
          method: "PUT",
          url: `/api/v1/books/works/${workId}/formats/${format}/edition`,
          headers: { cookie },
          payload,
        });
      return {
        app,
        db,
        runtime,
        work,
        first,
        second,
        foreign,
        target,
        snapshot,
        put,
        cookie,
        dir,
        async close() {
          await runtime.stop();
          await app.close();
          await ctx.cleanup();
          rmSync(dir, { recursive: true, force: true });
        },
      };
    }

    it("pins and unpins exactly one target without changing other intent or media", async () => {
      const f = await fixture();
      try {
        const before = await f.snapshot();
        const pin = await f.put({
          targetId: f.target.id,
          expectedEditionId: null,
          editionId: f.first,
        });
        expect(pin.statusCode, pin.body).toBe(200);
        expect(
          pin.json().formats.find((row: { format: string }) => row.format === "epub")
        ).toMatchObject({
          id: f.target.id,
          editionId: f.first,
          requirement: "optional",
          monitored: false,
        });
        const after = await f.snapshot();
        expect(after.targets.filter((row) => row.format !== "epub")).toEqual(
          before.targets.filter((row) => row.format !== "epub")
        );
        expect({ ...after, targets: [] }).toEqual({ ...before, targets: [] });
        const search = await f.app.inject({
          method: "POST",
          url: `/api/v1/books/works/${f.work}/search`,
          headers: { cookie: f.cookie },
          payload: { format: "epub", editionId: f.first, targetId: f.target.id },
        });
        expect(search.statusCode, search.body).toBe(202);
        expect(search.json().resourceRef).toBe(`book-edition:${f.first}`);
        const job = await f.db
          .selectFrom("jobs")
          .select("payload")
          .where("id", "=", search.json().jobId)
          .executeTakeFirstOrThrow();
        expect(JSON.parse(job.payload)).toEqual({
          resourceRef: `book-edition:${f.first}`,
          format: "epub",
          targetId: f.target.id,
        });
        const unpin = await f.put({
          targetId: f.target.id,
          expectedEditionId: f.first,
          editionId: null,
        });
        expect(unpin.statusCode, unpin.body).toBe(200);
        expect(
          unpin.json().formats.find((row: { format: string }) => row.format === "epub")
        ).toMatchObject({
          id: f.target.id,
          editionId: null,
          requirement: "optional",
          monitored: false,
        });
      } finally {
        await f.close();
      }
    });

    it("rejects stale target IDs/bindings, foreign/missing editions and denied effects without changing evidence", async () => {
      const f = await fixture();
      try {
        const before = await f.snapshot();
        for (const [payload, status] of [
          [{ targetId: randomUUID(), expectedEditionId: null, editionId: f.first }, 409],
          [{ targetId: f.target.id, expectedEditionId: f.second, editionId: f.first }, 409],
          [{ targetId: f.target.id, expectedEditionId: null, editionId: f.foreign }, 409],
          [{ targetId: f.target.id, expectedEditionId: null, editionId: randomUUID() }, 404],
          [{ targetId: f.target.id, editionId: f.first }, 400],
        ] as const) {
          const result = await f.put(payload);
          expect(result.statusCode, result.body).toBe(status);
          expect(await f.snapshot()).toEqual(before);
        }
        const invalidFormat = await f.put(
          { targetId: f.target.id, expectedEditionId: null, editionId: f.first },
          f.work,
          "flac"
        );
        expect(invalidFormat.statusCode).toBe(400);
        await f.db
          .updateTable("users")
          .set({ role: "user" })
          .where("username", "=", "admin")
          .execute();
        expect(
          (await f.put({ targetId: f.target.id, expectedEditionId: null, editionId: f.first }))
            .statusCode
        ).toBe(403);
        await f.db
          .updateTable("users")
          .set({ role: "admin" })
          .where("username", "=", "admin")
          .execute();
        await f.app.inject({
          method: "PUT",
          url: "/api/v1/operations/observe",
          headers: { cookie: f.cookie },
          payload: { enabled: true },
        });
        expect(
          (await f.put({ targetId: f.target.id, expectedEditionId: null, editionId: f.first }))
            .statusCode
        ).toBe(503);
        expect(await f.snapshot()).toEqual(before);
      } finally {
        await f.close();
      }
    });

    it("admits only one racing binding choice and rejects a deleted/recreated target", async () => {
      const f = await fixture();
      try {
        const results = await Promise.all(
          [f.first, f.second].map((editionId) =>
            f.put({ targetId: f.target.id, expectedEditionId: null, editionId })
          )
        );
        expect(results.map((response) => response.statusCode).sort()).toEqual([200, 409]);
        const winner = results
          .find((response) => response.statusCode === 200)!
          .json()
          .formats.find((row: { format: string }) => row.format === "epub");
        expect(
          (await f.runtime.bookMonitoring.targetsFor(f.work)).find((row) => row.format === "epub")
            ?.editionId
        ).toBe(winner.editionId);
        // Same-intent reconciliation now correctly retains the durable target ID. Retire the
        // canonical set first so this fixture really exercises a deleted/recreated target.
        await f.runtime.bookMonitoring.setTargets(f.work, []);
        await f.runtime.bookMonitoring.setTargets(f.work, [
          { format: "epub", editionId: winner.editionId },
        ]);
        expect((await f.runtime.bookMonitoring.targetsFor(f.work)).some(row => row.id === f.target.id)).toBe(false);
        const before = await f.snapshot();
        const stale = await f.put({
          targetId: f.target.id,
          expectedEditionId: winner.editionId,
          editionId: null,
        });
        expect(stale.statusCode, stale.body).toBe(409);
        expect(await f.snapshot()).toEqual(before);
      } finally {
        await f.close();
      }
    });

    it("repairs only an explicitly selected invalid binding while preserving other invalid evidence", async () => {
      const f = await fixture();
      try {
        await f.db
          .updateTable("book_format_targets")
          .set({ edition_id: f.foreign })
          .where("work_identity_id", "=", f.work)
          .execute();
        const before = await f.snapshot();
        const result = await f.put({
          targetId: f.target.id,
          expectedEditionId: f.foreign,
          editionId: f.first,
        });
        expect(result.statusCode, result.body).toBe(200);
        const after = await f.snapshot();
        expect(after.targets.filter((row) => row.format !== "epub")).toEqual(
          before.targets.filter((row) => row.format !== "epub")
        );
        expect({ ...after, targets: [] }).toEqual({ ...before, targets: [] });
      } finally {
        await f.close();
      }
    });

    it("rejects a stale full format replacement after a pin changes", async () => {
      const f = await fixture();
      try {
        const expectedTargets = (await f.runtime.bookMonitoring.targetsFor(f.work)).map(
          ({ id, format, editionId, requirement, monitored, qualityProfileId }) => ({
            id,
            format,
            editionId,
            requirement,
            monitored,
            qualityProfileId,
          })
        );
        const pin = await f.put({
          targetId: f.target.id,
          expectedEditionId: null,
          editionId: f.first,
        });
        expect(pin.statusCode, pin.body).toBe(200);
        const before = await f.snapshot();
        const stale = await f.app.inject({
          method: "PUT",
          url: `/api/v1/books/works/${f.work}/formats`,
          headers: { cookie: f.cookie },
          payload: {
            expectedTargets,
            formats: expectedTargets.map((row) => ({ ...row, requirement: "required" })),
          },
        });
        expect(stale.statusCode, stale.body).toBe(409);
        expect(await f.snapshot()).toEqual(before);
        const missingCas = await f.app.inject({
          method: "PUT",
          url: `/api/v1/books/works/${f.work}/formats`,
          headers: { cookie: f.cookie },
          payload: { formats: [] },
        });
        expect(missingCas.statusCode).toBe(400);
        expect(await f.snapshot()).toEqual(before);
      } finally {
        await f.close();
      }
    });

    it.each([2, -1])(
      "refuses corrupt format monitoring %s without replacing persisted intent",
      async (monitored) => {
        const f = await fixture();
        try {
          await f.db
            .updateTable("book_format_targets")
            .set({ monitored })
            .where("id", "=", f.target.id)
            .execute();
          const expectedTargets = (await f.runtime.bookMonitoring.targetsFor(f.work)).map(
            ({ id, format, editionId, requirement, monitored, qualityProfileId }) => ({
              id,
              format,
              editionId,
              requirement,
              monitored,
              qualityProfileId,
            })
          );
          const before = await f.snapshot();
          const result = await f.app.inject({
            method: "PUT",
            url: `/api/v1/books/works/${f.work}/formats`,
            headers: { cookie: f.cookie },
            payload: {
              expectedTargets,
              formats: expectedTargets.map((row) => ({ ...row, monitored: true })),
            },
          });
          expect(result.statusCode, result.body).toBe(409);
          expect(result.json().message).toMatch(/monitoring.*invalid/i);
          expect(await f.snapshot()).toEqual(before);
          await expect(f.runtime.bookMonitoring.setTargets(f.work, [])).rejects.toMatchObject({
            statusCode: 409,
          });
          expect(await f.snapshot()).toEqual(before);
        } finally {
          await f.close();
        }
      }
    );

    it("does not let an old fulfilment calculation overwrite a newly selected edition", async () => {
      const f = await fixture();
      try {
        const filePath = path.join(f.dir, "synthetic-intent.epub");
        const bytes = Buffer.from("disposable edition intent fixture");
        writeFileSync(filePath, bytes);
        const file = await new FileAssetRepository(f.db).upsertByPath({
          path: filePath,
          sizeBytes: bytes.length,
        });
        await new BookRepository(f.db).attachFormatAsset(f.first, file.id, "epub");
        const pin = await f.put({
          targetId: f.target.id,
          expectedEditionId: null,
          editionId: f.first,
        });
        expect(pin.statusCode, pin.body).toBe(200);
        const pausedQueries = new Set<unknown>();
        let changed = false;
        const pausedDb = f.db.withPlugin({
          transformQuery({ node, queryId }) {
            if (
              node.kind === "SelectQueryNode" &&
              JSON.stringify(node.from).includes('"book_format_targets"')
            )
              pausedQueries.add(queryId);
            return node;
          },
          async transformResult({ result, queryId }) {
            if (!changed && pausedQueries.has(queryId)) {
              changed = true;
              const update = await f.put({
                targetId: f.target.id,
                expectedEditionId: f.first,
                editionId: f.second,
              });
              expect(update.statusCode, update.body).toBe(200);
            }
            return result;
          },
        });
        await new BookMonitoringService(pausedDb).recompute(f.work);
        expect(changed).toBe(true);
        expect(
          (await f.runtime.bookMonitoring.targetsFor(f.work)).find((row) => row.id === f.target.id)
        ).toMatchObject({ editionId: f.second, state: "wanted", fulfilledAssetId: null });
      } finally {
        await f.close();
      }
    });

    it("reports a conflicting existing edition target as reviewable conflict without changing intent", async () => {
      const f = await fixture();
      try {
        const targets = await f.runtime.bookMonitoring.setTargets(f.work, [
          { format: "epub", editionId: f.first },
          { format: "epub", editionId: f.second },
        ]);
        const firstTarget = targets.find((row) => row.editionId === f.first)!;
        const before = await f.snapshot();
        const result = await f.put({
          targetId: firstTarget.id,
          expectedEditionId: f.first,
          editionId: f.second,
        });
        expect(result.statusCode, result.body).toBe(409);
        expect(await f.snapshot()).toEqual(before);
      } finally {
        await f.close();
      }
    });
  });
}
