import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { testDialects } from "@mediarr/database/testing";
import { sql, type Db } from "@mediarr/database";
import { withMusicRepresentationWrite } from "@mediarr/domain";
import { JobEngine } from "@mediarr/jobs";
import {
  readMusicRenditionDesiredAssignment,
  saveMusicRenditionDesiredAssignment,
} from "@mediarr/soulseek";
import { createMusicDesiredFixture } from "../../test-fixtures/music-rendition-desired.js";
import { createRetiredMusicDesiredStage } from "../../test-fixtures/music-rendition-retired-stage.js";
import { inspectMusicRenditionDesiredPendingHistory } from "./musicRenditionDesiredPendingHistory.js";
import { readMusicRenditionDesiredTransferReceipts } from "./musicRenditionDesiredImportHistory.js";
import { musicTitleCopyBindingsSchema } from "./musicTitleCopyContracts.js";

describe.each(await testDialects())("Music desired pending history [$name]", ({ create, name }) => {
  let f: Awaited<ReturnType<typeof createMusicDesiredFixture>>;
  beforeEach(async () => {
    f = await createMusicDesiredFixture(create);
  });
  afterEach(async () => f?.cleanup());

  const read = (db: Db = f.db) => inspectMusicRenditionDesiredPendingHistory(db, f.target);

  it.each(["completed", "needs_review", "imported"])(
    "confirms the desired %s transfer receipt but holds it without its exact job proof",
    async (state) => {
      const transfer = await f.desiredTransferFile();
      await f.db
        .updateTable("soulseek_transfers")
        .set({
          state,
          error: state === "needs_review" ? "Earlier uncertain acknowledgement" : null,
        })
        .where("id", "=", transfer.id)
        .execute();
      const before = await f.db.selectFrom("soulseek_transfers").selectAll().execute();
      // Only the missing (for example retention-pruned) job remains; the receipt itself is proven.
      expect(await read()).toMatchObject({
        settled: false,
        transferCount: 1,
        blockers: ["desired_transfer_job_requires_review"],
      });
      expect(await f.db.selectFrom("soulseek_transfers").selectAll().execute()).toEqual(before);
    }
  );

  it.each(["missing-receipt", "completed-error", "foreign-correlation"] as const)(
    "holds desired transfer history without its exact original receipt: %s",
    async (kind) => {
      const transfer = await f.desiredTransferFile();
      await f.db
        .updateTable("soulseek_transfers")
        .set({ state: "completed" })
        .where("id", "=", transfer.id)
        .execute();
      if (kind === "missing-receipt") {
        const marker = await f.db
          .selectFrom("music_import_fulfillments")
          .selectAll()
          .executeTakeFirstOrThrow();
        const payload = JSON.parse(marker.payload);
        payload.transferIntegrity = "f".repeat(64);
        await f.db
          .updateTable("music_import_fulfillments")
          .set({ payload: JSON.stringify(payload) })
          .where("plan_id", "=", marker.plan_id)
          .execute();
      }
      if (kind === "completed-error")
        await f.db
          .updateTable("soulseek_transfers")
          .set({ error: "Uncertain acknowledgement" })
          .where("id", "=", transfer.id)
          .execute();
      if (kind === "foreign-correlation")
        await f.db
          .updateTable("soulseek_transfers")
          .set({ correlation_id: `music-rendition-desired-job:${randomUUID()}` })
          .where("id", "=", transfer.id)
          .execute();
      const output = await read();
      expect(output.settled).toBe(false);
      expect(output.blockers.length).toBeGreaterThan(0);
      if (kind === "completed-error")
        expect(output.blockers).toContain("transfer_receipt_requires_review");
    }
  );

  it("settles an actual never-started retirement only through its original V2 import and retained holds", async () => {
    const stage = await createRetiredMusicDesiredStage(f);
    const before = await f.db
      .selectFrom("staged_derivation_artifact_holds")
      .selectAll()
      .orderBy("role")
      .execute();
    const assets = await f.db.selectFrom("file_assets").selectAll().orderBy("id").execute();
    const bytes = await readFile(assets.find((row) => row.id === stage.sourceFileAssetId)!.path);
    const output = await read();
    expect(output).toMatchObject({
      settled: true,
      completeness: "partial",
      derivationCount: 1,
      blockers: [],
    });
    expect(output).not.toHaveProperty("canSave");
    expect(JSON.stringify(output)).not.toContain(f.directory);
    expect(
      await f.db
        .selectFrom("staged_derivation_artifact_holds")
        .selectAll()
        .orderBy("role")
        .execute()
    ).toEqual(before);
    expect(await f.db.selectFrom("file_assets").selectAll().orderBy("id").execute()).toEqual(
      assets
    );
    expect(await readFile(assets.find((row) => row.id === stage.sourceFileAssetId)!.path)).toEqual(
      bytes
    );
  });

  it.each([
    "source",
    "origin",
    "hold",
    "attempt",
    "track",
    "kind",
    "root",
    "containment",
    "receipt",
    "binding-file",
    "token",
    "request-key",
  ] as const)(
    "holds a changed retired rendition %s without releasing namespace evidence",
    async (part) => {
      const stage = await createRetiredMusicDesiredStage(f);
      expect((await read()).settled).toBe(true);
      if (part === "source") {
        await f.db
          .updateTable("file_assets")
          .set({ inode: "999" })
          .where("id", "=", stage.sourceFileAssetId)
          .execute();
      } else if (
        ["origin", "track", "root", "containment", "receipt", "binding-file", "token"].includes(
          part
        )
      ) {
        const row = await f.db
          .selectFrom("staged_derivations")
          .select("intent")
          .where("id", "=", stage.id)
          .executeTakeFirstOrThrow();
        const intent = JSON.parse(row.intent);
        if (part === "origin") intent.bindings.origin.receiptChain.chainDigest = "f".repeat(64);
        else if (part === "track") intent.bindings.request.trackId = randomUUID();
        else if (part === "root")
          for (const entry of intent.bindings.containment) entry.rootPath += ".other";
        else if (part === "containment") intent.bindings.containment[1].rootInode = "999";
        else if (part === "receipt") intent.bindings.origin.sourceReceipt.sha256 = "f".repeat(64);
        else if (part === "binding-file") intent.bindings.request.fileId = randomUUID();
        else intent.bindings.request.token = "f".repeat(64);
        await f.db
          .updateTable("staged_derivations")
          .set({ intent: JSON.stringify(intent) })
          .where("id", "=", stage.id)
          .execute();
      } else if (part === "hold") {
        await f.db
          .deleteFrom("staged_derivation_artifact_holds")
          .where("derivation_id", "=", stage.id)
          .where("role", "=", "partial")
          .execute();
      } else if (part === "attempt") {
        await f.db
          .updateTable("file_operations")
          .set({ attempt: 1 })
          .where("plan_id", "=", stage.copyPlanId)
          .execute();
      } else if (part === "request-key") {
        await f.db
          .updateTable("staged_derivations")
          .set({ request_key: "unexplained" })
          .where("id", "=", stage.id)
          .execute();
      } else {
        await f.db
          .updateTable("staged_derivations")
          .set({ kind: "unexplained" })
          .where("id", "=", stage.id)
          .execute();
      }
      const holds = await f.db
        .selectFrom("staged_derivation_artifact_holds")
        .selectAll()
        .orderBy("role")
        .execute();
      const output = await read();
      expect(output.settled).toBe(false);
      expect(output.blockers).toContain("derivation_retirement_requires_review");
      expect(
        await f.db
          .selectFrom("staged_derivation_artifact_holds")
          .selectAll()
          .orderBy("role")
          .execute()
      ).toEqual(holds);
    }
  );

  it("preserves retired-domain proof under exact Music write admission", async () => {
    await createRetiredMusicDesiredStage(f);
    const expected = await read();
    expect(expected.settled).toBe(true);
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
  const transfer = async (candidate: string, state = "downloading") =>
    f.db
      .insertInto("soulseek_transfers")
      .values({
        id: randomUUID(),
        resource_ref: `music-rendition:${f.target.representationId}`,
        album_identity_id: f.target.albumIdentityId,
        snapshot_id: null,
        username: "private-peer-name",
        candidate,
        state,
        completed_path: "/private/download/path",
        error: null,
        correlation_id: null,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .execute();

  it("returns bounded empty facts for the exact prepared rendition", async () => {
    expect(await read()).toMatchObject({
      version: 1,
      target: f.target,
      transferCount: 0,
      derivationCount: 0,
      settled: true,
      completeness: "partial",
      blockers: [],
    });
  });

  const staged = async () => {
    await f.importFile();
    const asset = await f.db.selectFrom("file_assets").selectAll().executeTakeFirstOrThrow();
    const plan = await f.db.selectFrom("import_plans").selectAll().executeTakeFirstOrThrow();
    const otherPlan = randomUUID(),
      otherAsset = randomUUID(),
      id = randomUUID();
    await f.db
      .insertInto("import_plans")
      .values({ ...plan, id: otherPlan })
      .execute();
    await f.db
      .insertInto("file_assets")
      .values({ ...asset, id: otherAsset, path: `${asset.path}.other` })
      .execute();
    const stamp = new Date().toISOString();
    // Intentionally unresolved ledger facts, not a completed copy or native artifact witness.
    await f.db
      .insertInto("staged_derivations")
      .values({
        id,
        kind: "flac_tags",
        resource_ref: `album:${f.target.albumIdentityId}`,
        request_key: id,
        source_file_asset_id: asset.id,
        active_source_file_asset_id: asset.id,
        derived_file_asset_id: null,
        copy_plan_id: plan.id,
        placement_plan_id: null,
        stage_path: `${asset.path}.stage`,
        target_path: `${asset.path}.tagged`,
        placement_plan: null,
        intent: "{}",
        phase: "needs_review",
        revision: 1,
        execution_job_id: null,
        execution_owner: null,
        execution_token: null,
        execution_generation: null,
        created_identity: null,
        copy_receipt: null,
        sealed_evidence: null,
        placement_receipt: null,
        error: null,
        created_at: stamp,
        updated_at: stamp,
        completed_at: null,
      })
      .execute();
    return { id, otherPlan, otherAsset };
  };

  const stagedBindings = (representationId = f.target.representationId) =>
    musicTitleCopyBindingsSchema.parse({
      version: 2,
      kind: "music-rendition",
      request: {
        version: 2,
        kind: "music-rendition",
        mode: "tags",
        albumId: f.target.albumIdentityId,
        editionId: f.target.editionId,
        representationId,
        trackId: f.binding.tracks[0]!.id,
        fileId: randomUUID(),
        actorUserId: randomUUID(),
        expectedRevision: "a".repeat(64),
        token: "b".repeat(64),
      },
      containment: ["source", "target", "stage", "backup"].map((relativePath) => ({
        rootPath: "/private",
        rootRealPath: "/private",
        rootDeviceId: "1",
        rootInode: "2",
        relativePath,
        targetPath: `/private/${relativePath}`,
      })),
      origin: {
        receiptChain: {
          version: 2,
          importPlanId: "synthetic-original-import",
          importDigest: "c".repeat(64),
          predecessorPlanId: null,
          predecessorDigest: null,
          chainDigest: "d".repeat(64),
        },
        sourceReceipt: {
          type: "file",
          deviceId: "1",
          inode: "10",
          sizeBytes: 4096,
          sha256: "e".repeat(64),
          linkCount: 1,
        },
      },
    });

  const unresolvedRetirement = async () => {
    const { id } = await staged();
    await f.db
      .updateTable("staged_derivations")
      .set({ phase: "cancelled", active_source_file_asset_id: null })
      .where("id", "=", id)
      .execute();
    const row = await f.db
      .selectFrom("staged_derivations")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    await f.db
      .insertInto("staged_derivation_artifact_holds")
      .values({
        derivation_id: id,
        role: "stage",
        path: row.stage_path,
        normalized_path: row.stage_path,
        device_id: null,
        inode: null,
      })
      .execute();
    return row;
  };

  it.each(["journal", "hold"] as const)(
    "revises terminal staged history when only its nested %s changes",
    async (part) => {
      const stage = await unresolvedRetirement();
      const before = await read();
      if (part === "journal") {
        await f.db
          .updateTable("file_operations")
          .set({ error: "changed retained journal error" })
          .where("plan_id", "=", stage.copy_plan_id)
          .execute();
      } else {
        await f.db
          .updateTable("staged_derivation_artifact_holds")
          .set({ device_id: "1", inode: "99" })
          .where("derivation_id", "=", stage.id)
          .execute();
      }
      const after = await read();
      expect(after.revision).not.toBe(before.revision);
      expect(after.settled).toBe(false);
      expect(after.blockers).toEqual(before.blockers);
      expect(JSON.stringify(after)).not.toContain("changed retained journal error");
      expect(JSON.stringify(after)).not.toContain(stage.stage_path);
    }
  );

  it("rejects unbounded terminal journal evidence before hydrating nested cells", async () => {
    const stage = await unresolvedRetirement();
    await f.db
      .updateTable("file_operations")
      .set({ expected: "x".repeat(64001) })
      .where("plan_id", "=", stage.copy_plan_id)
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

  it("holds a foreign binding that contradicts the exact staged resource claim", async () => {
    const { id } = await staged();
    await f.db
      .updateTable("staged_derivations")
      .set({
        resource_ref: `music-rendition:${f.target.representationId}`,
        intent: JSON.stringify({ bindings: stagedBindings(randomUUID()) }),
      })
      .where("id", "=", id)
      .execute();
    expect((await read()).blockers).toContain("derivation_scope_requires_review");
  });

  it("does not escape staged scope through duplicate intent keys", async () => {
    const { id } = await staged();
    await f.db
      .updateTable("staged_derivations")
      .set({
        intent: `{"bindings":${JSON.stringify(stagedBindings())},"bindings":${JSON.stringify(stagedBindings(randomUUID()))}}`,
      })
      .where("id", "=", id)
      .execute();
    expect((await read()).blockers).toContain("derivation_scope_requires_review");
  });

  it.each([
    "copy_plan_id",
    "placement_plan_id",
    "created_identity",
    "placement_plan",
    "error",
    "stage_path",
    "target_path",
    "source_file_asset_id",
    "derived_file_asset_id",
  ] as const)("revises unresolved staged facts when only %s changes", async (field) => {
    const { id, otherPlan, otherAsset } = await staged();
    const before = await read();
    const value = field.endsWith("plan_id")
      ? otherPlan
      : field.endsWith("file_asset_id")
        ? otherAsset
        : field.endsWith("path")
          ? "/private/changed"
          : "changed";
    await f.db
      .updateTable("staged_derivations")
      .set({
        [field]: value,
        ...(field === "source_file_asset_id" ? { active_source_file_asset_id: value } : {}),
      })
      .where("id", "=", id)
      .execute();
    const after = await read();
    expect(after.settled).toBe(false);
    expect(after.revision).not.toBe(before.revision);
    expect(JSON.stringify(after)).not.toContain("/private/changed");
  });

  it("bounds staged paths before hydrating unresolved lineage", async () => {
    const { id } = await staged();
    await f.db
      .updateTable("staged_derivations")
      .set({ stage_path: "x".repeat(8193) })
      .where("id", "=", id)
      .execute();
    let hydrated = false;
    const guarded = f.db.withPlugin({
      transformQuery: ({ node }) => node,
      transformResult: async ({ result }) => {
        if (result.rows.some((row) => row && typeof row === "object" && "stage_path" in row))
          hydrated = true;
        return result;
      },
    });
    await expect(read(guarded)).rejects.toMatchObject({ statusCode: 409 });
    expect(hydrated).toBe(false);
  });

  it("settles a real completed transfer only through its immutable import receipts", async () => {
    await f.transferFile();
    const before = await f.db.selectFrom("music_import_fulfillments").selectAll().execute();
    const asset = await f.db.selectFrom("file_assets").select("path").executeTakeFirstOrThrow();
    const bytes = await readFile(asset.path);
    expect(await read()).toMatchObject({ transferCount: 1, settled: true, blockers: [] });
    expect(await f.db.selectFrom("music_import_fulfillments").selectAll().execute()).toEqual(
      before
    );
    expect(await readFile(asset.path)).toEqual(bytes);
  });

  it("accepts a canonical Unicode peer name without confusing characters with UTF-8 bytes", async () => {
    await f.transferFile(true, "\u00e9".repeat(200));
    expect((await read()).settled).toBe(true);
  });

  it("does not trust an imported transfer label without any actual import receipts", async () => {
    const id = await f.transferFile(false);
    await f.db
      .updateTable("soulseek_transfers")
      .set({ state: "imported" })
      .where("id", "=", id)
      .execute();
    expect((await read()).settled).toBe(false);
  });

  it("holds duplicate keys in an otherwise genuine imported transfer envelope", async () => {
    const id = await f.transferFile();
    const row = await f.db
      .selectFrom("soulseek_transfers")
      .select("candidate")
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    await f.db
      .updateTable("soulseek_transfers")
      .set({ candidate: row.candidate.replace('"version":3', '"version":3,"version":3') })
      .where("id", "=", id)
      .execute();
    expect((await read()).settled).toBe(false);
  });

  it("requires the successful acquisition job's own transfer association", async () => {
    const transferId = await f.transferFile();
    const payload = {
      version: 1,
      actorUserId: randomUUID(),
      target: f.target,
      expectedBindingRevision: f.binding.revision,
    };
    const id = await new JobEngine(f.db).enqueue("music.rendition.acquire", payload, {
      resourceRef: `music-rendition:${f.target.representationId}`,
    });
    await f.db
      .updateTable("jobs")
      .set({
        status: "succeeded",
        finished_at: new Date().toISOString(),
        result: JSON.stringify({
          status: "fulfilled",
          fulfilledTracks: 1,
          reason: null,
          winnerUsername: "synthetic-peer",
        }),
      })
      .where("id", "=", id)
      .execute();
    expect((await read()).settled).toBe(false);
    await f.db
      .updateTable("soulseek_transfers")
      .set({ correlation_id: `music-rendition-job:${id}` })
      .where("id", "=", transferId)
      .execute();
    expect((await read()).settled).toBe(true);
    await f.db
      .updateTable("jobs")
      .set({ payload: JSON.stringify({ ...payload, expectedBindingRevision: "b".repeat(64) }) })
      .where("id", "=", id)
      .execute();
    expect((await read()).settled).toBe(false);
  });

  it.each(["username", "completed_path", "error"] as const)(
    "holds imported transfer %s drift",
    async (field) => {
      const id = await f.transferFile();
      await f.db
        .updateTable("soulseek_transfers")
        .set({ [field]: "changed" })
        .where("id", "=", id)
        .execute();
      expect((await read()).settled).toBe(false);
    }
  );

  it("requires receipts for that exact transfer rather than another completed import", async () => {
    await f.transferFile();
    await f.db
      .updateTable("music_import_fulfillments")
      .set({ transfer_id: randomUUID() })
      .execute();
    expect((await read()).settled).toBe(false);
  });

  it("shares one row budget across pending records and nested import receipts", async () => {
    await f.transferFile();
    const nested = await readMusicRenditionDesiredTransferReceipts(f.db, f.target);
    expect(nested.assessment.settled).toBe(true);
    const first = await completedJob();
    const template = await f.db
      .selectFrom("jobs")
      .selectAll()
      .where("id", "=", first)
      .executeTakeFirstOrThrow();
    const extras = 500 - nested.consumed.rows - 1;
    for (let offset = 0; offset < extras; offset += 50)
      await f.db
        .insertInto("jobs")
        .values(
          Array.from({ length: Math.min(50, extras - offset) }, () => ({
            ...template,
            id: randomUUID(),
            idempotency_key: randomUUID(),
          }))
        )
        .execute();
    await expect(read()).rejects.toMatchObject({ statusCode: 409 });
  });

  it("preserves completed transfer recipes while separately stored future goals change", async () => {
    await f.transferFile();
    const before = await f.db.selectFrom("music_import_fulfillments").selectAll().execute();
    const snapshot = await readMusicRenditionDesiredAssignment(f.db, f.target);
    await saveMusicRenditionDesiredAssignment(
      f.db,
      f.target,
      {
        expectedRevision: snapshot.revision,
        assignment: {
          ...snapshot.assignment,
          audioTarget: { version: 1, tier: "lossy", codec: "mp3" },
        },
      },
      async () => undefined
    );
    expect((await read()).settled).toBe(true);
    expect(await f.db.selectFrom("music_import_fulfillments").selectAll().execute()).toEqual(
      before
    );
  });

  const completedJob = async () => {
    const id = await new JobEngine(f.db).enqueue(
      "music.metadata.inspect",
      { target: f.target },
      { resourceRef: `music-rendition:${f.target.representationId}` }
    );
    await f.db
      .updateTable("jobs")
      .set({
        status: "succeeded",
        result: '{"status":"inspected"}',
        finished_at: new Date().toISOString(),
      })
      .where("id", "=", id)
      .execute();
    return id;
  };

  it("does not invent a missing transfer from a completed non-transfer job", async () => {
    await completedJob();
    expect(await read()).toMatchObject({ settled: true, jobCount: 1, transferCount: 0 });
  });

  it.each(["succeeded", "failed", "cancelled"] as const)(
    "keeps terminal desired acquisition %s held without versioned execution proof",
    async (status) => {
      const id = await new JobEngine(f.db).enqueue(
        "music.rendition.desired.acquire",
        {
          version: 2,
          actorUserId: randomUUID(),
          target: f.target,
          trackId: randomUUID(),
          expectedPreparedRevision: "a".repeat(64),
          expectedDesiredRevision: "b".repeat(64),
        },
        { resourceRef: `music-rendition-desired:${f.target.representationId}` }
      );
      expect((await read()).blockers).toContain("pending_job");
      await f.db
        .updateTable("jobs")
        .set({
          status,
          finished_at: new Date().toISOString(),
          result: JSON.stringify({ status: "fulfilled", fulfilledTracks: 1 }),
        })
        .where("id", "=", id)
        .execute();
      const before = await f.db.selectFrom("jobs").selectAll().execute();
      const output = await read();
      expect(output).toMatchObject({ settled: false, jobCount: 1 });
      expect(output.blockers).toContain("desired_job_receipt_requires_review");
      expect(await f.db.selectFrom("jobs").selectAll().execute()).toEqual(before);
    }
  );

  it("accepts the full stored integer range for a terminal execution generation", async () => {
    const id = await completedJob();
    await f.db
      .updateTable("jobs")
      .set({ execution_generation: 2147483647 })
      .where("id", "=", id)
      .execute();
    expect((await read()).settled).toBe(true);
  });

  const releasedLease = async () => {
    const jobId = await completedJob();
    const id = randomUUID();
    const now = new Date().toISOString();
    await f.db
      .insertInto("resource_leases")
      .values({
        id,
        job_id: jobId,
        execution_generation: 1,
        workload: "import",
        resource_class: "disk",
        keys: '["music:synthetic"]',
        acquired_at: now,
        heartbeat_at: now,
        expires_at: now,
        released_at: now,
      })
      .execute();
    return id;
  };

  it("revises retained released-lease execution generations", async () => {
    const id = await releasedLease();
    const before = await read();
    await f.db
      .updateTable("resource_leases")
      .set({ execution_generation: 2 })
      .where("id", "=", id)
      .execute();
    expect((await read()).revision).not.toBe(before.revision);
  });

  it.each(["released_at", "keys"] as const)("holds malformed retained lease %s", async (field) => {
    const id = await releasedLease();
    await f.db
      .updateTable("resource_leases")
      .set({ [field]: "malformed" })
      .where("id", "=", id)
      .execute();
    expect((await read()).settled).toBe(false);
  });

  it("revises retained job-result facts even when scope and counts stay unchanged", async () => {
    const id = await completedJob();
    const before = await read();
    await f.db
      .updateTable("jobs")
      .set({ result: '{"status":"changed"}' })
      .where("id", "=", id)
      .execute();
    expect((await read()).revision).not.toBe(before.revision);
  });

  it("holds terminal jobs without a completed timestamp", async () => {
    const id = await completedJob();
    await f.db.updateTable("jobs").set({ finished_at: null }).where("id", "=", id).execute();
    expect((await read()).settled).toBe(false);
  });

  it.each(["payload", "result"] as const)(
    "holds duplicate JSON keys in retained job %s",
    async (field) => {
      const id = await completedJob();
      await f.db
        .updateTable("jobs")
        .set({
          [field]:
            field === "payload"
              ? `{"target":${JSON.stringify(f.target)},"extra":1,"extra":2}`
              : '{"status":"first","status":"second"}',
        })
        .where("id", "=", id)
        .execute();
      expect((await read()).blockers).toContain("job_history_requires_review");
    }
  );

  it("revises malformed transfer facts when only retained timestamps change", async () => {
    await transfer("{}");
    const before = await read();
    await f.db
      .updateTable("soulseek_transfers")
      .set({ updated_at: "2026-10-19T00:00:00.000Z" })
      .execute();
    expect((await read()).revision).not.toBe(before.revision);
  });

  it("holds malformed scoped transfers without exposing peer, candidate, or path data", async () => {
    await transfer('{"privatePeer":"private-peer-name","path":"/private/download/path"}');
    const before = await f.db.selectFrom("soulseek_transfers").selectAll().execute();
    const result = await read();
    expect(result).toMatchObject({
      transferCount: 1,
      derivationCount: 0,
      settled: false,
      blockers: ["pending_transfer", "transfer_history_requires_review"],
    });
    expect(JSON.stringify(result)).not.toContain("private-peer-name");
    expect(JSON.stringify(result)).not.toContain("/private/download/path");
    expect(await f.db.selectFrom("soulseek_transfers").selectAll().execute()).toEqual(before);
  });

  it("reads under exact Music write admission and refuses an unadmitted PostgreSQL RC frame", async () => {
    const admitted = await withMusicRepresentationWrite(
      f.db,
      {
        albumId: f.target.albumIdentityId,
        editionId: f.target.editionId,
        representationId: f.target.representationId,
      },
      (trx) => read(trx)
    );
    expect(admitted).toEqual(await read());
    if (name === "postgres") {
      const transaction = f.db.transaction();
      await expect(
        transaction.setIsolationLevel("read committed").execute((trx) => read(trx))
      ).rejects.toMatchObject({
        statusCode: 409,
      });
    }
  });

  it("rejects an oversized retained cell in SQL before hydrating it", async () => {
    await transfer("x".repeat(262_145));
    let hydrated = false;
    const guarded = f.db.withPlugin({
      transformQuery: ({ node }) => node,
      transformResult: async ({ result }) => {
        if (result.rows.some((row) => row && typeof row === "object" && "candidate" in row))
          hydrated = true;
        return result;
      },
    });
    await expect(read(guarded)).rejects.toMatchObject({ statusCode: 409 });
    expect(hydrated).toBe(false);
    const count = await sql<{
      count: number;
    }>`select count(*) as count from soulseek_transfers`.execute(f.db);
    expect(Number(count.rows[0]?.count)).toBe(1);
  });
});
