import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "@mediarr/config";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { createSession } from "./services/sessions.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { sql, type Db } from "@mediarr/database";
import { JobEngine } from "@mediarr/jobs";
import {
  MusicRepository,
  PolicyRepository,
  RepresentationProfileRepository,
  RootFolderRepository,
  withRepresentationWrite,
} from "@mediarr/domain";
import { captureMusicImportBinding, captureMusicRenditionBinding } from "@mediarr/soulseek";
import { mintTestCapability } from "@mediarr/effects/testing";
import type { EffectCapability } from "@mediarr/effects";
import type { MutationGuard } from "./services/operations.js";
import { RuntimeModeService } from "./services/operations.js";
import {
  prepareMusicRenditions,
  previewMusicRenditionSetup,
} from "./services/musicRenditionSetup.js";
import {
  previewMusicPreparationUndo,
  undoMusicPreparation,
} from "./services/musicPreparationUndo.js";

describe.each(await testDialects())(
  "reviewed Music rendition preparation [$name]",
  ({ name, create }) => {
    let ctx: TestDbContext,
      albumId: string,
      editionId: string,
      profileId: string,
      actorUserId: string,
      roots: string[];
    const runtime = () => ({
      authorizeDatabaseMutation: vi.fn(async (): Promise<EffectCapability | null> =>
        mintTestCapability("DB_MUTATE", "music.rendition.prepare")
      ),
      events: { publishCommitted: vi.fn(async () => {}) },
    });
    beforeEach(async () => {
      ctx = await create();
      const db = ctx.handle.db;
      actorUserId = randomUUID();
      const now = new Date().toISOString();
      await db
        .insertInto("users")
        .values({
          id: actorUserId,
          username: "setup-fixture",
          role: "admin",
          password_hash: "fixture-not-login",
          created_at: now,
          updated_at: now,
          disabled_at: null,
        })
        .execute();
      const music = new MusicRepository(db),
        artist = await music.createArtist({ name: "Setup artist" });
      ({ albumId, editionId } = await music.addAlbum(artist, {
        title: "Setup album",
        tracks: [{ disc: 1, track: 1, title: "One" }],
      }));
      roots = [];
      for (const codec of ["flac", "mp3"])
        roots.push(
          await new RootFolderRepository(db).create({
            domain: "music",
            path: `/disposable/private-${codec}`,
            label: codec.toUpperCase(),
          })
        );
      profileId = await new RepresentationProfileRepository(db).create({
        domain: "music",
        name: "Two variants",
        slots: ["flac", "mp3"].map((codec, i) => ({
          key: codec,
          label: codec.toUpperCase(),
          qualityProfileId: null,
          rootFolderId: roots[i]!,
          clientTag: `music-${codec}`,
          required: true,
          audioTarget: { version: 1, tier: codec === "flac" ? "lossless" : "lossy", codec },
        })),
      });
      await new PolicyRepository(db).setFields(
        { scopeType: "library", scopeId: roots[1]! },
        { minFormatTier: "lossy" }
      );
    });
    afterEach(async () => {
      vi.restoreAllMocks();
      await ctx.cleanup();
    });
    const target = () => ({ albumId, editionId, profileId });
    const undoRuntime = () => ({
      authorizeDatabaseMutation: vi.fn(
        async (_db: Db, operation: string): Promise<EffectCapability | null> =>
          mintTestCapability("DB_MUTATE", operation)
      ),
      events: { publishCommitted: vi.fn(async () => {}) },
    });
    async function prepareUnused() {
      const preview = await previewMusicRenditionSetup(ctx.handle.db, target());
      await prepareMusicRenditions(ctx.handle.db, runtime(), {
        ...target(),
        actorUserId,
        expectedRevision: preview.revision,
        correlationId: "prepare-unused",
      });
      const r = undoRuntime();
      const review = await previewMusicPreparationUndo(ctx.handle.db, r, albumId, actorUserId);
      return {
        r,
        review,
        input: {
          albumId,
          actorUserId,
          correlationId: "undo-unused",
          change: { expectedRevision: review.revision },
        },
      };
    }
    async function inventory() {
      return {
        slots: await ctx.handle.db.selectFrom("music_representations").selectAll().execute(),
        files: await ctx.handle.db.selectFrom("music_representation_files").selectAll().execute(),
        jobs: await ctx.handle.db.selectFrom("jobs").selectAll().execute(),
        transfers: await ctx.handle.db.selectFrom("soulseek_transfers").selectAll().execute(),
        audit: await ctx.handle.db.selectFrom("events").selectAll().execute(),
        wishes: await ctx.handle.db
          .selectFrom("music_rendition_desired_assignments")
          .selectAll()
          .execute(),
      };
    }
    it("previews without writes or private paths, then atomically prepares independent slots and audit", async () => {
      const db = ctx.handle.db,
        before = await inventory(),
        old = await captureMusicImportBinding(db, albumId);
      const preview = await previewMusicRenditionSetup(db, target());
      expect(preview.slots.map((slot) => slot.target.codec)).toEqual(["flac", "mp3"]);
      expect(JSON.stringify(preview)).not.toContain("/disposable/");
      expect(await inventory()).toEqual(before);
      const r = runtime();
      const result = await prepareMusicRenditions(db, r, {
        ...target(),
        actorUserId,
        expectedRevision: preview.revision,
        correlationId: "fixture",
      });
      expect(result.canActivate).toBe(false);
      expect(result.slots).toHaveLength(2);
      expect((await inventory()).audit).toHaveLength(1);
      expect(r.events.publishCommitted).toHaveBeenCalledTimes(1);
      for (const slot of result.slots)
        expect(
          (
            await captureMusicRenditionBinding(db, {
              albumIdentityId: albumId,
              editionId,
              representationId: slot.id,
            })
          ).root.id
        ).toBe(slot.root!.id);
      expect(await captureMusicImportBinding(db, albumId)).toEqual(old);
      expect((await inventory()).files).toEqual([]);
      expect((await inventory()).jobs).toEqual([]);
      expect((await inventory()).transfers).toEqual([]);
    });
    it.each([
      "job",
      "escaped-job",
      "schedule",
      "candidate",
      "policy",
      "plan",
      "lease",
      "malformed",
      "oversized",
      "desired",
    ])(
      "refuses historical or ambiguous %s consumer evidence without removing any slot",
      async (kind) => {
        const db = ctx.handle.db;
        const { r, input, review } = await prepareUnused();
        const representationId = review.slots[0]!.id;
        const escaped = JSON.stringify({ target: { representationId } }).replace(
          representationId[0]!,
          `\\u${representationId.charCodeAt(0).toString(16).padStart(4, "0")}`
        );
        const now = new Date().toISOString();
        if (kind === "desired") {
          const slot = await db
            .selectFrom("music_representations")
            .selectAll()
            .where("id", "=", representationId)
            .executeTakeFirstOrThrow();
          await db
            .insertInto("music_rendition_desired_assignments")
            .values({
              representation_id: representationId,
              profile_id: slot.profile_id,
              root_folder_id: slot.root_folder_id,
              audio_target: slot.audio_target,
              revision: 1,
              created_at: now,
              updated_at: now,
            })
            .execute();
        }
        if (["job", "escaped-job", "malformed", "oversized"].includes(kind)) {
          const job = await new JobEngine(db).enqueue(
            "music.rendition.acquire",
            {},
            kind === "job" ? { resourceRef: `music-rendition:${representationId}` } : {}
          );
          await db
            .updateTable("jobs")
            .set({
              status: "failed",
              payload:
                kind === "escaped-job"
                  ? escaped
                  : kind === "malformed"
                    ? "{"
                    : kind === "oversized"
                      ? JSON.stringify("x".repeat(262145))
                      : "{}",
            })
            .where("id", "=", job)
            .execute();
        }
        if (kind === "schedule")
          await db
            .insertInto("job_schedules")
            .values({
              name: randomUUID(),
              job_type: "music.rendition.acquire",
              schedule: "{}",
              payload: escaped,
              enabled: 0,
              next_run_at: now,
              last_enqueued_at: null,
              created_at: now,
              updated_at: now,
            })
            .execute();
        if (kind === "candidate")
          await db
            .insertInto("soulseek_candidate_snapshots")
            .values({
              id: randomUUID(),
              search_id: randomUUID(),
              resource_ref: "unscoped",
              candidate: "{}",
              completeness: null,
              match_evidence: escaped,
              peer_score: 0,
              decision: "rejected",
              reason: null,
              captured_at: now,
            })
            .execute();
        if (kind === "policy")
          await new PolicyRepository(db).setFields(
            { scopeType: "representation", scopeId: representationId },
            { requireComplete: false }
          );
        if (kind === "plan")
          await db
            .insertInto("import_plans")
            .values({
              id: randomUUID(),
              status: "cancelled",
              plan: escaped,
              correlation_id: randomUUID(),
              created_at: now,
              updated_at: now,
              completed_at: null,
              error: null,
              op_count: 0,
            })
            .execute();
        if (kind === "lease") {
          const job = await new JobEngine(db).enqueue("fixture.unrelated", {});
          await db
            .insertInto("resource_leases")
            .values({
              id: randomUUID(),
              job_id: job,
              workload: "music",
              resource_class: "IO",
              keys: escaped,
              acquired_at: now,
              heartbeat_at: now,
              expires_at: "2000-01-01T00:00:00.000Z",
              released_at: now,
            })
            .execute();
        }
        const before = await inventory();
        expect(
          (await previewMusicPreparationUndo(db, r, albumId, actorUserId)).access.canUndo
        ).toBe(false);
        await expect(undoMusicPreparation(db, r, input)).rejects.toMatchObject({ statusCode: 409 });
        expect(await inventory()).toEqual(before);
        expect(r.events.publishCommitted).not.toHaveBeenCalled();
      }
    );
    it("does not mistake ordinary album metadata job history for a physical consumer", async () => {
      const db = ctx.handle.db;
      const { r, input } = await prepareUnused();
      await new JobEngine(db).enqueue(
        "music.metadata-review",
        { albumId },
        { resourceRef: `album:${albumId}` }
      );
      expect((await previewMusicPreparationUndo(db, r, albumId, actorUserId)).access.canUndo).toBe(
        true
      );
      expect((await undoMusicPreparation(db, r, input)).status).toBe("unconfigured");
      expect(await db.selectFrom("jobs").select("id").execute()).toHaveLength(1);
    });
    it.each(["known-sibling", "cross-binding", "unknown-scope"])(
      "scopes a large snapshot from %s without losing ambiguous or escaped witnesses",
      async (kind) => {
        const db = ctx.handle.db;
        const { r, input, review } = await prepareUnused();
        const music = new MusicRepository(db);
        const artist = await music.createArtist({ name: "Sibling fixture" });
        const sibling = await music.addAlbum(artist, { title: "Sibling album", tracks: [] });
        const id = review.slots[0]!.id;
        const candidate = JSON.stringify({
          files: Array.from({ length: 400 }, (_, i) => ({ filename: `${i}-${"x".repeat(750)}` })),
          ...(kind === "cross-binding" ? { binding: { representationId: id } } : {}),
        }).replace(id, `\\u${id.charCodeAt(0).toString(16).padStart(4, "0")}${id.slice(1)}`);
        expect(candidate.length).toBeGreaterThan(262144);
        const snapshotId = randomUUID();
        await db
          .insertInto("soulseek_candidate_snapshots")
          .values({
            id: snapshotId,
            search_id: randomUUID(),
            resource_ref: `album:${kind === "unknown-scope" ? randomUUID() : sibling.albumId}`,
            candidate,
            completeness: null,
            match_evidence: "{}",
            peer_score: 0,
            decision: "rejected",
            reason: null,
            captured_at: new Date().toISOString(),
          })
          .execute();
        const before = await inventory();
        expect(
          (await previewMusicPreparationUndo(db, r, albumId, actorUserId)).access.canUndo
        ).toBe(kind === "known-sibling");
        if (kind === "known-sibling")
          expect((await undoMusicPreparation(db, r, input)).status).toBe("unconfigured");
        else {
          await expect(undoMusicPreparation(db, r, input)).rejects.toMatchObject({
            statusCode: 409,
          });
          expect(await inventory()).toEqual(before);
        }
        expect(
          (
            await db
              .selectFrom("soulseek_candidate_snapshots")
              .select("candidate")
              .where("id", "=", snapshotId)
              .executeTakeFirstOrThrow()
          ).candidate
        ).toBe(candidate);
      }
    );
    it("requires exact current configuration and keeps preparation audit on repeated requests", async () => {
      const db = ctx.handle.db;
      const { r, input, review } = await prepareUnused();
      await db
        .updateTable("music_representations")
        .set({ created_at: "2001-01-01T00:00:00.000Z" })
        .where("id", "=", review.slots[0]!.id)
        .execute();
      const before = await inventory();
      await expect(undoMusicPreparation(db, r, input)).rejects.toMatchObject({ statusCode: 409 });
      expect(await inventory()).toEqual(before);
      const fresh = await previewMusicPreparationUndo(db, r, albumId, actorUserId);
      await undoMusicPreparation(db, r, { ...input, change: { expectedRevision: fresh.revision } });
      const after = await inventory();
      expect(after.audit.map((row) => row.type)).toEqual([
        "music.renditions.prepared",
        "music.renditions.unprepared",
      ]);
      await expect(undoMusicPreparation(db, r, input)).rejects.toMatchObject({ statusCode: 409 });
      expect(await inventory()).toEqual(after);
    });
    it.each([1, 2, 3])("rolls back Observe enabled after capability grant %s", async (stage) => {
      const db = ctx.handle.db;
      const { r, input } = await prepareUnused();
      let grants = 0;
      r.authorizeDatabaseMutation.mockImplementation(async (trx, operation) => {
        const grant = mintTestCapability("DB_MUTATE", operation);
        if (++grants === stage)
          await trx
            .insertInto("app_settings")
            .values({
              key: "runtime.denyAllSideEffects",
              value: "1",
              updated_at: new Date().toISOString(),
            })
            .onConflict((oc) => oc.column("key").doUpdateSet({ value: "1" }))
            .execute();
        return grant;
      });
      const before = await inventory();
      await expect(undoMusicPreparation(db, r, input)).rejects.toMatchObject({ statusCode: 503 });
      expect(await inventory()).toEqual(before);
    });
    it.each(["job", "edition", "disabled"])(
      "rolls back late %s after deletion but before commit",
      async (kind) => {
        const db = ctx.handle.db;
        const { r, input } = await prepareUnused();
        let grants = 0;
        r.authorizeDatabaseMutation.mockImplementation(async (trx, operation) => {
          const grant = mintTestCapability("DB_MUTATE", operation);
          if (++grants === 3) {
            if (kind === "disabled")
              await trx
                .updateTable("users")
                .set({ disabled_at: "" })
                .where("id", "=", actorUserId)
                .execute();
            if (kind === "job")
              await new JobEngine(trx).enqueueInTransaction(
                trx,
                "music.rendition.acquire",
                { target: { albumId } },
                { resourceRef: `album:${albumId}` }
              );
            if (kind === "edition")
              await trx
                .insertInto("album_editions")
                .values({
                  id: randomUUID(),
                  album_group_identity_id: albumId,
                  name: "Late edition",
                  is_default: 0,
                  disc_count: 1,
                  external_release_id: null,
                })
                .execute();
          }
          return grant;
        });
        const before = await inventory();
        await expect(undoMusicPreparation(db, r, input)).rejects.toMatchObject({
          statusCode: kind === "disabled" ? 403 : 409,
        });
        expect(await inventory()).toEqual(before);
        expect(await db.selectFrom("album_editions").select("id").execute()).toHaveLength(1);
      }
    );
    it("rolls back a fenced producer inserted after the final jobs witness was read", async () => {
      const db = ctx.handle.db;
      const { r, input } = await prepareUnused();
      let grants = 0,
        injected = false;
      r.authorizeDatabaseMutation.mockImplementation(async (trx, operation) => {
        if (++grants === 3) {
          const executor = trx.getExecutor();
          const execute = executor.executeQuery.bind(executor);
          vi.spyOn(executor, "executeQuery").mockImplementation(async (query, queryId) => {
            const result = await execute(query, queryId);
            if (
              !injected &&
              query.sql.includes('from "jobs"') &&
              /json_tree|jsonb_path_query/.test(query.sql)
            ) {
              injected = true;
              await withRepresentationWrite(trx, (writer) =>
                new JobEngine(writer).enqueueInTransaction(
                  writer,
                  "soulseek.acquire",
                  { albumIdentityId: albumId },
                  { resourceRef: `album:${albumId}` }
                )
              );
            }
            return result;
          });
        }
        return mintTestCapability("DB_MUTATE", operation);
      });
      const before = await inventory();
      await expect(undoMusicPreparation(db, r, input)).rejects.toMatchObject({ statusCode: 409 });
      expect(injected).toBe(true);
      vi.restoreAllMocks();
      expect(await inventory()).toEqual(before);
    });
    it.each(["root", "profile", "policy", "content"])(
      "refuses changed %s evidence without creating any slot",
      async (kind) => {
        const db = ctx.handle.db,
          preview = await previewMusicRenditionSetup(db, target());
        if (kind === "root")
          await db
            .updateTable("root_folders")
            .set({ path: "/disposable/changed-root" })
            .where("id", "=", roots[0]!)
            .execute();
        if (kind === "profile")
          await new RepresentationProfileRepository(db).update(profileId, { name: "Changed" });
        if (kind === "policy")
          await new PolicyRepository(db).setFields(
            { scopeType: "library", scopeId: roots[0]! },
            { requireComplete: false }
          );
        if (kind === "content")
          await db
            .updateTable("tracks")
            .set({ title: "Changed" })
            .where("album_edition_id", "=", editionId)
            .execute();
        const before = await inventory();
        await expect(
          prepareMusicRenditions(db, runtime(), {
            ...target(),
            actorUserId,
            expectedRevision: preview.revision,
            correlationId: "stale",
          })
        ).rejects.toThrow();
        expect(await inventory()).toEqual(before);
      }
    );
    it.each(["Observe", "actor", "disabled"])(
      "refuses %s authority without partial slots or audit",
      async (kind) => {
        const db = ctx.handle.db,
          preview = await previewMusicRenditionSetup(db, target()),
          r = runtime();
        if (kind === "Observe") r.authorizeDatabaseMutation.mockImplementation(async () => null);
        if (kind === "actor")
          await db
            .updateTable("users")
            .set({ role: "user" })
            .where("id", "=", actorUserId)
            .execute();
        if (kind === "disabled")
          await db
            .updateTable("users")
            .set({ disabled_at: new Date().toISOString() })
            .where("id", "=", actorUserId)
            .execute();
        const before = await inventory();
        await expect(
          prepareMusicRenditions(db, r, {
            ...target(),
            actorUserId,
            expectedRevision: preview.revision,
            correlationId: "denied",
          })
        ).rejects.toThrow();
        expect(await inventory()).toEqual(before);
      }
    );
    it("rolls back both slots when their audit cannot commit", async () => {
      const db = ctx.handle.db,
        preview = await previewMusicRenditionSetup(db, target());
      if (name === "sqlite")
        await sql`create trigger refuse_rendition_audit before insert on events when new.type = 'music.renditions.prepared' begin select raise(abort, 'fixture audit refusal'); end`.execute(
          db
        );
      else {
        await sql`create function refuse_rendition_audit() returns trigger language plpgsql as $$ begin raise exception 'fixture audit refusal'; end $$`.execute(
          db
        );
        await sql`create trigger refuse_rendition_audit before insert on events for each row when (new.type = 'music.renditions.prepared') execute function refuse_rendition_audit()`.execute(
          db
        );
      }
      const before = await inventory(),
        r = runtime();
      await expect(
        prepareMusicRenditions(db, r, {
          ...target(),
          actorUserId,
          expectedRevision: preview.revision,
          correlationId: "audit-refusal",
        })
      ).rejects.toThrow();
      expect(await inventory()).toEqual(before);
      expect(r.events.publishCommitted).not.toHaveBeenCalled();
    });
    it("does not recreate or overwrite an existing prepared configuration", async () => {
      const db = ctx.handle.db,
        preview = await previewMusicRenditionSetup(db, target()),
        r = runtime();
      const input = {
        ...target(),
        actorUserId,
        expectedRevision: preview.revision,
        correlationId: "duplicate",
      };
      await prepareMusicRenditions(db, r, input);
      const before = await inventory();
      await expect(prepareMusicRenditions(db, r, input)).rejects.toThrow();
      expect(await inventory()).toEqual(before);
    });
    it("rolls back configuration drift introduced by the audit write", async () => {
      const db = ctx.handle.db,
        preview = await previewMusicRenditionSetup(db, target());
      if (name === "sqlite")
        await sql`create trigger change_rendition_root after insert on events when new.type = 'music.renditions.prepared' begin update root_folders set path = '/disposable/late-change' where id = ${sql.lit(roots[0]!)}; end`.execute(
          db
        );
      else {
        await sql`create function change_rendition_root() returns trigger language plpgsql as $$ begin update root_folders set path = '/disposable/late-change' where id = ${sql.lit(roots[0]!)}; return new; end $$`.execute(
          db
        );
        await sql`create trigger change_rendition_root after insert on events for each row when (new.type = 'music.renditions.prepared') execute function change_rendition_root()`.execute(
          db
        );
      }
      const before = await inventory(),
        r = runtime();
      await expect(
        prepareMusicRenditions(db, r, {
          ...target(),
          actorUserId,
          expectedRevision: preview.revision,
          correlationId: "late-drift",
        })
      ).rejects.toThrow();
      expect(await inventory()).toEqual(before);
      expect(r.events.publishCommitted).not.toHaveBeenCalled();
    });
    it.each([
      ["runtime.mode", ""],
      ["runtime.mode", "invalid"],
      ["runtime.mode", "x".repeat(33)],
      ["runtime.mode", "\u00e9".repeat(17)],
      ["runtime.denyAllSideEffects", ""],
      ["runtime.denyAllSideEffects", "true"],
      ["runtime.denyAllSideEffects", "false"],
      ["runtime.denyAllSideEffects", "00"],
      ["runtime.denyAllSideEffects", "0".repeat(33)],
    ])("refuses present invalid setting %s=%s before any grant", async (key, value) => {
      const db = ctx.handle.db,
        preview = await previewMusicRenditionSetup(db, target()),
        r = runtime();
      await db
        .insertInto("app_settings")
        .values({ key, value, updated_at: new Date().toISOString() })
        .onConflict((oc) => oc.column("key").doUpdateSet({ value }))
        .execute();
      const before = await inventory();
      await expect(
        prepareMusicRenditions(db, r, {
          ...target(),
          actorUserId,
          expectedRevision: preview.revision,
          correlationId: "invalid-setting",
        })
      ).rejects.toMatchObject({ statusCode: 503 });
      expect(r.authorizeDatabaseMutation).not.toHaveBeenCalled();
      expect(await inventory()).toEqual(before);
    });
    it.each([2, 3, 4, 5])(
      "rolls back initial preparation after Observe at grant %s",
      async (stage) => {
        const db = ctx.handle.db,
          preview = await previewMusicRenditionSetup(db, target());
        let grants = 0;
        const r = {
          authorizeDatabaseMutation: vi.fn(async (writer: Db, operation: string) => {
            const grant = mintTestCapability("DB_MUTATE", operation);
            if (++grants === stage) await new RuntimeModeService(writer).setObserve(true);
            return grant;
          }),
          events: { publishCommitted: vi.fn(async () => {}) },
        };
        const before = await inventory();
        const settingsBefore = await db
          .selectFrom("app_settings")
          .selectAll()
          .orderBy("key")
          .execute();
        await expect(
          prepareMusicRenditions(db, r, {
            ...target(),
            actorUserId,
            expectedRevision: preview.revision,
            correlationId: "late-observe",
          })
        ).rejects.toMatchObject({ statusCode: 503 });
        expect(grants).toBe(stage);
        expect(await inventory()).toEqual(before);
        expect(await db.selectFrom("app_settings").selectAll().orderBy("key").execute()).toEqual(
          settingsBefore
        );
        expect(r.events.publishCommitted).not.toHaveBeenCalled();
      }
    );
    it.each(["normal", "paused", "maintenance", "safe", "drain"])(
      "preserves broker-authorized preparation in valid %s mode",
      async (value) => {
        const db = ctx.handle.db,
          preview = await previewMusicRenditionSetup(db, target()),
          r = runtime();
        for (const [key, setting] of [
          ["runtime.mode", value],
          ["runtime.denyAllSideEffects", "0"],
        ])
          await db
            .insertInto("app_settings")
            .values({ key: key!, value: setting!, updated_at: new Date().toISOString() })
            .onConflict((oc) => oc.column("key").doUpdateSet({ value: setting! }))
            .execute();
        const result = await prepareMusicRenditions(db, r, {
          ...target(),
          actorUserId,
          expectedRevision: preview.revision,
          correlationId: "valid-mode",
        });
        expect(result).toMatchObject({ status: "prepared", canActivate: false });
        expect(result.slots).toHaveLength(2);
        expect(r.authorizeDatabaseMutation).toHaveBeenCalledTimes(5);
        expect((await inventory()).jobs).toEqual([]);
      }
    );
    it.each(["Observe", "malformed-mode", "deny-all", "profile", "root", "track", "policy"])(
      "rolls back initial preparation when real broker grant five precedes %s",
      async (kind) => {
        const db = ctx.handle.db,
          folder = await mkdtemp(path.join(tmpdir(), "mediarr-rendition-setup-"));
        const actual = createRuntime(db, { dataDir: folder });
        const app = await buildApp({
          config: loadConfig({
            MEDIARR_ENV: "test",
            MEDIARR_DATA_DIR: folder,
            MEDIARR_LOG_LEVEL: "error",
          }),
          dbHandle: ctx.handle,
          runtime: actual,
          webDistDir: path.join(folder, "no-web"),
        });
        try {
          await app.ready();
          const session = await createSession(db, actorUserId, {}),
            headers = { cookie: `mediarr_session=${app.signCookie(session.token)}` },
            url = `/api/v1/music/albums/${albumId}/representations/setup`,
            query = new URLSearchParams({ editionId, profileId });
          const preview = await app.inject({ url: `${url}?${query}`, headers });
          expect(preview.statusCode).toBe(200);
          expect(preview.json().access.canPrepare).toBe(true);
          const before = await inventory();
          const settingsBefore = await db
            .selectFrom("app_settings")
            .selectAll()
            .orderBy("key")
            .execute();
          const canonical = async () => ({
            profiles: await db
              .selectFrom("representation_profiles")
              .selectAll()
              .orderBy("id")
              .execute(),
            roots: await db.selectFrom("root_folders").selectAll().orderBy("id").execute(),
            tracks: await db.selectFrom("tracks").selectAll().orderBy("id").execute(),
            policies: await db.selectFrom("policy_assignments").selectAll().orderBy("id").execute(),
            history: await db.selectFrom("policy_revisions").selectAll().orderBy("id").execute(),
          });
          const canonicalBefore = await canonical();
          const authorize = actual.authorizeDatabaseMutation.bind(actual);
          let grants = 0;
          vi.spyOn(actual, "authorizeDatabaseMutation").mockImplementation(
            async (writer, operation) => {
              const grant = await authorize(writer, operation);
              if (operation === "music.rendition.prepare" && ++grants === 5) {
                expect(grant).not.toBeNull();
                if (kind === "Observe") await new RuntimeModeService(writer).setObserve(true);
                else if (kind === "profile")
                  await new RepresentationProfileRepository(writer).update(profileId, {
                    name: "Late profile",
                  });
                else if (kind === "root")
                  await writer
                    .updateTable("root_folders")
                    .set({ path: "/disposable/late-root" })
                    .where("id", "=", roots[0]!)
                    .execute();
                else if (kind === "track")
                  await writer
                    .updateTable("tracks")
                    .set({ title: "Late track" })
                    .where("album_edition_id", "=", editionId)
                    .execute();
                else if (kind === "policy")
                  await new PolicyRepository(writer).setFields(
                    { scopeType: "library", scopeId: roots[0]! },
                    { requireComplete: false }
                  );
                else {
                  const key =
                    kind === "malformed-mode" ? "runtime.mode" : "runtime.denyAllSideEffects";
                  const value = kind === "malformed-mode" ? "invalid" : "true";
                  await writer
                    .insertInto("app_settings")
                    .values({ key, value, updated_at: new Date().toISOString() })
                    .onConflict((oc) => oc.column("key").doUpdateSet({ value }))
                    .execute();
                }
              }
              return grant;
            }
          );
          const response = await app.inject({
            method: "POST",
            url,
            headers,
            payload: { editionId, profileId, expectedRevision: preview.json().revision },
          });
          const denied = ["Observe", "malformed-mode", "deny-all"].includes(kind);
          expect(response.statusCode).toBe(denied ? 503 : 409);
          expect(response.json().code).toBe(denied ? "EFFECT_DENIED" : "CONFLICT");
          expect(grants).toBe(5);
          expect(await inventory()).toEqual(before);
          expect(await canonical()).toEqual(canonicalBefore);
          expect(await db.selectFrom("app_settings").selectAll().orderBy("key").execute()).toEqual(
            settingsBefore
          );
        } finally {
          await app.close();
          await actual.stop();
          const relative = path.relative(path.resolve(tmpdir()), path.resolve(folder));
          if (
            !relative ||
            relative.startsWith("..") ||
            path.isAbsolute(relative) ||
            !path.basename(folder).startsWith("mediarr-rendition-setup-")
          )
            throw new Error("Unsafe fixture cleanup");
          await rm(folder, { recursive: true, force: true });
        }
      }
    );
    it.each(["repeated", "profile-removed"])(
      "exposes authenticated bounded preview and %s refusal, keeping Observe and activation closed",
      async (refusal) => {
        const db = ctx.handle.db,
          folder = await mkdtemp(path.join(tmpdir(), "mediarr-rendition-setup-"));
        const actual = createRuntime(db, { dataDir: folder });
        const app = await buildApp({
          config: loadConfig({
            MEDIARR_ENV: "test",
            MEDIARR_DATA_DIR: folder,
            MEDIARR_LOG_LEVEL: "error",
          }),
          dbHandle: ctx.handle,
          runtime: actual,
          webDistDir: path.join(folder, "no-web"),
        });
        try {
          await app.ready();
          await actual.mode.setObserve(true);
          const session = await createSession(db, actorUserId, {}),
            headers = { cookie: `mediarr_session=${app.signCookie(session.token)}` };
          const url = `/api/v1/music/albums/${albumId}/representations/setup`;
          const query = new URLSearchParams({ editionId, profileId });
          expect((await app.inject({ url: `${url}?${query}` })).statusCode).toBe(401);
          const preview = await app.inject({ url: `${url}?${query}`, headers });
          expect(preview.statusCode).toBe(200);
          expect(preview.json().access.canPrepare).toBe(false);
          expect(JSON.stringify(preview.json())).not.toContain("/disposable/");
          const payload = { editionId, profileId, expectedRevision: preview.json().revision };
          expect((await app.inject({ method: "POST", url, headers, payload })).statusCode).toBe(
            503
          );
          expect((await inventory()).slots).toEqual([]);
          expect(
            (await app.inject({ url: `${url}?${query}&unsafe=true`, headers })).statusCode
          ).toBe(400);
          await actual.mode.setObserve(false);
          await db
            .updateTable("users")
            .set({ role: "user" })
            .where("id", "=", actorUserId)
            .execute();
          expect((await app.inject({ url: `${url}?${query}`, headers })).statusCode).toBe(403);
          expect((await app.inject({ method: "POST", url, headers, payload })).statusCode).toBe(
            403
          );
          await db
            .updateTable("users")
            .set({ role: "admin" })
            .where("id", "=", actorUserId)
            .execute();
          await actual.mode.setObserve(false);
          expect(
            (
              await app.inject({
                method: "POST",
                url,
                headers,
                payload: { ...payload, actorUserId },
              })
            ).statusCode
          ).toBe(400);
          if (refusal === "profile-removed") {
            await db.deleteFrom("representation_profiles").where("id", "=", profileId).execute();
            const missing = await app.inject({ method: "POST", url, headers, payload });
            expect(missing.statusCode).toBe(409);
            expect(missing.json().code).toBe("CONFLICT");
            expect((await inventory()).slots).toEqual([]);
            return;
          }
          const prepared = await app.inject({ method: "POST", url, headers, payload });
          expect(prepared.statusCode).toBe(201);
          expect(prepared.json()).toMatchObject({ status: "prepared", canActivate: false });
          expect(
            prepared.json().slots.every((slot: { canAcquire: boolean }) => !slot.canAcquire)
          ).toBe(true);
          expect((await inventory()).jobs).toEqual([]);
          expect((await inventory()).transfers).toEqual([]);
          const before = await inventory();
          const repeat = await app.inject({ method: "POST", url, headers, payload });
          expect(repeat.statusCode).toBe(409);
          expect(repeat.json().code).toBe("CONFLICT");
          expect(await inventory()).toEqual(before);
          const undoUrl = `${url}/undo`;
          const undoReview = await app.inject({ url: undoUrl, headers });
          expect(undoReview.statusCode).toBe(200);
          expect(undoReview.json()).toMatchObject({ albumId, access: { canUndo: true } });
          expect(undoReview.json().slots).toHaveLength(2);
          const undo = await app.inject({
            method: "POST",
            url: undoUrl,
            headers,
            payload: { expectedRevision: undoReview.json().revision },
          });
          expect(undo.statusCode).toBe(200);
          expect(undo.json()).toMatchObject({
            albumId,
            status: "unconfigured",
            slots: [],
            canActivate: false,
          });
          expect((await inventory()).slots).toEqual([]);
          expect((await inventory()).jobs).toEqual([]);
          expect((await inventory()).transfers).toEqual([]);
          expect(
            await db
              .selectFrom("representation_profiles")
              .select("id")
              .where("id", "=", profileId)
              .execute()
          ).toHaveLength(1);
          expect(
            await db.selectFrom("root_folders").select("id").where("id", "in", roots).execute()
          ).toHaveLength(2);
          const fresh = await app.inject({ url: `${url}?${query}`, headers });
          expect(fresh.statusCode).toBe(200);
          expect(
            (
              await app.inject({
                method: "POST",
                url,
                headers,
                payload: { editionId, profileId, expectedRevision: fresh.json().revision },
              })
            ).statusCode
          ).toBe(201);
          expect((await inventory()).slots.map((slot) => slot.id).sort()).not.toEqual(
            before.slots.map((slot) => slot.id).sort()
          );
          const producerFence = await db
            .selectFrom("app_settings")
            .select("value")
            .where("key", "=", "representation.config.write-lock")
            .executeTakeFirstOrThrow();
          const acquisition = await app.inject({
            method: "POST",
            url: `/api/v1/music/albums/${albumId}/acquire`,
            headers,
          });
          expect(acquisition.statusCode).toBe(202);
          expect(
            (
              await db
                .selectFrom("app_settings")
                .select("value")
                .where("key", "=", "representation.config.write-lock")
                .executeTakeFirstOrThrow()
            ).value
          ).not.toBe(producerFence.value);
          const heldReview = await app.inject({ url: undoUrl, headers });
          expect(heldReview.json().access.canUndo).toBe(false);
          const guard = (Reflect.get(actual.commands, "deps") as { guard: MutationGuard }).guard;
          const authorize = guard.authorize.bind(guard);
          const lateMode = vi
            .spyOn(guard, "authorize")
            .mockImplementation(async (operation, risk) => {
              const decision = await authorize(operation, risk);
              if (operation === "music.acquire") await actual.mode.setObserve(true);
              return decision;
            });
          const beforeLateMode = await inventory();
          expect(
            (
              await app.inject({
                method: "POST",
                url: `/api/v1/music/albums/${albumId}/acquire`,
                headers,
              })
            ).statusCode
          ).toBe(503);
          expect(await inventory()).toEqual(beforeLateMode);
          lateMode.mockRestore();
        } finally {
          await app.close();
          await actual.stop();
          const relative = path.relative(path.resolve(tmpdir()), path.resolve(folder));
          if (
            !relative ||
            relative.startsWith("..") ||
            path.isAbsolute(relative) ||
            !path.basename(folder).startsWith("mediarr-rendition-setup-")
          )
            throw new Error("Unsafe fixture cleanup");
          await rm(folder, { recursive: true, force: true });
        }
      }
    );
  }
);
