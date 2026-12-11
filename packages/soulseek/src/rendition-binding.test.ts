import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as database from "@mediarr/database";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { createSqliteDb, isPostgresDb, sql, type Db } from "@mediarr/database";
import {
  FileAssetRepository,
  MusicRepository,
  PolicyRepository,
  RepresentationProfileRepository,
  RootFolderRepository,
  withMusicRepresentationWrite,
  hasMusicRepresentationWriteAdmission,
} from "@mediarr/domain";
import { captureMusicImportBinding, assertMusicImportBinding } from "./binding.js";
import { readMusicRenditionTrackState } from "./rendition-wanted.js";
import {
  readMusicQualityPolicy,
  assertMusicQualityPolicy,
  readMusicRenditionDesiredPolicy,
  readMusicRenditionQualityPolicy,
} from "./quality-policy.js";
import {
  captureMusicRenditionBinding,
  assertMusicRenditionBinding,
  MusicRenditionBindingError,
  validateSavedMusicRenditionBinding,
} from "./rendition-binding.js";

const flac = { version: 1 as const, tier: "lossless" as const, codec: "flac" };
const mp3 = { version: 1 as const, tier: "lossy" as const, codec: "mp3" };
describe.each(await testDialects())(
  "read-only exact prepared rendition binding [$name]",
  ({ name, create }) => {
    let ctx: TestDbContext, db: Db;
    let artistId: string,
      albumId: string,
      editionId: string,
      representationId: string,
      profileId: string,
      rootId: string;
    let slots: {
      key: string;
      label: string;
      rootFolderId: string;
      qualityProfileId: null;
      clientTag: string | null;
      required: boolean;
      audioTarget: typeof flac | typeof mp3;
    }[];
    beforeEach(async () => {
      ctx = await create();
      db = ctx.handle.db;
      const music = new MusicRepository(db);
      artistId = await music.createArtist({ name: "Bound rendition artist" });
      const album = await music.addAlbum(artistId, {
        title: "One edition",
        releaseYear: 2024,
        tracks: [
          { disc: 1, track: 1, title: "One", durationSeconds: 60 },
          { disc: 1, track: 2, title: "Two" },
        ],
      });
      albumId = album.albumId;
      editionId = album.editionId;
      rootId = await new RootFolderRepository(db).create({
        domain: "music",
        path: "/disposable/private/flac",
        label: "FLAC root",
      });
      slots = [
        {
          key: "flac",
          label: "FLAC",
          rootFolderId: rootId,
          qualityProfileId: null,
          clientTag: "music-flac",
          required: true,
          audioTarget: flac,
        },
      ];
      profileId = await new RepresentationProfileRepository(db).create({
        domain: "music",
        name: "Audio renditions",
        slots,
      });
      representationId = randomUUID();
      await db
        .insertInto("music_representations")
        .values({
          id: representationId,
          edition_id: editionId,
          profile_id: profileId,
          root_folder_id: rootId,
          slot_key: "flac",
          audio_target: JSON.stringify(flac),
          configuration_revision: "a".repeat(64),
          status: "prepared",
          created_at: new Date().toISOString(),
        })
        .execute();
    });
    afterEach(async () => ctx.cleanup());
    const target = () => ({ albumIdentityId: albumId, editionId, representationId });
    const capture = (connection = db) => captureMusicRenditionBinding(connection, target());
    it("reviews future-root policy with representation overrides without changing legacy bindings", async () => {
      const futureRoot = await new RootFolderRepository(db).create({
        domain: "music",
        path: "/disposable/future",
        label: "Future",
      });
      const policy = new PolicyRepository(db);
      await policy.setFields(
        { scopeType: "library", scopeId: futureRoot },
        { minFormatTier: "lossy", ignoredPeers: ["future-peer"] }
      );
      await policy.setFields(
        { scopeType: "representation", scopeId: representationId },
        { requireComplete: false }
      );
      const legacy = await capture();
      const desired = await readMusicRenditionDesiredPolicy(db, legacy, representationId, futureRoot);
      expect(desired.policy).toMatchObject({
        minFormatTier: "lossy",
        requireComplete: false,
        ignoredPeers: ["future-peer"],
      });
      expect(desired.descriptor).toMatchObject({ libraryId: futureRoot, representationId });
      expect(desired.provenance.ignoredPeers).toMatchObject({
        scopeType: "library",
        scopeId: futureRoot,
      });
      expect(desired.provenance.requireComplete).toMatchObject({
        scopeType: "representation",
        scopeId: representationId,
      });
      await expect(
        readMusicRenditionQualityPolicy(db, legacy, representationId, futureRoot)
      ).rejects.toThrow(/quality policy/);
      expect(await capture()).toEqual(legacy);
    });
    it("rejects unknown, foreign-domain and cross-edition future policy targets", async () => {
      const legacy = await capture();
      const movieRoot = await new RootFolderRepository(db).create({
        domain: "movie",
        path: "/disposable/movie",
        label: "Movie",
      });
      for (const root of [randomUUID(), movieRoot])
        await expect(
          readMusicRenditionDesiredPolicy(db, legacy, representationId, root)
        ).rejects.toThrow();
      await expect(
        readMusicRenditionDesiredPolicy(db, legacy, randomUUID(), rootId)
      ).rejects.toThrow();
      await expect(
        readMusicRenditionDesiredPolicy(
          db,
          { ...legacy, editionId: await alternate() },
          representationId,
          rootId
        )
      ).rejects.toThrow();
    });
    it("admits a future policy read only through a consistent snapshot or matching Music writer", async () => {
      const legacy = await capture();
      const scope = { albumId, editionId, representationId };
      const admitted = await withMusicRepresentationWrite(db, scope, (trx) =>
        readMusicRenditionDesiredPolicy(trx, legacy, representationId, rootId)
      );
      expect(admitted).toEqual(legacy.quality);
      if (name === "postgres")
        await db
          .transaction()
          .setIsolationLevel("read committed")
          .execute(async (trx) => {
            await expect(
              readMusicRenditionDesiredPolicy(trx, legacy, representationId, rootId)
            ).rejects.toThrow(/quality policy/);
          });
    });
    async function profile(changed = slots) {
      await db
        .updateTable("representation_profiles")
        .set({ slots: JSON.stringify(changed) })
        .where("id", "=", profileId)
        .execute();
    }
    async function alternate() {
      const row = await db
        .selectFrom("album_editions")
        .selectAll()
        .where("id", "=", editionId)
        .executeTakeFirstOrThrow();
      const id = randomUUID();
      await db
        .insertInto("album_editions")
        .values({ ...row, id, is_default: 0 })
        .execute();
      await new MusicRepository(db).addTracks(id, [
        { disc: 1, track: 1, title: "Alternate content" },
      ]);
      return id;
    }

    it("captures content/config/policy separately and never grants activation, acquisition or writes", async () => {
      const writes: string[] = [];
      const guarded = db.withPlugin({
        transformQuery({ node }) {
          if (["UpdateQueryNode", "InsertQueryNode", "DeleteQueryNode"].includes(node.kind))
            writes.push(node.kind);
          return node;
        },
        async transformResult({ result }) {
          return result;
        },
      });
      const legacy = await captureMusicImportBinding(db, albumId);
      const binding = await capture(guarded);
      expect(validateSavedMusicRenditionBinding(binding)).toBe(binding);
      expect(() =>
        validateSavedMusicRenditionBinding({
          ...binding,
          quality: {
            ...binding.quality,
            policy: { ...binding.quality.policy, renditionTarget: undefined },
          },
        })
      ).toThrow(MusicRenditionBindingError);
      expect(binding).toMatchObject({
        version: 2,
        albumIdentityId: albumId,
        editionId,
        representationId,
        contentRevision: legacy.revision,
        preparedConfigurationRevision: "a".repeat(64),
        profileId,
        slotKey: "flac",
        root: { id: rootId, path: "/disposable/private/flac", label: "FLAC root" },
        routing: { clientTag: "music-flac", required: true },
        audioGoal: flac,
        status: "prepared",
        canActivate: false,
        canAcquire: false,
      });
      expect(binding.tracks).toEqual(legacy.tracks);
      expect(binding.quality.descriptor).toEqual({
        domain: "music",
        sourceId: `artist:${artistId}`,
        entityId: albumId,
        editionId,
        libraryId: rootId,
        representationId,
      });
      expect(binding.revision).toMatch(/^[a-f0-9]{64}$/);
      expect(binding.configurationRevision).toMatch(/^[a-f0-9]{64}$/);
      await expect(assertMusicRenditionBinding(guarded, binding)).resolves.toBeUndefined();
      expect(writes).toEqual([]);
      for (const table of [
        "jobs",
        "soulseek_transfers",
        "music_representation_files",
        "file_assets",
      ] as const)
        expect(await db.selectFrom(table).selectAll().execute()).toEqual([]);
    });

    it("leaves v1 binding and policy JSON/hash byte-for-byte unchanged", async () => {
      const beforeBinding = await captureMusicImportBinding(db, albumId);
      const beforePolicy = await readMusicQualityPolicy(db, beforeBinding);
      const bindingJson = JSON.stringify(beforeBinding),
        policyJson = JSON.stringify(beforePolicy);
      await new PolicyRepository(db).setFields(
        { scopeType: "representation", scopeId: representationId },
        { ignoredPeers: ["slot peer"] }
      );
      await capture();
      expect(JSON.stringify(await captureMusicImportBinding(db, albumId))).toBe(bindingJson);
      expect(JSON.stringify(await readMusicQualityPolicy(db, beforeBinding))).toBe(policyJson);
      await expect(assertMusicImportBinding(db, beforeBinding)).resolves.toBeUndefined();
      await expect(
        assertMusicQualityPolicy(db, beforeBinding, beforePolicy)
      ).resolves.toBeUndefined();
    });

    it("same-edition FLAC/MP3 goals in separate roots stay distinct with explicit representation overrides", async () => {
      const root = await new RootFolderRepository(db).create({
        domain: "music",
        path: "/disposable/private/mp3",
        label: "MP3 root",
      });
      const lossyId = randomUUID();
      await profile([
        ...slots,
        {
          ...slots[0]!,
          key: "mp3",
          label: "MP3",
          rootFolderId: root,
          clientTag: "music-mp3",
          audioTarget: mp3,
        },
      ]);
      await db
        .insertInto("music_representations")
        .values({
          id: lossyId,
          edition_id: editionId,
          profile_id: profileId,
          root_folder_id: root,
          slot_key: "mp3",
          audio_target: JSON.stringify(mp3),
          configuration_revision: "b".repeat(64),
          status: "prepared",
          created_at: new Date().toISOString(),
        })
        .execute();
      const repo = new PolicyRepository(db);
      await repo.setFields(
        { scopeType: "domain", scopeId: "music" },
        { minFormatTier: "lossless", renditionTarget: flac }
      );
      await repo.setFields(
        { scopeType: "representation", scopeId: lossyId },
        { minFormatTier: "lossy", renditionTarget: mp3 }
      );
      const lossless = await capture(),
        lossy = await captureMusicRenditionBinding(db, { ...target(), representationId: lossyId });
      expect(lossy.contentRevision).toBe(lossless.contentRevision);
      expect(lossy.configurationRevision).not.toBe(lossless.configurationRevision);
      expect(lossy.revision).not.toBe(lossless.revision);
      expect(lossy.root.id).not.toBe(lossless.root.id);
      expect(lossy.audioGoal).toEqual(mp3);
      expect(lossless.audioGoal).toEqual(flac);
      expect(lossy.quality.provenance.renditionTarget).toMatchObject({
        scopeType: "representation",
        scopeId: lossyId,
      });
      expect(lossy.quality.overrides).toEqual({});
    });

    it.each([
      "album",
      "edition",
      "nonselected edition",
      "root",
      "profile",
      "slot",
      "goal",
      "video quality",
    ])("refuses mismatched %s ownership", async (kind) => {
      if (kind === "album") {
        const other = await new MusicRepository(db).addAlbum(artistId, {
          title: "Other",
          tracks: [{ disc: 1, track: 1, title: "Other" }],
        });
        await expect(
          captureMusicRenditionBinding(db, { ...target(), albumIdentityId: other.albumId })
        ).rejects.toBeInstanceOf(MusicRenditionBindingError);
        return;
      }
      if (kind === "edition" || kind === "nonselected edition") {
        const id = await alternate();
        if (kind === "nonselected edition")
          await db.updateTable("music_representations").set({ edition_id: id }).execute();
        await expect(
          captureMusicRenditionBinding(db, { ...target(), editionId: id })
        ).rejects.toBeInstanceOf(MusicRenditionBindingError);
        return;
      }
      if (kind === "root") {
        const root = await new RootFolderRepository(db).create({
          domain: "music",
          path: "/disposable/wrong",
          label: "Wrong",
        });
        await db.updateTable("music_representations").set({ root_folder_id: root }).execute();
      }
      if (kind === "profile")
        await db.updateTable("representation_profiles").set({ domain: "movie" }).execute();
      if (kind === "slot")
        await db.updateTable("music_representations").set({ slot_key: "missing" }).execute();
      if (kind === "goal")
        await db
          .updateTable("music_representations")
          .set({ audio_target: JSON.stringify(mp3) })
          .execute();
      if (kind === "video quality")
        await db
          .updateTable("representation_profiles")
          .set({ slots: JSON.stringify([{ ...slots[0], qualityProfileId: randomUUID() }]) })
          .execute();
      await expect(capture()).rejects.toBeInstanceOf(MusicRenditionBindingError);
    });

    it.each(["duplicate key", "shared tag", "tag-key", "case collision"])(
      "refuses %s across all profile routes",
      async (kind) => {
        const other: (typeof slots)[number] = {
          ...slots[0]!,
          key: "other",
          clientTag: "other-route",
        };
        if (kind === "duplicate key") other.key = "flac";
        if (kind === "shared tag") other.clientTag = slots[0]!.clientTag;
        if (kind === "tag-key") other.key = slots[0]!.clientTag!;
        if (kind === "case collision") other.key = "FLAC";
        await profile([...slots, other]);
        await expect(capture()).rejects.toBeInstanceOf(MusicRenditionBindingError);
      }
    );

    it.each([
      "{",
      "null",
      "[]",
      JSON.stringify({ ...flac, codec: "wav" }),
      JSON.stringify({ ...flac, codec: "mp3" }),
      "x".repeat(1025),
    ])("refuses corrupt or unbounded audio goal %s", async (audio_target) => {
      await db.updateTable("music_representations").set({ audio_target }).execute();
      await expect(capture()).rejects.toBeInstanceOf(MusicRenditionBindingError);
    });

    it.each(["{", "null", "[]", "x".repeat(65537)])(
      "refuses corrupt or unbounded profile slot JSON %s",
      async (raw) => {
        await db.updateTable("representation_profiles").set({ slots: raw }).execute();
        await expect(capture()).rejects.toBeInstanceOf(MusicRenditionBindingError);
      }
    );

    it("refuses incompatible inherited exact codec until an explicit representation policy overrides it", async () => {
      const repo = new PolicyRepository(db);
      await repo.setFields(
        { scopeType: "domain", scopeId: "music" },
        { renditionTarget: { ...flac, codec: "alac" } }
      );
      await expect(capture()).rejects.toBeInstanceOf(MusicRenditionBindingError);
      await repo.setFields(
        { scopeType: "representation", scopeId: representationId },
        { renditionTarget: flac }
      );
      expect((await capture()).quality.provenance.renditionTarget?.scopeType).toBe(
        "representation"
      );
      await repo.resetField(
        { scopeType: "representation", scopeId: representationId },
        "renditionTarget"
      );
      await expect(capture()).rejects.toBeInstanceOf(MusicRenditionBindingError);
    });

    it("a tier-only goal cannot satisfy an inherited exact codec requirement", async () => {
      const broad = { version: 1, tier: "lossless" };
      await db
        .updateTable("music_representations")
        .set({ audio_target: JSON.stringify(broad) })
        .execute();
      await db
        .updateTable("representation_profiles")
        .set({ slots: JSON.stringify([{ ...slots[0], audioTarget: broad }]) })
        .execute();
      await new PolicyRepository(db).setFields(
        { scopeType: "domain", scopeId: "music" },
        { renditionTarget: flac }
      );
      await expect(capture()).rejects.toBeInstanceOf(MusicRenditionBindingError);
    });

    it("a lossy slot refuses inherited lossless until its representation explicitly overrides the minimum", async () => {
      await db
        .updateTable("music_representations")
        .set({ audio_target: JSON.stringify(mp3) })
        .execute();
      await profile([{ ...slots[0]!, audioTarget: mp3 }]);
      const repo = new PolicyRepository(db);
      await repo.setFields(
        { scopeType: "domain", scopeId: "music" },
        { minFormatTier: "lossless" }
      );
      await expect(capture()).rejects.toBeInstanceOf(MusicRenditionBindingError);
      await repo.setFields(
        { scopeType: "representation", scopeId: representationId },
        { renditionTarget: mp3 }
      );
      await expect(capture()).rejects.toBeInstanceOf(MusicRenditionBindingError);
      await repo.setFields(
        { scopeType: "representation", scopeId: representationId },
        { minFormatTier: "lossy" }
      );
      expect((await capture()).quality.provenance.minFormatTier).toMatchObject({
        scopeType: "representation",
        scopeId: representationId,
      });
    });

    it("one read snapshot cannot combine old configuration with concurrently changed content/root", async () => {
      const before = await capture();
      const second = isPostgresDb(db)
        ? null
        : createSqliteDb(
            (await sql<{ name: string; file: string }>`pragma database_list`.execute(db)).rows.find(
              (row) => row.name === "main"
            )!.file
          );
      const writer = second?.db ?? db;
      let changed = false;
      const interleaved = db.withPlugin({
        transformQuery({ node }) {
          return node;
        },
        async transformResult({ result }) {
          if (
            !changed &&
            result.rows.some(
              (row) => typeof row === "object" && row !== null && "audio_target" in row
            )
          ) {
            changed = true;
            await writer.transaction().execute(async (trx) => {
              await trx
                .updateTable("tracks")
                .set({ title: "Concurrently changed content" })
                .execute();
              await trx
                .updateTable("root_folders")
                .set({ path: "/disposable/concurrently-changed-root" })
                .execute();
            });
          }
          return result;
        },
      });
      try {
        expect(await capture(interleaved)).toEqual(before);
        expect(changed).toBe(true);
        await expect(assertMusicRenditionBinding(db, before)).rejects.toBeInstanceOf(
          MusicRenditionBindingError
        );
      } finally {
        await second?.destroy();
      }
    });

    it.each([
      "root path",
      "root label",
      "profile name",
      "routing",
      "required",
      "config revision",
      "track",
      "selected edition",
      "policy",
      "disabled policy",
    ])("assert refuses stale %s evidence", async (kind) => {
      const saved = await capture();
      if (kind === "root path")
        await db.updateTable("root_folders").set({ path: "/disposable/changed" }).execute();
      if (kind === "root label")
        await db.updateTable("root_folders").set({ label: "Changed" }).execute();
      if (kind === "profile name")
        await db.updateTable("representation_profiles").set({ name: "Changed" }).execute();
      if (kind === "routing") await profile([{ ...slots[0]!, clientTag: "changed-route" }]);
      if (kind === "required") await profile([{ ...slots[0]!, required: false }]);
      if (kind === "config revision")
        await db
          .updateTable("music_representations")
          .set({ configuration_revision: "b".repeat(64) })
          .execute();
      if (kind === "track")
        await db.updateTable("tracks").set({ title: "Changed recording" }).execute();
      if (kind === "selected edition") {
        const next = await alternate();
        await db
          .updateTable("album_editions")
          .set({ is_default: 0 })
          .where("id", "=", editionId)
          .execute();
        await db
          .updateTable("album_editions")
          .set({ is_default: 1 })
          .where("id", "=", next)
          .execute();
      }
      if (kind.includes("policy")) {
        const repo = new PolicyRepository(db);
        await repo.setFields({ scopeType: "library", scopeId: rootId }, {});
        if (kind === "disabled policy")
          await repo.setEnabled({ scopeType: "library", scopeId: rootId }, false);
      }
      await expect(assertMusicRenditionBinding(db, saved)).rejects.toBeInstanceOf(
        MusicRenditionBindingError
      );
    });

    it("captures root/artist/album/edition/representation policy provenance and full disabled evidence", async () => {
      const repo = new PolicyRepository(db);
      await repo.setFields({ scopeType: "global", scopeId: null }, { preferredPeers: ["global"] });
      await repo.setFields({ scopeType: "library", scopeId: rootId }, { ignoredPeers: ["root"] });
      await repo.setFields(
        { scopeType: "source", scopeId: `artist:${artistId}` },
        { preferredPeers: ["artist"] }
      );
      await repo.setFields({ scopeType: "entity", scopeId: albumId }, { requireComplete: false });
      await repo.setFields({ scopeType: "edition", scopeId: editionId }, { requireComplete: true });
      await repo.setFields(
        { scopeType: "representation", scopeId: representationId },
        { preferredPeers: ["slot"] }
      );
      const saved = await capture();
      expect(saved.quality.policy).toMatchObject({
        ignoredPeers: ["root"],
        preferredPeers: ["slot"],
        requireComplete: true,
      });
      expect(saved.quality.provenance.ignoredPeers).toMatchObject({
        scopeType: "library",
        scopeId: rootId,
      });
      expect(saved.quality.provenance.requireComplete).toMatchObject({
        scopeType: "edition",
        scopeId: editionId,
      });
      await repo.setEnabled({ scopeType: "source", scopeId: `artist:${artistId}` }, false);
      expect((await capture()).quality.policy).toEqual(saved.quality.policy);
      await expect(assertMusicRenditionBinding(db, saved)).rejects.toBeInstanceOf(
        MusicRenditionBindingError
      );
    });

    it("derives unmapped targets only from this slot and retains missing registered ownership", async () => {
      const saved = await capture();
      const before = await readMusicRenditionTrackState(db, saved);
      expect(before.counts).toEqual({ total: 2, registered: 0, unmapped: 2, registeredMissing: 0 });
      const asset = await new FileAssetRepository(db).upsertByPath({
        path: "/disposable/private/flac/registered.flac",
        sizeBytes: 16,
      });
      await db
        .insertInto("track_file_mappings")
        .values({ track_id: saved.tracks[1]!.id, file_asset_id: asset.id })
        .execute();
      expect(await readMusicRenditionTrackState(db, saved)).toEqual(before);
      await db
        .insertInto("music_representation_files")
        .values({
          representation_id: representationId,
          edition_id: editionId,
          track_id: saved.tracks[0]!.id,
          file_asset_id: asset.id,
        })
        .execute();
      await db
        .updateTable("file_assets")
        .set({ missing_since: new Date().toISOString() })
        .where("id", "=", asset.id)
        .execute();
      const missing = await readMusicRenditionTrackState(db, saved);
      expect(missing.counts).toEqual({
        total: 2,
        registered: 1,
        unmapped: 1,
        registeredMissing: 1,
      });
      expect(missing.unmappedTracks).toEqual([saved.tracks[1]]);
      expect(await capture()).toEqual(saved);
    });
    it("refuses incomplete or wrong-edition track-state scopes without effects", async () => {
      const saved = await capture();
      await expect(
        readMusicRenditionTrackState(db, { ...saved, tracks: saved.tracks.slice(0, 1) })
      ).rejects.toBeInstanceOf(MusicRenditionBindingError);
      await expect(
        readMusicRenditionTrackState(db, { ...saved, editionId: randomUUID() })
      ).rejects.toBeInstanceOf(MusicRenditionBindingError);
      await expect(
        readMusicRenditionTrackState(db, { ...saved, tracks: [saved.tracks[0]!, saved.tracks[0]!] })
      ).rejects.toBeInstanceOf(MusicRenditionBindingError);
      expect(await db.selectFrom("music_representation_files").selectAll().execute()).toEqual([]);
      expect(await capture()).toEqual(saved);
    });

    it("mapped files in this slot never invalidate content/config revisions", async () => {
      const saved = await capture();
      const track = saved.tracks[0]!;
      const asset = await new FileAssetRepository(db).upsertByPath({
        path: "/disposable/private/flac/one.flac",
        sizeBytes: 16,
      });
      await db
        .insertInto("music_representation_files")
        .values({
          representation_id: representationId,
          edition_id: editionId,
          track_id: track.id,
          file_asset_id: asset.id,
        })
        .execute();
      expect(await capture()).toEqual(saved);
      await expect(assertMusicRenditionBinding(db, saved)).resolves.toBeUndefined();
      await db.deleteFrom("music_representation_files").execute();
      expect(await capture()).toEqual(saved);
    });

    it.each(["relative/path", "/disposable/../outside", "C:relative", "x".repeat(8193)])(
      "refuses invalid private root path",
      async (path) => {
        await db.updateTable("root_folders").set({ path }).execute();
        await expect(capture()).rejects.toBeInstanceOf(MusicRenditionBindingError);
      }
    );

    it("accepts64 slots, refuses65, and refuses truncating a 10001-track edition", async () => {
      const base = slots[0]!;
      const many = Array.from({ length: 64 }, (_, index) => ({
        ...base,
        key: index ? `slot-${index}` : base.key,
        clientTag: index ? `route-${index}` : base.clientTag,
      }));
      await profile(many);
      expect((await capture()).representationId).toBe(representationId);
      await profile([...many, { ...base, key: "overflow", clientTag: "overflow-route" }]);
      await expect(capture()).rejects.toBeInstanceOf(MusicRenditionBindingError);
      await profile();
      const track = await db
        .selectFrom("tracks")
        .selectAll()
        .where("album_edition_id", "=", editionId)
        .executeTakeFirstOrThrow();
      for (let start = 3; start <= 10_000; start += 100) {
        await db
          .insertInto("tracks")
          .values(
            Array.from({ length: Math.min(100, 10_001 - start) }, (_, index) => ({
              ...track,
              id: randomUUID(),
              track_number: start + index,
            }))
          )
          .execute();
      }
      expect((await capture()).tracks).toHaveLength(10_000);
      await db
        .insertInto("tracks")
        .values({ ...track, id: randomUUID(), track_number: 10_001 })
        .execute();
      await expect(capture()).rejects.toBeInstanceOf(MusicRenditionBindingError);
    });

    it.each([
      "extra",
      "active",
      "path",
      "goal",
      "quality",
      "legacy",
      "oversize",
      "cycle",
      "toJSON",
      "array toJSON",
      "accessor",
    ])("strictly rejects malformed caller binding %s", async (kind) => {
      const saved = await capture();
      let changed: unknown = saved;
      if (kind === "extra") changed = { ...saved, unknown: true };
      if (kind === "active") changed = { ...saved, canAcquire: true };
      if (kind === "path")
        changed = { ...saved, root: { ...saved.root, path: "/disposable/other" } };
      if (kind === "goal") changed = { ...saved, audioGoal: mp3 };
      if (kind === "quality")
        changed = {
          ...saved,
          quality: {
            ...saved.quality,
            policy: { ...saved.quality.policy, requireComplete: false },
          },
        };
      if (kind === "legacy") changed = await captureMusicImportBinding(db, albumId);
      if (kind === "oversize") changed = { ...saved, title: "x".repeat(2_000_001) };
      if (kind === "cycle") {
        changed = { ...saved };
        (changed as Record<string, unknown>).cycle = changed;
      }
      if (kind === "toJSON") changed = { ...saved, toJSON: () => saved };
      if (kind === "array toJSON") {
        changed = { ...saved, tracks: [...saved.tracks] };
        Object.defineProperty((changed as typeof saved).tracks, "toJSON", {
          value: () => saved.tracks,
        });
      }
      if (kind === "accessor") {
        changed = { ...saved };
        Object.defineProperty(changed, "artist", {
          get() {
            throw new Error("private fixture value");
          },
        });
      }
      await expect(assertMusicRenditionBinding(db, changed)).rejects.toBeInstanceOf(
        MusicRenditionBindingError
      );
    });

    it("reads track state only with exact writer admission when consistent-read evidence is unavailable", async () => {
      const saved = await capture();
      const expected = await readMusicRenditionTrackState(db, saved);
      const isolation = vi.spyOn(database, "hasConsistentReadIsolation").mockResolvedValue(false);
      try {
        await db.transaction().execute(async (transaction) => {
          await expect(readMusicRenditionTrackState(transaction, saved)).rejects.toThrow(
            MusicRenditionBindingError
          );
        });
        await withMusicRepresentationWrite(
          db,
          {
            albumId,
            editionId,
            representationId,
          },
          async (admitted) => {
            expect(hasMusicRepresentationWriteAdmission(admitted, representationId)).toBe(true);
            expect(await readMusicRenditionTrackState(admitted, saved)).toEqual(expected);
            await expect(
              readMusicRenditionTrackState(admitted, {
                ...saved,
                representationId: randomUUID(),
              })
            ).rejects.toThrow(MusicRenditionBindingError);
          }
        );
      } finally {
        isolation.mockRestore();
      }
    });

    it("requires a consistent caller transaction and reuses repeatable snapshots without writes", async () => {
      await db.transaction().execute(async (trx) => {
        if (isPostgresDb(trx))
          await expect(capture(trx)).rejects.toBeInstanceOf(MusicRenditionBindingError);
        else expect(await capture(trx)).toEqual(await capture(trx));
      });
      const transaction = db.transaction();
      const consistent = isPostgresDb(db)
        ? transaction.setIsolationLevel("repeatable read")
        : transaction;
      await consistent.execute(async (trx) => {
        const saved = await capture(trx);
        await expect(assertMusicRenditionBinding(trx, saved)).resolves.toBeUndefined();
        expect(await capture(trx)).toEqual(saved);
      });
      expect(name).toMatch(/sqlite|postgres/);
    });

    it("reuses the exact admitted writer snapshot without leaking proof or masking drift", async () => {
      const saved = await capture();
      let admitted: Db | undefined;
      await db.transaction().execute(async (outer) => {
        await withMusicRepresentationWrite(
          outer,
          { albumId, editionId, representationId },
          async (trx) => {
            admitted = trx;
            expect(hasMusicRepresentationWriteAdmission(trx, representationId)).toBe(true);
            expect(hasMusicRepresentationWriteAdmission(trx, randomUUID())).toBe(false);
            expect(await capture(trx)).toEqual(saved);
            await expect(assertMusicRenditionBinding(trx, saved)).resolves.toBeUndefined();
            await trx
              .updateTable("tracks")
              .set({ title: "Changed within admitted frame" })
              .execute();
            await expect(assertMusicRenditionBinding(trx, saved)).rejects.toBeInstanceOf(
              MusicRenditionBindingError
            );
          }
        );
        expect(hasMusicRepresentationWriteAdmission(admitted!, representationId)).toBe(false);
        if (isPostgresDb(outer))
          await expect(capture(outer)).rejects.toBeInstanceOf(MusicRenditionBindingError);
      });
      expect(hasMusicRepresentationWriteAdmission(db, representationId)).toBe(false);
    });
  }
);
