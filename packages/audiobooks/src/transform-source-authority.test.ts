import fsp, {
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { sql } from "@mediarr/database";
import { mintTestCapability } from "@mediarr/effects/testing";
import { ImportExecutor, RecycleBin, type Recycler } from "@mediarr/storage";
import { testRecycler, testWriteAuthorizer } from "@mediarr/storage/testing";
import { AudiobookImport } from "./pipeline.js";
import { AudiobookRepository } from "./repository.js";
import { AudiobookTransform } from "./transform.js";
import type { FfmpegRunner } from "./m4b.js";
import { MAX_AUDIOBOOK_PART_COUNT } from "./resolver.js";

let ctx: TestDbContext, parent: string, root: string, library: string, source: string;
let repo: AudiobookRepository, edition: string, representation: string;
let generatedTitle: string, generatedAuthor: string;
const original = Buffer.from("disposable source A audio bytes\n");
const output = Buffer.from("synthetic M4B output, not decoded/native audio proof\n");
const probeRunner = async (file: string) =>
  JSON.stringify({
    format: {
      format_name: file.endsWith(".m4b") ? "mov,mp4,m4a" : "mp3",
      duration: "60",
      tags: {
        track: "1",
        disc: "1",
        ...(file.endsWith(".m4b")
          ? {
              title: generatedTitle,
              album: generatedTitle,
              artist: generatedAuthor,
              album_artist: generatedAuthor,
            }
          : {}),
      },
    },
    streams: [{ codec_type: "audio", codec_name: file.endsWith(".m4b") ? "aac" : "mp3" }],
    chapters: [],
  });
const ffmpeg =
  (during?: () => Promise<void>): FfmpegRunner =>
  async (args) => {
    if (args.includes("-version")) return { code: 0, stdout: "ffmpeg version fixture", stderr: "" };
    if (args.includes("-xerror")) {
      expect(args.slice(-3)).toEqual(["-f", "null", "-"]);
      expect(await readFile(args[args.indexOf("-i") + 1]!)).toEqual(output);
      return { code: 0, stdout: "", stderr: "" };
    }
    expect(await readFile(source)).toEqual(original);
    await writeFile(args.at(-1)!, output);
    await during?.();
    return { code: 0, stdout: "", stderr: "" };
  };
type Options = ConstructorParameters<typeof AudiobookTransform>[1];
const transform = (options: Partial<Options> = {}, connection = ctx.handle.db) =>
  new AudiobookTransform(connection, {
    libraryRoot: library,
    importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
    ffmpeg: ffmpeg(),
    probeRunner,
    authorizeWrite: testWriteAuthorizer(),
    authorizeMutate: async () => mintTestCapability("DB_MUTATE", "test.m4b-source"),
    ...options,
  });

beforeEach(async () => {
  ctx = await createSqliteTestDb();
  parent = await realpath(tmpdir());
  root = await mkdtemp(path.join(parent, "mediarr-m4b-source-"));
  library = path.join(root, "library");
  await mkdir(library);
  repo = new AudiobookRepository(ctx.handle.db);
  generatedTitle = "Source Work";
  generatedAuthor = "Source Author";
  const work = await repo.findOrCreateWork(
    await repo.findOrCreateAuthor({ name: "Source Author" }),
    { title: "Source Work" }
  );
  edition = await repo.createEdition({ workIdentityId: work, totalDurationSeconds: 60 });
  const incoming = path.join(root, "incoming.mp3");
  await writeFile(incoming, original);
  const imported = await new AudiobookImport(ctx.handle.db, {
    libraryRoot: library,
    importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
    probeRunner,
    authorizeWrite: testWriteAuthorizer(),
    authorizeMutate: async () => mintTestCapability("DB_MUTATE", "test.m4b-source"),
  }).importRepresentation(edition, {
    sourceFiles: [{ path: incoming }],
    sidecarPolicy: { opf: false, desc: false },
  });
  expect(imported.status, imported.reason ?? "").toBe("imported");
  representation = imported.representationId!;
  source = imported.files[0]!;
});
afterEach(async () => {
  vi.restoreAllMocks();
  await ctx.cleanup();
  if (
    !path.isAbsolute(root) ||
    path.dirname(root) !== parent ||
    !path.basename(root).startsWith("mediarr-m4b-source-") ||
    (await lstat(root)).isSymbolicLink() ||
    (await realpath(root)) !== root
  )
    throw new Error("Unsafe M4B source fixture cleanup");
  await rm(root, { recursive: true, force: true });
});

it.each([false, true])(
  "retains replacement B at the real recycle grant (same bytes: %s)",
  async (sameBytes) => {
    const bin = new RecycleBin(ctx.handle.db, path.join(root, "recycle"));
    const raw = bin.recycleFile.bind(bin);
    const retained = path.join(root, "retained-A.mp3");
    const replacement = sameBytes ? original : Buffer.from("unrelated replacement B bytes\n");
    const before = await lstat(source, { bigint: true });
    let injected = false;
    vi.spyOn(bin, "recycleFile").mockImplementation(async (...args) => {
      expect(
        await ctx.handle.db
          .selectFrom("audiobook_representations")
          .select("id")
          .where("source", "=", "generated")
          .execute()
      ).toHaveLength(1);
      await rename(source, retained);
      await writeFile(source, replacement);
      const current = await lstat(source, { bigint: true });
      expect([current.dev, current.ino]).not.toEqual([before.dev, before.ino]);
      injected = true;
      // The real raw bin still performs its own hash, same-device mover and durable receipt writes.
      return raw(...args);
    });
    const result = await transform({ recycleBin: testRecycler(bin) }).toM4B(
      edition,
      representation,
      { recycleSources: true }
    );
    expect(injected).toBe(true);
    expect(result.status).toBe("generated");
    const receipts = await ctx.handle.db.selectFrom("recycle_items").selectAll().execute();
    if (receipts.length) expect(await readFile(receipts[0]!.recycle_path)).toEqual(replacement);
    expect({
      replacementPresent: await lstat(source).then(
        () => true,
        () => false
      ),
      recycleReceipts: receipts.length,
      sourceRepresentationRetained: !!(await repo.getRepresentation(representation)),
    }).toEqual({
      replacementPresent: true,
      recycleReceipts: 0,
      sourceRepresentationRetained: true,
    });
    expect(result.reconciliationRequired).toHaveLength(1);
    expect(await readFile(source)).toEqual(replacement);
    expect(await readFile(retained)).toEqual(original);
    expect(await readFile(result.file!)).toEqual(output);
    expect(await repo.getRepresentation(representation)).toBeDefined();
    expect(await ctx.handle.db.selectFrom("recycle_items").selectAll().execute()).toEqual([]);
  }
);

it("stops further destructive effects after a conflict on the second of three sources", async () => {
  const files = await multiSource(3);
  const bin = new RecycleBin(ctx.handle.db, path.join(root, "recycle"));
  const raw = bin.recycleFile.bind(bin);
  let calls = 0;
  vi.spyOn(bin, "recycleFile").mockImplementation(async (...args) => {
    calls++;
    if (calls === 2) {
      await rename(files[1]!, path.join(root, "retained-conflicting-A.mp3"));
      await writeFile(files[1]!, original);
    }
    return raw(...args);
  });
  const result = await transform({
    recycleBin: testRecycler(bin),
    probeRunner: async (file) => {
      const value = JSON.parse(await probeRunner(file)) as { format: { duration: string } };
      value.format.duration = "180";
      return JSON.stringify({
        ...value,
        chapters: Array.from({ length: 3 }, (_, i) => ({
          start_time: String(i * 60),
          end_time: String((i + 1) * 60),
          tags: { title: `Part ${i + 1}` },
        })),
      });
    },
  }).toM4B(edition, representation, { recycleSources: true });
  expect(result.status, result.reason ?? "").toBe("generated");
  expect(calls).toBe(2);
  expect(result.reconciliationRequired?.map((entry) => entry.path)).toEqual(files.slice(1));
  expect(await ctx.handle.db.selectFrom("recycle_items").selectAll().execute()).toHaveLength(1);
  expect(await repo.getRepresentation(representation)).toBeDefined();
  await expect(readFile(files[0]!)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readFile(files[1]!)).toEqual(original);
  expect(await readFile(files[2]!)).toEqual(original);
});

it("preserves the normal reviewed recycle positive with an actual receipt", async () => {
  const bin = new RecycleBin(ctx.handle.db, path.join(root, "recycle"));
  const result = await transform({ recycleBin: testRecycler(bin) }).toM4B(edition, representation, {
    recycleSources: true,
  });
  expect(result.status, result.reason ?? "").toBe("generated");
  expect(result.reconciliationRequired).toBeUndefined();
  expect(await repo.getRepresentation(representation)).toBeUndefined();
  const receipt = await ctx.handle.db
    .selectFrom("recycle_items")
    .selectAll()
    .executeTakeFirstOrThrow();
  expect(await readFile(receipt.recycle_path)).toEqual(original);
  await expect(readFile(source)).rejects.toMatchObject({ code: "ENOENT" });
});

it("preserves the committed generated result when source representation retirement fails", async () => {
  const db = ctx.handle.db;
  await sql`create trigger source_retirement_failure before delete on audiobook_representations
    when old.id = ${sql.lit(representation)}
    begin select raise(abort, 'private synthetic retirement failure'); end`.execute(db);
  let result: Awaited<ReturnType<AudiobookTransform["toM4B"]>> | undefined;
  let caught: unknown;
  try {
    result = await transform({
      recycleBin: testRecycler(new RecycleBin(db, path.join(root, "recycle"))),
    }).toM4B(edition, representation, { recycleSources: true });
  } catch (error) {
    caught = error;
  }
  const generated = await db
    .selectFrom("audiobook_representations as r")
    .innerJoin("audiobook_parts as p", "p.representation_id", "r.id")
    .innerJoin("file_assets as f", "f.id", "p.file_asset_id")
    .select(["r.id", "f.path"])
    .where("r.edition_identity_id", "=", edition)
    .where("r.source", "=", "generated")
    .execute();
  expect(generated).toHaveLength(1);
  expect(await readFile(generated[0]!.path)).toEqual(output);
  expect(await repo.getRepresentation(representation)).toBeDefined();
  const receipts = await db.selectFrom("recycle_items").selectAll().execute();
  expect(receipts).toHaveLength(1);
  expect(await readFile(receipts[0]!.recycle_path)).toEqual(original);
  await expect(readFile(source)).rejects.toMatchObject({ code: "ENOENT" });
  expect(caught).toBeUndefined();
  expect(result).toMatchObject({
    status: "generated",
    representationId: generated[0]!.id,
    file: generated[0]!.path,
  });
  expect(result?.reason).toMatch(/retirement.*reconciliation/i);
  expect(result?.reason).not.toMatch(/could not be recycled/i);
  expect(result?.reconciliationRequired).toHaveLength(1);
  expect(result?.reconciliationRequired?.[0]).toMatchObject({ path: source });
  expect(result?.reconciliationRequired?.[0]?.reason).toMatch(
    /already.*recycled|recycled.*retirement/i
  );
  expect(JSON.stringify(result)).not.toContain("private synthetic retirement failure");
});

it.each(["replacement", "same-byte replacement", "in-place bytes", "part mapping"] as const)(
  "rejects %s drift during generation before new journal admission",
  async (kind) => {
    const retained = path.join(root, "retained-A.mp3");
    const create = vi.spyOn(ImportExecutor.prototype, "createPlan");
    const execute = vi.spyOn(ImportExecutor.prototype, "execute");
    const result = await transform({
      ffmpeg: ffmpeg(async () => {
        if (kind === "replacement" || kind === "same-byte replacement") {
          await rename(source, retained);
          await writeFile(
            source,
            kind === "replacement" ? Buffer.from("replacement content") : original
          );
        } else if (kind === "in-place bytes") {
          const changed = Buffer.from(original);
          changed[0] = changed[0]! ^ 1;
          await writeFile(source, changed);
        } else {
          await ctx.handle.db
            .updateTable("audiobook_parts")
            .set({ file_asset_id: null })
            .where("representation_id", "=", representation)
            .execute();
        }
      }),
    }).toM4B(edition, representation);
    expect(result.status, result.reason ?? "").toBe("rejected");
    expect(result.reason).toMatch(/source/i);
    expect(create).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    expect(await repo.getRepresentation(representation)).toBeDefined();
    expect(
      await ctx.handle.db
        .selectFrom("audiobook_representations")
        .select("id")
        .where("source", "=", "generated")
        .execute()
    ).toEqual([]);
  }
);

it.each([
  "in-place bytes",
  "part mapping",
  "canonical consumer",
  "physical owner",
  "ownership substitution",
] as const)("retains sources and the generated artifact after late %s drift", async (kind) => {
  const bin = new RecycleBin(ctx.handle.db, path.join(root, "recycle"));
  const raw = bin.recycleFile.bind(bin);
  const file = (await repo.listParts(representation))[0]!.file_asset_id!;
  const changed = Buffer.from(original);
  changed[0] = changed[0]! ^ 1;
  let injected = false;
  vi.spyOn(bin, "recycleFile").mockImplementation(async (...args) => {
    if (kind === "in-place bytes") {
      const before = await lstat(source, { bigint: true });
      await writeFile(source, changed);
      expect((await lstat(source, { bigint: true })).ino).toBe(before.ino);
    } else if (kind === "part mapping") {
      const generated = await ctx.handle.db
        .selectFrom("audiobook_parts as p")
        .innerJoin("audiobook_representations as r", "r.id", "p.representation_id")
        .select("p.file_asset_id")
        .where("r.source", "=", "generated")
        .executeTakeFirstOrThrow();
      await ctx.handle.db
        .updateTable("audiobook_parts")
        .set({ file_asset_id: generated.file_asset_id })
        .where("representation_id", "=", representation)
        .execute();
    } else if (kind === "canonical consumer") {
      const other = await repo.createRepresentation({
        editionIdentityId: edition,
        kind: "single-file",
        source: "acquired",
      });
      await repo.addPart({
        representationId: other,
        part: 1,
        fileAssetId: file,
        status: "present",
      });
    } else if (kind === "ownership substitution") {
      await ctx.handle.db
        .updateTable("ownership_claims")
        .set({ id: "substituted-library-claim" })
        .where("owner_kind", "=", "library")
        .where("owner_ref", "=", file)
        .execute();
    } else {
      const claim = await ctx.handle.db
        .selectFrom("ownership_claims")
        .selectAll()
        .where("owner_kind", "=", "library")
        .where("owner_ref", "=", file)
        .executeTakeFirstOrThrow();
      await ctx.handle.db
        .insertInto("ownership_claims")
        .values({
          ...claim,
          id: "fixture-extra-owner",
          owner_kind: "torrent",
          owner_ref: "fixture-torrent",
        })
        .execute();
    }
    injected = true;
    return raw(...args);
  });
  const result = await transform({ recycleBin: testRecycler(bin) }).toM4B(edition, representation, {
    recycleSources: true,
  });
  expect(injected).toBe(true);
  expect(result.status).toBe("generated");
  expect(result.reconciliationRequired).toHaveLength(1);
  expect(result.reconciliationRequired?.[0]?.reason).toMatch(/source/i);
  expect(await readFile(source)).toEqual(kind === "in-place bytes" ? changed : original);
  expect(await readFile(result.file!)).toEqual(output);
  expect(await repo.getRepresentation(representation)).toBeDefined();
  expect(await ctx.handle.db.selectFrom("recycle_items").selectAll().execute()).toEqual([]);
});

it.each([false, true])(
  "permits shared registered source reads but not recycling (recycle: %s)",
  async (recycleSources) => {
    const part = (await repo.listParts(representation))[0]!;
    const other = await repo.createRepresentation({
      editionIdentityId: edition,
      kind: "single-file",
      source: "acquired",
    });
    await repo.addPart({
      representationId: other,
      part: 1,
      fileAssetId: part.file_asset_id!,
      status: "present",
    });
    const run = vi.fn(ffmpeg());
    const result = await transform({
      ffmpeg: run,
      recycleBin: testRecycler(new RecycleBin(ctx.handle.db, path.join(root, "recycle"))),
    }).toM4B(edition, representation, { recycleSources });
    expect(result.status, result.reason ?? "").toBe(recycleSources ? "rejected" : "generated");
    if (recycleSources) expect(run).not.toHaveBeenCalled();
    expect(await readFile(source)).toEqual(original);
    expect(await repo.getRepresentation(representation)).toBeDefined();
  }
);

it.each([false, true])(
  "does not require exclusive ownership for registered hardlink reads (recycle: %s)",
  async (recycleSources) => {
    await link(source, path.join(root, "another-hardlink.mp3"));
    const asset = (await repo.listParts(representation))[0]!.file_asset_id!;
    await ctx.handle.db
      .updateTable("file_assets")
      .set({ link_count: 2 })
      .where("id", "=", asset)
      .execute();
    const result = await transform({
      recycleBin: testRecycler(new RecycleBin(ctx.handle.db, path.join(root, "recycle"))),
    }).toM4B(edition, representation, { recycleSources });
    expect(result.status, result.reason ?? "").toBe(recycleSources ? "rejected" : "generated");
    expect(await readFile(source)).toEqual(original);
  }
);

it("refuses missing physical ownership instead of accepting a safe nothing-owned plan", async () => {
  const asset = (await repo.listParts(representation))[0]!.file_asset_id!;
  await ctx.handle.db.deleteFrom("ownership_claims").where("owner_ref", "=", asset).execute();
  const run = vi.fn(ffmpeg());
  const result = await transform({
    ffmpeg: run,
    recycleBin: testRecycler(new RecycleBin(ctx.handle.db, path.join(root, "recycle"))),
  }).toM4B(edition, representation, { recycleSources: true });
  expect(result.status).toBe("rejected");
  expect(run).not.toHaveBeenCalled();
  expect(await readFile(source)).toEqual(original);
});

it("bounds an oversized retained source set in SQL before asset hydration or generation", async () => {
  const db = ctx.handle.db;
  const fileAssetId = (await repo.listParts(representation))[0]!.file_asset_id!;
  const count = MAX_AUDIOBOOK_PART_COUNT + 2;
  await db.deleteFrom("audiobook_parts").where("representation_id", "=", representation).execute();
  await db
    .updateTable("audiobook_representations")
    .set({ part_count: count })
    .where("id", "=", representation)
    .execute();
  for (let offset = 0; offset < count; offset += 128) {
    await db
      .insertInto("audiobook_parts")
      .values(
        Array.from({ length: Math.min(128, count - offset) }, (_, index) => ({
          id: `bounded-part-${offset + index}`,
          representation_id: representation,
          disc_number: 1,
          part_number: offset + index + 1,
          file_asset_id: fileAssetId,
          title: null,
          duration_seconds: 60,
          status: "present" as const,
        }))
      )
      .execute();
  }
  const batches: number[] = [];
  let hydratedAssets = 0;
  const observed = db.withPlugin({
    transformQuery: ({ node }) => node,
    async transformResult({ result }) {
      if (
        result.rows.some((row) => Object.hasOwn(row, "fileAssetId") && Object.hasOwn(row, "part"))
      )
        batches.push(result.rows.length);
      hydratedAssets += result.rows.filter(
        (row) => Object.hasOwn(row, "available") && Object.hasOwn(row, "links")
      ).length;
      return result;
    },
  });
  const plans = await db.selectFrom("import_plans").selectAll().orderBy("id").execute();
  const run = vi.fn(ffmpeg());
  const result = await transform({ ffmpeg: run }, observed).toM4B(edition, representation);
  expect(result.status).toBe("rejected");
  expect(batches).toEqual([MAX_AUDIOBOOK_PART_COUNT + 1]);
  expect(hydratedAssets).toBe(0);
  expect(run).not.toHaveBeenCalled();
  expect(await db.selectFrom("import_plans").selectAll().orderBy("id").execute()).toEqual(plans);
  expect(await readFile(source)).toEqual(original);
});

it.each(["quality", "path"] as const)("bounds source %s in SQL before hydration", async (field) => {
  const oversized = "x".repeat(field === "path" ? 9000 : 2000);
  if (field === "quality") {
    await ctx.handle.db
      .updateTable("audiobook_representations")
      .set({ quality: oversized })
      .where("id", "=", representation)
      .execute();
  } else {
    const asset = (await repo.listParts(representation))[0]!.file_asset_id!;
    await ctx.handle.db
      .updateTable("file_assets")
      .set({ path: oversized })
      .where("id", "=", asset)
      .execute();
  }
  const observed = ctx.handle.db.withPlugin({
    transformQuery: ({ node }) => node,
    async transformResult({ result }) {
      for (const row of result.rows) expect(Object.values(row)).not.toContain(oversized);
      return result;
    },
  });
  const run = vi.fn(ffmpeg());
  const result = await transform({ ffmpeg: run }, observed).toM4B(edition, representation);
  expect(result.status).toBe("rejected");
  expect(run).not.toHaveBeenCalled();
  expect(await readFile(source)).toEqual(original);
});

it.each([false, true])(
  "retains originals without invoking a legacy recycler (fenced: %s)",
  async (fenced) => {
    const recycleFile = vi.fn(),
      recycleFileFenced = vi.fn();
    const recycler: Recycler = { recycleFile, ...(fenced ? { recycleFileFenced } : {}) };
    const result = await transform({ recycleBin: recycler }).toM4B(edition, representation, {
      recycleSources: true,
    });
    expect(result.status).toBe("generated");
    expect(result.reconciliationRequired).toHaveLength(1);
    expect(recycleFile).not.toHaveBeenCalled();
    expect(recycleFileFenced).not.toHaveBeenCalled();
    expect(await readFile(source)).toEqual(original);
  }
);

async function multiSource(count = 2) {
  generatedTitle = `Multi Work ${count}`;
  generatedAuthor = "Multi Author";
  const work = await repo.findOrCreateWork(
    await repo.findOrCreateAuthor({ name: "Multi Author" }),
    { title: `Multi Work ${count}` }
  );
  edition = await repo.createEdition({ workIdentityId: work, totalDurationSeconds: count * 60 });
  const inputs = Array.from({ length: count }, (_, i) => path.join(root, `part-${i + 1}.mp3`));
  for (const file of inputs) await writeFile(file, original);
  const result = await new AudiobookImport(ctx.handle.db, {
    libraryRoot: library,
    importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
    probeRunner: async (file) => {
      const value = JSON.parse(await probeRunner(file)) as { format: { tags: { track: string } } };
      value.format.tags.track = /part-(\d+)\.mp3$/.exec(file)![1]!;
      return JSON.stringify(value);
    },
    authorizeWrite: testWriteAuthorizer(),
    authorizeMutate: async () => mintTestCapability("DB_MUTATE", "test.multi-source"),
  }).importRepresentation(edition, {
    sourceFiles: inputs.map((file) => ({ path: file })),
    sidecarPolicy: { opf: false, desc: false },
  });
  expect(result.status, result.reason ?? "").toBe("imported");
  representation = result.representationId!;
  source = result.files[0]!;
  return result.files;
}

it.each([2, 4])(
  "uses linear keyed source proof work while recycling %i actual sources",
  async (count) => {
    const files = await multiSource(count);
    const identities = new Map<string, string>();
    for (const file of files) {
      const info = await lstat(file, { bigint: true });
      identities.set(`${info.dev}:${info.ino}`, file);
    }
    let activeSource: string | undefined;
    const sourceBatches: number[] = [],
      wrongSourceReads: string[] = [];
    let callbackHashOpens = 0;
    const observed = ctx.handle.db.withPlugin({
      transformQuery: ({ node }) => node,
      async transformResult({ result }) {
        if (
          activeSource &&
          result.rows.some((row) => Object.hasOwn(row, "fileAssetId") && Object.hasOwn(row, "part"))
        )
          sourceBatches.push(result.rows.length);
        return result;
      },
    });
    const open = fsp.open.bind(fsp);
    vi.spyOn(fsp, "open").mockImplementation(async (...args) => {
      const handle = await open(...args);
      if (activeSource) {
        const info = await handle.stat({ bigint: true });
        const originalPath = identities.get(`${info.dev}:${info.ino}`);
        if (originalPath) {
          callbackHashOpens++;
          if (originalPath !== activeSource) wrongSourceReads.push(originalPath);
        }
      }
      return handle;
    });
    const bin = new RecycleBin(observed, path.join(root, "recycle"));
    const raw = bin.recycleFile.bind(bin);
    let calls = 0;
    vi.spyOn(bin, "recycleFile").mockImplementation(async (...args) => {
      activeSource = args[1];
      calls++;
      try {
        return await raw(...args);
      } finally {
        activeSource = undefined;
      }
    });
    const result = await transform(
      {
        recycleBin: testRecycler(bin),
        probeRunner: async (file) => {
          const value = JSON.parse(await probeRunner(file)) as { format: { duration: string } };
          value.format.duration = String(count * 60);
          return JSON.stringify({
            ...value,
            chapters: Array.from({ length: count }, (_, i) => ({
              start_time: String(i * 60),
              end_time: String((i + 1) * 60),
              tags: { title: `Part ${i + 1}` },
            })),
          });
        },
      },
      observed
    ).toM4B(edition, representation, { recycleSources: true });
    expect(result.status, result.reason ?? "").toBe("generated");
    expect(result.reconciliationRequired).toBeUndefined();
    expect(calls).toBe(count);
    expect(sourceBatches.length).toBeGreaterThan(0);
    expect(Math.max(...sourceBatches)).toBe(1);
    expect(wrongSourceReads).toEqual([]);
    expect(callbackHashOpens).toBeGreaterThan(count);
    expect(callbackHashOpens).toBeLessThanOrEqual(16 * count);
  }
);

it.each([false, true])(
  "does not self-invalidate after the first real recycle (late second denial: %s)",
  async (denySecond) => {
    const files = await multiSource();
    const bin = new RecycleBin(ctx.handle.db, path.join(root, "recycle"));
    const raw = bin.recycleFile.bind(bin);
    let calls = 0;
    vi.spyOn(bin, "recycleFile").mockImplementation(async (...args) => {
      calls++;
      if (denySecond && calls === 2) {
        await rename(files[1]!, path.join(root, "retained-second-A.mp3"));
        await writeFile(files[1]!, original);
      }
      return raw(...args);
    });
    const result = await transform({
      recycleBin: testRecycler(bin),
      ffmpeg: ffmpeg(),
      probeRunner: async (file) => {
        const value = JSON.parse(await probeRunner(file)) as { format: { duration: string } };
        if (file.endsWith(".m4b")) value.format.duration = "120";
        return JSON.stringify({
          ...value,
          chapters: [
            { start_time: "0", end_time: "60", tags: { title: "Part 1" } },
            { start_time: "60", end_time: "120", tags: { title: "Part 2" } },
          ],
        });
      },
    }).toM4B(edition, representation, { recycleSources: true });
    expect(result.status, result.reason ?? "").toBe("generated");
    expect(calls).toBe(2);
    const receipts = await ctx.handle.db.selectFrom("recycle_items").selectAll().execute();
    expect(receipts).toHaveLength(denySecond ? 1 : 2);
    if (denySecond) {
      expect(result.reconciliationRequired).toHaveLength(1);
      expect(await repo.getRepresentation(representation)).toBeDefined();
      expect(await readFile(files[1]!)).toEqual(original);
    } else {
      expect(result.reconciliationRequired).toBeUndefined();
      expect(await repo.getRepresentation(representation)).toBeUndefined();
    }
    await expect(readFile(files[0]!)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(result.file!)).toEqual(output);
  }
);
