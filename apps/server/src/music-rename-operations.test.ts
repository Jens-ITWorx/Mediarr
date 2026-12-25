import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { JobEngine, type JobContext } from "@mediarr/jobs";
import type { LightMyRequestResponse } from "fastify";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { testDialects } from "@mediarr/database/testing";
import { FileAssetRepository, MusicRepository } from "@mediarr/domain";
import {
  statIdentity,
  isWithin,
  parseMusicRenameEvidence,
  readMusicRenameJournal,
  ImportExecutor,
} from "@mediarr/storage";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { RenameOperationsService } from "./services/renameOperations.js";
import { parseMusicRenameEvidence as parseStoredMusicRename } from "./services/musicRenameEvidence.js";
import { testWriteAuthorizer } from "@mediarr/storage/testing";

for (const dialect of await testDialects()) {
  async function withFixture(
    work: (fixture: {
      db: Awaited<ReturnType<typeof dialect.create>>["handle"]["db"];
      runtime: ReturnType<typeof createRuntime>;
      api: (
        method: "GET" | "POST",
        url: string,
        payload?: object
      ) => Promise<LightMyRequestResponse>;
      albumId: string;
      fileId: string;
      source: string;
      target: string;
      runJob: (work: (context: JobContext) => Promise<unknown>) => Promise<void>;
    }) => Promise<void>
  ) {
    const ctx = await dialect.create();
    const dir = mkdtempSync(path.join(tmpdir(), "mediarr-music-rename-ops-"));
    const root = path.join(dir, "music");
    mkdirSync(root);
    const source = path.join(root, "old.flac");
    writeFileSync(source, "synthetic Music rename only");
    const loaded = loadConfig({
      MEDIARR_ENV: "test",
      MEDIARR_DATA_DIR: dir,
      MEDIARR_LOG_LEVEL: "error",
    });
    const config = { ...loaded, mediaRoots: { ...loaded.mediaRoots, music: root } };
    const runtime = createRuntime(ctx.handle.db, { dataDir: dir, appConfig: config, pollMs: 20 });
    const app = await buildApp({
      config,
      dbHandle: ctx.handle,
      runtime,
      webDistDir: path.join(dir, "no-web"),
    });
    try {
      const setup = await app.inject({
        method: "POST",
        url: "/api/v1/auth/setup",
        payload: { username: "admin", password: "correct-horse-battery" },
      });
      const cookie = `mediarr_session=${setup.cookies.find((value) => value.name === "mediarr_session")!.value}`;
      const db = ctx.handle.db;
      const music = new MusicRepository(db);
      const artist = await music.createArtist({ name: "Rename Artist" });
      const album = await music.addAlbum(artist, {
        title: "Rename Album",
        tracks: [{ disc: 1, track: 1, title: "Verified Track" }],
      });
      const identity = await statIdentity(source);
      const file = await new FileAssetRepository(db).upsertByPath({ path: source, ...identity });
      await music.mapFileToTracks(file.id, album.trackIds);
      await db
        .insertInto("music_file_assignments")
        .values({
          file_asset_id: file.id,
          album_identity_id: album.albumId,
          edition_id: album.editionId,
          revision: "a".repeat(64),
          updated_at: nowIso(),
        })
        .execute();
      await runtime.ownership.ingestLibraryFile(file.id, source, identity);
      await work({
        db,
        runtime,
        albumId: album.albumId,
        fileId: file.id,
        source,
        target: path.join(root, "1-01 - Verified Track.flac"),
        runJob: async (handler) => {
          const worker = new JobEngine(db, { pollMs: 20, governor: runtime.governor });
          worker.registerHandler("library.rename", handler);
          const operation = await db
            .selectFrom("rename_operations")
            .select("plan_id")
            .executeTakeFirstOrThrow();
          const id = await worker.enqueue(
            "library.rename",
            { planId: operation.plan_id },
            {
              resourceRef: `album:${album.albumId}`,
              correlationId: operation.plan_id,
              maxAttempts: 1,
            }
          );
          await worker.start();
          try {
            // Allow a starved qualification host 30 s; the per-test limit stays the outer bound.
            for (let attempt = 0; attempt < 1_500; attempt++) {
              const job = await worker.get(id);
              if (["succeeded", "failed", "cancelled"].includes(job!.status)) {
                expect(job!.status, job!.error ?? undefined).toBe("succeeded");
                return;
              }
              await new Promise((resolve) => setTimeout(resolve, 20));
            }
            throw new Error("Fixture worker did not finish");
          } finally {
            await worker.stop();
          }
        },
        api: (method, url, payload) =>
          app.inject({
            method,
            url: `/api/v1${url}`,
            headers: { cookie },
            ...(payload ? { payload } : {}),
          }),
      });
    } finally {
      await runtime.stop();
      await app.close();
      await ctx.cleanup();
      if (!isWithin(tmpdir(), dir) || !path.basename(dir).startsWith("mediarr-music-rename-ops-"))
        throw new Error("Unsafe fixture cleanup");
      rmSync(dir, { recursive: true, force: true });
    }
  }

  describe(`reviewed Music filename correction [${dialect.name}]`, () => {
    it("dispatches strict rendition history without adopting it into legacy History", async () => {
      await withFixture(async ({ db, runtime, albumId, fileId }) => {
        const service = new RenameOperationsService(db, runtime);
        const evidence = await service.evidence.review(`album:${albumId}`, fileId);
        const original = JSON.parse(evidence.bindings);
        const representationId = randomUUID();
        const bindings = {
          ...original,
          kind: "music-rendition",
          version: 2,
          ownership: { ...original.ownership, representationId, anchor: null },
          root: { ...original.root, id: randomUUID() },
          receiptChain: {
            version: 2,
            importPlanId: "historical-import",
            importDigest: "a".repeat(64),
            predecessorPlanId: null,
            predecessorDigest: null,
            chainDigest: "b".repeat(64),
          },
        };
        const rendition = { ...evidence, bindings: JSON.stringify(bindings) };
        expect(parseStoredMusicRename(JSON.stringify(rendition))).toEqual(rendition);
        expect(() =>
          parseStoredMusicRename(
            JSON.stringify({
              ...rendition,
              bindings: JSON.stringify({ ...bindings, kind: "music" }),
            })
          )
        ).toThrow();
        const unicode = JSON.parse(evidence.bindings);
        unicode.album.title = "\u754c".repeat(1000);
        unicode.artist.name = "\u754c".repeat(1000);
        unicode.track.title = "\u754c".repeat(1000);
        unicode.root.excludedPaths = ["/" + "\u754c".repeat(4000), "/" + "\u754c".repeat(4000)];
        const legacyUnicode = { ...evidence, bindings: JSON.stringify(unicode) };
        expect(legacyUnicode.bindings.length).toBeLessThan(32_000);
        expect(Buffer.byteLength(legacyUnicode.bindings)).toBeGreaterThan(32_000);
        expect(parseStoredMusicRename(JSON.stringify(legacyUnicode))).toEqual(legacyUnicode);
        const now = nowIso();
        await new ImportExecutor(db, { authorizeWrite: testWriteAuthorizer() }).createPlan(
          rendition.plan
        );
        await db
          .insertInto("rename_operations")
          .values({
            plan_id: rendition.plan.id,
            resource_ref: rendition.resourceRef,
            file_asset_id: fileId,
            active_file_asset_id: null,
            status: "completed",
            actor_id: null,
            payload: JSON.stringify(rendition),
            error: null,
            created_at: now,
            updated_at: now,
          })
          .execute();
        expect(await service.list(`album:${albumId}`)).toEqual({ operations: [] });
        const legacyPlan = {
          ...evidence.plan,
          id: `rename-${"f".repeat(64)}`,
          correlationId: `rename-${"f".repeat(64)}`,
        };
        const legacy = { ...evidence, token: "f".repeat(64), plan: legacyPlan };
        await new ImportExecutor(db, { authorizeWrite: testWriteAuthorizer() }).createPlan(
          legacyPlan
        );
        await db
          .insertInto("rename_operations")
          .values({
            plan_id: legacyPlan.id,
            resource_ref: evidence.resourceRef,
            file_asset_id: fileId,
            active_file_asset_id: null,
            status: "completed",
            actor_id: null,
            payload: JSON.stringify(legacy),
            error: null,
            created_at: "2020-01-01T00:00:00.000Z",
            updated_at: now,
          })
          .execute();
        for (let index = 0; index < 100; index++) {
          const token = index.toString(16).padStart(64, "0");
          const plan = {
            ...rendition.plan,
            id: `rename-${token}`,
            correlationId: `rename-${token}`,
          };
          const newer = { ...rendition, plan, token };
          await new ImportExecutor(db, { authorizeWrite: testWriteAuthorizer() }).createPlan(plan);
          await db
            .insertInto("rename_operations")
            .values({
              plan_id: plan.id,
              resource_ref: newer.resourceRef,
              file_asset_id: fileId,
              active_file_asset_id: null,
              status: "completed",
              actor_id: null,
              payload: JSON.stringify(newer),
              error: null,
              created_at: now,
              updated_at: now,
            })
            .execute();
        }
        expect(
          (await service.list(`album:${albumId}`)).operations.map((row) => row.planId)
        ).toEqual([legacyPlan.id]);
        const target = {
          albumIdentityId: albumId,
          editionId: original.ownership.editionId,
          representationId,
          trackId: original.ownership.trackId,
          fileAssetId: fileId,
        };
        expect((await service.listRendition(target)).operations).toHaveLength(100);
        expect(
          (await service.listRendition({ ...target, representationId: randomUUID() })).operations
        ).toEqual([]);
      });
    });
    for (const crash of [false, true])
      it.skipIf(process.platform !== "linux")(
        `organizes into reviewed folders with retained source neighbors and receipt recovery (crash=${crash})`,
        async () => {
          await withFixture(async ({ db, runtime, albumId, fileId, source, runJob }) => {
            const actor = await db.selectFrom("users").select("id").executeTakeFirstOrThrow();
            const retained = path.join(path.dirname(source), "cover.jpg");
            writeFileSync(retained, "synthetic retained artwork");
            const originalIdentity = await statIdentity(source);
            const service = new RenameOperationsService(
              db,
              runtime,
              crash
                ? {
                    afterJournal: async () => {
                      throw new Error("synthetic folder journal crash");
                    },
                  }
                : {}
            );
            const ref = `album:${albumId}`;
            const evidence = await service.evidence.review(ref, fileId, true);
            const target = evidence.row.proposedPath!;
            expect(path.dirname(target)).not.toBe(path.dirname(source));
            expect(existsSync(path.dirname(target))).toBe(false);
            const planId = await service.prepare(ref, fileId, evidence.token, actor.id, true);
            await expect(service.prepare(ref, fileId, evidence.token, actor.id)).rejects.toThrow();
            await runJob(async (context) => {
              expect((await service.execute(planId, false, context)).status).toBe(
                crash ? "metadata_pending" : "completed"
              );
            });
            expect(existsSync(source)).toBe(false);
            expect(readFileSync(target, "utf8")).toBe("synthetic Music rename only");
            expect(await statIdentity(target)).toEqual(originalIdentity);
            expect(readFileSync(retained, "utf8")).toBe("synthetic retained artwork");
            const journal = await db
              .selectFrom("file_operations")
              .selectAll()
              .where("plan_id", "=", planId)
              .execute();
            if (crash)
              await db
                .insertInto("app_settings")
                .values({
                  key: "naming.albumFolder",
                  value: "Later - {Album}",
                  updated_at: nowIso(),
                })
                .execute();
            expect(await service.recover(planId)).toEqual({ planId, status: "completed" });
            expect(await service.recover(planId)).toEqual({ planId, status: "completed" });
            expect(
              await db
                .selectFrom("file_operations")
                .selectAll()
                .where("plan_id", "=", planId)
                .execute()
            ).toEqual(journal);
            expect(
              (
                await db
                  .selectFrom("file_assets")
                  .select("path")
                  .where("id", "=", fileId)
                  .executeTakeFirstOrThrow()
              ).path
            ).toBe(target);
          });
        }
      );
    it("admits an exact native in-progress receipt through guarded completion but not as completed proof", async () => {
      await withFixture(async ({ db, runtime, albumId, fileId, source, target, runJob }) => {
        const actor = await db.selectFrom("users").select("id").executeTakeFirstOrThrow();
        const ref = `album:${albumId}`,
          reviewed = await runtime.renameOperations.evidence.review(ref, fileId);
        const planId = await runtime.renameOperations.prepare(
          ref,
          fileId,
          reviewed.token,
          actor.id
        );
        await runJob(async (ctx) => {
          expect((await runtime.renameOperations.execute(planId, false, ctx)).status).toBe(
            "completed"
          );
        });
        expect(existsSync(source)).toBe(false);
        expect(existsSync(target)).toBe(true);
        const operation = await db
          .selectFrom("rename_operations")
          .select("payload")
          .where("plan_id", "=", planId)
          .executeTakeFirstOrThrow();
        const evidence = parseMusicRenameEvidence(operation.payload);
        expect(
          (await readMusicRenameJournal(db, evidence, true)).every((step) => step.state === "done")
        ).toBe(true);
        const place = await db
          .selectFrom("file_operations")
          .selectAll()
          .where("plan_id", "=", planId)
          .where("kind", "=", "place")
          .executeTakeFirstOrThrow();
        await db
          .updateTable("import_plans")
          .set({ status: "executing" })
          .where("id", "=", planId)
          .execute();
        await db
          .updateTable("file_operations")
          .set({ state: "in_progress" })
          .where("id", "=", place.id)
          .execute();
        const pending = await readMusicRenameJournal(db, evidence);
        expect(pending.find((step) => step.kind === "place")?.targetReceipt).toBeTruthy();
        await expect(readMusicRenameJournal(db, evidence, true)).rejects.toThrow();
        const corrupt = JSON.parse(place.expected);
        corrupt.targetReceipt.inode = "999999";
        await db
          .updateTable("file_operations")
          .set({ expected: JSON.stringify(corrupt) })
          .where("id", "=", place.id)
          .execute();
        await expect(readMusicRenameJournal(db, evidence)).rejects.toThrow();
      });
    });
    it("refuses an unrelated live job even when its execution lease is current", async () => {
      await withFixture(async ({ db, runtime, albumId, fileId, source, target, runJob }) => {
        const ref = `album:${albumId}`;
        const actor = await db.selectFrom("users").select("id").executeTakeFirstOrThrow();
        const evidence = await runtime.renameOperations.evidence.review(ref, fileId);
        const planId = await runtime.renameOperations.prepare(
          ref,
          fileId,
          evidence.token,
          actor.id
        );
        await runJob(async (ctx) => {
          await db
            .updateTable("jobs")
            .set({ resource_ref: `album:${actor.id}` })
            .where("id", "=", ctx.jobId)
            .execute();
          await expect(runtime.renameOperations.execute(planId, false, ctx)).rejects.toMatchObject({
            statusCode: 409,
          });
          expect(existsSync(source)).toBe(true);
          expect(existsSync(target)).toBe(false);
        });
      });
    });
    it("rejects Music physical resume before registering another job", async () => {
      await withFixture(async ({ db, runtime, api, albumId, fileId }) => {
        const ref = `album:${albumId}`;
        const evidence = await runtime.renameOperations.evidence.review(ref, fileId);
        const actor = await db.selectFrom("users").select("id").executeTakeFirstOrThrow();
        const planId = await runtime.renameOperations.prepare(
          ref,
          fileId,
          evidence.token,
          actor.id
        );
        const before = await db.selectFrom("jobs").selectAll().execute();
        expect((await api("POST", "/library/rename-resume", { planId })).statusCode).toBe(409);
        expect(await db.selectFrom("jobs").selectAll().execute()).toEqual(before);
      });
    });

    for (const field of ["payload", "status"] as const)
      it(`rejects corrupt stored Music ${field} without hydrating oversized proof`, async () => {
        await withFixture(async ({ db, runtime, albumId, fileId, source, target }) => {
          const ref = `album:${albumId}`;
          const evidence = await runtime.renameOperations.evidence.review(ref, fileId);
          const actor = await db.selectFrom("users").select("id").executeTakeFirstOrThrow();
          const planId = await runtime.renameOperations.prepare(
            ref,
            fileId,
            evidence.token,
            actor.id
          );
          const huge = "untrusted-proof".repeat(100_000);
          await db
            .updateTable("rename_operations")
            .set(field === "payload" ? { payload: huge } : { status: huge as "planned" })
            .where("plan_id", "=", planId)
            .execute();
          const hydrated: unknown[] = [];
          const boundedDb = db.withPlugin({
            transformQuery: ({ node }) => node,
            transformResult: async ({ result }) => {
              hydrated.push(...result.rows);
              return result;
            },
          });
          const service = new RenameOperationsService(boundedDb, runtime);
          await expect(service.resource(planId)).rejects.toMatchObject({ statusCode: 409 });
          expect(JSON.stringify(hydrated).includes(huge)).toBe(false);
          expect(existsSync(source)).toBe(true);
          expect(existsSync(target)).toBe(false);
        });
      });

    for (const fence of ["role", "observe", "lease", "cue"] as const)
      it(`refuses late ${fence} at the real worker's pre-move boundary`, async () => {
        await withFixture(async ({ db, runtime, albumId, fileId, source, target, runJob }) => {
          const ref = `album:${albumId}`;
          const actor = await db.selectFrom("users").select("id").executeTakeFirstOrThrow();
          let context: JobContext;
          const service = new RenameOperationsService(db, runtime, {
            beforeMoveRename: async () => {
              if (fence === "role") await db.updateTable("users").set({ role: "user" }).execute();
              if (fence === "observe") await runtime.mode.setObserve(true);
              if (fence === "lease")
                await db
                  .updateTable("jobs")
                  .set({ lease_expires_at: "2000-01-01T00:00:00.000Z" })
                  .where("id", "=", context.jobId)
                  .execute();
              if (fence === "cue")
                writeFileSync(path.join(path.dirname(source), "album.cue"), "synthetic late cue");
            },
          });
          const evidence = await service.evidence.review(ref, fileId);
          const planId = await service.prepare(ref, fileId, evidence.token, actor.id);
          let settled = false;
          await runJob(async (ctx) => {
            context = ctx;
            try {
              await service.execute(planId, false, ctx);
            } catch {
              /* A retired worker cannot record another phase. */
            }
            expect(existsSync(source)).toBe(true);
            expect(existsSync(target)).toBe(false);
            expect(
              (
                await db
                  .selectFrom("file_assets")
                  .select("path")
                  .where("id", "=", fileId)
                  .executeTakeFirstOrThrow()
              ).path
            ).toBe(source);
            expect(
              await db
                .selectFrom("events")
                .select("id")
                .where("type", "=", "library.renamed")
                .execute()
            ).toEqual([]);
            settled = true;
            if (fence === "lease")
              await db
                .updateTable("jobs")
                .set({ lease_expires_at: new Date(Date.now() + 60_000).toISOString() })
                .where("id", "=", ctx.jobId)
                .execute();
          });
          expect(settled).toBe(true);
        });
      });

    for (const corrupt of ["plan", "expected", "target", "status", "kind", "state"] as const)
      it(`holds corrupt Music journal ${corrupt} before any physical effect or oversized hydration`, async () => {
        await withFixture(async ({ db, runtime, albumId, fileId, source, target, runJob }) => {
          const ref = `album:${albumId}`;
          const actor = await db.selectFrom("users").select("id").executeTakeFirstOrThrow();
          const evidence = await runtime.renameOperations.evidence.review(ref, fileId);
          const planId = await runtime.renameOperations.prepare(
            ref,
            fileId,
            evidence.token,
            actor.id
          );
          // The indexed status must fit PostgreSQL's physical index entry limit
          // while still greatly exceeding the service's bounded projection.
          const huge =
            corrupt === "status" ? "x".repeat(100_000) : "untrusted-journal".repeat(100_000);
          const unreviewed = path.join(path.dirname(source), "not-reviewed.flac");
          if (corrupt === "plan")
            await db
              .updateTable("import_plans")
              .set({ plan: huge })
              .where("id", "=", planId)
              .execute();
          if (corrupt === "expected")
            await db
              .updateTable("file_operations")
              .set({ expected: huge })
              .where("plan_id", "=", planId)
              .where("kind", "=", "place")
              .execute();
          if (corrupt === "target")
            await db
              .updateTable("file_operations")
              .set({ target_path: unreviewed })
              .where("plan_id", "=", planId)
              .where("kind", "=", "place")
              .execute();
          if (corrupt === "status")
            await db
              .updateTable("import_plans")
              .set({ status: huge as "completed" })
              .where("id", "=", planId)
              .execute();
          if (corrupt === "kind")
            await db
              .updateTable("file_operations")
              .set({ kind: huge as "place" })
              .where("plan_id", "=", planId)
              .where("kind", "=", "place")
              .execute();
          if (corrupt === "state")
            await db
              .updateTable("file_operations")
              .set({ state: huge as "pending" })
              .where("plan_id", "=", planId)
              .where("kind", "=", "place")
              .execute();
          const hydrated: unknown[] = [];
          const boundedDb = db.withPlugin({
            transformQuery: ({ node }) => node,
            transformResult: async ({ result }) => {
              hydrated.push(...result.rows);
              return result;
            },
          });
          const service = new RenameOperationsService(boundedDb, runtime);
          await runJob(async (ctx) => {
            try {
              await service.execute(planId, false, ctx);
            } catch {
              /* Corrupt proof stays held. */
            }
            expect(existsSync(source)).toBe(true);
            expect(existsSync(target)).toBe(false);
            expect(existsSync(unreviewed)).toBe(false);
            expect(JSON.stringify(hydrated).includes(huge)).toBe(false);
          });
        });
      });

    it("recovers a journal-complete crash without moving bytes again after display drift", async () => {
      await withFixture(async ({ db, runtime, albumId, fileId, source, target, runJob }) => {
        const ref = `album:${albumId}`;
        const actor = await db.selectFrom("users").select("id").executeTakeFirstOrThrow();
        const service = new RenameOperationsService(db, runtime, {
          afterJournal: async () => {
            throw new Error("synthetic crash after journal");
          },
        });
        const evidence = await service.evidence.review(ref, fileId);
        const planId = await service.prepare(ref, fileId, evidence.token, actor.id);
        const before = await db.selectFrom("track_file_mappings").selectAll().execute();
        await runJob(async (ctx) => {
          expect(await service.execute(planId, false, ctx)).toEqual({
            planId,
            status: "metadata_pending",
          });
        });
        expect(existsSync(source)).toBe(false);
        const identity = await statIdentity(target);
        const journal = await db
          .selectFrom("file_operations")
          .selectAll()
          .where("plan_id", "=", planId)
          .execute();
        await db.updateTable("tracks").set({ title: "Later display title" }).execute();
        await db.updateTable("album_groups").set({ title: "Later album title" }).execute();
        await db.updateTable("users").set({ role: "user" }).execute();
        await expect(service.recover(planId)).rejects.toMatchObject({ statusCode: 403 });
        expect(
          (
            await db
              .selectFrom("file_assets")
              .select("path")
              .where("id", "=", fileId)
              .executeTakeFirstOrThrow()
          ).path
        ).toBe(source);
        await db.updateTable("users").set({ role: "admin" }).execute();
        expect(await service.recover(planId)).toEqual({ planId, status: "completed" });
        expect(await service.recover(planId)).toEqual({ planId, status: "completed" });
        expect(await statIdentity(target)).toEqual(identity);
        expect(
          await db.selectFrom("file_operations").selectAll().where("plan_id", "=", planId).execute()
        ).toEqual(journal);
        expect(await db.selectFrom("track_file_mappings").selectAll().execute()).toEqual(before);
        expect(
          await db.selectFrom("events").select("id").where("type", "=", "library.renamed").execute()
        ).toHaveLength(1);
      });
    });

    it.each(["journal", "operation"] as const)(
      "rolls back metadata recovery if the completed %s retires during admission",
      async (retired) => {
        await withFixture(async ({ db, runtime, albumId, fileId, source, target, runJob }) => {
          const ref = `album:${albumId}`;
          const actor = await db.selectFrom("users").select("id").executeTakeFirstOrThrow();
          const service = new RenameOperationsService(db, runtime, {
            afterJournal: async () => {
              throw new Error("synthetic journal-complete crash");
            },
          });
          const evidence = await service.evidence.review(ref, fileId);
          const planId = await service.prepare(ref, fileId, evidence.token, actor.id);
          await runJob(async (ctx) => {
            await service.execute(planId, false, ctx);
          });
          const original = runtime.authorizeDatabaseMutation;
          let armed = true;
          runtime.authorizeDatabaseMutation = async (transaction, operation) => {
            const grant = await original(transaction, operation);
            if (armed && transaction.isTransaction) {
              armed = false;
              if (retired === "journal")
                await transaction
                  .updateTable("import_plans")
                  .set({ status: "failed" })
                  .where("id", "=", planId)
                  .execute();
              else
                await transaction
                  .updateTable("rename_operations")
                  .set({ status: "cancelled" })
                  .where("plan_id", "=", planId)
                  .execute();
            }
            return grant;
          };
          await expect(service.recover(planId)).rejects.toMatchObject({ statusCode: 409 });
          expect(
            (
              await db
                .selectFrom("file_assets")
                .select("path")
                .where("id", "=", fileId)
                .executeTakeFirstOrThrow()
            ).path
          ).toBe(source);
          expect(
            await db
              .selectFrom("events")
              .select("id")
              .where("type", "=", "library.renamed")
              .execute()
          ).toEqual([]);
          expect(readFileSync(target, "utf8")).toBe("synthetic Music rename only");
          expect(await service.recover(planId)).toEqual({ planId, status: "completed" });
        });
      }
    );
    it("renames one verified track through the real job while preserving canonical and historical state", async () => {
      await withFixture(async ({ db, runtime, api, albumId, fileId, source, target }) => {
        const ref = `album:${albumId}`;
        const before = {
          mappings: await db.selectFrom("track_file_mappings").selectAll().execute(),
          anchors: await db.selectFrom("music_file_assignments").selectAll().execute(),
          aliases: await db.selectFrom("external_aliases").selectAll().execute(),
          tracks: await db.selectFrom("tracks").selectAll().execute(),
          imports: await db.selectFrom("music_import_fulfillments").selectAll().execute(),
        };
        const object = await statIdentity(source);
        const preview = await api(
          "GET",
          `/library/rename-preview?resourceRef=${encodeURIComponent(ref)}`
        );
        expect(preview.statusCode, preview.body).toBe(200);
        expect(preview.json().rows[0].status).toBe("ready");
        expect(existsSync(source)).toBe(true);
        expect(existsSync(target)).toBe(false);
        const review = await api(
          "GET",
          `/library/rename-review?resourceRef=${encodeURIComponent(ref)}&fileAssetId=${fileId}`
        );
        expect(review.statusCode, review.body).toBe(200);
        const applied = await api("POST", "/library/rename-apply", {
          resourceRef: ref,
          fileAssetId: fileId,
          token: review.json().token,
        });
        expect(applied.statusCode, applied.body).toBe(202);
        await runtime.engine.start();
        const { jobId, planId } = applied.json();
        let terminal = await runtime.engine.get(jobId);
        for (
          let attempt = 0;
          attempt < 300 && !["succeeded", "failed", "cancelled"].includes(terminal!.status);
          attempt++
        ) {
          await new Promise((resolve) => setTimeout(resolve, 20));
          terminal = await runtime.engine.get(jobId);
        }
        expect(terminal?.status, terminal?.error ?? undefined).toBe("succeeded");
        expect(
          await db
            .selectFrom("rename_operations")
            .select("status")
            .where("plan_id", "=", planId)
            .executeTakeFirstOrThrow()
        ).toEqual({ status: "completed" });
        expect(existsSync(source)).toBe(false);
        expect(readFileSync(target, "utf8")).toBe("synthetic Music rename only");
        const moved = await statIdentity(target);
        expect([moved.deviceId, moved.inode, moved.sizeBytes]).toEqual([
          object.deviceId,
          object.inode,
          object.sizeBytes,
        ]);
        expect(
          (
            await db
              .selectFrom("file_assets")
              .select("path")
              .where("id", "=", fileId)
              .executeTakeFirstOrThrow()
          ).path
        ).toBe(target);
        expect(await db.selectFrom("track_file_mappings").selectAll().execute()).toEqual(
          before.mappings
        );
        expect(await db.selectFrom("music_file_assignments").selectAll().execute()).toEqual(
          before.anchors
        );
        expect(await db.selectFrom("external_aliases").selectAll().execute()).toEqual(
          before.aliases
        );
        expect(await db.selectFrom("tracks").selectAll().execute()).toEqual(before.tracks);
        expect(await db.selectFrom("music_import_fulfillments").selectAll().execute()).toEqual(
          before.imports
        );
        expect(
          await db
            .selectFrom("events")
            .select("id")
            .where("type", "=", "library.renamed")
            .where("resource_ref", "=", ref)
            .execute()
        ).toHaveLength(1);
        expect(await runtime.renameOperations.recover(planId)).toEqual({
          planId,
          status: "completed",
        });
        expect(
          await db
            .selectFrom("events")
            .select("id")
            .where("type", "=", "library.renamed")
            .where("resource_ref", "=", ref)
            .execute()
        ).toHaveLength(1);
      });
    });

    for (const fence of ["role", "observe", "track"] as const)
      it(`refuses ${fence} drift after review without a plan or physical effect`, async () => {
        await withFixture(async ({ db, runtime, api, albumId, fileId, source, target }) => {
          const resourceRef = `album:${albumId}`;
          const review = await api(
            "GET",
            `/library/rename-review?resourceRef=${encodeURIComponent(resourceRef)}&fileAssetId=${fileId}`
          );
          expect(review.statusCode, review.body).toBe(200);
          if (fence === "role") await db.updateTable("users").set({ role: "user" }).execute();
          else if (fence === "observe") await runtime.mode.setObserve(true);
          else await db.updateTable("tracks").set({ title: "Changed after review" }).execute();
          const response = await api("POST", "/library/rename-apply", {
            resourceRef,
            fileAssetId: fileId,
            token: review.json().token,
          });
          expect(response.statusCode, response.body).toBe(
            fence === "role" ? 403 : fence === "observe" ? 503 : 409
          );
          expect(existsSync(source)).toBe(true);
          expect(existsSync(target)).toBe(false);
          expect(await db.selectFrom("rename_operations").select("plan_id").execute()).toEqual([]);
          expect(await db.selectFrom("import_plans").select("id").execute()).toEqual([]);
          expect(await db.selectFrom("file_operations").select("id").execute()).toEqual([]);
        });
      });
  });
}
