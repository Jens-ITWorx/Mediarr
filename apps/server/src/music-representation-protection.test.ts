import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { createSqliteTestDb } from "@mediarr/database/testing";
import {
  MusicRepository,
  FileAssetRepository,
  RootFolderRepository,
  RepresentationProfileRepository,
} from "@mediarr/domain";
import {
  OwnershipGraph,
  DeletionExecutor,
  statIdentity,
  hasMusicRepresentationClaim,
  hasProtectedFileClaim,
} from "@mediarr/storage";

it.each(["before-preview", "after-preview"])(
  "preserves actual Music slot bytes introduced %s",
  async (timing) => {
    const ctx = await createSqliteTestDb();
    const root = mkdtempSync(path.join(tmpdir(), "mediarr-slot-ownership-"));
    try {
      const source = path.join(root, "original.flac");
      writeFileSync(source, "retained-original");
      const identity = await statIdentity(source);
      const db = ctx.handle.db;
      const music = new MusicRepository(db);
      const artist = await music.createArtist({ name: "Protected" });
      const album = await music.addAlbum(artist, {
        title: "Protected",
        tracks: [{ disc: 1, track: 1, title: "Protected" }],
      });
      const file = await new FileAssetRepository(db).upsertByPath({
        path: source,
        sizeBytes: identity.sizeBytes,
        deviceId: identity.deviceId,
        inode: identity.inode,
      });
      const rootId = await new RootFolderRepository(db).create({
        domain: "music",
        path: root,
        label: "Protected",
      });
      const profile = await new RepresentationProfileRepository(db).create({
        domain: "music",
        name: "Protected",
        slots: [
          {
            key: "flac",
            label: "FLAC",
            qualityProfileId: null,
            rootFolderId: rootId,
            clientTag: null,
            required: true,
          },
        ],
      });
      const claim = async () => {
        const id = randomUUID();
        await db
          .insertInto("music_representations")
          .values({
            id,
            edition_id: album.editionId,
            slot_key: "flac",
            profile_id: profile,
            root_folder_id: rootId,
            audio_target: JSON.stringify({ version: 1, tier: "lossless", codec: "flac" }),
            configuration_revision: "a".repeat(64),
            status: "prepared",
            created_at: new Date().toISOString(),
          })
          .execute();
        await db
          .insertInto("music_representation_files")
          .values({
            representation_id: id,
            edition_id: album.editionId,
            track_id: album.trackIds[0]!,
            file_asset_id: file.id,
          })
          .execute();
      };
      const recycleFile = vi.fn(async () => {
        throw new Error("must not recycle protected bytes");
      });
      const graph = new OwnershipGraph(db);
      const executor = new DeletionExecutor(db, graph, { recycleFile });
      if (timing === "before-preview") await claim();
      const plan = await executor.createPlan({
        resourceRef: `album:${album.albumId}`,
        files: [{ id: file.id, path: source }],
        correlationId: randomUUID(),
      });
      expect(plan.files[0]!.action).toBe(
        timing === "before-preview" ? "blocked_ambiguous" : "recycle"
      );
      if (timing === "after-preview") await claim();
      expect(
        await hasMusicRepresentationClaim(db, {
          path: path.join(root, "another-link.flac"),
          identity,
        })
      ).toBe(true);
      expect(
        await hasProtectedFileClaim(
          db,
          { fileAssetId: file.id },
          { exceptDerivationId: randomUUID() }
        )
      ).toBe(true);
      const unrelated = {
        path: path.join(root, "unrelated.flac"),
        identity: { deviceId: identity.deviceId, inode: "999999" },
      };
      expect(await hasMusicRepresentationClaim(db, unrelated)).toBe(false);
      await db
        .updateTable("file_assets")
        .set({ inode: "invalid" })
        .where("id", "=", file.id)
        .execute();
      expect(await hasMusicRepresentationClaim(db, unrelated)).toBe(true);
      await db
        .updateTable("file_assets")
        .set({ inode: identity.inode })
        .where("id", "=", file.id)
        .execute();
      for (const control of ["\n", "\u0000", "\u007f", "\u0085"]) {
        await db
          .updateTable("file_assets")
          .set({ path: source + control })
          .where("id", "=", file.id)
          .execute();
        expect(await hasMusicRepresentationClaim(db, unrelated)).toBe(true);
      }
      await db.updateTable("file_assets").set({ path: source }).where("id", "=", file.id).execute();
      expect((await executor.execute(plan.id, "protected fixture")).status).toBe("needs_review");
      expect(recycleFile).not.toHaveBeenCalled();
      expect(readFileSync(source, "utf8")).toBe("retained-original");
      expect(
        (
          await db
            .selectFrom("file_assets")
            .select("missing_since")
            .where("id", "=", file.id)
            .executeTakeFirstOrThrow()
        ).missing_since
      ).toBeNull();
      expect((await graph.planDeletion({ ownerKind: "library", ownerRef: file.id })).safe).toBe(
        false
      );
    } finally {
      await ctx.cleanup();
      rmSync(root, { recursive: true, force: true });
    }
  }
);
