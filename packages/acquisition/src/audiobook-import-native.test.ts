import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { beforeAll, describe, expect, it } from "vitest";
import { nowIso, sql } from "@mediarr/database";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import {
  AudiobookRepository,
  readAudiobookAcquisitionMaterial,
  recordAudiobookAcquisitionIntent,
  probeAudiobookFile,
  type AudioProbeRunner,
} from "@mediarr/audiobooks";
import { mintTestCapability } from "@mediarr/effects/testing";
import { createAudiobookDomainMatcher, type DecisionPolicy } from "@mediarr/release-engine";
import { importAcquiredAudiobook, type AcquiredAudiobookImportDeps } from "./audiobook-import.js";

const execFileAsync = promisify(execFile);
const enabled = process.env.MEDIARR_AUDIOBOOK_NATIVE_ACCEPTANCE === "1";
const ffmpeg = process.env.MEDIARR_FFMPEG_PATH ?? "ffmpeg";
const ffprobe = process.env.MEDIARR_FFPROBE_PATH ?? "ffprobe";
const commandOptions = { timeout: 30_000, maxBuffer: 1024 * 1024, windowsHide: true };
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
type AudioTarget = NonNullable<DecisionPolicy["audioPolicy"]>["target"];

async function run(command: string, args: string[]) {
  return execFileAsync(command, args, commandOptions);
}

const nativeProbe: AudioProbeRunner = async (filePath) => {
  const { stdout } = await run(ffprobe, [
    "-v",
    "quiet",
    "-print_format",
    "json",
    "-show_format",
    "-show_streams",
    "-show_chapters",
    filePath,
  ]);
  return stdout;
};

async function guardedCleanup(root: string, expected: { dev: bigint; ino: bigint }): Promise<void> {
  const actual = await realpath(root);
  const parent = await realpath(tmpdir());
  const identity = await lstat(actual, { bigint: true });
  if (
    path.dirname(actual) !== parent ||
    !path.basename(actual).startsWith("mediarr-audio-native-") ||
    !identity.isDirectory() ||
    identity.dev !== expected.dev ||
    identity.ino !== expected.ino
  )
    throw new Error("Refusing cleanup outside the identified native Audio fixture directory");
  await rm(actual, { recursive: true, force: true });
}

async function createMedia(root: string, kind: "aac" | "aac-mp3"): Promise<string> {
  const sourceRoot = path.join(root, "downloads");
  await mkdir(sourceRoot, { recursive: true });
  const source = path.join(sourceRoot, kind === "aac" ? "part-1.m4a" : "part-1.mka");
  if (kind === "aac") {
    await run(ffmpeg, [
      "-nostdin",
      "-v",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:sample_rate=44100:duration=0.4",
      "-c:a",
      "aac",
      "-b:a",
      "96k",
      "-movflags",
      "+faststart",
      source,
    ]);
  } else {
    await run(ffmpeg, [
      "-nostdin",
      "-v",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:sample_rate=44100:duration=0.4",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=660:sample_rate=44100:duration=0.4",
      "-map",
      "0:a:0",
      "-map",
      "1:a:0",
      "-c:a:0",
      "aac",
      "-b:a:0",
      "96k",
      "-c:a:1",
      "libmp3lame",
      "-b:a:1",
      "96k",
      "-shortest",
      source,
    ]);
  }
  return source;
}

async function fixture(
  create: () => Promise<TestDbContext>,
  target: AudioTarget,
  media: "aac" | "aac-mp3"
) {
  const root = await mkdtemp(path.join(tmpdir(), "mediarr-audio-native-"));
  const rootIdentity = await lstat(root, { bigint: true });
  let ctx: TestDbContext | undefined;
  try {
    ctx = await create();
    const db = ctx.handle.db;
    const library = path.join(root, "library");
    const source = await createMedia(root, media);
    const repo = new AudiobookRepository(db);
    const authorId = await repo.findOrCreateAuthor({ name: "Native Fixture Author" });
    const workId = await repo.findOrCreateWork(authorId, { title: "Native Fixture Audio" });
    const editionId = await repo.createEdition({ workIdentityId: workId, expectedPartCount: 1 });
    const profileId = randomUUID();
    const stamp = nowIso();
    await db
      .insertInto("quality_profiles")
      .values({
        id: profileId,
        name: "Native Audio policy",
        items: "[]",
        quality_groups: null,
        cutoff: "WEBDL-1080p",
        upgrades_allowed: 1,
        min_format_score: 0,
        cutoff_format_score: null,
        format_scores: "{}",
        size_limits: "{}",
        created_at: stamp,
        updated_at: stamp,
      })
      .execute();
    const policy: DecisionPolicy = {
      profileId,
      allowedQualities: [],
      cutoff: "WEBDL-1080p",
      upgradesAllowed: true,
      minFormatScore: 0,
      cutoffFormatScore: null,
      formatScores: {},
      sizeLimits: {},
      minimumSeeders: 1,
      formats: [],
      delay: {
        preferredProtocol: "either",
        torrentDelayMinutes: 0,
        usenetDelayMinutes: 0,
        bypassAboveFormatScore: null,
      },
      audioPolicy: { version: 1, target },
    };
    let probeCalls = 0;
    const deps: AcquiredAudiobookImportDeps = {
      db,
      expectedLibraryRoot: library,
      importPolicy: { preferHardlink: false, allowReflink: false, allowMove: false },
      authorizeMetadata: async () => mintTestCapability("DB_MUTATE"),
      authorizeWrite: async () => mintTestCapability("FILESYSTEM_WRITE"),
      assertActive: async () => undefined,
      probeRunner: async (filePath) => {
        probeCalls++;
        return nativeProbe(filePath);
      },
      resolveCurrent: async (trx, resourceRef) => ({
        ...(await readAudiobookAcquisitionMaterial(trx, editionId)),
        libraryRoot: library,
        policy,
        target: { resourceRef, domain: "audiobook", title: "Native Fixture Audio" },
        intent: {
          domain: "audiobook",
          granularity: "item",
          title: "Native Fixture Author Native Fixture Audio",
        },
        matcher: createAudiobookDomainMatcher(() => ({ ok: true })),
        fingerprint: "b".repeat(64),
      }),
    };
    const grabId = randomUUID();
    await sql`insert into grabs (id, release_title, resource_ref, status, grabbed_at, correlation_id)
      values (${grabId}, 'Native original Audio', ${`audiobook-edition:${editionId}`}, 'pending', ${stamp}, ${randomUUID()})`.execute(
      db
    );
    const material = await readAudiobookAcquisitionMaterial(db, editionId);
    await db.transaction().execute((trx) =>
      recordAudiobookAcquisitionIntent(
        trx,
        grabId,
        {
          version: 1,
          editionId,
          manual: true,
          materialBindingSha256: material.materialBindingSha256,
          policySha256: createHash("sha256").update(JSON.stringify(policy)).digest("hex"),
          qualityProfileId: null,
          resolvedProfileId: profileId,
          audioTarget: target,
          libraryRoot: library,
        },
        deps.authorizeMetadata
      )
    );
    await db.updateTable("grabs").set({ status: "completed" }).where("id", "=", grabId).execute();

    return {
      ctx,
      db,
      deps,
      rootIdentity,
      source,
      sourceRoot: path.dirname(source),
      grabId,
      editionId,
      probeCalls: () => probeCalls,
      close: async () => {
        await ctx!.cleanup();
        await guardedCleanup(root, rootIdentity);
      },
    };
  } catch (error) {
    if (ctx) await ctx.cleanup();
    await guardedCleanup(root, rootIdentity);
    throw error;
  }
}

async function sourceWitness(source: string) {
  const [bytes, stat] = await Promise.all([readFile(source), lstat(source, { bigint: true })]);
  return { sha256: sha256(bytes), dev: stat.dev, ino: stat.ino, size: stat.size };
}

const acceptance = enabled ? describe : describe.skip;
acceptance.each(await testDialects())("native acquired Audiobook import [$name]", ({ create }) => {
  beforeAll(async () => {
    const [{ stdout: encoder }, { stdout: probe }] = await Promise.all([
      run(ffmpeg, ["-version"]),
      run(ffprobe, ["-version"]),
    ]);
    expect(encoder).toMatch(/ffmpeg version/i);
    expect(probe).toMatch(/ffprobe version/i);
  });

  it("imports real AAC through the original child and one FOJ/FUF, then retries without replanning or reprobe", async () => {
    const target: AudioTarget = { version: 1, tier: "lossy", codec: "aac" };
    const f = await fixture(create, target, "aac");
    try {
      const measured = await probeAudiobookFile(f.source, nativeProbe);
      expect(measured.audioStreams.map((stream) => stream.codec)).toEqual(["aac"]);
      expect(measured.durationSeconds).toBeGreaterThan(0);
      const original = await sourceWitness(f.source);
      const first = await importAcquiredAudiobook(f.deps, {
        grabId: f.grabId,
        sourceRoot: f.sourceRoot,
        sourceFiles: [{ path: f.source }],
      });
      expect(first.status, first.reason ?? "").toBe("imported");
      expect(first.planId).toMatch(/^[0-9a-f-]{36}$/i);
      expect(first.representationId).toMatch(/^[0-9a-f-]{36}$/i);
      expect(f.probeCalls()).toBe(1);

      const intent = await f.db
        .selectFrom("audiobook_acquisition_intents")
        .selectAll()
        .where("grab_id", "=", f.grabId)
        .executeTakeFirstOrThrow();
      const grab = await f.db
        .selectFrom("grabs")
        .select(["status", "resource_ref"])
        .where("id", "=", f.grabId)
        .executeTakeFirstOrThrow();
      const plans = await f.db.selectFrom("import_plans").selectAll().execute();
      const fulfillments = await f.db
        .selectFrom("audiobook_import_fulfillments")
        .selectAll()
        .where("edition_identity_id", "=", f.editionId)
        .execute();
      const operations = await f.db
        .selectFrom("file_operations")
        .select("id")
        .where("plan_id", "=", first.planId!)
        .execute();
      const representations = await new AudiobookRepository(f.db).listRepresentations(f.editionId);
      const importedParts = await f.db
        .selectFrom("audiobook_parts")
        .select(["duration_seconds"])
        .where("representation_id", "=", first.representationId!)
        .execute();
      const fulfillmentPayload = JSON.parse(fulfillments[0]!.payload) as {
        totalDurationSeconds: number | null;
        parts: { durationSeconds: number | null }[];
      };
      const persistedDuration = Math.round(measured.durationSeconds!);
      expect(intent).toMatchObject({
        status: "completed",
        plan_id: first.planId,
        representation_id: first.representationId,
      });
      expect(JSON.parse(intent.payload).manual).toBe(true);
      expect(grab).toEqual({
        status: "imported",
        resource_ref: `audiobook-edition:${f.editionId}`,
      });
      expect(plans).toHaveLength(1);
      expect(plans[0]).toMatchObject({ id: first.planId, status: "completed" });
      expect(fulfillments).toHaveLength(1);
      expect(fulfillments[0]).toMatchObject({
        plan_id: first.planId,
        status: "completed",
        representation_id: first.representationId,
      });
      expect(operations.length).toBeGreaterThan(0);
      expect(representations).toHaveLength(1);
      expect(representations[0]!.id).toBe(first.representationId);
      expect(representations[0]!.total_duration_seconds).toBe(persistedDuration);
      expect(importedParts).toEqual([{ duration_seconds: persistedDuration }]);
      expect(fulfillmentPayload).toMatchObject({
        totalDurationSeconds: measured.durationSeconds,
        parts: [{ durationSeconds: measured.durationSeconds }],
      });
      expect(await sourceWitness(f.source)).toEqual(original);

      const retry = await importAcquiredAudiobook(f.deps, { grabId: f.grabId });
      expect(retry).toMatchObject({
        status: "imported",
        planId: first.planId,
        representationId: first.representationId,
        files: [],
      });
      expect(f.probeCalls()).toBe(1);
      expect(await f.db.selectFrom("import_plans").select("id").execute()).toHaveLength(1);
      expect(
        await f.db
          .selectFrom("audiobook_import_fulfillments")
          .select("plan_id")
          .where("edition_identity_id", "=", f.editionId)
          .execute()
      ).toHaveLength(1);
      expect(await new AudiobookRepository(f.db).listRepresentations(f.editionId)).toHaveLength(1);
      expect(await sourceWitness(f.source)).toEqual(original);
    } finally {
      await f.close();
    }
  }, 60_000);

  it("refuses real AAC for a mismatched MP3 target without journaling or changing source identity", async () => {
    const target: AudioTarget = { version: 1, tier: "lossy", codec: "mp3" };
    const f = await fixture(create, target, "aac");
    try {
      const measured = await probeAudiobookFile(f.source, nativeProbe);
      expect(measured.audioStreams.map((stream) => stream.codec)).toEqual(["aac"]);
      const original = await sourceWitness(f.source);
      const beforeIntent = await f.db
        .selectFrom("audiobook_acquisition_intents")
        .select(["status", "plan_id", "payload"])
        .where("grab_id", "=", f.grabId)
        .executeTakeFirstOrThrow();
      const result = await importAcquiredAudiobook(f.deps, {
        grabId: f.grabId,
        sourceRoot: f.sourceRoot,
        sourceFiles: [{ path: f.source }],
      });
      expect(result.status).toBe("rejected");
      expect(result.reason).toBe("Measured audio streams do not match the exact acquired target.");
      expect(f.probeCalls()).toBe(1);
      expect(await f.db.selectFrom("import_plans").selectAll().execute()).toEqual([]);
      expect(await f.db.selectFrom("file_operations").selectAll().execute()).toEqual([]);
      expect(
        await f.db
          .selectFrom("audiobook_import_fulfillments")
          .selectAll()
          .where("edition_identity_id", "=", f.editionId)
          .execute()
      ).toEqual([]);
      expect(await new AudiobookRepository(f.db).listRepresentations(f.editionId)).toEqual([]);
      expect(
        await f.db
          .selectFrom("audiobook_acquisition_intents")
          .select(["status", "plan_id", "payload"])
          .where("grab_id", "=", f.grabId)
          .executeTakeFirstOrThrow()
      ).toEqual(beforeIntent);
      expect(await sourceWitness(f.source)).toEqual(original);
    } finally {
      await f.close();
    }
  }, 60_000);

  it("refuses a real AAC+MP3 multi-stream file against an AAC target without creating a journal", async () => {
    const target: AudioTarget = { version: 1, tier: "lossy", codec: "aac" };
    const f = await fixture(create, target, "aac-mp3");
    try {
      const measured = await probeAudiobookFile(f.source, nativeProbe);
      expect(measured.audioStreams.map((stream) => stream.codec)).toEqual(["aac", "mp3"]);
      const original = await sourceWitness(f.source);
      const result = await importAcquiredAudiobook(f.deps, {
        grabId: f.grabId,
        sourceRoot: f.sourceRoot,
        sourceFiles: [{ path: f.source }],
      });
      expect(result.status).toBe("rejected");
      expect(result.reason).toBe("Measured audio streams do not match the exact acquired target.");
      expect(f.probeCalls()).toBe(1);
      expect(await f.db.selectFrom("import_plans").selectAll().execute()).toEqual([]);
      expect(await f.db.selectFrom("file_operations").selectAll().execute()).toEqual([]);
      expect(
        await f.db
          .selectFrom("audiobook_import_fulfillments")
          .selectAll()
          .where("edition_identity_id", "=", f.editionId)
          .execute()
      ).toEqual([]);
      expect(await new AudiobookRepository(f.db).listRepresentations(f.editionId)).toEqual([]);
      expect(await sourceWitness(f.source)).toEqual(original);
    } finally {
      await f.close();
    }
  }, 60_000);
});
