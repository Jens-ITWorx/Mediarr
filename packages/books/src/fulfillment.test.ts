import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, unlink, writeFile, link } from "node:fs/promises";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { nowIso, sql, type Db } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { BookRepository } from "@mediarr/domain";
import { mintTestCapability } from "@mediarr/effects/testing";
import { captureTargetContainment, ImportExecutor, planImport, reconcileImportedFiles, sourceContentSnapshot } from "@mediarr/storage";
import { testWriteAuthorizer } from "@mediarr/storage/testing";
import { readBookImportTemplates } from "./import-naming.js";
import { admitBookImport, captureBookImportPayload, fulfillBookImport } from "./fulfillment.js";
import { BookMonitoringService } from "./monitoring.js";

let ctx: TestDbContext, root: string, temporaryRoot: string, library: string, source: string;
let editionId: string, workId: string;
const bytes = Buffer.from("synthetic full-file Book receipt fixture\n");
const checked = (file: string) => {
  const rel = path.relative(root, file);
  if (!path.isAbsolute(file) || !rel || path.isAbsolute(rel) || rel.split(path.sep).includes(".."))
    throw new Error("Book fulfillment fixture escaped its disposable root");
  return file;
};
const authorize = async (db?: Db) => {
  if ((await (db ?? ctx.handle.db).selectFrom("app_settings").select("value")
    .where("key", "=", "test.book-mode").executeTakeFirst())?.value === "observe") return null;
  return mintTestCapability("DB_MUTATE", "test.book-fulfillment");
};
const scope = () => ({ editionId, workIdentityId: workId, libraryRoot: library });

beforeEach(async () => {
  ctx = await createSqliteTestDb();
  temporaryRoot = await realpath(tmpdir());
  root = await mkdtemp(path.join(temporaryRoot, "mediarr-book-fulfillment-"));
  library = checked(path.join(root, "library"));
  await mkdir(library);
  source = checked(path.join(root, "source.epub"));
  await writeFile(source, bytes);
  const books = new BookRepository(ctx.handle.db);
  const author = await books.createAuthor({ name: "Author" });
  workId = await books.addWork(author, { title: "Title" });
  editionId = await books.addEdition(workId, { kind: "ebook", isbn: "9780306406157", language: "en" });
});
afterEach(async () => {
  await ctx.cleanup();
  if (path.dirname(root) !== temporaryRoot || !path.basename(root).startsWith("mediarr-book-fulfillment-") ||
      (await lstat(root)).isSymbolicLink() || await realpath(root) !== root)
    throw new Error("Unsafe Book fulfillment fixture cleanup");
  await rm(root, { recursive: true, force: true });
});

async function placed(withProvenance = false) {
  const db = ctx.handle.db, now = nowIso();
  const grabId = withProvenance ? randomUUID() : null;
  const jobId = withProvenance ? randomUUID() : null;
  const resourceRef = `book-edition:${editionId}`;
  if (grabId && jobId) {
    await db.insertInto("grabs").values({
      id: grabId, release_title: "Synthetic retained Book", resource_ref: resourceRef,
      indexer_id: null, download_client_id: null, external_client_job_id: null,
      status: "completed", grabbed_at: now, completed_at: now, import_plan_id: null,
      correlation_id: randomUUID(), stall_strikes: null, last_progress: null,
      last_progress_at: null, failure_reason: null, output_path: source,
      representation_slot: "epub", representation_slot_id: null,
      representation_slot_key: "epub", idempotency_key: null,
    }).execute();
    await db.insertInto("jobs").values({
      id: jobId, type: "import.grab", status: "failed", payload: JSON.stringify({ grabId }),
      resource_ref: `grab:${grabId}`, priority: 0, idempotency_key: null,
      attempt: 1, max_attempts: 1, backoff_base_ms: 5000, run_at: now,
      timeout_ms: null, queued_at: now, started_at: now, finished_at: now,
      lease_expires_at: null, heartbeat_at: null, worker_id: null, cancel_requested: 0,
      parent_job_id: null, progress_current: null, progress_total: null,
      progress_unit: null, phase: null, result: null, error: "Synthetic interrupted attachment",
      correlation_id: randomUUID(), workload: null, waiting_reason: null, execution_generation: 0,
    }).execute();
  }
  const target = checked(path.join(library, "Title.epub"));
  const snapshot = await sourceContentSnapshot(source);
  const plan = await planImport({
    files: [{ sourcePath: source, targetPath: target, role: "media", sourceContentSha256: snapshot.sha256 }],
    policy: { preferHardlink: false, allowReflink: false, allowMove: false }, preserveSource: true,
  });
  plan.captureTargetIdentity = true;
  const payload = await captureBookImportPayload(ctx.handle.db, plan, {
    editionId, libraryRoot: library,
    containment: await captureTargetContainment(library, target),
    templates: await readBookImportTemplates(ctx.handle.db),
    format: "epub", provenance: grabId && jobId
      ? { kind: "grab", grabId, jobId, resourceRef } : { kind: "direct" },
  });
  const executor = new ImportExecutor(ctx.handle.db, { authorizeWrite: testWriteAuthorizer() });
  await executor.createPlan(plan, (trx) => admitBookImport(trx, payload));
  expect((await executor.execute(plan.id)).status).toBe("completed");
  const journal = await ctx.handle.db.selectFrom("file_operations").selectAll()
    .where("plan_id", "=", plan.id).orderBy("step_index").execute();
  expect(await readFile(target)).toEqual(bytes);
  return { plan, payload, target, journal, grabId, jobId };
}
async function inventory() {
  const db = ctx.handle.db;
  return {
    files: await db.selectFrom("file_assets").selectAll().execute(),
    mappings: await db.selectFrom("edition_format_assets").selectAll().execute(),
    owners: await db.selectFrom("ownership_claims").selectAll().execute(),
    audit: await db.selectFrom("events").selectAll().where("type", "=", "books.import.fulfilled").execute(),
  };
}

it("recovers actual completed bytes after the original download source is gone and replays exactly once", async () => {
  const { plan, target, journal } = await placed();
  expect(await inventory()).toEqual({ files: [], mappings: [], owners: [], audit: [] });
  await unlink(checked(source));
  const result = await fulfillBookImport(ctx.handle.db, plan.id, scope(), authorize);
  expect(result.targetPath).toBe(target);
  const once = await inventory();
  expect(once.files).toHaveLength(1);
  expect(once.mappings).toEqual([expect.objectContaining({ edition_id: editionId, format: "epub", file_asset_id: result.fileAssetId })]);
  expect(once.audit).toHaveLength(1);
  expect(await fulfillBookImport(ctx.handle.db, plan.id, scope(), authorize)).toEqual(result);
  expect(await inventory()).toEqual(once);
  expect(await ctx.handle.db.selectFrom("file_operations").selectAll().where("plan_id", "=", plan.id)
    .orderBy("step_index").execute()).toEqual(journal);
  expect(await readFile(target)).toEqual(bytes);
});

it("serializes two recoveries into the same exact mapping", async () => {
  const { plan } = await placed();
  const results = await Promise.all([
    fulfillBookImport(ctx.handle.db, plan.id, scope(), authorize),
    fulfillBookImport(ctx.handle.db, plan.id, scope(), authorize),
  ]);
  expect(results[0]).toEqual(results[1]);
  expect((await inventory()).files).toHaveLength(1);
  expect((await inventory()).audit).toHaveLength(1);
});

it("rolls back inventory, binding, audit and completion when the actual audit insert fails", async () => {
  const { plan, target } = await placed();
  await sql`CREATE TRIGGER book_fulfillment_audit_refusal BEFORE INSERT ON events
    WHEN NEW.type = 'books.import.fulfilled' BEGIN SELECT RAISE(ABORT, 'fixture Book audit failure'); END`.execute(ctx.handle.db);
  await expect(fulfillBookImport(ctx.handle.db, plan.id, scope(), authorize)).rejects.toThrow(/audit failure/);
  expect(await inventory()).toEqual({ files: [], mappings: [], owners: [], audit: [] });
  expect((await ctx.handle.db.selectFrom("book_import_fulfillments").selectAll().where("plan_id", "=", plan.id)
    .executeTakeFirstOrThrow()).status).toBe("pending");
  expect(await readFile(target)).toEqual(bytes);
  await sql`DROP TRIGGER book_fulfillment_audit_refusal`.execute(ctx.handle.db);
  expect((await fulfillBookImport(ctx.handle.db, plan.id, scope(), authorize)).fileAssetId).toBeTruthy();
});

it("rechecks authority after the audit and rolls back an Observe transition", async () => {
  const monitoring = new BookMonitoringService(ctx.handle.db);
  await monitoring.setTargets(workId, [{ format: "epub", editionId }]);
  const originalTargets = await monitoring.targetsFor(workId);
  const { plan } = await placed();
  await sql`CREATE TRIGGER book_fulfillment_observe AFTER INSERT ON events
    WHEN NEW.type = 'books.import.fulfilled' BEGIN
    INSERT INTO app_settings(key,value) VALUES('test.book-mode','observe'); END`.execute(ctx.handle.db);
  await expect(fulfillBookImport(ctx.handle.db, plan.id, scope(), authorize)).rejects.toThrow();
  expect(await inventory()).toEqual({ files: [], mappings: [], owners: [], audit: [] });
  expect(await ctx.handle.db.selectFrom("app_settings").selectAll().where("key", "=", "test.book-mode").execute()).toEqual([]);
  expect(await monitoring.targetsFor(workId)).toEqual(originalTargets);
});

it("fulfills the original wanted format inside attachment rather than writing it after authorization", async () => {
  const monitoring = new BookMonitoringService(ctx.handle.db);
  await monitoring.setTargets(workId, [{ format: "epub", editionId }]);
  const { plan } = await placed();
  expect((await monitoring.targetsFor(workId))[0]!.state).toBe("wanted");
  const result = await fulfillBookImport(ctx.handle.db, plan.id, scope(), authorize);
  expect(await monitoring.targetsFor(workId)).toEqual([expect.objectContaining({
    format: "epub", editionId, state: "fulfilled", fulfilledAssetId: result.fileAssetId,
  })]);
  const completedTargets = await monitoring.targetsFor(workId);
  await fulfillBookImport(ctx.handle.db, plan.id, scope(), authorize);
  expect(await monitoring.targetsFor(workId)).toEqual(completedTargets);
});

it("does not infer authority from a completed journal", async () => {
  const { plan } = await placed();
  await expect(fulfillBookImport(ctx.handle.db, plan.id, scope(), async () => null)).rejects.toThrow();
  expect(await inventory()).toEqual({ files: [], mappings: [], owners: [], audit: [] });
});

it("rejects an equivalent ISBN with different raw authority", async () => {
  const { plan } = await placed();
  await ctx.handle.db.updateTable("book_editions").set({ isbn: "0306406152" }).where("id", "=", editionId).execute();
  await expect(fulfillBookImport(ctx.handle.db, plan.id, scope(), authorize)).rejects.toThrow(/binding|ISBN|authority/i);
  expect(await inventory()).toEqual({ files: [], mappings: [], owners: [], audit: [] });
});

it("refuses foreign same-bytes replacement objects", async () => {
  const { plan, target } = await placed();
  await rename(checked(target), checked(path.join(root, "original.epub")));
  await writeFile(checked(target), bytes);
  await expect(fulfillBookImport(ctx.handle.db, plan.id, scope(), authorize)).rejects.toThrow(/object|receipt|changed/i);
  expect(await inventory()).toEqual({ files: [], mappings: [], owners: [], audit: [] });
});

it("allows legitimate extra seeding links without adopting a replacement inode", async () => {
  const { plan, target } = await placed();
  await link(checked(target), checked(path.join(root, "additional-seeding-link.epub")));
  expect((await fulfillBookImport(ctx.handle.db, plan.id, scope(), authorize)).targetPath).toBe(target);
});

it.each(["malformed", "oversized", "unknown version"])("refuses %s durable intent", async (kind) => {
  const { plan, payload } = await placed();
  const value = kind === "malformed" ? "{" : kind === "oversized" ? "x".repeat(300_000) : JSON.stringify({ ...payload, version: 9 });
  await ctx.handle.db.updateTable("book_import_fulfillments").set({ payload: value }).where("plan_id", "=", plan.id).execute();
  await expect(fulfillBookImport(ctx.handle.db, plan.id, scope(), authorize)).rejects.toThrow(/intent|evidence/i);
  expect(await inventory()).toEqual({ files: [], mappings: [], owners: [], audit: [] });
});

it("refuses an occupied original target format instead of silently upgrading it", async () => {
  const { plan } = await placed();
  // A competing legacy attachment cannot be adopted into the new pending intent.
  await reconcileImportedFiles(ctx.handle.db, plan.id);
  const asset = await ctx.handle.db.selectFrom("file_assets").select("id").executeTakeFirstOrThrow();
  await new BookRepository(ctx.handle.db).attachFormatAsset(editionId, asset.id, "epub");
  const before = await inventory();
  await expect(fulfillBookImport(ctx.handle.db, plan.id, scope(), authorize)).rejects.toThrow(/occupied|already|mapping/i);
  expect(await inventory()).toEqual(before);
});

it.each(["pending", "completed replay"] as const)(
  "refuses same-bytes target swap during %s final grant",
  async (phase) => {
    const { plan, target, journal } = await placed();
    if (phase === "completed replay")
      await fulfillBookImport(ctx.handle.db, plan.id, scope(), authorize);
    const beforeInventory = await inventory();
    const beforeIntent = await ctx.handle.db.selectFrom("book_import_fulfillments").selectAll()
      .where("plan_id", "=", plan.id).executeTakeFirstOrThrow();
    const beforePlan = await ctx.handle.db.selectFrom("import_plans").selectAll()
      .where("id", "=", plan.id).executeTakeFirstOrThrow();
    const beforePhysical = await ctx.handle.db.selectFrom("physical_files").selectAll().execute();
    const beforeIdentities = await ctx.handle.db.selectFrom("media_identities").selectAll()
      .orderBy("id").execute();
    const sourceBefore = await sourceContentSnapshot(source);
    const originalTarget = await sourceContentSnapshot(target);
    const backup = checked(path.join(root, `original-before-${phase.replaceAll(" ", "-")}-grant.epub`));
    let transactionGrants = 0, outsideGrants = 0, swapped = false;
    const grantWithSwap = async (trx?: Db) => {
      if (!trx) outsideGrants++;
      else {
        expect(trx.isTransaction).toBe(true);
        transactionGrants++;
        expect(transactionGrants).toBeLessThanOrEqual(2);
        const intent = await trx.selectFrom("book_import_fulfillments").selectAll()
          .where("plan_id", "=", plan.id).executeTakeFirstOrThrow();
        const events = await trx.selectFrom("events").select("payload")
          .where("type", "=", "books.import.fulfilled")
          .where("resource_ref", "=", `book-edition:${editionId}`).limit(2).execute();
        const ownEvents = events.filter((event) => JSON.parse(event.payload).planId === plan.id);
        // Pending has no event at admission; only its final grant sees the staged completion.
        // Replay is complete at both grants, so its second transaction callback is the final one.
        const finalGrant = phase === "pending"
          ? intent.status === "completed" && ownEvents.length === 1
          : transactionGrants === 2;
        expect(finalGrant).toBe(transactionGrants === 2);
        expect(intent.status).toBe(phase === "pending" && transactionGrants === 1 ? "pending" : "completed");
        expect(ownEvents).toHaveLength(phase === "pending" && transactionGrants === 1 ? 0 : 1);
        if (finalGrant) {
          expect(swapped).toBe(false);
          checked(target);
          checked(backup);
          expect(await realpath(path.dirname(target))).toBe(path.dirname(target));
          await expect(lstat(backup)).rejects.toMatchObject({ code: "ENOENT" });
          await rename(target, backup);
          await writeFile(target, bytes);
          const replacement = await sourceContentSnapshot(target);
          expect(replacement.sha256).toBe(originalTarget.sha256);
          expect(replacement.identity.deviceId).toBe(originalTarget.identity.deviceId);
          expect(replacement.identity.inode).not.toBe(originalTarget.identity.inode);
          swapped = true;
        }
      }
      const grant = await authorize(trx);
      expect(grant).not.toBeNull();
      return grant;
    };

    await expect.soft(fulfillBookImport(ctx.handle.db, plan.id, scope(), grantWithSwap))
      .rejects.toThrow(/object|root|containment|changed/i);

    expect(swapped).toBe(true);
    expect(transactionGrants).toBe(2);
    expect(outsideGrants).toBe(2);
    expect.soft(await inventory()).toEqual(beforeInventory);
    expect.soft(await ctx.handle.db.selectFrom("book_import_fulfillments").selectAll()
      .where("plan_id", "=", plan.id).executeTakeFirstOrThrow()).toEqual(beforeIntent);
    expect.soft(await ctx.handle.db.selectFrom("physical_files").selectAll().execute()).toEqual(beforePhysical);
    expect.soft(await ctx.handle.db.selectFrom("media_identities").selectAll()
      .orderBy("id").execute()).toEqual(beforeIdentities);
    expect.soft(await ctx.handle.db.selectFrom("import_plans").selectAll()
      .where("id", "=", plan.id).executeTakeFirstOrThrow()).toEqual(beforePlan);
    expect.soft(await ctx.handle.db.selectFrom("file_operations").selectAll()
      .where("plan_id", "=", plan.id).orderBy("step_index").execute()).toEqual(journal);
    expect.soft(await sourceContentSnapshot(source)).toEqual(sourceBefore);
    const retained = await sourceContentSnapshot(backup, originalTarget.identity);
    expect.soft(retained.sha256).toBe(originalTarget.sha256);
    expect.soft(retained.identity).toEqual(originalTarget.identity);
    expect.soft(await readFile(target)).toEqual(bytes);
    expect.soft(await readFile(backup)).toEqual(bytes);
  }
);

describe("recovery evidence boundary", () => {
  async function retainedState(planId: string) {
    const db = ctx.handle.db;
    return {
      inventory: await inventory(),
      physical: await db.selectFrom("physical_files").selectAll().orderBy("id").execute(),
      intent: await db.selectFrom("book_import_fulfillments").selectAll()
        .where("plan_id", "=", planId).executeTakeFirstOrThrow(),
      plan: await db.selectFrom("import_plans").selectAll().where("id", "=", planId).executeTakeFirstOrThrow(),
      steps: await db.selectFrom("file_operations").selectAll().where("plan_id", "=", planId)
        .orderBy("step_index").execute(),
      grabs: await db.selectFrom("grabs").select(["id", "status", "import_plan_id"]).orderBy("id").execute(),
    };
  }

  it("fulfills and replays actual admitted grab/job provenance after source removal", async () => {
    const { plan, grabId, target, journal } = await placed(true);
    expect((await ctx.handle.db.selectFrom("grabs").select("import_plan_id").where("id", "=", grabId!)
      .executeTakeFirstOrThrow()).import_plan_id).toBe(plan.id);
    await unlink(checked(source));
    const result = await fulfillBookImport(ctx.handle.db, plan.id, scope(), authorize);
    const beforeReplay = await retainedState(plan.id);
    expect(beforeReplay.grabs).toEqual([{ id: grabId, status: "imported", import_plan_id: plan.id }]);
    expect(await fulfillBookImport(ctx.handle.db, plan.id, scope(), authorize)).toEqual(result);
    expect(await retainedState(plan.id)).toEqual(beforeReplay);
    expect(beforeReplay.steps).toEqual(journal);
    expect(await readFile(target)).toEqual(bytes);
  });

  const lateDrifts = (["pending", "completed replay"] as const).flatMap((phase) =>
    (["journal status", "placement receipt", "grab scope"] as const).map((kind) => ({ phase, kind })));
  it.each(lateDrifts)("refuses $kind drift during $phase final valid grant", async ({ phase, kind }) => {
    const { plan, grabId, target } = await placed(true);
    if (phase === "completed replay") await fulfillBookImport(ctx.handle.db, plan.id, scope(), authorize);
    const before = await retainedState(plan.id);
    const originalSource = await sourceContentSnapshot(source), originalTarget = await sourceContentSnapshot(target);
    let transactionGrants = 0, mutated = false;
    const drift = async (trx?: Db) => {
      if (trx && ++transactionGrants === 2) {
        const intent = await trx.selectFrom("book_import_fulfillments").select("status")
          .where("plan_id", "=", plan.id).executeTakeFirstOrThrow();
        expect(intent.status).toBe("completed");
        if (kind === "journal status") {
          await trx.updateTable("import_plans").set({ status: "invalidated" }).where("id", "=", plan.id).execute();
        } else if (kind === "placement receipt") {
          const step = before.steps.find((row) => JSON.parse(row.expected).targetReceipt !== undefined);
          expect(step).toBeDefined();
          const expected = JSON.parse(step!.expected);
          expect(expected.targetReceipt.sha256).toBe(originalTarget.sha256);
          expected.targetReceipt.sha256 = "0".repeat(64);
          await trx.updateTable("file_operations").set({ expected: JSON.stringify(expected) })
            .where("id", "=", step!.id).execute();
        } else {
          await trx.updateTable("grabs").set({ resource_ref: `book-edition:${randomUUID()}` })
            .where("id", "=", grabId!).execute();
        }
        mutated = true;
      }
      const grant = await authorize(trx);
      expect(grant).not.toBeNull();
      return grant;
    };
    await expect.soft(fulfillBookImport(ctx.handle.db, plan.id, scope(), drift))
      .rejects.toThrow(/journal|import|receipt|provenance|evidence|changed/i);
    expect(transactionGrants).toBe(2);
    expect(mutated).toBe(true);
    expect.soft(await retainedState(plan.id)).toEqual(before);
    expect.soft(await ctx.handle.db.selectFrom("grabs").select("resource_ref").where("id", "=", grabId!)
      .executeTakeFirstOrThrow()).toEqual({ resource_ref: `book-edition:${editionId}` });
    expect(await sourceContentSnapshot(source)).toEqual(originalSource);
    expect(await sourceContentSnapshot(target)).toEqual(originalTarget);
  });

  it.each(["pending", "completed replay"] as const)("refuses cleared admitted grab-plan linkage during %s", async (phase) => {
    const { plan, grabId, target } = await placed(true);
    if (phase === "completed replay") await fulfillBookImport(ctx.handle.db, plan.id, scope(), authorize);
    await ctx.handle.db.updateTable("grabs").set({ import_plan_id: null }).where("id", "=", grabId!).execute();
    const before = await retainedState(plan.id);
    await expect.soft(fulfillBookImport(ctx.handle.db, plan.id, scope(), authorize)).rejects.toThrow(/grab|provenance|plan|changed/i);
    expect.soft(await retainedState(plan.id)).toEqual(before);
    expect(await readFile(target)).toEqual(bytes);
  });

  const oversizedColumns = [
    { table: "grabs", column: "resource_ref" },
    { table: "grabs", column: "representation_slot" },
    { table: "grabs", column: "representation_slot_id" },
    { table: "grabs", column: "representation_slot_key" },
    { table: "grabs", column: "import_plan_id" },
    { table: "jobs", column: "type" },
    { table: "jobs", column: "resource_ref" },
    { table: "jobs", column: "payload" },
  ] as const;
  it.each(oversizedColumns)("refuses oversized $table / $column before hydrating provenance", async ({ table, column }) => {
    const { plan, grabId, jobId, target } = await placed(true);
    const oversized = column.startsWith("representation_slot") ? `${" ".repeat(20_000)}epub`
      : column === "payload" ? JSON.stringify({ grabId, padding: "x".repeat(20_000) }) : "x".repeat(20_000);
    const db = ctx.handle.db;
    if (table === "grabs") await db.updateTable("grabs").set({ [column]: oversized }).where("id", "=", grabId!).execute();
    else await db.updateTable("jobs").set({ [column]: oversized }).where("id", "=", jobId!).execute();
    const beforeInventory = await inventory();
    const beforeIntent = await db.selectFrom("book_import_fulfillments").selectAll()
      .where("plan_id", "=", plan.id).executeTakeFirstOrThrow();
    let oversizedHydrations = 0;
    const observed = db.withPlugin({
      transformQuery: ({ node }) => node,
      async transformResult({ result }) {
        for (const row of result.rows) {
          for (const value of Object.values(row as Record<string, unknown>))
            if (typeof value === "string" && Buffer.byteLength(value, "utf8") > 16_384) oversizedHydrations++;
        }
        return result;
      },
    });
    await expect.soft(fulfillBookImport(observed, plan.id, scope(), authorize))
      .rejects.toThrow(/provenance|evidence|limit|grab|job|changed/i);
    expect.soft(oversizedHydrations, "SQL must reject oversized provenance before returning its bytes").toBe(0);
    expect.soft(await inventory()).toEqual(beforeInventory);
    expect.soft(await db.selectFrom("book_import_fulfillments").selectAll()
      .where("plan_id", "=", plan.id).executeTakeFirstOrThrow()).toEqual(beforeIntent);
    expect(await readFile(target)).toEqual(bytes);
  });
});

it.each(["pending", "completed replay"] as const)(
  "refuses original mapping drift during %s final grant",
  async (phase) => {
    const { plan, target, journal } = await placed();
    if (phase === "completed replay") await fulfillBookImport(ctx.handle.db, plan.id, scope(), authorize);
    const before = await inventory();
    const beforeIntent = await ctx.handle.db.selectFrom("book_import_fulfillments").selectAll()
      .where("plan_id", "=", plan.id).executeTakeFirstOrThrow();
    let transactionGrants = 0;
    const drift = async (trx?: Db) => {
      if (trx && ++transactionGrants === 2) {
        const mappings = await trx.selectFrom("edition_format_assets").selectAll().where("edition_id", "=", editionId).execute();
        expect(mappings).toHaveLength(1);
        expect(mappings[0]!.format).toBe("epub");
        await trx.updateTable("edition_format_assets").set({ format: "pdf" })
          .where("edition_id", "=", editionId).where("format", "=", "epub").execute();
      }
      return authorize(trx);
    };
    await expect(fulfillBookImport(ctx.handle.db, plan.id, scope(), drift)).rejects.toThrow(/mapping|binding|receipt/i);
    expect(transactionGrants).toBe(2);
    expect(await inventory()).toEqual(before);
    expect(await ctx.handle.db.selectFrom("book_import_fulfillments").selectAll()
      .where("plan_id", "=", plan.id).executeTakeFirstOrThrow()).toEqual(beforeIntent);
    expect(await ctx.handle.db.selectFrom("file_operations").selectAll().where("plan_id", "=", plan.id)
      .orderBy("step_index").execute()).toEqual(journal);
    expect(await readFile(target)).toEqual(bytes);
  }
);
