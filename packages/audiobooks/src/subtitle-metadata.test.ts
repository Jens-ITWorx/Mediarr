import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { nowIso, sql, type Db } from "@mediarr/database";
import { AudiobookRepository } from "./repository.js";
import { mintTestCapability } from "@mediarr/effects/testing";
import { ImportExecutor, RecycleBin } from "@mediarr/storage";
import { testRecycler, testWriteAuthorizer } from "@mediarr/storage/testing";
import { AudiobookImport } from "./pipeline.js";
import { AudiobookTransform } from "./transform.js";
import { assertRetiredOriginalImports } from "./retired-import-readiness.js";
import { parseGeneratedFulfillment } from "./generated-fulfillment.js";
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
import {
  AudiobookSubtitleError,
  getAudiobookSubtitleMetadata,
  saveAudiobookSubtitleMetadata,
  validateAudiobookSubtitle,
} from "./subtitle-metadata.js";

let ctx: TestDbContext,
  repo: AudiobookRepository,
  edition: string,
  work: string,
  author: string,
  otherWork: string;
const authorize = vi.fn(async (_db: Db) => undefined);
let retirementRoot: string | undefined;

async function measured<T>(phase: string, operation: () => Promise<T>): Promise<T> {
  if (process.env["MEDIARR_ACCEPTANCE_TRACE"] !== "1") return operation();
  const started = performance.now(),
    cpu = process.cpuUsage(),
    test = expect.getState().currentTestName;
  let tick = started;
  const report = (state: string) => {
    const now = performance.now();
    process.stderr.write(
      JSON.stringify({
        fixture: "audiobook-retirement",
        test,
        pid: process.pid,
        phase,
        state,
        elapsedMs: Math.round(now - started),
        cpuMicros: process.cpuUsage(cpu),
        timerLagMs: state === "pending" ? Math.max(0, Math.round(now - tick - 5000)) : null,
      }) + "\n"
    );
    tick = now;
  };
  report("start");
  const timer = setInterval(() => report("pending"), 5000);
  timer.unref();
  try {
    return await operation();
  } finally {
    clearInterval(timer);
    report("finish");
  }
}

beforeEach(async () => {
  ctx = await measured("database-create", () => createSqliteTestDb());
  repo = new AudiobookRepository(ctx.handle.db);
  author = await repo.findOrCreateAuthor({ name: "SQL subtitle author" });
  work = await repo.findOrCreateWork(author, { title: "SQL subtitle Work" });
  otherWork = await repo.findOrCreateWork(author, { title: "Other subtitle Work" });
  edition = await repo.createEdition({ workIdentityId: work, subtitle: "Original" });
  await repo.setManualLocks(edition, ["publisher", "isbn"]);
  authorize.mockClear();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await measured("database-cleanup", () => ctx.cleanup());
  if (retirementRoot) {
    const root = retirementRoot;
    retirementRoot = undefined;
    expect(path.dirname(root)).toBe(await realpath(tmpdir()));
    expect(path.basename(root).startsWith("mediarr-subtitle-retired-")).toBe(true);
    expect((await lstat(root)).isSymbolicLink()).toBe(false);
    expect(await realpath(root)).toBe(root);
    await measured("directory-cleanup", () => rm(root, { recursive: true, force: true }));
  }
});

// Actual journaled import, generated registration and raw native recycler. Multipart COPY plans
// cross 64 operations with fewer native retirements; browser acceptance separately covers 24 MOVEs.
// Audio generation and probing are synthetic here, not decoded-media acceptance.
async function retireOriginal(count = 2, sidecars = false) {
  const started = performance.now();
  const timing = (stage: string) => {
    if (process.env.MEDIARR_ACCEPTANCE_TRACE === "1")
      console.error(
        JSON.stringify({
          stage,
          count,
          sidecars,
          elapsedMs: Math.round(performance.now() - started),
        })
      );
  };
  const db = ctx.handle.db;
  retirementRoot = await mkdtemp(path.join(await realpath(tmpdir()), "mediarr-subtitle-retired-"));
  const library = path.join(retirementRoot, "library");
  await mkdir(library);
  await db
    .updateTable("audiobook_editions")
    .set({ total_duration_seconds: count * 60 })
    .where("identity_id", "=", edition)
    .execute();
  const timeline = Array.from({ length: count }, (_, idx) => ({
    idx,
    title: `Chapter ${idx + 1}`,
    startSeconds: idx * 60,
    endSeconds: (idx + 1) * 60,
    source: "manual" as const,
    locked: true,
    provenance: "disposable subtitle retirement fixture",
  }));
  await repo.setChapters(edition, timeline);
  const output = Buffer.from("synthetic subtitle retirement M4B, not decoded/native audio\n");
  const probeRunner = async (file: string) =>
    JSON.stringify({
      format: {
        format_name: file.endsWith(".m4b") ? "mov,mp4,m4a" : "mp3",
        duration: file.endsWith(".m4b") ? String(count * 60) : "60",
        tags: file.endsWith(".m4b")
          ? {
              title: "SQL subtitle Work",
              album: "SQL subtitle Work",
              artist: "SQL subtitle author",
              album_artist: "SQL subtitle author",
            }
          : { track: /part-(\d+)/.exec(file)![1]!, disc: "1" },
      },
      streams: [{ codec_type: "audio", codec_name: file.endsWith(".m4b") ? "aac" : "mp3" }],
      chapters: file.endsWith(".m4b")
        ? timeline.map((c) => ({
            start_time: String(c.startSeconds),
            end_time: String(c.endSeconds),
            tags: { title: c.title },
          }))
        : [],
    });
  const sourceFiles: { path: string }[] = [];
  for (let i = 1; i <= count; i++) {
    const file = path.join(retirementRoot, `part-${i}.mp3`);
    await writeFile(file, `disposable original ${i}\n`);
    sourceFiles.push({ path: file });
  }
  const authorizeMutate = async () => mintTestCapability("DB_MUTATE", "test.subtitle-retirement");
  const imported = await measured(`original-import-${count}-${sidecars}`, () =>
    new AudiobookImport(db, {
      libraryRoot: library,
      importPolicy: { preferHardlink: false, allowReflink: false, allowMove: count === 2 },
      probeRunner,
      authorizeWrite: testWriteAuthorizer(),
      authorizeMutate,
    }).importRepresentation(edition, {
      sourceFiles,
      description: sidecars ? "Disposable multipart retirement description" : null,
      sidecarPolicy: { opf: sidecars, desc: sidecars },
    })
  );
  expect(imported.status, imported.reason ?? "").toBe("imported");
  timing("original-imported");
  const bin = new RecycleBin(db, path.join(retirementRoot, "recycle"));
  const recycleFile = bin.recycleFile.bind(bin);
  if (process.env["MEDIARR_ACCEPTANCE_TRACE"] === "1")
    vi.spyOn(bin, "recycleFile").mockImplementation((...args) =>
      measured("native-recycle", () => recycleFile(...args))
    );
  const generated = await measured(`transform-${count}-${sidecars}`, () =>
    new AudiobookTransform(db, {
      libraryRoot: library,
      importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
      probeRunner,
      authorizeWrite: testWriteAuthorizer(),
      authorizeMutate,
      ffmpeg: async (args) => {
        if (args.includes("-version"))
          return { code: 0, stdout: "ffmpeg version fixture", stderr: "" };
        if (args.includes("-xerror"))
          expect(await readFile(args[args.indexOf("-i") + 1]!)).toEqual(output);
        else await writeFile(args.at(-1)!, output);
        return { code: 0, stdout: "", stderr: "" };
      },
      recycleBin: testRecycler(bin),
    }).toM4B(edition, imported.representationId!, { recycleSources: true })
  );
  expect(generated.status, generated.reason ?? "").toBe("generated");
  timing("generated-and-recycled");
  expect(generated.reconciliationRequired).toBeUndefined();
  expect(await repo.getRepresentation(imported.representationId!)).toBeUndefined();
  const receipts = await db.selectFrom("recycle_items").selectAll().orderBy("id").execute();
  expect(receipts).toHaveLength(count);
  for (const file of imported.files)
    await expect(lstat(file)).rejects.toMatchObject({ code: "ENOENT" });
  timing("retirement-fixture-ready");
  return { imported, generated, receipts, output, bin };
}

it("permits subtitle editing after exactly witnessed real source retirement without replay", async () => {
  const fixture = await retireOriginal();
  const current = await getAudiobookSubtitleMetadata(ctx.handle.db, edition);
  const before = await rows();
  const original = before.intents.find((i) => i.plan_id === fixture.imported.fulfillmentPlanId)!;
  const generated = before.intents.find((i) => i.plan_id === fixture.generated.fulfillmentPlanId)!;
  await assertRetiredOriginalImports(
    ctx.handle.db,
    edition,
    [
      {
        planId: original.plan_id,
        representationId: original.representation_id!,
        payload: JSON.parse(original.payload),
      },
    ],
    [
      {
        planId: generated.plan_id,
        representationId: generated.representation_id!,
        payload: parseGeneratedFulfillment(generated.payload),
      },
    ],
    { remainingBytes: 1_048_576 }
  );
  const execute = vi.spyOn(ImportExecutor.prototype, "execute");
  const recycle = vi.spyOn(RecycleBin.prototype, "recycleFile");
  const saved = await saveAudiobookSubtitleMetadata(
    ctx.handle.db,
    edition,
    current.revision,
    "After retirement",
    authorize
  );
  expect(saved.subtitle).toBe("After retirement");
  expect(saved.locked).toBe(true);
  const after = await rows();
  expect(after.intents).toEqual(before.intents);
  expect(after.journals).toEqual(before.journals);
  expect(
    await ctx.handle.db.selectFrom("recycle_items").selectAll().orderBy("id").execute()
  ).toEqual(fixture.receipts);
  expect(await readFile(fixture.generated.file!)).toEqual(fixture.output);
  expect(execute).not.toHaveBeenCalled();
  expect(recycle).not.toHaveBeenCalled();
});

it("permits publisher editing after exactly witnessed original retirement without replay", async () => {
  const f = await retireOriginal();
  const db = ctx.handle.db;
  const current = await getAudiobookPublisherMetadata(db, edition);
  const history = await retirementRows();
  const before = await rows();
  const execute = vi.spyOn(ImportExecutor.prototype, "execute");
  const recycle = vi.spyOn(RecycleBin.prototype, "recycleFile");
  const saved = await saveAudiobookPublisherMetadata(
    db,
    edition,
    current.revision,
    "Reviewed after retirement",
    authorize
  );
  expect(saved.publisher).toBe("Reviewed after retirement");
  expect(saved.locked).toBe(true);
  const date = await getAudiobookPublicationDateMetadata(db, edition);
  expect(
    await saveAudiobookPublicationDateMetadata(db, edition, date.revision, "2000-02-29", authorize)
  ).toMatchObject({ publicationDate: "2000-02-29", locked: true });
  const identity = await getAudiobookEditionIdentityMetadata(db, edition);
  expect(
    await saveAudiobookEditionIdentityMetadata(
      db,
      edition,
      identity.revision,
      { narrators: ["Reviewed retired reader"], language: "nl-BE", abridged: false },
      authorize
    )
  ).toMatchObject({ narrators: ["Reviewed retired reader"], language: "nl-BE", abridged: false });
  expect(await retirementRows()).toEqual(history);
  const after = await rows();
  expect(after.intents).toEqual(before.intents);
  expect(after.journals).toEqual(before.journals);
  expect(await readFile(f.generated.file!)).toEqual(f.output);
  expect(execute).not.toHaveBeenCalled();
  expect(recycle).not.toHaveBeenCalled();
});

it.each([
  "missing-receipt",
  "unfinished-retirement",
  "generated-journal",
  "oversized-payload",
] as const)(
  "holds publisher edits for %s retirement evidence without replay or raw oversized reads",
  async (change) => {
    const f = await retireOriginal(),
      db = ctx.handle.db;
    if (change === "missing-receipt")
      await db.deleteFrom("recycle_items").where("id", "=", f.receipts[0]!.id).execute();
    if (change === "unfinished-retirement")
      await db
        .updateTable("recycle_intents")
        .set({ state: "planned" })
        .where("id", "=", f.receipts[0]!.id)
        .execute();
    if (change === "generated-journal")
      await db
        .updateTable("file_operations")
        .set({ finished_at: null })
        .where("plan_id", "=", f.generated.fulfillmentPlanId!)
        .execute();
    if (change === "oversized-payload")
      await db
        .updateTable("audiobook_import_fulfillments")
        .set({ payload: `private-publisher-${"x".repeat(262144)}` })
        .where("plan_id", "=", f.imported.fulfillmentPlanId!)
        .execute();
    const current = await getAudiobookPublisherMetadata(db, edition);
    const before = await rows(),
      history = await retirementRows();
    let rawOversize = false;
    const observed = db.withPlugin({
      transformQuery: ({ node }) => node,
      async transformResult({ result }) {
        if (
          result.rows.some((row) =>
            Object.values(row).some(
              (value) => typeof value === "string" && value.startsWith("private-publisher-")
            )
          )
        )
          rawOversize = true;
        return result;
      },
    });
    const execute = vi.spyOn(ImportExecutor.prototype, "execute");
    const recycle = vi.spyOn(RecycleBin.prototype, "recycleFile");
    await expect(
      saveAudiobookPublisherMetadata(
        observed,
        edition,
        current.revision,
        "Must refuse incomplete retirement",
        authorize
      )
    ).rejects.toMatchObject({ statusCode: 409 });
    const date = await getAudiobookPublicationDateMetadata(observed, edition);
    await expect(
      saveAudiobookPublicationDateMetadata(observed, edition, date.revision, "2001-02", authorize)
    ).rejects.toMatchObject({ statusCode: 409, reason: "import-recovery-pending" });
    const identity = await getAudiobookEditionIdentityMetadata(observed, edition);
    await expect(
      saveAudiobookEditionIdentityMetadata(
        observed,
        edition,
        identity.revision,
        { narrators: ["Must refuse"] },
        authorize
      )
    ).rejects.toMatchObject({ statusCode: 409, reason: "import-recovery-pending" });
    expect(rawOversize).toBe(false);
    expect(await rows()).toEqual(before);
    expect(await retirementRows()).toEqual(history);
    expect(await readFile(f.generated.file!)).toEqual(f.output);
    expect(execute).not.toHaveBeenCalled();
    expect(recycle).not.toHaveBeenCalled();
  }
);

it("rolls back a publisher write when the final grant introduces pending import evidence", async () => {
  await retireOriginal();
  const db = ctx.handle.db;
  const current = await getAudiobookPublisherMetadata(db, edition);
  const before = await rows(),
    history = await retirementRows();
  let grants = 0;
  await expect(
    saveAudiobookPublisherMetadata(
      db,
      edition,
      current.revision,
      "Must roll back final-grant drift",
      async (trx) => {
        grants++;
        if (grants === 2) await pending(trx);
      }
    )
  ).rejects.toMatchObject({ statusCode: 409 });
  expect(grants).toBe(2);
  expect(await rows()).toEqual(before);
  expect(await retirementRows()).toEqual(history);
});

it("never hydrates a generated journal that outgrows its admitted readiness budget", async () => {
  const f = await retireOriginal(),
    db = ctx.handle.db;
  const plan = await db
    .selectFrom("import_plans")
    .selectAll()
    .where("id", "=", f.generated.fulfillmentPlanId!)
    .executeTakeFirstOrThrow();
  const current = await getAudiobookSubtitleMetadata(db, edition);
  const before = await retirementRows();
  let transaction: Db | undefined,
    injected = false,
    oversizedHydrated = false;
  const observed = db.withPlugin({
    transformQuery: ({ node }) => node,
    async transformResult({ result }) {
      if (
        !injected &&
        result.rows.some(
          (row) =>
            row.op_count === plan.op_count &&
            (typeof row.plan === "number" || typeof row.bytes === "number")
        )
      ) {
        injected = true;
        expect(transaction).toBeDefined();
        await transaction!
          .updateTable("import_plans")
          .set({ plan: plan.plan + " ".repeat(1_048_577 - Buffer.byteLength(plan.plan)) })
          .where("id", "=", plan.id)
          .execute();
      }
      if (
        result.rows.some(
          (row) => typeof row.plan === "string" && Buffer.byteLength(row.plan) > 1_048_576
        )
      )
        oversizedHydrated = true;
      return result;
    },
  });
  const execute = vi.spyOn(ImportExecutor.prototype, "execute");
  const recycle = vi.spyOn(RecycleBin.prototype, "recycleFile");
  await expect(
    saveAudiobookSubtitleMetadata(
      observed,
      edition,
      current.revision,
      "Must refuse journal growth",
      async (trx) => {
        transaction = trx;
      }
    )
  ).rejects.toMatchObject({ statusCode: 409, reason: "import-recovery-pending" });
  expect(injected).toBe(true);
  expect(oversizedHydrated).toBe(false);
  expect(await retirementRows()).toEqual(before);
  expect(execute).not.toHaveBeenCalled();
  expect(recycle).not.toHaveBeenCalled();
});

// These nine cases include 14 real anchored native retirements, not only the metadata operation.
// Measured preparation alone reaches 30s under parallel I/O; per-native-operation guards stay intact.
const multipartNativeFixtureBudgetMs = 60_000;
it.each([false, true])(
  "permits witnessed multipart retirement beyond the single-file journal ceiling (sidecars: %s)",
  async (sidecars) => {
    const fixture = await retireOriginal(14, sidecars);
    const plan = await ctx.handle.db
      .selectFrom("import_plans")
      .select(["op_count", "plan"])
      .where("id", "=", fixture.imported.fulfillmentPlanId!)
      .executeTakeFirstOrThrow();
    expect(plan.op_count).toBeGreaterThan(64);
    expect(
      JSON.parse(plan.plan)
        .files.slice(0, 14)
        .every((file: { strategy: string }) => file.strategy === "copy")
    ).toBe(true);
    const original = await ctx.handle.db
      .selectFrom("audiobook_import_fulfillments")
      .select("payload")
      .where("plan_id", "=", fixture.imported.fulfillmentPlanId!)
      .executeTakeFirstOrThrow();
    const payload = JSON.parse(original.payload);
    expect(payload.parts).toHaveLength(14);
    if (sidecars) expect(payload.targets).toHaveLength(16);
    else expect(payload.targets).toHaveLength(14);
    const current = await getAudiobookSubtitleMetadata(ctx.handle.db, edition);
    const history = await retirementRows();
    const execute = vi.spyOn(ImportExecutor.prototype, "execute");
    const recycle = vi.spyOn(RecycleBin.prototype, "recycleFile");
    expect(
      (
        await saveAudiobookSubtitleMetadata(
          ctx.handle.db,
          edition,
          current.revision,
          "Reviewed long audiobook",
          authorize
        )
      ).subtitle
    ).toBe("Reviewed long audiobook");
    const publisher = await getAudiobookPublisherMetadata(ctx.handle.db, edition);
    expect(
      (
        await saveAudiobookPublisherMetadata(
          ctx.handle.db,
          edition,
          publisher.revision,
          "Reviewed multipart publisher",
          authorize
        )
      ).publisher
    ).toBe("Reviewed multipart publisher");
    const date = await getAudiobookPublicationDateMetadata(ctx.handle.db, edition);
    expect(
      await saveAudiobookPublicationDateMetadata(
        ctx.handle.db,
        edition,
        date.revision,
        "2001-02",
        authorize
      )
    ).toMatchObject({ publicationDate: "2001-02", locked: true });
    const identity = await getAudiobookEditionIdentityMetadata(ctx.handle.db, edition);
    expect(
      await saveAudiobookEditionIdentityMetadata(
        ctx.handle.db,
        edition,
        identity.revision,
        { narrators: ["Reviewed multipart reader"], language: "en", abridged: null },
        authorize
      )
    ).toMatchObject({ narrators: ["Reviewed multipart reader"], language: "en", abridged: null });
    expect(await readFile(fixture.generated.file!)).toEqual(fixture.output);
    expect(await retirementRows()).toEqual(history);
    expect(execute).not.toHaveBeenCalled();
    expect(recycle).not.toHaveBeenCalled();
  },
  multipartNativeFixtureBudgetMs
);

it.each([
  "late-receipt",
  "missing-receipt",
  "duplicate-receipt",
  "late-state",
  "late-attempt",
  "late-field",
  "aggregate",
] as const)(
  "holds multipart retirement with %s evidence without raw oversized hydration",
  async (change) => {
    const fixture = await retireOriginal(14),
      db = ctx.handle.db;
    const steps = await db
      .selectFrom("file_operations")
      .selectAll()
      .where("plan_id", "=", fixture.imported.fulfillmentPlanId!)
      .orderBy("step_index")
      .execute();
    const places = steps.filter((step) => step.kind === "place");
    const last = places.at(-1)!;
    expect(last.step_index).toBeGreaterThan(64);
    if (["late-receipt", "missing-receipt", "duplicate-receipt"].includes(change)) {
      const expected = JSON.parse(last.expected);
      if (change === "late-receipt") expected.targetReceipt.sha256 = "0".repeat(64);
      if (change === "missing-receipt") delete expected.targetReceipt;
      if (change === "duplicate-receipt")
        expected.targetReceipt = JSON.parse(places[0]!.expected).targetReceipt;
      await db
        .updateTable("file_operations")
        .set({ expected: JSON.stringify(expected) })
        .where("id", "=", last.id)
        .execute();
    }
    if (change === "late-state")
      await db
        .updateTable("file_operations")
        .set({ state: "failed" })
        .where("id", "=", last.id)
        .execute();
    if (change === "late-attempt")
      await db
        .updateTable("file_operations")
        .set({ attempt: 1.5 })
        .where("id", "=", last.id)
        .execute();
    if (change === "late-field")
      await db
        .updateTable("file_operations")
        .set({ expected: `private-multipart-${"x".repeat(70000)}` })
        .where("id", "=", last.id)
        .execute();
    if (change === "aggregate")
      await db
        .updateTable("file_operations")
        .set({ error: `private-multipart-${"x".repeat(20000)}` })
        .where("plan_id", "=", fixture.imported.fulfillmentPlanId!)
        .execute();
    const current = await getAudiobookSubtitleMetadata(db, edition);
    const before = await rows(),
      history = await retirementRows();
    let rawOversize = false;
    const observed = db.withPlugin({
      transformQuery: ({ node }) => node,
      transformResult: async ({ result }) => {
        if (
          result.rows.some((row) =>
            Object.values(row).some(
              (value) => typeof value === "string" && value.startsWith("private-multipart-")
            )
          )
        )
          rawOversize = true;
        return result;
      },
    });
    const execute = vi.spyOn(ImportExecutor.prototype, "execute");
    const recycle = vi.spyOn(RecycleBin.prototype, "recycleFile");
    await expect(
      saveAudiobookSubtitleMetadata(
        observed,
        edition,
        current.revision,
        "Must refuse multipart history",
        authorize
      )
    ).rejects.toMatchObject({ statusCode: 409, reason: "import-recovery-pending" });
    expect(rawOversize).toBe(false);
    expect(await rows()).toEqual(before);
    expect(await retirementRows()).toEqual(history);
    expect(execute).not.toHaveBeenCalled();
    expect(recycle).not.toHaveBeenCalled();
  },
  multipartNativeFixtureBudgetMs
);

it.each(["restored", "purged"] as const)(
  "accepts known completed historical %s retirement without replay",
  async (state) => {
    const f = await retireOriginal();
    if (state === "restored") for (const receipt of f.receipts) await f.bin.restore(receipt.id);
    else {
      await ctx.handle.db
        .updateTable("recycle_items")
        .set({ retention_until: "2000-01-01T00:00:00.000Z" })
        .execute();
      expect(
        await f.bin.purgeExpired(await mintTestCapability("FILESYSTEM_DESTRUCTIVE", "test.purge"))
      ).toMatchObject({ purged: 2, needsReview: 0, failed: 0 });
    }
    const before = await retirementRows();
    const current = await getAudiobookSubtitleMetadata(ctx.handle.db, edition);
    expect(
      (
        await saveAudiobookSubtitleMetadata(
          ctx.handle.db,
          edition,
          current.revision,
          "Historical lifecycle",
          authorize
        )
      ).subtitle
    ).toBe("Historical lifecycle");
    expect(await retirementRows()).toEqual(before);
  }
);

it.each([
  { restored_at: "", purged_at: null },
  { restored_at: null, purged_at: "" },
  { restored_at: "", purged_at: "" },
  { restored_at: nowIso(), purged_at: "" },
  { restored_at: "", purged_at: nowIso() },
  { restored_at: nowIso(), purged_at: nowIso() },
  { restored_at: "invalid-date", purged_at: null },
])("holds malformed retirement lifecycle %j without changing history", async (lifecycle) => {
  const f = await retireOriginal();
  await ctx.handle.db
    .updateTable("recycle_items")
    .set(lifecycle)
    .where("id", "=", f.receipts[0]!.id)
    .execute();
  const current = await getAudiobookSubtitleMetadata(ctx.handle.db, edition);
  const before = await rows(),
    history = await retirementRows();
  await expect(
    saveAudiobookSubtitleMetadata(
      ctx.handle.db,
      edition,
      current.revision,
      "Must refuse malformed history",
      authorize
    )
  ).rejects.toMatchObject({ statusCode: 409, reason: "import-recovery-pending" });
  expect(await rows()).toEqual(before);
  expect(await retirementRows()).toEqual(history);
});

it.each([
  "missing-receipt",
  "planned-intent",
  "receipt-path",
  "intent-sha",
  "original-receipt",
  "duplicate-source",
  "duplicate-generation",
  "unknown-source",
  "orphan-generated",
  "retain-policy",
  "bad-generated-journal",
  "part-binding",
  "over-cap-journal",
  "oversize-journal",
] as const)("holds retired original with %s evidence and preserves it exactly", async (change) => {
  const f = await retireOriginal(),
    db = ctx.handle.db;
  const current = await getAudiobookSubtitleMetadata(db, edition);
  const intent = await db
    .selectFrom("audiobook_import_fulfillments")
    .selectAll()
    .where("plan_id", "=", f.generated.fulfillmentPlanId!)
    .executeTakeFirstOrThrow();
  const payload = parseGeneratedFulfillment(intent.payload);
  if (change === "missing-receipt")
    await db.deleteFrom("recycle_items").where("id", "=", f.receipts[0]!.id).execute();
  if (change === "planned-intent")
    await db
      .updateTable("recycle_intents")
      .set({ state: "planned" })
      .where("id", "=", f.receipts[0]!.id)
      .execute();
  if (change === "receipt-path")
    await db
      .updateTable("recycle_items")
      .set({ original_path: f.generated.file! })
      .where("id", "=", f.receipts[0]!.id)
      .execute();
  if (change === "intent-sha")
    await db
      .updateTable("recycle_intents")
      .set({ sha256: "0".repeat(64) })
      .where("id", "=", f.receipts[0]!.id)
      .execute();
  if (change === "original-receipt") {
    const step = await db
      .selectFrom("file_operations")
      .selectAll()
      .where("plan_id", "=", f.imported.fulfillmentPlanId!)
      .where("kind", "=", "place")
      .orderBy("step_index")
      .executeTakeFirstOrThrow();
    const expected = JSON.parse(step.expected);
    expected.targetReceipt.sha256 = "0".repeat(64);
    await db
      .updateTable("file_operations")
      .set({ expected: JSON.stringify(expected) })
      .where("id", "=", step.id)
      .execute();
  }
  if (change === "duplicate-source") {
    payload.generation.sources[1]!.path = payload.generation.sources[0]!.path;
    payload.generation.provenance.sourceFiles[1] = payload.generation.sources[0]!.path;
    await db
      .updateTable("audiobook_import_fulfillments")
      .set({ payload: JSON.stringify(payload) })
      .where("plan_id", "=", intent.plan_id)
      .execute();
  }
  if (change === "duplicate-generation") {
    // Adversarial SQL row, not a positive generated receipt: ambiguity must fail even with identical payload.
    const plan = await db
      .selectFrom("import_plans")
      .selectAll()
      .where("id", "=", intent.plan_id)
      .executeTakeFirstOrThrow();
    const id = randomUUID();
    await db
      .insertInto("import_plans")
      .values({ ...plan, id })
      .execute();
    await db
      .insertInto("audiobook_import_fulfillments")
      .values({ ...intent, plan_id: id })
      .execute();
  }
  if (change === "unknown-source")
    await sql`update audiobook_representations set source = 'unknown'
      where id = ${f.generated.representationId!}`.execute(db);
  if (change === "orphan-generated")
    await db
      .deleteFrom("audiobook_representations")
      .where("id", "=", f.generated.representationId!)
      .execute();
  if (change === "retain-policy") {
    payload.generation.sourcePolicy = "retain";
    await db
      .updateTable("audiobook_import_fulfillments")
      .set({ payload: JSON.stringify(payload) })
      .where("plan_id", "=", intent.plan_id)
      .execute();
  }
  if (change === "bad-generated-journal")
    await db
      .updateTable("import_plans")
      .set({ plan: "{}" })
      .where("id", "=", intent.plan_id)
      .execute();
  if (change === "part-binding")
    await db
      .updateTable("audiobook_parts")
      .set({ part_number: 2 })
      .where("representation_id", "=", f.generated.representationId!)
      .execute();
  if (change === "over-cap-journal")
    await db
      .updateTable("import_plans")
      .set({ op_count: 65 })
      .where("id", "=", f.imported.fulfillmentPlanId!)
      .execute();
  if (change === "oversize-journal")
    await db
      .updateTable("import_plans")
      .set({ plan: `private-large-journal-${"x".repeat(1_048_576)}` })
      .where("id", "=", f.imported.fulfillmentPlanId!)
      .execute();
  const before = await rows(),
    retained = await retirementRows();
  let hydratedOversize = false;
  const observed = db.withPlugin({
    transformQuery: ({ node }) => node,
    transformResult: async ({ result }) => {
      if (
        result.rows.some((row) =>
          Object.values(row).some(
            (v) => typeof v === "string" && v.startsWith("private-large-journal-")
          )
        )
      )
        hydratedOversize = true;
      return result;
    },
  });
  await expect(
    saveAudiobookSubtitleMetadata(observed, edition, current.revision, "Must refuse", authorize)
  ).rejects.toMatchObject({ statusCode: 409, reason: "import-recovery-pending" });
  expect(await rows()).toEqual(before);
  expect(await retirementRows()).toEqual(retained);
  expect(hydratedOversize).toBe(false);
  expect(await readFile(f.generated.file!)).toEqual(f.output);
});

it.each([1, 2])("rolls back grant %s drift of a retired source receipt", async (grant) => {
  const f = await retireOriginal(),
    db = ctx.handle.db;
  const current = await getAudiobookSubtitleMetadata(db, edition);
  const before = await rows(),
    retained = await retirementRows();
  let calls = 0;
  await expect(
    saveAudiobookSubtitleMetadata(db, edition, current.revision, "Must rollback", async (trx) => {
      if (++calls === grant)
        await trx
          .updateTable("recycle_intents")
          .set({ sha256: "0".repeat(64) })
          .where("id", "=", f.receipts[0]!.id)
          .execute();
    })
  ).rejects.toMatchObject({ statusCode: 409, reason: "import-recovery-pending" });
  expect(calls).toBe(grant);
  expect(await rows()).toEqual(before);
  expect(await retirementRows()).toEqual(retained);
});

const retirementRows = async () => ({
  intents: await ctx.handle.db.selectFrom("recycle_intents").selectAll().orderBy("id").execute(),
  receipts: await ctx.handle.db.selectFrom("recycle_items").selectAll().orderBy("id").execute(),
  operations: await ctx.handle.db.selectFrom("file_operations").selectAll().orderBy("id").execute(),
  representations: await ctx.handle.db
    .selectFrom("audiobook_representations")
    .selectAll()
    .orderBy("id")
    .execute(),
  parts: await ctx.handle.db.selectFrom("audiobook_parts").selectAll().orderBy("id").execute(),
});
const rows = async () => ({
  authors: await ctx.handle.db.selectFrom("authors").selectAll().orderBy("identity_id").execute(),
  editions: await ctx.handle.db
    .selectFrom("audiobook_editions")
    .selectAll()
    .orderBy("identity_id")
    .execute(),
  works: await ctx.handle.db.selectFrom("works").selectAll().orderBy("identity_id").execute(),
  identities: await ctx.handle.db
    .selectFrom("media_identities")
    .selectAll()
    .orderBy("id")
    .execute(),
  intents: await ctx.handle.db
    .selectFrom("audiobook_import_fulfillments")
    .selectAll()
    .orderBy("plan_id")
    .execute(),
  journals: await ctx.handle.db.selectFrom("import_plans").selectAll().orderBy("id").execute(),
});
// Deliberately SQL-only negative readiness records. These are not accepted placement receipts.
async function pending(db: Db, purpose: "original" | "generated" = "original", id = edition) {
  const plan = randomUUID(),
    now = nowIso();
  await db
    .insertInto("import_plans")
    .values({
      id: plan,
      status: "planned",
      plan: "{}",
      correlation_id: randomUUID(),
      created_at: now,
      updated_at: now,
      completed_at: null,
      error: null,
      op_count: 1,
    })
    .execute();
  await db
    .insertInto("audiobook_import_fulfillments")
    .values({
      plan_id: plan,
      edition_identity_id: id,
      payload: JSON.stringify({
        version: 1,
        ...(purpose === "generated" ? { purpose: "generated-m4b", bindingVersion: 2 } : {}),
      }),
      status: "pending",
      representation_id: null,
      created_at: now,
      completed_at: null,
    })
    .execute();
  return plan;
}
it("saves normalized subtitle, preserves every other lock and returns only the public contract", async () => {
  const current = await getAudiobookSubtitleMetadata(ctx.handle.db, edition);
  const saved = await saveAudiobookSubtitleMetadata(
    ctx.handle.db,
    edition,
    current.revision,
    "  New subtitle  ",
    authorize
  );
  expect(saved).toEqual({
    editionId: edition,
    workIdentityId: work,
    subtitle: "New subtitle",
    locked: true,
    revision: expect.stringMatching(/^[a-f0-9]{64}$/),
  });
  expect(saved.revision).not.toBe(current.revision);
  expect((await repo.getEditionRow(edition))!.manual_locks).toBe('["publisher","isbn","subtitle"]');
  expect(authorize).toHaveBeenCalledTimes(2);
  expect(await getAudiobookSubtitleMetadata(ctx.handle.db, edition)).toEqual(saved);
  expect(
    (await saveAudiobookSubtitleMetadata(ctx.handle.db, edition, saved.revision, null, authorize))
      .subtitle
  ).toBeNull();
});
it.each([
  "",
  " ",
  0,
  false,
  undefined,
  {},
  [],
  "x".repeat(501),
  "bad\nsubtitle",
  "bad\tsubtitle",
  "bad\u0000subtitle",
  "bad\u007fsubtitle",
  "bad\u0085subtitle",
])("refuses invalid new subtitle %j without changing metadata", async (value) => {
  const current = await getAudiobookSubtitleMetadata(ctx.handle.db, edition),
    before = await rows();
  await expect(
    saveAudiobookSubtitleMetadata(ctx.handle.db, edition, current.revision, value, authorize)
  ).rejects.toMatchObject({ statusCode: 400 });
  expect(await rows()).toEqual(before);
  expect(authorize).not.toHaveBeenCalled();
});
it("uses the raw 500 JavaScript-character limit before trimming, not a byte or code-point limit", () => {
  expect(validateAudiobookSubtitle("\u4e66".repeat(500))).toHaveLength(500);
  expect(() => validateAudiobookSubtitle(`  ${"\u4e66".repeat(500)}  `)).toThrow(
    AudiobookSubtitleError
  );
  expect(validateAudiobookSubtitle(` ${"x".repeat(498)} `)).toHaveLength(498);
  expect(validateAudiobookSubtitle("\ud83d\ude00".repeat(250))).toHaveLength(500);
  expect(() => validateAudiobookSubtitle("\ud83d\ude00".repeat(251))).toThrow(
    AudiobookSubtitleError
  );
});
it("refuses noncanonical stored subtitles without normalizing a GET response", async () => {
  await ctx.handle.db
    .updateTable("audiobook_editions")
    .set({ subtitle: " Original " })
    .where("identity_id", "=", edition)
    .execute();
  const before = await rows();
  await expect(getAudiobookSubtitleMetadata(ctx.handle.db, edition)).rejects.toMatchObject({
    statusCode: 409,
  });
  expect(await rows()).toEqual(before);
});
it.each(["not-a-revision", "a".repeat(64)])(
  "refuses invalid or stale revision %s",
  async (expected) => {
    const before = await rows();
    await expect(
      saveAudiobookSubtitleMetadata(ctx.handle.db, edition, expected, "New", authorize)
    ).rejects.toBeInstanceOf(AudiobookSubtitleError);
    expect(await rows()).toEqual(before);
    expect(authorize).not.toHaveBeenCalled();
  }
);
it.each([
  "not-json",
  '["publisher","publisher"]',
  '["unknown"]',
  "{}",
  `private-locks-${"x".repeat(3000)}`,
])("refuses malformed or oversized stored locks without raw hydration: %s", async (locks) => {
  await ctx.handle.db
    .updateTable("audiobook_editions")
    .set({ manual_locks: locks })
    .where("identity_id", "=", edition)
    .execute();
  let rawHydrated = false;
  const observed = ctx.handle.db.withPlugin({
    transformQuery: ({ node }) => node,
    transformResult: async ({ result }) => {
      if (
        result.rows.some((r) =>
          Object.values(r).some((v) => typeof v === "string" && v.startsWith("private-locks-"))
        )
      )
        rawHydrated = true;
      return result;
    },
  });
  await expect(getAudiobookSubtitleMetadata(observed, edition)).rejects.toMatchObject({
    statusCode: 409,
  });
  expect(rawHydrated).toBe(false);
});
it.each(["original", "generated"] as const)(
  "holds meaningful changes for pending %s intent",
  async (purpose) => {
    const current = await getAudiobookSubtitleMetadata(ctx.handle.db, edition);
    await pending(ctx.handle.db, purpose);
    const before = await rows();
    await expect(
      saveAudiobookSubtitleMetadata(ctx.handle.db, edition, current.revision, "Changed", authorize)
    ).rejects.toMatchObject({ statusCode: 409, reason: "import-recovery-pending" });
    expect(await rows()).toEqual(before);
  }
);
it("permits an already-locked exact no-op with pending evidence but still checks both current grants", async () => {
  await repo.setManualLocks(edition, ["publisher", "isbn", "subtitle"]);
  const current = await getAudiobookSubtitleMetadata(ctx.handle.db, edition);
  await pending(ctx.handle.db, "generated");
  const before = await rows();
  expect(
    await saveAudiobookSubtitleMetadata(
      ctx.handle.db,
      edition,
      current.revision,
      "Original",
      authorize
    )
  ).toEqual(current);
  expect(authorize).toHaveBeenCalledTimes(2);
  expect(await rows()).toEqual(before);
});
it("does not hold another Edition's pending intent", async () => {
  const sibling = await repo.createEdition({ workIdentityId: work });
  await pending(ctx.handle.db, "original", sibling);
  const current = await getAudiobookSubtitleMetadata(ctx.handle.db, edition);
  expect(
    (
      await saveAudiobookSubtitleMetadata(
        ctx.handle.db,
        edition,
        current.revision,
        "Changed",
        authorize
      )
    ).subtitle
  ).toBe("Changed");
});
it.each(
  ([1, 2] as const).flatMap((grant) =>
    (
      [
        "subtitle",
        "locks",
        "kind",
        "work",
        "author",
        "work-title",
        "author-name",
        "intent",
      ] as const
    ).map((change) => ({
      grant,
      change,
    }))
  )
)("rolls back grant $grant DML changing $change", async ({ grant, change }) => {
  const current = await getAudiobookSubtitleMetadata(ctx.handle.db, edition),
    before = await rows();
  let calls = 0;
  await expect(
    saveAudiobookSubtitleMetadata(
      ctx.handle.db,
      edition,
      current.revision,
      "Reviewed",
      async (trx) => {
        if (++calls !== grant) return;
        if (change === "subtitle")
          await trx
            .updateTable("audiobook_editions")
            .set({ subtitle: "Unreviewed" })
            .where("identity_id", "=", edition)
            .execute();
        if (change === "locks")
          await trx
            .updateTable("audiobook_editions")
            .set({ manual_locks: "[]" })
            .where("identity_id", "=", edition)
            .execute();
        if (change === "kind")
          await trx
            .updateTable("media_identities")
            .set({ kind: "work" })
            .where("id", "=", edition)
            .execute();
        if (change === "work")
          await trx
            .updateTable("audiobook_editions")
            .set({ work_identity_id: otherWork })
            .where("identity_id", "=", edition)
            .execute();
        if (change === "author")
          await trx
            .updateTable("works")
            .set({ author_identity_id: "missing-author" })
            .where("identity_id", "=", work)
            .execute();
        if (change === "work-title")
          await trx
            .updateTable("works")
            .set({ title: "Unreviewed work title" })
            .where("identity_id", "=", work)
            .execute();
        if (change === "author-name")
          await trx
            .updateTable("authors")
            .set({ name: "Unreviewed author name" })
            .where("identity_id", "=", author)
            .execute();
        if (change === "intent") await pending(trx, "generated");
      }
    )
  ).rejects.toThrow();
  expect(calls).toBe(grant);
  expect(await rows()).toEqual(before);
});
it("rolls back a subtitle-write trigger that changes identity kind", async () => {
  const current = await getAudiobookSubtitleMetadata(ctx.handle.db, edition);
  await sql`create trigger subtitle_kind_drift after update of subtitle on audiobook_editions
    when new.identity_id = ${sql.lit(edition)} begin update media_identities set kind = 'work' where id = ${sql.lit(edition)}; end`.execute(
    ctx.handle.db
  );
  const before = await rows();
  await expect(
    saveAudiobookSubtitleMetadata(ctx.handle.db, edition, current.revision, "Changed", authorize)
  ).rejects.toThrow();
  expect(await rows()).toEqual(before);
});
it("requires a valid parent kind and rejects a missing Edition", async () => {
  await expect(getAudiobookSubtitleMetadata(ctx.handle.db, randomUUID())).rejects.toMatchObject({
    statusCode: 404,
  });
  await ctx.handle.db
    .updateTable("media_identities")
    .set({ kind: "author" })
    .where("id", "=", work)
    .execute();
  await expect(getAudiobookSubtitleMetadata(ctx.handle.db, edition)).rejects.toMatchObject({
    statusCode: 409,
  });
});

it("never hydrates an oversized retained payload and leaves its inconsistent evidence untouched", async () => {
  const current = await getAudiobookSubtitleMetadata(ctx.handle.db, edition);
  const plan = await pending(ctx.handle.db);
  const payload = `private-subtitle-payload-${"x".repeat(262144)}`;
  await ctx.handle.db
    .updateTable("audiobook_import_fulfillments")
    .set({ payload, status: "completed", completed_at: nowIso() })
    .where("plan_id", "=", plan)
    .execute();
  const before = await rows();
  let rawHydrated = false;
  const observed = ctx.handle.db.withPlugin({
    transformQuery: ({ node }) => node,
    transformResult: async ({ result }) => {
      if (
        result.rows.some((row) =>
          Object.values(row).some(
            (value) => typeof value === "string" && value.startsWith("private-subtitle-payload-")
          )
        )
      )
        rawHydrated = true;
      return result;
    },
  });
  await expect(
    saveAudiobookSubtitleMetadata(observed, edition, current.revision, "Changed", authorize)
  ).rejects.toMatchObject({ statusCode: 409 });
  expect(rawHydrated).toBe(false);
  expect(await rows()).toEqual(before);
});

it("rechecks pending evidence inserted by the actual subtitle update, before the final grant commits", async () => {
  const current = await getAudiobookSubtitleMetadata(ctx.handle.db, edition),
    before = await rows();
  const plan = randomUUID(),
    now = nowIso();
  await sql`create trigger subtitle_pending_drift after update of subtitle on audiobook_editions
    when new.identity_id = ${sql.lit(edition)} begin
    insert into import_plans (id, status, plan, op_count, correlation_id, created_at, updated_at, completed_at, error)
      values (${sql.lit(plan)}, 'planned', '{}', 1, ${sql.lit(plan)}, ${sql.lit(now)}, ${sql.lit(now)}, null, null);
    insert into audiobook_import_fulfillments (plan_id, edition_identity_id, payload, status, representation_id, created_at, completed_at)
      values (${sql.lit(plan)}, ${sql.lit(edition)}, '{}', 'pending', null, ${sql.lit(now)}, null);
    end`.execute(ctx.handle.db);
  await expect(
    saveAudiobookSubtitleMetadata(ctx.handle.db, edition, current.revision, "Changed", authorize)
  ).rejects.toMatchObject({ statusCode: 409 });
  expect(authorize).toHaveBeenCalledTimes(2);
  expect(await rows()).toEqual(before);
});
