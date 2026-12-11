import { execFile } from "node:child_process";
import type * as NativeChildProcess from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSqliteDb, migrateToLatest, sql, type DbHandle } from "@mediarr/database";
import { mintTestCapability } from "@mediarr/effects/testing";
import { ImportExecutor, inspectMediaIntegrity, RecycleBin } from "@mediarr/storage";
import { testRecycler, testWriteAuthorizer } from "@mediarr/storage/testing";
import { verifiedMove } from "../../storage/src/fsops.js";
import type { ChapterRecord } from "./chapters.js";
import { fulfillAudiobookImport } from "./fulfillment.js";
import {
  listAudiobookImportFulfillments,
  parseGeneratedFulfillment,
} from "./generated-fulfillment.js";
import { spawnFfmpeg } from "./m4b.js";
import { AudiobookImport } from "./pipeline.js";
import { defaultAudioProbeRunner, probeAudiobookFile } from "./probe.js";
import { AudiobookRepository } from "./repository.js";
import { AudiobookTransform, captureAudiobookRetainedSourceReview } from "./transform.js";
import {
  getAudiobookSubtitleMetadata,
  saveAudiobookSubtitleMetadata,
} from "./subtitle-metadata.js";
import {
  getAudiobookPublisherMetadata,
  saveAudiobookPublisherMetadata,
} from "./publisher-metadata.js";
import {
  getAudiobookPublicationDateMetadata,
  saveAudiobookPublicationDateMetadata,
} from "./publication-date-metadata.js";
import {
  getAudiobookEditionIdentityMetadata,
  saveAudiobookEditionIdentityMetadata,
} from "./edition-identity-metadata.js";

const nativeCalls = vi.hoisted(() => [] as string[]);
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof NativeChildProcess>();
  const { promisify } = await import("node:util");
  function observe<T>(name: string, method: T): T {
    if (typeof method !== "function") throw new Error("Expected native subprocess function");
    const wrapped = vi.fn((...args: unknown[]) => {
      nativeCalls.push(name);
      return Reflect.apply(method, actual, args);
    });
    const custom = Reflect.get(method, promisify.custom);
    if (typeof custom === "function")
      Object.defineProperty(wrapped, promisify.custom, {
        value: (...args: unknown[]) => {
          nativeCalls.push(name);
          return Reflect.apply(custom, actual, args);
        },
      });
    return wrapped as T;
  }
  return {
    ...actual,
    execFile: observe("execFile", actual.execFile),
    execFileSync: observe("execFileSync", actual.execFileSync),
    exec: observe("exec", actual.exec),
    execSync: observe("execSync", actual.execSync),
    spawn: observe("spawn", actual.spawn),
    spawnSync: observe("spawnSync", actual.spawnSync),
    fork: observe("fork", actual.fork),
  };
});

const acceptance = process.env.MEDIARR_MEDIA_TRUTH_ACCEPTANCE === "1" ? describe : describe.skip;
const exec = promisify(execFile);
const authorize = async () => mintTestCapability("DB_MUTATE", "test.native-m4b");
const author = "O'Neil & Sons";
const title = "The = Native; #Tale \u00e9";
const chapters: ChapterRecord[] = [
  {
    idx: 0,
    title: "Opening = A; #one",
    startSeconds: 0,
    endSeconds: 2,
    source: "manual",
    locked: true,
    provenance: "disposable native acceptance",
  },
  {
    idx: 1,
    title: "Closing 'B' & two",
    startSeconds: 2,
    endSeconds: 4,
    source: "manual",
    locked: true,
    provenance: "disposable native acceptance",
  },
];

async function snapshot(file: string) {
  const stat = await lstat(file, { bigint: true });
  return {
    sha256: createHash("sha256")
      .update(await readFile(file))
      .digest("hex"),
    dev: stat.dev,
    ino: stat.ino,
    size: stat.size,
    mtimeNs: stat.mtimeNs,
    ctimeNs: stat.ctimeNs,
  };
}

async function damageAudioPackets(file: string) {
  const staging = path.dirname(file);
  if (
    path.basename(file) !== "output.m4b" ||
    path.dirname(staging) !== (await realpath(tmpdir())) ||
    !path.basename(staging).startsWith("mediarr-m4b-") ||
    (await realpath(staging)) !== staging ||
    (await lstat(staging)).isSymbolicLink() ||
    (await lstat(file)).isSymbolicLink()
  )
    throw new Error("Unsafe native packet fixture");
  const bytes = await readFile(file);
  let offset = 0,
    payloads = 0,
    metadata = 0;
  while (offset < bytes.length) {
    expect(offset + 8).toBeLessThanOrEqual(bytes.length);
    const length = bytes.readUInt32BE(offset);
    const header = length === 1 ? 16 : 8;
    expect(offset + header).toBeLessThanOrEqual(bytes.length);
    const size =
      length === 1 ? Number(bytes.readBigUInt64BE(offset + 8)) : length || bytes.length - offset;
    expect(Number.isSafeInteger(size) && size >= header && offset + size <= bytes.length).toBe(
      true
    );
    const type = bytes.toString("ascii", offset + 4, offset + 8);
    if (type === "mdat") {
      expect(size - header).toBeGreaterThan(1024);
      bytes.fill(0, offset + header, offset + size);
      payloads++;
    }
    if (type === "moov") metadata++;
    offset += size;
  }
  expect(payloads).toBe(1);
  expect(metadata).toBe(1);
  await writeFile(file, bytes);
}

// An independent PCM oracle rejects silence, clipping and reversed concatenation without claiming
// that lossy AAC is sample-identical to the lossless source fixtures.
async function expectOrderedTones(file: string) {
  const { stdout } = await exec(
    "ffmpeg",
    [
      "-nostdin",
      "-v",
      "error",
      "-i",
      file,
      "-map",
      "0:a:0",
      "-vn",
      "-ac",
      "1",
      "-ar",
      "16000",
      "-c:a",
      "pcm_s16le",
      "-f",
      "s16le",
      "pipe:1",
    ],
    { encoding: "buffer", timeout: 30_000, maxBuffer: 1024 * 1024 }
  );
  expect(stdout.byteLength / 32_000).toBeGreaterThan(3.9);
  expect(stdout.byteLength / 32_000).toBeLessThan(4.2);
  for (const [start, end, frequency] of [
    [0.3, 1.7, 440],
    [2.3, 3.7, 880],
  ]) {
    const first = Math.round(start! * 16_000);
    const last = Math.round(end! * 16_000);
    let crossings = 0,
      squareSum = 0,
      peak = 0;
    for (let index = first; index < last; index++) {
      const sample = stdout.readInt16LE(index * 2);
      const previous = stdout.readInt16LE((index - 1) * 2);
      if (previous <= 0 && sample > 0) crossings++;
      squareSum += sample * sample;
      peak = Math.max(peak, Math.abs(sample));
    }
    expect(Math.abs(crossings / (end! - start!) - frequency!)).toBeLessThan(15);
    expect(Math.sqrt(squareSum / (last - first))).toBeGreaterThan(500);
    expect(peak).toBeLessThan(32_000);
  }
}

acceptance("native generated M4B and durable attachment (disposable SQLite fixtures)", () => {
  let parent = "",
    root = "",
    library = "",
    dbFile = "";
  let handle: DbHandle | undefined;
  const nativeProbe = vi.fn(defaultAudioProbeRunner);
  const nativeGenerator = vi.fn(spawnFfmpeg());

  beforeEach(async () => {
    parent = await realpath(tmpdir());
    root = await mkdtemp(path.join(parent, "mediarr-native-m4b-"));
    library = path.join(root, "library");
    dbFile = path.join(root, "catalog.sqlite");
    await mkdir(library);
    handle = createSqliteDb(dbFile);
    await migrateToLatest(handle.db);
    nativeProbe.mockClear();
    nativeGenerator.mockClear();
    for (const [command, prefix] of [
      ["ffmpeg", "ffmpeg version "],
      ["ffprobe", "ffprobe version "],
    ]) {
      const { stdout } = await exec(command!, ["-version"], {
        timeout: 10_000,
        maxBuffer: 64 * 1024,
      });
      expect(stdout.startsWith(prefix!)).toBe(true);
    }
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await handle?.destroy();
    handle = undefined;
    if (!root) return;
    if (
      !path.isAbsolute(root) ||
      path.dirname(root) !== parent ||
      !path.basename(root).startsWith("mediarr-native-m4b-") ||
      (await lstat(root)).isSymbolicLink() ||
      (await realpath(root)) !== root
    )
      throw new Error("Unsafe native M4B fixture cleanup");
    await rm(root, { recursive: true, force: true });
    root = "";
  });

  it.each([
    "complete",
    "registration-interrupted",
    "corrupt-output",
    "recycle-sources",
    "reviewed-subroot",
  ] as const)(
    "proves native M4B output and explicit source disposition (%s)",
    async (mode) => {
      const interrupt = mode === "registration-interrupted";
      const corrupt = mode === "corrupt-output";
      const retire = mode === "recycle-sources";
      const reviewedSubroot = mode === "reviewed-subroot";
      const db = handle!.db;
      const repo = new AudiobookRepository(db);
      const work = await repo.findOrCreateWork(await repo.findOrCreateAuthor({ name: author }), {
        title,
        firstPublishedYear: 2026,
      });
      const edition = await repo.createEdition({
        workIdentityId: work,
        totalDurationSeconds: 4,
        expectedPartCount: 2,
        narrators: ["Native Reader"],
      });
      const incoming: string[] = [];
      for (const [index, frequency] of [440, 880].entries()) {
        const file = path.join(root, `part ${index + 1}.flac`);
        await exec(
          "ffmpeg",
          [
            "-nostdin",
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            `sine=frequency=${frequency}:sample_rate=48000:duration=2`,
            "-c:a",
            "flac",
            "-metadata",
            `track=${index + 1}/2`,
            "-metadata",
            "disc=1/1",
            file,
          ],
          { timeout: 30_000, maxBuffer: 1024 * 1024 }
        );
        incoming.push(file);
      }
      const imported = await new AudiobookImport(db, {
        libraryRoot: library,
        importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
        probeRunner: nativeProbe,
        authorizeWrite: testWriteAuthorizer(),
        authorizeMutate: authorize,
      }).importRepresentation(edition, {
        sourceFiles: [...incoming].reverse().map((file) => ({ path: file })),
        sidecarPolicy: { opf: false, desc: false },
      });
      expect(imported.status, imported.reason ?? "").toBe("imported");
      expect(imported.files).toHaveLength(2);
      const originals = await Promise.all(
        imported.files.map(async (file) => ({ file, proof: await snapshot(file) }))
      );
      const originalJournal = async () => ({
        plan: await handle!.db
          .selectFrom("import_plans")
          .selectAll()
          .where("id", "=", imported.fulfillmentPlanId!)
          .executeTakeFirstOrThrow(),
        operations: await handle!.db
          .selectFrom("file_operations")
          .selectAll()
          .where("plan_id", "=", imported.fulfillmentPlanId!)
          .orderBy("id")
          .execute(),
        fulfillment: await handle!.db
          .selectFrom("audiobook_import_fulfillments")
          .selectAll()
          .where("plan_id", "=", imported.fulfillmentPlanId!)
          .executeTakeFirstOrThrow(),
      });
      const originalJournalBefore = await originalJournal();
      await repo.setChapters(edition, corrupt ? [] : chapters);
      if (interrupt)
        await sql`create trigger native_registration_failure before insert on audiobook_representations
      when new.source = 'generated' begin select raise(abort, 'disposable native fixture'); end`.execute(
          db
        );
      let corruptionVerified = false;
      const nativeMove = vi.fn(verifiedMove);
      const selectedLibrary = reviewedSubroot ? path.join(library, "Reviewed target") : library;
      if (reviewedSubroot) await mkdir(selectedLibrary);
      const retainedReview = reviewedSubroot
        ? await captureAudiobookRetainedSourceReview(
            db,
            edition,
            imported.representationId!,
            library,
            async () => {}
          )
        : null;
      const result = await new AudiobookTransform(db, {
        libraryRoot: selectedLibrary,
        ...(reviewedSubroot
          ? {
              sourceLibraryRoot: library,
              audioPolicy: {
                version: 1 as const,
                target: { version: 1 as const, tier: "lossy" as const, codec: "aac" as const },
                sizeBytes: { min: 1, max: 1_000_000 },
              },
            }
          : {}),
        importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
        ffmpeg: async (args, options) => {
          const generated = await nativeGenerator(args, options);
          if (corrupt && args.includes("-c:a") && args.at(-1)?.endsWith("output.m4b")) {
            const staged = args.at(-1)!;
            await damageAudioPackets(staged);
            const header = await probeAudiobookFile(staged);
            expect(header).toMatchObject({ codec: "aac", hasAudio: true });
            expect(header.durationSeconds!).toBeGreaterThanOrEqual(3.9);
            expect(header.chapters).toHaveLength(0);
            await expect(
              exec(
                "ffmpeg",
                [
                  "-nostdin",
                  "-v",
                  "error",
                  "-xerror",
                  "-i",
                  staged,
                  "-map",
                  "0:a:0",
                  "-f",
                  "null",
                  "-",
                ],
                {
                  timeout: 30_000,
                  maxBuffer: 1024 * 1024,
                }
              )
            ).rejects.toMatchObject({ code: expect.any(Number) });
            corruptionVerified = true;
          }
          return generated;
        },
        probeRunner: nativeProbe,
        authorizeWrite: testWriteAuthorizer(),
        authorizeMutate: authorize,
        recycleBin: testRecycler(new RecycleBin(db, path.join(root, "recycle"), 14, nativeMove)),
      }).toM4B(edition, imported.representationId!, {
        recycleSources: corrupt || retire,
        ...(retainedReview ? { expectedSourceRevision: retainedReview.revision } : {}),
      });
      if (corrupt) {
        expect(corruptionVerified).toBe(true);
        expect(result.status, result.reason ?? "").toBe("validation-failed");
        expect(result.file).toBeNull();
        expect(result.representationId).toBeNull();
        expect(result.fulfillmentPlanId).toBeUndefined();
        expect(nativeGenerator).toHaveBeenCalledTimes(3);
        expect(await db.selectFrom("import_plans").selectAll().execute()).toHaveLength(1);
        expect(await db.selectFrom("audiobook_representations").selectAll().execute()).toHaveLength(
          1
        );
        expect(await db.selectFrom("recycle_items").selectAll().execute()).toEqual([]);
        for (const original of originals)
          expect(await snapshot(original.file)).toEqual(original.proof);
        return;
      }
      expect(result.status, result.reason ?? "").toBe(interrupt ? "review" : "generated");
      expect(result.fulfillmentPlanId).toMatch(/^[a-f0-9-]{36}$/);
      expect(nativeGenerator).toHaveBeenCalledTimes(3);
      expect(
        nativeGenerator.mock.calls.filter(
          ([args]) => !args.includes("-version") && !args.includes("-xerror")
        )
      ).toHaveLength(1);
      expect(nativeGenerator.mock.calls.filter(([args]) => args.includes("-xerror"))).toHaveLength(
        1
      );
      expect(nativeProbe).toHaveBeenCalled();
      const file = result.file!;
      if (reviewedSubroot) {
        expect(path.relative(selectedLibrary, file).startsWith("..")).toBe(false);
        const row = await db
          .selectFrom("audiobook_import_fulfillments")
          .select("payload")
          .where("plan_id", "=", result.fulfillmentPlanId!)
          .executeTakeFirstOrThrow();
        expect(parseGeneratedFulfillment(row.payload)).toMatchObject({
          bindingVersion: 2,
          libraryRoot: selectedLibrary,
          generation: { sourcePolicy: "retain" },
        });
      }
      const output = await snapshot(file);
      const measured = await probeAudiobookFile(file);
      expect(measured).toMatchObject({
        container: "mp4-aac",
        codec: "aac",
        hasAudio: true,
        tags: { title, author, album: title, narrator: "Native Reader", date: "2026" },
      });
      expect(measured.durationSeconds!).toBeGreaterThanOrEqual(3.9);
      expect(measured.durationSeconds!).toBeLessThanOrEqual(4.2);
      expect(measured.chapters).toHaveLength(2);
      for (const [index, expected] of chapters.entries()) {
        expect(measured.chapters[index]!.title).toBe(expected.title);
        expect(measured.chapters[index]!.startSeconds).toBeCloseTo(expected.startSeconds, 2);
        expect(measured.chapters[index]!.endSeconds).toBeCloseTo(expected.endSeconds!, 2);
      }
      await expectOrderedTones(file);
      const integrity = await inspectMediaIntegrity(file, { hasAudio: true });
      expect(integrity).toMatchObject({
        status: "healthy",
        corruptionChecked: true,
        audioFingerprint: { status: "available", algorithm: "pcm-s16le-mono-16000-sha256" },
      });
      expect(integrity.audioFingerprint.value).toMatch(/^[a-f0-9]{64}$/);
      const recycledBefore = await db
        .selectFrom("recycle_items")
        .selectAll()
        .orderBy("id")
        .execute();
      const intentsBefore = await db
        .selectFrom("recycle_intents")
        .selectAll()
        .orderBy("id")
        .execute();
      const recycledObjects: { file: string; proof: Awaited<ReturnType<typeof snapshot>> }[] = [];
      if (retire) {
        expect(result.reason).toBeNull();
        expect(result.reconciliationRequired).toBeUndefined();
        expect(nativeMove).toHaveBeenCalledTimes(2);
        expect(recycledBefore).toHaveLength(2);
        expect(intentsBefore).toHaveLength(2);
        expect(await repo.getRepresentation(imported.representationId!)).toBeUndefined();
        expect(
          await db
            .selectFrom("audiobook_parts")
            .selectAll()
            .where("representation_id", "=", imported.representationId!)
            .execute()
        ).toEqual([]);
        const recorded = await db
          .selectFrom("audiobook_import_fulfillments")
          .select("payload")
          .where("plan_id", "=", result.fulfillmentPlanId!)
          .executeTakeFirstOrThrow();
        const payload = parseGeneratedFulfillment(recorded.payload);
        expect(payload.generation.sourcePolicy).toBe("recycle");
        expect(payload.generation.sources).toHaveLength(2);
        for (const original of originals) {
          const source = payload.generation.sources.find((s) => s.path === original.file)!;
          expect(source).toBeDefined();
          const receipt = recycledBefore.find((r) => r.id === source.reviewed.intentId)!;
          const intent = intentsBefore.find((r) => r.id === source.reviewed.intentId)!;
          expect(receipt).toMatchObject({
            original_path: original.file,
            size_bytes: Number(original.proof.size),
            restored_at: null,
            purged_at: null,
          });
          expect(intent).toMatchObject({
            original_path: original.file,
            state: "completed",
            recycle_path: receipt.recycle_path,
            sha256: original.proof.sha256,
          });
          expect(JSON.parse(intent.expected)).toEqual({
            source: source.reviewed.expectedSource,
            mtime: source.reviewed.expectedMtime,
            requireActiveFence: true,
          });
          const call = nativeMove.mock.calls.find(([from]) => from === original.file)!;
          expect(call[1]).toBe(receipt.recycle_path);
          expect(call[2]).toMatchObject({
            anchorParents: true,
            requireSameDevice: true,
            expectedSource: source.reviewed.expectedSource,
            expectedSourceSha256: original.proof.sha256,
            expectedSourceMtime: source.reviewed.expectedMtime,
            beforeRename: expect.any(Function),
          });
          await expect(lstat(original.file)).rejects.toMatchObject({ code: "ENOENT" });
          const recycled = await snapshot(receipt.recycle_path);
          // Rename changes ctime; object, full bytes and original mtime must survive.
          expect(recycled).toMatchObject({
            dev: original.proof.dev,
            ino: original.proof.ino,
            size: original.proof.size,
            sha256: original.proof.sha256,
            mtimeNs: original.proof.mtimeNs,
          });
          recycledObjects.push({ file: receipt.recycle_path, proof: recycled });
        }
        expect(await originalJournal()).toEqual(originalJournalBefore);
      } else expect(nativeMove).not.toHaveBeenCalled();
      if (interrupt) await sql`drop trigger native_registration_failure`.execute(db);
      await handle!.destroy();
      handle = undefined;
      handle = createSqliteDb(dbFile);
      nativeGenerator.mockClear();
      nativeProbe.mockClear();
      const execute = vi.spyOn(ImportExecutor.prototype, "execute");
      const recycle = vi.spyOn(RecycleBin.prototype, "recycleFile");
      nativeMove.mockClear();
      expect(nativeCalls).toContain("execFile");
      expect(nativeCalls).toContain("spawn");
      nativeCalls.length = 0;
      if (retire) {
        const list = await listAudiobookImportFulfillments(handle.db, edition, selectedLibrary);
        expect(list.reviewOnlyRecords).toEqual([]);
        expect(
          list.fulfillments.find((row) => row.planId === result.fulfillmentPlanId)?.generation
        ).toMatchObject({
          sourceRepresentation: "absent",
          sourcePolicy: "recycle",
          sourceCount: 2,
          recycledCount: 2,
          uncertainCount: 0,
          plannedCount: 0,
          notRecordedCount: 0,
          restoredCount: 0,
          purgedCount: 0,
        });
      }
      const ack = await fulfillAudiobookImport(
        handle.db,
        result.fulfillmentPlanId!,
        edition,
        selectedLibrary,
        authorize
      );
      expect(Object.keys(ack).sort()).toEqual([
        "chapterCount",
        "files",
        "purpose",
        "representationId",
      ]);
      expect(ack).toMatchObject({ purpose: "generated-m4b", chapterCount: 2, files: [file] });
      expect(
        await fulfillAudiobookImport(
          handle.db,
          result.fulfillmentPlanId!,
          edition,
          selectedLibrary,
          authorize
        )
      ).toEqual(ack);
      expect(execute).not.toHaveBeenCalled();
      expect(recycle).not.toHaveBeenCalled();
      expect(nativeMove).not.toHaveBeenCalled();
      expect(nativeGenerator).not.toHaveBeenCalled();
      expect(nativeProbe).not.toHaveBeenCalled();
      expect(nativeCalls).toEqual([]);
      const freshRepo = new AudiobookRepository(handle.db);
      const generated = (await freshRepo.getEdition(edition))!.representations.filter(
        (rep) => rep.source === "generated"
      );
      expect(generated).toHaveLength(1);
      expect(generated[0]).toMatchObject({
        id: ack.representationId,
        kind: "single-file",
        partCount: 1,
      });
      expect(generated[0]!.provenance).toMatchObject({
        tool: "ffmpeg",
        outputChecksum: output.sha256,
      });
      expect(await freshRepo.getChapters(edition)).toEqual(chapters);
      expect(
        await handle.db.selectFrom("recycle_items").selectAll().orderBy("id").execute()
      ).toEqual(recycledBefore);
      expect(
        await handle.db.selectFrom("recycle_intents").selectAll().orderBy("id").execute()
      ).toEqual(intentsBefore);
      for (const original of originals)
        if (retire) await expect(lstat(original.file)).rejects.toMatchObject({ code: "ENOENT" });
        else expect(await snapshot(original.file)).toEqual(original.proof);
      for (const recycled of recycledObjects)
        expect(await snapshot(recycled.file)).toEqual(recycled.proof);
      if (retire) expect(await originalJournal()).toEqual(originalJournalBefore);
      if (retire) {
        const metadata = await getAudiobookSubtitleMetadata(handle.db, edition);
        const edited = await saveAudiobookSubtitleMetadata(
          handle.db,
          edition,
          metadata.revision,
          "Reviewed after native source retirement",
          async () => {
            expect(await authorize()).toBeTruthy();
          }
        );
        expect(edited).toMatchObject({
          subtitle: "Reviewed after native source retirement",
          locked: true,
        });
        const publisher = await getAudiobookPublisherMetadata(handle.db, edition);
        const publisherEdit = await saveAudiobookPublisherMetadata(
          handle.db,
          edition,
          publisher.revision,
          "Reviewed native publisher",
          async () => {
            expect(await authorize()).toBeTruthy();
          }
        );
        expect(publisherEdit).toMatchObject({
          publisher: "Reviewed native publisher",
          locked: true,
        });
        const date = await getAudiobookPublicationDateMetadata(handle.db, edition);
        const dateEdit = await saveAudiobookPublicationDateMetadata(
          handle.db,
          edition,
          date.revision,
          "2000-02-29",
          async () => {
            expect(await authorize()).toBeTruthy();
          }
        );
        expect(dateEdit).toMatchObject({ publicationDate: "2000-02-29", locked: true });
        const identity = await getAudiobookEditionIdentityMetadata(handle.db, edition);
        expect(
          await saveAudiobookEditionIdentityMetadata(
            handle.db,
            edition,
            identity.revision,
            { narrators: ["Reviewed native reader"], language: "nl-BE", abridged: false },
            async () => {
              expect(await authorize()).toBeTruthy();
            }
          )
        ).toMatchObject({
          narrators: ["Reviewed native reader"],
          language: "nl-BE",
          abridged: false,
        });
        expect(await originalJournal()).toEqual(originalJournalBefore);
        expect(
          await handle.db.selectFrom("recycle_items").selectAll().orderBy("id").execute()
        ).toEqual(recycledBefore);
        expect(nativeCalls).toEqual([]);
        expect(nativeMove).not.toHaveBeenCalled();
        expect(execute).not.toHaveBeenCalled();
        expect(recycle).not.toHaveBeenCalled();
      }
      expect(await snapshot(file)).toEqual(output);
      const after = await inspectMediaIntegrity(file, { hasAudio: true });
      expect(after.status).toBe("healthy");
      expect(after.audioFingerprint).toEqual(integrity.audioFingerprint);
      expect(await snapshot(file)).toEqual(output);
    },
    60_000
  );
});
