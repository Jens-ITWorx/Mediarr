import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { sql, type Db } from "@mediarr/database";
import { mintTestCapability } from "@mediarr/effects/testing";
import { ImportExecutor, RecycleBin } from "@mediarr/storage";
import * as fsops from "../../storage/src/fsops.js";
import { testRecycler, testWriteAuthorizer } from "@mediarr/storage/testing";
import { AudiobookImport } from "./pipeline.js";
import { AudiobookRepository } from "./repository.js";
import { AudiobookTransform, captureAudiobookRetainedSourceReview } from "./transform.js";
import { fulfillAudiobookImport } from "./fulfillment.js";
import {
  listAudiobookImportFulfillments,
  parseGeneratedFulfillment,
  fulfillGeneratedAudiobook,
  assertGeneratedAudiobookCompletion,
  type GeneratedAudiobookCompletion,
} from "./generated-fulfillment.js";
import { assertAudiobookChapterMetadataWritable } from "./chapter-metadata.js";
import { hasLegacyPendingAudiobookImport } from "@mediarr/domain";

let ctx: TestDbContext, parent: string, root: string, library: string;
let edition: string, representation: string, source: string;
const output = Buffer.from("synthetic generated M4B, not native/decoded proof\n");
const authorize = async () => mintTestCapability("DB_MUTATE", "test.generated-fulfillment");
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
              title: "Generated Work",
              album: "Generated Work",
              artist: "Generated Author",
              album_artist: "Generated Author",
            }
          : {}),
      },
    },
    streams: [{ codec_type: "audio", codec_name: file.endsWith(".m4b") ? "aac" : "mp3" }],
    chapters: [],
  });
const generator = vi.fn(async (args: string[]) => {
  if (args.includes("-version")) return { code: 0, stdout: "ffmpeg version fixture", stderr: "" };
  if (args.includes("-xerror")) {
    expect(args.slice(-3)).toEqual(["-f", "null", "-"]);
    expect(await readFile(args[args.indexOf("-i") + 1]!)).toEqual(output);
    return { code: 0, stdout: "", stderr: "" };
  }
  await writeFile(args.at(-1)!, output);
  return { code: 0, stdout: "", stderr: "" };
});
type TransformOptions = ConstructorParameters<typeof AudiobookTransform>[1];
const transform = (options: Partial<TransformOptions> = {}) =>
  new AudiobookTransform(ctx.handle.db, {
    libraryRoot: library,
    importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
    ffmpeg: generator,
    probeRunner,
    authorizeWrite: testWriteAuthorizer(),
    // This explicit DB grant becomes part of the new transform contract.
    ...{ authorizeMutate: authorize },
    recycleBin: testRecycler(new RecycleBin(ctx.handle.db, path.join(root, "recycle"))),
    ...options,
  });
beforeEach(async () => {
  ctx = await createSqliteTestDb();
  parent = await realpath(tmpdir());
  root = await mkdtemp(path.join(parent, "mediarr-generated-proof-"));
  library = path.join(root, "library");
  await mkdir(library);
  const repo = new AudiobookRepository(ctx.handle.db);
  const work = await repo.findOrCreateWork(
    await repo.findOrCreateAuthor({ name: "Generated Author" }),
    { title: "Generated Work" }
  );
  edition = await repo.createEdition({ workIdentityId: work, totalDurationSeconds: 60 });
  const incoming = path.join(root, "incoming.mp3");
  await writeFile(incoming, "disposable original audio\n");
  const imported = await new AudiobookImport(ctx.handle.db, {
    libraryRoot: library,
    importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
    probeRunner,
    authorizeWrite: testWriteAuthorizer(),
    authorizeMutate: authorize,
  }).importRepresentation(edition, {
    sourceFiles: [{ path: incoming }],
    sidecarPolicy: { opf: false, desc: false },
  });
  expect(imported.status, imported.reason ?? "").toBe("imported");
  representation = imported.representationId!;
  source = imported.files[0]!;
  generator.mockClear();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await ctx.cleanup();
  if (
    !path.isAbsolute(root) ||
    path.dirname(root) !== parent ||
    !path.basename(root).startsWith("mediarr-generated-proof-") ||
    (await lstat(root)).isSymbolicLink() ||
    (await realpath(root)) !== root
  )
    throw new Error("Unsafe generated fixture cleanup");
  await rm(root, { recursive: true, force: true });
});

it("generates into a selected subroot while retaining the separately contained original", async () => {
  const destination = path.join(library, "Desired");
  await mkdir(destination);
  const beforeEdition = await ctx.handle.db
    .selectFrom("audiobook_editions")
    .selectAll()
    .where("identity_id", "=", edition)
    .executeTakeFirstOrThrow();
  const beforeRepresentation = await ctx.handle.db
    .selectFrom("audiobook_representations")
    .selectAll()
    .where("id", "=", representation)
    .executeTakeFirstOrThrow();
  const beforeSource = await lstat(source, { bigint: true });
  const result = await transform({
    libraryRoot: destination,
    ...{ sourceLibraryRoot: library },
  }).toM4B(edition, representation, { recycleSources: false });
  expect(result.status, result.reason ?? "").toBe("generated");
  expect(path.relative(destination, result.file!).startsWith("..")).toBe(false);
  expect(await readFile(result.file!)).toEqual(output);
  expect(await readFile(source)).toEqual(Buffer.from("disposable original audio\n"));
  const afterSource = await lstat(source, { bigint: true });
  expect([afterSource.dev, afterSource.ino, afterSource.size, afterSource.mtimeNs]).toEqual([
    beforeSource.dev,
    beforeSource.ino,
    beforeSource.size,
    beforeSource.mtimeNs,
  ]);
  expect(
    await ctx.handle.db
      .selectFrom("audiobook_editions")
      .selectAll()
      .where("identity_id", "=", edition)
      .executeTakeFirstOrThrow()
  ).toEqual(beforeEdition);
  expect(
    await ctx.handle.db
      .selectFrom("audiobook_representations")
      .selectAll()
      .where("id", "=", representation)
      .executeTakeFirstOrThrow()
  ).toEqual(beforeRepresentation);
  expect(await ctx.handle.db.selectFrom("recycle_items").selectAll().execute()).toEqual([]);
  const intent = await ctx.handle.db
    .selectFrom("audiobook_import_fulfillments")
    .select("payload")
    .where("representation_id", "=", result.representationId)
    .executeTakeFirstOrThrow();
  expect(parseGeneratedFulfillment(intent.payload).bindingVersion).toBe(2);
  expect(parseGeneratedFulfillment(intent.payload).libraryRoot).toBe(path.resolve(destination));
});

it("never grants source recycling through an alternate retained-source namespace", async () => {
  const destination = path.join(library, "Desired");
  await mkdir(destination);
  const result = await transform({
    libraryRoot: destination,
    ...{ sourceLibraryRoot: library },
  }).toM4B(edition, representation, { recycleSources: true });
  expect(result.status).toBe("rejected");
  expect(generator).not.toHaveBeenCalled();
  expect(await readFile(source)).toEqual(Buffer.from("disposable original audio\n"));
  expect(await ctx.handle.db.selectFrom("recycle_items").selectAll().execute()).toEqual([]);
});

it("binds a retained-source review to exact stable bytes before generation", async () => {
  const first = await captureAudiobookRetainedSourceReview(
    ctx.handle.db,
    edition,
    representation,
    library,
    async () => {}
  );
  const second = await captureAudiobookRetainedSourceReview(
    ctx.handle.db,
    edition,
    representation,
    library,
    async () => {}
  );
  expect(first.revision).toMatch(/^[a-f0-9]{64}$/);
  expect(first.revision).toBe(second.revision);
  const rejected = await transform().toM4B(edition, representation, {
    recycleSources: false,
    expectedSourceRevision: "0".repeat(64),
  });
  expect(rejected.status).toBe("rejected");
  expect(generator).not.toHaveBeenCalled();
  const result = await transform().toM4B(edition, representation, {
    recycleSources: false,
    expectedSourceRevision: first.revision,
  });
  expect(result.status, result.reason ?? "").toBe("generated");
  await first.assertCurrent(ctx.handle.db);
});

it.each([
  {
    version: 1 as const,
    target: { version: 1 as const, tier: "lossless" as const, codec: "flac" },
  },
  {
    version: 1 as const,
    target: { version: 1 as const, tier: "lossy" as const, codec: "aac" },
    sizeBytes: { max: output.length - 1 },
  },
  {
    version: 1 as const,
    target: { version: 1 as const, tier: "lossy" as const, codec: "aac" },
    sizeBytes: { min: output.length + 1 },
  },
])(
  "retains originals without admitting an output outside its desired Audio policy %#",
  async (audioPolicy) => {
    const before = await ctx.handle.db
      .selectFrom("audiobook_import_fulfillments")
      .selectAll()
      .execute();
    const result = await transform({ ...{ audioPolicy } }).toM4B(edition, representation, {
      recycleSources: false,
    });
    expect(["rejected", "validation-failed"]).toContain(result.status);
    expect(
      await ctx.handle.db.selectFrom("audiobook_import_fulfillments").selectAll().execute()
    ).toEqual(before);
    expect(await readFile(source)).toEqual(Buffer.from("disposable original audio\n"));
  }
);

it("retains an admitted generated continuation after real placement and registration failure", async () => {
  await sql`create trigger fail_generated before insert on audiobook_representations
    when new.source = 'generated' begin select raise(abort, 'private fixture failure'); end`.execute(
    ctx.handle.db
  );
  const result = await transform().toM4B(edition, representation, { recycleSources: true });
  const journals = await ctx.handle.db
    .selectFrom("import_plans")
    .selectAll()
    .where("status", "=", "completed")
    .execute();
  expect(journals, JSON.stringify(result)).toHaveLength(2);
  const placed = journals.find((j) => JSON.parse(j.plan).files[0].targetPath.endsWith(".m4b"))!;
  expect(await readFile(JSON.parse(placed.plan).files[0].targetPath)).toEqual(output);
  expect(result?.status).toBe("review");
  const intent = await ctx.handle.db
    .selectFrom("audiobook_import_fulfillments")
    .selectAll()
    .where("plan_id", "=", placed.id)
    .executeTakeFirst();
  expect(intent?.status).toBe("pending");
  await sql`drop trigger fail_generated`.execute(ctx.handle.db);
  const execute = vi.spyOn(ImportExecutor.prototype, "execute");
  generator.mockClear();
  const recovered = await fulfillAudiobookImport(
    ctx.handle.db,
    placed.id,
    edition,
    library,
    authorize
  );
  expect(execute).not.toHaveBeenCalled();
  expect(generator).not.toHaveBeenCalled();
  expect(
    (await new AudiobookRepository(ctx.handle.db).getRepresentation(recovered.representationId))
      ?.source
  ).toBe("generated");
  expect(await readFile(source)).toEqual(Buffer.from("disposable original audio\n"));
  expect(await ctx.handle.db.selectFrom("recycle_items").selectAll().execute()).toEqual([]);
});

it("attaches generated output without requiring a historical source path to remain present", async () => {
  const f = await pendingGenerated();
  const kept = path.join(root, "original-kept-outside-library.mp3");
  await rename(source, kept);
  const execute = vi.spyOn(ImportExecutor.prototype, "execute");
  const recycle = vi.spyOn(RecycleBin.prototype, "recycleFile");
  generator.mockClear();
  const result = await fulfillAudiobookImport(
    ctx.handle.db,
    f.intent.plan_id,
    edition,
    library,
    authorize
  );
  expect(result.purpose).toBe("generated-m4b");
  expect(await readFile(kept)).toEqual(Buffer.from("disposable original audio\n"));
  await expect(readFile(source)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readFile(f.result.file!)).toEqual(output);
  expect(execute).not.toHaveBeenCalled();
  expect(recycle).not.toHaveBeenCalled();
  expect(generator).not.toHaveBeenCalled();
  expect(
    (await listAudiobookImportFulfillments(ctx.handle.db, edition, library)).fulfillments.find(
      (row) => row.planId === f.intent.plan_id
    )?.generation?.sourceRepresentation
  ).toBe("present");
});

it("serializes simultaneous generated recoverers into one exact metadata attachment", async () => {
  const f = await pendingGenerated();
  const execute = vi.spyOn(ImportExecutor.prototype, "execute");
  generator.mockClear();
  const recovered = await Promise.all(
    [1, 2].map(() =>
      fulfillAudiobookImport(ctx.handle.db, f.intent.plan_id, edition, library, authorize)
    )
  );
  expect(recovered[0]).toEqual(recovered[1]);
  expect(
    await ctx.handle.db
      .selectFrom("audiobook_representations")
      .select("id")
      .where("source", "=", "generated")
      .execute()
  ).toHaveLength(1);
  expect(
    await ctx.handle.db
      .selectFrom("file_assets")
      .select("id")
      .where("path", "=", f.result.file!)
      .execute()
  ).toHaveLength(1);
  expect(
    await ctx.handle.db
      .selectFrom("ownership_claims")
      .select("id")
      .where("path", "=", f.result.file!)
      .where("owner_kind", "=", "library")
      .where("active", "=", 1)
      .execute()
  ).toHaveLength(1);
  expect(execute).not.toHaveBeenCalled();
  expect(generator).not.toHaveBeenCalled();
});

it.each([false, true])(
  "retains originals if the generated output is replaced in the final native callback (same bytes: %s)",
  async (sameBytes) => {
    let insideNative = false,
      nativeGrants = 0,
      swapped = false;
    const kept = path.join(root, "reviewed-generated-output.m4b");
    const bin = new RecycleBin(
      ctx.handle.db,
      path.join(root, "recycle"),
      14,
      async (from, to, options) =>
        fsops.verifiedMove(from, to, {
          ...options,
          beforeRename: async () => {
            expect(options?.anchorParents).toBe(true);
            insideNative = true;
            try {
              await options?.beforeRename?.();
            } finally {
              insideNative = false;
            }
          },
        })
    );
    const grant = async (trx?: Db) => {
      const capability = await authorize();
      if (insideNative && ++nativeGrants === 4) {
        expect(trx?.isTransaction).toBe(true);
        const target = await trx!
          .selectFrom("audiobook_parts as p")
          .innerJoin("audiobook_representations as r", "r.id", "p.representation_id")
          .innerJoin("file_assets as a", "a.id", "p.file_asset_id")
          .select("a.path")
          .where("r.source", "=", "generated")
          .where("r.edition_identity_id", "=", edition)
          .executeTakeFirstOrThrow();
        expect(path.relative(library, target.path).startsWith("..")).toBe(false);
        await rename(target.path, kept);
        await writeFile(
          target.path,
          sameBytes ? output : Buffer.from("different generated output object\n")
        );
        swapped = true;
      }
      return capability;
    };
    const result = await transform({ recycleBin: testRecycler(bin), authorizeMutate: grant }).toM4B(
      edition,
      representation,
      { recycleSources: true }
    );
    expect(swapped).toBe(true);
    expect(nativeGrants).toBe(4);
    expect(result.status, result.reason ?? "").toBe("generated");
    expect(
      await lstat(source).then(
        () => true,
        () => false
      )
    ).toBe(true);
    expect(await readFile(source)).toEqual(Buffer.from("disposable original audio\n"));
    expect(await readFile(kept)).toEqual(output);
    expect(
      await new AudiobookRepository(ctx.handle.db).getRepresentation(representation)
    ).toBeDefined();
    expect(result.reconciliationRequired).toHaveLength(1);
    expect(await ctx.handle.db.selectFrom("recycle_items").selectAll().execute()).toEqual([]);
  }
);

it("holds an original duration fill until the pending generated authority has been attached", async () => {
  await ctx.handle.db
    .updateTable("audiobook_editions")
    .set({ total_duration_seconds: null })
    .where("identity_id", "=", edition)
    .execute();
  const f = await pendingGenerated();
  const incoming = path.join(root, "duration-fill.flac");
  await writeFile(incoming, "disposable original without chapters\n");
  const imported = await new AudiobookImport(ctx.handle.db, {
    libraryRoot: library,
    importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
    authorizeWrite: testWriteAuthorizer(),
    authorizeMutate: authorize,
    probeRunner: async () =>
      JSON.stringify({
        format: { format_name: "flac", duration: "60", tags: { track: "1", disc: "1" } },
        streams: [{ codec_type: "audio", codec_name: "flac" }],
        chapters: [],
      }),
  }).importRepresentation(edition, {
    sourceFiles: [{ path: incoming }],
    sidecarPolicy: { opf: false, desc: false },
  });
  expect(imported.status, imported.reason ?? "").toBe("review");
  expect(
    (await new AudiobookRepository(ctx.handle.db).getEditionRow(edition))?.total_duration_seconds
  ).toBeNull();
  await fulfillAudiobookImport(ctx.handle.db, f.intent.plan_id, edition, library, authorize);
  await fulfillAudiobookImport(
    ctx.handle.db,
    imported.fulfillmentPlanId!,
    edition,
    library,
    authorize
  );
  expect(
    (await new AudiobookRepository(ctx.handle.db).getEditionRow(edition))?.total_duration_seconds
  ).toBe(60);
  expect(await readFile(imported.files[0]!)).toEqual(
    Buffer.from("disposable original without chapters\n")
  );
});

it.each(["intent", "journal", "catalog", "part", "ownership"] as const)(
  "checks an issued completion read-only without rehashing and refuses %s drift",
  async (drift) => {
    const f = await pendingGenerated();
    let completion: GeneratedAudiobookCompletion | undefined;
    const result = await fulfillGeneratedAudiobook(
      ctx.handle.db,
      f.intent.plan_id,
      edition,
      library,
      authorize,
      (value) => {
        completion = value;
      }
    );
    expect(completion).toBeDefined();
    const readsOnly = ctx.handle.db.withPlugin({
      transformQuery: ({ node }) => {
        expect(node.kind).toBe("SelectQueryNode");
        return node;
      },
      transformResult: async ({ result }) => result,
    });
    const rehash = vi.spyOn(fsops, "sourceContentSnapshot");
    await assertGeneratedAudiobookCompletion(readsOnly, completion!);
    expect(rehash).not.toHaveBeenCalled();
    await expect(
      assertGeneratedAudiobookCompletion(readsOnly, {} as GeneratedAudiobookCompletion)
    ).rejects.toThrow();
    if (drift === "intent")
      await ctx.handle.db
        .updateTable("audiobook_import_fulfillments")
        .set({ completed_at: "2001-01-01T00:00:00.000Z" })
        .where("plan_id", "=", f.intent.plan_id)
        .execute();
    else if (drift === "journal")
      await ctx.handle.db
        .updateTable("import_plans")
        .set({ status: "failed" })
        .where("id", "=", f.intent.plan_id)
        .execute();
    else if (drift === "catalog")
      await ctx.handle.db
        .updateTable("audiobook_representations")
        .set({ source: "acquired" })
        .where("id", "=", result.representationId)
        .execute();
    else if (drift === "part")
      await ctx.handle.db
        .updateTable("audiobook_parts")
        .set({ title: "Changed generated part" })
        .where("representation_id", "=", result.representationId)
        .execute();
    else
      await ctx.handle.db
        .updateTable("ownership_claims")
        .set({ active: 0 })
        .where("path", "=", f.result.file!)
        .where("owner_kind", "=", "library")
        .execute();
    const snapshot = async () => ({
      intents: await ctx.handle.db
        .selectFrom("audiobook_import_fulfillments")
        .selectAll()
        .orderBy("plan_id")
        .execute(),
      plans: await ctx.handle.db.selectFrom("import_plans").selectAll().orderBy("id").execute(),
      reps: await ctx.handle.db
        .selectFrom("audiobook_representations")
        .selectAll()
        .orderBy("id")
        .execute(),
      parts: await ctx.handle.db.selectFrom("audiobook_parts").selectAll().orderBy("id").execute(),
      claims: await ctx.handle.db
        .selectFrom("ownership_claims")
        .selectAll()
        .orderBy("id")
        .execute(),
    });
    const before = await snapshot();
    await expect(assertGeneratedAudiobookCompletion(readsOnly, completion!)).rejects.toThrow();
    expect(await snapshot()).toEqual(before);
    expect(rehash).not.toHaveBeenCalled();
    expect(await readFile(source)).toEqual(Buffer.from("disposable original audio\n"));
  }
);

async function pendingGenerated(targetLibrary = library) {
  await mkdir(targetLibrary, { recursive: true });
  await sql`create trigger fail_generated before insert on audiobook_representations
    when new.source = 'generated' begin select raise(abort, 'private fixture failure'); end`.execute(
    ctx.handle.db
  );
  const result = await transform({ libraryRoot: targetLibrary }).toM4B(edition, representation, {
    recycleSources: true,
  });
  expect(result.status, result.reason ?? "").toBe("review");
  expect(result.fulfillmentPlanId).toBeTruthy();
  const intent = await ctx.handle.db
    .selectFrom("audiobook_import_fulfillments")
    .selectAll()
    .where("plan_id", "=", result.fulfillmentPlanId!)
    .executeTakeFirstOrThrow();
  expect(intent.status).toBe("pending");
  expect(await readFile(result.file!)).toEqual(output);
  await sql`drop trigger fail_generated`.execute(ctx.handle.db);
  return { result, intent, payload: parseGeneratedFulfillment(intent.payload) };
}

it("requires an explicit DB grant before generation, journal admission or source effects", async () => {
  const execute = vi.spyOn(ImportExecutor.prototype, "execute");
  const before = await ctx.handle.db.selectFrom("import_plans").selectAll().execute();
  const result = await transform({ authorizeMutate: async () => null }).toM4B(
    edition,
    representation
  );
  expect(result.status).toBe("rejected");
  expect(generator).not.toHaveBeenCalled();
  expect(execute).not.toHaveBeenCalled();
  expect(await ctx.handle.db.selectFrom("import_plans").selectAll().execute()).toEqual(before);
  expect(await readFile(source)).toEqual(Buffer.from("disposable original audio\n"));
});

it("rolls back journal, operations and intent together when admission is denied", async () => {
  const before = await ctx.handle.db.selectFrom("import_plans").selectAll().execute();
  const ops = await ctx.handle.db.selectFrom("file_operations").selectAll().execute();
  await sql`create trigger deny_generated_intent before insert on audiobook_import_fulfillments
    when json_extract(new.payload, '$.purpose') = 'generated-m4b'
    begin select raise(abort, 'private admission failure'); end`.execute(ctx.handle.db);
  await expect(transform().toM4B(edition, representation)).rejects.toThrow();
  expect(await ctx.handle.db.selectFrom("import_plans").selectAll().execute()).toEqual(before);
  expect(await ctx.handle.db.selectFrom("file_operations").selectAll().execute()).toEqual(ops);
  expect(
    await ctx.handle.db.selectFrom("audiobook_import_fulfillments").selectAll().execute()
  ).toHaveLength(1);
  expect(await readFile(source)).toEqual(Buffer.from("disposable original audio\n"));
});

it("recovers on a fresh service without generation/movement/recycling and replays exactly once", async () => {
  const f = await pendingGenerated();
  expect(f.payload).toMatchObject({ purpose: "generated-m4b", bindingVersion: 2, chapters: [] });
  const planBefore = await ctx.handle.db
    .selectFrom("import_plans")
    .selectAll()
    .where("id", "=", f.intent.plan_id)
    .executeTakeFirstOrThrow();
  const sourceBefore = await lstat(source, { bigint: true });
  const outputBefore = await lstat(f.result.file!, { bigint: true });
  const execute = vi.spyOn(ImportExecutor.prototype, "execute");
  const recycle = vi.spyOn(RecycleBin.prototype, "recycleFile");
  generator.mockClear();
  const first = await fulfillAudiobookImport(
    ctx.handle.db,
    f.intent.plan_id,
    edition,
    library,
    authorize
  );
  const second = await fulfillAudiobookImport(
    ctx.handle.db,
    f.intent.plan_id,
    edition,
    library,
    authorize
  );
  expect(first).toEqual(second);
  expect(Object.keys(first).sort()).toEqual([
    "chapterCount",
    "files",
    "purpose",
    "representationId",
  ]);
  expect(first.purpose).toBe("generated-m4b");
  expect(execute).not.toHaveBeenCalled();
  expect(recycle).not.toHaveBeenCalled();
  expect(generator).not.toHaveBeenCalled();
  expect(
    await ctx.handle.db
      .selectFrom("audiobook_representations")
      .select("id")
      .where("source", "=", "generated")
      .execute()
  ).toHaveLength(1);
  expect(
    await ctx.handle.db
      .selectFrom("file_assets")
      .select("id")
      .where("path", "=", f.result.file!)
      .execute()
  ).toHaveLength(1);
  expect(
    (
      await ctx.handle.db
        .selectFrom("audiobook_import_fulfillments")
        .selectAll()
        .where("plan_id", "=", f.intent.plan_id)
        .executeTakeFirstOrThrow()
    ).payload
  ).toBe(f.intent.payload);
  expect(
    await ctx.handle.db
      .selectFrom("import_plans")
      .selectAll()
      .where("id", "=", f.intent.plan_id)
      .executeTakeFirst()
  ).toEqual(planBefore);
  expect(await lstat(source, { bigint: true })).toMatchObject({
    dev: sourceBefore.dev,
    ino: sourceBefore.ino,
  });
  expect(await lstat(f.result.file!, { bigint: true })).toMatchObject({
    dev: outputBefore.dev,
    ino: outputBefore.ino,
  });
  expect(await readFile(source)).toEqual(Buffer.from("disposable original audio\n"));
});

it.each(["chapters", "series"] as const)(
  "rolls back final metadata linkage after late %s authority drift",
  async (kind) => {
    const f = await pendingGenerated();
    let changed = false;
    const grant = async (trx?: Db) => {
      if (
        trx &&
        (
          await trx
            .selectFrom("audiobook_import_fulfillments")
            .select("status")
            .where("plan_id", "=", f.intent.plan_id)
            .executeTakeFirst()
        )?.status === "completed"
      ) {
        changed = true;
        if (kind === "chapters")
          await new AudiobookRepository(trx).setChapters(edition, [
            {
              idx: 0,
              title: "Late chapter",
              startSeconds: 0,
              endSeconds: 60,
              source: "manual",
              locked: true,
              provenance: "test",
            },
          ]);
        else
          await trx
            .updateTable("works")
            .set({ series_name: "Late Series" })
            .where(
              "identity_id",
              "=",
              (await new AudiobookRepository(trx).getEditionRow(edition))!.work_identity_id
            )
            .execute();
      }
      return authorize();
    };
    await expect(
      fulfillAudiobookImport(ctx.handle.db, f.intent.plan_id, edition, library, grant)
    ).rejects.toThrow();
    expect(changed).toBe(true);
    expect(
      (
        await ctx.handle.db
          .selectFrom("audiobook_import_fulfillments")
          .select("status")
          .where("plan_id", "=", f.intent.plan_id)
          .executeTakeFirst()
      )?.status
    ).toBe("pending");
    expect(
      await ctx.handle.db
        .selectFrom("audiobook_representations")
        .select("id")
        .where("source", "=", "generated")
        .execute()
    ).toEqual([]);
    expect(
      await ctx.handle.db
        .selectFrom("file_assets")
        .select("id")
        .where("path", "=", f.result.file!)
        .execute()
    ).toEqual([]);
    expect(await readFile(f.result.file!)).toEqual(output);
    expect(await readFile(source)).toEqual(Buffer.from("disposable original audio\n"));
  }
);

it.each([false, true])(
  "rejects a same-byte different output object at final grant (completed replay: %s)",
  async (completed) => {
    const f = await pendingGenerated();
    if (completed)
      await fulfillAudiobookImport(ctx.handle.db, f.intent.plan_id, edition, library, authorize);
    const before = await ctx.handle.db
      .selectFrom("audiobook_import_fulfillments")
      .selectAll()
      .where("plan_id", "=", f.intent.plan_id)
      .executeTakeFirstOrThrow();
    const repsBefore = await ctx.handle.db
      .selectFrom("audiobook_representations")
      .selectAll()
      .execute();
    const backup = path.join(root, "retained-output.m4b");
    let swapped = false;
    const grant = async (trx?: Db) => {
      // Completed replay starts complete; its first transaction grant is still after receipt/byte proof.
      if (
        !swapped &&
        trx &&
        (
          await trx
            .selectFrom("audiobook_import_fulfillments")
            .select("status")
            .where("plan_id", "=", f.intent.plan_id)
            .executeTakeFirst()
        )?.status === "completed"
      ) {
        expect(path.relative(root, backup).startsWith("..")).toBe(false);
        expect(path.relative(library, f.result.file!).startsWith("..")).toBe(false);
        await rename(f.result.file!, backup);
        await writeFile(f.result.file!, output);
        swapped = true;
      }
      return authorize();
    };
    await expect(
      fulfillAudiobookImport(ctx.handle.db, f.intent.plan_id, edition, library, grant)
    ).rejects.toThrow();
    expect(swapped).toBe(true);
    expect(
      await ctx.handle.db
        .selectFrom("audiobook_import_fulfillments")
        .selectAll()
        .where("plan_id", "=", f.intent.plan_id)
        .executeTakeFirst()
    ).toEqual(before);
    expect(
      await ctx.handle.db.selectFrom("audiobook_representations").selectAll().execute()
    ).toEqual(repsBefore);
    expect(await readFile(backup)).toEqual(output);
    expect(await readFile(source)).toEqual(Buffer.from("disposable original audio\n"));
  }
);

it("holds chapter editing for pending generated authority but not the completed original import", async () => {
  await expect(
    assertAudiobookChapterMetadataWritable(ctx.handle.db, edition)
  ).resolves.toBeUndefined();
  const f = await pendingGenerated();
  await expect(assertAudiobookChapterMetadataWritable(ctx.handle.db, edition)).rejects.toThrow(
    /recover|generated/i
  );
  await fulfillAudiobookImport(ctx.handle.db, f.intent.plan_id, edition, library, authorize);
  await expect(
    assertAudiobookChapterMetadataWritable(ctx.handle.db, edition)
  ).resolves.toBeUndefined();
});

it("lists bounded generated summaries and fixed review-only warning reasons without filesystem effects", async () => {
  const f = await pendingGenerated();
  const execute = vi.spyOn(ImportExecutor.prototype, "execute");
  const recycle = vi.spyOn(RecycleBin.prototype, "recycleFile");
  generator.mockClear();
  const listed = await listAudiobookImportFulfillments(ctx.handle.db, edition, library);
  expect(listed.reviewOnlyRecords).toEqual([]);
  const row = listed.fulfillments.find((r) => r.planId === f.intent.plan_id)!;
  expect(row.purpose).toBe("generated-m4b");
  expect(row.generation).toEqual({
    sourceRepresentationId: representation,
    sourceRepresentation: "present",
    sourcePolicy: "recycle",
    sourceCount: 1,
    notRecordedCount: 1,
    plannedCount: 0,
    recycledCount: 0,
    restoredCount: 0,
    purgedCount: 0,
    uncertainCount: 0,
    revision: expect.stringMatching(/^[a-f0-9]{64}$/),
  });
  expect(Object.keys(row.generation!)).toHaveLength(11);
  const bad = { ...f.payload, purpose: "unknown-purpose" };
  await ctx.handle.db
    .updateTable("audiobook_import_fulfillments")
    .set({ payload: JSON.stringify(bad) })
    .where("plan_id", "=", f.intent.plan_id)
    .execute();
  expect(
    (await listAudiobookImportFulfillments(ctx.handle.db, edition, library)).reviewOnlyRecords
  ).toEqual([{ planId: f.intent.plan_id, reason: "unsupported-purpose" }]);
  await ctx.handle.db
    .updateTable("audiobook_import_fulfillments")
    .set({ payload: "{" })
    .where("plan_id", "=", f.intent.plan_id)
    .execute();
  expect(
    (await listAudiobookImportFulfillments(ctx.handle.db, edition, library)).reviewOnlyRecords
  ).toEqual([{ planId: f.intent.plan_id, reason: "unavailable-evidence" }]);
  await ctx.handle.db
    .updateTable("audiobook_import_fulfillments")
    .set({ payload: " ".repeat(262145) })
    .where("plan_id", "=", f.intent.plan_id)
    .execute();
  expect(
    (await listAudiobookImportFulfillments(ctx.handle.db, edition, library)).reviewOnlyRecords
  ).toEqual([{ planId: f.intent.plan_id, reason: "evidence-budget-exceeded" }]);
  expect(execute).not.toHaveBeenCalled();
  expect(recycle).not.toHaveBeenCalled();
  expect(generator).not.toHaveBeenCalled();
});

it("allows an approved historical registered subroot while preserving its stored recipe", async () => {
  const f = await pendingGenerated();
  const registeredRoot = path.dirname(f.payload.parts[0]!.target);
  await ctx.handle.db
    .updateTable("audiobook_import_fulfillments")
    .set({ payload: JSON.stringify({ ...f.payload, libraryRoot: registeredRoot }) })
    .where("plan_id", "=", f.intent.plan_id)
    .execute();
  const approveRoot = vi.fn(async (candidate: string) => candidate === registeredRoot);

  const listed = await listAudiobookImportFulfillments(
    ctx.handle.db,
    edition,
    library,
    approveRoot
  );

  expect(approveRoot).toHaveBeenCalledWith(registeredRoot);
  expect(listed.reviewOnlyRecords).not.toContainEqual({
    planId: f.intent.plan_id,
    reason: "unavailable-evidence",
  });
  expect(listed.fulfillments).toContainEqual(
    expect.objectContaining({ planId: f.intent.plan_id, purpose: "generated-m4b" })
  );
});

it.each([
  ["denies an unapproved registered subroot", async () => false],
  ["denies the configured default root unless explicitly approved", async () => false],
  ["denies callback results other than exact true", async () => "true" as unknown as boolean],
  [
    "turns callback exceptions into review-only evidence",
    async () => Promise.reject(new Error("offline")),
  ],
])("%s", async (_name, decision) => {
  const f = await pendingGenerated();
  const approveRoot = vi.fn(decision);
  const listed = await listAudiobookImportFulfillments(
    ctx.handle.db,
    edition,
    library,
    approveRoot
  );
  expect(approveRoot).toHaveBeenCalledWith(library);
  expect(listed.fulfillments.some((row) => row.planId === f.intent.plan_id)).toBe(false);
  expect(listed.reviewOnlyRecords).toContainEqual({
    planId: f.intent.plan_id,
    reason: "unavailable-evidence",
  });
});

it.each(["outside", "sibling-prefix", "relative", "NUL-containing"] as const)(
  "rejects a %s stored root before consulting approval",
  async (name) => {
    const storedRoot =
      name === "outside"
        ? path.join(tmpdir(), "outside-library")
        : name === "sibling-prefix"
          ? `${library}-sibling`
          : name === "relative"
            ? "relative-library"
            : `${library}\\u0000invalid`;
    const f = await pendingGenerated();
    await ctx.handle.db
      .updateTable("audiobook_import_fulfillments")
      .set({ payload: JSON.stringify({ ...f.payload, libraryRoot: storedRoot }) })
      .where("plan_id", "=", f.intent.plan_id)
      .execute();
    const approveRoot = vi.fn(async () => true);
    const listed = await listAudiobookImportFulfillments(
      ctx.handle.db,
      edition,
      library,
      approveRoot
    );
    expect(approveRoot.mock.calls.flat()).not.toContain(storedRoot);
    expect(listed.fulfillments.some((row) => row.planId === f.intent.plan_id)).toBe(false);
    expect(listed.reviewOnlyRecords).toContainEqual({
      planId: f.intent.plan_id,
      reason: "unavailable-evidence",
    });
  }
);

it("keeps the no-callback path exact-root-only and preserves bounded listing behavior", async () => {
  const f = await pendingGenerated();
  const subroot = path.dirname(f.payload.parts[0]!.target);
  await ctx.handle.db
    .updateTable("audiobook_import_fulfillments")
    .set({ payload: JSON.stringify({ ...f.payload, libraryRoot: subroot }) })
    .where("plan_id", "=", f.intent.plan_id)
    .execute();
  const exactOnly = await listAudiobookImportFulfillments(ctx.handle.db, edition, library);
  expect(exactOnly.fulfillments.some((row) => row.planId === f.intent.plan_id)).toBe(false);
  expect(exactOnly.reviewOnlyRecords).toContainEqual({
    planId: f.intent.plan_id,
    reason: "unavailable-evidence",
  });

  await ctx.handle.db
    .updateTable("audiobook_import_fulfillments")
    .set({ payload: " ".repeat(262145) })
    .where("plan_id", "=", f.intent.plan_id)
    .execute();
  const oversized = await listAudiobookImportFulfillments(
    ctx.handle.db,
    edition,
    library,
    async () => true
  );
  expect(oversized.reviewOnlyRecords).toEqual([
    { planId: f.intent.plan_id, reason: "evidence-budget-exceeded" },
  ]);
});

it("keeps durable exact source associations and reports partial recycling on a fresh read without retry", async () => {
  const repo = new AudiobookRepository(ctx.handle.db);
  const work = await repo.findOrCreateWork(
    await repo.findOrCreateAuthor({ name: "Partial Author" }),
    { title: "Partial Work" }
  );
  edition = await repo.createEdition({ workIdentityId: work, totalDurationSeconds: 120 });
  const incoming = [path.join(root, "part-1.mp3"), path.join(root, "part-2.mp3")];
  for (const file of incoming) await writeFile(file, "disposable original audio\n");
  const imported = await new AudiobookImport(ctx.handle.db, {
    libraryRoot: library,
    importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
    authorizeWrite: testWriteAuthorizer(),
    authorizeMutate: authorize,
    probeRunner: async (file) => {
      const value = JSON.parse(await probeRunner(file));
      value.format.tags.track = /part-(\d+)\.mp3$/.exec(file)![1]!;
      return JSON.stringify(value);
    },
  }).importRepresentation(edition, {
    sourceFiles: incoming.map((path) => ({ path })),
    sidecarPolicy: { opf: false, desc: false },
  });
  expect(imported.status, imported.reason ?? "").toBe("imported");
  representation = imported.representationId!;
  const bin = new RecycleBin(ctx.handle.db, path.join(root, "recycle"));
  const raw = bin.recycleFile.bind(bin);
  let calls = 0;
  const seenIds: string[] = [];
  vi.spyOn(bin, "recycleFile").mockImplementation(async (...args) => {
    calls++;
    const intent = await ctx.handle.db
      .selectFrom("audiobook_import_fulfillments")
      .selectAll()
      .where("edition_identity_id", "=", edition)
      .where("status", "=", "completed")
      .execute();
    const generated = intent.find((row) => Object.hasOwn(JSON.parse(row.payload), "purpose"))!;
    const payload = parseGeneratedFulfillment(generated.payload);
    seenIds.push(payload.generation.sources[calls - 1]!.reviewed.intentId!);
    if (calls === 2) throw new Error("Fixture stops before the second actual source effect");
    return raw(...args);
  });
  const result = await transform({
    recycleBin: testRecycler(bin),
    probeRunner: async (file) => {
      const value = JSON.parse(await probeRunner(file));
      value.format.duration = "120";
      if (file.endsWith(".m4b"))
        Object.assign(value.format.tags, {
          title: "Partial Work",
          album: "Partial Work",
          artist: "Partial Author",
          album_artist: "Partial Author",
        });
      value.chapters = [0, 1].map((i) => ({
        start_time: String(i * 60),
        end_time: String((i + 1) * 60),
        tags: { title: `Part ${i + 1}` },
      }));
      return JSON.stringify(value);
    },
  }).toM4B(edition, representation, { recycleSources: true });
  expect(result.status, result.reason ?? "").toBe("generated");
  expect(calls).toBe(2);
  const receipts = await ctx.handle.db.selectFrom("recycle_items").selectAll().execute();
  expect(receipts).toHaveLength(1);
  expect(receipts[0]!.id).toBe(seenIds[0]);
  expect(await readFile(receipts[0]!.recycle_path)).toEqual(
    Buffer.from("disposable original audio\n")
  );
  await expect(readFile(imported.files[0]!)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readFile(imported.files[1]!)).toEqual(Buffer.from("disposable original audio\n"));
  expect(await repo.getRepresentation(representation)).toBeDefined();
  const before = await ctx.handle.db
    .selectFrom("audiobook_import_fulfillments")
    .selectAll()
    .where("plan_id", "=", result.fulfillmentPlanId!)
    .executeTakeFirstOrThrow();
  generator.mockClear();
  const execute = vi.spyOn(ImportExecutor.prototype, "execute");
  const list = await listAudiobookImportFulfillments(ctx.handle.db, edition, library);
  expect(list.reviewOnlyRecords).toEqual([]);
  expect(
    list.fulfillments.find((row) => row.planId === result.fulfillmentPlanId)?.generation
  ).toMatchObject({
    sourceCount: 2,
    notRecordedCount: 1,
    recycledCount: 1,
    uncertainCount: 0,
  });
  const sourceIntent = await ctx.handle.db.selectFrom("recycle_intents").selectAll().where("id", "=", seenIds[0]!).executeTakeFirstOrThrow();
  const expectedSource = JSON.parse(sourceIntent.expected);
  expect(expectedSource.requireActiveFence).toBe(true);
  for (const requireActiveFence of [false, "true"]) {
    await ctx.handle.db.updateTable("recycle_intents").set({ expected: JSON.stringify({ ...expectedSource, requireActiveFence }) }).where("id", "=", sourceIntent.id).execute();
    const held = await listAudiobookImportFulfillments(ctx.handle.db, edition, library);
    expect(held.fulfillments.find((row) => row.planId === result.fulfillmentPlanId)?.generation).toMatchObject({ recycledCount: 0, uncertainCount: 1 });
  }
  const { requireActiveFence: _fence, ...legacySource } = expectedSource;
  await ctx.handle.db.updateTable("recycle_intents").set({ expected: JSON.stringify(legacySource) }).where("id", "=", sourceIntent.id).execute();
  const legacy = await listAudiobookImportFulfillments(ctx.handle.db, edition, library);
  expect(legacy.fulfillments.find((row) => row.planId === result.fulfillmentPlanId)?.generation).toMatchObject({ recycledCount: 1, uncertainCount: 0 });
  await ctx.handle.db.updateTable("recycle_intents").set({ expected: sourceIntent.expected }).where("id", "=", sourceIntent.id).execute();
  await fulfillAudiobookImport(
    ctx.handle.db,
    result.fulfillmentPlanId!,
    edition,
    library,
    authorize
  );
  expect(calls).toBe(2);
  expect(generator).not.toHaveBeenCalled();
  expect(execute).not.toHaveBeenCalled();
  expect(
    await ctx.handle.db
      .selectFrom("audiobook_import_fulfillments")
      .selectAll()
      .where("plan_id", "=", result.fulfillmentPlanId!)
      .executeTakeFirst()
  ).toEqual(before);
});

it("permits v2 monitoring readiness for generated evidence but refuses an unknown explicit purpose", async () => {
  const f = await pendingGenerated();
  expect(
    await hasLegacyPendingAudiobookImport(ctx.handle.db, { kind: "edition", identityId: edition })
  ).toBe(false);
  await ctx.handle.db
    .updateTable("audiobook_import_fulfillments")
    .set({ payload: JSON.stringify({ ...f.payload, purpose: "unknown" }) })
    .where("plan_id", "=", f.intent.plan_id)
    .execute();
  expect(
    await hasLegacyPendingAudiobookImport(ctx.handle.db, { kind: "edition", identityId: edition })
  ).toBe(true);
  await expect(
    fulfillAudiobookImport(ctx.handle.db, f.intent.plan_id, edition, library, authorize)
  ).rejects.toThrow(/purpose/i);
  expect(await readFile(source)).toEqual(Buffer.from("disposable original audio\n"));
});

it("refuses altered material binding, unsupported profiles and non-M4B generated targets", async () => {
  const f = await pendingGenerated();
  const alteredBinding = { ...f.payload, binding: "{}" };
  await ctx.handle.db
    .updateTable("audiobook_import_fulfillments")
    .set({ payload: JSON.stringify(alteredBinding) })
    .where("plan_id", "=", f.intent.plan_id)
    .execute();
  await expect(
    fulfillAudiobookImport(ctx.handle.db, f.intent.plan_id, edition, library, authorize)
  ).rejects.toThrow();
  for (const payload of [
    { ...f.payload, bindingVersion: null },
    { ...f.payload, bindingVersion: 3 },
    { ...f.payload, durationStorageVersion: null },
    { ...f.payload, durationStorageVersion: 2 },
    { ...f.payload, purpose: null },
    { ...f.payload, privatePath: root },
    {
      ...f.payload,
      parts: [{ ...f.payload.parts[0], target: path.join(library, "other.mp3") }],
      targets: [
        {
          ...f.payload.targets[0],
          targetPath: path.join(library, "other.mp3"),
          relativePath: "other.mp3",
        },
      ],
    },
  ])
    expect(() => parseGeneratedFulfillment(JSON.stringify(payload))).toThrow();
  expect(
    await ctx.handle.db
      .selectFrom("audiobook_representations")
      .select("id")
      .where("source", "=", "generated")
      .execute()
  ).toEqual([]);
  expect(await readFile(f.result.file!)).toEqual(output);
});

it.each(["removed", "null", "unknown"] as const)(
  "refuses a %s purpose without downgrading generated evidence to acquired",
  async (purpose) => {
    const f = await pendingGenerated();
    const payload: Record<string, unknown> = { ...f.payload };
    if (purpose === "removed") delete payload.purpose;
    else payload.purpose = purpose === "null" ? null : "unknown";
    await ctx.handle.db
      .updateTable("audiobook_import_fulfillments")
      .set({ payload: JSON.stringify(payload) })
      .where("plan_id", "=", f.intent.plan_id)
      .execute();
    const before = await ctx.handle.db
      .selectFrom("audiobook_import_fulfillments")
      .selectAll()
      .where("plan_id", "=", f.intent.plan_id)
      .executeTakeFirstOrThrow();
    const reps = await ctx.handle.db.selectFrom("audiobook_representations").selectAll().execute();
    const assets = await ctx.handle.db.selectFrom("file_assets").selectAll().execute();
    await expect(
      fulfillAudiobookImport(ctx.handle.db, f.intent.plan_id, edition, library, authorize)
    ).rejects.toThrow();
    expect(
      await ctx.handle.db
        .selectFrom("audiobook_import_fulfillments")
        .selectAll()
        .where("plan_id", "=", f.intent.plan_id)
        .executeTakeFirst()
    ).toEqual(before);
    expect(
      await ctx.handle.db.selectFrom("audiobook_representations").selectAll().execute()
    ).toEqual(reps);
    expect(await ctx.handle.db.selectFrom("file_assets").selectAll().execute()).toEqual(assets);
    const listed = await listAudiobookImportFulfillments(ctx.handle.db, edition, library);
    expect(listed.fulfillments.some((row) => row.planId === f.intent.plan_id)).toBe(false);
    expect(listed.reviewOnlyRecords).toContainEqual({
      planId: f.intent.plan_id,
      reason: purpose === "removed" ? "unavailable-evidence" : "unsupported-purpose",
    });
    expect(await readFile(f.result.file!)).toEqual(output);
  }
);

it("holds another original import's embedded chapter change until generated attachment is complete", async () => {
  const f = await pendingGenerated();
  const incoming = path.join(root, "another.flac");
  await writeFile(incoming, "disposable other original FLAC\n");
  const before = await ctx.handle.db
    .selectFrom("audiobook_chapters")
    .selectAll()
    .where("edition_identity_id", "=", edition)
    .execute();
  const imported = await new AudiobookImport(ctx.handle.db, {
    libraryRoot: library,
    importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
    authorizeWrite: testWriteAuthorizer(),
    authorizeMutate: authorize,
    probeRunner: async () =>
      JSON.stringify({
        format: { format_name: "flac", duration: "60", tags: { track: "1", disc: "1" } },
        streams: [{ codec_type: "audio", codec_name: "flac" }],
        chapters: [{ start_time: "0", end_time: "60", tags: { title: "New embedded chapter" } }],
      }),
  }).importRepresentation(edition, {
    sourceFiles: [{ path: incoming }],
    sidecarPolicy: { opf: false, desc: false },
  });
  expect(imported.status, imported.reason ?? "").toBe("review");
  expect(imported.fulfillmentPlanId).toBeTruthy();
  expect(await readFile(imported.files[0]!)).toEqual(
    Buffer.from("disposable other original FLAC\n")
  );
  expect(
    await ctx.handle.db
      .selectFrom("audiobook_chapters")
      .selectAll()
      .where("edition_identity_id", "=", edition)
      .execute()
  ).toEqual(before);
  expect(
    (
      await ctx.handle.db
        .selectFrom("audiobook_import_fulfillments")
        .selectAll()
        .where("plan_id", "=", f.intent.plan_id)
        .executeTakeFirstOrThrow()
    ).payload
  ).toBe(f.intent.payload);
  await fulfillAudiobookImport(ctx.handle.db, f.intent.plan_id, edition, library, authorize);
  await fulfillAudiobookImport(
    ctx.handle.db,
    imported.fulfillmentPlanId!,
    edition,
    library,
    authorize
  );
  expect(await new AudiobookRepository(ctx.handle.db).getChapters(edition)).toMatchObject([
    { title: "New embedded chapter" },
  ]);
});

it.each(["discriminator-read", "final-grant"] as const)(
  "rejects purpose substitution at %s before acquired metadata can commit",
  async (phase) => {
    const f = await pendingGenerated();
    // Deliberately corrupt only this negative fixture; no historical evidence is adopted as valid.
    const legacy: Record<string, unknown> = { ...f.payload };
    delete legacy.purpose;
    delete legacy.generation;
    const legacyRaw = JSON.stringify(legacy);
    await ctx.handle.db
      .updateTable("audiobook_import_fulfillments")
      .set({ payload: legacyRaw })
      .where("plan_id", "=", f.intent.plan_id)
      .execute();
    let swapped = false,
      grants = 0;
    const connection =
      phase === "discriminator-read"
        ? ctx.handle.db.withPlugin({
            transformQuery: ({ node }) => node,
            transformResult: async ({ result }) => {
              const row = result.rows[0] as Record<string, unknown> | undefined;
              if (
                !swapped &&
                result.rows.length === 1 &&
                row &&
                Object.keys(row).length === 1 &&
                row.payload === legacyRaw
              ) {
                swapped = true;
                await ctx.handle.db
                  .updateTable("audiobook_import_fulfillments")
                  .set({ payload: f.intent.payload })
                  .where("plan_id", "=", f.intent.plan_id)
                  .execute();
              }
              return result;
            },
          })
        : ctx.handle.db;
    const grant = async (trx?: Db) => {
      if (phase === "final-grant" && ++grants === 4) {
        expect(trx?.isTransaction).toBe(true);
        swapped = true;
        await trx!
          .updateTable("audiobook_import_fulfillments")
          .set({ payload: f.intent.payload })
          .where("plan_id", "=", f.intent.plan_id)
          .execute();
      }
      return authorize();
    };
    const reps = await ctx.handle.db.selectFrom("audiobook_representations").selectAll().execute();
    const assets = await ctx.handle.db.selectFrom("file_assets").selectAll().execute();
    await expect(
      fulfillAudiobookImport(connection, f.intent.plan_id, edition, library, grant)
    ).rejects.toThrow();
    expect(swapped).toBe(true);
    expect(
      await ctx.handle.db.selectFrom("audiobook_representations").selectAll().execute()
    ).toEqual(reps);
    expect(await ctx.handle.db.selectFrom("file_assets").selectAll().execute()).toEqual(assets);
    const intent = await ctx.handle.db
      .selectFrom("audiobook_import_fulfillments")
      .selectAll()
      .where("plan_id", "=", f.intent.plan_id)
      .executeTakeFirstOrThrow();
    expect(intent.status).toBe("pending");
    expect(intent.payload).toBe(phase === "final-grant" ? legacyRaw : f.intent.payload);
    expect(await readFile(f.result.file!)).toEqual(output);
  }
);
