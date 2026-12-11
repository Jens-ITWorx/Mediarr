import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { nowIso, sql, type Db } from "@mediarr/database";
import { testDialects } from "@mediarr/database/testing";
import {
  EpisodeRepresentationRepository,
  MovieRepository,
  SeriesRepository,
} from "@mediarr/domain";
import { isWithin, OwnershipGraph, statIdentity } from "@mediarr/storage";
import { loadConfig } from "@mediarr/config";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { createUser } from "./services/users.js";
import { SeriesFileAssignmentsService } from "./services/seriesFileAssignments.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    if (!isWithin(tmpdir(), dir) || !path.basename(dir).startsWith("mediarr-assign-"))
      throw new Error("Unsafe fixture cleanup");
    rmSync(dir, { recursive: true, force: true });
  }
});
async function fixture(db: Db) {
  const dir = mkdtempSync(path.join(tmpdir(), "mediarr-assign-"));
  dirs.push(dir);
  const source = path.join(dir, "episode.mkv");
  writeFileSync(source, "unchanged assignment bytes");
  const physical = await statIdentity(source);
  const fileId = randomUUID();
  const now = nowIso();
  await db
    .insertInto("file_assets")
    .values({
      id: fileId,
      path: source,
      size_bytes: physical.sizeBytes,
      mtime: physical.mtime,
      device_id: physical.deviceId,
      inode: physical.inode,
      link_count: physical.linkCount,
      media_info: null,
      discovered_at: now,
      verified_at: now,
      missing_since: null,
      created_at: now,
      updated_at: now,
      quick_hash: null,
      import_quality: "WEB-1080p",
      import_revision: null,
      post_processing_until: null,
    })
    .execute();
  await new OwnershipGraph(db).ingestLibraryFile(fileId, source);
  const repo = new SeriesRepository(db);
  const seriesId = await repo.create({ title: "Assignments" });
  await repo.addSeason(seriesId, 1);
  const episodes: string[] = [];
  const targets: string[] = [];
  const reps = new EpisodeRepresentationRepository(db);
  for (let number = 1; number <= 3; number++) {
    const id = await repo.addEpisode(seriesId, {
      seasonNumber: 1,
      episodeNumber: number,
      title: `Episode ${number}`,
    });
    episodes.push(id);
    targets.push(await reps.ensureSlot({ episodeIdentityId: id, slotKey: "hd" }));
  }
  await repo.mapFileToEpisodes(fileId, episodes.slice(0, 2));
  for (const target of targets.slice(0, 2)) await reps.attachFile(target, fileId);
  const artifactId = randomUUID();
  await db
    .insertInto("subtitle_artifacts")
    .values({
      id: artifactId,
      media_file_asset_id: fileId,
      language: "en",
      forced: 0,
      hearing_impaired: 0,
      kind: "embedded",
      origin: "original",
      parent_artifact_id: null,
      path: null,
      stream_index: 2,
      provider: null,
      score: null,
      format: "srt",
      superseded_at: null,
      created_at: now,
    })
    .execute();
  const service = new SeriesFileAssignmentsService(db, async () => true);
  const apply = async (targetIds: string[], revision?: string) =>
    service.replace({
      seriesId,
      fileAssetId: fileId,
      revision: revision ?? (await service.detail(seriesId, fileId)).revision,
      targetIds,
      actorId: "fixture-admin",
      correlationId: randomUUID(),
    });
  const applySelection = async (targetIds: string[], revision?: string) =>
    service.replace({
      seriesId,
      fileAssetId: fileId,
      reviewMode: "selection",
      revision: revision ?? (await service.review(seriesId, fileId, targetIds)).revision,
      targetIds,
      actorId: "fixture-admin",
      correlationId: randomUUID(),
    });
  const bindings = async () => ({
    episodes: await db
      .selectFrom("episode_file_mappings")
      .selectAll()
      .where("file_asset_id", "=", fileId)
      .orderBy("episode_identity_id")
      .execute(),
    reps: await db
      .selectFrom("episode_representation_files")
      .selectAll()
      .where("file_asset_id", "=", fileId)
      .orderBy("representation_id")
      .execute(),
  });
  return {
    dir,
    source,
    fileId,
    seriesId,
    episodes,
    targets,
    service,
    apply,
    applySelection,
    bindings,
    reps,
    repo,
  };
}

for (const dialect of await testDialects())
  describe(`Series file assignment correction (${dialect.name})`, () => {
    it("pages with stable size ties without treating incomplete target evidence as writable", async () => {
      const ctx = await dialect.create();
      const db = ctx.handle.db;
      try {
        const f = await fixture(db);
        const file = await db
          .selectFrom("file_assets")
          .selectAll()
          .where("id", "=", f.fileId)
          .executeTakeFirstOrThrow();
        const extra = ["z.mkv", "a.mkv"].map((name) => ({
          ...file,
          id: randomUUID(),
          path: path.join(f.dir, name),
          size_bytes: 10,
        }));
        await db.insertInto("file_assets").values(extra).execute();
        await db
          .insertInto("episode_file_mappings")
          .values(
            extra.map((asset) => ({ episode_identity_id: f.episodes[0]!, file_asset_id: asset.id }))
          )
          .execute();
        const first = await f.service.list(f.seriesId, { page: 1, pageSize: 1, sort: "size-asc" });
        const second = await f.service.list(f.seriesId, { page: 2, pageSize: 1, sort: "size-asc" });
        expect(first).toMatchObject({
          page: 1,
          pageSize: 1,
          totalFiles: 3,
          hasMore: true,
          truncated: false,
        });
        expect(first.files[0]?.fileAssetId).toBe(extra[1]!.id);
        expect(second.files[0]?.fileAssetId).toBe(extra[0]!.id);
        const representation = await db
          .selectFrom("episode_representations")
          .selectAll()
          .where("id", "=", f.targets[0]!)
          .executeTakeFirstOrThrow();
        for (let batch = 0; batch < 20; batch++)
          await db
            .insertInto("episode_representations")
            .values(
              Array.from({ length: 100 }, (_, i) => ({
                ...representation,
                id: randomUUID(),
                slot_key: `paging-${batch}-${i}`,
              }))
            )
            .execute();
        expect((await f.service.list(f.seriesId, { page: 1, pageSize: 1 })).truncated).toBe(true);
        await expect(f.apply([])).rejects.toThrow("Complete");
        const firstTargets = await f.service.targetPage(f.seriesId, f.fileId, {});
        expect(firstTargets).toMatchObject({
          page: 1,
          pageSize: 100,
          totalTargets: 2003,
          hasMore: true,
        });
        expect(firstTargets.targets).toHaveLength(100);
        const lastTargets = await f.service.targetPage(f.seriesId, f.fileId, {
          page: 21,
          pageSize: 100,
        });
        expect(lastTargets).toMatchObject({
          page: 21,
          pageSize: 100,
          totalTargets: 2003,
          hasMore: false,
        });
        expect(lastTargets.targets).toHaveLength(3);
        expect(lastTargets.targets.map((target) => target.id)).toContain(f.targets[2]!);
        expect(lastTargets.targets.map((target) => target.id)).toContain(f.targets[1]!);
        expect(firstTargets.targets.some((target) => target.id === f.targets[1])).toBe(false);
        expect(
          await f.service.targetPage(f.seriesId, f.fileId, { page: 21, pageSize: 100 })
        ).toEqual(lastTargets);
        expect((await f.service.targetPage(f.seriesId, f.fileId, { page: 22 })).targets).toEqual(
          []
        );
        const current = await f.service.detail(f.seriesId, f.fileId, "selection");
        expect(current.truncated).toBe(false);
        expect(current.targets.map((target) => target.id).sort()).toEqual(
          f.targets.slice(0, 2).sort()
        );
        await f.applySelection([f.targets[2]!]);
        expect((await f.bindings()).episodes.map((row) => row.episode_identity_id)).toEqual([
          f.episodes[2]!,
        ]);
        await db
          .deleteFrom("episode_file_mappings")
          .where("file_asset_id", "=", f.fileId)
          .execute();
        const inventory = await f.service.list(f.seriesId, { page: 1, reviewMode: "selection" });
        expect(inventory).toMatchObject({ targets: [], truncated: false });
        expect(inventory.files.find((asset) => asset.fileAssetId === f.fileId)?.detached).toBe(
          false
        );
        await f.applySelection([]);
        expect(
          (await f.service.list(f.seriesId, { page: 1, reviewMode: "selection" })).files.find(
            (asset) => asset.fileAssetId === f.fileId
          )?.detached
        ).toBe(true);
        await f.applySelection([f.targets[2]!]);
        for (const options of [{ page: 0 }, { page: 1.5 }, { page: 1_000_001 }, { pageSize: 201 }])
          await expect(f.service.list(f.seriesId, options)).rejects.toThrow("Invalid");
        for (const options of [{ page: 0 }, { page: 1.5 }, { pageSize: 0 }, { pageSize: 201 }])
          await expect(f.service.targetPage(f.seriesId, f.fileId, options)).rejects.toThrow();
        const excessiveCurrent = await db
          .selectFrom("episode_representations")
          .select("id")
          .where("episode_identity_id", "=", f.episodes[0]!)
          .limit(501)
          .execute();
        for (let i = 0; i < excessiveCurrent.length; i += 100)
          await db
            .insertInto("episode_representation_files")
            .values(
              excessiveCurrent.slice(i, i + 100).map((target) => ({
                representation_id: target.id,
                file_asset_id: f.fileId,
              }))
            )
            .execute();
        const beforeBoundRefusal = await f.bindings();
        await expect(f.applySelection([])).rejects.toThrow();
        expect(await f.bindings()).toEqual(beforeBoundRefusal);
      } finally {
        await ctx.cleanup();
      }
    });

    it("refuses a detached Movie scope even when its edition and representation mappings are absent", async () => {
      const ctx = await dialect.create();
      const db = ctx.handle.db;
      try {
        const f = await fixture(db);
        const movieId = await new MovieRepository(db).create({ title: "Detached Movie" });
        await db
          .insertInto("movie_file_assignments")
          .values({
            file_asset_id: f.fileId,
            movie_identity_id: movieId,
            revision: randomUUID(),
            updated_at: nowIso(),
          })
          .execute();
        const before = await f.bindings();
        await expect(f.service.detail(f.seriesId, f.fileId)).rejects.toThrow("domain");
        expect(await f.bindings()).toEqual(before);
      } finally {
        await ctx.cleanup();
      }
    });

    it("blocks active renames and preserves a sibling file while deduplicating episode mappings", async () => {
      const ctx = await dialect.create();
      const db = ctx.handle.db;
      try {
        const f = await fixture(db);
        const now = nowIso();
        await db
          .insertInto("import_plans")
          .values({
            id: "held-rename",
            status: "planned",
            plan: "{}",
            correlation_id: "held",
            created_at: now,
            updated_at: now,
            completed_at: null,
            error: null,
            op_count: 0,
          })
          .execute();
        await db
          .insertInto("rename_operations")
          .values({
            plan_id: "held-rename",
            resource_ref: `series:${f.seriesId}`,
            file_asset_id: f.fileId,
            active_file_asset_id: f.fileId,
            payload: "{}",
            status: "planned",
            actor_id: null,
            error: null,
            created_at: now,
            updated_at: now,
          })
          .execute();
        const before = await f.bindings();
        await expect(f.apply([])).rejects.toThrow("active rename");
        expect(await f.bindings()).toEqual(before);
        await db
          .updateTable("rename_operations")
          .set({ active_file_asset_id: null, status: "cancelled" })
          .where("plan_id", "=", "held-rename")
          .execute();
        const additional = await f.reps.ensureSlot({
          episodeIdentityId: f.episodes[2]!,
          slotKey: "sd",
        });
        await f.apply([f.targets[2]!, additional]);
        expect((await f.bindings()).episodes).toHaveLength(1);
        expect((await f.bindings()).reps).toHaveLength(2);
        const other = await fixture(db);
        await f.reps.attachFile(additional, other.fileId);
        const siblingBefore = await db
          .selectFrom("episode_representation_files")
          .selectAll()
          .where("file_asset_id", "=", other.fileId)
          .orderBy("representation_id")
          .execute();
        await f.apply([]);
        expect(
          await db
            .selectFrom("episode_representation_files")
            .selectAll()
            .where("file_asset_id", "=", other.fileId)
            .orderBy("representation_id")
            .execute()
        ).toEqual(siblingBefore);
        expect(
          (
            await db
              .selectFrom("episode_representations")
              .select("status")
              .where("id", "=", additional)
              .executeTakeFirstOrThrow()
          ).status
        ).toBe("filled");
      } finally {
        await ctx.cleanup();
      }
    });

    it("corrects multi-episode mappings, preserves file/subtitles/ownership, and supports durable detach/reattach", async () => {
      const ctx = await dialect.create();
      const db = ctx.handle.db;
      try {
        const f = await fixture(db);
        const before = {
          files: await db.selectFrom("file_assets").selectAll().execute(),
          claims: await db.selectFrom("ownership_claims").selectAll().execute(),
          artifacts: await db.selectFrom("subtitle_artifacts").selectAll().execute(),
        };
        await f.apply([f.targets[1]!, f.targets[2]!]);
        expect((await f.bindings()).episodes.map((r) => r.episode_identity_id)).toEqual(
          f.episodes.slice(1).sort()
        );
        expect(
          (
            await db
              .selectFrom("episode_representations")
              .select("status")
              .where("id", "=", f.targets[0]!)
              .executeTakeFirstOrThrow()
          ).status
        ).toBe("wanted");
        await f.apply([]);
        const restarted = new SeriesFileAssignmentsService(db, async () => true);
        expect((await restarted.list(f.seriesId)).files).toEqual([
          {
            fileAssetId: f.fileId,
            path: f.source,
            sizeBytes: Buffer.byteLength("unchanged assignment bytes"),
            currentTargetIds: [],
            detached: true,
          },
        ]);
        expect(await f.bindings()).toEqual({ episodes: [], reps: [] });
        await f.apply([f.targets[0]!]);
        const review = await f.service.detail(f.seriesId, f.fileId);
        await f.apply([f.targets[0]!], review.revision);
        expect(await db.selectFrom("file_assets").selectAll().execute()).toEqual(before.files);
        expect(await db.selectFrom("ownership_claims").selectAll().execute()).toEqual(
          before.claims
        );
        expect(await db.selectFrom("subtitle_artifacts").selectAll().execute()).toEqual(
          before.artifacts
        );
        expect(readFileSync(f.source, "utf8")).toBe("unchanged assignment bytes");
        expect(
          await db
            .selectFrom("events")
            .select("id")
            .where("type", "=", "library.series.file-assignment.changed")
            .execute()
        ).toHaveLength(3);
      } finally {
        await ctx.cleanup();
      }
    });
    it("rejects stale, duplicate, occupied, cross-Series and cross-domain assignments without partial changes", async () => {
      const ctx = await dialect.create();
      const db = ctx.handle.db;
      try {
        const f = await fixture(db);
        const before = await f.bindings();
        const stale = (await f.service.detail(f.seriesId, f.fileId)).revision;
        await db
          .updateTable("file_assets")
          .set({ import_quality: "Bluray-1080p" })
          .where("id", "=", f.fileId)
          .execute();
        await expect(f.apply([f.targets[2]!], stale)).rejects.toThrow("changed");
        await expect(f.apply([f.targets[2]!, f.targets[2]!])).rejects.toThrow("unique");
        const other = await fixture(db);
        await expect(f.apply([other.targets[0]!])).rejects.toThrow("foreign");
        await f.reps.attachFile(f.targets[2]!, other.fileId);
        await expect(f.apply([f.targets[2]!])).rejects.toThrow("occupied");
        const movie = await new MovieRepository(db).create({ title: "Cross-domain" });
        const edition = await db
          .selectFrom("movie_editions")
          .select("id")
          .where("movie_identity_id", "=", movie)
          .executeTakeFirstOrThrow();
        await new MovieRepository(db).attachFile(edition.id, f.fileId);
        await expect(f.service.detail(f.seriesId, f.fileId)).rejects.toThrow("domain");
        expect(await f.bindings()).toEqual(before);
      } finally {
        await ctx.cleanup();
      }
    });
    it("rolls back both mapping tables, statuses, anchor and audit when the last write fails", async () => {
      const ctx = await dialect.create();
      const db = ctx.handle.db;
      try {
        const f = await fixture(db);
        const before = await f.bindings();
        const states = await db
          .selectFrom("episode_representations")
          .selectAll()
          .orderBy("id")
          .execute();
        if (dialect.name === "sqlite")
          await sql`CREATE TRIGGER assignment_audit_failure BEFORE INSERT ON events WHEN NEW.type = 'library.series.file-assignment.changed' BEGIN SELECT RAISE(ABORT, 'synthetic assignment audit failure'); END`.execute(
            db
          );
        else {
          await sql`CREATE FUNCTION assignment_audit_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.type = 'library.series.file-assignment.changed' THEN RAISE EXCEPTION 'synthetic assignment audit failure'; END IF; RETURN NEW; END $$`.execute(
            db
          );
          await sql`CREATE TRIGGER assignment_audit_failure BEFORE INSERT ON events FOR EACH ROW EXECUTE FUNCTION assignment_audit_failure()`.execute(
            db
          );
        }
        await expect(f.apply([f.targets[2]!])).rejects.toThrow(
          "synthetic assignment audit failure"
        );
        expect(await f.bindings()).toEqual(before);
        expect(
          await db.selectFrom("episode_representations").selectAll().orderBy("id").execute()
        ).toEqual(states);
        expect(await db.selectFrom("series_file_assignments").selectAll().execute()).toEqual([]);
      } finally {
        await ctx.cleanup();
      }
    });
    it("serializes concurrent revisions and denies current Observe authority and post-processing", async () => {
      const ctx = await dialect.create();
      const db = ctx.handle.db;
      try {
        const f = await fixture(db);
        const review = await f.service.detail(f.seriesId, f.fileId);
        const results = await Promise.allSettled([
          f.apply([f.targets[2]!], review.revision),
          f.apply([], review.revision),
        ]);
        expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
        const denied = new SeriesFileAssignmentsService(db, async () => false);
        await expect(
          denied.replace({
            seriesId: f.seriesId,
            fileAssetId: f.fileId,
            revision: (await f.service.detail(f.seriesId, f.fileId)).revision,
            targetIds: [],
            actorId: "admin",
            correlationId: "denied",
          })
        ).rejects.toThrow("disabled");
        let grants = 0;
        const revoked = new SeriesFileAssignmentsService(db, async () => ++grants === 1);
        const fresh = await f.service.detail(f.seriesId, f.fileId);
        const beforeRevocation = await f.bindings();
        await expect(
          revoked.replace({
            seriesId: f.seriesId,
            fileAssetId: f.fileId,
            revision: fresh.revision,
            targetIds: fresh.currentTargetIds.length ? [] : [f.targets[0]!],
            actorId: "admin",
            correlationId: "revoked",
          })
        ).rejects.toThrow("disabled");
        expect(await f.bindings()).toEqual(beforeRevocation);
        await db
          .updateTable("file_assets")
          .set({ post_processing_until: "2099-01-01T00:00:00Z" })
          .where("id", "=", f.fileId)
          .execute();
        await expect(f.apply([])).rejects.toThrow("post-processor");
      } finally {
        await ctx.cleanup();
      }
    });
    it("enforces HTTP role/Observe and accepts only reviewed identifier sets", async () => {
      const ctx = await dialect.create();
      const db = ctx.handle.db;
      const f = await fixture(db);
      const runtime = createRuntime(db, { dataDir: f.dir, masterKey: "42".repeat(32) });
      const app = await buildApp({
        config: loadConfig({
          MEDIARR_ENV: "test",
          MEDIARR_DATA_DIR: f.dir,
          MEDIARR_LOG_LEVEL: "error",
        }),
        dbHandle: ctx.handle,
        runtime,
      });
      try {
        await app.ready();
        const setup = await app.inject({
          method: "POST",
          url: "/api/v1/auth/setup",
          payload: { username: "admin", password: "correct-horse-battery" },
        });
        const admin = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
        await createUser(db, {
          username: "viewer",
          password: "correct-horse-viewer",
          role: "user",
        });
        const login = await app.inject({
          method: "POST",
          url: "/api/v1/auth/login",
          payload: { username: "viewer", password: "correct-horse-viewer" },
        });
        const viewer = `mediarr_session=${login.cookies.find((c) => c.name === "mediarr_session")!.value}`;
        const url = `/api/v1/series/${f.seriesId}/file-assignments/${f.fileId}`;
        const review = await app.inject({ url, headers: { cookie: admin } });
        expect(review.statusCode).toBe(200);
        const inventoryUrl = `/api/v1/series/${f.seriesId}/file-assignments`;
        const legacyInventory = await app.inject({
          url: inventoryUrl,
          headers: { cookie: viewer },
        });
        expect(legacyInventory.statusCode).toBe(200);
        expect(legacyInventory.json().page).toBeUndefined();
        expect(legacyInventory.json().files).toHaveLength(1);
        const page = await app.inject({
          url: `${inventoryUrl}?page=1&pageSize=1&sort=size-desc`,
          headers: { cookie: viewer },
        });
        expect(page.statusCode).toBe(200);
        expect(page.json()).toMatchObject({ page: 1, pageSize: 1, totalFiles: 1, hasMore: false });
        for (const invalid of ["page=0", "pageSize=201", "sort=invalid", "path=/unreviewed"])
          expect(
            (await app.inject({ url: `${inventoryUrl}?${invalid}`, headers: { cookie: admin } }))
              .statusCode
          ).toBe(400);
        const payload = { revision: review.json().revision, targetIds: [f.targets[2]!] };
        expect((await app.inject({ method: "POST", url, payload })).statusCode).toBe(401);
        expect(
          (await app.inject({ method: "POST", url, payload, headers: { cookie: viewer } }))
            .statusCode
        ).toBe(403);
        await runtime.mode.setObserve(true);
        expect(
          (await app.inject({ method: "POST", url, payload, headers: { cookie: admin } }))
            .statusCode
        ).toBe(503);
        await runtime.mode.setObserve(false);
        expect(
          (
            await app.inject({
              method: "POST",
              url,
              payload: { ...payload, path: "/not-reviewed" },
              headers: { cookie: admin },
            })
          ).statusCode
        ).toBe(400);
        const applied = await app.inject({
          method: "POST",
          url,
          payload,
          headers: { cookie: admin },
        });
        expect(applied.statusCode, applied.body).toBe(200);
        expect(applied.json()).toMatchObject({
          mediaBytesMutated: false,
          targetIds: [f.targets[2]!],
        });
        const selectedDetail = await app.inject({
          url: `${url}?reviewMode=selection`,
          headers: { cookie: viewer },
        });
        expect(selectedDetail.statusCode, selectedDetail.body).toBe(200);
        expect(selectedDetail.json().currentTargetIds).toEqual([f.targets[2]!]);
        const targetPage = await app.inject({
          url: `${url}/targets?page=1&pageSize=1`,
          headers: { cookie: viewer },
        });
        expect(targetPage.statusCode, targetPage.body).toBe(200);
        expect(targetPage.json()).toMatchObject({
          page: 1,
          pageSize: 1,
          totalTargets: 3,
          hasMore: true,
        });
        const selectionInventory = await app.inject({
          url: `${inventoryUrl}?page=1&reviewMode=selection`,
          headers: { cookie: viewer },
        });
        expect(selectionInventory.statusCode, selectionInventory.body).toBe(200);
        expect(selectionInventory.json()).toMatchObject({ targets: [], truncated: false });
        for (const invalidUrl of [
          `${url}?reviewMode=invalid`,
          `${url}?reviewMode=selection&path=/unreviewed`,
          `${url}/targets?page=0`,
          `${url}/targets?pageSize=201`,
          `${url}/targets?path=/unreviewed`,
          `${inventoryUrl}?reviewMode=invalid`,
        ])
          expect(
            (await app.inject({ url: invalidUrl, headers: { cookie: viewer } })).statusCode
          ).toBe(400);
        for (const invalidBody of [
          { targetIds: [f.targets[0]!, f.targets[0]!] },
          { targetIds: Array.from({ length: 501 }, () => randomUUID()) },
          { targetIds: [f.targets[0]!], path: "/unreviewed" },
          {},
        ])
          expect(
            (
              await app.inject({
                method: "POST",
                url: `${url}/review`,
                payload: invalidBody,
                headers: { cookie: viewer },
              })
            ).statusCode
          ).toBe(400);

        await runtime.mode.setObserve(true);
        const beforeReview = await f.bindings();
        const auditBeforeReview = await db.selectFrom("events").selectAll().orderBy("id").execute();
        const selectedReview = await app.inject({
          method: "POST",
          url: `${url}/review`,
          payload: { targetIds: [f.targets[0]!] },
          headers: { cookie: viewer },
        });
        expect(selectedReview.statusCode, selectedReview.body).toBe(200);
        expect(await f.bindings()).toEqual(beforeReview);
        expect(await db.selectFrom("events").selectAll().orderBy("id").execute()).toEqual(
          auditBeforeReview
        );
        const selectedPayload = {
          reviewMode: "selection",
          revision: selectedReview.json().revision,
          targetIds: [f.targets[0]!],
        };
        expect(
          (
            await app.inject({
              method: "POST",
              url,
              payload: selectedPayload,
              headers: { cookie: admin },
            })
          ).statusCode
        ).toBe(503);
        await runtime.mode.setObserve(false);
        expect(
          (
            await app.inject({
              method: "POST",
              url,
              payload: selectedPayload,
              headers: { cookie: viewer },
            })
          ).statusCode
        ).toBe(403);
        expect(
          (
            await app.inject({
              method: "POST",
              url: `${url}/review`,
              payload: { targetIds: [f.targets[0]!] },
            })
          ).statusCode
        ).toBe(401);
        expect(
          (
            await app.inject({
              method: "POST",
              url,
              payload: { ...selectedPayload, reviewMode: "invalid" },
              headers: { cookie: admin },
            })
          ).statusCode
        ).toBe(400);
        const selectedApply = await app.inject({
          method: "POST",
          url,
          payload: selectedPayload,
          headers: { cookie: admin },
        });
        expect(selectedApply.statusCode, selectedApply.body).toBe(200);
        const history = await app.inject({
          url: `/api/v1/activity/history?entity=series:${f.seriesId}`,
          headers: { cookie: viewer },
        });
        expect(history.statusCode, history.body).toBe(200);
        const audit = history
          .json()
          .items.find(
            (item: { type: string }) => item.type === "library.series.file-assignment.changed"
          );
        expect(audit).toMatchObject({
          phase: "COMPLETED",
          state: "file_assignments_updated",
          source: "Manual assignment",
        });
        const auditDetail = await app.inject({
          url: `/api/v1/activity/${encodeURIComponent(audit.id)}`,
          headers: { cookie: viewer },
        });
        expect(auditDetail.statusCode, auditDetail.body).toBe(200);
        expect(auditDetail.json().activity.subjobs).toEqual([]);
        expect(auditDetail.json().activity.transitions).toHaveLength(1);
        expect((await f.bindings()).reps.map((row) => row.representation_id)).toEqual([
          f.targets[0]!,
        ]);
      } finally {
        await runtime.stop();
        await app.close();
        await ctx.cleanup();
      }
    }, 30000);
  });
