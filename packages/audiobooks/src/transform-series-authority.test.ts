import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { sql, type Db } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { getBookWorkSeriesMetadata, saveBookWorkSeriesMetadata } from "@mediarr/domain";
import { mintTestCapability } from "@mediarr/effects/testing";
import { ImportExecutor, RecycleBin } from "@mediarr/storage";
import { verifiedMove } from "../../storage/src/fsops.js";
import { testRecycler, testWriteAuthorizer } from "@mediarr/storage/testing";
import { JobEngine, ResourceGovernor } from "@mediarr/jobs";
import type { FfmpegRunner } from "./m4b.js";
import { AudiobookImport } from "./pipeline.js";
import type { AudioProbeRunner } from "./probe.js";
import { AudiobookRepository } from "./repository.js";
import { AudiobookTransform } from "./transform.js";

let ctx: TestDbContext, root: string, parent: string, library: string;
let repo: AudiobookRepository, workId: string, editionId: string, representationId: string;
let originalPath: string;
const originalBytes = Buffer.from("disposable original audiobook bytes\n");
const generatedBytes = Buffer.from("synthetic ffmpeg output, not decoded-audio proof\n");
const probe: AudioProbeRunner = async (file) =>
  JSON.stringify({
    format: {
      format_name: file.endsWith(".m4b") ? "mov,mp4,m4a" : "mp3",
      duration: "60",
      tags: file.endsWith(".m4b")
        ? {
            title: "Fixture Book",
            album: "Fixture Book",
            artist: "Fixture Author",
            album_artist: "Fixture Author",
          }
        : {},
    },
    streams: [{ codec_type: "audio", codec_name: file.endsWith(".m4b") ? "aac" : "mp3" }],
    chapters: [],
  });
const ffmpeg =
  (duringGeneration?: () => Promise<void>): FfmpegRunner =>
  async (args) => {
    if (args.includes("-version")) return { code: 0, stdout: "ffmpeg version fixture", stderr: "" };
    if (args.includes("-xerror")) {
      expect(args.slice(-3)).toEqual(["-f", "null", "-"]);
      expect(await readFile(args[args.indexOf("-i") + 1]!)).toEqual(generatedBytes);
      return { code: 0, stdout: "", stderr: "" };
    }
    await duringGeneration?.();
    await writeFile(args.at(-1)!, generatedBytes);
    return { code: 0, stdout: "", stderr: "" };
  };
type TransformOptions = ConstructorParameters<typeof AudiobookTransform>[1];
const transform = (
  runner = ffmpeg(),
  options: Partial<
    Pick<TransformOptions, "authorizeWrite" | "authorizeMutate" | "recycleBin">
  > = {},
  connection: Db = ctx.handle.db
) =>
  new AudiobookTransform(connection, {
    libraryRoot: library,
    importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
    ffmpeg: runner,
    probeRunner: probe,
    authorizeWrite: testWriteAuthorizer(),
    authorizeMutate: async () => mintTestCapability("DB_MUTATE", "test.m4b-series"),
    ...options,
  });
const editSeries = async (db: Db = ctx.handle.db, samePair = false) =>
  saveBookWorkSeriesMetadata(
    db,
    workId,
    (await getBookWorkSeriesMetadata(db, workId)).revision,
    samePair
      ? { seriesName: "Original Series", seriesPosition: 1 }
      : { seriesName: "Changed Series", seriesPosition: 2 },
    async () => undefined
  );

beforeEach(async () => {
  ctx = await createSqliteTestDb();
  parent = await realpath(tmpdir());
  root = await mkdtemp(path.join(parent, "mediarr-m4b-series-"));
  library = path.join(root, "library");
  await mkdir(library);
  repo = new AudiobookRepository(ctx.handle.db);
  workId = await repo.findOrCreateWork(await repo.findOrCreateAuthor({ name: "Fixture Author" }), {
    title: "Fixture Book",
    seriesName: "Original Series",
    seriesPosition: 1,
  });
  editionId = await repo.createEdition({ workIdentityId: workId, totalDurationSeconds: 60 });
  const incoming = path.join(root, "incoming.mp3");
  await writeFile(incoming, originalBytes);
  const imported = await new AudiobookImport(ctx.handle.db, {
    libraryRoot: library,
    importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
    probeRunner: probe,
    authorizeWrite: testWriteAuthorizer(),
    authorizeMutate: async () => mintTestCapability("DB_MUTATE", "test.m4b-original"),
  }).importRepresentation(editionId, {
    sourceFiles: [{ path: incoming }],
    sidecarPolicy: { opf: false, desc: false },
  });
  expect(imported.status, imported.reason ?? "").toBe("imported");
  representationId = imported.representationId!;
  originalPath = imported.files.find((file) => file.endsWith(".mp3"))!;
  expect(originalPath).toBeTruthy();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await ctx.cleanup();
  if (
    path.dirname(root) !== parent ||
    !path.basename(root).startsWith("mediarr-m4b-series-") ||
    (await realpath(root)) !== root
  )
    throw new Error("Unsafe M4B fixture cleanup");
  await rm(root, { recursive: true, force: true });
});

async function assertUnplacedReview(result: Awaited<ReturnType<AudiobookTransform["toM4B"]>>) {
  expect(result.status).toBe("review");
  expect(result.representationId).toBeNull();
  expect(result.fulfillmentPlanId).toBeTruthy();
  const intent = await ctx.handle.db
    .selectFrom("audiobook_import_fulfillments")
    .selectAll()
    .where("plan_id", "=", result.fulfillmentPlanId!)
    .executeTakeFirstOrThrow();
  expect(intent.status).toBe("pending");
  expect(intent.representation_id).toBeNull();
  expect(intent.completed_at).toBeNull();
  const payload = JSON.parse(intent.payload);
  expect(payload).toMatchObject({ purpose: "generated-m4b", bindingVersion: 2 });
  expect(result.file).toBe(payload.parts[0].target);
  const steps = await ctx.handle.db
    .selectFrom("file_operations")
    .selectAll()
    .where("plan_id", "=", intent.plan_id)
    .execute();
  expect(steps.length).toBeGreaterThan(0);
  expect(
    steps.every(
      (s) =>
        s.state === "pending" && s.attempt === 0 && s.started_at === null && s.finished_at === null
    )
  ).toBe(true);
  await expect(lstat(result.file!)).rejects.toMatchObject({ code: "ENOENT" });
  expect(
    await ctx.handle.db
      .selectFrom("file_assets")
      .select("id")
      .where("path", "=", result.file!)
      .execute()
  ).toEqual([]);
  expect(
    await ctx.handle.db
      .selectFrom("ownership_claims")
      .select("id")
      .where("path", "=", result.file!)
      .execute()
  ).toEqual([]);
  expect(await ctx.handle.db.selectFrom("recycle_items").selectAll().execute()).toEqual([]);
  expect(await repo.listRepresentations(editionId)).toHaveLength(1);
  expect(await readFile(originalPath)).toEqual(originalBytes);
}

it("transforms the current metadata snapshot and preserves the actual original representation", async () => {
  const result = await transform().toM4B(editionId, representationId);
  expect(result.status, result.reason ?? "").toBe("generated");
  expect(await readFile(result.file!)).toEqual(generatedBytes);
  expect(await readFile(originalPath)).toEqual(originalBytes);
  expect((await repo.listRepresentations(editionId)).map((row) => row.id)).toContain(
    representationId
  );
});

it.each(["edition", "work", "author", "timestamp"] as const)(
  "continues an already running generation through operational %s changes without changing naming metadata",
  async (scope) => {
    const result = await transform(
      ffmpeg(async () => {
        if (scope === "edition" || scope === "timestamp")
          await ctx.handle.db
            .updateTable("audiobook_editions")
            .set({
              updated_at: "2001-01-01T00:00:00.000Z",
              ...(scope === "edition" ? { monitored: 0 } : {}),
            })
            .where("identity_id", "=", editionId)
            .execute();
        else if (scope === "work")
          await ctx.handle.db
            .updateTable("works")
            .set({ monitored: 0 })
            .where("identity_id", "=", workId)
            .execute();
        else
          await ctx.handle.db
            .updateTable("authors")
            .set({ monitored: 0 })
            .where("identity_id", "=", (await repo.getWork(workId))!.author_identity_id)
            .execute();
      })
    ).toM4B(editionId, representationId);
    expect(result.status, result.reason ?? undefined).toBe("generated");
    expect(await readFile(result.file!)).toEqual(generatedBytes);
    expect(await readFile(originalPath)).toEqual(originalBytes);
    expect(await repo.listRepresentations(editionId)).toHaveLength(2);
  }
);

it("rejects a real series edit while ffmpeg is held before admitting or executing a mover", async () => {
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const execute = vi.spyOn(ImportExecutor.prototype, "execute");
  const plans = await ctx.handle.db.selectFrom("import_plans").selectAll().execute();
  const pending = transform(
    ffmpeg(async () => {
      entered.resolve();
      await release.promise;
    })
  ).toM4B(editionId, representationId);
  try {
    await entered.promise;
    await editSeries();
  } finally {
    release.resolve();
  }
  const result = await pending;
  expect(result.status).toBe("rejected");
  expect(execute).not.toHaveBeenCalled();
  expect(await ctx.handle.db.selectFrom("import_plans").selectAll().execute()).toEqual(plans);
  expect(await repo.listRepresentations(editionId)).toHaveLength(1);
  expect(await readFile(originalPath)).toEqual(originalBytes);
});

it.each(["same-pair authority", "edition", "author", "narrators"] as const)(
  "does not adopt %s drift occurring during generation",
  async (kind) => {
    const entered = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    const execute = vi.spyOn(ImportExecutor.prototype, "execute");
    const pending = transform(
      ffmpeg(async () => {
        entered.resolve();
        await release.promise;
      })
    ).toM4B(editionId, representationId);
    try {
      await entered.promise;
      if (kind === "same-pair authority") await editSeries(ctx.handle.db, true);
      if (kind === "edition")
        await ctx.handle.db
          .updateTable("audiobook_editions")
          .set({ subtitle: "Changed subtitle" })
          .where("identity_id", "=", editionId)
          .execute();
      if (kind === "author")
        await ctx.handle.db
          .updateTable("authors")
          .set({ name: "Changed author" })
          .where("identity_id", "=", (await repo.getWork(workId))!.author_identity_id)
          .execute();
      if (kind === "narrators") await repo.setNarrators(editionId, ["New narrator"]);
    } finally {
      release.resolve();
    }
    expect((await pending).status).toBe("rejected");
    expect(execute).not.toHaveBeenCalled();
    expect(await repo.listRepresentations(editionId)).toHaveLength(1);
    expect(await readFile(originalPath)).toEqual(originalBytes);
  }
);

it("rechecks the captured revision inside actual journal admission and rolls back the provisional plan", async () => {
  const original = ImportExecutor.prototype.createPlan;
  const before = await ctx.handle.db.selectFrom("import_plans").selectAll().execute();
  let injected = false;
  vi.spyOn(ImportExecutor.prototype, "createPlan").mockImplementation(function (
    this: ImportExecutor,
    plan,
    admit
  ) {
    return original.call(this, plan, async (trx) => {
      await editSeries(trx);
      injected = true;
      await admit?.(trx);
    });
  });
  const execute = vi.spyOn(ImportExecutor.prototype, "execute");
  expect((await transform().toM4B(editionId, representationId)).status).toBe("rejected");
  expect(injected).toBe(true);
  expect(execute).not.toHaveBeenCalled();
  expect(await ctx.handle.db.selectFrom("import_plans").selectAll().execute()).toEqual(before);
  expect((await getBookWorkSeriesMetadata(ctx.handle.db, workId)).field.locked).toBe(false);
  expect(await readFile(originalPath)).toEqual(originalBytes);
});

it("refuses an actual filesystem grant that changes metadata before the first journal step", async () => {
  let granted = false;
  const result = await transform(ffmpeg(), {
    authorizeWrite: async () => {
      const capability = await testWriteAuthorizer()();
      granted = true;
      // A legitimate series writer is now held by the pending generated intent. Raw mutation
      // deliberately exercises the importer's own last-grant freshness check instead.
      await ctx.handle.db
        .updateTable("works")
        .set({ series_name: "Raw late series" })
        .where("identity_id", "=", workId)
        .execute();
      return capability;
    },
  }).toM4B(editionId, representationId);
  expect(granted).toBe(true);
  await assertUnplacedReview(result);
});

it("rolls back all generated catalog rows on late registration drift while retaining placed bytes and originals", async () => {
  const recycle = testRecycler(new RecycleBin(ctx.handle.db, path.join(root, "recycle")));
  const recycleFile = vi.spyOn(recycle, "recycleFileReviewedFenced");
  await sql`create trigger transform_registration_drift after insert on audiobook_representations
    when new.source = 'generated' begin update works set series_name = 'Injected series'
    where identity_id = ${sql.lit(workId)}; end`.execute(ctx.handle.db);
  const result = await transform(ffmpeg(), { recycleBin: recycle }).toM4B(
    editionId,
    representationId,
    { recycleSources: true }
  );
  expect(result.status).toBe("review");
  expect(await repo.listRepresentations(editionId)).toHaveLength(1);
  expect(recycleFile).not.toHaveBeenCalled();
  const plans = await ctx.handle.db.selectFrom("import_plans").selectAll().execute();
  expect(plans).toHaveLength(2);
  expect(plans.every((plan) => plan.status === "completed")).toBe(true);
  expect(
    await ctx.handle.db
      .selectFrom("file_assets")
      .select("path")
      .where("path", "like", "%.m4b")
      .execute()
  ).toEqual([]);
  expect(
    await ctx.handle.db
      .selectFrom("ownership_claims")
      .select("id")
      .where("path", "=", result.file!)
      .execute()
  ).toEqual([]);
  const intent = await ctx.handle.db
    .selectFrom("audiobook_import_fulfillments")
    .selectAll()
    .where("plan_id", "=", result.fulfillmentPlanId!)
    .executeTakeFirstOrThrow();
  expect(intent.status).toBe("pending");
  expect(intent.representation_id).toBeNull();
  expect(intent.completed_at).toBeNull();
  expect(JSON.parse(intent.payload).parts[0].target).toBe(result.file);
  expect(await readFile(result.file!)).toEqual(generatedBytes);
  expect(await ctx.handle.db.selectFrom("recycle_items").selectAll().execute()).toEqual([]);
  expect(await readFile(originalPath)).toEqual(originalBytes);
  expect((await repo.getWork(workId))!.series_name).toBe("Original Series");
});

it("rejects cancellation during the final filesystem grant before any placement", async () => {
  const controller = new AbortController();
  const result = await transform(ffmpeg(), {
    authorizeWrite: async () => {
      const capability = await testWriteAuthorizer()();
      controller.abort(new Error("fixture cancelled"));
      return capability;
    },
  }).toM4B(editionId, representationId, { signal: controller.signal });
  await assertUnplacedReview(result);
});

it.each(["generation", "resource lease", "cancel"] as const)(
  "uses a real JobEngine execution fence after %s loss during held generation",
  async (kind) => {
    const entered = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    const returned = Promise.withResolvers<Awaited<ReturnType<AudiobookTransform["toM4B"]>>>();
    const worker = new JobEngine(ctx.handle.db, {
      governor: new ResourceGovernor(ctx.handle.db),
      pollMs: 10,
    });
    const execute = vi.spyOn(ImportExecutor.prototype, "execute");
    worker.registerHandler("audiobooks.m4b", async (job) => {
      try {
        const result = await transform(
          ffmpeg(async () => {
            entered.resolve();
            await release.promise;
          })
        ).toM4B(editionId, representationId, {
          signal: job.signal,
          assertActive: job.assertActive!,
        });
        returned.resolve(result);
        return result;
      } catch (error) {
        returned.reject(error);
        throw error;
      }
    });
    try {
      const id = await worker.enqueue(
        "audiobooks.m4b",
        { editionId, representationId },
        {
          resourceRef: `audiobook-edition:${editionId}`,
          maxAttempts: 1,
        }
      );
      await worker.start();
      await entered.promise;
      expect((await worker.get(id))!.status).toBe("running");
      expect(
        await ctx.handle.db
          .selectFrom("resource_leases")
          .select("id")
          .where("job_id", "=", id)
          .execute()
      ).toHaveLength(1);
      if (kind === "generation")
        await ctx.handle.db
          .updateTable("jobs")
          .set({ execution_generation: sql`execution_generation + 1` })
          .where("id", "=", id)
          .execute();
      if (kind === "resource lease")
        await ctx.handle.db.deleteFrom("resource_leases").where("job_id", "=", id).execute();
      if (kind === "cancel") await worker.requestCancel(id);
      release.resolve();
      expect((await returned.promise).status).toBe("rejected");
      expect(execute).not.toHaveBeenCalled();
      expect(await readFile(originalPath)).toEqual(originalBytes);
    } finally {
      release.resolve();
      await worker.stop();
    }
  }
);

it("preserves the explicit recycling policy after fresh catalog registration", async () => {
  const recycle = testRecycler(new RecycleBin(ctx.handle.db, path.join(root, "recycle")));
  const result = await transform(ffmpeg(), { recycleBin: recycle }).toM4B(
    editionId,
    representationId,
    { recycleSources: true }
  );
  expect(result.status, result.reason ?? "").toBe("generated");
  expect(result.reconciliationRequired).toBeUndefined();
  expect(await readFile(result.file!)).toEqual(generatedBytes);
  await expect(readFile(originalPath)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await repo.listRepresentations(editionId)).toHaveLength(1);
  expect((await repo.listRepresentations(editionId))[0]!.source).toBe("generated");
});

it.each(["cancel", "series", "execution"] as const)(
  "preserves original bytes when %s authority is lost inside the actual recycler before movement",
  async (kind) => {
    const controller = new AbortController();
    let active = true;
    let entered = false;
    const bin = new RecycleBin(ctx.handle.db, path.join(root, "recycle"), 14, async (...args) => {
      entered = true;
      if (kind === "cancel") controller.abort();
      if (kind === "series") await editSeries();
      if (kind === "execution") active = false;
      return verifiedMove(...args);
    });
    const result = await transform(ffmpeg(), { recycleBin: testRecycler(bin) }).toM4B(
      editionId,
      representationId,
      {
        recycleSources: true,
        signal: controller.signal,
        assertActive: async () => {
          if (!active) throw new Error("Fixture execution authority lost");
        },
      }
    );
    expect(entered).toBe(true);
    expect(result.status).toBe("generated");
    expect(result.reconciliationRequired).toHaveLength(1);
    expect(await readFile(result.file!)).toEqual(generatedBytes);
    expect(await readFile(originalPath)).toEqual(originalBytes);
    expect(await repo.listRepresentations(editionId)).toHaveLength(2);
    expect(await ctx.handle.db.selectFrom("recycle_items").selectAll().execute()).toEqual([]);
  }
);

it("retains originals when a legacy recycler cannot fence source movement", async () => {
  const recycleFile = vi.fn();
  const result = await transform(ffmpeg(), { recycleBin: { recycleFile } }).toM4B(
    editionId,
    representationId,
    { recycleSources: true }
  );
  expect(result.status).toBe("generated");
  expect(result.reconciliationRequired).toHaveLength(1);
  expect(recycleFile).not.toHaveBeenCalled();
  expect(await readFile(originalPath)).toEqual(originalBytes);
  expect(await repo.listRepresentations(editionId)).toHaveLength(2);
});

it("retains originals when a legacy execution-fenced recycler cannot carry immutable review", async () => {
  const recycleFile = vi.fn(async () => {
    throw new Error("Legacy recycler must not be invoked for reviewed source consumption");
  });
  const recycleFileFenced = vi.fn(async () => {
    throw new Error("Legacy recycler must not be invoked for reviewed source consumption");
  });
  const result = await transform(ffmpeg(), {
    recycleBin: { recycleFile, recycleFileFenced },
  }).toM4B(editionId, representationId, { recycleSources: true });
  expect(result.status).toBe("generated");
  expect(result.reconciliationRequired).toHaveLength(1);
  expect(recycleFile).not.toHaveBeenCalled();
  expect(recycleFileFenced).not.toHaveBeenCalled();
  expect(await readFile(originalPath)).toEqual(originalBytes);
  expect(await repo.listRepresentations(editionId)).toHaveLength(2);
});

it("keeps filesystem authorization default-closed for direct callers", async () => {
  const result = await transform(ffmpeg(), { authorizeWrite: async () => null }).toM4B(
    editionId,
    representationId
  );
  await assertUnplacedReview(result);
});

it("does not adopt staged bytes changed by the first post-generation DB grant", async () => {
  let staged: string | undefined,
    changed = false;
  const replacement = Buffer.from("unvalidated replacement staged output\n");
  const runner: FfmpegRunner = async (args, opts) => {
    const result = await ffmpeg()(args, opts);
    if (!args.includes("-version") && !args.includes("-xerror")) staged = args.at(-1)!;
    return result;
  };
  const before = await ctx.handle.db.selectFrom("import_plans").selectAll().execute();
  const execute = vi.spyOn(ImportExecutor.prototype, "execute");
  const result = await transform(runner, {
    authorizeMutate: async () => {
      const grant = mintTestCapability("DB_MUTATE", "test.m4b-post-generation");
      if (staged && !changed) {
        expect(path.isAbsolute(staged)).toBe(true);
        expect(path.basename(path.dirname(staged)).startsWith("mediarr-m4b-")).toBe(true);
        changed = true;
        await writeFile(staged, replacement);
      }
      return grant;
    },
  }).toM4B(editionId, representationId);
  expect(changed).toBe(true);
  expect(result.status).toBe("rejected");
  expect(execute).not.toHaveBeenCalled();
  expect(await ctx.handle.db.selectFrom("import_plans").selectAll().execute()).toEqual(before);
  expect(await readFile(originalPath)).toEqual(originalBytes);
});

it("returns the durable generated continuation on a fresh transform without regenerating", async () => {
  await sql`create trigger retry_registration_failure before insert on audiobook_representations
    when new.source = 'generated' begin select raise(abort, 'fixture registration failure'); end`.execute(
    ctx.handle.db
  );
  const first = await transform().toM4B(editionId, representationId, { recycleSources: true });
  expect(first.status).toBe("review");
  expect(first.fulfillmentPlanId).toBeTruthy();
  expect(await readFile(first.file!)).toEqual(generatedBytes);
  await sql`drop trigger retry_registration_failure`.execute(ctx.handle.db);
  const plans = await ctx.handle.db.selectFrom("import_plans").selectAll().execute();
  const runner = vi.fn(ffmpeg());
  const execute = vi.spyOn(ImportExecutor.prototype, "execute");
  const second = await transform(runner).toM4B(editionId, representationId, {
    recycleSources: true,
  });
  expect(second).toMatchObject({
    status: "review",
    fulfillmentPlanId: first.fulfillmentPlanId,
    file: first.file,
  });
  expect(runner).not.toHaveBeenCalled();
  expect(execute).not.toHaveBeenCalled();
  expect(await ctx.handle.db.selectFrom("import_plans").selectAll().execute()).toEqual(plans);
  expect(await ctx.handle.db.selectFrom("recycle_items").selectAll().execute()).toEqual([]);
  expect(await repo.listRepresentations(editionId)).toHaveLength(1);
  expect(await readFile(originalPath)).toEqual(originalBytes);
});

it("keeps completed continuation witnesses on a retry after a legitimate later series edit", async () => {
  const first = await transform().toM4B(editionId, representationId);
  expect(first.status).toBe("generated");
  const before = await ctx.handle.db
    .selectFrom("audiobook_import_fulfillments")
    .selectAll()
    .where("plan_id", "=", first.fulfillmentPlanId!)
    .executeTakeFirstOrThrow();
  await editSeries();
  const runner = vi.fn(ffmpeg());
  const execute = vi.spyOn(ImportExecutor.prototype, "execute");
  const second = await transform(runner).toM4B(editionId, representationId, {
    recycleSources: true,
  });
  expect(second).toMatchObject({
    status: "review",
    fulfillmentPlanId: first.fulfillmentPlanId,
    representationId: first.representationId,
    file: first.file,
  });
  expect(runner).not.toHaveBeenCalled();
  expect(execute).not.toHaveBeenCalled();
  expect(
    await ctx.handle.db
      .selectFrom("audiobook_import_fulfillments")
      .selectAll()
      .where("plan_id", "=", first.fulfillmentPlanId!)
      .executeTakeFirstOrThrow()
  ).toEqual(before);
  expect(await ctx.handle.db.selectFrom("recycle_items").selectAll().execute()).toEqual([]);
  expect(await readFile(originalPath)).toEqual(originalBytes);
  expect(await readFile(first.file!)).toEqual(generatedBytes);
});

it.each(["oversized", "unsupported"] as const)(
  "refuses an %s retained record without rehydrating raw oversized evidence or regenerating",
  async (kind) => {
    const first = await transform().toM4B(editionId, representationId);
    expect(first.status).toBe("generated");
    const row = await ctx.handle.db
      .selectFrom("audiobook_import_fulfillments")
      .selectAll()
      .where("plan_id", "=", first.fulfillmentPlanId!)
      .executeTakeFirstOrThrow();
    const p = JSON.parse(row.payload);
    const marker = "private-oversized-retained-evidence";
    const raw =
      kind === "oversized" ? marker.repeat(9000) : JSON.stringify({ ...p, purpose: null });
    await ctx.handle.db
      .updateTable("audiobook_import_fulfillments")
      .set({ payload: raw })
      .where("plan_id", "=", row.plan_id)
      .execute();
    let hydrated = false;
    const observed = ctx.handle.db.withPlugin({
      transformQuery: ({ node }) => node,
      transformResult: async ({ result }) => {
        if (
          result.rows.some((r) =>
            Object.values(r).some((v) => typeof v === "string" && v.includes(marker))
          )
        )
          hydrated = true;
        return result;
      },
    });
    const runner = vi.fn(ffmpeg());
    const execute = vi.spyOn(ImportExecutor.prototype, "execute");
    expect((await transform(runner, {}, observed).toM4B(editionId, representationId)).status).toBe(
      "rejected"
    );
    expect(hydrated).toBe(false);
    expect(runner).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    expect(
      await ctx.handle.db
        .selectFrom("audiobook_import_fulfillments")
        .select("payload")
        .where("plan_id", "=", row.plan_id)
        .executeTakeFirstOrThrow()
    ).toEqual({ payload: raw });
    expect(await ctx.handle.db.selectFrom("import_plans").select("id").execute()).toHaveLength(2);
    expect(await readFile(originalPath)).toEqual(originalBytes);
  }
);

it("rechecks a competing actual continuation under the parent locks during journal admission", async () => {
  await sql`create trigger competing_registration_failure before insert on audiobook_representations
    when new.source = 'generated' begin select raise(abort, 'fixture competing registration'); end`.execute(
    ctx.handle.db
  );
  const create = ImportExecutor.prototype.createPlan;
  let competing: Awaited<ReturnType<AudiobookTransform["toM4B"]>> | undefined;
  let injected = false;
  vi.spyOn(ImportExecutor.prototype, "createPlan").mockImplementation(async function (
    this: ImportExecutor,
    plan,
    admit
  ) {
    if (!injected) {
      injected = true;
      competing = await transform().toM4B(editionId, representationId);
      expect(competing.status).toBe("review");
      expect(await readFile(competing.file!)).toEqual(generatedBytes);
    }
    return create.call(this, plan, admit);
  });
  const result = await transform().toM4B(editionId, representationId);
  expect(injected).toBe(true);
  expect(result).toMatchObject({
    status: "review",
    fulfillmentPlanId: competing!.fulfillmentPlanId,
    file: competing!.file,
  });
  expect(await ctx.handle.db.selectFrom("import_plans").selectAll().execute()).toHaveLength(2);
  expect(
    await ctx.handle.db.selectFrom("audiobook_import_fulfillments").selectAll().execute()
  ).toHaveLength(2);
  expect(await ctx.handle.db.selectFrom("recycle_items").selectAll().execute()).toEqual([]);
  expect(await readFile(originalPath)).toEqual(originalBytes);
});

it.each(["generation", "resource lease", "cancel"] as const)(
  "refuses real source movement after %s loss in the last native-callback DB grant",
  async (kind) => {
    let native = false,
      grants = 0,
      changed = false,
      jobId = "";
    const bin = new RecycleBin(ctx.handle.db, path.join(root, "recycle"), 14, async (...args) => {
      native = true;
      return verifiedMove(...args);
    });
    const worker = new JobEngine(ctx.handle.db, {
      governor: new ResourceGovernor(ctx.handle.db),
      pollMs: 10,
    });
    const returned = Promise.withResolvers<Awaited<ReturnType<AudiobookTransform["toM4B"]>>>();
    worker.registerHandler("audiobooks.m4b", async (job) => {
      jobId = job.jobId;
      try {
        const result = await transform(ffmpeg(), {
          recycleBin: testRecycler(bin),
          authorizeMutate: async (trx) => {
            const grant = mintTestCapability("DB_MUTATE", "test.m4b-native-job");
            if (native && ++grants === 4) {
              expect(trx?.isTransaction).toBe(true);
              expect(
                (
                  await trx!
                    .selectFrom("jobs")
                    .select("status")
                    .where("id", "=", jobId)
                    .executeTakeFirstOrThrow()
                ).status
              ).toBe("running");
              changed = true;
              if (kind === "generation")
                await trx!
                  .updateTable("jobs")
                  .set({ execution_generation: sql`execution_generation + 1` })
                  .where("id", "=", jobId)
                  .execute();
              else if (kind === "resource lease")
                await trx!.deleteFrom("resource_leases").where("job_id", "=", jobId).execute();
              else
                await trx!
                  .updateTable("jobs")
                  .set({ cancel_requested: 1 })
                  .where("id", "=", jobId)
                  .execute();
            }
            return grant;
          },
        }).toM4B(editionId, representationId, {
          recycleSources: true,
          signal: job.signal,
          assertActive: job.assertActive!,
        });
        returned.resolve(result);
        return result;
      } catch (error) {
        returned.reject(error);
        throw error;
      }
    });
    try {
      await worker.enqueue(
        "audiobooks.m4b",
        { editionId, representationId },
        {
          resourceRef: `audiobook-edition:${editionId}`,
          maxAttempts: 1,
        }
      );
      await worker.start();
      const result = await returned.promise;
      expect(native).toBe(true);
      expect(changed).toBe(true);
      expect(result.status).toBe("generated");
      expect(result.reconciliationRequired).toHaveLength(1);
      expect(await ctx.handle.db.selectFrom("recycle_items").selectAll().execute()).toEqual([]);
      expect(await readFile(originalPath)).toEqual(originalBytes);
      expect(await repo.listRepresentations(editionId)).toHaveLength(2);
    } finally {
      await worker.stop();
    }
  },
  30_000
);
