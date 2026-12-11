import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { testDialects } from "@mediarr/database/testing";
import { mintTestCapability } from "@mediarr/effects/testing";
import { testWriteAuthorizer } from "@mediarr/storage/testing";
import { AudiobookRepository } from "./repository.js";
import { AudiobookImport } from "./pipeline.js";
import { AudiobookTransform } from "./transform.js";
import { fulfillAudiobookImport } from "./fulfillment.js";
import { probeAudiobookFile } from "./probe.js";

const enabled = process.env.MEDIARR_AUDIOBOOK_NATIVE_ACCEPTANCE === "1";
const acceptance = enabled ? describe : describe.skip;
const execute = promisify(execFile);
const ffmpeg = process.env.MEDIARR_FFMPEG_PATH ?? "ffmpeg";
const ffprobe = process.env.MEDIARR_FFPROBE_PATH ?? "ffprobe";
const run = (command: string, args: string[]) =>
  execute(command, args, {
    windowsHide: true,
    timeout: 60_000,
    maxBuffer: 4 * 1024 * 1024,
    encoding: "utf8",
  });
const hash = async (file: string) =>
  createHash("sha256")
    .update(await readFile(file))
    .digest("hex");

acceptance.each(await testDialects())("native generated M4B recovery [$name]", ({ create }) => {
  it("retains exact fractional evidence through held completion and completed retry", async () => {
    const ctx = await create();
    const root = await mkdtemp(path.join(tmpdir(), "mediarr-native-generated-"));
    const identity = await lstat(root, { bigint: true });
    try {
      const input = path.join(root, "original.mp3");
      await run(ffmpeg, [
        "-nostdin",
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:duration=3.4",
        "-c:a",
        "libmp3lame",
        "-q:a",
        "4",
        input,
      ]);
      const originalHash = await hash(input);
      let probeCount = 0;
      const probeRunner = async (file: string) => {
        probeCount++;
        return (
          await run(ffprobe, [
            "-v",
            "error",
            "-show_format",
            "-show_streams",
            "-show_chapters",
            "-of",
            "json",
            file,
          ])
        ).stdout;
      };
      const db = ctx.handle.db;
      const repo = new AudiobookRepository(db);
      const author = await repo.findOrCreateAuthor({ name: "Native Generated Fixture" });
      const work = await repo.findOrCreateWork(author, { title: "Fractional Native Work" });
      const editionId = await repo.createEdition({ workIdentityId: work, expectedPartCount: 1 });
      const libraryRoot = path.join(root, "library");
      const policy = { preferHardlink: false, allowReflink: false, allowMove: false };
      const imported = await new AudiobookImport(db, {
        libraryRoot,
        importPolicy: policy,
        probeRunner,
        authorizeWrite: testWriteAuthorizer(),
        authorizeMutate: async () => mintTestCapability("DB_MUTATE"),
      }).importRepresentation(editionId, { sourceFiles: [{ path: input }] });
      expect(imported.status, imported.reason ?? "").toBe("imported");
      let hold = true;
      const authorize = async (transaction = db) => {
        const generated = await transaction
          .selectFrom("audiobook_import_fulfillments as f")
          .innerJoin("import_plans as p", "p.id", "f.plan_id")
          .select("f.plan_id")
          .where("f.edition_identity_id", "=", editionId)
          .where("f.status", "=", "pending")
          .where("p.status", "=", "completed")
          .where("f.payload", "like", '%"purpose":"generated-m4b"%')
          .executeTakeFirst();
        return hold && generated ? null : mintTestCapability("DB_MUTATE");
      };
      const encoder = vi.fn(async (args: string[]) => ({ code: 0, ...(await run(ffmpeg, args)) }));
      const held = await new AudiobookTransform(db, {
        libraryRoot,
        importPolicy: policy,
        probeRunner,
        ffmpeg: encoder,
        authorizeWrite: testWriteAuthorizer(),
        authorizeMutate: authorize,
      }).toM4B(editionId, imported.representationId!);
      expect(held.status, held.reason ?? "").toBe("review");
      expect(held.fulfillmentPlanId).toBeTruthy();
      expect(held.file).toBeTruthy();
      const measured = await probeAudiobookFile(held.file!, probeRunner);
      expect(measured.audioStreams.map((stream) => stream.codec)).toEqual(["aac"]);
      expect(measured.durationSeconds).toBeGreaterThan(0);
      expect(Number.isInteger(measured.durationSeconds)).toBe(false);
      const before = await db
        .selectFrom("audiobook_import_fulfillments")
        .selectAll()
        .where("plan_id", "=", held.fulfillmentPlanId!)
        .executeTakeFirstOrThrow();
      const payload = JSON.parse(before.payload);
      expect(payload.durationStorageVersion).toBe(1);
      expect(payload.totalDurationSeconds).toBe(measured.durationSeconds);
      expect(payload.parts[0].durationSeconds).toBe(measured.durationSeconds);
      const encodedHash = await hash(held.file!);
      const calls = encoder.mock.calls.length;
      const probes = probeCount;
      hold = false;
      const first = await fulfillAudiobookImport(
        db,
        before.plan_id,
        editionId,
        libraryRoot,
        authorize
      );
      expect(
        await fulfillAudiobookImport(db, before.plan_id, editionId, libraryRoot, authorize)
      ).toEqual(first);
      expect(encoder).toHaveBeenCalledTimes(calls);
      expect(probeCount).toBe(probes);
      expect((await repo.getRepresentation(first.representationId))!.total_duration_seconds).toBe(
        Math.round(measured.durationSeconds!)
      );
      expect((await repo.listParts(first.representationId))[0]!.duration_seconds).toBe(
        Math.round(measured.durationSeconds!)
      );
      expect(
        (
          await db
            .selectFrom("audiobook_import_fulfillments")
            .select("payload")
            .where("plan_id", "=", before.plan_id)
            .executeTakeFirstOrThrow()
        ).payload
      ).toBe(before.payload);
      expect(await db.selectFrom("import_plans").select("id").execute()).toHaveLength(2);
      expect(await repo.listRepresentations(editionId)).toHaveLength(2);
      expect(await hash(input)).toBe(originalHash);
      expect(await hash(imported.files[0]!)).toBe(originalHash);
      expect(await hash(held.file!)).toBe(encodedHash);
    } finally {
      await ctx.cleanup();
      const current = await lstat(root, { bigint: true });
      if (
        current.isSymbolicLink() ||
        !current.isDirectory() ||
        current.dev !== identity.dev ||
        current.ino !== identity.ino
      )
        throw new Error("Native generated fixture identity changed; retaining it for review");
      await rm(root, { recursive: true, force: true });
    }
  }, 90_000);
});
