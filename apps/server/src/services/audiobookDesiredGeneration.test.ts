import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { testDialects } from "@mediarr/database/testing";
import { nowIso } from "@mediarr/database";
import { loadConfig } from "@mediarr/config";
import {
  AudiobookImport,
  AudiobookRepository,
  readAudiobookDesiredAssignment,
  saveAudiobookDesiredAssignment,
  parseGeneratedFulfillment,
} from "@mediarr/audiobooks";
import { mintTestCapability } from "@mediarr/effects/testing";
import { testWriteAuthorizer } from "@mediarr/storage/testing";
import { ensureDefaultPolicies } from "./policy.js";
import { createRuntime } from "./runtime.js";
import { AudiobookDesiredGenerationService } from "./audiobookDesiredGeneration.js";
import { buildApp } from "../app.js";

for (const dialect of await testDialects()) {
  for (const scenario of ["success", "payload", "root", "source", "late-observe"] as const) {
    it(`${dialect.name} desired M4B worker ${scenario} retains originals`, async () => {
      const ctx = await dialect.create();
      const db = ctx.handle.db;
      const parent = await realpath(tmpdir());
      const dir = await mkdtemp(path.join(parent, "mediarr-desired-generation-"));
      let ffmpegCalls = 0;
      let app: FastifyInstance | undefined;
      let duringGeneration: (() => Promise<void>) | undefined;
      const probe = async (file: string) => {
        const generated = file.endsWith(".m4b");
        return JSON.stringify({
          format: {
            format_name: generated ? "mov,mp4,m4a" : "aac",
            duration: "60",
            bit_rate: "128000",
            tags: generated
              ? {
                  title: "Reviewed Generation Work",
                  album: "Reviewed Generation Work",
                  artist: "Reviewed Generation Author",
                  album_artist: "Reviewed Generation Author",
                }
              : { track: "1", disc: "1" },
          },
          streams: [
            { codec_type: "audio", codec_name: "aac", duration: "60", channels: 2, tags: {} },
          ],
          chapters: [],
        });
      };
      const runtime = createRuntime(db, {
        dataDir: dir,
        pollMs: 20,
        appConfig: loadConfig({
          MEDIARR_ENV: "test",
          MEDIARR_DATA_DIR: dir,
          MEDIARR_DB_DRIVER: dialect.name,
          ...(dialect.name === "postgres"
            ? { MEDIARR_DB_POSTGRES_URL: process.env.TEST_POSTGRES_URL! }
            : {}),
        }),
        audiobookProbeRunner: probe,
        audiobookFfmpeg: async (args) => {
          ffmpegCalls++;
          if (args.includes("-version"))
            return { code: 0, stdout: "ffmpeg version 7.1 synthetic-runtime-fixture", stderr: "" };
          if (!args.includes("-xerror")) {
            await duringGeneration?.();
            await writeFile(args.at(-1)!, "synthetic generated AAC fixture");
          }
          return { code: 0, stdout: "", stderr: "" };
        },
      });
      try {
        await runtime.engine.stop();
        const root = runtime.audiobookImports.libraryRoot;
        await mkdir(root, { recursive: true });
        const target = path.join(root, "Desired");
        await mkdir(target);
        await ensureDefaultPolicies(db);
        await db
          .updateTable("quality_profiles")
          .set({
            audio_policy: JSON.stringify({
              version: 1,
              target: { version: 1, tier: "lossy", codec: "aac" },
            }),
          })
          .execute();
        await db
          .insertInto("app_settings")
          .values({ key: "runtime.denyAllSideEffects", value: "0", updated_at: nowIso() })
          .onConflict((c) => c.column("key").doUpdateSet({ value: "0" }))
          .execute();
        const repo = new AudiobookRepository(db);
        const author = await repo.findOrCreateAuthor({ name: "Reviewed Generation Author" });
        const work = await repo.findOrCreateWork(author, { title: "Reviewed Generation Work" });
        const edition = await repo.createEdition({ workIdentityId: work });
        const file = path.join(dir, "Track1.aac");
        await writeFile(file, "synthetic retained original bytes");
        const imported = await new AudiobookImport(db, {
          libraryRoot: root,
          importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
          authorizeWrite: testWriteAuthorizer(),
          authorizeMutate: async () => mintTestCapability("DB_MUTATE"),
          probeRunner: probe,
        }).importRepresentation(edition, { sourceFiles: [{ path: file }] });
        expect(imported.status, imported.reason ?? "").toBe("imported");
        const representation = imported.representationId!;
        const actor = { userId: randomUUID(), sessionFingerprint: "a".repeat(64) };
        const service = new AudiobookDesiredGenerationService(db, runtime);
        const input = {
          editionId: edition,
          representationId: representation,
          bitrate: "128k" as const,
        };
        expect(await service.review(input, actor, async () => {})).toEqual({
          version: 1,
          mode: "legacy",
          editionId: edition,
          representationId: representation,
        });
        const rootId = randomUUID();
        await db
          .insertInto("root_folders")
          .values({
            id: rootId,
            domain: "audiobook",
            label: "Desired generation",
            path: target,
            created_at: nowIso(),
          })
          .execute();
        const before = await readAudiobookDesiredAssignment(db, edition);
        await saveAudiobookDesiredAssignment(
          db,
          edition,
          {
            expectedRevision: before.revision,
            assignment: {
              ...before.assignment,
              rootFolderId: rootId,
              audioTarget: { version: 1, tier: "lossy", codec: "aac" },
            },
          },
          async () => {}
        );
        const material = await db
          .selectFrom("audiobook_editions")
          .selectAll()
          .where("identity_id", "=", edition)
          .executeTakeFirstOrThrow();
        const parts = await db
          .selectFrom("audiobook_parts")
          .innerJoin("file_assets", "file_assets.id", "audiobook_parts.file_asset_id")
          .select("file_assets.path")
          .where("audiobook_parts.representation_id", "=", representation)
          .execute();
        const bytes = await readFile(parts[0]!.path);
        const first = await service.review(input, actor, async () => {});
        expect(first).toMatchObject({
          version: 1,
          mode: "desired",
          libraryRoot: target,
          bitrate: "128k",
          canGenerate: true,
          reason: null,
        });
        if (first.mode !== "desired") throw new Error("Desired review missing");
        const second = await service.review(input, actor, async () => {});
        expect(second.mode === "desired" && second.reviewRevision).toBe(first.reviewRevision);
        expect(first.sourceRevision).toMatch(/^[a-f0-9]{64}$/);
        expect(await db.selectFrom("jobs").selectAll().execute()).toEqual([]);
        expect(await db.selectFrom("recycle_items").selectAll().execute()).toEqual([]);
        expect(
          await db
            .selectFrom("audiobook_editions")
            .selectAll()
            .where("identity_id", "=", edition)
            .executeTakeFirstOrThrow()
        ).toEqual(material);
        expect(await readFile(parts[0]!.path)).toEqual(bytes);
        await db
          .updateTable("app_settings")
          .set({ value: "1" })
          .where("key", "=", "runtime.denyAllSideEffects")
          .execute();
        expect(await service.review(input, actor, async () => {})).toMatchObject({
          mode: "desired",
          canGenerate: false,
        });
        await db
          .updateTable("app_settings")
          .set({ value: "0" })
          .where("key", "=", "runtime.denyAllSideEffects")
          .execute();
        const confirmation = {
          bitrate: "128k" as const,
          expectedReviewRevision: first.reviewRevision,
          reviewToken: first.reviewToken,
          expiresAt: first.expiresAt,
        };
        await expect(
          service.enqueue(
            input,
            { ...actor, sessionFingerprint: "b".repeat(64) },
            confirmation,
            async () => {},
            async () => {}
          )
        ).rejects.toMatchObject({ statusCode: 409 });
        expect(await db.selectFrom("jobs").selectAll().execute()).toEqual([]);
        for (const [kind, phase] of [
          ["root", 1],
          ["observe", 1],
          ["policy", 2],
          ["own-job", 2],
          ["other-job", 3],
          ["audit", 3],
        ] as const) {
          let grants = 0;
          await expect(
            service.enqueue(
              input,
              actor,
              confirmation,
              async () => {},
              async (trx) => {
                if (++grants !== phase) return;
                if (kind === "root")
                  await trx
                    .updateTable("root_folders")
                    .set({ label: "Changed after review" })
                    .where("id", "=", rootId)
                    .execute();
                if (kind === "observe")
                  await trx
                    .updateTable("app_settings")
                    .set({ value: "1" })
                    .where("key", "=", "runtime.denyAllSideEffects")
                    .execute();
                if (kind === "policy")
                  await trx
                    .updateTable("quality_profiles")
                    .set({
                      audio_policy: JSON.stringify({
                        version: 1,
                        target: { version: 1, tier: "lossy", codec: "aac" },
                        sizeBytes: { max: 999999 },
                      }),
                    })
                    .execute();
                if (kind === "own-job") {
                  const own = await trx
                    .selectFrom("jobs")
                    .select(["id", "payload"])
                    .where("type", "=", "audiobooks.m4b")
                    .executeTakeFirstOrThrow();
                  await trx
                    .updateTable("jobs")
                    .set({
                      payload: JSON.stringify({ ...JSON.parse(own.payload), recycleSources: true }),
                    })
                    .where("id", "=", own.id)
                    .execute();
                }
                if (kind === "other-job")
                  await runtime.engine.enqueueInTransaction(
                    trx,
                    "audiobooks.m4b",
                    { editionId: edition, representationId: representation, recycleSources: false },
                    { resourceRef: `audiobook-edition:${edition}` }
                  );
                if (kind === "audit")
                  await trx
                    .updateTable("events")
                    .set({ payload: "changed after audit" })
                    .where("type", "=", "audiobook.desired-generation.queued")
                    .execute();
              }
            ),
            kind
          ).rejects.toMatchObject({ statusCode: 409 });
          expect(grants, `${kind} reached its real grant`).toBe(phase);
          expect(await db.selectFrom("jobs").selectAll().execute(), kind).toEqual([]);
          expect(
            await db
              .selectFrom("events")
              .select("id")
              .where("type", "=", "audiobook.desired-generation.queued")
              .execute(),
            kind
          ).toEqual([]);
        }
        const awaitJob = async (id: string) => {
          await runtime.engine.start();
          await vi.waitFor(
            async () => {
              expect(["succeeded", "failed", "cancelled"]).toContain(
                (await runtime.engine.get(id))?.status
              );
            },
            { timeout: 20_000, interval: 50 }
          );
          await runtime.engine.stop();
          return runtime.engine.get(id);
        };
        // Each job is actually leased by the existing engine; no fake assertActive context.
        if (scenario !== "success") {
          const review = await service.review(input, actor, async () => {});
          if (review.mode !== "desired") throw new Error("Desired review missing");
          const admission = await service.enqueue(
            input,
            actor,
            {
              bitrate: "128k",
              expectedReviewRevision: review.reviewRevision,
              reviewToken: review.reviewToken,
              expiresAt: review.expiresAt,
            },
            async () => {},
            async () => {}
          );
          if (scenario === "payload") {
            const row = await db
              .selectFrom("jobs")
              .select("payload")
              .where("id", "=", admission.jobId)
              .executeTakeFirstOrThrow();
            await db
              .updateTable("jobs")
              .set({
                payload: JSON.stringify({ ...JSON.parse(row.payload), recycleSources: true }),
              })
              .where("id", "=", admission.jobId)
              .execute();
          } else if (scenario === "root") {
            await db
              .updateTable("root_folders")
              .set({ path: root })
              .where("id", "=", rootId)
              .execute();
          } else if (scenario === "source") {
            await writeFile(parts[0]!.path, "changed reviewed original bytes");
          } else {
            duringGeneration = async () => {
              await db
                .updateTable("app_settings")
                .set({ value: "1" })
                .where("key", "=", "runtime.denyAllSideEffects")
                .execute();
            };
          }
          const callsBefore = ffmpegCalls;
          const rejected = await awaitJob(admission.jobId);
          expect(rejected?.status, `${scenario}: ${rejected?.error}`).toBe("failed");
          if (scenario !== "late-observe") expect(ffmpegCalls).toBe(callsBefore);
          else expect(ffmpegCalls).toBeGreaterThan(callsBefore);
          expect(
            await db.selectFrom("audiobook_import_fulfillments").select("plan_id").execute()
          ).toHaveLength(1);
          expect(await db.selectFrom("recycle_items").select("id").execute()).toHaveLength(0);
          if (scenario !== "source") expect(await readFile(parts[0]!.path)).toEqual(bytes);
          expect(
            await db
              .selectFrom("audiobook_editions")
              .selectAll()
              .where("identity_id", "=", edition)
              .executeTakeFirstOrThrow()
          ).toEqual(material);
          return;
        }
        const finalReview = await service.review(input, actor, async () => {});
        if (finalReview.mode !== "desired") throw new Error("Desired review missing");
        app = await buildApp({
          config: loadConfig({
            MEDIARR_ENV: "test",
            MEDIARR_DATA_DIR: dir,
            MEDIARR_LOG_LEVEL: "error",
          }),
          dbHandle: ctx.handle,
          runtime,
          webDistDir: path.join(dir, "none"),
        });
        await app.ready();
        const credentials = { username: "admin", password: "synthetic-desired-generation-only" };
        const setup = await app.inject({
          method: "POST",
          url: "/api/v1/auth/setup",
          payload: credentials,
        });
        expect(setup.statusCode).toBe(200);
        const cookieOf = (response: typeof setup) =>
          `mediarr_session=${response.cookies.find((item) => item.name === "mediarr_session")!.value}`;
        const cookie = cookieOf(setup);
        const endpoint = `/api/v1/audiobooks/${edition}/representations/${representation}`;
        const reviewed = await app.inject({
          url: `${endpoint}/m4b-review?bitrate=128k`,
          headers: { cookie },
        });
        expect(reviewed.statusCode, reviewed.body).toBe(200);
        const publicReview = reviewed.json();
        expect(publicReview).toMatchObject({
          mode: "desired",
          libraryRoot: target,
          canGenerate: true,
        });
        const confirmationBody = {
          bitrate: "128k",
          expectedReviewRevision: publicReview.reviewRevision,
          reviewToken: publicReview.reviewToken,
          expiresAt: publicReview.expiresAt,
        };
        expect((await app.inject({ url: `${endpoint}/m4b-review` })).statusCode).toBe(401);
        expect(
          (
            await app.inject({
              method: "POST",
              url: `${endpoint}/m4b`,
              headers: { cookie },
              payload: { recycleSources: false },
            })
          ).statusCode
        ).toBe(409);
        expect(
          (
            await app.inject({
              method: "POST",
              url: `${endpoint}/desired-m4b`,
              headers: { cookie },
              payload: { ...confirmationBody, recycleSources: true },
            })
          ).statusCode
        ).toBe(400);
        expect(
          (
            await app.inject({
              method: "POST",
              url: `${endpoint}/desired-m4b`,
              headers: { cookie, origin: "https://foreign.invalid" },
              payload: confirmationBody,
            })
          ).statusCode
        ).toBe(403);
        const login = await app.inject({
          method: "POST",
          url: "/api/v1/auth/login",
          payload: credentials,
        });
        expect(login.statusCode).toBe(200);
        expect(
          (
            await app.inject({
              method: "POST",
              url: `${endpoint}/desired-m4b`,
              headers: { cookie: cookieOf(login) },
              payload: confirmationBody,
            })
          ).statusCode
        ).toBe(409);
        const accepted = await app.inject({
          method: "POST",
          url: `${endpoint}/desired-m4b`,
          headers: { cookie },
          payload: confirmationBody,
        });
        expect(accepted.statusCode, accepted.body).toBe(202);
        const queued = accepted.json();
        expect(queued).toMatchObject({
          editionId: edition,
          representationId: representation,
          disposition: "queued",
          desiredRevision: first.desiredRevision,
          reviewRevision: publicReview.reviewRevision,
        });
        const job = await db
          .selectFrom("jobs")
          .selectAll()
          .where("id", "=", queued.jobId)
          .executeTakeFirstOrThrow();
        expect(job).toMatchObject({
          type: "audiobooks.m4b",
          status: "queued",
          max_attempts: 1,
          resource_ref: `audiobook-edition:${edition}`,
        });
        expect(JSON.parse(job.payload)).toMatchObject({
          version: 1,
          purpose: "desired-reconfiguration",
          libraryRoot: target,
          desiredRevision: first.desiredRevision,
          sourceRevision: finalReview.sourceRevision,
        });
        expect(JSON.parse(job.payload)).not.toHaveProperty("recycleSources");
        await runtime.engine.start();
        await vi.waitFor(
          async () => {
            expect(["succeeded", "failed", "cancelled"]).toContain(
              (await runtime.engine.get(queued.jobId))?.status
            );
          },
          { timeout: 20_000, interval: 50 }
        );
        const completed = await runtime.engine.get(queued.jobId);
        expect(completed?.status, completed?.error ?? "").toBe("succeeded");
        const result = JSON.parse(completed!.result!);
        expect(result.status, JSON.stringify(result)).toBe("generated");
        expect(path.relative(target, result.file).startsWith("..")).toBe(false);
        const fulfilled = await db
          .selectFrom("audiobook_import_fulfillments")
          .select("payload")
          .where("plan_id", "=", result.fulfillmentPlanId)
          .executeTakeFirstOrThrow();
        expect(parseGeneratedFulfillment(fulfilled.payload)).toMatchObject({
          bindingVersion: 2,
          libraryRoot: path.resolve(target),
        });
        await runtime.engine.stop();
        expect(
          await db
            .selectFrom("events")
            .select("id")
            .where("type", "=", "audiobook.desired-generation.queued")
            .execute()
        ).toHaveLength(1);
        expect(await readFile(parts[0]!.path)).toEqual(bytes);
        expect(
          await db
            .selectFrom("audiobook_editions")
            .selectAll()
            .where("identity_id", "=", edition)
            .executeTakeFirstOrThrow()
        ).toEqual(material);
      } finally {
        await runtime.stop();
        await app?.close();
        await ctx.cleanup();
        if (
          path.dirname(dir) !== parent ||
          !path.basename(dir).startsWith("mediarr-desired-generation-")
        )
          throw new Error("Unsafe fixture cleanup");
        await rm(dir, { recursive: true, force: true });
      }
    }, 60_000);
  }
}
