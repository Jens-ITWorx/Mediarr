import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
  renameSync,
  linkSync,
} from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { FileAssetRepository, RootFolderRepository, MovieRepository } from "@mediarr/domain";
import { OwnershipGraph, statIdentity, type RegisteredRoot } from "@mediarr/storage";
import { PeriodicalRepository, periodicalRetentionCandidates } from "@mediarr/periodicals";
import { JobEngine, type JobContext } from "@mediarr/jobs";
import { loadConfig } from "@mediarr/config";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { RenameOperationsService } from "./services/renameOperations.js";
import { renameBindings } from "./services/renameEvidence.js";
import {
  periodicalArchiveRetentionProof,
  queuePeriodicalRetentionArchives,
} from "./services/periodicalArchive.js";
import { createUser } from "./services/users.js";
import { buildApp } from "./app.js";
import { observeFullContentReads } from "../../../packages/storage/src/fsops.js";

let ctx: TestDbContext;
let directory: string;
let library: string;
let archive: string;
let targetId: string;
let sourceRootId: string;
let roots: RegisteredRoot[];
let runtime: Runtime;
let repo: PeriodicalRepository;
let publicationId: string;
let actorId: string;
beforeEach(async () => {
  ctx = await createSqliteTestDb();
  directory = mkdtempSync(path.join(tmpdir(), "mediarr-periodical-archive-"));
  library = path.join(directory, "library");
  archive = path.join(directory, "archive");
  mkdirSync(library);
  mkdirSync(archive);
  roots = [
    {
      id: "library:periodical",
      kind: "library",
      domain: "periodical",
      path: library,
      writable: true,
    },
    {
      id: "periodical-archive",
      kind: "library",
      domain: "periodical",
      path: archive,
      writable: true,
    },
  ];
  const folders = new RootFolderRepository(ctx.handle.db);
  sourceRootId = await folders.create({
    domain: "periodical",
    path: library,
    label: "Current issues",
  });
  targetId = await folders.create({ domain: "periodical", path: archive, label: "Archive" });
  runtime = createRuntime(ctx.handle.db, { dataDir: directory, masterKey: "42".repeat(32) });
  runtime.workbench.roots = () => roots;
  await runtime.mode.set("normal");
  await runtime.mode.setObserve(false);
  actorId = (
    await createUser(ctx.handle.db, {
      username: "admin",
      password: "correct-horse-battery",
      role: "admin",
    })
  ).id;
  repo = new PeriodicalRepository(ctx.handle.db);
  publicationId = await repo.createPublication({
    feedUrl: "https://example.invalid/feed",
    meta: { title: "Fixture Weekly", publisher: null, description: null, language: "nl" },
    monitored: true,
    retentionKeepLatest: 1,
    rootFolder: library,
  });
});
afterEach(async () => {
  await runtime.engine.stop();
  await ctx.cleanup();
  rmSync(directory, { recursive: true, force: true });
});
async function issue(number: number) {
  const id = await repo.upsertIssue(publicationId, {
    guid: `fixture-${number}`,
    title: `Issue ${number}`,
    publishedAt: `2026-10-${String(number).padStart(2, "0")}T00:00:00.000Z`,
    enclosureUrl: `https://example.invalid/${number}.pdf`,
    enclosureType: "application/pdf",
    enclosureLength: null,
    format: "pdf",
  });
  const source = path.join(library, `issue-${number}.pdf`);
  writeFileSync(source, `%PDF-1.7\nDisposable issue ${number}\n%%EOF`);
  const identity = await statIdentity(source);
  const asset = await new FileAssetRepository(ctx.handle.db).upsertByPath({
    path: source,
    ...identity,
  });
  await new OwnershipGraph(ctx.handle.db).ingestLibraryFile(asset.id, source, identity);
  await repo.linkIssueFile(id, asset.id, "pdf");
  return { id, assetId: asset.id, source, ref: `periodical-issue:${id}` };
}
async function prepare(
  item: Awaited<ReturnType<typeof issue>>,
  service = runtime.renameOperations
) {
  const review = await service.evidence.reviewPeriodicalArchive(item.ref, item.assetId, targetId);
  const planId = await service.prepare(
    item.ref,
    item.assetId,
    review.token,
    actorId,
    false,
    undefined,
    undefined,
    undefined,
    targetId
  );
  const jobId = await new JobEngine(ctx.handle.db).enqueue(
    "library.rename",
    { planId },
    { actorUserId: actorId, resourceRef: item.ref, correlationId: planId, idempotencyKey: planId }
  );
  const context: Pick<JobContext, "jobId" | "assertActive" | "signal"> = {
    jobId,
    signal: new AbortController().signal,
    assertActive: async () => undefined,
  };
  return { review, planId, context };
}

async function archivePolicy() {
  const revision = randomUUID();
  await repo.updatePublication(publicationId, {
    retentionAction: "archive",
    archiveRootFolderId: targetId,
    archiveActorId: actorId,
    retentionRevision: revision,
  });
  return revision;
}
async function policyContext(
  payload: {
    publicationId: string;
    policyRevision: string;
    excludeIssueId?: string;
    afterIssueId?: string;
  },
  inWriter?: (active: boolean) => void,
  existingJobId?: string
): Promise<JobContext> {
  const engine = new JobEngine(ctx.handle.db);
  const jobId =
    existingJobId ??
    (await engine.enqueue("periodicals.archive-retention", payload, {
      actorUserId: actorId,
      resourceRef: `periodical:${publicationId}`,
    }));
  return {
    jobId,
    correlationId: jobId,
    payload,
    signal: new AbortController().signal,
    assertActive: async () => undefined,
    withActiveTransaction: (work) =>
      ctx.handle.db.transaction().execute(async (trx) => {
        inWriter?.(true);
        try {
          return await work(trx);
        } finally {
          inWriter?.(false);
        }
      }),
    setProgress: async () => undefined,
    setPhase: async () => undefined,
    enqueueChild: (type, child, options) =>
      engine.enqueue(type, child, { ...options, parentJobId: jobId }),
  };
}

it("journals a registered issue relocation preserving identity/monitoring and excludes only its currently proven archive target", async () => {
  const old = await issue(1);
  await issue(2);
  const original = await repo.getIssue(old.id);
  const { review, planId, context } = await prepare(old);
  expect((await runtime.renameOperations.execute(planId, false, context)).status).toBe("completed");
  const target = review.files[0]!.targetPath;
  expect(existsSync(old.source)).toBe(false);
  expect(readFileSync(target, "utf8")).toContain("Disposable issue 1");
  expect(await repo.getIssue(old.id)).toEqual(original);
  const receipt = await ctx.handle.db
    .selectFrom("periodical_archives")
    .selectAll()
    .executeTakeFirstOrThrow();
  expect(receipt).toMatchObject({
    plan_id: planId,
    issue_identity_id: old.id,
    file_asset_id: old.assetId,
    target_path: target,
  });
  const protect = async (
    candidates: readonly { identityId: string; fileAssetId: string; path: string }[]
  ) =>
    (await periodicalArchiveRetentionProof(ctx.handle.db, roots, candidates)).protectedFileAssetIds;
  const reads: string[] = [];
  observeFullContentReads((file) => reads.push(file));
  try {
    expect(await periodicalRetentionCandidates(repo, publicationId, 1, protect)).toEqual([]);
  } finally {
    observeFullContentReads();
  }
  expect(reads).toEqual([]);
  // A later separate move back never inherits archive authority from historical receipts.
  renameSync(target, old.source);
  const identity = await statIdentity(old.source);
  await ctx.handle.db
    .updateTable("file_assets")
    .set({
      path: old.source,
      device_id: identity.deviceId,
      inode: identity.inode,
      mtime: identity.mtime,
    })
    .where("id", "=", old.assetId)
    .execute();
  await new OwnershipGraph(ctx.handle.db).ingestLibraryFile(old.assetId, old.source, identity);
  expect(await periodicalRetentionCandidates(repo, publicationId, 1, protect)).toEqual([
    expect.objectContaining({ identityId: old.id, fileAssetId: old.assetId, path: old.source }),
  ]);
  expect(await ctx.handle.db.selectFrom("periodical_archives").selectAll().execute()).toEqual([
    receipt,
  ]);
});

it("recovers completed physical relocation after interruption before metadata, without replaying the move or losing its journal", async () => {
  const old = await issue(1);
  const broken = new RenameOperationsService(ctx.handle.db, runtime, {
    afterJournal: async () => {
      throw new Error("fixture interruption");
    },
  });
  const { review, planId, context } = await prepare(old, broken);
  expect((await broken.execute(planId, false, context)).status).toBe("metadata_pending");
  expect(existsSync(old.source)).toBe(false);
  expect(existsSync(review.files[0]!.targetPath)).toBe(true);
  expect(await ctx.handle.db.selectFrom("periodical_archives").selectAll().execute()).toEqual([]);
  const journal = await ctx.handle.db
    .selectFrom("file_operations")
    .selectAll()
    .where("plan_id", "=", planId)
    .execute();
  expect((await runtime.renameOperations.recover(planId, context)).status).toBe("completed");
  expect(
    await ctx.handle.db
      .selectFrom("file_operations")
      .selectAll()
      .where("plan_id", "=", planId)
      .execute()
  ).toEqual(journal);
  expect(await ctx.handle.db.selectFrom("periodical_archives").selectAll().execute()).toHaveLength(
    1
  );
});

it("refuses no-op, foreign ownership, hardlinks and missing claims before materializing an archive", async () => {
  const old = await issue(1);
  const review = () =>
    runtime.renameOperations.evidence.reviewPeriodicalArchive(old.ref, old.assetId, targetId);
  await expect(
    runtime.renameOperations.evidence.reviewPeriodicalArchive(old.ref, old.assetId, sourceRootId)
  ).rejects.toMatchObject({ statusCode: 409 });
  const movies = new MovieRepository(ctx.handle.db);
  const movieId = await movies.create({ title: "Conflicting movie" });
  await movies.attachFile((await movies.get(movieId))!.editions[0]!.id, old.assetId);
  await expect(review()).rejects.toMatchObject({ statusCode: 409 });
  await expect(
    renameBindings(ctx.handle.db, old.assetId, `movie:${movieId}`, runtime)
  ).rejects.toMatchObject({ statusCode: 409 });
  await ctx.handle.db
    .deleteFrom("movie_edition_files")
    .where("file_asset_id", "=", old.assetId)
    .execute();
  const linked = path.join(library, "other-link.pdf");
  linkSync(old.source, linked);
  await expect(review()).rejects.toMatchObject({ statusCode: 409 });
  rmSync(linked);
  await ctx.handle.db
    .updateTable("ownership_claims")
    .set({ active: 0 })
    .where("owner_ref", "=", old.assetId)
    .execute();
  await expect(review()).rejects.toMatchObject({ statusCode: 409 });
  expect(await ctx.handle.db.selectFrom("import_plans").selectAll().execute()).toEqual([]);
  expect(existsSync(old.source)).toBe(true);
});

it("holds an uncertain completion or changed physical archive while allowing unrelated nonarchive retention", async () => {
  const old = await issue(1);
  const { review, planId, context } = await prepare(old);
  expect((await runtime.renameOperations.execute(planId, false, context)).status).toBe("completed");
  const target = review.files[0]!.targetPath;
  const candidates = [{ identityId: old.id, fileAssetId: old.assetId, path: target }];
  await ctx.handle.db
    .updateTable("rename_operations")
    .set({ status: "needs_review" })
    .where("plan_id", "=", planId)
    .execute();
  expect(
    (
      await periodicalArchiveRetentionProof(ctx.handle.db, roots, candidates)
    ).needsReviewFileAssetIds.has(old.assetId)
  ).toBe(true);
  await ctx.handle.db
    .updateTable("rename_operations")
    .set({ status: "completed" })
    .where("plan_id", "=", planId)
    .execute();
  writeFileSync(target, "changed archive bytes");
  expect(
    (
      await periodicalArchiveRetentionProof(ctx.handle.db, roots, candidates)
    ).needsReviewFileAssetIds.has(old.assetId)
  ).toBe(true);
  // A normal library rescan records the changed object. Same archived pathname remains held.
  const observed = await statIdentity(target);
  await ctx.handle.db
    .updateTable("file_assets")
    .set({
      device_id: observed.deviceId,
      inode: observed.inode,
      size_bytes: observed.sizeBytes,
      mtime: observed.mtime,
      link_count: observed.linkCount,
    })
    .where("id", "=", old.assetId)
    .execute();
  await new OwnershipGraph(ctx.handle.db).ingestLibraryFile(old.assetId, target, observed);
  const rescanned = await periodicalArchiveRetentionProof(ctx.handle.db, roots, candidates);
  expect(rescanned.protectedFileAssetIds.has(old.assetId)).toBe(true);
  expect(rescanned.needsReviewFileAssetIds.has(old.assetId)).toBe(true);
  const unrelated = Array.from({ length: 501 }, (_, index) => ({
    identityId: `issue-${index}`,
    fileAssetId: `asset-${index}`,
    path: path.join(library, `unrelated-${index}`),
  }));
  expect(
    (await periodicalArchiveRetentionProof(ctx.handle.db, roots, unrelated)).protectedFileAssetIds
      .size
  ).toBe(0);
});

it("refuses retention when a selected asset moved to archive and when the final archive fence refuses", async () => {
  const old = await issue(1);
  const { review, planId, context } = await prepare(old);
  expect((await runtime.renameOperations.execute(planId, false, context)).status).toBe("completed");
  const target = review.files[0]!.targetPath;
  const original = readFileSync(target);
  const before = await ctx.handle.db.selectFrom("recycle_items").selectAll().execute();
  const result = await runtime.commands.recycleAttachmentFile(
    "periodical-issue",
    old.id,
    {
      stopMonitoring: true,
      retention: true,
      title: "Issue 1",
      expectedFileIds: [old.assetId],
      expectedFilePaths: [old.source],
      createdBy: null,
    },
    randomUUID()
  );
  expect(result.status).toBe("reconciliation_required");
  expect(await ctx.handle.db.selectFrom("recycle_items").selectAll().execute()).toEqual(before);
  const refusal = new Error("late archive protected");
  let checked = false;
  try {
    const late = await runtime.commands.recycleAttachmentFile(
      "periodical-issue",
      old.id,
      {
        stopMonitoring: true,
        retention: true,
        title: "Issue 1",
        expectedFileIds: [old.assetId],
        expectedFilePaths: [target],
        createdBy: null,
        assertActive: async (connection) => {
          checked = true;
          if (
            (
              await periodicalArchiveRetentionProof(connection, roots, [
                { identityId: old.id, fileAssetId: old.assetId, path: target },
              ])
            ).protectedFileAssetIds.has(old.assetId)
          )
            throw refusal;
        },
      },
      randomUUID()
    );
    expect(late.status).not.toBe("removed");
  } catch (error) {
    expect(error).toBe(refusal);
  }
  expect(checked).toBe(true);
  expect(readFileSync(target)).toEqual(original);
  expect((await repo.getIssue(old.id))?.fileAssetId).toBe(old.assetId);
});

it("drains more than ten automatic archives through a governed continuation without hashing under the database writer", async () => {
  for (let number = 1; number <= 13; number++) await issue(number);
  const revision = await archivePolicy();
  const payload = { publicationId, policyRevision: revision };
  let writer = false;
  const firstContext = await policyContext(payload, (active) => {
    writer = active;
  });
  const writerReads: string[] = [];
  let reads = 0;
  observeFullContentReads((file) => {
    reads++;
    if (writer) writerReads.push(file);
  });
  try {
    const first = await queuePeriodicalRetentionArchives(ctx.handle.db, runtime, {
      ...payload,
      ctx: firstContext,
    });
    expect(first).toMatchObject({ continued: true, held: false });
    expect(first.queued).toHaveLength(10);
    const child = await ctx.handle.db
      .selectFrom("jobs")
      .selectAll()
      .where("type", "=", "periodicals.archive-retention")
      .where("parent_job_id", "=", firstContext.jobId)
      .executeTakeFirstOrThrow();
    const nextPayload = JSON.parse(child.payload) as {
      publicationId: string;
      policyRevision: string;
      afterIssueId: string;
    };
    expect(nextPayload.policyRevision).toBe(revision);
    const nextContext = await policyContext(
      nextPayload,
      (active) => {
        writer = active;
      },
      child.id
    );
    const next = await queuePeriodicalRetentionArchives(ctx.handle.db, runtime, {
      ...nextPayload,
      ctx: nextContext,
    });
    expect(next).toMatchObject({ continued: false, held: false });
    expect(next.queued).toHaveLength(2);
    expect(reads).toBeGreaterThanOrEqual(12);
    expect(writerReads).toEqual([]);
  } finally {
    observeFullContentReads();
  }
  expect(
    await ctx.handle.db
      .selectFrom("jobs")
      .select("id")
      .where("type", "=", "library.rename")
      .execute()
  ).toHaveLength(12);
  const heldContext = await policyContext(payload);
  const held = await queuePeriodicalRetentionArchives(ctx.handle.db, runtime, {
    ...payload,
    ctx: heldContext,
  });
  expect(held.queued).toEqual([]);
  expect(held.continued).toBe(false);
});

it("advances past ten refused reviews so a healthy old issue behind that head is still archived", async () => {
  const items = [];
  for (let number = 1; number <= 12; number++) items.push(await issue(number));
  for (const item of items.slice(1, 11))
    writeFileSync(
      item.source.replace(/\.pdf$/, ".nfo"),
      "owned companion requires separate review"
    );
  const revision = await archivePolicy();
  const payload = { publicationId, policyRevision: revision };
  const planning = await policyContext(payload);
  const first = await queuePeriodicalRetentionArchives(ctx.handle.db, runtime, {
    ...payload,
    ctx: planning,
  });
  expect(first).toMatchObject({ queued: [], held: true, continued: true });
  const child = await ctx.handle.db
    .selectFrom("jobs")
    .selectAll()
    .where("type", "=", "periodicals.archive-retention")
    .where("parent_job_id", "=", planning.jobId)
    .executeTakeFirstOrThrow();
  const nextPayload = JSON.parse(child.payload) as {
    publicationId: string;
    policyRevision: string;
    afterIssueId: string;
  };
  expect(nextPayload.afterIssueId).toBe(items[1]!.id);
  const nextContext = await policyContext(nextPayload, undefined, child.id);
  const next = await queuePeriodicalRetentionArchives(ctx.handle.db, runtime, {
    ...nextPayload,
    ctx: nextContext,
  });
  expect(next).toMatchObject({ continued: false, held: true });
  expect(next.queued).toEqual([expect.objectContaining({ issueId: items[0]!.id })]);
  expect(
    await ctx.handle.db
      .selectFrom("jobs")
      .select("id")
      .where("type", "=", "library.rename")
      .execute()
  ).toHaveLength(1);
});

it("holds a changed policy revision or revoked policy actor before an automatic archive consumes its source", async () => {
  const first = await issue(1);
  const second = await issue(2);
  await issue(3);
  const revision = await archivePolicy();
  const payload = { publicationId, policyRevision: revision };
  const planning = await policyContext(payload);
  const admitted = await queuePeriodicalRetentionArchives(ctx.handle.db, runtime, {
    ...payload,
    ctx: planning,
  });
  expect(admitted.queued).toHaveLength(2);
  const oldPayload = JSON.stringify(payload);
  await repo.updatePublication(publicationId, { retentionRevision: randomUUID() });
  const firstPlan = admitted.queued.find((row) => row.issueId === first.id)!;
  const execution = (jobId: string) => ({
    jobId,
    signal: new AbortController().signal,
    assertActive: async () => undefined,
  });
  expect(
    (await runtime.renameOperations.execute(firstPlan.planId, false, execution(firstPlan.jobId)))
      .status
  ).toBe("needs_review");
  const stale = await queuePeriodicalRetentionArchives(ctx.handle.db, runtime, {
    ...payload,
    ctx: planning,
  });
  expect(stale).toMatchObject({
    queued: [],
    held: true,
    reason: "policy-or-target-changed",
    continued: false,
  });
  const secondPlan = admitted.queued.find((row) => row.issueId === second.id)!;
  await ctx.handle.db
    .updateTable("users")
    .set({ role: "user" })
    .where("id", "=", actorId)
    .execute();
  await expect(
    runtime.renameOperations.execute(secondPlan.planId, false, execution(secondPlan.jobId))
  ).rejects.toMatchObject({ statusCode: 403 });
  expect(existsSync(first.source)).toBe(true);
  expect(existsSync(second.source)).toBe(true);
  expect((await runtime.engine.get(planning.jobId))?.payload).toBe(oldPayload);
  expect(await ctx.handle.db.selectFrom("periodical_archives").selectAll().execute()).toEqual([]);
  expect(await ctx.handle.db.selectFrom("recycle_items").selectAll().execute()).toEqual([]);
});

it("reproves current old-issue eligibility when an admitted issue becomes one of the newest issues", async () => {
  const old = await issue(1);
  await issue(2);
  const revision = await archivePolicy();
  const payload = { publicationId, policyRevision: revision };
  const planning = await policyContext(payload);
  const result = await queuePeriodicalRetentionArchives(ctx.handle.db, runtime, {
    ...payload,
    ctx: planning,
  });
  expect(result.queued).toHaveLength(1);
  await ctx.handle.db
    .updateTable("periodical_issues")
    .set({ published_at: "2026-10-31T00:00:00.000Z" })
    .where("identity_id", "=", old.id)
    .execute();
  const planned = result.queued[0]!;
  expect(
    (
      await runtime.renameOperations.execute(planned.planId, false, {
        jobId: planned.jobId,
        signal: new AbortController().signal,
        assertActive: async () => undefined,
      })
    ).status
  ).toBe("needs_review");
  expect(existsSync(old.source)).toBe(true);
  expect(await ctx.handle.db.selectFrom("periodical_archives").selectAll().execute()).toEqual([]);
});

it("exposes previewed archive policy save and applies old issues through the existing durable rename worker", async () => {
  const old = await issue(1);
  await issue(2);
  const app = await buildApp({
    config: loadConfig({
      MEDIARR_ENV: "test",
      MEDIARR_DATA_DIR: directory,
      MEDIARR_LOG_LEVEL: "error",
    }),
    dbHandle: ctx.handle,
    runtime,
  });
  try {
    await app.ready();
    const login = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { username: "admin", password: "correct-horse-battery" },
    });
    const cookie = `mediarr_session=${login.cookies.find((item) => item.name === "mediarr_session")!.value}`;
    const base = `/api/v1/periodicals/${publicationId}`;
    const preview = await app.inject({
      method: "GET",
      url: `${base}/retention-preview?keepLatest=1&action=archive&archiveRootFolderId=${encodeURIComponent(targetId)}`,
      headers: { cookie },
    });
    expect(preview.statusCode, preview.body).toBe(200);
    expect(preview.json()).toMatchObject({
      candidateCount: 1,
      bytes: readFileSync(old.source).length,
      action: "archive",
      requiresFreshProof: true,
    });
    const save = await app.inject({
      method: "PUT",
      url: base,
      headers: { cookie },
      payload: {
        retentionAction: "archive",
        retentionKeepLatest: 1,
        archiveRootFolderId: targetId,
      },
    });
    expect(save.statusCode, save.body).toBe(200);
    expect(save.json().publication).toMatchObject({
      retentionAction: "archive",
      archiveActorId: actorId,
      archiveRootFolderId: targetId,
    });
    const job = await runtime.engine.get(save.json().retentionJobId);
    expect(JSON.parse(job!.payload)).toEqual({
      publicationId,
      policyRevision: save.json().publication.retentionRevision,
    });
    expect(job?.actor_user_id).toBe(actorId);
    expect(existsSync(old.source)).toBe(true);
    await runtime.engine.start();
    await vi.waitFor(
      async () => {
        expect(
          await ctx.handle.db.selectFrom("periodical_archives").selectAll().execute()
        ).toHaveLength(1);
      },
      { timeout: 10_000 }
    );
    expect(existsSync(old.source)).toBe(false);
    expect((await repo.getIssue(old.id))?.fileAssetId).toBe(old.assetId);
    expect(await ctx.handle.db.selectFrom("recycle_items").selectAll().execute()).toEqual([]);
  } finally {
    await runtime.engine.stop();
    await app.close();
  }
});

it("exposes review/apply and durable recovery controls with Observe refusal and atomic job admission", async () => {
  const old = await issue(1);
  const app = await buildApp({
    config: loadConfig({
      MEDIARR_ENV: "test",
      MEDIARR_DATA_DIR: directory,
      MEDIARR_LOG_LEVEL: "error",
    }),
    dbHandle: ctx.handle,
    runtime,
  });
  try {
    await app.ready();
    const login = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { username: "admin", password: "correct-horse-battery" },
    });
    const cookie = `mediarr_session=${login.cookies.find((c) => c.name === "mediarr_session")!.value}`;
    const base = `/api/v1/periodicals/${publicationId}/issues/${old.id}`;
    const previewUrl = `${base}/archive-preview?targetRootFolderId=${encodeURIComponent(targetId)}`;
    expect((await app.inject({ method: "GET", url: previewUrl })).statusCode).toBe(401);
    const preview = await app.inject({ method: "GET", url: previewUrl, headers: { cookie } });
    expect(preview.statusCode, preview.body).toBe(200);
    const payload = { targetRootFolderId: targetId, token: preview.json().token };
    await runtime.mode.setObserve(true);
    expect(
      (await app.inject({ method: "POST", url: `${base}/archive`, headers: { cookie }, payload }))
        .statusCode
    ).toBe(503);
    expect(await ctx.handle.db.selectFrom("rename_operations").selectAll().execute()).toEqual([]);
    await runtime.mode.setObserve(false);
    const queued = await app.inject({
      method: "POST",
      url: `${base}/archive`,
      headers: { cookie },
      payload,
    });
    expect(queued.statusCode, queued.body).toBe(202);
    expect(existsSync(old.source)).toBe(true);
    const operations = await app.inject({
      method: "GET",
      url: `${base}/archive-operations`,
      headers: { cookie },
    });
    expect(operations.statusCode, operations.body).toBe(200);
    expect(operations.json().operations).toEqual([
      { planId: queued.json().planId, status: "planned" },
    ]);
    await runtime.engine.start();
    await vi.waitFor(
      async () => {
        expect((await runtime.engine.get(queued.json().jobId))?.status).toBe("succeeded");
      },
      { timeout: 10_000 }
    );
    expect(existsSync(old.source)).toBe(false);
    expect(
      await ctx.handle.db.selectFrom("periodical_archives").selectAll().execute()
    ).toHaveLength(1);
  } finally {
    await runtime.engine.stop();
    await app.close();
  }
});
