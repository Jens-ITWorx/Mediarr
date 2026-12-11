import { randomBytes, randomUUID } from "node:crypto";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { nowIso, type Db } from "@mediarr/database";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { importOperationsForPlan, type TargetReceipt } from "./executor.js";
import type { ImportPlan } from "./plan.js";
import {
  MusicRenameProofConflict,
  parseMusicRenameEvidence,
  musicRenameOwnershipBindings,
  musicRenameEditionId,
  type MusicRenameProof,
} from "./music-rename-proof.js";
import { readMusicReceiptChain, type MusicReceiptChain } from "./music-receipt-chain.js";

for (const dialect of await testDialects())
  describe(`immutable Music receipt chains [${dialect.name}]`, () => {
    let ctx: TestDbContext;
    let db: Db;
    const album = randomUUID(),
      artist = randomUUID(),
      edition = randomUUID(),
      track = randomUUID(),
      fileId = randomUUID();
    const physicalId = randomUUID(),
      ownerId = randomUUID(),
      originalId = randomUUID();
    const root = path.resolve("/synthetic-music");
    const initialPath = path.join(root, "album", "0.flac");
    const receipt: TargetReceipt = {
      type: "file",
      deviceId: "1",
      inode: "100",
      sizeBytes: 123,
      sha256: "a".repeat(64),
    };
    const containment = (targetPath: string) => ({
      rootPath: root,
      rootRealPath: root,
      rootDeviceId: "1",
      rootInode: "10",
      relativePath: path.relative(root, targetPath),
      targetPath,
    });
    const plan = (planId: string, sourcePath: string, targetPath: string): ImportPlan => ({
      id: planId,
      correlationId: planId,
      captureTargetIdentity: true,
      files: [
        {
          sourcePath,
          targetPath,
          sizeBytes: receipt.sizeBytes,
          sourceQuickHash: "b".repeat(64),
          sourceDevice: "1",
          sourceInode: "100",
          sourceLinkCount: 1,
          sourceType: "file",
          sourceContentSha256: receipt.sha256,
          targetDevice: "1",
          strategy: "move",
          crossDevice: false,
          role: "media",
        },
      ],
      collisions: [],
      requiredBytes: 0,
      targetVolumeRoot: root,
      volumeReservations: [],
      minFreeBytes: 0,
      preserveSource: false,
      permissions: { mode: null },
      warnings: [],
    });
    async function journal(value: ImportPlan, complete = true) {
      const now = nowIso();
      const steps = importOperationsForPlan(value);
      await db
        .insertInto("import_plans")
        .values({
          id: value.id,
          correlation_id: value.correlationId,
          status: complete ? "completed" : "planned",
          plan: JSON.stringify(value),
          created_at: now,
          updated_at: now,
          completed_at: complete ? now : null,
          error: null,
          op_count: steps.length,
        })
        .execute();
      await db
        .insertInto("file_operations")
        .values(
          steps.map((step) => ({
            ...step,
            id: randomUUID(),
            state: complete ? ("done" as const) : ("pending" as const),
            attempt: complete ? 1 : 0,
            started_at: complete ? now : null,
            finished_at: complete ? now : null,
            expected:
              complete && ["place", "hardlink", "reflink"].includes(step.kind)
                ? JSON.stringify({ ...JSON.parse(step.expected), targetReceipt: receipt })
                : step.expected,
          }))
        )
        .execute();
    }
    const binding = () => ({
      version: 1,
      albumIdentityId: album,
      editionId: edition,
      revision: "c".repeat(64),
      artist: "Artist",
      title: "Album",
      releaseYear: null,
      tracks: [
        { id: track, discNumber: 1, trackNumber: 1, title: "Track", durationSeconds: 60 },
        {
          id: randomUUID(),
          discNumber: 1,
          trackNumber: 2,
          title: "Other album track",
          durationSeconds: null,
        },
      ],
    });
    beforeEach(async () => {
      ctx = await dialect.create();
      db = ctx.handle.db;
      const now = nowIso();
      for (const [identity, kind] of [
        [artist, "artist"],
        [album, "album"],
      ] as const)
        await db
          .insertInto("media_identities")
          .values({ id: identity, kind, created_at: now, updated_at: now })
          .execute();
      await db
        .insertInto("artists")
        .values({
          identity_id: artist,
          name: "Artist",
          sort_name: "Artist",
          monitored: 1,
          added_at: now,
          updated_at: now,
        })
        .execute();
      await db
        .insertInto("album_groups")
        .values({
          identity_id: album,
          artist_identity_id: artist,
          title: "Album",
          release_year: null,
          album_type: "album",
          monitored: 1,
        })
        .execute();
      await db
        .insertInto("album_editions")
        .values({
          id: edition,
          album_group_identity_id: album,
          name: null,
          is_default: 1,
          disc_count: 1,
          external_release_id: null,
        })
        .execute();
      await db
        .insertInto("tracks")
        .values({
          id: track,
          album_edition_id: edition,
          disc_number: 1,
          track_number: 1,
          title: "Track",
          recording_external_id: null,
          duration_seconds: 60,
          monitored: 1,
        })
        .execute();
      await db
        .insertInto("file_assets")
        .values({
          id: fileId,
          path: initialPath,
          device_id: "1",
          inode: "100",
          size_bytes: 123,
          link_count: 1,
          mtime: now,
          updated_at: now,
          created_at: now,
          discovered_at: now,
          verified_at: now,
          missing_since: null,
          post_processing_until: null,
          media_info: null,
          quick_hash: null,
          import_quality: null,
          import_revision: null,
        })
        .execute();
      await db
        .insertInto("track_file_mappings")
        .values({ track_id: track, file_asset_id: fileId })
        .execute();
      await db
        .insertInto("physical_files")
        .values({
          id: physicalId,
          device_id: "1",
          inode: "100",
          size_bytes: 123,
          link_count: 1,
          sample_hash: null,
          first_seen_at: now,
          last_seen_at: now,
        })
        .execute();
      await db
        .insertInto("ownership_claims")
        .values({
          id: ownerId,
          physical_file_id: physicalId,
          owner_kind: "library",
          owner_ref: fileId,
          path: initialPath,
          active: 1,
          created_at: now,
          removed_at: null,
        })
        .execute();
      const original = plan(originalId, path.resolve("/download/track.flac"), initialPath);
      await journal(original);
      await db
        .insertInto("music_import_fulfillments")
        .values({
          plan_id: originalId,
          transfer_id: randomUUID(),
          edition_id: edition,
          track_id: track,
          file_asset_id: fileId,
          status: "completed",
          created_at: now,
          completed_at: now,
          payload: JSON.stringify({
            version: 1,
            binding: binding(),
            libraryRoot: root,
            containment: containment(initialPath),
            source: original.files[0]!.sourcePath,
            fulfillment: {
              trackId: track,
              discNumber: 1,
              trackNumber: 1,
              title: "Track",
              file: initialPath,
              codec: "flac",
              durationSeconds: 60,
              durationConfidence: 1,
            },
          }),
        })
        .execute();
    });
    afterEach(async () => {
      await ctx.cleanup();
    });
    async function edge(seed: MusicReceiptChain, target: string, complete = true) {
      const token = randomBytes(32).toString("hex");
      const p = plan(`rename-${token}`, seed.currentPath, target);
      const {
        version,
        importPlanId,
        importDigest,
        predecessorPlanId,
        predecessorDigest,
        chainDigest,
      } = seed;
      const file = await db
        .selectFrom("file_assets")
        .selectAll()
        .where("id", "=", fileId)
        .executeTakeFirstOrThrow();
      const proof = parseMusicRenameEvidence(
        JSON.stringify({
          version: 1,
          token,
          resourceRef: `album:${album}`,
          fileAsset: { ...file, path: seed.currentPath },
          bindings: JSON.stringify({
            kind: "music",
            version: 1,
            ownership: {
              fileAssetId: fileId,
              albumId: album,
              artistId: artist,
              editionId: edition,
              trackId: track,
              anchor: null,
            },
            album: { title: "Album", year: null },
            artist: { name: "Artist" },
            edition: { name: null },
            track: { title: "Track", disc: 1, track: 1 },
            root: {
              id: "library:music",
              kind: "library",
              path: root,
              writable: true,
              domain: "music",
            },
            naming: { trackFile: "{Title}" },
            fileOwnership: {
              deviceId: "1",
              inode: "100",
              sizeBytes: 123,
              linkCount: 1,
              claims: [{ id: ownerId, physicalFileId: physicalId }],
            },
            receiptChain: {
              version,
              importPlanId,
              importDigest,
              predecessorPlanId,
              predecessorDigest,
              chainDigest,
            },
          }),
          row: {
            fileAssetId: fileId,
            currentPath: seed.currentPath,
            proposedPath: target,
            status: "ready",
            representation: null,
            quality: null,
            releaseGroup: null,
            warnings: [],
            companions: [],
            companionsTruncated: false,
          },
          files: [
            {
              sourcePath: seed.currentPath,
              targetPath: target,
              deviceId: "1",
              inode: "100",
              sizeBytes: 123,
              sha256: receipt.sha256,
              sourceContainment: containment(seed.currentPath),
              targetContainment: containment(target),
              artifactIds: [],
            },
          ],
          plan: p,
        })
      );
      await journal(p, complete);
      await db
        .insertInto("rename_operations")
        .values({
          plan_id: p.id,
          resource_ref: `album:${album}`,
          file_asset_id: fileId,
          active_file_asset_id: complete ? null : fileId,
          status: complete ? "completed" : "executing",
          actor_id: null,
          payload: JSON.stringify(proof),
          error: null,
          created_at: nowIso(),
          updated_at: nowIso(),
        })
        .execute();
      if (complete) {
        await db
          .updateTable("file_assets")
          .set({ path: target })
          .where("id", "=", fileId)
          .execute();
        await db
          .updateTable("ownership_claims")
          .set({ path: target })
          .where("id", "=", ownerId)
          .execute();
      }
      return proof;
    }
    async function rewrite(proof: MusicRenameProof, edit: (value: MusicRenameProof) => void) {
      edit(proof);
      await db
        .updateTable("rename_operations")
        .set({ payload: JSON.stringify(proof) })
        .where("plan_id", "=", proof.plan.id)
        .execute();
    }
    const historicalOrigin = (chain: MusicReceiptChain) => ({
      reference: {
        version: chain.version,
        importPlanId: chain.importPlanId,
        importDigest: chain.importDigest,
        predecessorPlanId: chain.predecessorPlanId,
        predecessorDigest: chain.predecessorDigest,
        chainDigest: chain.chainDigest,
      },
      sourcePath: chain.currentPath,
      receipt: chain.receipt,
    });
    it("verifies an exact historical origin without returning its obsolete path as current", async () => {
      const original = (await readMusicReceiptChain(db, fileId))!;
      await edge(original, path.join(root, "album", "one.flac"));
      const middle = (await readMusicReceiptChain(db, fileId))!;
      await edge(middle, path.join(root, "album", "two.flac"));
      const current = (await readMusicReceiptChain(db, fileId))!;
      for (const ancestor of [original, middle, current])
        expect(
          await readMusicReceiptChain(db, fileId, { historicalOrigin: historicalOrigin(ancestor) })
        ).toEqual(current);
    });
    it.each([
      "importPlanId",
      "importDigest",
      "predecessorPlanId",
      "predecessorDigest",
      "chainDigest",
      "sourcePath",
      "sha256",
      "inode",
      "deviceId",
      "sizeBytes",
      "version",
    ])(
      "refuses a forged historical origin %s even when the current chain is valid",
      async (field) => {
        const original = (await readMusicReceiptChain(db, fileId))!;
        await edge(original, path.join(root, "album", "one.flac"));
        const current = (await readMusicReceiptChain(db, fileId))!;
        const origin = historicalOrigin(original);
        if (field === "sourcePath") origin.sourcePath = current.currentPath;
        else if (field in origin.receipt)
          Object.assign(origin.receipt, { [field]: field === "sizeBytes" ? 999 : "9".repeat(64) });
        else
          Object.assign(origin.reference, {
            [field]:
              field === "version"
                ? 2
                : field === "predecessorPlanId"
                  ? `rename-${"f".repeat(64)}`
                  : "f".repeat(64),
          });
        await expect(
          readMusicReceiptChain(db, fileId, { historicalOrigin: origin })
        ).rejects.toThrow(MusicRenameProofConflict);
      }
    );
    it("does not use a valid ancestor to excuse a corrupt subsequent link or missing current import", async () => {
      const original = (await readMusicReceiptChain(db, fileId))!;
      const proof = await edge(original, path.join(root, "album", "one.flac"));
      const options = { historicalOrigin: historicalOrigin(original) };
      await rewrite(proof, (value) => {
        value.files[0]!.sha256 = "f".repeat(64);
      });
      await expect(readMusicReceiptChain(db, fileId, options)).rejects.toThrow(
        MusicRenameProofConflict
      );
      await db.deleteFrom("music_import_fulfillments").execute();
      await expect(readMusicReceiptChain(db, fileId, options)).rejects.toThrow(
        MusicRenameProofConflict
      );
    });
    it("explicit rendition scope never falls back to a legacy v1 import", async () => {
      const before = await readMusicReceiptChain(db, fileId);
      expect(before).toMatchObject({ version: 1, originalPath: initialPath });
      const options = {
        scope: {
          version: 2 as const,
          albumId: album,
          editionId: edition,
          representationId: randomUUID(),
          trackId: track,
        },
      };
      await expect(readMusicReceiptChain(db, fileId, options)).rejects.toBeInstanceOf(
        MusicRenameProofConflict
      );
      expect(await readMusicReceiptChain(db, fileId)).toEqual(before);
    });
    it("returns the bounded original snapshot for a zero-link receipt without mutating it", async () => {
      const before = await db.selectFrom("music_import_fulfillments").selectAll().execute();
      const result = await readMusicReceiptChain(db, fileId);
      expect(result).toMatchObject({
        version: 1,
        importPlanId: originalId,
        predecessorPlanId: null,
        predecessorDigest: null,
        currentPath: initialPath,
        originalPath: initialPath,
        originalBinding: { albumIdentityId: album, editionId: edition },
        originalContainment: containment(initialPath),
        receipt,
      });
      expect(result!.originalBinding.tracks).toHaveLength(2);
      expect(await readMusicReceiptChain(db, fileId)).toEqual(result);
      expect(await db.selectFrom("music_import_fulfillments").selectAll().execute()).toEqual(
        before
      );
    });
    it("preserves zero-link shared-object replay without granting physical rename ownership", async () => {
      await db.updateTable("file_assets").set({ link_count: 2 }).where("id", "=", fileId).execute();
      await db
        .insertInto("ownership_claims")
        .values({
          id: randomUUID(),
          physical_file_id: physicalId,
          owner_kind: "torrent",
          owner_ref: "fixture",
          path: "/downloads/held.flac",
          active: 1,
          created_at: nowIso(),
          removed_at: null,
        })
        .execute();
      await expect(readMusicReceiptChain(db, fileId)).resolves.toMatchObject({
        currentPath: initialPath,
      });
    });
    it("returns null for a non-import file even with historical rename rows", async () => {
      await edge((await readMusicReceiptChain(db, fileId))!, path.join(root, "album", "one.flac"));
      await db.deleteFrom("music_import_fulfillments").execute();
      expect(await readMusicReceiptChain(db, fileId)).toBeNull();
    });
    it("parses mixed native and naming path separators without rewriting immutable strings", async () => {
      const proof = await edge(
        (await readMusicReceiptChain(db, fileId))!,
        path.join(root, "album", "one.flac")
      );
      const source = proof.files[0]!.sourcePath.replaceAll("\\", "/");
      proof.files[0]!.sourcePath = source;
      proof.fileAsset.path = source;
      proof.row.currentPath = source;
      proof.plan.files[0]!.sourcePath = source;
      expect(parseMusicRenameEvidence(JSON.stringify(proof))).toEqual(proof);
    });
    it("keeps receipt provenance in ownership projection but omits display and naming", async () => {
      const proof = await edge(
        (await readMusicReceiptChain(db, fileId))!,
        path.join(root, "album", "one.flac")
      );
      const binding = JSON.parse(proof.bindings);
      expect(musicRenameEditionId(proof.bindings)).toBe(edition);
      expect(JSON.parse(musicRenameOwnershipBindings(proof.bindings))).toEqual({
        kind: "music",
        version: 1,
        ownership: binding.ownership,
        receiptChain: binding.receiptChain,
      });
      binding.receiptChain.predecessorDigest = "f".repeat(64);
      expect(() => musicRenameOwnershipBindings(JSON.stringify(binding))).toThrow(
        MusicRenameProofConflict
      );
    });
    it("retains an original ancestor anchor while binding every rename to one new library root object", async () => {
      const row = await db
        .selectFrom("music_import_fulfillments")
        .select("payload")
        .executeTakeFirstOrThrow();
      const value = JSON.parse(row.payload);
      const ancestor = path.dirname(root);
      value.containment = {
        ...value.containment,
        rootPath: ancestor,
        rootRealPath: ancestor,
        rootInode: "9",
        relativePath: path.relative(ancestor, initialPath),
      };
      await db
        .updateTable("music_import_fulfillments")
        .set({ payload: JSON.stringify(value) })
        .execute();
      const original = (await readMusicReceiptChain(db, fileId))!;
      expect(original).toMatchObject({ libraryRoot: root, currentContainment: value.containment });
      await edge(original, path.join(root, "album", "one.flac"));
      const first = (await readMusicReceiptChain(db, fileId))!;
      expect(first.currentContainment).toMatchObject({ rootPath: root, rootInode: "10" });
      expect(first.originalContainment).toEqual(value.containment);
      const second = await edge(first, path.join(root, "album", "two.flac"));
      await rewrite(second, (proof) => {
        proof.files[0]!.sourceContainment.rootInode = "11";
        proof.files[0]!.targetContainment.rootInode = "11";
      });
      await expect(readMusicReceiptChain(db, fileId)).rejects.toThrow(MusicRenameProofConflict);
    });
    it("follows eight exact receipt links without timestamp ordering or rewriting original evidence", async () => {
      const before = await db.selectFrom("music_import_fulfillments").selectAll().execute();
      let result = (await readMusicReceiptChain(db, fileId))!;
      for (let n = 1; n <= 8; n++) {
        const proof = await edge(result, path.join(root, "album", `${n}.flac`));
        result = (await readMusicReceiptChain(db, fileId))!;
        expect(result.predecessorPlanId).toBe(proof.plan.id);
      }
      expect(await db.selectFrom("music_import_fulfillments").selectAll().execute()).toEqual(
        before
      );
      await edge(result, path.join(root, "album", "9.flac"));
      await expect(readMusicReceiptChain(db, fileId)).rejects.toBeInstanceOf(
        MusicRenameProofConflict
      );
    });
    it("refuses admission of a ninth active link before any physical write can start", async () => {
      let chain = (await readMusicReceiptChain(db, fileId))!;
      for (let n = 1; n <= 8; n++) {
        await edge(chain, path.join(path.dirname(initialPath), `${n}.flac`));
        chain = (await readMusicReceiptChain(db, fileId))!;
      }
      const ninth = await edge(chain, path.join(path.dirname(initialPath), "9.flac"), false);
      await expect(
        readMusicReceiptChain(db, fileId, { excludePlanId: ninth.plan.id })
      ).rejects.toThrow(MusicRenameProofConflict);
    });

    it.each(["branch", "cycle", "gap"])(
      "rejects a %s instead of choosing a timestamp winner",
      async (kind) => {
        const zero = (await readMusicReceiptChain(db, fileId))!;
        const first = await edge(zero, path.join(root, "album", "one.flac"));
        const one = (await readMusicReceiptChain(db, fileId))!;
        await edge(
          kind === "branch" ? zero : one,
          kind === "cycle" ? initialPath : path.join(root, "album", "two.flac")
        );
        if (kind === "gap")
          await db.deleteFrom("rename_operations").where("plan_id", "=", first.plan.id).execute();
        await expect(readMusicReceiptChain(db, fileId)).rejects.toBeInstanceOf(
          MusicRenameProofConflict
        );
      }
    );
    it("excludes only the exact still-active own operation, never completed or foreign active work", async () => {
      const base = (await readMusicReceiptChain(db, fileId))!;
      const own = await edge(base, path.join(root, "album", "one.flac"), false);
      await expect(readMusicReceiptChain(db, fileId)).rejects.toThrow();
      expect(await readMusicReceiptChain(db, fileId, { excludePlanId: own.plan.id })).toEqual(base);
      await db
        .updateTable("rename_operations")
        .set({ status: "completed", active_file_asset_id: null })
        .execute();
      await expect(
        readMusicReceiptChain(db, fileId, { excludePlanId: own.plan.id })
      ).rejects.toThrow();
    });
    it.each([
      "cancelled",
      "partial",
      "binding",
      "predecessor",
      "digest",
      "root",
      "receipt",
      "anchor",
      "mapping",
      "path",
      "shared",
    ])("holds %s chain drift", async (kind) => {
      const proof = await edge(
        (await readMusicReceiptChain(db, fileId))!,
        path.join(root, "album", "one.flac")
      );
      if (kind === "cancelled")
        await db.updateTable("rename_operations").set({ status: "cancelled" }).execute();
      if (kind === "partial")
        await db
          .updateTable("import_plans")
          .set({ status: "failed" })
          .where("id", "=", proof.plan.id)
          .execute();
      if (["binding", "predecessor", "digest", "root"].includes(kind))
        await rewrite(proof, (value) => {
          const b = JSON.parse(value.bindings);
          if (kind === "binding") delete b.receiptChain;
          if (kind === "predecessor") {
            b.receiptChain.predecessorPlanId = `rename-${"d".repeat(64)}`;
            b.receiptChain.predecessorDigest = "e".repeat(64);
          }
          if (kind === "digest") b.receiptChain.importDigest = "f".repeat(64);
          if (kind === "root") b.root.path = path.resolve("/elsewhere");
          value.bindings = JSON.stringify(b);
        });
      if (kind === "receipt")
        await db
          .updateTable("file_operations")
          .set({ expected: "{}" })
          .where("plan_id", "=", proof.plan.id)
          .where("kind", "=", "place")
          .execute();
      if (kind === "anchor")
        await db
          .insertInto("music_file_assignments")
          .values({
            file_asset_id: fileId,
            album_identity_id: album,
            edition_id: edition,
            revision: "b".repeat(64),
            updated_at: nowIso(),
          })
          .execute();
      if (kind === "mapping") await db.deleteFrom("track_file_mappings").execute();
      if (kind === "path")
        await db
          .updateTable("file_assets")
          .set({ path: "/elsewhere/file.flac" })
          .where("id", "=", fileId)
          .execute();
      if (kind === "shared")
        await db
          .updateTable("file_assets")
          .set({ link_count: 2 })
          .where("id", "=", fileId)
          .execute();
      await expect(readMusicReceiptChain(db, fileId)).rejects.toBeInstanceOf(
        MusicRenameProofConflict
      );
    });
    it.each([
      "intent-payload",
      "intent-status",
      "intent-owner",
      "journal-plan",
      "journal-status",
      "step-kind",
      "step-expected",
      "rename-payload",
      "rename-status",
    ])("never hydrates oversized %s", async (kind) => {
      await edge((await readMusicReceiptChain(db, fileId))!, path.join(root, "album", "one.flac"));
      // PostgreSQL cannot store a multi-megabyte indexed status; still exceed every valid enum.
      const indexedStatus =
        dialect.name === "postgres" && ["intent-status", "journal-status"].includes(kind);
      const huge = "x".repeat(indexedStatus ? 4096 : 8_000_001);
      if (kind === "intent-payload")
        await db.updateTable("music_import_fulfillments").set({ payload: huge }).execute();
      if (kind === "intent-status")
        await db
          .updateTable("music_import_fulfillments")
          .set({ status: huge as "completed" })
          .execute();
      if (kind === "intent-owner")
        await db.updateTable("music_import_fulfillments").set({ execution_owner: huge }).execute();
      if (kind === "journal-plan")
        await db
          .updateTable("import_plans")
          .set({ plan: huge })
          .where("id", "=", originalId)
          .execute();
      if (kind === "journal-status")
        await db
          .updateTable("import_plans")
          .set({ status: huge as "completed" })
          .where("id", "=", originalId)
          .execute();
      if (kind === "step-kind")
        await db
          .updateTable("file_operations")
          .set({ kind: huge as "place" })
          .where("plan_id", "=", originalId)
          .execute();
      if (kind === "step-expected")
        await db
          .updateTable("file_operations")
          .set({ expected: huge })
          .where("plan_id", "=", originalId)
          .execute();
      if (kind === "rename-payload")
        await db.updateTable("rename_operations").set({ payload: huge }).execute();
      if (kind === "rename-status")
        await db
          .updateTable("rename_operations")
          .set({ status: huge as "completed" })
          .execute();
      const seen: unknown[] = [];
      const instrumented = db.withPlugin({
        transformQuery: ({ node }) => node,
        async transformResult({ result }) {
          seen.push(...result.rows);
          return result;
        },
      });
      await expect(readMusicReceiptChain(instrumented, fileId)).rejects.toBeInstanceOf(
        MusicRenameProofConflict
      );
      expect(JSON.stringify(seen)).not.toContain(huge);
    });
    it("reuses an admitted transaction without writes or changing its snapshot", async () => {
      const expected = await readMusicReceiptChain(db, fileId);
      await db.transaction().execute(async (trx) => {
        expect(await readMusicReceiptChain(trx, fileId)).toEqual(expected);
      });
    });
    it.skipIf(dialect.name !== "postgres")(
      "retains native receipt intent, journal and step share locks in its caller transaction",
      async () => {
        await db.transaction().execute(async (trx) => {
          await readMusicReceiptChain(trx, fileId);
          for (const table of [
            "music_import_fulfillments",
            "import_plans",
            "file_operations",
          ] as const) {
            await expect(
              db.transaction().execute(async (other) => {
                if (table === "import_plans")
                  await other
                    .selectFrom(table)
                    .select("id")
                    .where("id", "=", originalId)
                    .forUpdate()
                    .noWait()
                    .execute();
                else
                  await other
                    .selectFrom(table)
                    .select("plan_id")
                    .where("plan_id", "=", originalId)
                    .forUpdate()
                    .noWait()
                    .execute();
              })
            ).rejects.toMatchObject({ code: "55P03" });
          }
        });
      }
    );
  });
