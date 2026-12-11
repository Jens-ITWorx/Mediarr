import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import type { Db } from "@mediarr/database";
import {
  getAuthorMetadata,
  getLibraryMetadata,
  saveAuthorMetadata,
  saveLibraryMetadata,
} from "@mediarr/domain";
import { mintTestCapability } from "@mediarr/effects/testing";
import { ImportExecutor } from "@mediarr/storage";
import { testWriteAuthorizer } from "@mediarr/storage/testing";
import { AudiobookImport } from "./pipeline.js";
import { AudiobookRepository } from "./repository.js";
import { fulfillAudiobookImport } from "./fulfillment.js";

let ctx: TestDbContext, root: string, parent: string;
beforeEach(async () => {
  ctx = await createSqliteTestDb();
  parent = await realpath(tmpdir());
  root = await mkdtemp(path.join(parent, "mediarr-audio-canonical-"));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await ctx.cleanup();
  if (
    path.dirname(root) !== parent ||
    !path.basename(root).startsWith("mediarr-audio-canonical-") ||
    (await realpath(root)) !== root
  )
    throw new Error("Unsafe Audiobook canonical fixture cleanup");
  await rm(root, { recursive: true, force: true });
});

it.each(["author", "sortName", "title", "year"] as const)(
  "preserves an actually placed pending Audiobook binding against %s edits and recovers without a mover",
  async (field) => {
    const db = ctx.handle.db;
    const repo = new AudiobookRepository(db);
    const author = await repo.findOrCreateAuthor({ name: "Original Author" });
    const work = await repo.findOrCreateWork(author, {
      title: "Original Work",
      firstPublishedYear: 1980,
    });
    const edition = await repo.createEdition({ workIdentityId: work });
    const library = path.join(root, "library");
    await mkdir(library);
    const source = path.join(root, "original.mp3");
    const bytes = Buffer.from("synthetic original audiobook, not decoded-media proof");
    await writeFile(source, bytes);
    let hold = true;
    const authorize = async (transaction?: Db) =>
      hold &&
      (await (transaction ?? db)
        .selectFrom("import_plans")
        .select("id")
        .where("status", "=", "completed")
        .executeTakeFirst())
        ? null
        : mintTestCapability("DB_MUTATE");
    const result = await new AudiobookImport(db, {
      libraryRoot: library,
      importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
      authorizeWrite: testWriteAuthorizer(),
      authorizeMutate: authorize,
      probeRunner: async () =>
        JSON.stringify({
          format: { format_name: "mp3", duration: "60", tags: {} },
          streams: [{ codec_type: "audio", codec_name: "mp3", duration: "60" }],
          chapters: [],
        }),
    }).importRepresentation(edition, {
      sourceFiles: [{ path: source }],
      sidecarPolicy: { opf: false, desc: false },
    });
    expect(result.status).toBe("review");
    const planId = result.fulfillmentPlanId!;
    expect(planId).toBeTruthy();
    const intent = await db
      .selectFrom("audiobook_import_fulfillments")
      .selectAll()
      .where("plan_id", "=", planId)
      .executeTakeFirstOrThrow();
    expect(intent.status).toBe("pending");
    expect(await readFile(result.files[0]!)).toEqual(bytes);
    await expect(readFile(source)).rejects.toMatchObject({ code: "ENOENT" });
    const journal = await db
      .selectFrom("file_operations")
      .selectAll()
      .orderBy("step_index")
      .execute();
    const beforeAuthor = await repo.getAuthor(author);
    const beforeWork = await repo.getWork(work);
    let editError: unknown;
    try {
      if (field === "author" || field === "sortName")
        await saveAuthorMetadata(
          db,
          author,
          (await getAuthorMetadata(db, author)).revision,
          field === "author" ? { name: "Changed Author" } : { sortName: "Changed sort" }
        );
      else
        await saveLibraryMetadata(
          db,
          "book",
          work,
          (await getLibraryMetadata(db, "book", work)).revision,
          field === "title" ? { title: "Changed Work" } : { year: 2001 }
        );
    } catch (error) {
      editError = error;
    }
    hold = false;
    const mover = vi.spyOn(ImportExecutor.prototype, "execute");
    let recoveryError: unknown;
    try {
      await fulfillAudiobookImport(db, planId, edition, library, authorize);
    } catch (error) {
      recoveryError = error;
    }
    expect(recoveryError).toBeUndefined();
    expect(editError).toMatchObject({ statusCode: 409 });
    expect(mover).not.toHaveBeenCalled();
    expect(await repo.getAuthor(author)).toEqual(beforeAuthor);
    expect(await repo.getWork(work)).toEqual(beforeWork);
    expect(await readFile(result.files[0]!)).toEqual(bytes);
    expect(
      await db.selectFrom("file_operations").selectAll().orderBy("step_index").execute()
    ).toEqual(journal);
    const completed = await db
      .selectFrom("audiobook_import_fulfillments")
      .selectAll()
      .where("plan_id", "=", planId)
      .executeTakeFirstOrThrow();
    expect(completed.status).toBe("completed");
    expect(completed.payload).toBe(intent.payload);
    expect(await repo.listRepresentations(edition)).toHaveLength(1);
  }
);
