import { randomUUID } from "node:crypto";
import type { StatOptions } from "node:fs";
import { mkdtemp, readFile, rm, rename, writeFile, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { spawnFfmpeg } from "@mediarr/audiobooks";
import { FileAssetRepository } from "@mediarr/domain";
import {
  ImportExecutor,
  StagedDerivationJournal,
  editOwnedMp3Tags,
  mp3TagCopyReview,
  readMp3Preservation,
  planImport,
  readCompletedImportReceipt,
  statIdentity,
  captureTargetContainment,
  type Mp3ToolRunner,
} from "@mediarr/storage";
import { testWriteAuthorizer } from "@mediarr/storage/testing";

const mandatory = process.env.MEDIARR_MP3_ACCEPTANCE === "1";
const options = { timeoutMs: 30_000, maxOutputBytes: 64 * 1024 };
const native = spawnFfmpeg("ffmpeg");
it.runIf(mandatory)("requires real Linux and FFmpeg for enabled MP3 acceptance", async () => {
  expect(process.platform).toBe("linux");
  expect((await native(["-version"], options)).code).toBe(0);
});
describe.runIf(mandatory && process.platform === "linux")("native owned MP3 mutation", () => {
  async function fixture(version = 3, albumArtist = false) {
    const ctx = await createSqliteTestDb(),
      db = ctx.handle.db;
    const root = await mkdtemp(path.join(tmpdir(), "mediarr-native-mp3-"));
    let stage: FileHandle | undefined;
    const close = async () => {
      await stage?.close();
      await ctx.cleanup();
      if (
        path.dirname(root) !== path.resolve(tmpdir()) ||
        !path.basename(root).startsWith("mediarr-native-mp3-")
      )
        throw new Error("Unsafe fixture cleanup");
      await rm(root, { recursive: true, force: true });
    };
    try {
      const source = path.join(root, "original.mp3"),
        stagePath = path.join(root, "stage.mp3"),
        targetPath = path.join(root, "corrected.mp3");
      const encoded = await native(
        [
          "-v",
          "error",
          "-nostdin",
          "-f",
          "lavfi",
          "-i",
          "sine=frequency=440:sample_rate=44100",
          "-t",
          "1",
          "-c:a",
          "libmp3lame",
          "-id3v2_version",
          String(version),
          "-metadata_header_padding",
          "1024",
          "-metadata",
          "title=Old title",
          "-metadata",
          "album=Old album",
          "-metadata",
          "artist=First / Second",
          "-metadata",
          "track=3/12",
          "-metadata",
          "disc=1/2",
          source,
        ],
        options
      );
      expect(encoded.code, encoded.stderr).toBe(0);
      const proof = await readMp3Preservation(source);
      expect(proof.paddingBytes).toBe(1024);
      const review = await mp3TagCopyReview(proof, {
        title: "New title",
        album: "New album",
        discNumber: 2,
        trackNumber: 4,
        ...(albumArtist ? {albumArtist:"Various Artists"} : {}),
      });
      const asset = await new FileAssetRepository(db).upsertByPath({
        path: source,
        ...(await statIdentity(source)),
      });
      const plan = await planImport({
        probeCapabilities: false,
        files: [
          {
            sourcePath: source,
            targetPath: stagePath,
            sourceContentSha256: proof.sha256,
            role: "media",
          },
        ],
        preserveSource: true,
        policy: { preferHardlink: false, allowReflink: false, allowMove: false },
      });
      plan.captureTargetIdentity = true;
      const id = `flac-title-${"a".repeat(64)}`,
        journal = new StagedDerivationJournal(db, { guardWrite: async () => {} });
      const owner = {
        jobId: randomUUID(),
        owner: "mp3-fixture",
        token: randomUUID(),
        generation: 1,
      };
      let revision = 0;
      const executor = new ImportExecutor(db, {
        stagedDerivationId: id,
        guardJournalWrite: async (trx, planId) => {
          const row = await journal.read(id, trx);
          expect(planId).toBe(plan.id);
          expect(row.phase).toBe("copying");
          expect(row.revision).toBe(revision);
          expect(row.execution_job_id).toBe(owner.jobId);
          expect(row.execution_owner).toBe(owner.owner);
          expect(row.execution_token).toBe(owner.token);
          expect(row.execution_generation).toBe(owner.generation);
          expect(row.copy_plan_id).toBe(plan.id);
          expect(JSON.parse(row.intent).copyPlan).toEqual(plan);
        },
        freshCopyContainment: await captureTargetContainment(root, stagePath),
        authorizeWrite: testWriteAuthorizer(),
        dialect: "sqlite",
        requireFreshArtifacts: true,
        onFreshArtifactCreated: async (artifact) => {
          revision = (await journal.recordCreated(id, revision, owner, artifact.identity)).revision;
          stage = artifact.handle;
        },
      });
      await executor.createPlan(plan, (trx) =>
        journal.materialize(trx, {
          id,
          kind: "mp3_tags",
          resourceRef: "music:mp3-fixture",
          requestKey: id,
          sourceFileAssetId: asset.id,
          copyPlanId: plan.id,
          copyPlan: plan,
          stagePath,
          targetPath,
          intent: review,
        })
      );
      revision = (await journal.claimCopy(id, 0, owner)).revision;
      const execution = await executor.execute(plan.id);
      expect(
        execution.status,
        JSON.stringify(
          await db
            .selectFrom("file_operations")
            .select(["kind", "state", "error"])
            .where("plan_id", "=", plan.id)
            .execute()
        )
      ).toBe("completed");
      revision = (
        await journal.recordCopied(id, revision, owner, await readCompletedImportReceipt(db, plan))
      ).revision;
      expect(stage).toBeDefined();
      const original = await readFile(source);
      const apply = (
        runner: Mp3ToolRunner = native,
        signal?: AbortSignal,
        authorizeWrite = testWriteAuthorizer()
      ) =>
        editOwnedMp3Tags({
          db,
          journal,
          id,
          revision,
          owner,
          stage: stage!,
          runner,
          authorizeWrite,
          ...(signal ? { signal } : {}),
        });
      return { apply, close, source, stagePath, root, journal, id, original, proof, stage: stage! };
    } catch (error) {
      await close();
      throw error;
    }
  }
  it.each([3, 4])(
    "seals exact ID3v2.%s payload and original-preserving owned-copy proof",
    async (version) => {
      const f = await fixture(version);
      try {
        const sealed = await f.apply();
        expect(sealed.derivation.phase).toBe("sealed");
        expect(JSON.parse(sealed.derivation.sealed_evidence!).proof).toMatchObject({
          kind: "mp3_tags_v3",
          tool: "jamp3",
          toolVersion: "0.6.1",
          payload: f.proof.payload,
        });
        expect(await readFile(f.source)).toEqual(f.original);
      } finally {
        await f.close();
      }
    }
  );
  it("seals explicit TPE2 authority as v4 on the descriptor-owned copy",async()=>{
    const f=await fixture(3,true);
    try{
      const sealed=await f.apply();
      expect(JSON.parse(sealed.derivation.sealed_evidence!).proof.kind).toBe("mp3_tags_v4");
      expect((await readMp3Preservation(f.stagePath)).albumArtist).toEqual({status:"recorded",value:"Various Artists"});
      expect(await readFile(f.source)).toEqual(f.original);
    }finally{await f.close();}
  });
  it("never modifies a foreign stage pathname and refuses to seal the detached owned object", async () => {
    const f = await fixture();
    let calls = 0;
    const foreign = Buffer.from("foreign untouched bytes");
    try {
      await expect(
        f.apply(async (args, opts) => {
          const result = await native(args, opts);
          if (++calls === 1) {
            await rename(f.stagePath, path.join(f.root, "detached.mp3"));
            await writeFile(f.stagePath, foreign, { flag: "wx" });
          }
          return result;
        })
      ).rejects.toThrow(/changed before sealing/i);
      expect(await readFile(f.stagePath)).toEqual(foreign);
      expect(await readFile(f.source)).toEqual(f.original);
      expect((await f.journal.read(f.id)).phase).toBe("needs_review");
    } finally {
      await f.close();
    }
  });
  it("retains cancellation after native validation without sealing or changing the original", async () => {
    const f = await fixture(),
      controller = new AbortController();
    let calls = 0;
    try {
      await expect(
        f.apply(async (args, opts) => {
          const result = await native(args, opts);
          if (++calls === 2) controller.abort();
          return result;
        }, controller.signal)
      ).rejects.toThrow();
      expect((await f.journal.read(f.id)).phase).toBe("needs_review");
      expect(await readFile(f.source)).toEqual(f.original);
    } finally {
      await f.close();
    }
  });
  it("refuses a same-size owned-copy rewrite after its final hash and never seals stale evidence", async () => {
    const f = await fixture();
    const stat = f.stage.stat.bind(f.stage);
    let reads = 0;
    const spy = vi.spyOn(f.stage, "stat").mockImplementation(async (settings?: StatOptions) => {
      const captured = await stat(settings);
      if (++reads === 6)
        await f.stage.write(Buffer.from([123]), 0, 1, f.proof.identity.sizeBytes - 1);
      return captured;
    });
    try {
      await expect(f.apply()).rejects.toThrow(/changed after final verification/);
      expect((await f.journal.read(f.id)).phase).toBe("needs_review");
      expect(await readFile(f.source)).toEqual(f.original);
    } finally {
      spy.mockRestore();
      await f.close();
    }
  });
});
