import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { testDialects } from "@mediarr/database/testing";
import { nowIso, type Db } from "@mediarr/database";
import { withMusicRepresentationWrite } from "@mediarr/domain";
import { ImportExecutor, StagedDerivationJournal, type ImportPlan } from "@mediarr/storage";
import { testWriteAuthorizer } from "@mediarr/storage/testing";
import { createMusicDesiredFixture } from "../../test-fixtures/music-rendition-desired.js";
import { inspectMusicRenditionDesiredStagedHistory } from "./musicRenditionDesiredStagedHistory.js";

async function createFixture(
  db: Db,
  target: { albumIdentityId: string; representationId: string },
  finish: "retired" | "completed" = "retired"
) {
  const stamp = nowIso();
  const sourceFileAssetId = randomUUID();
  const id = randomUUID();
  const plan: ImportPlan = {
    id: randomUUID(),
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
  await db
    .insertInto("file_assets")
    .values({
      id: sourceFileAssetId,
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
  const journal = new StagedDerivationJournal(db, { guardWrite: async () => undefined });
  const executor = new ImportExecutor(db, { authorizeWrite: testWriteAuthorizer() });
  await executor.createPlan(plan, (trx) =>
    journal.materialize(trx, {
      id,
      kind: "flac_title",
      resourceRef: `music-rendition:${target.representationId}`,
      requestKey: id,
      sourceFileAssetId,
      copyPlanId: plan.id,
      copyPlan: plan,
      stagePath: "/synthetic/stage.flac",
      targetPath: "/synthetic/corrected.flac",
      intent: { version: 1, title: "Synthetic title", sha256: "a".repeat(64) },
    })
  );
  if (finish === "retired") {
    await journal.retireUnplaced(id, 0, {
      version: 1,
      actorUserId: randomUUID(),
      original: {
        deviceId: "1",
        inode: "10",
        type: "file",
        sizeBytes: 4096,
        linkCount: 1,
        sha256: "a".repeat(64),
      },
      artifact: null,
    });
    return { id, planId: plan.id };
  }

  const owner = { jobId: randomUUID(), owner: "worker:music", token: randomUUID(), generation: 4 };
  const created = {
    deviceId: "1",
    inode: "20",
    type: "file" as const,
    sizeBytes: 0,
    linkCount: 1 as const,
  };
  await journal.claimCopy(id, 0, owner);
  await journal.recordCreated(id, 1, owner, created);
  const copied = { ...created, sizeBytes: 4096, sha256: "a".repeat(64) };
  const completionStamp = nowIso();
  await db
    .updateTable("file_operations")
    .set({ state: "done", attempt: 1, started_at: completionStamp, finished_at: completionStamp })
    .where("plan_id", "=", plan.id)
    .execute();
  const copyPlace = await db
    .selectFrom("file_operations")
    .selectAll()
    .where("plan_id", "=", plan.id)
    .where("kind", "=", "place")
    .executeTakeFirstOrThrow();
  await db
    .updateTable("file_operations")
    .set({ expected: JSON.stringify({ ...JSON.parse(copyPlace.expected), targetReceipt: copied }) })
    .where("id", "=", copyPlace.id)
    .execute();
  await db
    .updateTable("import_plans")
    .set({ status: "completed", completed_at: completionStamp })
    .where("id", "=", plan.id)
    .execute();
  await journal.recordCopied(id, 2, owner, copied);
  await journal.beginMutation(id, 3, owner);
  const placed = { ...copied, sha256: "b".repeat(64) };
  await journal.recordSealed(id, 4, owner, {
    version: 1,
    receipt: placed,
    sourceSha256: copied.sha256,
    proof: { kind: "synthetic staged mutation" },
  });
  const placement: ImportPlan = {
    ...plan,
    id: randomUUID(),
    preserveSource: false,
    requiredBytes: 0,
    volumeReservations: [{ deviceId: "1", volumeRoot: "/synthetic", bytes: 0 }],
    files: [
      {
        ...plan.files[0]!,
        sourcePath: "/synthetic/stage.flac",
        targetPath: "/synthetic/corrected.flac",
        strategy: "move",
        sourceInode: "20",
        sourceContentSha256: placed.sha256,
      },
    ],
  };
  await executor.createPlan(placement, (trx) =>
    journal.materializePlacement(trx, id, 5, owner, placement).then(() => undefined)
  );
  await db
    .updateTable("file_operations")
    .set({ state: "done", attempt: 1, started_at: completionStamp, finished_at: completionStamp })
    .where("plan_id", "=", placement.id)
    .execute();
  const placeStep = await db
    .selectFrom("file_operations")
    .selectAll()
    .where("plan_id", "=", placement.id)
    .where("kind", "=", "place")
    .executeTakeFirstOrThrow();
  await db
    .updateTable("file_operations")
    .set({ expected: JSON.stringify({ ...JSON.parse(placeStep.expected), targetReceipt: placed }) })
    .where("id", "=", placeStep.id)
    .execute();
  await db
    .updateTable("import_plans")
    .set({ status: "completed", completed_at: completionStamp })
    .where("id", "=", placement.id)
    .execute();
  await journal.recordPlaced(id, 6, owner);
  const sourceAsset = await db
    .selectFrom("file_assets")
    .selectAll()
    .where("id", "=", sourceFileAssetId)
    .executeTakeFirstOrThrow();
  const derivedFileAssetId = randomUUID();
  await journal.completeMetadata(id, 7, owner, async (trx) => {
    await trx
      .insertInto("file_assets")
      .values({
        ...sourceAsset,
        id: derivedFileAssetId,
        path: "/synthetic/corrected.flac",
        inode: "20",
      })
      .execute();
    return derivedFileAssetId;
  });
  return { id, planId: plan.id, placementPlanId: placement.id };
}

describe.each(await testDialects())("Music staged history [$name]", ({ create, name }) => {
  let f: Awaited<ReturnType<typeof createMusicDesiredFixture>>;
  beforeEach(async () => {
    f = await createMusicDesiredFixture(create);
  });
  afterEach(async () => f?.cleanup());

  const read = (db: Db = f.db, budget = { remainingRows: 500, remainingBytes: 1_048_576 }) =>
    inspectMusicRenditionDesiredStagedHistory(db, f.target, budget);

  it("binds even an empty historical revision to its exact rendition target", async () => {
    const before = await read();
    const other = await inspectMusicRenditionDesiredStagedHistory(
      f.db,
      { ...f.target, representationId: randomUUID() },
      { remainingRows: 500, remainingBytes: 1_048_576 }
    );
    expect(other.revision).not.toBe(before.revision);
  });

  it("returns a structural witness for an untouched cancellation and all three retained holds", async () => {
    const stage = await createFixture(f.db, f.target);
    const output = await read();
    expect(output).toMatchObject({
      witnesses: [{ kind: "retired-unstarted", derivationId: stage.id }],
      consumed: { rows: expect.any(Number), bytes: expect.any(Number) },
    });
    expect(output.consumed.rows).toBeGreaterThanOrEqual(5);
    expect(JSON.stringify(output)).not.toContain("/synthetic");
  });

  it("rejects a missing retained namespace hold without accepting the retirement", async () => {
    const stage = await createFixture(f.db, f.target);
    await f.db
      .deleteFrom("staged_derivation_artifact_holds")
      .where("derivation_id", "=", stage.id)
      .where("role", "=", "partial")
      .execute();
    expect(await read()).toMatchObject({ witnesses: [], outcomes: [{ accepted: false }] });
  });

  it("revises the witness when a rejected nested journal changes", async () => {
    const stage = await createFixture(f.db, f.target);
    const before = await read();
    await f.db
      .updateTable("file_operations")
      .set({ error: "changed retained error" })
      .where("plan_id", "=", stage.planId)
      .execute();
    expect((await read()).revision).not.toBe(before.revision);
  });

  it("requires both canonical journals for completed lineage", async () => {
    const stage = await createFixture(f.db, f.target, "completed");
    expect((await read()).witnesses).toMatchObject([{ derivationId: stage.id, kind: "completed" }]);
    await f.db
      .updateTable("import_plans")
      .set({ status: "invalidated" })
      .where("id", "=", stage.placementPlanId!)
      .execute();
    expect((await read()).witnesses).toEqual([]);
  });

  it("rejects oversized staged metadata before hydrating raw derivation cells", async () => {
    const stage = await createFixture(f.db, f.target);
    await f.db
      .updateTable("staged_derivations")
      .set({ intent: "x".repeat(262_145) })
      .where("id", "=", stage.id)
      .execute();
    let hydrated = false;
    const guarded = f.db.withPlugin({
      transformQuery: ({ node }) => node,
      transformResult: async ({ result }) => {
        if (result.rows.some((row) => row && typeof row === "object" && "intent" in row))
          hydrated = true;
        return result;
      },
    });
    await expect(read(guarded)).rejects.toMatchObject({ statusCode: 409 });
    expect(hydrated).toBe(false);
  });

  it("charges nested journal and operation rows against the caller's shared budget", async () => {
    const stage = await createFixture(f.db, f.target);
    const rows = await f.db
      .selectFrom("file_operations")
      .selectAll()
      .where("plan_id", "=", stage.planId)
      .execute();
    const extraRows = rows.length + 1;
    await expect(
      read(f.db, { remainingRows: extraRows - 1, remainingBytes: 1_048_576 })
    ).rejects.toMatchObject({
      statusCode: 409,
    });
  });

  it("requires coherent PostgreSQL reads unless the exact Music representation is admitted", async () => {
    await createFixture(f.db, f.target);
    if (name === "postgres") {
      const trx = f.db.transaction();
      await expect(
        trx.setIsolationLevel("read committed").execute((db) => read(db))
      ).rejects.toMatchObject({ statusCode: 409 });
    }
  });

  it("bounds RC lock projections before hydrating a caller-exhausted budget", async () => {
    await createFixture(f.db, f.target);
    let largest = 0;
    let reading = false;
    const guarded = f.db.withPlugin({
      transformQuery: ({ node }) => node,
      transformResult: async ({ result }) => {
        if (reading) largest = Math.max(largest, result.rows.length);
        return result;
      },
    });
    await expect(
      withMusicRepresentationWrite(
        guarded,
        {
          albumId: f.target.albumIdentityId,
          editionId: f.target.editionId,
          representationId: f.target.representationId,
        },
        (trx) => {
          reading = true;
          return read(trx, { remainingRows: 0, remainingBytes: 1_048_576 });
        }
      )
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(largest).toBeLessThanOrEqual(1);
  });

  it("revises rejected retirement facts when a retained hold changes", async () => {
    const stage = await createFixture(f.db, f.target);
    await f.db
      .updateTable("staged_derivation_artifact_holds")
      .set({ device_id: "1", inode: "99" })
      .where("derivation_id", "=", stage.id)
      .where("role", "=", "stage")
      .execute();
    const before = await read();
    expect(before.witnesses).toEqual([]);
    await f.db
      .updateTable("staged_derivation_artifact_holds")
      .set({ inode: "100" })
      .where("derivation_id", "=", stage.id)
      .where("role", "=", "stage")
      .execute();
    const after = await read();
    expect(after.witnesses).toEqual([]);
    expect(after.revision).not.toBe(before.revision);
  });

  it.each(["missing-step", "empty-plan"] as const)(
    "fails closed for %s before accepting any partial proof",
    async (change) => {
      const stage = await createFixture(f.db, f.target, "completed");
      if (change === "missing-step") {
        const step = await f.db
          .selectFrom("file_operations")
          .select("id")
          .where("plan_id", "=", stage.planId)
          .executeTakeFirstOrThrow();
        await f.db.deleteFrom("file_operations").where("id", "=", step.id).execute();
      } else {
        await f.db
          .updateTable("import_plans")
          .set({ plan: "{}" })
          .where("id", "=", stage.planId)
          .execute();
      }
      if (change === "missing-step")
        await expect(read()).rejects.toMatchObject({ statusCode: 409 });
      else expect((await read()).witnesses).toEqual([]);
    }
  );

  it("bounds nested journal cells before canonical hydration", async () => {
    const stage = await createFixture(f.db, f.target);
    await f.db
      .updateTable("file_operations")
      .set({ expected: "x".repeat(64001) })
      .where("plan_id", "=", stage.planId)
      .execute();
    let hydrated = false;
    const guarded = f.db.withPlugin({
      transformQuery: ({ node }) => node,
      transformResult: async ({ result }) => {
        if (result.rows.some((row) => row && typeof row === "object" && "expected" in row))
          hydrated = true;
        return result;
      },
    });
    await expect(read(guarded)).rejects.toMatchObject({ statusCode: 409 });
    expect(hydrated).toBe(false);
  });

  it("returns the same structural proof under exact Music write admission", async () => {
    await createFixture(f.db, f.target);
    const expected = await read();
    expect(
      await withMusicRepresentationWrite(
        f.db,
        {
          albumId: f.target.albumIdentityId,
          editionId: f.target.editionId,
          representationId: f.target.representationId,
        },
        (trx) => read(trx)
      )
    ).toEqual(expected);
  });

  it("caps raw projections as well as rejecting count drift in their SQL admission", async () => {
    await createFixture(f.db, f.target);
    let projections = 0;
    const guarded = f.db.withPlugin({
      transformQuery: ({ node }) => {
        if (node.kind === "RawNode" && node.sqlFragments.join("").includes("as bounded from")) {
          projections++;
          expect(node.sqlFragments.join("")).toMatch(/\blimit\b/i);
        }
        return node;
      },
      transformResult: async ({ result }) => result,
    });
    expect((await read(guarded)).witnesses).toHaveLength(1);
    expect(projections).toBe(2);
  });

  it("shares the RC lock allowance across every table instead of resetting it per query", async () => {
    await createFixture(f.db, f.target);
    let reading = false;
    let locking = false;
    let lockedRows = 0;
    const guarded = f.db.withPlugin({
      transformQuery: ({ node }) => {
        locking =
          reading &&
          node.kind === "RawNode" &&
          node.sqlFragments.join("").includes("select 1 as locked from");
        return node;
      },
      transformResult: async ({ result }) => {
        if (locking) lockedRows += result.rows.length;
        return result;
      },
    });
    await expect(
      withMusicRepresentationWrite(
        guarded,
        {
          albumId: f.target.albumIdentityId,
          editionId: f.target.editionId,
          representationId: f.target.representationId,
        },
        (trx) => {
          reading = true;
          return read(trx, { remainingRows: 4, remainingBytes: 1_048_576 });
        }
      )
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(lockedRows).toBeLessThanOrEqual(5);
  });

  it("consumes the exact nested byte allowance rather than resetting it per journal", async () => {
    await createFixture(f.db, f.target, "completed");
    const output = await read();
    expect(
      await read(f.db, {
        remainingRows: output.consumed.rows,
        remainingBytes: output.consumed.bytes,
      })
    ).toEqual(output);
    await expect(
      read(f.db, {
        remainingRows: output.consumed.rows,
        remainingBytes: output.consumed.bytes - 1,
      })
    ).rejects.toMatchObject({ statusCode: 409 });
    await expect(
      read(f.db, {
        remainingRows: output.consumed.rows - 1,
        remainingBytes: output.consumed.bytes,
      })
    ).rejects.toMatchObject({ statusCode: 409 });
  });
});
