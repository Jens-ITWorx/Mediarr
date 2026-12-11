import { randomUUID } from "node:crypto";
import {
  copyFile,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
  type FileHandle,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { nowIso } from "@mediarr/database";
import { spawnFfmpeg } from "@mediarr/audiobooks";
import {
  captureTargetContainment,
  editOwnedFlacTitle,
  flacTitleCopyReview,
  flacTagCopyReview,
  ImportExecutor,
  partialPathFor,
  planImport,
  readCompletedImportReceipt,
  readFlacPreservation,
  StagedDerivationJournal,
  verifyTargetContainment,
  type FlacToolRunner,
} from "@mediarr/storage";
import { testWriteAuthorizer } from "@mediarr/storage/testing";

const mandatory = process.env.MEDIARR_FLAC_ACCEPTANCE === "1";
const nativeRunner: FlacToolRunner = (tool, args, options) => spawnFfmpeg(tool)(args, options);
const options = { timeoutMs: 120_000, maxOutputBytes: 64 * 1024 };
it.runIf(mandatory)(
  "requires real Linux and pinned Xiph tools when native acceptance is enabled",
  async () => {
    expect(process.platform).toBe("linux");
    for (const tool of ["flac", "metaflac"] as const) {
      const result = await nativeRunner(tool, ["--version"], options);
      expect(result.code).toBe(0);
      expect(result.stdout.trim()).toBe(`${tool} 1.4.2`);
    }
  }
);

describe.runIf(mandatory && process.platform === "linux")(
  "native descriptor-owned FLAC correction",
  () => {
    async function fixture(tags = false) {
      const context = await createSqliteTestDb();
      const db = context.handle.db;
      const dir = await mkdtemp(path.join(tmpdir(), "mediarr-native-flac-"));
      const original = path.join(dir, "original.flac"),
        stagePath = path.join(dir, "stage.flac"),
        targetPath = path.join(dir, "corrected.flac"),
        pcmPath = path.join(dir, "fixture.raw"),
        cuePath = path.join(dir, "fixture.cue"),
        picturePath = path.join(dir, "fixture.png");
      let stage: FileHandle | undefined;
      const cleanup = async () => {
        await stage?.close().catch(() => undefined);
        await context.cleanup();
        if (
          path.dirname(dir) !== path.resolve(tmpdir()) ||
          !path.basename(dir).startsWith("mediarr-native-flac-")
        )
          throw new Error("Unsafe native FLAC fixture cleanup");
        await rm(dir, { recursive: true, force: true });
      };
      try {
        const pcm = Buffer.alloc(288000 * 2 * 3);
        for (let sample = 0; sample < 288000; sample++) {
          pcm.writeIntLE(((sample * 127) % 1000000) - 500000, sample * 6, 3);
          pcm.writeIntLE(((sample * 251) % 1000000) - 500000, sample * 6 + 3, 3);
        }
        await writeFile(pcmPath, pcm, { flag: "wx" });
        expect(
          (
            await nativeRunner(
              "flac",
              [
                "--silent",
                "--force-raw-format",
                "--endian=little",
                "--sign=signed",
                "--channels=2",
                "--bps=24",
                "--sample-rate=96000",
                "--padding=16384",
                "--tag=ARTIST=One",
                "--tag=ARTIST=Two",
                "--tag=TITLE=Original title",
                "--tag=title=Duplicate title",
                "--tag=RATING=5",
                "--tag=ALBUM=Old album",
                "--tag=DISC=1/2",
                "--tag=TRACK_NUMBER=1/12",
                "--tag=DATE=1999-11-21",
                "--tag=ALBUMARTIST=One",
                "--tag=ALBUMARTIST=Two",
                `--output-name=${original}`,
                pcmPath,
              ],
              options
            )
          ).code
        ).toBe(0);
        await writeFile(
          cuePath,
          'FILE "original.flac" WAVE\n  TRACK 01 AUDIO\n    INDEX 01 00:00:00\n  TRACK 02 AUDIO\n    INDEX 01 00:01:00\n',
          { flag: "wx" }
        );
        await writeFile(
          picturePath,
          Buffer.from(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aP9sAAAAASUVORK5CYII=",
            "base64"
          ),
          { flag: "wx" }
        );
        expect(
          (
            await nativeRunner(
              "metaflac",
              [
                `--import-cuesheet-from=${cuePath}`,
                "--add-seekpoint=1s",
                `--import-picture-from=3|image/png|Fixture artwork|1x1x16|${picturePath}`,
                original,
              ],
              options
            )
          ).code
        ).toBe(0);
        const source = await readFlacPreservation(original);
        expect(source.audio).toMatchObject({
          sampleRate: 96000,
          channels: 2,
          bitsPerSample: 24,
          totalSamples: 288000,
        });
        expect(source.metadata.map((block) => block.type)).toEqual(
          expect.arrayContaining([0, 3, 5, 6])
        );
        const sourceId = randomUUID(),
          id = randomUUID(),
          stamp = nowIso();
        await db
          .insertInto("file_assets")
          .values({
            id: sourceId,
            path: original,
            size_bytes: source.identity.sizeBytes,
            mtime: new Date(Number(BigInt(source.mtimeNs) / 1000000n)).toISOString(),
            media_info: null,
            discovered_at: stamp,
            verified_at: stamp,
            missing_since: null,
            created_at: stamp,
            updated_at: stamp,
            device_id: source.identity.deviceId,
            inode: source.identity.inode,
            link_count: 1,
            quick_hash: null,
            import_quality: "flac24",
            import_revision: null,
            post_processing_until: null,
          })
          .execute();
        const copyPlan = await planImport({
          probeCapabilities: false,
          files: [
            { sourcePath: original, targetPath: stagePath, sourceContentSha256: source.sha256 },
          ],
          preserveSource: true,
          policy: { preferHardlink: false, allowReflink: false, allowMove: false },
        });
        copyPlan.captureTargetIdentity = true;
        const guardWrite = vi.fn(async () => {}),
          journal = new StagedDerivationJournal(db, { guardWrite });
        const owner = {
          jobId: randomUUID(),
          owner: "native-fixture",
          token: randomUUID(),
          generation: 1,
        };
        const review = flacTitleCopyReview(source, "Corrected \u00e9 title");
        const tagReview = flacTagCopyReview(source, {
          title: review.title,
          album: "Corrected album",
          discNumber: 2,
          trackNumber: 3,
        });
        let revision = 0;
        const executor = new ImportExecutor(db, {
          stagedDerivationId: id,
          freshCopyContainment: await captureTargetContainment(dir, stagePath),
          guardJournalWrite: guardWrite,
          authorizeWrite: testWriteAuthorizer(),
          requireFreshArtifacts: true,
          onFreshArtifactCreated: async (artifact) => {
            expect(artifact.planId).toBe(copyPlan.id);
            expect(artifact.sourcePath).toBe(original);
            expect(artifact.path).toBe(partialPathFor(stagePath));
            expect((await artifact.handle.stat()).size).toBe(0);
            const recorded = await journal.recordCreated(id, revision, owner, artifact.identity);
            revision = recorded.revision;
            stage = artifact.handle;
            expect(JSON.parse((await journal.read(id)).created_identity!).inode).toBe(
              String((await stage.stat({ bigint: true })).ino)
            );
          },
        });
        await executor.createPlan(copyPlan, (trx) =>
          journal.materialize(trx, {
            id,
            kind: tags ? "flac_tags" : "flac_title",
            resourceRef: "music:native-fixture",
            requestKey: id,
            sourceFileAssetId: sourceId,
            copyPlanId: copyPlan.id,
            copyPlan,
            stagePath,
            targetPath,
            intent: tags ? tagReview : review,
          })
        );
        revision = (await journal.claimCopy(id, revision, owner)).revision;
        expect((await executor.execute(copyPlan.id)).status).toBe("completed");
        const placed = await readCompletedImportReceipt(db, copyPlan);
        revision = (await journal.recordCopied(id, revision, owner, { ...placed, linkCount: 1 }))
          .revision;
        expect(stage).toBeDefined();
        return {
          ...context,
          db,
          dir,
          original,
          stagePath,
          targetPath,
          stage: stage!,
          sourceId,
          source,
          id,
          owner,
          journal,
          revision,
          review,
          tagReview,
          copyPlan,
          guardWrite,
          cleanup,
        };
      } catch (error) {
        await cleanup();
        throw error;
      }
    }

    it.each([false, true])(
      "preserves real high-resolution audio and optional metadata (%s), then recovers metadata without native replay",
      async (tags) => {
        const f = await fixture(tags),
          runner = vi.fn(nativeRunner);
        try {
          const originalAsset = await f.db
            .selectFrom("file_assets")
            .selectAll()
            .where("id", "=", f.sourceId)
            .executeTakeFirstOrThrow();
          const result = await editOwnedFlacTitle({
            db: f.db,
            journal: f.journal,
            id: f.id,
            revision: f.revision,
            owner: f.owner,
            stage: f.stage,
            runner,
            authorizeWrite: testWriteAuthorizer(),
          });
          expect(result.derivation.phase).toBe("sealed");
          const derived = await readFlacPreservation(f.stagePath);
          expect(derived.audio).toEqual(f.source.audio);
          expect(derived.metadata).toEqual(f.source.metadata);
          expect(derived.comments!.entries.filter((tag) => /^artist=/i.test(tag))).toEqual([
            "ARTIST=One",
            "ARTIST=Two",
          ]);
          expect(derived.comments!.entries.filter((tag) => /^title=/i.test(tag))).toEqual([
            `TITLE=${f.review.title}`,
          ]);
          if (tags) {
            expect(derived.comments!.entries).toEqual(
              expect.arrayContaining([
                "ALBUM=Corrected album",
                "DISCNUMBER=2/2",
                "TRACKNUMBER=3/12",
                "DATE=1999-11-21",
                "ALBUMARTIST=One",
                "ALBUMARTIST=Two",
              ])
            );
            expect(JSON.parse(result.derivation.sealed_evidence!).proof.kind).toBe("flac_tags_v2");
            expect(
              derived.comments!.entries.filter((tag) => /^(DISC|TRACK|TRACK_NUMBER)=/i.test(tag))
            ).toEqual([]);
          }
          expect(derived.sha256).not.toBe(f.source.sha256);
          expect(await readFlacPreservation(f.original)).toEqual(f.source);
          const plan = await planImport({
            probeCapabilities: false,
            files: [
              {
                sourcePath: f.stagePath,
                targetPath: f.targetPath,
                sourceContentSha256: derived.sha256,
                role: "media",
              },
            ],
            preserveSource: false,
            policy: { preferHardlink: false, allowReflink: false, allowMove: true },
          });
          plan.captureTargetIdentity = true;
          plan.files[0]!.sourceLinkCount = 1;
          const containment = await captureTargetContainment(f.dir, f.targetPath);
          const executor = new ImportExecutor(f.db, {
            stagedDerivationId: f.id,
            guardJournalWrite: async () => {},
            authorizeWrite: testWriteAuthorizer(),
            requireFreshArtifacts: true,
            anchorMoveParents: true,
            verifyTarget: async () => verifyTargetContainment(containment),
          });
          await executor.createPlan(plan, (trx) =>
            f.journal
              .materializePlacement(trx, f.id, result.derivation.revision, f.owner, plan)
              .then(() => {})
          );
          const placing = await f.journal.read(f.id);
          expect((await executor.execute(plan.id)).status).toBe("completed");
          await expect(readFile(f.stagePath)).rejects.toMatchObject({ code: "ENOENT" });
          expect(String((await f.stage.stat({ bigint: true })).ino)).toBe(derived.identity.inode);
          const pending = await f.journal.recordPlaced(f.id, placing.revision, f.owner);
          const assetId = randomUUID();
          await expect(
            f.journal.completeMetadata(f.id, pending.revision, f.owner, async (trx) => {
              await trx
                .insertInto("file_assets")
                .values({
                  ...originalAsset,
                  id: assetId,
                  path: f.targetPath,
                  inode: derived.identity.inode,
                  device_id: derived.identity.deviceId,
                })
                .execute();
              throw new Error("synthetic database failure after placement");
            })
          ).rejects.toThrow("synthetic database failure");
          const calls = runner.mock.calls.length,
            nextOwner = { ...f.owner, token: randomUUID(), generation: 2 };
          const recovered = await f.journal.claimPlacedRecovery(f.id, pending.revision, nextOwner);
          await f.journal.completeMetadata(f.id, recovered.revision, nextOwner, async (trx) => {
            const current = await readFlacPreservation(f.targetPath, {
              expected: derived.identity,
            });
            expect(current.sha256).toBe(derived.sha256);
            await trx
              .insertInto("file_assets")
              .values({
                ...originalAsset,
                id: assetId,
                path: f.targetPath,
                inode: derived.identity.inode,
                device_id: derived.identity.deviceId,
              })
              .execute();
            return assetId;
          });
          expect(runner.mock.calls.length).toBe(calls);
          expect(
            await f.db
              .selectFrom("file_assets")
              .selectAll()
              .where("id", "=", f.sourceId)
              .executeTakeFirstOrThrow()
          ).toEqual(originalAsset);
          expect(await readFlacPreservation(f.original)).toEqual(f.source);
        } finally {
          await f.cleanup();
        }
      }
    );

    it("edits only the held object after a pathname replacement and refuses to seal the foreign stage", async () => {
      const f = await fixture(),
        saved = `${f.stagePath}.owned`;
      const runner: FlacToolRunner = async (tool, args, settings) => {
        if (tool === "metaflac" && args.includes("--remove-tag=TITLE")) {
          await rename(f.stagePath, saved);
          await copyFile(f.original, f.stagePath);
        }
        return nativeRunner(tool, args, settings);
      };
      try {
        await expect(
          editOwnedFlacTitle({
            db: f.db,
            journal: f.journal,
            id: f.id,
            revision: f.revision,
            owner: f.owner,
            stage: f.stage,
            runner,
            authorizeWrite: testWriteAuthorizer(),
          })
        ).rejects.toThrow(/changed/);
        expect((await readFlacPreservation(f.stagePath)).sha256).toBe(f.source.sha256);
        expect(
          (await readFlacPreservation(saved)).comments!.entries.filter((tag) =>
            /^title=/i.test(tag)
          )
        ).toEqual([`TITLE=${f.review.title}`]);
        const held = await f.journal.read(f.id);
        expect(held.phase).toBe("needs_review");
        expect(held.sealed_evidence).toBeNull();
        await expect(f.journal.claimPlacedRecovery(f.id, held.revision, f.owner)).rejects.toThrow();
        expect(await readFlacPreservation(f.original)).toEqual(f.source);
      } finally {
        await f.cleanup();
      }
    });

    it("retains a cancelled post-child mutation without sealing or adopting it", async () => {
      const f = await fixture(),
        controller = new AbortController();
      const runner: FlacToolRunner = async (tool, args, settings) => {
        const result = await nativeRunner(tool, args, settings);
        if (tool === "metaflac" && args.includes("--remove-tag=TITLE"))
          controller.abort(new Error("cancelled after child close"));
        return result;
      };
      try {
        await expect(
          editOwnedFlacTitle({
            db: f.db,
            journal: f.journal,
            id: f.id,
            revision: f.revision,
            owner: f.owner,
            stage: f.stage,
            runner,
            authorizeWrite: testWriteAuthorizer(),
            signal: controller.signal,
          })
        ).rejects.toThrow("cancelled after child close");
        const held = await f.journal.read(f.id);
        expect(held.phase).toBe("needs_review");
        expect(held.sealed_evidence).toBeNull();
        await expect(f.journal.claimPlacedRecovery(f.id, held.revision, f.owner)).rejects.toThrow();
        expect(await readFlacPreservation(f.original)).toEqual(f.source);
      } finally {
        await f.cleanup();
      }
    });

    it.each([
      { location: "journal", linkCount: undefined },
      { location: "journal", linkCount: 2 },
      { location: "copy", linkCount: undefined },
      { location: "copy", linkCount: 2 },
    ])(
      "refuses $location copy receipt linkCount $linkCount before native mutation",
      async ({ location, linkCount }) => {
        const f = await fixture(),
          runner = vi.fn(nativeRunner),
          authorizeWrite = vi.fn(testWriteAuthorizer());
        try {
          const before = await f.journal.read(f.id);
          if (location === "journal") {
            const step = await f.db
              .selectFrom("file_operations")
              .selectAll()
              .where("plan_id", "=", f.copyPlan.id)
              .where("kind", "=", "place")
              .executeTakeFirstOrThrow();
            const expected = JSON.parse(step.expected);
            if (linkCount === undefined) delete expected.targetReceipt.linkCount;
            else expected.targetReceipt.linkCount = linkCount;
            await f.db
              .updateTable("file_operations")
              .set({ expected: JSON.stringify(expected) })
              .where("id", "=", step.id)
              .execute();
          } else {
            const receipt = JSON.parse(before.copy_receipt!);
            if (linkCount === undefined) delete receipt.linkCount;
            else receipt.linkCount = linkCount;
            await f.db
              .updateTable("staged_derivations")
              .set({ copy_receipt: JSON.stringify(receipt) })
              .where("id", "=", f.id)
              .execute();
          }
          await expect(
            editOwnedFlacTitle({
              db: f.db,
              journal: f.journal,
              id: f.id,
              revision: f.revision,
              owner: f.owner,
              stage: f.stage,
              runner,
              authorizeWrite,
            })
          ).rejects.toThrow(/receipt/);
          expect(runner).not.toHaveBeenCalled();
          expect(authorizeWrite).not.toHaveBeenCalled();
          const row = await f.journal.read(f.id);
          expect(row.phase).toBe("copied");
          expect(row.revision).toBe(before.revision);
          expect(row.sealed_evidence).toBeNull();
          expect((await readFlacPreservation(f.stagePath)).sha256).toBe(f.source.sha256);
          expect(await readFlacPreservation(f.original)).toEqual(f.source);
        } finally {
          await f.cleanup();
        }
      }
    );

    it("refuses a held-stage payload changed during the final sync and never seals stale codec proof", async () => {
      const f = await fixture();
      const sync = f.stage.sync.bind(f.stage);
      const syncSpy = vi.spyOn(f.stage, "sync").mockImplementationOnce(async () => {
        const byte = Buffer.alloc(1);
        expect((await f.stage.read(byte, 0, 1, f.source.audio.offset)).bytesRead).toBe(1);
        byte[0] = byte[0]! ^ 1;
        expect((await f.stage.write(byte, 0, 1, f.source.audio.offset)).bytesWritten).toBe(1);
        await sync();
      });
      try {
        await expect(
          editOwnedFlacTitle({
            db: f.db,
            journal: f.journal,
            id: f.id,
            revision: f.revision,
            owner: f.owner,
            stage: f.stage,
            runner: nativeRunner,
            authorizeWrite: testWriteAuthorizer(),
          })
        ).rejects.toThrow(/changed retained media|changed before sealing/);
        expect(syncSpy).toHaveBeenCalledOnce();
        const held = await f.journal.read(f.id);
        expect(held.phase).toBe("needs_review");
        expect(held.sealed_evidence).toBeNull();
        await expect(f.journal.claimPlacedRecovery(f.id, held.revision, f.owner)).rejects.toThrow();
        expect(await readFlacPreservation(f.original)).toEqual(f.source);
      } finally {
        syncSpy.mockRestore();
        await f.cleanup();
      }
    });

    it("rejects a payload changed after the derived codec child closes despite its successful exit", async () => {
      const f = await fixture();
      let changed = false;
      const runner: FlacToolRunner = async (tool, args, settings) => {
        const result = await nativeRunner(tool, args, settings);
        if (
          tool === "flac" &&
          args.includes("--test") &&
          args.includes(`/proc/${process.pid}/fd/${f.stage.fd}`)
        ) {
          expect(result.code).toBe(0);
          const byte = Buffer.alloc(1);
          expect((await f.stage.read(byte, 0, 1, f.source.audio.offset)).bytesRead).toBe(1);
          byte[0] = byte[0]! ^ 1;
          expect((await f.stage.write(byte, 0, 1, f.source.audio.offset)).bytesWritten).toBe(1);
          changed = true;
        }
        return result;
      };
      try {
        await expect(
          editOwnedFlacTitle({
            db: f.db,
            journal: f.journal,
            id: f.id,
            revision: f.revision,
            owner: f.owner,
            stage: f.stage,
            runner,
            authorizeWrite: testWriteAuthorizer(),
          })
        ).rejects.toThrow(/changed during native codec validation/);
        expect(changed).toBe(true);
        const held = await f.journal.read(f.id);
        expect(held.phase).toBe("needs_review");
        expect(held.sealed_evidence).toBeNull();
        await expect(f.journal.claimPlacedRecovery(f.id, held.revision, f.owner)).rejects.toThrow();
        expect(await readFlacPreservation(f.original)).toEqual(f.source);
      } finally {
        await f.cleanup();
      }
    });
  }
);
