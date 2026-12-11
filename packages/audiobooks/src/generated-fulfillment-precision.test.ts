import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { testDialects } from "@mediarr/database/testing";
import { mintTestCapability } from "@mediarr/effects/testing";
import { testWriteAuthorizer } from "@mediarr/storage/testing";
import { AudiobookImport } from "./pipeline.js";
import { AudiobookRepository } from "./repository.js";
import { AudiobookTransform } from "./transform.js";
import {
  AudiobookFulfillmentConflict,
  fulfillAudiobookImport,
  requirePersistedAudiobookDurationSeconds,
} from "./fulfillment.js";

const originalBytes = Buffer.from("synthetic original audio; not media proof\n");
const generatedBytes = Buffer.from("synthetic generated M4B; not media proof\n");

it.each([NaN, Infinity, -Infinity, -0.1, 2_147_483_647.5])(
  "rejects invalid generated SQL duration %s through the review conflict contract",
  (duration) => {
    expect(() => requirePersistedAudiobookDurationSeconds(duration)).toThrow(
      AudiobookFulfillmentConflict
    );
  }
);

describe.each(await testDialects())(
  "generated M4B fractional duration [$name]",
  ({ create, name }) => {
    it.each([false, true])(
      "keeps raw generated evidence and exact recovery (legacy=%s)",
      async (legacy) => {
        const ctx = await create();
        const root = await mkdtemp(path.join(tmpdir(), "mediarr-generated-fractional-"));
        try {
          const db = ctx.handle.db;
          const library = path.join(root, "library");
          await mkdir(library);
          const repo = new AudiobookRepository(db);
          const authorId = await repo.findOrCreateAuthor({ name: "Fractional Generated Author" });
          const workId = await repo.findOrCreateWork(authorId, {
            title: "Fractional Generated Work",
          });
          const editionId = await repo.createEdition({
            workIdentityId: workId,
            totalDurationSeconds: 60,
          });
          const input = path.join(root, "original.mp3");
          await writeFile(input, originalBytes);
          const probeRunner = async (file: string) => {
            const generated = file.toLowerCase().endsWith(".m4b");
            const duration = generated ? "60.6" : "60";
            return JSON.stringify({
              format: {
                format_name: generated ? "mov,mp4,m4a" : "mp3",
                duration,
                tags: {
                  track: "1",
                  disc: "1",
                  ...(generated
                    ? {
                        title: "Fractional Generated Work",
                        album: "Fractional Generated Work",
                        artist: "Fractional Generated Author",
                        album_artist: "Fractional Generated Author",
                      }
                    : {}),
                },
              },
              streams: [
                {
                  codec_type: "audio",
                  codec_name: generated ? "aac" : "mp3",
                  channels: 2,
                  duration,
                },
              ],
              chapters: [],
            });
          };
          const imported = await new AudiobookImport(db, {
            libraryRoot: library,
            importPolicy: { preferHardlink: false, allowReflink: false, allowMove: false },
            probeRunner,
            authorizeWrite: testWriteAuthorizer(),
            authorizeMutate: async () => mintTestCapability("DB_MUTATE"),
          }).importRepresentation(editionId, {
            sourceFiles: [{ path: input }],
            sidecarPolicy: { opf: false, desc: false },
          });
          expect(imported.status, imported.reason ?? "").toBe("imported");
          const sourcePath = imported.files[0]!;

          const ffmpeg = vi.fn(async (args: string[]) => {
            if (args.includes("-version")) return { code: 0, stdout: "ffmpeg fixture", stderr: "" };
            if (args.includes("-xerror")) return { code: 0, stdout: "", stderr: "" };
            await writeFile(args.at(-1)!, generatedBytes);
            return { code: 0, stdout: "", stderr: "" };
          });
          let holdGeneratedAttachment = true;
          const authorizeMutate = async (transaction = db) => {
            if (holdGeneratedAttachment) {
              const completedGenerated = await transaction
                .selectFrom("audiobook_import_fulfillments as f")
                .innerJoin("import_plans as p", "p.id", "f.plan_id")
                .select("f.plan_id")
                .where("f.edition_identity_id", "=", editionId)
                .where("f.status", "=", "pending")
                .where("p.status", "=", "completed")
                .where("f.payload", "like", '%"purpose":"generated-m4b"%')
                .executeTakeFirst();
              if (completedGenerated) return null;
            }
            return mintTestCapability("DB_MUTATE");
          };
          const transform = new AudiobookTransform(db, {
            libraryRoot: library,
            importPolicy: { preferHardlink: false, allowReflink: false, allowMove: false },
            ffmpeg,
            probeRunner,
            authorizeWrite: testWriteAuthorizer(),
            authorizeMutate,
          });
          const held = await transform.toM4B(editionId, imported.representationId!);
          expect(held.status, held.reason ?? "").toBe("review");
          expect(held.fulfillmentPlanId).toBeTruthy();
          expect(held.file).toBeTruthy();
          const journalCount = await db.selectFrom("import_plans").select("id").execute();
          const retained = await db
            .selectFrom("audiobook_import_fulfillments")
            .selectAll()
            .where("plan_id", "=", held.fulfillmentPlanId!)
            .executeTakeFirstOrThrow();
          expect(retained.status).toBe("pending");
          let rawPayload = retained.payload;
          const payload = JSON.parse(rawPayload);
          if (legacy) {
            delete payload.durationStorageVersion;
            rawPayload = JSON.stringify(payload);
            await db
              .updateTable("audiobook_import_fulfillments")
              .set({ payload: rawPayload })
              .where("plan_id", "=", retained.plan_id)
              .execute();
          } else expect(payload.durationStorageVersion).toBe(1);
          expect(payload.parts[0].durationSeconds).toBe(60.6);
          expect(payload.totalDurationSeconds).toBe(60.6);
          expect(payload.chapters).toEqual([]);
          expect(await readFile(sourcePath)).toEqual(originalBytes);
          expect(await readFile(held.file!)).toEqual(generatedBytes);

          holdGeneratedAttachment = false;
          const first = await fulfillAudiobookImport(
            db,
            held.fulfillmentPlanId!,
            editionId,
            library,
            authorizeMutate
          );
          if (name === "sqlite") {
            await db
              .updateTable("audiobook_parts")
              .set({ duration_seconds: 60.6 })
              .where("representation_id", "=", first.representationId)
              .execute();
            await db
              .updateTable("audiobook_representations")
              .set({ total_duration_seconds: 60.6 })
              .where("id", "=", first.representationId)
              .execute();
            if (!legacy) {
              await expect(
                fulfillAudiobookImport(
                  db,
                  held.fulfillmentPlanId!,
                  editionId,
                  library,
                  authorizeMutate
                )
              ).rejects.toThrow(AudiobookFulfillmentConflict);
              await db
                .updateTable("audiobook_parts")
                .set({ duration_seconds: 61 })
                .where("representation_id", "=", first.representationId)
                .execute();
              await db
                .updateTable("audiobook_representations")
                .set({ total_duration_seconds: 61 })
                .where("id", "=", first.representationId)
                .execute();
            }
          }
          const second = await fulfillAudiobookImport(
            db,
            held.fulfillmentPlanId!,
            editionId,
            library,
            authorizeMutate
          );
          expect(second).toEqual(first);
          expect(first.purpose).toBe("generated-m4b");
          const part = await db
            .selectFrom("audiobook_parts")
            .select("duration_seconds")
            .where("representation_id", "=", first.representationId)
            .executeTakeFirstOrThrow();
          const representation = await repo.getRepresentation(first.representationId);
          expect(part.duration_seconds).toBe(legacy && name === "sqlite" ? 60.6 : 61);
          expect(representation?.total_duration_seconds).toBe(
            legacy && name === "sqlite" ? 60.6 : 61
          );
          expect(await repo.listRepresentations(editionId)).toHaveLength(2);
          expect(await db.selectFrom("import_plans").select("id").execute()).toHaveLength(
            journalCount.length
          );
          expect(
            (
              await db
                .selectFrom("audiobook_import_fulfillments")
                .select("payload")
                .where("plan_id", "=", held.fulfillmentPlanId!)
                .executeTakeFirstOrThrow()
            ).payload
          ).toBe(rawPayload);
          expect(await readFile(sourcePath)).toEqual(originalBytes);
          expect(await readFile(held.file!)).toEqual(generatedBytes);
        } finally {
          await ctx.cleanup();
          await rm(root, { recursive: true, force: true });
        }
      }
    );
  }
);
