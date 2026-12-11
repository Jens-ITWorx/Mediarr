import { lstat, mkdir, mkdtemp, readFile, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sql, type Db } from "@mediarr/database";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import {
  BookRepository,
  getBookEditionIsbnMetadata,
  saveBookEditionIsbnMetadata,
} from "@mediarr/domain";
import { mintTestCapability } from "@mediarr/effects/testing";
import {
  captureTargetContainment,
  ImportExecutor,
  planImport,
  sourceContentSnapshot,
} from "@mediarr/storage";
import { testWriteAuthorizer } from "@mediarr/storage/testing";
import { admitBookImport, captureBookImportPayload, fulfillBookImport } from "./fulfillment.js";
import { readBookImportTemplates } from "./import-naming.js";
import { BookMonitoringService } from "./monitoring.js";

const ISBN = "9780306406157",
  NEXT_ISBN = "9780765326355";
const bytes = Buffer.from("synthetic full-file Book receipt fixture\n");
const authorize = async () => mintTestCapability("DB_MUTATE", "test.book-fulfillment-dialects");
const authorizeMetadata = async (trx: Db) => {
  expect(trx.isTransaction).toBe(true);
};

// Same contracts run locally on SQLite and against the real isolated PG database when configured.
describe.each(await testDialects())(
  "pinned Book fulfillment transactions [$name]",
  ({ name, create }) => {
    let ctx: TestDbContext | undefined;
    let db: Db, root: string, temporaryRoot: string, library: string, source: string;
    let workId: string, editionId: string;
    const checked = (file: string) => {
      const relative = path.relative(root, file);
      if (
        !path.isAbsolute(file) ||
        !relative ||
        path.isAbsolute(relative) ||
        relative.split(path.sep).includes("..")
      )
        throw new Error("Book fulfillment dialect fixture escaped its disposable root");
      return file;
    };
    const scope = () => ({ editionId, workIdentityId: workId, libraryRoot: library });

    beforeEach(async () => {
      ctx = undefined;
      root = "";
      ctx = await create();
      db = ctx.handle.db;
      temporaryRoot = await realpath(tmpdir());
      root = await mkdtemp(path.join(temporaryRoot, "mediarr-book-fulfillment-dialects-"));
      library = checked(path.join(root, "library"));
      await mkdir(library);
      source = checked(path.join(root, "source.epub"));
      await writeFile(source, bytes);
      const books = new BookRepository(db);
      workId = await books.addWork(await books.createAuthor({ name: "Author" }), {
        title: "Title",
      });
      editionId = await books.addEdition(workId, { kind: "ebook", isbn: ISBN, language: "en" });
    });

    afterEach(async () => {
      try {
        await ctx?.cleanup();
      } finally {
        if (root) {
          if (
            path.dirname(root) !== temporaryRoot ||
            !path.basename(root).startsWith("mediarr-book-fulfillment-dialects-") ||
            (await lstat(root)).isSymbolicLink() ||
            (await realpath(root)) !== root
          )
            throw new Error("Unsafe Book fulfillment dialect fixture cleanup");
          await rm(root, { recursive: true, force: true });
        }
      }
    });

    async function prepare(filename = "Title.epub") {
      const target = checked(path.join(library, filename));
      const snapshot = await sourceContentSnapshot(source);
      const plan = await planImport({
        files: [
          {
            sourcePath: source,
            targetPath: target,
            role: "media",
            sourceContentSha256: snapshot.sha256,
          },
        ],
        policy: { preferHardlink: false, allowReflink: false, allowMove: false },
        preserveSource: true,
      });
      plan.captureTargetIdentity = true;
      const payload = await captureBookImportPayload(db, plan, {
        editionId,
        libraryRoot: library,
        containment: await captureTargetContainment(library, target),
        templates: await readBookImportTemplates(db),
        format: "epub",
        provenance: { kind: "direct" },
      });
      const executor = new ImportExecutor(db, { authorizeWrite: testWriteAuthorizer() });
      const admit = () => executor.createPlan(plan, (trx) => admitBookImport(trx, payload));
      return { plan, payload, target, executor, admit };
    }

    async function placed() {
      const fixture = await prepare();
      await fixture.admit();
      expect((await fixture.executor.execute(fixture.plan.id)).status).toBe("completed");
      expect(await readFile(fixture.target)).toEqual(bytes);
      return fixture;
    }

    const inventory = async () => ({
      files: await db.selectFrom("file_assets").selectAll().orderBy("id").execute(),
      mappings: await db
        .selectFrom("edition_format_assets")
        .selectAll()
        .orderBy("edition_id")
        .orderBy("format")
        .execute(),
      physical: await db.selectFrom("physical_files").selectAll().orderBy("id").execute(),
      owners: await db.selectFrom("ownership_claims").selectAll().orderBy("id").execute(),
      audit: await db
        .selectFrom("events")
        .selectAll()
        .where("type", "=", "books.import.fulfilled")
        .orderBy("id")
        .execute(),
    });
    const emptyInventory = { files: [], mappings: [], physical: [], owners: [], audit: [] };
    const journal = async (planId: string) => ({
      plan: await db
        .selectFrom("import_plans")
        .selectAll()
        .where("id", "=", planId)
        .executeTakeFirstOrThrow(),
      steps: await db
        .selectFrom("file_operations")
        .selectAll()
        .where("plan_id", "=", planId)
        .orderBy("step_index")
        .execute(),
    });
    const intent = (planId: string) =>
      db
        .selectFrom("book_import_fulfillments")
        .selectAll()
        .where("plan_id", "=", planId)
        .executeTakeFirstOrThrow();
    const identities = () => db.selectFrom("media_identities").selectAll().orderBy("id").execute();
    const saveIsbn = (revision: string) =>
      saveBookEditionIsbnMetadata(db, workId, editionId, revision, NEXT_ISBN, authorizeMetadata);

    it("attaches actual completed COPY evidence without the source and replays exactly once", async () => {
      const monitoring = new BookMonitoringService(db);
      await monitoring.setTargets(workId, [{ format: "epub", editionId }]);
      const { plan, target } = await placed();
      expect(plan.files[0]!.strategy).toBe("copy");
      const retainedJournal = await journal(plan.id);
      const targetBefore = await sourceContentSnapshot(target);
      await unlink(checked(source));
      expect(await inventory()).toEqual(emptyInventory);

      const result = await fulfillBookImport(db, plan.id, scope(), authorize);
      const once = await inventory();
      expect(once.files).toHaveLength(1);
      expect(once.mappings).toEqual([
        expect.objectContaining({
          edition_id: editionId,
          format: "epub",
          file_asset_id: result.fileAssetId,
        }),
      ]);
      expect(once.owners).toHaveLength(1);
      expect(once.audit).toHaveLength(1);
      expect(await intent(plan.id)).toMatchObject({
        status: "completed",
        file_asset_id: result.fileAssetId,
        completed_at: expect.any(String),
      });
      expect(await monitoring.targetsFor(workId)).toEqual([
        expect.objectContaining({
          format: "epub",
          editionId,
          state: "fulfilled",
          fulfilledAssetId: result.fileAssetId,
        }),
      ]);
      const completedIntent = await intent(plan.id);
      expect(await fulfillBookImport(db, plan.id, scope(), authorize)).toEqual(result);
      expect(await inventory()).toEqual(once);
      expect(await intent(plan.id)).toEqual(completedIntent);
      expect(await journal(plan.id)).toEqual(retainedJournal);
      expect(await sourceContentSnapshot(target)).toEqual(targetBefore);
      await expect(lstat(source)).rejects.toMatchObject({ code: "ENOENT" });
    });

    it("excludes material ISBN edits for a real pending intent without jobs, grabs or mappings", async () => {
      const revision = (await getBookEditionIsbnMetadata(db, workId, editionId)).revision;
      const fixture = await prepare();
      const sourceBefore = await sourceContentSnapshot(source);
      await fixture.admit();
      const beforeIntent = await intent(fixture.plan.id),
        beforeJournal = await journal(fixture.plan.id);
      const beforeIdentities = await identities();
      expect(await db.selectFrom("jobs").selectAll().execute()).toEqual([]);
      expect(await db.selectFrom("grabs").selectAll().execute()).toEqual([]);
      expect(await inventory()).toEqual(emptyInventory);

      await expect(saveIsbn(revision)).rejects.toMatchObject({ statusCode: 409 });
      expect(await getBookEditionIsbnMetadata(db, workId, editionId)).toMatchObject({
        isbn: ISBN,
        revision,
      });
      expect(
        await db
          .selectFrom("book_editions")
          .select(["isbn", "language", "edition_name"])
          .where("id", "=", editionId)
          .executeTakeFirstOrThrow()
      ).toEqual({
        isbn: ISBN,
        language: "en",
        edition_name: null,
      });
      expect(await db.selectFrom("book_edition_metadata_fields").selectAll().execute()).toEqual([]);
      expect(await intent(fixture.plan.id)).toEqual(beforeIntent);
      expect(await journal(fixture.plan.id)).toEqual(beforeJournal);
      expect(await identities()).toEqual(beforeIdentities);
      expect(await inventory()).toEqual(emptyInventory);
      expect(await sourceContentSnapshot(source)).toEqual(sourceBefore);
      await expect(lstat(fixture.target)).rejects.toMatchObject({ code: "ENOENT" });
    });

    it("rejects stale captured ISBN authority and rolls back journal admission", async () => {
      const fixture = await prepare();
      const sourceBefore = await sourceContentSnapshot(source);
      const current = await getBookEditionIsbnMetadata(db, workId, editionId);
      await saveIsbn(current.revision);
      const saved = await getBookEditionIsbnMetadata(db, workId, editionId);

      await expect(fixture.admit()).rejects.toThrow(/binding|ISBN|authority/i);
      expect(await db.selectFrom("import_plans").selectAll().execute()).toEqual([]);
      expect(await db.selectFrom("file_operations").selectAll().execute()).toEqual([]);
      expect(await db.selectFrom("book_import_fulfillments").selectAll().execute()).toEqual([]);
      expect(await getBookEditionIsbnMetadata(db, workId, editionId)).toEqual(saved);
      expect(await inventory()).toEqual(emptyInventory);
      expect(await sourceContentSnapshot(source)).toEqual(sourceBefore);
      await expect(lstat(fixture.target)).rejects.toMatchObject({ code: "ENOENT" });
    });

    it("serializes concurrent recovery transactions into one exact asset, mapping and audit", async () => {
      const { plan, target } = await placed();
      const retainedJournal = await journal(plan.id);
      const sourceBefore = await sourceContentSnapshot(source),
        targetBefore = await sourceContentSnapshot(target);
      const outcomes = await Promise.allSettled([
        fulfillBookImport(db, plan.id, scope(), authorize),
        fulfillBookImport(db, plan.id, scope(), authorize),
      ]);
      expect(outcomes.every((outcome) => outcome.status === "fulfilled")).toBe(true);
      expect(outcomes[0]).toEqual(outcomes[1]);
      const stored = await inventory();
      expect(stored.files).toHaveLength(1);
      expect(stored.mappings).toHaveLength(1);
      expect(stored.owners).toHaveLength(1);
      expect(stored.audit).toHaveLength(1);
      expect(stored.mappings[0]!.file_asset_id).toBe(stored.files[0]!.id);
      expect((await intent(plan.id)).file_asset_id).toBe(stored.files[0]!.id);
      expect(await journal(plan.id)).toEqual(retainedJournal);
      expect(await sourceContentSnapshot(source)).toEqual(sourceBefore);
      expect(await sourceContentSnapshot(target)).toEqual(targetBefore);
    });

    it("admits only one competing pending intent and rolls back the losing journal", async () => {
      const first = await prepare("First.epub"),
        second = await prepare("Second.epub");
      const sourceBefore = await sourceContentSnapshot(source);
      const outcomes = await Promise.allSettled([first.admit(), second.admit()]);
      expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
      const loser = outcomes.find((outcome) => outcome.status === "rejected");
      expect(loser).toMatchObject({
        status: "rejected",
        reason: expect.objectContaining({
          message: expect.stringMatching(/pending import/i),
        }),
      });
      const intents = await db.selectFrom("book_import_fulfillments").selectAll().execute();
      expect(intents).toHaveLength(1);
      expect(intents[0]).toMatchObject({
        edition_id: editionId,
        format: "epub",
        status: "pending",
      });
      const plans = await db.selectFrom("import_plans").selectAll().execute();
      expect(plans).toHaveLength(1);
      expect(plans[0]!.id).toBe(intents[0]!.plan_id);
      const steps = await db.selectFrom("file_operations").select("plan_id").execute();
      expect(steps.length).toBeGreaterThan(0);
      expect(steps.every((step) => step.plan_id === plans[0]!.id)).toBe(true);
      expect(await inventory()).toEqual(emptyInventory);
      expect(await sourceContentSnapshot(source)).toEqual(sourceBefore);
      await expect(lstat(first.target)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(lstat(second.target)).rejects.toMatchObject({ code: "ENOENT" });
    });

    it("serializes ISBN editing against intent admission without committing stale authority", async () => {
      const fixture = await prepare();
      const current = await getBookEditionIsbnMetadata(db, workId, editionId);
      const sourceBefore = await sourceContentSnapshot(source);
      const outcomes = await Promise.allSettled([fixture.admit(), saveIsbn(current.revision)]);
      expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
      if (outcomes[0]!.status === "fulfilled") {
        expect(outcomes[1]).toMatchObject({
          status: "rejected",
          reason: expect.objectContaining({ statusCode: 409 }),
        });
        expect((await intent(fixture.plan.id)).status).toBe("pending");
        expect(await getBookEditionIsbnMetadata(db, workId, editionId)).toMatchObject({
          isbn: ISBN,
        });
      } else {
        expect(outcomes[0].reason).toMatchObject({
          message: expect.stringMatching(/binding|ISBN|authority/i),
        });
        expect(await getBookEditionIsbnMetadata(db, workId, editionId)).toMatchObject({
          isbn: NEXT_ISBN,
        });
        expect(await db.selectFrom("book_import_fulfillments").selectAll().execute()).toEqual([]);
        expect(await db.selectFrom("import_plans").selectAll().execute()).toEqual([]);
        expect(await db.selectFrom("file_operations").selectAll().execute()).toEqual([]);
      }
      expect(await inventory()).toEqual(emptyInventory);
      expect(await sourceContentSnapshot(source)).toEqual(sourceBefore);
      await expect(lstat(fixture.target)).rejects.toMatchObject({ code: "ENOENT" });
    });

    it.skipIf(name !== "postgres").each(["intent admission", "ISBN edit"] as const)(
      "observes the PostgreSQL ISBN guard blocking a different backend with %s winning",
      async (winner) => {
        const fixture = await prepare();
        const current = await getBookEditionIsbnMetadata(db, workId, editionId);
        const sourceBefore = await sourceContentSnapshot(source),
          beforeIdentities = await identities();
        const held = Promise.withResolvers<void>(),
          release = Promise.withResolvers<void>();
        const settle = (operation: Promise<unknown>): Promise<PromiseSettledResult<unknown>> =>
          operation.then(
            (value) => ({ status: "fulfilled", value }),
            (reason: unknown) => ({ status: "rejected", reason })
          );
        const bounded = async <T>(operation: Promise<T>, label: string): Promise<T> => {
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            return await Promise.race([
              operation,
              new Promise<never>((_resolve, reject) => {
                timer = setTimeout(
                  () => reject(new Error(`${label} exceeded its 8s deadline`)),
                  8000
                );
              }),
            ]);
          } finally {
            clearTimeout(timer);
          }
        };
        const backendPid = async (connection: Db) =>
          (await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(connection)).rows[0]!
            .pid;

        const outcomes = await db.connection().execute(async (first) =>
          db.connection().execute(async (second) => {
            const firstPid = await backendPid(first),
              secondPid = await backendPid(second);
            expect(firstPid).not.toBe(secondPid);
            let firstHeld = false,
              secondSettled = false;
            const holdGuard = async (trx: Db) => {
              expect(trx.isTransaction).toBe(true);
              expect(await backendPid(trx)).toBe(firstPid);
              if (!firstHeld) {
                firstHeld = true;
                held.resolve();
                await release.promise;
              }
            };
            const admitOn = (connection: Db, afterAdmission?: (trx: Db) => Promise<void>) =>
              new ImportExecutor(connection, { authorizeWrite: testWriteAuthorizer() }).createPlan(
                fixture.plan,
                async (trx) => {
                  await admitBookImport(trx, fixture.payload);
                  await afterAdmission?.(trx);
                }
              );
            const firstOutcome = settle(
              winner === "intent admission"
                ? admitOn(first, async (trx) => {
                    expect(
                      await trx
                        .selectFrom("book_import_fulfillments")
                        .select("status")
                        .where("plan_id", "=", fixture.plan.id)
                        .executeTakeFirstOrThrow()
                    ).toEqual({ status: "pending" });
                    await holdGuard(trx);
                  })
                : saveBookEditionIsbnMetadata(
                    first,
                    workId,
                    editionId,
                    current.revision,
                    NEXT_ISBN,
                    holdGuard
                  )
            );
            let secondOutcome: Promise<PromiseSettledResult<unknown>> | undefined;
            try {
              await bounded(
                Promise.race([
                  held.promise,
                  firstOutcome.then((outcome) => {
                    if (outcome.status === "rejected") throw outcome.reason;
                    throw new Error(
                      "The first writer finished without holding its actual guard boundary"
                    );
                  }),
                ]),
                "First writer guard acquisition"
              );
              secondOutcome = settle(
                winner === "intent admission"
                  ? saveBookEditionIsbnMetadata(
                      second,
                      workId,
                      editionId,
                      current.revision,
                      NEXT_ISBN,
                      authorizeMetadata
                    )
                  : admitOn(second)
              );
              void secondOutcome.then(() => {
                secondSettled = true;
              });

              // SQL state, exact blocked query and blocker PID prove contention; polling delay does not.
              const observer = await backendPid(db);
              expect([firstPid, secondPid]).not.toContain(observer);
              const deadline = Date.now() + 8000;
              let blocked:
                { query: string; wait_type: string | null; blockers: number[] } | undefined;
              while (Date.now() < deadline) {
                const state = await sql<{
                  query: string;
                  wait_type: string | null;
                  blockers: number[];
                }>`
                  select query, wait_event_type as wait_type, pg_blocking_pids(pid) as blockers
                  from pg_stat_activity where pid = ${secondPid}
                `.execute(db);
                blocked = state.rows[0];
                if (
                  blocked?.wait_type === "Lock" &&
                  blocked.blockers.includes(firstPid) &&
                  /^\s*update\s+"?book_isbn_write_guard"?\s+set\b/i.test(blocked.query)
                )
                  break;
                if (secondSettled)
                  throw new Error(
                    "The competing writer finished without observed ISBN guard contention"
                  );
                await pause(20);
              }
              expect(blocked?.wait_type).toBe("Lock");
              expect(blocked?.blockers).toContain(firstPid);
              expect(blocked?.query).toMatch(/^\s*update\s+"?book_isbn_write_guard"?\s+set\b/i);
              expect(secondSettled).toBe(false);
            } finally {
              release.resolve();
              // Keep both pinned connections until their transactions settle, including assertion failures.
              await Promise.all([firstOutcome, secondOutcome]);
            }
            expect(secondOutcome).toBeDefined();
            return { first: await firstOutcome, second: await secondOutcome! };
          })
        );
        expect(outcomes.first.status).toBe("fulfilled");
        if (winner === "intent admission") {
          expect(outcomes.second).toMatchObject({
            status: "rejected",
            reason: expect.objectContaining({ statusCode: 409 }),
          });
          expect(await intent(fixture.plan.id)).toMatchObject({
            status: "pending",
            payload: JSON.stringify(fixture.payload),
          });
          expect((await journal(fixture.plan.id)).plan.status).toBe("planned");
          expect(await getBookEditionIsbnMetadata(db, workId, editionId)).toEqual(current);
          expect(await db.selectFrom("book_edition_metadata_fields").selectAll().execute()).toEqual(
            []
          );
        } else {
          expect(outcomes.second).toMatchObject({
            status: "rejected",
            reason: expect.objectContaining({
              message: expect.stringMatching(/binding|ISBN|authority/i),
            }),
          });
          expect(await getBookEditionIsbnMetadata(db, workId, editionId)).toMatchObject({
            isbn: NEXT_ISBN,
            field: { locked: true, sourceProvider: "manual" },
          });
          expect(await db.selectFrom("book_import_fulfillments").selectAll().execute()).toEqual([]);
          expect(await db.selectFrom("import_plans").selectAll().execute()).toEqual([]);
          expect(await db.selectFrom("file_operations").selectAll().execute()).toEqual([]);
        }
        expect(await inventory()).toEqual(emptyInventory);
        expect(await identities()).toEqual(beforeIdentities);
        expect(await sourceContentSnapshot(source)).toEqual(sourceBefore);
        await expect(lstat(fixture.target)).rejects.toMatchObject({ code: "ENOENT" });
      }
    );

    it("rolls back staged asset, ownership, wanted state, audit and completion on final grant refusal", async () => {
      const monitoring = new BookMonitoringService(db);
      await monitoring.setTargets(workId, [{ format: "epub", editionId }]);
      const { plan, target } = await placed();
      const beforeIntent = await intent(plan.id),
        beforeJournal = await journal(plan.id);
      const beforeTargets = await monitoring.targetsFor(workId),
        beforeIdentities = await identities();
      const sourceBefore = await sourceContentSnapshot(source),
        targetBefore = await sourceContentSnapshot(target);
      let denied = false;
      const revokeFinalGrant = async (trx?: Db) => {
        if (trx) {
          expect(trx.isTransaction).toBe(true);
          const row = await trx
            .selectFrom("book_import_fulfillments")
            .select("status")
            .where("plan_id", "=", plan.id)
            .executeTakeFirstOrThrow();
          // Observe actual staged completion, rather than relying on an incidental callback count.
          if (row.status === "completed") {
            expect(
              await trx
                .selectFrom("events")
                .select("id")
                .where("type", "=", "books.import.fulfilled")
                .where("resource_ref", "=", `book-edition:${editionId}`)
                .execute()
            ).toHaveLength(1);
            expect(
              await trx
                .selectFrom("edition_format_assets")
                .select("edition_id")
                .where("edition_id", "=", editionId)
                .execute()
            ).toHaveLength(1);
            denied = true;
            return null;
          }
        }
        return authorize();
      };
      await expect(fulfillBookImport(db, plan.id, scope(), revokeFinalGrant)).rejects.toThrow();
      expect(denied).toBe(true);
      expect(await inventory()).toEqual(emptyInventory);
      expect(await intent(plan.id)).toEqual(beforeIntent);
      expect(await journal(plan.id)).toEqual(beforeJournal);
      expect(await monitoring.targetsFor(workId)).toEqual(beforeTargets);
      expect(await identities()).toEqual(beforeIdentities);
      expect(await sourceContentSnapshot(source)).toEqual(sourceBefore);
      expect(await sourceContentSnapshot(target)).toEqual(targetBefore);
      const result = await fulfillBookImport(db, plan.id, scope(), authorize);
      expect((await intent(plan.id)).file_asset_id).toBe(result.fileAssetId);
      expect((await inventory()).audit).toHaveLength(1);
    });
  }
);

describe.skipIf(!!process.env["TEST_POSTGRES_URL"])("PostgreSQL availability", () => {
  it.skip("pinned Book fulfillment PostgreSQL execution requires TEST_POSTGRES_URL", () => {});
});
