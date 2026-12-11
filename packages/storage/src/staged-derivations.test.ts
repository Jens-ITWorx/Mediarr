import { randomUUID } from "node:crypto";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createSqliteTestDb, testDialects } from "@mediarr/database/testing";
import { nowIso, type Db } from "@mediarr/database";
import { StagedDerivationJournal } from "./staged-derivations.js";
import * as stagedProof from "./staged-derivations.js";
import { readBoundedImportJournal } from "./import-journal-proof.js";
import { ImportExecutor } from "./executor.js";
import type { ImportPlan } from "./plan.js";
import { testWriteAuthorizer } from "./testing.js";
import { hasActiveStagedDerivationClaim } from "./ownership.js";
import { partialPathFor } from "./fsops.js";

type WriteWrapper = <T>(trx: Db, id: string, work: () => Promise<T>) => Promise<T>;
const dialects = await testDialects();

async function createFixture(
  bindings?: unknown,
  withWrite?: WriteWrapper,
  create = createSqliteTestDb
) {
  const context = await create();
  const db = context.handle.db;
  const stamp = nowIso(),
    source = randomUUID(),
    plan = randomUUID(),
    id = randomUUID();
  await db
    .insertInto("file_assets")
    .values({
      id: source,
      path: "/synthetic/original.flac",
      size_bytes: 4096,
      mtime: null,
      media_info: null,
      discovered_at: stamp,
      verified_at: null,
      missing_since: null,
      created_at: stamp,
      updated_at: stamp,
      device_id: "1",
      inode: "10",
      link_count: 1,
      quick_hash: null,
      import_quality: null,
      import_revision: null,
      post_processing_until: null,
    })
    .execute();
  const copyPlan: ImportPlan = {
    id: plan,
    correlationId: id,
    captureTargetIdentity: true,
    files: [
      {
        sourcePath: "/synthetic/original.flac",
        targetPath: "/synthetic/stage.flac",
        sizeBytes: 4096,
        sourceQuickHash: "synthetic",
        sourceDevice: "1",
        sourceInode: "10",
        sourceLinkCount: 1,
        sourceType: "file",
        sourceContentSha256: "a".repeat(64),
        targetDevice: "1",
        strategy: "copy",
        crossDevice: false,
        role: "media",
      },
    ],
    collisions: [],
    requiredBytes: 4096,
    targetVolumeRoot: "/synthetic",
    volumeReservations: [{ deviceId: "1", volumeRoot: "/synthetic", bytes: 4096 }],
    minFreeBytes: 0,
    preserveSource: true,
    permissions: { mode: null },
    warnings: [],
  };
  const input = {
    id,
    kind: "flac_title",
    resourceRef: "music:synthetic",
    requestKey: id,
    sourceFileAssetId: source,
    copyPlanId: plan,
    copyPlan,
    stagePath: "/synthetic/stage.flac",
    targetPath: "/synthetic/corrected.flac",
    intent: { version: 1, title: "Reviewed title", sha256: "a".repeat(64) },
    ...(bindings === undefined ? {} : { bindings }),
  };
  const guard = vi.fn(async () => {});
  const journal = new StagedDerivationJournal(db, {
    guardWrite: guard,
    ...(withWrite ? { withWrite } : {}),
  });
  const executor = new ImportExecutor(db, { authorizeWrite: testWriteAuthorizer() });
  await executor.createPlan(copyPlan, (trx) => journal.materialize(trx, input));
  const owner = { jobId: randomUUID(), owner: "worker:one", token: randomUUID(), generation: 4 };
  const identity = {
    deviceId: "1",
    inode: "20",
    type: "file" as const,
    sizeBytes: 0,
    linkCount: 1,
  };
  const completeCopy = async () => {
    // A ledger fixture, not native filesystem acceptance: real copying is tested separately.
    const finished = nowIso();
    await db
      .updateTable("file_operations")
      .set({ state: "done", attempt: 1, started_at: finished, finished_at: finished })
      .where("plan_id", "=", plan)
      .execute();
    const place = await db
      .selectFrom("file_operations")
      .selectAll()
      .where("plan_id", "=", plan)
      .where("kind", "=", "place")
      .executeTakeFirstOrThrow();
    await db
      .updateTable("file_operations")
      .set({
        expected: JSON.stringify({
          ...JSON.parse(place.expected),
          targetReceipt: { ...identity, sizeBytes: 4096, sha256: "a".repeat(64) },
        }),
      })
      .where("id", "=", place.id)
      .execute();
    await db
      .updateTable("import_plans")
      .set({ status: "completed", completed_at: finished })
      .where("id", "=", plan)
      .execute();
  };
  return { ...context, db, id, plan, source, journal, guard, owner, identity, input, completeCopy };
}

describe.each(dialects)("staged derivation owner ledger [$name]", ({ create }) => {
  const fixture = (bindings?: unknown, withWrite?: WriteWrapper) =>
    createFixture(bindings, withWrite, create);
  const original = {
    deviceId: "1",
    inode: "10",
    type: "file" as const,
    sizeBytes: 4096,
    linkCount: 1 as const,
    sha256: "a".repeat(64),
  };
  const retirement = (artifact: unknown = null) => ({
    version: 1 as const,
    actorUserId: randomUUID(),
    original,
    artifact,
  });

  it("proves an unstarted retirement without releasing retained namespaces or writing", async () => {
    const f = await fixture();
    try {
      const row = await f.journal.retireUnplaced(f.id, 0, retirement());
      const proof = await readBoundedImportJournal(f.db, f.plan);
      const holds = await f.db
        .selectFrom("staged_derivation_artifact_holds")
        .selectAll()
        .where("derivation_id", "=", f.id)
        .orderBy("role")
        .execute();
      const snapshot = JSON.stringify({ row, proof, holds });
      f.guard.mockClear();
      expect(stagedProof.retiredUnstartedDerivationFromJournal).toBeTypeOf("function");
      expect(stagedProof.retiredUnstartedDerivationFromJournal(row, proof, holds)).toEqual({
        sourceFileAssetId: f.source,
        original,
        retiredAt: JSON.parse(row.retirement_evidence!).retiredAt,
      });
      for (const patch of [
        { phase: "planned" as const },
        { active_source_file_asset_id: f.source },
        { derived_file_asset_id: randomUUID() },
        { execution_job_id: f.owner.jobId },
        { execution_owner: f.owner.owner },
        { execution_token: f.owner.token },
        { execution_generation: 0 },
        { created_identity: JSON.stringify(f.identity) },
        { copy_receipt: "{}" },
        { sealed_evidence: "{}" },
        { placement_plan_id: f.plan },
        { placement_plan: "{}" },
        { placement_receipt: "{}" },
        { completed_at: new Date().toISOString() },
        { retirement_evidence: null },
        { updated_at: "invalid" },
        { error: "unresolved" },
      ])
        expect(() =>
          stagedProof.retiredUnstartedDerivationFromJournal({ ...row, ...patch }, proof, holds)
        ).toThrow();
      for (const badHolds of [
        holds.slice(1),
        [...holds, holds[0]!],
        holds.map((hold, i) => (i === 0 ? { ...hold, device_id: "1" } : hold)),
        holds.map((hold, i) => (i === 0 ? { ...hold, path: "/foreign" } : hold)),
      ])
        expect(() =>
          stagedProof.retiredUnstartedDerivationFromJournal(row, proof, badHolds)
        ).toThrow();
      const attempted = structuredClone(proof);
      attempted.steps[0]!.attempt = 1;
      expect(() =>
        stagedProof.retiredUnstartedDerivationFromJournal(row, attempted, holds)
      ).toThrow();
      expect(f.guard).not.toHaveBeenCalled();
      expect(
        JSON.stringify({
          row: await f.journal.read(f.id),
          proof,
          holds: await f.db
            .selectFrom("staged_derivation_artifact_holds")
            .selectAll()
            .where("derivation_id", "=", f.id)
            .orderBy("role")
            .execute(),
        })
      ).toBe(snapshot);
    } finally {
      await f.cleanup();
    }
  });

  it("retires a wholly untouched plan without deleting history or reserving the original", async () => {
    const f = await fixture();
    try {
      const before = await f.journal.read(f.id);
      const retired = await f.journal.retireUnplaced(f.id, 0, retirement());
      expect(retired).toMatchObject({
        phase: "cancelled",
        revision: 1,
        active_source_file_asset_id: null,
      });
      expect(retired.intent).toBe(before.intent);
      expect(await hasActiveStagedDerivationClaim(f.db, { fileAssetId: f.source })).toBe(false);
      expect(await hasActiveStagedDerivationClaim(f.db, { path: f.input.stagePath })).toBe(true);
      expect(
        await hasActiveStagedDerivationClaim(f.db, { path: partialPathFor(f.input.stagePath) })
      ).toBe(true);
      expect(await hasActiveStagedDerivationClaim(f.db, { path: f.input.targetPath })).toBe(true);
      expect(
        (
          await f.db
            .selectFrom("import_plans")
            .selectAll()
            .where("id", "=", f.plan)
            .executeTakeFirstOrThrow()
        ).plan
      ).toBe(JSON.stringify(f.input.copyPlan));
      expect(
        (
          await f.db
            .selectFrom("import_plans")
            .select("status")
            .where("id", "=", f.plan)
            .executeTakeFirstOrThrow()
        ).status
      ).toBe("invalidated");
      expect(
        (
          await f.db
            .selectFrom("file_operations")
            .selectAll()
            .where("plan_id", "=", f.plan)
            .execute()
        ).every((step) => step.state === "pending" && step.attempt === 0)
      ).toBe(true);
      await f.db.deleteFrom("file_assets").where("id", "=", f.source).execute();
      expect((await f.journal.read(f.id)).source_file_asset_id).toBe(f.source);
      expect(await hasActiveStagedDerivationClaim(f.db, { path: f.input.stagePath })).toBe(true);
    } finally {
      await f.cleanup();
    }
  });

  it("retains a created partial's physical aliases while fencing the old execution owner", async () => {
    const f = await fixture();
    try {
      await f.journal.claimCopy(f.id, 0, f.owner);
      await f.journal.recordCreated(f.id, 1, f.owner, f.identity);
      const artifact = {
        path: partialPathFor(f.input.stagePath),
        identity: { ...f.identity, sizeBytes: 1024 },
      };
      const row = await f.journal.retireUnplaced(f.id, 2, retirement(artifact));
      expect(row.execution_token).toBeNull();
      expect(row.created_identity).toBe(JSON.stringify(f.identity));
      expect(
        await hasActiveStagedDerivationClaim(f.db, { identity: original, fileAssetId: f.source })
      ).toBe(false);
      expect(
        await hasActiveStagedDerivationClaim(f.db, {
          path: "/elsewhere/alias.flac",
          identity: artifact.identity,
        })
      ).toBe(true);
      await expect(
        f.journal.recordCreated(f.id, row.revision, f.owner, f.identity)
      ).rejects.toThrow();
      await expect(f.journal.beginMutation(f.id, row.revision, f.owner)).rejects.toThrow();
    } finally {
      await f.cleanup();
    }
  });

  it("does not invent a legacy copy-plan link count when current original ownership is proven", async () => {
    const f = await fixture();
    try {
      const copyPlan = structuredClone(f.input.copyPlan);
      delete copyPlan.files[0]!.sourceLinkCount;
      const row = await f.journal.read(f.id);
      const intent = JSON.parse(row.intent);
      intent.copyPlan = copyPlan;
      await f.db
        .updateTable("staged_derivations")
        .set({ intent: JSON.stringify(intent) })
        .where("id", "=", f.id)
        .execute();
      await f.db
        .updateTable("import_plans")
        .set({ plan: JSON.stringify(copyPlan) })
        .where("id", "=", f.plan)
        .execute();
      const operations = await f.db
        .selectFrom("file_operations")
        .selectAll()
        .where("plan_id", "=", f.plan)
        .execute();
      for (const step of operations) {
        const expected = JSON.parse(step.expected);
        delete expected.sourceLinkCount;
        await f.db
          .updateTable("file_operations")
          .set({ expected: JSON.stringify(expected) })
          .where("id", "=", step.id)
          .execute();
      }
      expect((await f.journal.retireUnplaced(f.id, 0, retirement())).phase).toBe("cancelled");
    } finally {
      await f.cleanup();
    }
  });

  it("refuses absence after copying started without recorded exclusive ownership", async () => {
    const f = await fixture();
    try {
      await f.journal.claimCopy(f.id, 0, f.owner);
      await f.db
        .updateTable("file_operations")
        .set({ state: "in_progress", attempt: 1, started_at: nowIso() })
        .where("plan_id", "=", f.plan)
        .where("kind", "=", "copy")
        .execute();
      await expect(f.journal.retireUnplaced(f.id, 1, retirement())).rejects.toThrow();
      expect((await f.journal.read(f.id)).active_source_file_asset_id).toBe(f.source);
    } finally {
      await f.cleanup();
    }
  });

  it.each(["wrong-original", "wrong-object", "hardlink", "foreign-path", "stale-revision"])(
    "refuses %s without releasing the original or adding artifact holds",
    async (kind) => {
      const f = await fixture();
      try {
        await f.journal.claimCopy(f.id, 0, f.owner);
        await f.journal.recordCreated(f.id, 1, f.owner, f.identity);
        const proof = retirement({
          path: f.input.stagePath,
          identity: { ...f.identity, sizeBytes: 1024 },
        });
        if (kind === "wrong-original") proof.original = { ...original, sha256: "b".repeat(64) };
        if (kind === "wrong-object")
          proof.artifact = {
            path: f.input.stagePath,
            identity: { ...f.identity, inode: original.inode },
          };
        if (kind === "hardlink")
          proof.artifact = { path: f.input.stagePath, identity: { ...f.identity, linkCount: 2 } };
        if (kind === "foreign-path")
          proof.artifact = { path: "/synthetic/foreign.flac", identity: f.identity };
        await expect(
          f.journal.retireUnplaced(f.id, kind === "stale-revision" ? 1 : 2, proof)
        ).rejects.toThrow();
        expect((await f.journal.read(f.id)).active_source_file_asset_id).toBe(f.source);
        expect(
          await f.db.selectFrom("staged_derivation_artifact_holds").selectAll().execute()
        ).toEqual([]);
      } finally {
        await f.cleanup();
      }
    }
  );

  it("rolls back the release, plan invalidation, holds and domain audit after late authority loss", async () => {
    const f = await fixture();
    try {
      const commit = vi.fn(async () => {});
      f.guard.mockClear();
      f.guard
        .mockImplementationOnce(async () => {})
        .mockImplementationOnce(async () => {
          throw new Error("late authority lost");
        });
      await expect(f.journal.retireUnplaced(f.id, 0, retirement(), commit)).rejects.toThrow(
        "late authority lost"
      );
      expect(commit).toHaveBeenCalledOnce();
      expect((await f.journal.read(f.id)).active_source_file_asset_id).toBe(f.source);
      expect(
        (
          await f.db
            .selectFrom("import_plans")
            .select("status")
            .where("id", "=", f.plan)
            .executeTakeFirstOrThrow()
        ).status
      ).toBe("planned");
      expect(
        await f.db.selectFrom("staged_derivation_artifact_holds").selectAll().execute()
      ).toEqual([]);
    } finally {
      await f.cleanup();
    }
  });

  async function placedFixture(
    bindings?: unknown,
    withWrite?: WriteWrapper,
    createDatabase = create
  ) {
    const f = await createFixture(bindings, withWrite, createDatabase);
    await f.journal.claimCopy(f.id, 0, f.owner);
    await f.journal.recordCreated(f.id, 1, f.owner, f.identity);
    await f.completeCopy();
    const originalReceipt = { ...f.identity, sizeBytes: 4096, sha256: "a".repeat(64) };
    await f.journal.recordCopied(f.id, 2, f.owner, originalReceipt);
    await f.journal.beginMutation(f.id, 3, f.owner);
    const receipt = { ...originalReceipt, sha256: "b".repeat(64) };
    await f.journal.recordSealed(f.id, 4, f.owner, {
      version: 1,
      receipt,
      sourceSha256: originalReceipt.sha256,
      proof: { kind: "synthetic ledger witness" },
    });
    const placement: ImportPlan = {
      ...f.input.copyPlan,
      id: randomUUID(),
      preserveSource: false,
      requiredBytes: 0,
      volumeReservations: [{ deviceId: "1", volumeRoot: "/synthetic", bytes: 0 }],
      files: [
        {
          ...f.input.copyPlan.files[0]!,
          sourcePath: f.input.stagePath,
          targetPath: f.input.targetPath,
          strategy: "move",
          sourceInode: "20",
          sourceContentSha256: receipt.sha256,
        },
      ],
    };
    const executor = new ImportExecutor(f.db, { authorizeWrite: testWriteAuthorizer() });
    await executor.createPlan(placement, (trx) =>
      f.journal.materializePlacement(trx, f.id, 5, f.owner, placement).then(() => {})
    );
    const stamp = nowIso();
    await f.db
      .updateTable("file_operations")
      .set({ state: "done", attempt: 1, started_at: stamp, finished_at: stamp })
      .where("plan_id", "=", placement.id)
      .execute();
    const step = await f.db
      .selectFrom("file_operations")
      .selectAll()
      .where("plan_id", "=", placement.id)
      .where("kind", "=", "place")
      .executeTakeFirstOrThrow();
    await f.db
      .updateTable("file_operations")
      .set({ expected: JSON.stringify({ ...JSON.parse(step.expected), targetReceipt: receipt }) })
      .where("id", "=", step.id)
      .execute();
    await f.db
      .updateTable("import_plans")
      .set({ status: "completed", completed_at: stamp })
      .where("id", "=", placement.id)
      .execute();
    await f.journal.recordPlaced(f.id, 6, f.owner);
    return { ...f, placement, receipt };
  }

  it("reads completed staged lineage from both immutable journals without writes", async () => {
    const f = await placedFixture(undefined, undefined, create);
    try {
      const original = await f.db
        .selectFrom("file_assets")
        .selectAll()
        .where("id", "=", f.source)
        .executeTakeFirstOrThrow();
      const derived = randomUUID();
      await f.journal.completeMetadata(f.id, 7, f.owner, async (trx) => {
        await trx
          .insertInto("file_assets")
          .values({
            ...original,
            id: derived,
            path: f.input.targetPath,
            inode: f.receipt.inode,
          })
          .execute();
        return derived;
      });
      const row = await f.journal.read(f.id);
      const copy = await readBoundedImportJournal(f.db, f.plan);
      const placement = await readBoundedImportJournal(f.db, f.placement.id);
      const snapshot = JSON.stringify({ row, copy, placement });
      f.guard.mockClear();
      expect(stagedProof.completedStagedDerivationFromJournals).toBeTypeOf("function");
      expect(stagedProof.completedStagedDerivationFromJournals(row, copy, placement)).toEqual({
        sourceFileAssetId: f.source,
        derivedFileAssetId: derived,
        copied: { ...f.receipt, sha256: "a".repeat(64) },
        placed: f.receipt,
      });
      expect(f.guard).not.toHaveBeenCalled();
      expect(JSON.stringify({ row: await f.journal.read(f.id), copy, placement })).toBe(snapshot);
      const reject = (patch: Partial<typeof row>) =>
        expect(() =>
          stagedProof.completedStagedDerivationFromJournals({ ...row, ...patch }, copy, placement)
        ).toThrow(stagedProof.StagedDerivationConflict);
      for (const phase of [
        "planned",
        "copying",
        "copied",
        "mutating",
        "sealed",
        "placing",
        "metadata_pending",
        "needs_review",
        "cancelled",
      ] as const)
        reject({ phase });
      for (const patch of [
        { active_source_file_asset_id: f.source },
        { derived_file_asset_id: f.source },
        { derived_file_asset_id: null },
        { execution_job_id: f.owner.jobId },
        { execution_owner: f.owner.owner },
        { execution_token: f.owner.token },
        { execution_generation: 0 },
        { retirement_evidence: "{}" },
        { error: "unresolved" },
        { completed_at: null },
        { completed_at: "invalid" },
        { created_at: "invalid" },
        { updated_at: "invalid" },
        { placement_plan_id: f.plan },
        { copy_plan_id: randomUUID() },
        { stage_path: row.target_path },
        { target_path: "/elsewhere.flac" },
        { created_identity: null },
        { copy_receipt: null },
        { sealed_evidence: null },
        { placement_receipt: null },
        { placement_plan: null },
        { created_identity: JSON.stringify({ ...f.identity, inode: "21" }) },
        { copy_receipt: JSON.stringify({ ...f.receipt, sha256: "c".repeat(64) }) },
        { placement_receipt: JSON.stringify({ ...f.receipt, inode: "21" }) },
        {
          sealed_evidence: JSON.stringify({
            ...JSON.parse(row.sealed_evidence!),
            sourceSha256: "c".repeat(64),
          }),
        },
        { intent: " ".repeat(64_001) },
        { intent: row.intent.replace('"version":1', '"version":2,"version":1') },
        {
          placement_plan: row.placement_plan!.replace(
            '"preserveSource":false',
            '"preserveSource":true,"preserveSource":false'
          ),
        },
      ])
        reject(patch);
      for (const mutate of [
        (proof: typeof copy) => {
          proof.journal.status = "planned";
        },
        (proof: typeof copy) => {
          proof.journal.completed_at = null;
        },
        (proof: typeof copy) => {
          proof.steps[0]!.state = "pending";
        },
        (proof: typeof copy) => {
          proof.steps.pop();
        },
        (proof: typeof copy) => {
          proof.steps[0]!.source_path = "/foreign";
        },
        (proof: typeof copy) => {
          proof.steps[0]!.expected = proof.steps[0]!.expected.replace(
            '"sizeBytes":4096',
            '"sizeBytes":0,"sizeBytes":4096'
          );
        },
        (proof: typeof copy) => {
          const step = proof.steps.find((step) => JSON.parse(step.expected).targetReceipt)!;
          const expected = JSON.parse(step.expected);
          step.expected = JSON.stringify({
            ...expected,
            targetReceipt: { ...expected.targetReceipt, sha256: "c".repeat(64) },
          });
        },
      ]) {
        const badCopy = structuredClone(copy);
        mutate(badCopy);
        expect(() =>
          stagedProof.completedStagedDerivationFromJournals(row, badCopy, placement)
        ).toThrow();
        const badPlacement = structuredClone(placement);
        mutate(badPlacement);
        expect(() =>
          stagedProof.completedStagedDerivationFromJournals(row, copy, badPlacement)
        ).toThrow();
      }
      for (const invalid of [
        { preserveSource: 1 },
        { captureTargetIdentity: "yes" },
        { collisions: {} },
      ]) {
        const intent = JSON.parse(row.intent);
        Object.assign(intent.copyPlan, invalid);
        const forgedCopy = structuredClone(copy);
        forgedCopy.journal.plan = JSON.stringify(intent.copyPlan);
        expect(() =>
          stagedProof.completedStagedDerivationFromJournals(
            { ...row, intent: JSON.stringify(intent) },
            forgedCopy,
            placement
          )
        ).toThrow();
      }
    } finally {
      await f.cleanup();
    }
  });

  it("wraps full journal write admission around materialize, transitions, placement and completion", async () => {
    const seen: (string | undefined)[][] = [];
    const withWrite: WriteWrapper = async (trx, id, work) => {
      expect(trx.isTransaction).toBe(true);
      const before = await trx
        .selectFrom("staged_derivations")
        .select("phase")
        .where("id", "=", id)
        .executeTakeFirst();
      const result = await work();
      const after = await trx
        .selectFrom("staged_derivations")
        .select("phase")
        .where("id", "=", id)
        .executeTakeFirst();
      seen.push([before?.phase, after?.phase]);
      return result;
    };
    const f = await placedFixture(undefined, withWrite);
    try {
      const original = await f.db
        .selectFrom("file_assets")
        .selectAll()
        .where("id", "=", f.source)
        .executeTakeFirstOrThrow();
      const assetId = randomUUID();
      await f.journal.completeMetadata(f.id, 7, f.owner, async (trx) => {
        await trx
          .insertInto("file_assets")
          .values({ ...original, id: assetId, path: f.input.targetPath, inode: f.receipt.inode })
          .execute();
        return assetId;
      });
      expect(seen).toEqual([
        [undefined, "planned"],
        ["planned", "copying"],
        ["copying", "copying"],
        ["copying", "copied"],
        ["copied", "mutating"],
        ["mutating", "sealed"],
        ["sealed", "placing"],
        ["placing", "metadata_pending"],
        ["metadata_pending", "completed"],
      ]);
      expect((await f.journal.read(f.id)).derived_file_asset_id).toBe(assetId);
    } finally {
      await f.cleanup();
    }
  });
  it("rolls back journal write admission after initial materialization including the copy plan", async () => {
    const f = await fixture();
    try {
      await f.db.deleteFrom("staged_derivations").where("id", "=", f.id).execute();
      const copyPlan = { ...f.input.copyPlan, id: randomUUID() };
      const journal = new StagedDerivationJournal(f.db, {
        guardWrite: f.guard,
        withWrite: async <T>(trx: Db, id: string, work: () => Promise<T>): Promise<T> => {
          await work();
          expect(
            (
              await trx
                .selectFrom("staged_derivations")
                .select("phase")
                .where("id", "=", id)
                .executeTakeFirstOrThrow()
            ).phase
          ).toBe("planned");
          throw new Error("post-materialize admission lost");
        },
      });
      await expect(
        new ImportExecutor(f.db, { authorizeWrite: testWriteAuthorizer() }).createPlan(
          copyPlan,
          (trx) => journal.materialize(trx, { ...f.input, copyPlan, copyPlanId: copyPlan.id })
        )
      ).rejects.toThrow("post-materialize admission lost");
      expect(
        await f.db
          .selectFrom("staged_derivations")
          .select("id")
          .where("id", "=", f.id)
          .executeTakeFirst()
      ).toBeUndefined();
      expect(
        await f.db
          .selectFrom("import_plans")
          .select("id")
          .where("id", "=", copyPlan.id)
          .executeTakeFirst()
      ).toBeUndefined();
      expect(
        await f.db
          .selectFrom("file_operations")
          .select("id")
          .where("plan_id", "=", copyPlan.id)
          .execute()
      ).toEqual([]);
    } finally {
      await f.cleanup();
    }
  });
  it("rolls back journal write admission after placement materialization including the new plan", async () => {
    const f = await placedFixture();
    try {
      await f.db
        .updateTable("staged_derivations")
        .set({
          phase: "sealed",
          revision: 5,
          placement_plan_id: null,
          placement_plan: null,
          placement_receipt: null,
        })
        .where("id", "=", f.id)
        .execute();
      const before = await f.journal.read(f.id);
      const placement = { ...f.placement, id: randomUUID() };
      const journal = new StagedDerivationJournal(f.db, {
        guardWrite: f.guard,
        withWrite: async <T>(trx: Db, id: string, work: () => Promise<T>): Promise<T> => {
          await work();
          expect(
            (
              await trx
                .selectFrom("staged_derivations")
                .select("phase")
                .where("id", "=", id)
                .executeTakeFirstOrThrow()
            ).phase
          ).toBe("placing");
          throw new Error("post-placement admission lost");
        },
      });
      await expect(
        new ImportExecutor(f.db, { authorizeWrite: testWriteAuthorizer() }).createPlan(
          placement,
          (trx) => journal.materializePlacement(trx, f.id, 5, f.owner, placement).then(() => {})
        )
      ).rejects.toThrow("post-placement admission lost");
      expect(await f.journal.read(f.id)).toEqual(before);
      expect(
        await f.db
          .selectFrom("import_plans")
          .select("id")
          .where("id", "=", placement.id)
          .executeTakeFirst()
      ).toBeUndefined();
      expect(
        await f.db
          .selectFrom("file_operations")
          .select("id")
          .where("plan_id", "=", placement.id)
          .execute()
      ).toEqual([]);
    } finally {
      await f.cleanup();
    }
  });
  it("rolls back journal write admission when validation fails after the claim CAS", async () => {
    const f = await fixture();
    try {
      const before = await f.journal.read(f.id);
      const journal = new StagedDerivationJournal(f.db, {
        guardWrite: f.guard,
        withWrite: async <T>(trx: Db, id: string, work: () => Promise<T>) => {
          await work();
          expect(
            (
              await trx
                .selectFrom("staged_derivations")
                .select("phase")
                .where("id", "=", id)
                .executeTakeFirstOrThrow()
            ).phase
          ).toBe("copying");
          throw new Error("post-claim admission lost");
        },
      });
      await expect(journal.claimCopy(f.id, 0, f.owner)).rejects.toThrow(
        "post-claim admission lost"
      );
      expect(await f.journal.read(f.id)).toEqual(before);
    } finally {
      await f.cleanup();
    }
  });
  it("rolls back full journal write admission after retirement including holds and plan invalidation", async () => {
    const f = await fixture();
    try {
      const before = await f.journal.read(f.id);
      const journal = new StagedDerivationJournal(f.db, {
        guardWrite: f.guard,
        withWrite: async <T>(trx: Db, id: string, work: () => Promise<T>): Promise<T> => {
          await work();
          expect(
            (
              await trx
                .selectFrom("staged_derivations")
                .select("phase")
                .where("id", "=", id)
                .executeTakeFirstOrThrow()
            ).phase
          ).toBe("cancelled");
          throw new Error("post-retirement admission lost");
        },
      });
      await expect(journal.retireUnplaced(f.id, 0, retirement())).rejects.toThrow(
        "post-retirement admission lost"
      );
      expect(await f.journal.read(f.id)).toEqual(before);
      expect(
        await f.db.selectFrom("staged_derivation_artifact_holds").selectAll().execute()
      ).toEqual([]);
      expect(
        (
          await f.db
            .selectFrom("import_plans")
            .select("status")
            .where("id", "=", f.plan)
            .executeTakeFirstOrThrow()
        ).status
      ).toBe("planned");
    } finally {
      await f.cleanup();
    }
  });
  it("rolls back journal write admission after completed metadata and derived asset insertion", async () => {
    const f = await placedFixture();
    try {
      const before = await f.journal.read(f.id);
      const original = await f.db
        .selectFrom("file_assets")
        .selectAll()
        .where("id", "=", f.source)
        .executeTakeFirstOrThrow();
      const assetId = randomUUID();
      const journal = new StagedDerivationJournal(f.db, {
        guardWrite: f.guard,
        withWrite: async <T>(trx: Db, id: string, work: () => Promise<T>): Promise<T> => {
          await work();
          expect(
            (
              await trx
                .selectFrom("staged_derivations")
                .select("phase")
                .where("id", "=", id)
                .executeTakeFirstOrThrow()
            ).phase
          ).toBe("completed");
          throw new Error("post-completion admission lost");
        },
      });
      await expect(
        journal.completeMetadata(f.id, 7, f.owner, async (trx) => {
          await trx
            .insertInto("file_assets")
            .values({ ...original, id: assetId, path: f.input.targetPath, inode: f.receipt.inode })
            .execute();
          return assetId;
        })
      ).rejects.toThrow("post-completion admission lost");
      expect(await f.journal.read(f.id)).toEqual(before);
      expect(
        await f.db
          .selectFrom("file_assets")
          .select("id")
          .where("id", "=", assetId)
          .executeTakeFirst()
      ).toBeUndefined();
    } finally {
      await f.cleanup();
    }
  });
  it("keeps completed copy receipts immutable when an unplaced mutation is retired", async () => {
    const f = await fixture();
    try {
      await f.journal.claimCopy(f.id, 0, f.owner);
      await f.journal.recordCreated(f.id, 1, f.owner, f.identity);
      await f.completeCopy();
      await f.journal.recordCopied(f.id, 2, f.owner, {
        ...f.identity,
        sizeBytes: 4096,
        sha256: original.sha256,
      });
      await f.journal.beginMutation(f.id, 3, f.owner);
      const before = await f.db
        .selectFrom("import_plans")
        .selectAll()
        .where("id", "=", f.plan)
        .executeTakeFirstOrThrow();
      const steps = await f.db
        .selectFrom("file_operations")
        .selectAll()
        .where("plan_id", "=", f.plan)
        .orderBy("step_index")
        .execute();
      const row = await f.journal.retireUnplaced(
        f.id,
        4,
        retirement({ path: f.input.stagePath, identity: { ...f.identity, sizeBytes: 4096 } })
      );
      expect(row.phase).toBe("cancelled");
      expect(
        await f.db
          .selectFrom("import_plans")
          .selectAll()
          .where("id", "=", f.plan)
          .executeTakeFirstOrThrow()
      ).toEqual(before);
      expect(
        await f.db
          .selectFrom("file_operations")
          .selectAll()
          .where("plan_id", "=", f.plan)
          .orderBy("step_index")
          .execute()
      ).toEqual(steps);
      expect(await hasActiveStagedDerivationClaim(f.db, { identity: f.identity })).toBe(true);
    } finally {
      await f.cleanup();
    }
  });

  it("never substitutes retirement for placed-copy metadata recovery", async () => {
    const f = await placedFixture();
    try {
      await f.journal.retainForReview(
        f.id,
        7,
        f.owner,
        "fixture stopped after completed placement"
      );
      const before = await f.journal.read(f.id);
      await expect(
        f.journal.retireUnplaced(
          f.id,
          8,
          retirement({ path: f.input.stagePath, identity: { ...f.identity, sizeBytes: 4096 } })
        )
      ).rejects.toThrow(/unplaced/);
      expect(await f.journal.read(f.id)).toEqual(before);
      expect(
        await f.db.selectFrom("staged_derivation_artifact_holds").selectAll().execute()
      ).toEqual([]);
    } finally {
      await f.cleanup();
    }
  });

  it("does not turn unrelated retired history into a global 128-record admission limit", async () => {
    const f = await fixture();
    try {
      const retired = await f.journal.retireUnplaced(f.id, 0, retirement());
      const plan = await f.db
        .selectFrom("import_plans")
        .selectAll()
        .where("id", "=", f.plan)
        .executeTakeFirstOrThrow();
      // Structural historical rows, not additional native or operator retirements.
      for (let i = 0; i < 129; i++) {
        const id = randomUUID(),
          copyPlanId = randomUUID(),
          stage = `/unrelated/history-${i}.flac`;
        await f.db
          .insertInto("import_plans")
          .values({ ...plan, id: copyPlanId })
          .execute();
        await f.db
          .insertInto("staged_derivations")
          .values({
            ...retired,
            id,
            request_key: id,
            copy_plan_id: copyPlanId,
            stage_path: stage,
            target_path: `${stage}.final`,
          })
          .execute();
        const resolved = path.resolve(stage);
        await f.db
          .insertInto("staged_derivation_artifact_holds")
          .values({
            derivation_id: id,
            role: "stage",
            path: stage,
            normalized_path: process.platform === "win32" ? resolved.toLowerCase() : resolved,
            device_id: null,
            inode: null,
          })
          .execute();
      }
      expect(
        await hasActiveStagedDerivationClaim(f.db, { fileAssetId: f.source, identity: original })
      ).toBe(false);
      expect(await hasActiveStagedDerivationClaim(f.db, { path: "/unrelated/not-held.flac" })).toBe(
        false
      );
      expect(
        await hasActiveStagedDerivationClaim(f.db, { path: "/unrelated/./history-128.flac" })
      ).toBe(true);
    } finally {
      await f.cleanup();
    }
  });

  it.each([undefined, 2])(
    "refuses recorded copy linkCount %s without inventing exclusive ownership",
    async (linkCount) => {
      const f = await fixture();
      try {
        await f.journal.claimCopy(f.id, 0, f.owner);
        await f.journal.recordCreated(f.id, 1, f.owner, f.identity);
        await f.completeCopy();
        const step = await f.db
          .selectFrom("file_operations")
          .selectAll()
          .where("plan_id", "=", f.plan)
          .where("kind", "=", "place")
          .executeTakeFirstOrThrow();
        const expected = JSON.parse(step.expected);
        if (linkCount === undefined) delete expected.targetReceipt.linkCount;
        else expected.targetReceipt.linkCount = linkCount;
        await f.db
          .updateTable("file_operations")
          .set({ expected: JSON.stringify(expected) })
          .where("id", "=", step.id)
          .execute();
        await expect(
          f.journal.recordCopied(f.id, 2, f.owner, {
            ...f.identity,
            sizeBytes: 4096,
            sha256: "a".repeat(64),
          })
        ).rejects.toThrow();
        expect((await f.journal.read(f.id)).phase).toBe("copying");
        expect((await f.journal.read(f.id)).copy_receipt).toBeNull();
      } finally {
        await f.cleanup();
      }
    }
  );

  it.each([undefined, 2])(
    "refuses recorded placement linkCount %s during receipt-only recovery",
    async (linkCount) => {
      const f = await placedFixture();
      try {
        const before = await f.journal.read(f.id);
        const step = await f.db
          .selectFrom("file_operations")
          .selectAll()
          .where("plan_id", "=", f.placement.id)
          .where("kind", "=", "place")
          .executeTakeFirstOrThrow();
        const expected = JSON.parse(step.expected);
        if (linkCount === undefined) delete expected.targetReceipt.linkCount;
        else expected.targetReceipt.linkCount = linkCount;
        await f.db
          .updateTable("file_operations")
          .set({ expected: JSON.stringify(expected) })
          .where("id", "=", step.id)
          .execute();
        await expect(
          f.journal.claimPlacedRecovery(f.id, before.revision, { ...f.owner, token: randomUUID() })
        ).rejects.toThrow();
        expect(await f.journal.read(f.id)).toEqual(before);
      } finally {
        await f.cleanup();
      }
    }
  );

  it("admits reviewed stage and target paths beyond the unrelated 256-character label bound", async () => {
    const f = await fixture();
    try {
      await f.db.deleteFrom("staged_derivations").where("id", "=", f.id).execute();
      const stagePath = `/synthetic/${"d/".repeat(130)}stage.flac`;
      const targetPath = `/synthetic/${"d/".repeat(130)}corrected.flac`;
      const plan = {
        ...f.input.copyPlan,
        id: randomUUID(),
        files: [{ ...f.input.copyPlan.files[0]!, targetPath: stagePath }],
      };
      await new ImportExecutor(f.db, { authorizeWrite: testWriteAuthorizer() }).createPlan(
        plan,
        (trx) =>
          f.journal.materialize(trx, {
            ...f.input,
            copyPlanId: plan.id,
            copyPlan: plan,
            stagePath,
            targetPath,
          })
      );
      const row = await f.journal.read(f.id);
      expect(row.stage_path).toBe(stagePath);
      expect(row.target_path).toBe(targetPath);
    } finally {
      await f.cleanup();
    }
  });

  it("persists immutable outer bindings independently of the strict native review", async () => {
    const bindings = {
      version: 1,
      music: {
        albumId: randomUUID(),
        editionId: randomUUID(),
        trackId: randomUUID(),
        actorId: randomUUID(),
      },
      root: { path: "/synthetic" },
      jobPayload: { kind: "synthetic ledger witness" },
    };
    const beforeBindings = structuredClone(bindings);
    const f = await fixture(bindings);
    try {
      const before = await f.journal.read(f.id);
      expect(JSON.parse(before.intent)).toEqual({
        version: 1,
        review: f.input.intent,
        copyPlan: f.input.copyPlan,
        bindings: beforeBindings,
      });
      bindings.music.trackId = randomUUID();
      await f.journal.claimCopy(f.id, 0, f.owner);
      await f.journal.recordCreated(f.id, 1, f.owner, f.identity);
      await f.completeCopy();
      await f.journal.recordCopied(f.id, 2, f.owner, {
        ...f.identity,
        sizeBytes: 4096,
        sha256: "a".repeat(64),
      });
      await f.journal.beginMutation(f.id, 3, f.owner);
      await f.journal.retainForReview(f.id, 4, f.owner, "interrupted native child");
      expect((await f.journal.read(f.id)).intent).toBe(before.intent);
    } finally {
      await f.cleanup();
    }
  });

  it("bounds the entire immutable envelope including optional bindings before materialization", async () => {
    const f = await fixture();
    try {
      await f.db.deleteFrom("staged_derivations").where("id", "=", f.id).execute();
      const plan = { ...f.input.copyPlan, id: randomUUID() };
      await expect(
        new ImportExecutor(f.db, { authorizeWrite: testWriteAuthorizer() }).createPlan(
          plan,
          (trx) =>
            f.journal.materialize(trx, {
              ...f.input,
              id: randomUUID(),
              copyPlanId: plan.id,
              copyPlan: plan,
              bindings: { payload: "x".repeat(64_000) },
            })
        )
      ).rejects.toThrow(/bounded limit/);
      expect(
        await f.db
          .selectFrom("import_plans")
          .select("id")
          .where("id", "=", plan.id)
          .executeTakeFirst()
      ).toBeUndefined();
    } finally {
      await f.cleanup();
    }
  });

  it("recovers only completed sealed placement evidence, without rewriting original plans or copy receipts", async () => {
    const bindings = {
      version: 1,
      actorId: randomUUID(),
      trackId: randomUUID(),
      jobPayload: { kind: "synthetic ledger witness" },
    };
    const originalBindings = structuredClone(bindings);
    const f = await placedFixture(bindings);
    try {
      const before = await f.journal.read(f.id);
      expect(JSON.parse(before.intent).bindings).toEqual(originalBindings);
      bindings.trackId = randomUUID();
      const plans = await f.db.selectFrom("import_plans").selectAll().orderBy("id").execute();
      const nextOwner = { ...f.owner, jobId: randomUUID(), token: randomUUID() };
      const recovered = await f.journal.claimPlacedRecovery(f.id, 7, nextOwner);
      expect(recovered.execution_job_id).toBe(nextOwner.jobId);
      expect(recovered.phase).toBe("metadata_pending");
      expect(recovered.copy_receipt).toBe(before.copy_receipt);
      expect(recovered.sealed_evidence).toBe(before.sealed_evidence);
      expect(recovered.intent).toBe(before.intent);
      expect(await f.db.selectFrom("import_plans").selectAll().orderBy("id").execute()).toEqual(
        plans
      );
      const assetId = randomUUID();
      const original = await f.db
        .selectFrom("file_assets")
        .selectAll()
        .where("id", "=", f.source)
        .executeTakeFirstOrThrow();
      const completed = await f.journal.completeMetadata(f.id, 8, nextOwner, async (trx) => {
        await trx
          .insertInto("file_assets")
          .values({
            ...original,
            id: assetId,
            path: f.input.targetPath,
            inode: f.receipt.inode,
            quick_hash: null,
          })
          .execute();
        return assetId;
      });
      expect(completed.phase).toBe("completed");
      expect(completed.derived_file_asset_id).toBe(assetId);
      expect(completed.active_source_file_asset_id).toBeNull();
      expect(completed.execution_token).toBeNull();
      expect(completed.intent).toBe(before.intent);
      expect(JSON.parse(completed.intent).bindings).toEqual(originalBindings);
      expect(
        await f.db
          .selectFrom("file_assets")
          .selectAll()
          .where("id", "=", f.source)
          .executeTakeFirstOrThrow()
      ).toEqual(original);
      await expect(f.journal.claimPlacedRecovery(f.id, 9, nextOwner)).rejects.toThrow();
    } finally {
      await f.cleanup();
    }
  });

  it("rolls back derived metadata on late authority loss and refuses unsealed or incomplete recovery", async () => {
    const f = await placedFixture();
    try {
      const assetId = randomUUID();
      const original = await f.db
        .selectFrom("file_assets")
        .selectAll()
        .where("id", "=", f.source)
        .executeTakeFirstOrThrow();
      await expect(
        f.journal.completeMetadata(f.id, 7, f.owner, async (trx) => {
          await trx
            .insertInto("file_assets")
            .values({ ...original, id: assetId, path: f.input.targetPath, inode: f.receipt.inode })
            .execute();
          f.guard.mockRejectedValueOnce(new Error("authority changed at commit"));
          return assetId;
        })
      ).rejects.toThrow("authority changed at commit");
      expect(
        await f.db
          .selectFrom("file_assets")
          .select("id")
          .where("id", "=", assetId)
          .executeTakeFirst()
      ).toBeUndefined();
      expect((await f.journal.read(f.id)).phase).toBe("metadata_pending");
      await f.db
        .updateTable("file_operations")
        .set({ state: "pending" })
        .where("plan_id", "=", f.placement.id)
        .where("kind", "=", "verify")
        .execute();
      await expect(f.journal.claimPlacedRecovery(f.id, 7, f.owner)).rejects.toThrow();
      expect((await f.journal.read(f.id)).revision).toBe(7);
    } finally {
      await f.cleanup();
    }
    const unsealed = await fixture();
    try {
      await unsealed.journal.claimCopy(unsealed.id, 0, unsealed.owner);
      await unsealed.journal.retainForReview(
        unsealed.id,
        1,
        unsealed.owner,
        "copy did not complete"
      );
      await expect(
        unsealed.journal.claimPlacedRecovery(unsealed.id, 2, unsealed.owner)
      ).rejects.toThrow();
    } finally {
      await unsealed.cleanup();
    }
  });
  it("accepts sealing only for the same copy object, original digest and current mutation owner", async () => {
    const f = await fixture();
    try {
      await f.journal.claimCopy(f.id, 0, f.owner);
      await f.journal.recordCreated(f.id, 1, f.owner, f.identity);
      const receipt = { ...f.identity, sizeBytes: 4096, sha256: "a".repeat(64) };
      await expect(f.journal.recordCopied(f.id, 2, f.owner, receipt)).rejects.toThrow();
      await f.completeCopy();
      await expect(
        f.journal.recordCopied(f.id, 2, f.owner, { ...receipt, sha256: "b".repeat(64) })
      ).rejects.toThrow();
      await f.journal.recordCopied(f.id, 2, f.owner, receipt);
      await f.journal.beginMutation(f.id, 3, f.owner);
      const seal = {
        version: 1,
        receipt: { ...receipt, sha256: "b".repeat(64) },
        sourceSha256: receipt.sha256,
        proof: { kind: "synthetic ledger witness" },
      };
      await expect(
        f.journal.recordSealed(f.id, 4, f.owner, { ...seal, sourceSha256: "c".repeat(64) })
      ).rejects.toThrow();
      await expect(
        f.journal.recordSealed(f.id, 4, f.owner, {
          ...seal,
          receipt: { ...seal.receipt, inode: "21" },
        })
      ).rejects.toThrow();
      await expect(
        f.journal.recordSealed(f.id, 4, f.owner, {
          ...seal,
          receipt: { ...seal.receipt, sizeBytes: 4097 },
        })
      ).rejects.toThrow();
      const sealed = await f.journal.recordSealed(f.id, 4, f.owner, seal);
      expect(sealed.phase).toBe("sealed");
      expect(sealed.copy_receipt).toBe(JSON.stringify(receipt));
      expect(sealed.sealed_evidence).toBe(JSON.stringify(seal));
      await expect(f.journal.beginMutation(f.id, 5, f.owner)).rejects.toThrow();
    } finally {
      await f.cleanup();
    }
  });
  it("atomically binds immutable intent to the copy plan and fences stale revisions/owners", async () => {
    const f = await fixture();
    try {
      const before = await f.journal.read(f.id);
      const claimed = await f.journal.claimCopy(f.id, 0, f.owner);
      expect(claimed.phase).toBe("copying");
      expect(claimed.revision).toBe(1);
      await expect(f.journal.claimCopy(f.id, 0, f.owner)).rejects.toThrow(/changed/);
      await expect(
        f.journal.recordCreated(f.id, 1, { ...f.owner, token: randomUUID() }, f.identity)
      ).rejects.toThrow(/changed/);
      const created = await f.journal.recordCreated(f.id, 1, f.owner, f.identity);
      expect(created.created_identity).toBe(JSON.stringify(f.identity));
      expect(created.intent).toBe(before.intent);
      expect(created.copy_plan_id).toBe(before.copy_plan_id);
      expect(created.source_file_asset_id).toBe(before.source_file_asset_id);
      expect(created.active_source_file_asset_id).toBe(f.source);
      await expect(f.journal.recordCreated(f.id, 2, f.owner, f.identity)).rejects.toThrow(
        /created|changed/
      );
    } finally {
      await f.cleanup();
    }
  });

  it("commits no ownership when the in-transaction authority guard refuses", async () => {
    const f = await fixture();
    try {
      f.guard.mockRejectedValueOnce(new Error("retired generation"));
      await expect(f.journal.claimCopy(f.id, 0, f.owner)).rejects.toThrow("retired generation");
      expect((await f.journal.read(f.id)).revision).toBe(0);
      expect((await f.journal.read(f.id)).execution_token).toBeNull();
    } finally {
      await f.cleanup();
    }
  });

  it("retains interrupted mutation evidence and cannot silently adopt or retry it", async () => {
    const f = await fixture();
    try {
      await f.journal.claimCopy(f.id, 0, f.owner);
      await f.journal.recordCreated(f.id, 1, f.owner, f.identity);
      await f.completeCopy();
      const copied = await f.journal.recordCopied(f.id, 2, f.owner, {
        ...f.identity,
        sizeBytes: 4096,
        sha256: "a".repeat(64),
      });
      const mutating = await f.journal.beginMutation(f.id, copied.revision, f.owner);
      await expect(
        f.journal.claimCopy(f.id, mutating.revision, { ...f.owner, generation: 5 })
      ).rejects.toThrow(/changed/);
      const held = await f.journal.retainForReview(
        f.id,
        mutating.revision,
        f.owner,
        "interrupted child"
      );
      expect(held.phase).toBe("needs_review");
      expect(held.created_identity).toBe(mutating.created_identity);
      expect(held.copy_receipt).toBe(mutating.copy_receipt);
      expect(held.active_source_file_asset_id).toBe(f.source);
      expect(held.execution_token).toBe(f.owner.token);
      await expect(f.journal.beginMutation(f.id, held.revision, f.owner)).rejects.toThrow(
        /changed/
      );
    } finally {
      await f.cleanup();
    }
  });

  it("refuses nonempty, linked, original-object and malformed creation receipts", async () => {
    const f = await fixture();
    try {
      await f.journal.claimCopy(f.id, 0, f.owner);
      for (const identity of [
        { ...f.identity, sizeBytes: 1 },
        { ...f.identity, linkCount: 2 },
        { ...f.identity, type: "symlink" },
        { ...f.identity, inode: "10" },
        { ...f.identity, inode: "x".repeat(65) },
      ])
        await expect(f.journal.recordCreated(f.id, 1, f.owner, identity)).rejects.toThrow();
      expect((await f.journal.read(f.id)).created_identity).toBeNull();
    } finally {
      await f.cleanup();
    }
  });

  it("bounds corrupt stored cells before driver hydration and rejects missing evidence", async () => {
    const f = await fixture();
    try {
      await f.db
        .updateTable("staged_derivations")
        .set({ intent: "x".repeat(64_001) })
        .where("id", "=", f.id)
        .execute();
      await expect(f.journal.read(f.id)).rejects.toThrow(/bounded|invalid/);
      await expect(f.journal.read(randomUUID())).rejects.toThrow(/bounded|invalid/);
    } finally {
      await f.cleanup();
    }
  });

  it("rolls back the materialized intent and plan together on duplicate source admission", async () => {
    const f = await fixture();
    try {
      const other = randomUUID();
      const otherPlan = {
        ...f.input.copyPlan,
        id: other,
        files: [{ ...f.input.copyPlan.files[0]!, targetPath: "/synthetic/second.flac" }],
      };
      await expect(
        f.db.transaction().execute(async (trx) => {
          const stamp = nowIso();
          await trx
            .insertInto("import_plans")
            .values({
              id: other,
              correlation_id: other,
              plan: JSON.stringify(otherPlan),
              status: "planned",
              op_count: 0,
              error: null,
              created_at: stamp,
              updated_at: stamp,
              completed_at: null,
            })
            .execute();
          await f.journal.materialize(trx, {
            ...f.input,
            id: other,
            requestKey: other,
            copyPlanId: other,
            copyPlan: otherPlan,
            stagePath: "/synthetic/second.flac",
          });
        })
      ).rejects.toThrow(/unique|duplicate/i);
      expect(
        await f.db
          .selectFrom("import_plans")
          .select("id")
          .where("id", "=", other)
          .executeTakeFirst()
      ).toBeUndefined();
      expect((await f.journal.read(f.id)).phase).toBe("planned");
    } finally {
      await f.cleanup();
    }
  });
});
