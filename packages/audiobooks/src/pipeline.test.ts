import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
  existsSync,
  readFileSync,
  unlinkSync,
  rmdirSync,
  renameSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createPostgresTestDb,
  createSqliteTestDb,
  type TestDbContext,
} from "@mediarr/database/testing";
import { RecycleBin, type Recycler } from "@mediarr/storage";
import { testRecycler } from "@mediarr/storage/testing";
import type { AudioProbeRunner } from "./probe.js";
import { AudiobookRepository } from "./repository.js";
import { AudiobookImport } from "./pipeline.js";
import { MAX_AUDIOBOOK_PART_COUNT } from "./resolver.js";
import {
  getAudiobookPublisherMetadata,
  saveAudiobookPublisherMetadata,
} from "./publisher-metadata.js";
import { AudiobookTransform } from "./transform.js";
import type { FfmpegRunner } from "./m4b.js";
import { mintTestCapability } from "@mediarr/effects/testing";
import { testWriteAuthorizer } from "@mediarr/storage/testing";
import { randomUUID } from "node:crypto";
import { nowIso, sql } from "@mediarr/database";
import {
  recordAudiobookAcquisitionIntent,
  linkAudiobookAcquisitionPlan,
  readAudiobookAcquisitionIntent,
} from "./acquisition-intent.js";

let ctx: TestDbContext;
let repo: AudiobookRepository;
let tmp: string;
const probeMap = new Map<string, string>();

const probeRunner: AudioProbeRunner = async (filePath) => {
  const json = probeMap.get(path.basename(filePath));
  if (json === "THROW") throw new Error("ffprobe: Invalid data found when processing input");
  if (!json) throw new Error(`no probe fixture for ${path.basename(filePath)}`);
  return json;
};

function ffprobeJson(o: {
  codec?: string;
  format?: string;
  duration?: number;
  tags?: Record<string, string>;
  chapters?: { start: number; end: number; title: string }[];
}): string {
  return JSON.stringify({
    format: {
      format_name: o.format ?? "mp3",
      duration: String(o.duration ?? 60),
      bit_rate: "128000",
      tags: o.tags ?? {},
    },
    streams: [
      {
        codec_type: "audio",
        codec_name: o.codec ?? "mp3",
        channels: 2,
        duration: String(o.duration ?? 60),
        tags: {},
      },
    ],
    chapters: (o.chapters ?? []).map((c) => ({
      start_time: String(c.start),
      end_time: String(c.end),
      tags: { title: c.title },
    })),
  });
}

/** create a real staged file + register its probe fixture */
function stage(name: string, probe: string): { path: string } {
  const p = path.join(tmp, "staging", name);
  writeFileSync(p, Buffer.from(`audio-${name}`));
  probeMap.set(name, probe);
  return { path: p };
}

const importer = () =>
  new AudiobookImport(ctx.handle.db, {
    authorizeWrite: testWriteAuthorizer(),
    authorizeMutate: async () => mintTestCapability("DB_MUTATE"),
    importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
    libraryRoot: path.join(tmp, "library"),
    probeRunner,
  });

async function edition(
  opts: { expectedParts?: number | null; totalDuration?: number | null } = {},
  repository = repo
): Promise<string> {
  const a = await repository.findOrCreateAuthor({ name: "Brandon Sanderson" });
  const w = await repository.findOrCreateWork(a, {
    title: "The Way of Kings",
    seriesName: "Stormlight",
    seriesPosition: 1,
    firstPublishedYear: 2010,
  });
  return repository.createEdition({
    workIdentityId: w,
    language: "en",
    narrators: ["Michael Kramer", "Kate Reading"],
    ...(opts.expectedParts !== undefined ? { expectedPartCount: opts.expectedParts } : {}),
    ...(opts.totalDuration !== undefined ? { totalDurationSeconds: opts.totalDuration } : {}),
  });
}

beforeEach(async () => {
  ctx = await createSqliteTestDb();
  repo = new AudiobookRepository(ctx.handle.db);
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-ab-"));
  probeMap.clear();
  mkdirSync(path.join(tmp, "staging"), { recursive: true });
});
afterEach(async () => {
  await ctx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

describe("acquisition acceptance journeys", () => {
  it("ST023 imports only a single measured MPEG-4 audio file with the explicit M4B book convention", async () => {
    const ed = await edition(),
      probe = ffprobeJson({
        codec: "aac",
        format: "mov,mp4,m4a,3gp,3g2,mj2",
        tags: { track: "1" },
      });
    const instance = new AudiobookImport(ctx.handle.db, {
      authorizeWrite: testWriteAuthorizer(),
      authorizeMutate: async () => mintTestCapability("DB_MUTATE"),
      importPolicy: { preferHardlink: false, allowReflink: false, allowMove: false },
      libraryRoot: path.join(tmp, "library"),
      probeRunner,
      audioTarget: { version: 1, tier: "lossy", codec: "aac" },
      containerTarget: "m4b",
    });
    const m4a = stage("book.m4a", probe);
    expect((await instance.importRepresentation(ed, { sourceFiles: [m4a] })).status).toBe(
      "rejected"
    );
    expect(await ctx.handle.db.selectFrom("import_plans").selectAll().execute()).toEqual([]);
    const m4b = stage("book.m4b", probe),
      result = await instance.importRepresentation(ed, { sourceFiles: [m4b] });
    expect(result.status).toBe("imported");
    const representation = await ctx.handle.db
      .selectFrom("audiobook_representations")
      .selectAll()
      .where("id", "=", result.representationId!)
      .executeTakeFirstOrThrow();
    expect(representation.container).toBe("mp4-aac");
    expect(representation.kind).toBe("single-file");
    expect(result.files).toHaveLength(1);
    expect(result.files[0]).toMatch(/\.m4b$/i);
  });
  it("retains the original source when the runtime target gate refuses placement", async () => {
    const ed = await edition();
    const file = stage("external-target.mp3", ffprobeJson({ tags: { track: "1" } }));
    let checks = 0;
    const instance = new AudiobookImport(ctx.handle.db, {
      authorizeWrite: testWriteAuthorizer(),
      authorizeMutate: async () => mintTestCapability("DB_MUTATE"),
      importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
      libraryRoot: path.join(tmp, "library"),
      sourceRoot: path.join(tmp, "staging"),
      probeRunner,
      verifyTarget: async () => {
        checks++;
        return false;
      },
    });
    const result = await instance.importRepresentation(ed, { sourceFiles: [file] });
    expect(result.status).not.toBe("imported");
    expect(checks).toBeGreaterThan(0);
    expect(existsSync(file.path)).toBe(true);
    expect(
      await ctx.handle.db.selectFrom("audiobook_representations").select("id").execute()
    ).toEqual([]);
  });
  it("rechecks job authority after an external target gate yields", async () => {
    const ed = await edition();
    const file = stage("external-target-lease.mp3", ffprobeJson({ tags: { track: "1" } }));
    let active = true;
    const instance = new AudiobookImport(ctx.handle.db, {
      authorizeWrite: testWriteAuthorizer(),
      authorizeMutate: async () => mintTestCapability("DB_MUTATE"),
      importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
      libraryRoot: path.join(tmp, "library"),
      sourceRoot: path.join(tmp, "staging"),
      probeRunner,
      verifyTarget: async () => {
        active = false;
        return true;
      },
      assertActive: async () => {
        if (!active) throw new Error("Lease lost at external target gate");
      },
    });
    await expect(instance.importRepresentation(ed, { sourceFiles: [file] })).rejects.toThrow(
      "Lease lost at external target gate"
    );
    expect(existsSync(file.path)).toBe(true);
    expect(
      await ctx.handle.db
        .selectFrom("file_operations")
        .select("id")
        .where("state", "=", "done")
        .execute()
    ).toEqual([]);
  });
  for (const postgres of [false, true])
    it.skipIf(postgres && !process.env["TEST_POSTGRES_URL"]).each([false, true])(
      `links the one acquisition intent in the journal transaction [${postgres ? "postgres" : "sqlite"}], rollback=%s`,
      async (deny) => {
        const pg = postgres ? await createPostgresTestDb() : null;
        if (postgres && !pg) throw new Error("PostgreSQL test context is unavailable");
        try {
          const db = pg?.handle.db ?? ctx.handle.db;
          const ed = await edition({ expectedParts: 1 }, new AudiobookRepository(db));
          const file = stage("owned-plan.mp3", ffprobeJson({ tags: { track: "1" } }));
          const grabId = randomUUID();
          await sql`insert into grabs (id, release_title, resource_ref, status, grabbed_at, correlation_id)
      values (${grabId}, 'Synthetic Audio', ${`audiobook-edition:${ed}`}, 'pending', ${nowIso()}, ${randomUUID()})`.execute(
            db
          );
          const authorize = async () => mintTestCapability("DB_MUTATE");
          await db.transaction().execute((trx) =>
            recordAudiobookAcquisitionIntent(
              trx,
              grabId,
              {
                version: 1,
                editionId: ed,
                manual: true,
                materialBindingSha256: "a".repeat(64),
                policySha256: "b".repeat(64),
                qualityProfileId: null,
                resolvedProfileId: randomUUID(),
                audioTarget: { version: 1, tier: "lossy", codec: "mp3" },
                libraryRoot: path.join(tmp, "library"),
              },
              authorize
            )
          );
          let callbackCalls = 0;
          const instance = new AudiobookImport(db, {
            authorizeWrite: testWriteAuthorizer(),
            authorizeMutate: authorize,
            importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
            libraryRoot: path.join(tmp, "library"),
            sourceRoot: path.join(tmp, "staging"),
            probeRunner,
            onPlanCreated: async (trx, planId) => {
              callbackCalls++;
              expect(trx.isTransaction).toBe(true);
              if (postgres)
                expect(
                  (
                    await sql<{
                      transaction_isolation: string;
                    }>`show transaction_isolation`.execute(trx)
                  ).rows[0]?.transaction_isolation
                ).toBe("repeatable read");
              expect(
                await trx
                  .selectFrom("file_operations")
                  .select("id")
                  .where("plan_id", "=", planId)
                  .execute()
              ).not.toHaveLength(0);
              await linkAudiobookAcquisitionPlan(trx, grabId, planId, authorize);
              if (deny) throw new Error("synthetic late acquisition linkage denial");
            },
          });
          if (deny) {
            await expect(
              instance.importRepresentation(ed, { sourceFiles: [file] })
            ).rejects.toThrow("synthetic late acquisition linkage denial");
            expect(await db.selectFrom("import_plans").select("id").execute()).toHaveLength(0);
            expect(await db.selectFrom("file_operations").select("id").execute()).toHaveLength(0);
            expect(
              await db.selectFrom("audiobook_import_fulfillments").select("plan_id").execute()
            ).toHaveLength(0);
            expect(await readAudiobookAcquisitionIntent(db, grabId)).toMatchObject({
              status: "pending",
              planId: null,
            });
            expect(existsSync(path.join(tmp, "library"))).toBe(false);
          } else {
            const result = await instance.importRepresentation(ed, { sourceFiles: [file] });
            expect(result.status).toBe("imported");
            expect(await readAudiobookAcquisitionIntent(db, grabId)).toMatchObject({
              status: "journaled",
              planId: result.fulfillmentPlanId,
            });
            expect(await db.selectFrom("import_plans").select("id").execute()).toHaveLength(1);
          }
          expect(callbackCalls).toBe(1);
          expect(existsSync(file.path)).toBe(true);
        } finally {
          await pg?.cleanup();
        }
      }
    );
  it("refuses a replaced download root even when the exact source inode and bytes remain", async () => {
    const ed = await edition();
    const file = stage("root-object.mp3", ffprobeJson({ tags: { track: "1" } }));
    const sourceRoot = path.join(tmp, "staging"),
      retained = path.join(tmp, "old-staging");
    const bytes = readFileSync(file.path);
    const instance = new AudiobookImport(ctx.handle.db, {
      authorizeWrite: testWriteAuthorizer(),
      authorizeMutate: async () => mintTestCapability("DB_MUTATE"),
      importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
      libraryRoot: path.join(tmp, "library"),
      sourceRoot,
      probeRunner: async (filePath) => {
        const result = await probeRunner(filePath);
        renameSync(sourceRoot, retained);
        mkdirSync(sourceRoot);
        renameSync(path.join(retained, path.basename(file.path)), file.path);
        return result;
      },
    });
    await expect(instance.importRepresentation(ed, { sourceFiles: [file] })).rejects.toThrow(
      /containment/
    );
    expect(readFileSync(file.path)).toEqual(bytes);
    expect(await ctx.handle.db.selectFrom("import_plans").selectAll().execute()).toEqual([]);
    expect(
      await ctx.handle.db.selectFrom("audiobook_representations").selectAll().execute()
    ).toEqual([]);
  });

  it("stops after a probe when job authority has expired", async () => {
    const ed = await edition();
    const file = stage("late-cancel.mp3", ffprobeJson({ tags: { track: "1" } }));
    let active = true;
    const instance = new AudiobookImport(ctx.handle.db, {
      authorizeWrite: testWriteAuthorizer(),
      authorizeMutate: async () => mintTestCapability("DB_MUTATE"),
      importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
      libraryRoot: path.join(tmp, "library"),
      assertActive: async () => {
        if (!active) throw new Error("job expired after probe");
      },
      probeRunner: async (filePath) => {
        const value = await probeRunner(filePath);
        active = false;
        return value;
      },
    });
    await expect(instance.importRepresentation(ed, { sourceFiles: [file] })).rejects.toThrow(
      "job expired after probe"
    );
    expect(existsSync(file.path)).toBe(true);
    expect(await ctx.handle.db.selectFrom("import_plans").selectAll().execute()).toEqual([]);
  });

  it("retains one unexecuted journal when authority expires during the execution grant", async () => {
    const ed = await edition();
    const file = stage("late-grant.mp3", ffprobeJson({ tags: { track: "1" } }));
    let active = true;
    const instance = new AudiobookImport(ctx.handle.db, {
      authorizeWrite: async () => {
        if (await ctx.handle.db.selectFrom("import_plans").select("id").executeTakeFirst())
          active = false;
        return mintTestCapability("FILESYSTEM_WRITE");
      },
      authorizeMutate: async () => mintTestCapability("DB_MUTATE"),
      importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
      libraryRoot: path.join(tmp, "library"),
      probeRunner,
      preserveSource: true,
      assertActive: async () => {
        if (!active) throw new Error("job expired during execution grant");
      },
    });
    await expect(instance.importRepresentation(ed, { sourceFiles: [file] })).rejects.toThrow(
      "job expired during execution grant"
    );
    expect(existsSync(file.path)).toBe(true);
    expect(await ctx.handle.db.selectFrom("import_plans").select("id").execute()).toHaveLength(1);
    expect(
      await ctx.handle.db
        .selectFrom("file_operations")
        .select("state")
        .where("state", "=", "done")
        .execute()
    ).toEqual([]);
    expect(
      await ctx.handle.db.selectFrom("audiobook_representations").selectAll().execute()
    ).toEqual([]);
    expect(existsSync(path.join(tmp, "library"))).toBe(false);
  });

  it.each([8, 16])(
    "bounds admitted-source containment checks linearly across a %s-part import",
    async (count) => {
      const storage = await import("@mediarr/storage");
      const containment = vi.spyOn(storage, "containExistingPath");
      try {
        const ed = await edition({ expectedParts: count });
        const sourceFiles = Array.from({ length: count }, (_, index) =>
          stage(`linear-${index + 1}.mp3`, ffprobeJson({ tags: { track: String(index + 1) } }))
        );
        const instance = new AudiobookImport(ctx.handle.db, {
          authorizeWrite: testWriteAuthorizer(),
          authorizeMutate: async () => mintTestCapability("DB_MUTATE"),
          importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
          libraryRoot: path.join(tmp, "library"),
          probeRunner,
          sourceRoot: path.join(tmp, "staging"),
        });
        expect((await instance.importRepresentation(ed, { sourceFiles })).status).toBe("imported");
        expect(containment.mock.calls.length).toBeGreaterThan(0);
        // The journal revisits each source for its distinct placement/verification steps.
        expect(containment.mock.calls.length).toBeLessThanOrEqual(sourceFiles.length * 16);
      } finally {
        containment.mockRestore();
      }
    }
  );
  it.each([
    { version: 1 as const, tier: "lossless" as const, codec: "flac" },
    { version: 1 as const, tier: "lossy" as const, codec: "aac" },
  ])(
    "rejects readable media outside the exact acquired Audio target %j without materialization",
    async (audioTarget) => {
      const ed = await edition();
      const file = stage(
        "target-mismatch.mp3",
        ffprobeJson({ codec: "mp3", tags: { track: "1" } })
      );
      const bytes = readFileSync(file.path);
      const instance = new AudiobookImport(ctx.handle.db, {
        authorizeWrite: testWriteAuthorizer(),
        authorizeMutate: async () => mintTestCapability("DB_MUTATE"),
        importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
        libraryRoot: path.join(tmp, "library"),
        probeRunner,
        audioTarget,
      });
      const result = await instance.importRepresentation(ed, { sourceFiles: [file] });
      expect(result.status).toBe("rejected");
      expect(readFileSync(file.path)).toEqual(bytes);
      expect(
        await ctx.handle.db.selectFrom("audiobook_representations").selectAll().execute()
      ).toEqual([]);
      expect(await ctx.handle.db.selectFrom("import_plans").selectAll().execute()).toEqual([]);
      expect(existsSync(path.join(tmp, "library"))).toBe(false);
    }
  );

  it("preserves the acquired source even when move fallback is enabled", async () => {
    const ed = await edition();
    const file = stage("seeded-source.mp3", ffprobeJson({ codec: "mp3", tags: { track: "1" } }));
    const bytes = readFileSync(file.path);
    const instance = new AudiobookImport(ctx.handle.db, {
      authorizeWrite: testWriteAuthorizer(),
      authorizeMutate: async () => mintTestCapability("DB_MUTATE"),
      importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
      libraryRoot: path.join(tmp, "library"),
      probeRunner,
      preserveSource: true,
      audioTarget: { version: 1, tier: "lossy", codec: "mp3" },
    });
    const result = await instance.importRepresentation(ed, { sourceFiles: [file] });
    expect(result.status).toBe("imported");
    expect(existsSync(file.path)).toBe(true);
    expect(readFileSync(file.path)).toEqual(bytes);
    expect(result.files.length).toBe(1);
    expect(readFileSync(result.files[0]!)).toEqual(bytes);
  });

  it("checks current job authority before probing or creating import intent", async () => {
    const ed = await edition();
    const file = stage("cancelled-source.mp3", ffprobeJson({ tags: { track: "1" } }));
    const probe = vi.fn(probeRunner);
    const instance = new AudiobookImport(ctx.handle.db, {
      authorizeWrite: testWriteAuthorizer(),
      authorizeMutate: async () => mintTestCapability("DB_MUTATE"),
      importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
      libraryRoot: path.join(tmp, "library"),
      probeRunner: probe,
      assertActive: async () => {
        throw new Error("fixture job cancelled");
      },
    });
    await expect(instance.importRepresentation(ed, { sourceFiles: [file] })).rejects.toThrow(
      "fixture job cancelled"
    );
    expect(probe).not.toHaveBeenCalled();
    expect(await ctx.handle.db.selectFrom("import_plans").selectAll().execute()).toEqual([]);
    expect(existsSync(file.path)).toBe(true);
  });

  it("refuses sources outside the admitted download root", async () => {
    const ed = await edition();
    const file = stage("foreign-source.mp3", ffprobeJson({ tags: { track: "1" } }));
    const sourceRoot = path.join(tmp, "other-download-root");
    mkdirSync(sourceRoot);
    const instance = new AudiobookImport(ctx.handle.db, {
      authorizeWrite: testWriteAuthorizer(),
      authorizeMutate: async () => mintTestCapability("DB_MUTATE"),
      importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
      libraryRoot: path.join(tmp, "library"),
      probeRunner,
      sourceRoot,
    });
    const result = await instance.importRepresentation(ed, { sourceFiles: [file] });
    expect(result.status).toBe("rejected");
    expect(await ctx.handle.db.selectFrom("import_plans").selectAll().execute()).toEqual([]);
    expect(existsSync(file.path)).toBe(true);
  });

  it.each(["mp3", "unknown", null])(
    "rejects an incompatible sibling stream before any import materialization: %s",
    async (codec) => {
      const ed = await edition();
      const file = stage(
        "mixed.m4b",
        JSON.stringify({
          format: { format_name: "mov,mp4,m4a", duration: "60" },
          streams: [
            { codec_type: "audio", codec_name: "aac" },
            {
              codec_type: "audio",
              ...(codec === null ? {} : { codec_name: codec }),
            },
          ],
        })
      );
      const original = readFileSync(file.path);
      const tables = [
        "audiobook_representations",
        "audiobook_parts",
        "audiobook_import_fulfillments",
        "import_plans",
        "file_operations",
        "file_assets",
        "jobs",
        "events",
      ] as const;
      const snapshot = async () => {
        const values = [];
        for (const table of tables)
          values.push(await ctx.handle.db.selectFrom(table).selectAll().execute());
        return values;
      };
      const before = await snapshot();
      const result = await importer().importRepresentation(ed, { sourceFiles: [file] });
      expect(result.status).toBe("rejected");
      expect(result.representationId).toBeNull();
      expect(result.rejected).toEqual([
        { path: file.path, reason: expect.stringContaining("does not match") },
      ]);
      expect(await snapshot()).toEqual(before);
      expect(readFileSync(file.path)).toEqual(original);
      expect(existsSync(path.join(tmp, "library"))).toBe(false);
    }
  );

  it("reviews excessive source sets before probing or persisting representations", async () => {
    const ed = await edition();
    const file = stage("bounded-source.mp3", ffprobeJson({ tags: { track: "1" } }));
    const original = readFileSync(file.path);
    const probe = vi.fn(probeRunner);
    const boundedImporter = new AudiobookImport(ctx.handle.db, {
      authorizeWrite: testWriteAuthorizer(),
      authorizeMutate: async () => mintTestCapability("DB_MUTATE"),
      importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
      libraryRoot: path.join(tmp, "library"),
      probeRunner: probe,
    });
    const result = await boundedImporter.importRepresentation(ed, {
      sourceFiles: Array.from({ length: MAX_AUDIOBOOK_PART_COUNT + 1 }, () => file),
    });
    expect(probe).not.toHaveBeenCalled();
    expect(result).toMatchObject({ status: "review", representationId: null, files: [] });
    expect(result.reason).toMatch(/count|limit/i);
    expect(await repo.listRepresentations(ed)).toEqual([]);
    expect(await ctx.handle.db.selectFrom("import_plans").select("id").execute()).toEqual([]);
    expect(await ctx.handle.db.selectFrom("file_operations").select("id").execute()).toEqual([]);
    expect(readFileSync(file.path)).toEqual(original);
  });
  it("uses the reviewed catalogue publisher for future generated OPF metadata", async () => {
    const ed = await edition();
    const snapshot = await getAudiobookPublisherMetadata(ctx.handle.db, ed);
    await saveAudiobookPublisherMetadata(
      ctx.handle.db,
      ed,
      snapshot.revision,
      "Reviewed publisher",
      async () => {}
    );
    const file = stage("publisher-current.mp3", ffprobeJson({ codec: "mp3", duration: 60 }));
    const result = await importer().importRepresentation(ed, { sourceFiles: [file] });
    expect(result.status, result.reason ?? "").toBe("imported");
    expect(
      readFileSync(path.join(path.dirname(result.files[0]!), "metadata.opf"), "utf8")
    ).toContain("<dc:publisher>Reviewed publisher</dc:publisher>");
    expect((await repo.getEdition(ed))!.publisher).toBe("Reviewed publisher");
    expect((await repo.getEdition(ed))!.manualLocks).toContain("publisher");
  });
  it("refuses publisher drift between the initial Edition read and import binding capture", async () => {
    const ed = await edition();
    await ctx.handle.db
      .updateTable("audiobook_editions")
      .set({ publisher: "Original publisher" })
      .where("identity_id", "=", ed)
      .execute();
    const file = stage("publisher-race.mp3", ffprobeJson({ codec: "mp3", duration: 60 }));
    const original = readFileSync(file.path);
    const originalGetWork = AudiobookRepository.prototype.getWork;
    let changed = false;
    const spy = vi
      .spyOn(AudiobookRepository.prototype, "getWork")
      .mockImplementation(async function (this: AudiobookRepository, workId: string) {
        const work = await originalGetWork.call(this, workId);
        if (!changed) {
          changed = true;
          await ctx.handle.db
            .updateTable("audiobook_editions")
            .set({ publisher: "Reviewed new publisher" })
            .where("identity_id", "=", ed)
            .execute();
        }
        return work;
      });
    try {
      const result = await importer().importRepresentation(ed, { sourceFiles: [file] });
      expect(changed).toBe(true);
      expect(result.status).toBe("rejected");
      expect(result.reason).toMatch(/metadata.*changed|changed.*metadata/i);
      expect(await ctx.handle.db.selectFrom("import_plans").select("id").execute()).toEqual([]);
      expect(
        await ctx.handle.db.selectFrom("audiobook_import_fulfillments").select("plan_id").execute()
      ).toEqual([]);
      expect(await ctx.handle.db.selectFrom("file_operations").select("id").execute()).toEqual([]);
      expect(await repo.listRepresentations(ed)).toEqual([]);
      expect(readFileSync(file.path)).toEqual(original);
    } finally {
      spy.mockRestore();
    }
  });
  it("refuses a same-path replacement during Media Truth probing before journal materialization", async () => {
    const ed = await edition();
    const file = stage("probe-swap.mp3", ffprobeJson({ codec: "mp3", duration: 60 }));
    const original = readFileSync(file.path);
    const importerWithSwap = new AudiobookImport(ctx.handle.db, {
      authorizeWrite: testWriteAuthorizer(),
      authorizeMutate: async () => mintTestCapability("DB_MUTATE"),
      libraryRoot: path.join(tmp, "library"),
      importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
      probeRunner: async (source) => {
        renameSync(source, `${source}.retained`);
        writeFileSync(source, original);
        return ffprobeJson({ codec: "mp3", duration: 60 });
      },
    });
    const result = await importerWithSwap.importRepresentation(ed, { sourceFiles: [file] });
    expect(result.status).toBe("rejected");
    expect(await ctx.handle.db.selectFrom("import_plans").select("id").execute()).toEqual([]);
    expect(
      await ctx.handle.db.selectFrom("audiobook_representations").select("id").execute()
    ).toEqual([]);
    expect(readFileSync(file.path)).toEqual(original);
    expect(readFileSync(`${file.path}.retained`)).toEqual(original);
  });
  it("retains generated journal sources when authorization closes after staging", async () => {
    const ed = await edition();
    const file = stage("held.mp3", ffprobeJson({ codec: "mp3", duration: 60 }));
    const grant = testWriteAuthorizer();
    let checks = 0;
    const guarded = new AudiobookImport(ctx.handle.db, {
      importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
      libraryRoot: path.join(tmp, "library"),
      probeRunner,
      // First: scratch directory; second: generated OPF; third: journal execution denies.
      authorizeWrite: async () => (++checks <= 2 ? grant() : null),
      authorizeMutate: async () => mintTestCapability("DB_MUTATE"),
    });
    const result = await guarded.importRepresentation(ed, { sourceFiles: [file] });
    expect(result.status).toBe("rejected");
    expect(existsSync(file.path)).toBe(true);
    expect(await ctx.handle.db.selectFrom("file_assets").select("id").execute()).toEqual([]);
    const sources = await ctx.handle.db
      .selectFrom("file_operations")
      .select("source_path")
      .where("source_path", "is not", null)
      .execute();
    const generated = [...new Set(sources.map((row) => row.source_path))].filter(
      (source): source is string => source !== null && source !== file.path
    );
    expect(generated).toHaveLength(1);
    const generatedPath = generated[0]!;
    expect(path.basename(generatedPath)).toBe("metadata.opf");
    expect(
      path.dirname(generatedPath).startsWith(path.join(tmpdir(), "mediarr-audiobook-sidecars-"))
    ).toBe(true);
    try {
      expect(existsSync(generatedPath)).toBe(true);
      expect(readFileSync(generatedPath, "utf8")).toContain("The Way of Kings");
      expect(await repo.listRepresentations(ed)).toEqual([]);
    } finally {
      // Remove only this synthetic test's exact retained generated file and its empty directory.
      unlinkSync(generatedPath);
      rmdirSync(path.dirname(generatedPath));
    }
  });

  it("single M4B audiobook → imported with one part and embedded chapters", async () => {
    const ed = await edition();
    const file = stage(
      "book.m4b",
      ffprobeJson({
        codec: "aac",
        format: "mov,mp4,m4a",
        duration: 3600,
        chapters: [
          { start: 0, end: 1800, title: "Ch1" },
          { start: 1800, end: 3600, title: "Ch2" },
        ],
      })
    );
    const res = await importer().importRepresentation(ed, { sourceFiles: [file] });
    expect(res.status, res.reason ?? "").toBe("imported");
    expect(res.files).toHaveLength(1);
    expect(res.files[0]).toMatch(
      /Michael Kramer.*Stormlight.*Way of Kings|Brandon Sanderson[\\/]Stormlight[\\/]The Way of Kings[\\/]The Way of Kings\.m4b$/
    );
    expect(existsSync(res.files[0]!)).toBe(true);
    expect(res.chapterCount).toBe(2);
    const agg = await repo.getEdition(ed);
    expect(agg!.representations[0]!.status).toBe("filled");
    expect(agg!.representations[0]!.parts).toHaveLength(1);
  });

  it("multi-file MP3 audiobook → imported, parts ordered by embedded track, chapters per part", async () => {
    const ed = await edition();
    const files = [
      stage("c.mp3", ffprobeJson({ codec: "mp3", duration: 600, tags: { track: "1" } })),
      stage("a.mp3", ffprobeJson({ codec: "mp3", duration: 600, tags: { track: "2" } })),
      stage("b.mp3", ffprobeJson({ codec: "mp3", duration: 600, tags: { track: "3" } })),
    ];
    const res = await importer().importRepresentation(ed, { sourceFiles: files });
    expect(res.status, res.reason ?? "").toBe("imported");
    const agg = await repo.getEdition(ed);
    expect(agg!.representations[0]!.kind).toBe("multi-file");
    expect(agg!.representations[0]!.parts.map((p) => p.part)).toEqual([1, 2, 3]);
    expect(res.chapterCount).toBe(3); // one chapter synthesized per part
  });

  it("multi-disc audiobook → imported with disc-aware ordering", async () => {
    const ed = await edition();
    const files = [
      stage(
        "d1t2.mp3",
        ffprobeJson({ codec: "mp3", duration: 300, tags: { disc: "1", track: "2" } })
      ),
      stage(
        "d2t1.mp3",
        ffprobeJson({ codec: "mp3", duration: 300, tags: { disc: "2", track: "1" } })
      ),
      stage(
        "d1t1.mp3",
        ffprobeJson({ codec: "mp3", duration: 300, tags: { disc: "1", track: "1" } })
      ),
      stage(
        "d2t2.mp3",
        ffprobeJson({ codec: "mp3", duration: 300, tags: { disc: "2", track: "2" } })
      ),
    ];
    const res = await importer().importRepresentation(ed, { sourceFiles: files });
    expect(res.status, res.reason ?? "").toBe("imported");
    const parts = (await repo.getEdition(ed))!.representations[0]!.parts;
    expect(parts.map((p) => `${p.disc}-${p.part}`)).toEqual(["1-1", "1-2", "2-1", "2-2"]);
    expect(new Set(res.files).size).toBe(4);
    expect(res.files.map((file) => readFileSync(file, "utf8"))).toEqual([
      "audio-d1t1.mp3",
      "audio-d1t2.mp3",
      "audio-d2t1.mp3",
      "audio-d2t2.mp3",
    ]);
  });

  it("copy strategy verifies private partial targets and fulfills exact final-object receipts", async () => {
    const ed = await edition();
    const file = stage("copy-only.mp3", ffprobeJson({ codec: "mp3", duration: 60 }));
    const copied = new AudiobookImport(ctx.handle.db, {
      authorizeWrite: testWriteAuthorizer(),
      authorizeMutate: async () => mintTestCapability("DB_MUTATE"),
      importPolicy: { preferHardlink: false, allowReflink: false, allowMove: false },
      libraryRoot: path.join(tmp, "library"),
      probeRunner,
    });
    const result = await copied.importRepresentation(ed, { sourceFiles: [file] });
    expect(result.status, result.reason ?? "").toBe("imported");
    expect(readFileSync(file.path, "utf8")).toBe("audio-copy-only.mp3");
    expect(readFileSync(result.files[0]!, "utf8")).toBe("audio-copy-only.mp3");
    const steps = await ctx.handle.db
      .selectFrom("file_operations")
      .select(["kind", "state", "expected"])
      .where("plan_id", "=", result.fulfillmentPlanId!)
      .execute();
    expect(steps.every((step) => step.state === "done")).toBe(true);
    expect(steps.filter((step) => step.kind === "copy")).toHaveLength(2);
    const placements = steps.filter((step) => step.kind === "place");
    expect(placements).toHaveLength(2);
    for (const step of placements) {
      const expected = JSON.parse(step.expected) as {
        sourceContentSha256: string;
        targetReceipt: { sha256: string; type: string };
      };
      expect(expected.targetReceipt.type).toBe("file");
      expect(expected.targetReceipt.sha256).toBe(expected.sourceContentSha256);
    }
    expect(
      await ctx.handle.db
        .selectFrom("ownership_claims")
        .select("id")
        .where("active", "=", 1)
        .execute()
    ).toHaveLength(2);
  });

  it("missing part → REVIEW, not silently imported", async () => {
    const ed = await edition({ expectedParts: 4 });
    const files = [
      stage("p1.mp3", ffprobeJson({ tags: { track: "1" } })),
      stage("p2.mp3", ffprobeJson({ tags: { track: "2" } })),
      stage("p3.mp3", ffprobeJson({ tags: { track: "3" } })),
    ];
    const res = await importer().importRepresentation(ed, { sourceFiles: files });
    expect(res.status).toBe("review");
    expect(res.reason).toBe("missing parts");
    const agg = await repo.getEdition(ed);
    expect(agg!.representations[0]!.status).toBe("incomplete");
    expect(agg!.representations[0]!.parts.some((p) => p.status === "missing")).toBe(true);
  });

  it("misleading extension → REJECTED by Media Truth", async () => {
    const ed = await edition();
    const file = stage("liar.mp3", ffprobeJson({ codec: "aac", format: "mov,mp4,m4a" })); // .mp3 but AAC/mp4
    const res = await importer().importRepresentation(ed, { sourceFiles: [file] });
    expect(res.status).toBe("rejected");
    expect(res.rejected?.[0]?.reason).toMatch(/does not match/);
  });

  it("corrupt audio → REJECTED", async () => {
    const ed = await edition();
    const file = stage("corrupt.mp3", "THROW");
    const res = await importer().importRepresentation(ed, { sourceFiles: [file] });
    expect(res.status).toBe("rejected");
  });
});

describe("optional M4B transformation — original preserved until verified", () => {
  // a fake ffmpeg that WRITES the output then a probe fixture validates it
  const ffmpegOk =
    (durationSeconds: number): FfmpegRunner =>
    async (args) => {
      if (args.includes("-version"))
        return { stdout: "ffmpeg version 7.1 test", stderr: "", code: 0 };
      if (args.includes("-xerror")) {
        expect(args.slice(-3)).toEqual(["-f", "null", "-"]);
        expect(readFileSync(args[args.indexOf("-i") + 1]!)).toEqual(Buffer.from("m4b-bytes"));
        return { stdout: "", stderr: "", code: 0 };
      }
      const out = args[args.length - 1]!;
      writeFileSync(out, Buffer.from("m4b-bytes"));
      probeMap.set(
        path.basename(out),
        ffprobeJson({
          codec: "aac",
          format: "mov,mp4,m4a",
          duration: durationSeconds,
          tags: {
            title: "The Way of Kings",
            album: "The Way of Kings",
            artist: "Brandon Sanderson",
            album_artist: "Brandon Sanderson",
            composer: "Michael Kramer, Kate Reading",
            date: "2010",
          },
          chapters: [
            { start: 0, end: durationSeconds / 2, title: "Part 1" },
            { start: durationSeconds / 2, end: durationSeconds, title: "Part 2" },
          ],
        })
      );
      return { stdout: "", stderr: "", code: 0 };
    };
  const ffmpegBadOutput: FfmpegRunner = async (args) => {
    if (args.includes("-version"))
      return { stdout: "ffmpeg version 7.1 test", stderr: "", code: 0 };
    const out = args[args.length - 1]!;
    writeFileSync(out, Buffer.from("garbage"));
    probeMap.set(
      path.basename(out),
      JSON.stringify({ format: { format_name: "data" }, streams: [] })
    ); // no audio
    return { stdout: "", stderr: "", code: 0 };
  };

  async function multiFileEdition(): Promise<{ ed: string; repId: string }> {
    const ed = await edition();
    const files = [
      stage("m1.mp3", ffprobeJson({ duration: 600, tags: { track: "1" } })),
      stage("m2.mp3", ffprobeJson({ duration: 600, tags: { track: "2" } })),
    ];
    const res = await importer().importRepresentation(ed, { sourceFiles: files });
    return { ed, repId: res.representationId! };
  }

  const transform = (ff: FfmpegRunner, recycle?: Recycler) =>
    new AudiobookTransform(ctx.handle.db, {
      authorizeWrite: testWriteAuthorizer(),
      authorizeMutate: async () => mintTestCapability("DB_MUTATE", "test.m4b-metadata"),
      importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
      libraryRoot: path.join(tmp, "library"),
      ffmpeg: ff,
      probeRunner,
      ...(recycle ? { recycleBin: recycle } : {}),
    });

  it("generates an M4B, records provenance, and PRESERVES the multi-file source", async () => {
    const { ed, repId } = await multiFileEdition();
    const before = (await repo.getEdition(ed))!.representations.map((r) => r.id);
    const res = await transform(ffmpegOk(1200)).toM4B(ed, repId, {});
    expect(res.status).toBe("generated");
    expect(existsSync(res.file!)).toBe(true);
    const prov = res.provenance as {
      tool: string;
      toolVersion: string | null;
      outputChecksum: string | null;
      sourceFiles: string[];
    };
    expect(prov.tool).toBe("ffmpeg");
    expect(prov.toolVersion).toBe("7.1");
    expect(prov.outputChecksum).toMatch(/^[0-9a-f]{64}$/);
    // both representations exist — the source multi-file rep was not destroyed
    const after = await repo.listRepresentations(ed);
    expect(after.map((r) => r.id)).toEqual(expect.arrayContaining(before));
    expect(after.some((r) => r.source === "generated")).toBe(true);
  });

  it("validation failure leaves the originals UNTOUCHED and commits nothing", async () => {
    const { ed, repId } = await multiFileEdition();
    const sourcePaths = (await repo.listParts(repId)).map((p) => p.file_asset_id);
    const res = await transform(ffmpegBadOutput).toM4B(ed, repId, {});
    expect(res.status).toBe("validation-failed");
    // no generated representation was committed; source files still present
    const reps = await repo.listRepresentations(ed);
    expect(reps.some((r) => r.source === "generated")).toBe(false);
    for (const faId of sourcePaths) {
      const asset = await ctx.handle.db
        .selectFrom("file_assets")
        .select(["path"])
        .where("id", "=", faId!)
        .executeTakeFirst();
      expect(existsSync(asset!.path)).toBe(true);
    }
  });

  it("rejects an incomplete source representation without converting or recycling its remaining parts", async () => {
    const { ed, repId } = await multiFileEdition();
    const parts = await repo.listParts(repId);
    await ctx.handle.db
      .updateTable("audiobook_parts")
      .set({ status: "missing" })
      .where("id", "=", parts[0]!.id)
      .execute();
    const neverRun: FfmpegRunner = async () => {
      throw new Error("incomplete source must not invoke ffmpeg");
    };
    const res = await transform(neverRun).toM4B(ed, repId, { recycleSources: true });
    expect(res.status).toBe("rejected");
    expect(res.reason).toContain("all source parts must be present");
    expect((await repo.listRepresentations(ed)).map((rep) => rep.id)).toContain(repId);
    for (const part of parts) {
      const asset = await ctx.handle.db
        .selectFrom("file_assets")
        .select(["path"])
        .where("id", "=", part.file_asset_id!)
        .executeTakeFirstOrThrow();
      expect(existsSync(asset.path)).toBe(true);
    }
  });

  it("recycles sources ONLY after the generated representation is committed (explicit policy)", async () => {
    const { ed, repId } = await multiFileEdition();
    const sourceAssetIds = (await repo.listParts(repId)).map((p) => p.file_asset_id!);
    const sourcePaths: string[] = [];
    for (const id of sourceAssetIds)
      sourcePaths.push(
        (await ctx.handle.db
          .selectFrom("file_assets")
          .select(["path"])
          .where("id", "=", id)
          .executeTakeFirst())!.path
      );
    const recycle = testRecycler(new RecycleBin(ctx.handle.db, path.join(tmp, "recycle")));
    const res = await transform(ffmpegOk(1200), recycle).toM4B(ed, repId, { recycleSources: true });
    expect(res.status).toBe("generated");
    expect(existsSync(res.file!)).toBe(true); // generated committed first
    for (const p of sourcePaths) expect(existsSync(p)).toBe(false); // then sources recycled
    // source representation removed, generated remains
    const reps = await repo.listRepresentations(ed);
    expect(reps).toHaveLength(1);
    expect(reps[0]!.source).toBe("generated");
  });
});
