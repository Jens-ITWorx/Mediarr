import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { testDialects } from "@mediarr/database/testing";
import { createSqliteDb, sql } from "@mediarr/database";
import {
  MusicRepository,
  RootFolderRepository,
  RepresentationProfileRepository,
  PolicyRepository,
  FileAssetRepository,
} from "@mediarr/domain";
import { captureMusicImportBinding, captureMusicRenditionBinding } from "@mediarr/soulseek";
import { JobEngine } from "@mediarr/jobs";
import { loadConfig } from "@mediarr/config";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { readMusicRepresentationReadiness } from "./services/musicRepresentationReadiness.js";

describe.each(await testDialects())(
  "prepared Music configuration readiness [$name]",
  ({ name, create }) => {
    async function fixture() {
      const ctx = await create();
      const db = ctx.handle.db;
      const music = new MusicRepository(db);
      const artist = await music.createArtist({ name: "Prepared artist" });
      const album = await music.addAlbum(artist, {
        title: "Prepared album",
        tracks: [{ disc: 1, track: 1, title: "One" }],
      });
      const root = await new RootFolderRepository(db).create({
        domain: "music",
        path: "/disposable/private-root",
        label: "Lossless root",
      });
      const target = { version: 1 as const, tier: "lossless" as const, codec: "flac" };
      const slot = {
        key: "flac",
        label: "FLAC",
        rootFolderId: root,
        qualityProfileId: null,
        clientTag: null,
        required: true,
        audioTarget: target,
      };
      const profile = await new RepresentationProfileRepository(db).create({
        name: "Prepared audio",
        domain: "music",
        slots: [slot],
      });
      const representation = {
        id: randomUUID(),
        edition_id: album.editionId,
        slot_key: "flac",
        profile_id: profile,
        root_folder_id: root,
        audio_target: JSON.stringify(target),
        configuration_revision: "a".repeat(64),
        status: "prepared" as const,
        created_at: new Date().toISOString(),
      };
      await db.insertInto("music_representations").values(representation).execute();
      return { ...ctx, db, music, album, root, profile, slot, representation };
    }

    it("binds configuration without asserting availability, activating slots or changing old import hashes", async () => {
      const ctx = await fixture();
      try {
        const old = await captureMusicImportBinding(ctx.db, ctx.album.albumId);
        const view = await readMusicRepresentationReadiness(ctx.db, ctx.album.albumId);
        expect(view).toMatchObject({
          albumId: ctx.album.albumId,
          editionId: ctx.album.editionId,
          canActivate: false,
          status: "prepared",
          slots: [
            {
              id: ctx.representation.id,
              status: "prepared",
              canAcquire: false,
              root: { id: ctx.root, label: "Lossless root" },
              target: ctx.slot.audioTarget,
            },
          ],
        });
        expect(view.revision).toMatch(/^[a-f0-9]{64}$/);
        expect(JSON.stringify(view)).not.toContain("/disposable/");
        expect(JSON.stringify(view)).not.toMatch(
          /configuration_revision|physical|filled|availableTracks/
        );
        expect(await captureMusicImportBinding(ctx.db, ctx.album.albumId)).toEqual(old);
        expect(await ctx.db.selectFrom("jobs").selectAll().execute()).toEqual([]);
        expect(await ctx.db.selectFrom("soulseek_transfers").selectAll().execute()).toEqual([]);
      } finally {
        await ctx.cleanup();
      }
    });

    it("reports independent registered track gaps without changing configuration authority", async () => {
      const ctx = await fixture();
      try {
        const second = randomUUID();
        const root = await new RootFolderRepository(ctx.db).create({
          domain: "music",
          path: "/disposable/second-root",
          label: "Second root",
        });
        await ctx.db
          .updateTable("representation_profiles")
          .set({
            slots: JSON.stringify([ctx.slot, { ...ctx.slot, key: "second", rootFolderId: root }]),
          })
          .where("id", "=", ctx.profile)
          .execute();
        await ctx.db
          .insertInto("music_representations")
          .values({ ...ctx.representation, id: second, slot_key: "second", root_folder_id: root })
          .execute();
        const read = () => readMusicRepresentationReadiness(ctx.db, ctx.album.albumId);
        const before = await read();
        expect(before.slots.every((slot) => "tracks" in slot)).toBe(true);
        expect(before.slots).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              id: second,
              tracks: { total: 1, registered: 0, unmapped: 1, registeredMissing: 0 },
            }),
          ])
        );
        const asset = await new FileAssetRepository(ctx.db).upsertByPath({
          path: "/disposable/registered.flac",
          sizeBytes: 10,
        });
        await ctx.db
          .insertInto("track_file_mappings")
          .values({ track_id: ctx.album.trackIds[0]!, file_asset_id: asset.id })
          .execute();
        expect(await read()).toEqual(before);
        await ctx.db
          .insertInto("music_representation_files")
          .values({
            representation_id: ctx.representation.id,
            edition_id: ctx.album.editionId,
            track_id: ctx.album.trackIds[0]!,
            file_asset_id: asset.id,
          })
          .execute();
        const mapped = await read();
        expect(mapped.revision).toBe(before.revision);
        expect(mapped.slots.find((slot) => slot.id === ctx.representation.id)).toMatchObject({
          tracks: { total: 1, registered: 1, unmapped: 0, registeredMissing: 0 },
        });
        expect(mapped.slots.find((slot) => slot.id === second)).toMatchObject({
          tracks: { total: 1, registered: 0, unmapped: 1, registeredMissing: 0 },
        });
        await ctx.db
          .updateTable("file_assets")
          .set({ missing_since: new Date().toISOString() })
          .where("id", "=", asset.id)
          .execute();
        const missing = await read();
        expect(missing.revision).toBe(before.revision);
        expect(missing.slots.find((slot) => slot.id === ctx.representation.id)).toMatchObject({
          canAcquire: false,
          tracks: { total: 1, registered: 1, unmapped: 0, registeredMissing: 1 },
        });
        expect(await ctx.db.selectFrom("jobs").selectAll().execute()).toEqual([]);
      } finally {
        await ctx.cleanup();
      }
    });
    it("reads scoped durable job feedback without changing configuration revisions or leaking payloads", async () => {
      const ctx = await fixture();
      try {
        const target = {
          albumIdentityId: ctx.album.albumId,
          editionId: ctx.album.editionId,
          representationId: ctx.representation.id,
        };
        const binding = await captureMusicRenditionBinding(ctx.db, target);
        const before = await readMusicRepresentationReadiness(ctx.db, ctx.album.albumId);
        const jobId = await new JobEngine(ctx.db).enqueue(
          "music.rendition.acquire",
          {
            version: 1,
            actorUserId: randomUUID(),
            target,
            expectedBindingRevision: binding.revision,
          },
          {
            resourceRef: `music-rendition:${target.representationId}`,
            idempotencyKey: `music-rendition:${target.representationId}`,
          }
        );
        const queued = await readMusicRepresentationReadiness(ctx.db, ctx.album.albumId);
        expect(queued.slots[0]!.latestJob).toEqual({
          id: jobId,
          status: "queued",
          outcome: null,
          fulfilledTracks: null,
        });
        expect(queued.revision).toBe(before.revision);
        await ctx.db
          .updateTable("jobs")
          .set({
            status: "succeeded",
            result: JSON.stringify({
              status: "blocked",
              reason: "/private/SECRET/detail",
              winnerUsername: "private-peer",
              fulfilledTracks: 0,
            }),
          })
          .where("id", "=", jobId)
          .execute();
        const inventory = await ctx.db.selectFrom("jobs").selectAll().execute();
        const held = await readMusicRepresentationReadiness(ctx.db, ctx.album.albumId);
        expect(held.slots[0]!.latestJob).toEqual({
          id: jobId,
          status: "succeeded",
          outcome: "blocked",
          fulfilledTracks: 0,
        });
        expect(held.revision).toBe(before.revision);
        expect(JSON.stringify(held)).not.toMatch(/SECRET|private-peer|actorUserId|bindingRevision/);
        expect(held.slots[0]!.canAcquire).toBe(false);
        expect(await ctx.db.selectFrom("jobs").selectAll().execute()).toEqual(inventory);
        await ctx.db
          .updateTable("jobs")
          .set({ payload: "x".repeat(4097) })
          .where("id", "=", jobId)
          .execute();
        expect(
          (await readMusicRepresentationReadiness(ctx.db, ctx.album.albumId)).slots[0]!.latestJob
        ).toEqual({ id: jobId, status: "needs_review", outcome: null, fulfilledTracks: null });
      } finally {
        await ctx.cleanup();
      }
    });

    it("accepts a compatible tier-only policy without inventing an exact codec", async () => {
      const ctx = await fixture();
      try {
        await new PolicyRepository(ctx.db).setFields(
          { scopeType: "domain", scopeId: "music" },
          { renditionTarget: { version: 1, tier: "lossless" } }
        );
        expect((await readMusicRepresentationReadiness(ctx.db, ctx.album.albumId)).status).toBe(
          "prepared"
        );
        await new PolicyRepository(ctx.db).setFields(
          { scopeType: "domain", scopeId: "music" },
          { renditionTarget: { version: 1, tier: "lossless", codec: "alac" } }
        );
        expect((await readMusicRepresentationReadiness(ctx.db, ctx.album.albumId)).status).toBe(
          "needs_review"
        );
        const broad = { version: 1, tier: "lossless" };
        await ctx.db
          .updateTable("music_representations")
          .set({ audio_target: JSON.stringify(broad) })
          .execute();
        await ctx.db
          .updateTable("representation_profiles")
          .set({ slots: JSON.stringify([{ ...ctx.slot, audioTarget: broad }]) })
          .execute();
        expect((await readMusicRepresentationReadiness(ctx.db, ctx.album.albumId)).status).toBe(
          "needs_review"
        );
      } finally {
        await ctx.cleanup();
      }
    });

    it.each(["shared-tag", "tag-key", "case-key", "case-tag"])(
      "holds ambiguous %s routing across distinct slots",
      async (kind) => {
        const ctx = await fixture();
        try {
          const slots =
            kind === "case-key"
              ? [ctx.slot, { ...ctx.slot, key: ctx.slot.key.toUpperCase(), clientTag: "other" }]
              : kind === "case-tag"
                ? [
                    { ...ctx.slot, clientTag: "audio" },
                    { ...ctx.slot, key: "other", clientTag: "AUDIO" },
                  ]
                : kind === "shared-tag"
                  ? [
                      { ...ctx.slot, clientTag: "audio" },
                      { ...ctx.slot, key: "other", clientTag: "audio" },
                    ]
                  : [
                      { ...ctx.slot, clientTag: "other" },
                      { ...ctx.slot, key: "other" },
                    ];
          await ctx.db
            .updateTable("representation_profiles")
            .set({ slots: JSON.stringify(slots) })
            .execute();
          expect((await readMusicRepresentationReadiness(ctx.db, ctx.album.albumId)).status).toBe(
            "needs_review"
          );
        } finally {
          await ctx.cleanup();
        }
      }
    );

    it("reports no configuration without backfilling a legacy slot", async () => {
      const ctx = await fixture();
      try {
        await ctx.db.deleteFrom("music_representations").execute();
        expect(await readMusicRepresentationReadiness(ctx.db, ctx.album.albumId)).toMatchObject({
          status: "unconfigured",
          slots: [],
          canActivate: false,
        });
        expect(await ctx.db.selectFrom("music_representations").selectAll().execute()).toEqual([]);
      } finally {
        await ctx.cleanup();
      }
    });

    it.each(["domain", "library", "representation"] as const)(
      "keeps two same-edition goals and roots distinct under %s policy without filling either slot",
      async (scopeType) => {
        const ctx = await fixture();
        try {
          const root = await new RootFolderRepository(ctx.db).create({
            domain: "music",
            path: "/disposable/lossy",
            label: "Lossy root",
          });
          const target = { version: 1 as const, tier: "lossy" as const, codec: "mp3" };
          const lossyId = randomUUID();
          const lossy = { ...ctx.slot, key: "mp3", rootFolderId: root, audioTarget: target };
          await new RepresentationProfileRepository(ctx.db).update(ctx.profile, {
            slots: [ctx.slot, lossy],
          });
          await ctx.db
            .insertInto("music_representations")
            .values({
              ...ctx.representation,
              id: lossyId,
              slot_key: "mp3",
              root_folder_id: root,
              audio_target: JSON.stringify(target),
            })
            .execute();
          await new PolicyRepository(ctx.db).setFields(
            {
              scopeType,
              scopeId: scopeType === "domain" ? "music" : scopeType === "library" ? root : lossyId,
            },
            { minFormatTier: "lossy" }
          );
          const view = await readMusicRepresentationReadiness(ctx.db, ctx.album.albumId);
          expect(view.status).toBe("prepared");
          expect(view.slots.map((s) => [s.key, s.root?.id, s.target?.codec]).sort()).toEqual([
            ["flac", ctx.root, "flac"],
            ["mp3", root, "mp3"],
          ]);
          expect(view.slots.every((s) => s.canAcquire === false)).toBe(true);
          expect(view.slots.find((s) => s.id === lossyId)).toMatchObject({
            quality: {
              requireComplete: { value: true, source: "default" },
              minFormatTier: { value: "lossy", source: scopeType },
            },
          });
          expect(view.slots.find((s) => s.id === ctx.representation.id)).toMatchObject({
            quality: {
              minFormatTier: {
                value: scopeType === "domain" ? "lossy" : "lossless",
                source: scopeType === "domain" ? "domain" : "default",
              },
            },
          });
          await new PolicyRepository(ctx.db).setFields(
            {
              scopeType,
              scopeId: scopeType === "domain" ? "music" : scopeType === "library" ? root : lossyId,
            },
            { minFormatTier: "lossless" }
          );
          const changed = await readMusicRepresentationReadiness(ctx.db, ctx.album.albumId);
          expect(changed.revision).not.toBe(view.revision);
          expect(changed.status).toBe("needs_review");
          expect(changed.slots.find((slot) => slot.id === lossyId)?.canAcquire).toBe(false);
          expect(changed.slots.find((s) => s.id === lossyId)).toMatchObject({
            reason: "policy_conflict",
            quality: { minFormatTier: { value: "lossless", source: scopeType } },
          });
          expect(
            await ctx.db.selectFrom("music_representation_files").selectAll().execute()
          ).toEqual([]);
        } finally {
          await ctx.cleanup();
        }
      }
    );

    it("refuses a changed selected edition rather than rebinding a prepared slot", async () => {
      const ctx = await fixture();
      try {
        const edition = await ctx.db
          .selectFrom("album_editions")
          .selectAll()
          .where("id", "=", ctx.album.editionId)
          .executeTakeFirstOrThrow();
        const track = await ctx.db
          .selectFrom("tracks")
          .selectAll()
          .where("id", "=", ctx.album.trackIds[0]!)
          .executeTakeFirstOrThrow();
        const next = randomUUID();
        await ctx.db
          .updateTable("album_editions")
          .set({ is_default: 0 })
          .where("id", "=", edition.id)
          .execute();
        await ctx.db
          .insertInto("album_editions")
          .values({ ...edition, id: next, is_default: 1 })
          .execute();
        await ctx.db
          .insertInto("tracks")
          .values({ ...track, id: randomUUID(), album_edition_id: next })
          .execute();
        expect(await readMusicRepresentationReadiness(ctx.db, ctx.album.albumId)).toMatchObject({
          editionId: next,
          status: "needs_review",
          slots: [{ id: ctx.representation.id, reason: "edition_changed", canAcquire: false }],
        });
        expect((await ctx.db.selectFrom("music_representations").selectAll().execute())[0]).toEqual(
          ctx.representation
        );
      } finally {
        await ctx.cleanup();
      }
    });

    it("admits at most 64 prepared configuration rows and never truncates overflow into readiness", async () => {
      const ctx = await fixture();
      try {
        const extra = Array.from({ length: 63 }, (_, i) => ({ ...ctx.slot, key: `slot-${i}` }));
        await new RepresentationProfileRepository(ctx.db).update(ctx.profile, {
          slots: [ctx.slot, ...extra],
        });
        await ctx.db
          .insertInto("music_representations")
          .values(
            extra.map((slot) => ({ ...ctx.representation, id: randomUUID(), slot_key: slot.key }))
          )
          .execute();
        expect(await readMusicRepresentationReadiness(ctx.db, ctx.album.albumId)).toMatchObject({
          status: "prepared",
          slots: expect.any(Array),
        });
        expect(
          (await readMusicRepresentationReadiness(ctx.db, ctx.album.albumId)).slots
        ).toHaveLength(64);
        await ctx.db
          .insertInto("music_representations")
          .values({ ...ctx.representation, id: randomUUID(), slot_key: "overflow" })
          .execute();
        expect(await readMusicRepresentationReadiness(ctx.db, ctx.album.albumId)).toMatchObject({
          status: "needs_review",
          reason: "limit_exceeded",
          slots: [],
          canActivate: false,
        });
      } finally {
        await ctx.cleanup();
      }
    });

    it("keeps one snapshot while another connection changes profile and root together", async () => {
      const ctx = await fixture();
      const asset = await new FileAssetRepository(ctx.db).upsertByPath({
        path: "/disposable/concurrent-registered.flac",
        sizeBytes: 10,
      });
      const second =
        name === "sqlite"
          ? createSqliteDb(
              (
                await sql<{ name: string; file: string }>`pragma database_list`.execute(ctx.db)
              ).rows.find((f) => f.name === "main")!.file
            )
          : null;
      // The PostgreSQL pool leases a different connection while the read transaction is held.
      const writer = second?.db ?? ctx.db;
      let selection: object | undefined;
      let written = false;
      const observed = ctx.db.withPlugin({
        transformQuery({ node, queryId }) {
          if (
            node.kind === "SelectQueryNode" &&
            node.from?.froms.some(
              (from) =>
                from.kind === "TableNode" &&
                (from as { kind: "TableNode"; table: { identifier: { name: string } } }).table
                  .identifier.name === "representation_profiles"
            )
          )
            selection = queryId;
          return node;
        },
        async transformResult({ result, queryId }) {
          if (!written && queryId === selection) {
            written = true;
            await writer.transaction().execute(async (trx) => {
              await trx
                .updateTable("root_folders")
                .set({ label: "Changed root" })
                .where("id", "=", ctx.root)
                .execute();
              await trx
                .updateTable("representation_profiles")
                .set({ slots: JSON.stringify([{ ...ctx.slot, clientTag: "changed" }]) })
                .where("id", "=", ctx.profile)
                .execute();
              await trx
                .insertInto("music_representation_files")
                .values({
                  representation_id: ctx.representation.id,
                  edition_id: ctx.album.editionId,
                  track_id: ctx.album.trackIds[0]!,
                  file_asset_id: asset.id,
                })
                .execute();
            });
          }
          return result;
        },
      });
      try {
        const before = await readMusicRepresentationReadiness(ctx.db, ctx.album.albumId);
        expect(await readMusicRepresentationReadiness(observed, ctx.album.albumId)).toEqual(before);
        expect(written).toBe(true);
        const after = await readMusicRepresentationReadiness(ctx.db, ctx.album.albumId);
        expect(after.revision).not.toBe(before.revision);
        expect(after.slots[0]?.root?.label).toBe("Changed root");
        expect(before.slots[0]?.tracks).toEqual({
          total: 1,
          registered: 0,
          unmapped: 1,
          registeredMissing: 0,
        });
        expect(after.slots[0]?.tracks).toEqual({
          total: 1,
          registered: 1,
          unmapped: 0,
          registeredMissing: 0,
        });
      } finally {
        await second?.destroy();
        await ctx.cleanup();
      }
    });

    it.skipIf(name !== "postgres")(
      "refuses a caller transaction without repeatable-read isolation",
      async () => {
        const ctx = await fixture();
        try {
          await expect(
            ctx.db
              .transaction()
              .execute((trx) => readMusicRepresentationReadiness(trx, ctx.album.albumId))
          ).rejects.toMatchObject({ statusCode: 409 });
          expect(
            await ctx.db
              .transaction()
              .setIsolationLevel("repeatable read")
              .execute((trx) => readMusicRepresentationReadiness(trx, ctx.album.albumId))
          ).toMatchObject({ status: "prepared" });
        } finally {
          await ctx.cleanup();
        }
      }
    );

    it.each(["root", "profile", "policy", "configuration", "tracks"])(
      "invalidates the reviewed revision on %s changes",
      async (field) => {
        const ctx = await fixture();
        try {
          const before = await readMusicRepresentationReadiness(ctx.db, ctx.album.albumId);
          if (field === "root")
            await ctx.db
              .updateTable("root_folders")
              .set({ path: "/disposable/other" })
              .where("id", "=", ctx.root)
              .execute();
          if (field === "profile")
            await new RepresentationProfileRepository(ctx.db).update(ctx.profile, {
              slots: [{ ...ctx.slot, clientTag: "other" }],
            });
          if (field === "policy")
            await new PolicyRepository(ctx.db).setFields(
              { scopeType: "domain", scopeId: "music" },
              { preferredPeers: ["peer"] }
            );
          if (field === "configuration")
            await ctx.db
              .updateTable("music_representations")
              .set({ configuration_revision: "b".repeat(64) })
              .execute();
          if (field === "tracks")
            await ctx.db
              .updateTable("tracks")
              .set({ title: "Changed" })
              .where("id", "=", ctx.album.trackIds[0]!)
              .execute();
          const after = await readMusicRepresentationReadiness(ctx.db, ctx.album.albumId);
          expect(after.revision).not.toBe(before.revision);
          expect(after.canActivate).toBe(false);
        } finally {
          await ctx.cleanup();
        }
      }
    );

    it.each([
      "root-domain",
      "root-control",
      "target",
      "profile-target",
      "profile-domain",
      "profile-json",
      "duplicate-key",
      "too-many-slots",
      "configuration",
    ])("holds malformed or inconsistent %s instead of guessing", async (field) => {
      const ctx = await fixture();
      try {
        if (field === "root-domain")
          await ctx.db.updateTable("root_folders").set({ domain: "movie" }).execute();
        if (field === "root-control")
          await ctx.db.updateTable("root_folders").set({ path: "/private\nroot" }).execute();
        if (field === "target")
          await ctx.db
            .updateTable("music_representations")
            .set({ audio_target: '{"version":1,"tier":"lossy","codec":"flac"}' })
            .execute();
        if (field === "profile-target")
          await ctx.db
            .updateTable("representation_profiles")
            .set({ slots: JSON.stringify([{ ...ctx.slot, audioTarget: undefined }]) })
            .execute();
        if (field === "profile-domain")
          await ctx.db.updateTable("representation_profiles").set({ domain: "movie" }).execute();
        if (field === "profile-json")
          await ctx.db.updateTable("representation_profiles").set({ slots: "{" }).execute();
        if (field === "duplicate-key")
          await ctx.db
            .updateTable("representation_profiles")
            .set({ slots: JSON.stringify([ctx.slot, ctx.slot]) })
            .execute();
        if (field === "too-many-slots")
          await ctx.db
            .updateTable("representation_profiles")
            .set({
              slots: JSON.stringify(
                Array.from({ length: 65 }, (_, i) => ({ ...ctx.slot, key: `slot-${i}` }))
              ),
            })
            .execute();
        if (field === "configuration")
          await ctx.db
            .updateTable("music_representations")
            .set({ configuration_revision: "not-a-revision" })
            .execute();
        const view = await readMusicRepresentationReadiness(ctx.db, ctx.album.albumId);
        expect(view).toMatchObject({
          status: "needs_review",
          canActivate: false,
          slots: [{ status: "needs_review", canAcquire: false }],
        });
        expect(JSON.stringify(view)).not.toContain("/private");
      } finally {
        await ctx.cleanup();
      }
    });

    it("refuses an explicit slot goal conflicting with inherited policy without weakening lossless minimum", async () => {
      const ctx = await fixture();
      try {
        const lossy = { version: 1, tier: "lossy", codec: "mp3" };
        await ctx.db
          .updateTable("music_representations")
          .set({ audio_target: JSON.stringify(lossy) })
          .execute();
        await ctx.db
          .updateTable("representation_profiles")
          .set({ slots: JSON.stringify([{ ...ctx.slot, audioTarget: lossy }]) })
          .execute();
        expect((await readMusicRepresentationReadiness(ctx.db, ctx.album.albumId)).status).toBe(
          "needs_review"
        );
        await new PolicyRepository(ctx.db).setFields(
          { scopeType: "domain", scopeId: "music" },
          { minFormatTier: "lossy" }
        );
        expect((await readMusicRepresentationReadiness(ctx.db, ctx.album.albumId)).status).toBe(
          "prepared"
        );
        await new PolicyRepository(ctx.db).setFields(
          { scopeType: "entity", scopeId: ctx.album.albumId },
          { renditionTarget: { version: 1, tier: "lossless", codec: "flac" } }
        );
        expect((await readMusicRepresentationReadiness(ctx.db, ctx.album.albumId)).status).toBe(
          "needs_review"
        );
      } finally {
        await ctx.cleanup();
      }
    });

    it("serves authenticated read-only diagnostics in Observe and refuses any activation command", async () => {
      const ctx = await fixture();
      const dir = await mkdtemp(path.join(tmpdir(), "music-prepared-readiness-"));
      const runtime = createRuntime(ctx.db, { dataDir: dir });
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
        const url = `/api/v1/music/albums/${ctx.album.albumId}/representations/readiness`;
        expect((await app.inject({ url })).statusCode).toBe(401);
        const setup = await app.inject({
          method: "POST",
          url: "/api/v1/auth/setup",
          payload: { username: "admin", password: "correct-horse-battery" },
        });
        expect(setup.statusCode).toBe(200);
        const headers = {
          cookie: `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`,
        };
        expect(await runtime.mode.setObserve(true)).toMatchObject({ observe: true });
        const response = await app.inject({ url, headers });
        expect(response.statusCode, response.body).toBe(200);
        expect(response.json()).toMatchObject({ status: "prepared", canActivate: false });
        await ctx.db.updateTable("users").set({ role: "user" }).execute();
        expect((await app.inject({ url, headers })).statusCode).toBe(200);
        if (name === "sqlite") {
          const legacy = await captureMusicImportBinding(ctx.db, ctx.album.albumId);
          const before = await ctx.db.selectFrom("music_representations").selectAll().execute();
          const mappings = await ctx.db
            .selectFrom("music_representation_files")
            .selectAll()
            .execute();
          const trackId = ctx.album.trackIds[0]!;
          await sql`update tracks set title = cast(${"One"} as blob) where id = ${trackId}`.execute(
            ctx.db
          );
          const held = await app.inject({ url, headers });
          expect(held.statusCode, held.body).toBe(200);
          expect(held.json()).toMatchObject({
            status: "needs_review",
            reason: "edition_unavailable",
            canActivate: false,
            slots: [],
          });
          expect(held.body).not.toContain("/disposable");
          await expect(captureMusicImportBinding(ctx.db, ctx.album.albumId)).rejects.toThrow(
            "Music import track positions are ambiguous; review the target"
          );
          expect(await ctx.db.selectFrom("music_representations").selectAll().execute()).toEqual(
            before
          );
          expect(
            await ctx.db.selectFrom("music_representation_files").selectAll().execute()
          ).toEqual(mappings);
          await ctx.db
            .updateTable("tracks")
            .set({ title: "One" })
            .where("id", "=", trackId)
            .execute();
          expect((await app.inject({ url, headers })).json()).toEqual(response.json());
          expect(await captureMusicImportBinding(ctx.db, ctx.album.albumId)).toEqual(legacy);
        }
        expect((await app.inject({ method: "POST", url, headers, payload: {} })).statusCode).toBe(
          503
        );
        await runtime.mode.setObserve(false);
        expect((await app.inject({ method: "POST", url, headers, payload: {} })).statusCode).toBe(
          404
        );
        expect((await app.inject({ url: `${url}?unsafe=true`, headers })).statusCode).toBe(400);
        const policies = new PolicyRepository(ctx.db);
        const beforePolicyReads = await ctx.db
          .selectFrom("music_representations")
          .selectAll()
          .execute();
        await policies.setFields(
          { scopeType: "global", scopeId: null },
          { ignoredPeers: ["private-peer-never-project"], preferredPeers: ["private-preference"] }
        );
        await policies.setFields(
          { scopeType: "library", scopeId: ctx.root },
          { minFormatTier: "lossy", requireComplete: false }
        );
        await policies.setFields(
          { scopeType: "representation", scopeId: ctx.representation.id },
          { renditionTarget: ctx.slot.audioTarget }
        );
        await runtime.mode.setObserve(true);
        const policyRead = await app.inject({ url, headers });
        expect(policyRead.statusCode, policyRead.body).toBe(200);
        expect(policyRead.json().slots[0]).toMatchObject({
          canAcquire: false,
          quality: {
            requireComplete: { value: false, source: "library" },
            minFormatTier: { value: "lossy", source: "library" },
            renditionTarget: { value: ctx.slot.audioTarget, source: "representation" },
          },
        });
        expect(policyRead.body).not.toMatch(
          /private-peer|private-preference|assignmentId|scopeId|overrides|\/disposable/
        );
        await policies.setFields(
          { scopeType: "representation", scopeId: ctx.representation.id },
          { minFormatTier: "unknown" }
        );
        const invalidRead = await app.inject({ url, headers });
        expect(invalidRead.statusCode, invalidRead.body).toBe(200);
        expect(invalidRead.json()).toMatchObject({
          status: "needs_review",
          reason: "policy_invalid",
        });
        expect(invalidRead.json().slots[0].quality).toBeUndefined();
        expect(await ctx.db.selectFrom("music_representations").selectAll().execute()).toEqual(
          beforePolicyReads
        );
        expect(
          (
            await app.inject({
              url: `/api/v1/music/albums/${randomUUID()}/representations/readiness`,
              headers,
            })
          ).statusCode
        ).toBe(404);
        expect(await ctx.db.selectFrom("jobs").selectAll().execute()).toEqual([]);
        expect(await ctx.db.selectFrom("soulseek_transfers").selectAll().execute()).toEqual([]);
      } finally {
        await runtime.stop();
        await app.close();
        await ctx.cleanup();
        await rm(dir, { recursive: true, force: true });
      }
    });
  }
);
