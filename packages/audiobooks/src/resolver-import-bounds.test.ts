import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { mintTestCapability } from "@mediarr/effects/testing";
import { ImportExecutor } from "@mediarr/storage";
import { testWriteAuthorizer } from "@mediarr/storage/testing";
import { AudiobookImport } from "./pipeline.js";
import { AudiobookRepository } from "./repository.js";
import { probeAudiobookFile } from "./probe.js";

let ctx: TestDbContext,
  parent: string,
  root: string,
  source: string,
  library: string,
  edition: string;
const sourceBytes = Buffer.from("disposable synthetic audio, not decoded/native probe proof\n");

beforeEach(async () => {
  ctx = await createSqliteTestDb();
  parent = await realpath(tmpdir());
  root = await mkdtemp(path.join(parent, "mediarr-resolver-bounds-"));
  library = path.join(root, "library");
  await mkdir(library);
  source = path.join(root, "incoming.mp3");
  await writeFile(source, sourceBytes);
  const repo = new AudiobookRepository(ctx.handle.db);
  const work = await repo.findOrCreateWork(
    await repo.findOrCreateAuthor({ name: "Bounds Author" }),
    { title: "Bounds Work" }
  );
  edition = await repo.createEdition({ workIdentityId: work, expectedPartCount: 1 });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await ctx.cleanup();
  if (
    path.dirname(root) !== parent ||
    !path.basename(root).startsWith("mediarr-resolver-bounds-") ||
    (await lstat(root)).isSymbolicLink() ||
    (await realpath(root)) !== root
  )
    throw new Error("Unsafe resolver fixture cleanup");
  await rm(root, { recursive: true, force: true });
});

it.each(["10001", "1e100"])(
  "reviews actual import with track %s before a journal or filesystem step",
  async (track) => {
    // Exercise real probe parsing and importer orchestration; only ffprobe output is synthetic.
    const probeRunner = async () =>
      JSON.stringify({
        format: { format_name: "mp3", duration: "60", tags: { track, disc: "1" } },
        streams: [{ codec_type: "audio", codec_name: "mp3", channels: 2, duration: "60" }],
        chapters: [],
      });
    expect((await probeAudiobookFile(source, probeRunner)).tags.track).toBe(Number(track));
    const before = await lstat(source, { bigint: true });
    const create = vi.spyOn(ImportExecutor.prototype, "createPlan");
    const execute = vi.spyOn(ImportExecutor.prototype, "execute");
    const authorizeWrite = vi.fn(testWriteAuthorizer());
    const result = await new AudiobookImport(ctx.handle.db, {
      libraryRoot: library,
      importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
      probeRunner,
      authorizeWrite,
      authorizeMutate: async () => mintTestCapability("DB_MUTATE", "test.resolver-bounds"),
    }).importRepresentation(edition, {
      sourceFiles: [{ path: source }],
      sidecarPolicy: { opf: false, desc: false },
    });
    expect(result.status).toBe("review");
    expect(result.resolve).toMatchObject({
      complete: false,
      parts: [],
      missing: [],
      ambiguous: [source],
    });
    expect(result.resolve?.warnings).toHaveLength(1);
    expect(create).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    expect(authorizeWrite).not.toHaveBeenCalled();
    expect(await readFile(source)).toEqual(sourceBytes);
    const after = await lstat(source, { bigint: true });
    expect([after.dev, after.ino, after.size, after.mtimeNs, after.ctimeNs]).toEqual([
      before.dev,
      before.ino,
      before.size,
      before.mtimeNs,
      before.ctimeNs,
    ]);
    expect(await readdir(library)).toEqual([]);
    for (const table of [
      "audiobook_parts",
      "file_assets",
      "ownership_claims",
      "import_plans",
      "file_operations",
      "audiobook_import_fulfillments",
    ] as const) {
      expect(await ctx.handle.db.selectFrom(table).selectAll().execute(), table).toEqual([]);
    }
    expect(
      await ctx.handle.db
        .selectFrom("audiobook_representations")
        .select(["status", "part_count"])
        .execute()
    ).toEqual([{ status: "incomplete", part_count: 0 }]);
  }
);
