import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import AdmZip from "adm-zip";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso, sql } from "@mediarr/database";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { BookRepository } from "@mediarr/domain";
import { BookImporter } from "@mediarr/books";
import { ImportExecutor } from "@mediarr/storage";
import { testWriteAuthorizer } from "@mediarr/storage/testing";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import {
  BOOK_PLACEMENT_EXECUTING_STALE_MS,
  BOOK_PLACEMENT_SETTLE_MS,
  findInterruptedBookPlacements,
  VERIFY_FAILED,
  VERIFY_MISSING,
} from "./services/bookPlacementRecovery.js";
import { registerPrivateCorrelation } from "./services/adultScope.js";

/**
 * Ledger #282 — general Book post-placement recovery. A Work-scoped/direct Book import places its
 * bytes through the File Operation Journal and only then registers inventory, ownership and the
 * Edition/format binding. These cases stop the import at each follow-through step after placement
 * and prove the journal-derived recovery is detected without writes, offered only for the existing
 * reviewed explicit binding, never re-runs the mover and never guesses an Edition.
 */

type Candidate = {
  id: string;
  status: string;
  domain: string | null;
  relativePath: string | null;
  reason: string | null;
  origin: string;
  bookImport: { kind: string; journalStatus: string } | null;
};

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length) await cleanups.pop()!();
});

function epub(title: string): Buffer {
  const zip = new AdmZip();
  zip.addFile("mimetype", Buffer.from("application/epub+zip"));
  zip.addFile(
    "META-INF/container.xml",
    Buffer.from('<container><rootfiles><rootfile full-path="content.opf"/></rootfiles></container>')
  );
  zip.addFile(
    "content.opf",
    Buffer.from(
      `<package xmlns:dc="http://purl.org/dc/elements/1.1/"><metadata><dc:title>${title}</dc:title><dc:creator>Placement Author</dc:creator><dc:language>en</dc:language></metadata></package>`
    )
  );
  return zip.toBuffer();
}

async function fixture(options: { nestedAdult?: boolean } = {}) {
  const ctx = await createSqliteTestDb(), db = ctx.handle.db;
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(path.join(temp, "mediarr-book-placement-recovery-"));
  const loaded = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: root, MEDIARR_LOG_LEVEL: "error" });
  const bookRoot = path.join(root, "media", "books");
  const config = options.nestedAdult
    ? { ...loaded, mediaRoots: { ...loaded.mediaRoots, book: bookRoot, adult: path.join(bookRoot, "private") } }
    : loaded;
  const runtime = createRuntime(db, {
    dataDir: root, pollMs: 10, ...(options.nestedAdult ? { appConfig: config } : {}),
  });
  const app = await buildApp({ config, dbHandle: ctx.handle, runtime, webDistDir: path.join(root, "no-web") });
  await app.ready();
  cleanups.push(async () => {
    await runtime.stop();
    await app.close();
    await ctx.cleanup();
    if (path.dirname(root) !== temp || !path.basename(root).startsWith("mediarr-book-placement-recovery-"))
      throw new Error("Unsafe Book placement recovery cleanup");
    await rm(root, { recursive: true, force: true });
  });
  const setup = await app.inject({
    method: "POST", url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "correct-horse-battery" },
  });
  const cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
  const api = (method: "GET" | "POST" | "PUT", url: string, body?: unknown) =>
    app.inject({ method, url: `/api/v1${url}`, headers: { cookie }, ...(body ? { payload: body as object } : {}) });
  expect((await api("PUT", "/operations/observe", { enabled: false })).statusCode).toBe(200);
  const library = runtime.workbench.roots().find((entry) => entry.domain === "book" && entry.kind === "library")!.path;
  await mkdir(library, { recursive: true });
  const books = new BookRepository(db);
  const authorId = await books.createAuthor({ name: "Placement Author" });
  const workId = await books.addWork(authorId, { title: "Placement Title" });
  const editionId = await books.addEdition(workId, { kind: "ebook", language: "en" });
  const targetId = randomUUID(), now = nowIso();
  await db.insertInto("book_format_targets").values({
    id: targetId, work_identity_id: workId, edition_id: editionId, format: "epub", requirement: "required",
    monitored: 1, state: "wanted", fulfilled_asset_id: null, last_evaluated_at: null, created_at: now, updated_at: now,
  }).execute();

  /** Run one real unpinned import whose follow-through optionally fails after the placement step. */
  const importBook = async (title: string, failOn: "file_assets" | "edition_format_assets" | null, pinned = false) => {
    const source = path.join(root, `${title}.epub`), original = epub("Placement Title");
    await writeFile(source, original);
    if (failOn)
      await sql.raw(`CREATE TRIGGER placement_fixture_failure BEFORE INSERT ON ${failOn}
        BEGIN SELECT RAISE(ABORT, 'fixture post-placement failure'); END`).execute(db);
    try {
      const result = await new BookImporter(db, {
        libraryRoot: library,
        importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
        preserveSource: false,
        authorizeWrite: testWriteAuthorizer(),
        authorizeMetadata: (trx) => runtime.authorizeDatabaseMutation(trx ?? db, "books.import.fulfill"),
        extractCover: false,
      }).import(source, pinned ? { editionId, workIdentityId: workId } : { workIdentityId: workId });
      return { result, original };
    } finally {
      if (failOn) await sql`DROP TRIGGER placement_fixture_failure`.execute(db);
    }
  };
  /** Age the journal past the importer's own settle window, as a real interruption would be. */
  const age = async (planId: string, ms: number, status?: "executing") => {
    await db.updateTable("import_plans")
      .set({ updated_at: new Date(Date.now() - ms).toISOString(), ...(status ? { status } : {}) })
      .where("id", "=", planId).execute();
  };
  const list = async () => {
    const response = await api("GET", "/workbench/unregistered-media");
    expect(response.statusCode, response.body).toBe(200);
    expect(response.body).not.toContain(root);
    return response.json() as { scannedAt: string | null; summary: Record<string, number>; candidates: Candidate[] };
  };
  const journalCandidates = async () => (await list()).candidates.filter((candidate) => candidate.bookImport !== null);
  const snapshot = async () => ({
    files: await db.selectFrom("file_assets").selectAll().orderBy("id").execute(),
    mappings: await db.selectFrom("edition_format_assets").selectAll().execute(),
    claims: await db.selectFrom("ownership_claims").selectAll().orderBy("id").execute(),
    targets: await db.selectFrom("book_format_targets").selectAll().orderBy("id").execute(),
    editions: await db.selectFrom("book_editions").selectAll().orderBy("id").execute(),
    journals: await db.selectFrom("import_plans").selectAll().orderBy("id").execute(),
    operations: await db.selectFrom("file_operations").selectAll().orderBy("plan_id").orderBy("step_index").execute(),
    jobs: await db.selectFrom("jobs").selectAll().execute(),
    events: await db.selectFrom("events").select(["type"]).execute(),
  });
  /**
   * A journaled Book placement written exactly as the executor's step layout describes it
   * (`packages/storage/src/executor.ts` importOperationsForPlan), with a chosen final verify state.
   */
  const synth = async (name: string, opts: {
    kind?: "hardlink" | "copy" | "reflink";
    verify?: "done" | "pending" | "needs_review" | "failed";
    status?: "completed" | "failed" | "needs_review" | "executing";
    ageMs?: number;
    dir?: string;
    correlationId?: string;
  } = {}) => {
    const kind = opts.kind ?? "hardlink";
    const target = path.join(opts.dir ?? library, "Synthetic", `${name}.epub`);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, epub(`Synthetic ${name}`));
    const object = await lstat(target, { bigint: true });
    const planId = randomUUID(), at = new Date(Date.now() - (opts.ageMs ?? BOOK_PLACEMENT_SETTLE_MS + 60_000)).toISOString();
    const expected = (extra: Record<string, unknown> = {}) => JSON.stringify({
      sizeBytes: Number(object.size), quickHash: "synthetic", strategy: kind === "reflink" ? "reflink" : kind,
      sourceInode: kind === "hardlink" ? String(object.ino) : "1", sourceDevice: String(object.dev), sourceType: "file", ...extra,
    });
    const source = path.join(root, `${name}.source.epub`), partial = `${target}.mediarr-partial`;
    const steps: { kind: "mkdir" | "hardlink" | "copy" | "reflink" | "verify" | "place"; source: string | null; target: string; expected: string; final?: boolean }[] =
      [{ kind: "mkdir", source: null, target: path.dirname(target), expected: expected() }];
    if (kind === "hardlink") steps.push({ kind: "hardlink", source, target, expected: expected() });
    if (kind === "reflink")
      steps.push({ kind: "reflink", source, target, expected: expected() },
        { kind: "verify", source, target, expected: expected(), final: true });
    if (kind === "copy")
      steps.push({ kind: "copy", source, target, expected: expected() },
        { kind: "verify", source, target: partial, expected: expected() },
        { kind: "place", source, target, expected: expected({ placeMode: "partial" }) },
        { kind: "verify", source, target, expected: expected(), final: true });
    await db.insertInto("import_plans").values({
      id: planId, status: opts.status ?? "failed", plan: JSON.stringify({ id: planId }),
      correlation_id: opts.correlationId ?? randomUUID(), created_at: at, updated_at: at,
      completed_at: null, error: null, op_count: steps.length,
    }).execute();
    for (const [index, step] of steps.entries()) {
      const state = step.final ? (opts.verify ?? "done") : "done";
      await db.insertInto("file_operations").values({
        id: randomUUID(), plan_id: planId, step_index: index, kind: step.kind, source_path: step.source,
        target_path: step.target, expected: step.expected, state, attempt: state === "pending" ? 0 : 1,
        started_at: state === "pending" ? null : at, finished_at: state === "pending" ? null : at, error: null,
      }).execute();
    }
    return { planId, target };
  };
  return { db, runtime, api, root, library, workId, editionId, targetId, importBook, age, list, journalCandidates, snapshot, synth };
}

describe("general Book post-placement recovery", () => {
  it.each(["file_assets", "edition_format_assets"] as const)(
    "detects a placement interrupted at %s, binds it once through review and never replays the mover",
    async (step) => {
      const f = await fixture();
      const { result, original } = await f.importBook("Interrupted Placement", step);
      expect(result.status, result.reason ?? "").toBe("failed");
      expect(result.reason).toMatch(/post-placement failure/);
      const planId = result.importPlanId!, target = result.targetPath!;
      expect(await readFile(target)).toEqual(original);
      const journal = await f.db.selectFrom("import_plans").select("status").where("id", "=", planId).executeTakeFirstOrThrow();
      expect(journal.status).toBe("completed");
      await f.age(planId, BOOK_PLACEMENT_SETTLE_MS + 60_000);

      const before = await f.snapshot();
      const listed = await f.list();
      expect(listed.scannedAt).toBeNull();
      expect(listed.summary.interruptedBookImports).toBe(1);
      const [candidate, ...rest] = await f.journalCandidates();
      expect(rest).toEqual([]);
      expect(candidate).toMatchObject({
        status: "available", domain: "book", origin: "book_import_journal",
        bookImport: { kind: "book_import_journal", journalStatus: "completed" }, reason: null,
      });
      expect(candidate!.relativePath).toBe(path.relative(f.library, target).split(path.sep).join("/"));
      // Detection and review are read-only: no inventory, ownership, identity, job or audit change.
      const targets = await f.api("GET", `/workbench/unregistered-media/${encodeURIComponent(candidate!.id)}/targets?query=${encodeURIComponent("Placement Title")}`);
      expect(targets.statusCode, targets.body).toBe(200);
      expect(targets.json().targets).toContainEqual(expect.objectContaining({ id: f.targetId }));
      const preflight = await f.api("GET", "/workbench/restore-rebuild/preflight");
      expect(preflight.statusCode, preflight.body).toBe(200);
      expect(preflight.json().categories.reviewOnlyUnregistered).toMatchObject({
        count: 1, interruptedBookImports: 1, interruptedBookImportsTruncated: false,
        // Journal findings never inflate (and so never mask) the Integrity truncation evaluation.
        evaluation: { observedUniquePaths: 0, evaluatedCandidates: 0, truncated: false },
      });
      expect(await f.snapshot()).toEqual(before);

      const mover = vi.spyOn(ImportExecutor.prototype, "execute");
      const objectBefore = await lstat(target, { bigint: true });
      const bound = await f.api("POST", `/workbench/unregistered-media/${encodeURIComponent(candidate!.id)}/bind`, { targetId: f.targetId });
      expect(bound.statusCode, bound.body).toBe(200);
      expect(bound.json()).toMatchObject({ status: "bound", domain: "book", mediaBytesMutated: false });
      // An uncertain-ACK retry reuses the same binding instead of reporting drift or binding twice.
      const retry = await f.api("POST", `/workbench/unregistered-media/${encodeURIComponent(candidate!.id)}/bind`, { targetId: f.targetId });
      expect(retry.statusCode, retry.body).toBe(200);
      expect(retry.json()).toMatchObject({ status: "already-bound", domain: "book" });
      expect(mover).not.toHaveBeenCalled();

      const after = await f.snapshot();
      expect(after.files).toHaveLength(1);
      expect(after.files[0]).toMatchObject({ path: target, missing_since: null });
      expect(after.mappings).toEqual([expect.objectContaining({ edition_id: f.editionId, format: "epub", file_asset_id: after.files[0]!.id })]);
      expect(after.claims.filter((claim) => claim.active === 1 && claim.owner_kind === "library")).toHaveLength(1);
      expect(after.targets.find((row) => row.id === f.targetId)).toMatchObject({ state: "fulfilled", fulfilled_asset_id: after.files[0]!.id });
      expect(after.editions).toEqual(before.editions);
      expect(after.journals).toEqual(before.journals);
      expect(after.operations).toEqual(before.operations);
      expect(await readFile(target)).toEqual(original);
      const objectAfter = await lstat(target, { bigint: true });
      expect([objectAfter.dev, objectAfter.ino, objectAfter.size]).toEqual([objectBefore.dev, objectBefore.ino, objectBefore.size]);
      // Recovered placements are shown as registered, then nothing remains to offer.
      const recovered = await f.list();
      expect(recovered.candidates.filter((item) => item.bookImport).map((item) => item.status)).toEqual(["registered"]);
      expect(recovered.summary.interruptedBookImports).toBe(0);
      expect(await findInterruptedBookPlacements(f.db, f.runtime.workbench.roots(), {
        now: new Date(Date.now() + 2 * 60 * 60 * 1000),
      })).toEqual({ placements: [], truncated: false });
    }
  );

  it("recovers a placement whose process stopped before the journal completed, but not one still running", async () => {
    const f = await fixture();
    const { result } = await f.importBook("Executing Placement", "edition_format_assets");
    const planId = result.importPlanId!;
    await f.age(planId, BOOK_PLACEMENT_EXECUTING_STALE_MS - 5 * 60_000, "executing");
    const settling = await f.journalCandidates();
    expect(settling).toEqual([expect.objectContaining({
      status: "stale", relativePath: null, sizeBytes: null, deviceId: null, inode: null,
      bookImport: { kind: "book_import_journal", journalStatus: "executing", settling: true },
    })]);
    expect(settling[0]!.reason).toMatch(/still be finishing/);
    const refused = await f.api("POST", `/workbench/unregistered-media/${encodeURIComponent(settling[0]!.id)}/bind`, { targetId: f.targetId });
    expect(refused.statusCode, refused.body).toBe(409);
    expect(await f.db.selectFrom("file_assets").select("id").execute()).toEqual([]);

    await f.age(planId, BOOK_PLACEMENT_EXECUTING_STALE_MS + 60_000, "executing");
    expect(await f.journalCandidates()).toEqual([expect.objectContaining({
      status: "available", bookImport: { kind: "book_import_journal", journalStatus: "executing", settling: false },
    })]);
  });

  it("does not offer a placement that is still inside the importer's settle window", async () => {
    const f = await fixture();
    await f.importBook("Fresh Placement", "file_assets");
    const [candidate] = await f.journalCandidates();
    expect(candidate).toMatchObject({ status: "stale", origin: "book_import_journal" });
    expect(candidate!.reason).toMatch(/still be finishing/);
  });

  it("reports a replaced object as review-only and never offers it for binding from the journal", async () => {
    const f = await fixture();
    const { result } = await f.importBook("Replaced Placement", "edition_format_assets");
    const target = result.targetPath!;
    await f.age(result.importPlanId!, BOOK_PLACEMENT_SETTLE_MS + 60_000);
    const placedBytes = await readFile(target);
    const originalIdentity = await lstat(target, { bigint: true });
    await rename(target, `${target}.before-replacement`);
    await writeFile(target, placedBytes);
    expect((await lstat(target, { bigint: true })).ino).not.toBe(originalIdentity.ino);
    const [candidate] = await f.journalCandidates();
    expect(candidate).toMatchObject({ status: "stale", origin: "book_import_journal" });
    expect(candidate!.reason).toMatch(/no longer matches its Book import journal/);
    // Held journal findings expose no identity evidence, exactly like stale Integrity findings.
    expect(candidate).toMatchObject({ rootId: null, domain: null, relativePath: null, sizeBytes: null, mtime: null });
    const before = await f.snapshot();
    const refused = await f.api("POST", `/workbench/unregistered-media/${encodeURIComponent(candidate!.id)}/bind`, { targetId: f.targetId });
    expect(refused.statusCode, refused.body).toBe(409);
    expect(await f.snapshot()).toEqual(before);
    expect(await readFile(target)).toEqual(placedBytes);
  });

  it("ignores a successful import", async () => {
    const f = await fixture();
    const ok = await f.importBook("Successful Placement", null);
    expect(ok.result.status, ok.result.reason ?? "").toBe("imported");
    // An ordinary older import: its inventory was registered moments after its journal completed.
    await f.age(ok.result.importPlanId!, BOOK_PLACEMENT_SETTLE_MS + 60_000);
    await f.db.updateTable("file_assets")
      .set({ created_at: new Date(Date.now() - BOOK_PLACEMENT_SETTLE_MS - 59_000).toISOString() }).execute();
    expect(await f.journalCandidates()).toEqual([]);
    expect(await findInterruptedBookPlacements(f.db, f.runtime.workbench.roots())).toEqual({ placements: [], truncated: false });
  });

  it("ignores a placement that was later removed from the library", async () => {
    const f = await fixture();
    const removed = await f.importBook("Removed Placement", "file_assets");
    await f.age(removed.result.importPlanId!, BOOK_PLACEMENT_SETTLE_MS + 60_000);
    await rm(removed.result.targetPath!);
    expect(await f.journalCandidates()).toEqual([]);
  });

  it("leaves a pinned import to its original-intent recovery on Book detail", async () => {
    const f = await fixture();
    const pinned = await f.importBook("Pinned Placement", "file_assets", true);
    expect(pinned.result.status, pinned.result.reason ?? "").toBe("failed");
    await f.age(pinned.result.importPlanId!, BOOK_PLACEMENT_SETTLE_MS + 60_000);
    expect(await f.db.selectFrom("book_import_fulfillments").select("plan_id")
      .where("plan_id", "=", pinned.result.importPlanId!).execute()).toHaveLength(1);
    expect(await f.journalCandidates()).toEqual([]);
    expect(await findInterruptedBookPlacements(f.db, f.runtime.workbench.roots())).toEqual({ placements: [], truncated: false });
  });

  it("annotates an Integrity finding the journal explains instead of listing it twice, and keeps Observe closed", async () => {
    const f = await fixture();
    const { result } = await f.importBook("Integrity Placement", "edition_format_assets");
    await f.age(result.importPlanId!, BOOK_PLACEMENT_SETTLE_MS + 60_000);
    const now = nowIso();
    await f.db.insertInto("app_settings").values({
      key: "integrity.lastReport",
      value: JSON.stringify({ scannedAt: now, unknownFiles: [result.targetPath!] }),
      updated_at: now,
    }).execute();
    const listed = await f.list();
    expect(listed.candidates).toEqual([expect.objectContaining({
      status: "available", origin: "integrity",
      bookImport: { kind: "book_import_journal", journalStatus: "completed", settling: false },
    })]);
    // Integrity owns this finding; only journal-origin findings count as interrupted imports.
    expect(listed.summary).toMatchObject({ observed: 1, available: 1, interruptedBookImports: 0 });

    expect((await f.api("PUT", "/operations/observe", { enabled: true })).statusCode).toBe(200);
    const before = await f.snapshot();
    expect((await f.list()).candidates).toHaveLength(1);
    const blocked = await f.api("POST", `/workbench/unregistered-media/${encodeURIComponent(listed.candidates[0]!.id)}/bind`, { targetId: f.targetId });
    expect(blocked.statusCode, blocked.body).toBe(503);
    expect(blocked.json().code).toBe("EFFECT_DENIED");
    const after = await f.snapshot();
    expect({ ...after, events: undefined }).toEqual({ ...before, events: undefined });
  });
});

describe("Book post-placement journal proof", () => {
  const scan = (f: Awaited<ReturnType<typeof fixture>>, options: Parameters<typeof findInterruptedBookPlacements>[2] = {}) =>
    findInterruptedBookPlacements(f.db, f.runtime.workbench.roots(), options);

  it("offers a hardlink placement on its source inode alone and holds a different inode", async () => {
    const f = await fixture();
    const { planId, target } = await f.synth("Linked", { kind: "hardlink" });
    expect((await scan(f)).placements).toEqual([expect.objectContaining({ planId, mismatch: null })]);
    const bytes = await readFile(target);
    const originalIdentity = await lstat(target, { bigint: true });
    await rename(target, `${target}.before-replacement`);
    await writeFile(target, bytes);
    expect((await lstat(target, { bigint: true })).ino).not.toBe(originalIdentity.ino);
    expect((await scan(f)).placements).toEqual([
      expect.objectContaining({ planId, mismatch: expect.stringMatching(/no longer matches/) }),
    ]);
  });

  it.each([
    ["copy", "done", null],
    ["copy", "needs_review", VERIFY_FAILED],
    ["copy", "failed", VERIFY_FAILED],
    ["copy", "pending", VERIFY_MISSING],
    ["reflink", "done", null],
    ["reflink", "needs_review", VERIFY_FAILED],
    ["reflink", "pending", VERIFY_MISSING],
  ] as const)("requires the %s placement's final verify step (verify %s)", async (kind, verify, reason) => {
    const f = await fixture();
    const status = verify === "done" ? "completed" : verify === "pending" ? "executing" : "needs_review";
    const { planId } = await f.synth(`${kind}-${verify}`, {
      kind, verify, status, ageMs: BOOK_PLACEMENT_EXECUTING_STALE_MS + 60_000,
    });
    expect((await scan(f)).placements).toEqual([expect.objectContaining({ planId, mismatch: reason })]);
    const [candidate] = await f.journalCandidates();
    if (reason === null) expect(candidate).toMatchObject({ status: "available", reason: null });
    else {
      expect(candidate).toMatchObject({ status: "stale", reason, relativePath: null, sizeBytes: null });
      const refused = await f.api("POST", `/workbench/unregistered-media/${encodeURIComponent(candidate!.id)}/bind`, { targetId: f.targetId });
      expect(refused.statusCode, refused.body).toBe(409);
      expect(await f.db.selectFrom("file_assets").select("id").execute()).toEqual([]);
    }
  });

  it("holds a same-size corrupt copy whose final verification needs review", async () => {
    const f = await fixture();
    const { target } = await f.synth("Corrupt", { kind: "copy", verify: "needs_review", status: "needs_review" });
    const original = await readFile(target);
    await writeFile(target, Buffer.alloc(original.length, 0x41));
    const [candidate] = await f.journalCandidates();
    expect(candidate).toMatchObject({ status: "stale", reason: VERIFY_FAILED });
  });

  it("holds a real same-device move whose final verify step did not complete", async () => {
    const f = await fixture();
    const { result } = await f.importBook("Unverified Move", "edition_format_assets");
    const planId = result.importPlanId!;
    await f.db.updateTable("file_operations").set({ state: "needs_review" })
      .where("plan_id", "=", planId).where("kind", "=", "verify").execute();
    await f.db.updateTable("import_plans").set({ status: "needs_review" }).where("id", "=", planId).execute();
    await f.age(planId, BOOK_PLACEMENT_SETTLE_MS + 60_000);
    expect(await f.journalCandidates()).toEqual([expect.objectContaining({ status: "stale", reason: VERIFY_FAILED })]);
  });

  it("reports truncation instead of silently hiding older findings behind gone or excess rows", async () => {
    const f = await fixture();
    const older = await f.synth("Older Genuine", { ageMs: 3 * BOOK_PLACEMENT_SETTLE_MS });
    for (const name of ["Newer Gone 1", "Newer Gone 2"]) await rm((await f.synth(name)).target);
    expect(await scan(f)).toEqual({ placements: [expect.objectContaining({ planId: older.planId })], truncated: false });
    expect(await scan(f, { scanBudget: 2 })).toEqual({ placements: [], truncated: true });
    const newest = await f.synth("Newest Genuine");
    expect(await scan(f, { limit: 1 })).toEqual({
      placements: [expect.objectContaining({ planId: newest.planId })], truncated: true,
    });
    const listed = await f.api("GET", "/workbench/unregistered-media");
    expect(listed.json()).toMatchObject({ interruptedBookImportsTruncated: false, summary: { interruptedBookImports: 2 } });
  });

  it("drops placements under a hidden nested root and private-correlation journals", async () => {
    const f = await fixture();
    const nested = path.join(f.library, "private");
    const hidden = await f.synth("Nested Private", { dir: nested });
    const correlationId = randomUUID();
    const privateJournal = await f.synth("Private Correlation", { correlationId });
    await registerPrivateCorrelation(f.db, correlationId);
    expect((await scan(f)).placements.map((item) => item.planId).sort())
      .toEqual([hidden.planId, privateJournal.planId].sort());
    expect((await scan(f, { hiddenRoots: [nested], hidePrivateCorrelations: true })).placements).toEqual([]);
    // The route applies the private-correlation filter outside the adult scope.
    expect((await f.journalCandidates()).map((item) => item.relativePath)).toEqual(["private/Synthetic/Nested Private.epub"]);
  });

  it("keeps a journal placement under an adult root nested in the Book root out of the public Workbench", async () => {
    const f = await fixture({ nestedAdult: true });
    const adultRoot = f.runtime.workbench.roots().find((root) => root.domain === "adult")!.path;
    expect(path.dirname(adultRoot)).toBe(f.library);
    await f.synth("Adult Nested", { dir: adultRoot });
    expect((await scan(f)).placements).toHaveLength(1);
    const listed = await f.api("GET", "/workbench/unregistered-media");
    expect(listed.statusCode, listed.body).toBe(200);
    expect(listed.json().candidates).toEqual([]);
    expect(listed.body).not.toContain("Adult Nested");
  });

  it("treats inventory at a case-variant path as registered on case-insensitive hosts", async () => {
    const f = await fixture();
    const { target } = await f.synth("Case Variant");
    const physical = await lstat(target, { bigint: true });
    const isRegistered = (identity: { path: string }) =>
      identity.path.toLocaleLowerCase("en-US") === target.toUpperCase().toLocaleLowerCase("en-US");
    expect((await scan(f, { isRegistered })).placements).toEqual([]);
    if (process.platform !== "win32") return;
    const now = nowIso();
    await f.db.insertInto("file_assets").values({
      id: randomUUID(), path: target.toUpperCase(), size_bytes: Number(physical.size), mtime: now,
      device_id: "other", inode: "other", link_count: 1, verified_at: now, missing_since: null,
      import_quality: null, import_revision: null, media_info: null, quick_hash: null,
      post_processing_until: null, discovered_at: now, created_at: now, updated_at: now,
    }).execute();
    expect(await f.journalCandidates()).toEqual([]);
  });
});
