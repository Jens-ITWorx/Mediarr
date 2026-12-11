import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { testDialects } from "@mediarr/database/testing";
import { mintTestCapability } from "@mediarr/effects/testing";
import { testWriteAuthorizer } from "@mediarr/storage/testing";
import { AudiobookImport } from "./pipeline.js";
import { AudiobookRepository, persistedAudiobookDurationSeconds } from "./repository.js";
import { fulfillAudiobookImport } from "./fulfillment.js";

it("normalizes only finite non-negative durations within the database INTEGER range", () => {
  expect(persistedAudiobookDurationSeconds(null)).toBeNull();
  expect(persistedAudiobookDurationSeconds(0.4)).toBe(0);
  expect(persistedAudiobookDurationSeconds(61.6)).toBe(62);
  expect(persistedAudiobookDurationSeconds(2_147_483_647.4)).toBe(2_147_483_647);
  for (const invalid of [NaN, Infinity, -Infinity, -0.1, 2_147_483_647.5])
    expect(() => persistedAudiobookDurationSeconds(invalid)).toThrow(RangeError);
});

describe.each(await testDialects())("fractional Audio duration [$name]", ({ create }) => {
  it.each(["complete", "held", "incomplete", "overflow"])(
    "preserves precise multipart evidence (%s)",
    async (mode) => {
      const held = mode === "held";
      const incomplete = mode === "incomplete";
      const ctx = await create();
      const dir = await mkdtemp(path.join(tmpdir(), "mediarr-fractional-audio-"));
      try {
        const db = ctx.handle.db;
        const repo = new AudiobookRepository(db);
        const author = await repo.findOrCreateAuthor({ name: "Fractional Fixture" });
        const work = await repo.findOrCreateWork(author, { title: "Precise Parts" });
        const editionId = await repo.createEdition({
          workIdentityId: work,
          expectedPartCount: incomplete ? 3 : 2,
        });
        const libraryRoot = path.join(dir, "library");
        const staging = path.join(dir, "staging");
        await mkdir(staging);
        const sources = [path.join(staging, "part-1.mp3"), path.join(staging, "part-2.mp3")];
        for (const source of sources) await writeFile(source, path.basename(source));
        let hold = held;
        const authorize = async (transaction = db) => {
          const completed = await transaction
            .selectFrom("import_plans")
            .select("id")
            .where("status", "=", "completed")
            .executeTakeFirst();
          return hold && completed ? null : mintTestCapability("DB_MUTATE");
        };
        const importer = new AudiobookImport(db, {
          libraryRoot,
          sourceRoot: staging,
          importPolicy: { preferHardlink: false, allowReflink: false, allowMove: false },
          authorizeWrite: testWriteAuthorizer(),
          authorizeMutate: authorize,
          probeRunner: async (file) => {
            const index = sources.indexOf(file);
            const duration = [mode === "overflow" ? 2_147_483_648 : 61.6, 60.6][index]!;
            return JSON.stringify({
              format: {
                format_name: "mp3",
                duration: String(duration),
                tags: { track: String(index + 1) },
              },
              streams: [
                { codec_type: "audio", codec_name: "mp3", channels: 2, duration: String(duration) },
              ],
              chapters: [],
            });
          },
        });
        const result = await importer.importRepresentation(editionId, {
          sourceFiles: sources.map((source) => ({ path: source })),
        });
        expect(result.status, result.reason ?? undefined).toBe(
          held || incomplete || mode === "overflow" ? "review" : "imported"
        );
        if (mode === "overflow") {
          expect(result.reason).toContain("INTEGER range");
          expect(result.files).toEqual([]);
          expect(await repo.listRepresentations(editionId)).toEqual([]);
          expect(await db.selectFrom("import_plans").select("id").execute()).toEqual([]);
          for (const source of sources)
            expect(await readFile(source, "utf8")).toBe(path.basename(source));
          return;
        }
        if (incomplete) {
          const [representation] = await repo.listRepresentations(editionId);
          expect(representation).toMatchObject({
            status: "incomplete",
            total_duration_seconds: 122,
          });
          const parts = await repo.listParts(representation!.id);
          expect(
            parts.filter((part) => part.status === "present").map((part) => part.duration_seconds)
          ).toEqual([62, 61]);
          expect(parts.filter((part) => part.status === "missing")).toHaveLength(1);
          expect(await db.selectFrom("import_plans").select("id").execute()).toEqual([]);
          expect(
            await db.selectFrom("audiobook_import_fulfillments").select("plan_id").execute()
          ).toEqual([]);
          for (const source of sources)
            expect(await readFile(source, "utf8")).toBe(path.basename(source));
          return;
        }
        const retained = await db
          .selectFrom("audiobook_import_fulfillments")
          .selectAll()
          .where("plan_id", "=", result.fulfillmentPlanId!)
          .executeTakeFirstOrThrow();
        const payload = JSON.parse(retained.payload);
        expect(
          payload.parts.map((part: { durationSeconds: number }) => part.durationSeconds)
        ).toEqual([61.6, 60.6]);
        expect(payload.totalDurationSeconds).toBeCloseTo(122.2);
        expect(payload.chapters[1].startSeconds).toBe(61.6);
        expect(payload.chapters[1].endSeconds).toBeCloseTo(122.2);
        hold = false;
        const recovered = await fulfillAudiobookImport(
          db,
          retained.plan_id,
          editionId,
          libraryRoot,
          authorize
        );
        const parts = await repo.listParts(recovered.representationId);
        expect(parts.map((part) => part.duration_seconds)).toEqual([62, 61]);
        expect(
          (await repo.getRepresentation(recovered.representationId))!.total_duration_seconds
        ).toBe(122);
        expect((await repo.getEditionRow(editionId))!.total_duration_seconds).toBe(122);
        expect((await repo.getChapters(editionId))[1]!.startSeconds).toBe(61.6);
        const unchanged = await db
          .selectFrom("audiobook_import_fulfillments")
          .select("payload")
          .where("plan_id", "=", retained.plan_id)
          .executeTakeFirstOrThrow();
        expect(unchanged.payload).toBe(retained.payload);
        expect(await db.selectFrom("import_plans").select("id").execute()).toHaveLength(1);
        expect(await repo.listRepresentations(editionId)).toHaveLength(1);
        for (const source of sources)
          expect(await readFile(source, "utf8")).toBe(path.basename(source));
      } finally {
        await ctx.cleanup();
        await rm(dir, { recursive: true, force: true });
      }
    }
  );
});
