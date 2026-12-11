import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { testDialects } from "@mediarr/database/testing";
import { mintTestCapability } from "@mediarr/effects/testing";
import { testWriteAuthorizer } from "@mediarr/storage/testing";
import { AudiobookImport } from "./pipeline.js";
import { AudiobookRepository } from "./repository.js";
import { fulfillAudiobookImport, type AuthorizeAudiobookMetadata } from "./fulfillment.js";

describe.each(await testDialects())("Audiobook fulfillment transaction [$name]", ({ create }) => {
  it("rolls back metadata if the approved target directory escapes after asset linkage", async () => {
    const { handle, cleanup } = await create();
    const dir = mkdtempSync(path.join(tmpdir(), "mediarr-fulfillment-escape-"));
    let statusSpy: ReturnType<typeof vi.spyOn> | undefined;
    try {
      const db = handle.db;
      const repo = new AudiobookRepository(db);
      const author = await repo.findOrCreateAuthor({ name: "Synthetic Escape Author" });
      const work = await repo.findOrCreateWork(author, { title: "Synthetic Escape Work" });
      const editionId = await repo.createEdition({ workIdentityId: work });
      const root = path.join(dir, "library");
      mkdirSync(root);
      const source = path.join(dir, "synthetic.mp3");
      const bytes = "synthetic audiobook bytes";
      writeFileSync(source, bytes);
      let hold = true;
      const authorize: AuthorizeAudiobookMetadata = async (transaction) => {
        const completed = await (transaction ?? db)
          .selectFrom("import_plans")
          .select("id")
          .where("status", "=", "completed")
          .executeTakeFirst();
        return hold && completed ? null : mintTestCapability("DB_MUTATE");
      };
      const importer = new AudiobookImport(db, {
        libraryRoot: root,
        importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
        authorizeWrite: testWriteAuthorizer(),
        authorizeMutate: authorize,
        probeRunner: async () =>
          JSON.stringify({
            format: { format_name: "mp3", duration: "60", tags: {} },
            streams: [{ codec_type: "audio", codec_name: "mp3", channels: 2, duration: "60" }],
            chapters: [],
          }),
      });
      const imported = await importer.importRepresentation(editionId, {
        sourceFiles: [{ path: source }],
      });
      expect(imported.status).toBe("review");
      const planId = imported.fulfillmentPlanId!;
      const target = imported.files[0]!;
      const bookFolder = path.dirname(target);
      const retained = path.join(dir, "retained-book");
      const bytesBefore = readFileSync(target);
      const objectBefore = statSync(target, { bigint: true });
      const operationsBefore = await db
        .selectFrom("file_operations")
        .selectAll()
        .where("plan_id", "=", planId)
        .orderBy("step_index")
        .execute();
      expect(
        await db
          .selectFrom("import_plans")
          .select("status")
          .where("id", "=", planId)
          .executeTakeFirst()
      ).toMatchObject({ status: "completed" });

      const originalSetStatus = AudiobookRepository.prototype.setRepresentationStatus;
      let swapped = false;
      statusSpy = vi
        .spyOn(AudiobookRepository.prototype, "setRepresentationStatus")
        .mockImplementation(async function (
          this: AudiobookRepository,
          ...args: Parameters<typeof originalSetStatus>
        ) {
          await originalSetStatus.apply(this, args);
          if (!swapped) {
            renameSync(bookFolder, retained);
            symlinkSync(retained, bookFolder, process.platform === "win32" ? "junction" : "dir");
            swapped = true;
          }
        });
      hold = false;
      await expect(
        fulfillAudiobookImport(db, planId, editionId, root, authorize)
      ).rejects.toThrow();
      expect(swapped).toBe(true);
      expect(await db.selectFrom("file_assets").select("id").execute()).toEqual([]);
      expect(await db.selectFrom("physical_files").select("id").execute()).toEqual([]);
      expect(await db.selectFrom("ownership_claims").select("id").execute()).toEqual([]);
      expect(await db.selectFrom("audiobook_representations").select("id").execute()).toEqual([]);
      expect(await db.selectFrom("audiobook_parts").select("id").execute()).toEqual([]);
      expect(
        await db
          .selectFrom("audiobook_import_fulfillments")
          .select(["status", "representation_id"])
          .where("plan_id", "=", planId)
          .executeTakeFirst()
      ).toMatchObject({ status: "pending", representation_id: null });
      expect(
        await db
          .selectFrom("import_plans")
          .select("status")
          .where("id", "=", planId)
          .executeTakeFirst()
      ).toMatchObject({ status: "completed" });
      expect(
        await db
          .selectFrom("file_operations")
          .selectAll()
          .where("plan_id", "=", planId)
          .orderBy("step_index")
          .execute()
      ).toEqual(operationsBefore);
      expect(readFileSync(target)).toEqual(bytesBefore);
      const objectAfter = statSync(target, { bigint: true });
      expect([objectAfter.dev, objectAfter.ino, objectAfter.size]).toEqual([
        objectBefore.dev,
        objectBefore.ino,
        objectBefore.size,
      ]);
    } finally {
      statusSpy?.mockRestore();
      await cleanup();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("recovers a durable post-placement handoff concurrently exactly once without repeating byte effects", async () => {
    const { handle, cleanup } = await create();
    const dir = mkdtempSync(path.join(tmpdir(), "mediarr-fulfillment-dialect-"));
    try {
      const db = handle.db;
      const repo = new AudiobookRepository(db);
      const author = await repo.findOrCreateAuthor({ name: "Synthetic Fulfillment Author" });
      const work = await repo.findOrCreateWork(author, {
        title: "Synthetic Fulfillment Work",
      });
      const editionId = await repo.createEdition({ workIdentityId: work });
      const root = path.join(dir, "library");
      mkdirSync(root);
      const source = path.join(dir, "synthetic.mp3");
      const bytes = "synthetic audiobook bytes";
      writeFileSync(source, bytes);
      let hold = true;
      const authorize: AuthorizeAudiobookMetadata = async (transaction) => {
        const completed = await (transaction ?? db)
          .selectFrom("import_plans")
          .select("id")
          .where("status", "=", "completed")
          .executeTakeFirst();
        return hold && completed ? null : mintTestCapability("DB_MUTATE");
      };
      const importer = new AudiobookImport(db, {
        libraryRoot: root,
        importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
        authorizeWrite: testWriteAuthorizer(),
        authorizeMutate: authorize,
        probeRunner: async () =>
          JSON.stringify({
            format: { format_name: "mp3", duration: "60", tags: {} },
            streams: [{ codec_type: "audio", codec_name: "mp3", channels: 2, duration: "60" }],
            chapters: [],
          }),
      });
      const result = await importer.importRepresentation(editionId, {
        sourceFiles: [{ path: source }],
      });
      expect(result.status).toBe("review");
      expect(result.fulfillmentPlanId).toBeTruthy();
      const planId = result.fulfillmentPlanId!;
      const operations = await db
        .selectFrom("file_operations")
        .selectAll()
        .where("plan_id", "=", planId)
        .orderBy("step_index")
        .execute();
      const object = statSync(result.files[0]!, { bigint: true });
      hold = false;
      const recovered = await Promise.all([
        fulfillAudiobookImport(db, planId, editionId, root, authorize),
        fulfillAudiobookImport(db, planId, editionId, root, authorize),
      ]);
      expect(recovered[0]!.representationId).toBe(recovered[1]!.representationId);
      expect(await db.selectFrom("audiobook_representations").select("id").execute()).toHaveLength(
        1
      );
      expect(await db.selectFrom("audiobook_parts").select("id").execute()).toHaveLength(1);
      expect(await db.selectFrom("file_assets").select("id").execute()).toHaveLength(2);
      expect(
        await db.selectFrom("ownership_claims").select("id").where("active", "=", 1).execute()
      ).toHaveLength(2);
      expect(
        await db
          .selectFrom("file_operations")
          .selectAll()
          .where("plan_id", "=", planId)
          .orderBy("step_index")
          .execute()
      ).toEqual(operations);
      const current = statSync(result.files[0]!, { bigint: true });
      expect([current.dev, current.ino, current.size]).toEqual([
        object.dev,
        object.ino,
        object.size,
      ]);
      expect(readFileSync(result.files[0]!, "utf8")).toBe(bytes);
    } finally {
      await cleanup();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
