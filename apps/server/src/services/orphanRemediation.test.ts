import { randomUUID } from "node:crypto";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nowIso, sql } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { lstatSourceIdentity, RecycleBin, statIdentity, type Recycler } from "@mediarr/storage";
import { testRecycler } from "@mediarr/storage/testing";
import type { RegisteredRoot } from "@mediarr/workbench";
import { OrphanRemediationService } from "./orphanRemediation.js";
import { OwnershipGraph } from "@mediarr/storage";
import { SeedContractStore } from "@mediarr/download-clients";
import { JobEngine } from "@mediarr/jobs";
import { registerPrivateCorrelation } from "./adultScope.js";

describe("OrphanRemediationService", () => {
  let dbCtx: TestDbContext;
  let tmp: string;
  let library: string;
  let recycleDir: string;
  let authorizeApply: ReturnType<typeof vi.fn<() => Promise<void>>>;
  let recycler: Recycler;
  let service: OrphanRemediationService;

  beforeEach(async () => {
    dbCtx = await createSqliteTestDb();
    tmp = mkdtempSync(path.join(tmpdir(), "mediarr-orphan-remediation-"));
    library = path.join(tmp, "library");
    recycleDir = path.join(tmp, "recycle");
    mkdirSync(library, { recursive: true });
    mkdirSync(recycleDir, { recursive: true });
    authorizeApply = vi.fn(async () => undefined);
    recycler = {
      recycleFile: vi.fn(async (sourcePath: string, reason: string, reviewed) => {
        if (reviewed) {
          const live = await lstatSourceIdentity(sourcePath);
          if (
            live.deviceId !== reviewed.expectedSource.deviceId ||
            live.inode !== reviewed.expectedSource.inode ||
            live.sizeBytes !== reviewed.expectedSource.sizeBytes ||
            live.linkCount !== reviewed.expectedSource.linkCount
          ) {
            throw new Error("reviewed recycle identity changed");
          }
        }
        const recyclePath = path.join(recycleDir, randomUUID() + "-" + path.basename(sourcePath));
        const sizeBytes = statSync(sourcePath).size;
        renameSync(sourcePath, recyclePath);
        const now = nowIso();
        const row = {
          id: reviewed?.intentId ?? randomUUID(),
          original_path: sourcePath,
          recycle_path: recyclePath,
          size_bytes: sizeBytes,
          reason,
          deleted_at: now,
          retention_until: new Date(Date.now() + 86_400_000).toISOString(),
          restored_at: null,
          purged_at: null,
        };
        await dbCtx.handle.db.insertInto("recycle_items").values(row).execute();
        return row;
      }),
    };
    recycler.recycleFileReviewedFenced = async (sourcePath, reason, reviewed, assertActive) => {
      await assertActive();
      return recycler.recycleFile(sourcePath, reason, reviewed);
    };
    service = new OrphanRemediationService(
      dbCtx.handle.db,
      () =>
        [
          {
            id: "library:movie",
            kind: "library",
            domain: "movie",
            path: library,
            writable: true,
          },
        ] satisfies RegisteredRoot[],
      new OwnershipGraph(dbCtx.handle.db),
      recycler,
      authorizeApply
    );
  });

  afterEach(async () => {
    await dbCtx.cleanup();
    rmSync(tmp, { recursive: true, force: true });
  });

  async function seedKnownOrphan(name = "orphan.mkv", bytes = "orphan-data") {
    const filePath = path.join(library, name);
    writeFileSync(filePath, bytes);
    const identity = await statIdentity(filePath);
    const physicalFileId = randomUUID();
    const oldOwnerRef = randomUUID();
    const now = nowIso();
    await dbCtx.handle.db
      .insertInto("physical_files")
      .values({
        id: physicalFileId,
        device_id: identity.deviceId,
        inode: identity.inode,
        size_bytes: identity.sizeBytes,
        link_count: identity.linkCount,
        sample_hash: null,
        first_seen_at: now,
        last_seen_at: now,
      })
      .execute();
    await dbCtx.handle.db
      .insertInto("ownership_claims")
      .values({
        id: randomUUID(),
        physical_file_id: physicalFileId,
        owner_kind: "library",
        owner_ref: oldOwnerRef,
        path: filePath,
        active: 0,
        created_at: now,
        removed_at: now,
      })
      .execute();
    return { filePath, identity, physicalFileId, oldOwnerRef };
  }

  async function seedRetiredSource(adult = false) {
    const seeded = await seedKnownOrphan("retired-source.bin", "owned imported source bytes");
    const db = dbCtx.handle.db,
      now = nowIso(),
      clientId = randomUUID(),
      grabId = randomUUID(),
      planId = randomUUID();
    const hash = "a".repeat(40),
      torrentId = `${clientId}:${hash}`,
      retirementId = randomUUID();
    await db
      .insertInto("download_clients")
      .values({
        id: clientId,
        name: "Owned source client",
        kind: "qbittorrent",
        enabled: 1,
        priority: 0,
        host: "fixture.invalid",
        port: 1,
        use_ssl: 0,
        url_base: null,
        username: null,
        password: null,
        api_key: null,
        category: null,
        settings: "{}",
        created_at: now,
        updated_at: now,
      })
      .execute();
    await db
      .insertInto("import_plans")
      .values({
        id: planId,
        status: "completed",
        plan: "{}",
        correlation_id: randomUUID(),
        created_at: now,
        updated_at: now,
        completed_at: now,
        error: null,
        op_count: 0,
      })
      .execute();
    const resourceRef = `${adult ? "adult-movie" : "movie"}:${randomUUID()}`;
    await db
      .insertInto("grabs")
      .values({
        id: grabId,
        release_title: "Owned imported source",
        resource_ref: resourceRef,
        indexer_id: null,
        download_client_id: clientId,
        external_client_job_id: hash,
        status: "imported",
        grabbed_at: now,
        completed_at: now,
        import_plan_id: planId,
        correlation_id: randomUUID(),
        stall_strikes: null,
        last_progress: null,
        last_progress_at: null,
        failure_reason: null,
        output_path: seeded.filePath,
        representation_slot: null,
        representation_slot_id: null,
        representation_slot_key: null,
        idempotency_key: null,
      })
      .execute();
    const seeds = new SeedContractStore(db);
    const seedId = await seeds.create(
      grabId,
      { minRatio: 1, minSeedTimeSeconds: null, packMinSeedTimeSeconds: null },
      "fixture-policy"
    );
    await seeds.markSatisfied(seedId);
    const graph = new OwnershipGraph(db);
    await graph.ingestTorrent({
      clientId,
      hash,
      name: "Owned imported source",
      state: "unregistered",
      content: [
        {
          relPath: "retired-source.bin",
          absPath: seeded.filePath,
          sizeBytes: seeded.identity.sizeBytes,
        },
      ],
    });
    const claim = await db
      .selectFrom("ownership_claims")
      .selectAll()
      .where("owner_kind", "=", "torrent")
      .where("owner_ref", "=", torrentId)
      .executeTakeFirstOrThrow();
    const content = await db
      .selectFrom("torrent_content")
      .selectAll()
      .where("torrent_id", "=", torrentId)
      .execute();
    const proof = {
      version: 1,
      privateScope: adult ? "adult" : null,
      torrentId,
      clientId,
      externalId: hash,
      grab: { id: grabId, status: "imported", resourceRef, importPlanId: planId },
      importPlan: { id: planId, status: "completed" },
      seedContract: await seeds.getByGrab(grabId),
      claims: [
        {
          claimId: claim.id,
          physicalFileId: claim.physical_file_id,
          path: claim.path,
          claimedAt: claim.created_at,
          deviceId: seeded.identity.deviceId,
          inode: seeded.identity.inode,
          sizeBytes: seeded.identity.sizeBytes,
        },
      ],
      content,
    };
    await db
      .insertInto("torrent_retirements")
      .values({
        id: retirementId,
        torrent_id: torrentId,
        client_id: clientId,
        external_id: hash,
        grab_id: grabId,
        evidence_hash: "a".repeat(64),
        config_hash: "b".repeat(64),
        snapshot_ids: "[]",
        evidence_json: JSON.stringify(proof),
        review_revision: "c".repeat(64),
        supersedes_id: null,
        requested_by: "fixture-admin",
        status: "retired",
        job_id: null,
        reason: null,
        created_at: now,
        updated_at: now,
      })
      .execute();
    await graph.deactivateOwner({ ownerKind: "torrent", ownerRef: torrentId });
    await db
      .updateTable("owned_torrents")
      .set({ state: "removed" })
      .where("id", "=", torrentId)
      .execute();
    const roots: RegisteredRoot[] = [
      { id: "downloads:0", kind: "downloads", path: library, writable: true },
    ];
    service = new OrphanRemediationService(db, () => roots, graph, recycler, authorizeApply);
    return { ...seeded, torrentId, retirementId, grabId, planId, seedId, roots, proof };
  }

  it("soft-recycles only a specifically retired imported torrent source and keeps an idempotent receipt", async () => {
    const seeded = await seedRetiredSource();
    const candidate = (await service.candidates()).candidates[0]!;
    expect(candidate).toMatchObject({ rootId: "downloads:0", ready: true, domain: null });
    const preview = await service.preview(candidate.id);
    const input = {
      candidateId: candidate.id,
      evidenceToken: preview.evidenceToken,
      actorId: null,
      correlationId: null,
    };
    expect(await service.apply(input)).toMatchObject({
      status: "recycled",
      mediaBytesHardDeleted: false,
    });
    expect(existsSync(seeded.filePath)).toBe(false);
    expect(await service.apply(input)).toMatchObject({ status: "already-recycled" });
    expect(await dbCtx.handle.db.selectFrom("recycle_items").selectAll().execute()).toHaveLength(1);
  });

  it("registers Adult privacy before recycle bytes and retains the stable event scope after metadata GC", async () => {
    await seedRetiredSource(true);
    const candidate = (await service.candidates()).candidates[0]!;
    const preview = await service.preview(candidate.id);
    const recycle = recycler.recycleFile.bind(recycler);
    vi.mocked(recycler.recycleFile).mockImplementationOnce(async (source, reason, reviewed) => {
      expect(reviewed?.privacyScope).toBe("adult");
      expect(
        await dbCtx.handle.db
          .selectFrom("privacy_correlations")
          .select("scope")
          .where("correlation_id", "=", reviewed!.intentId)
          .executeTakeFirst()
      ).toEqual({ scope: "adult" });
      return recycle(source, reason, reviewed);
    });
    const result = await service.apply({
      candidateId: candidate.id,
      evidenceToken: preview.evidenceToken,
      actorId: null,
      correlationId: null,
    });
    const event = await dbCtx.handle.db
      .selectFrom("events")
      .select("correlation_id")
      .where("type", "=", "integrity.orphan.recycled")
      .executeTakeFirstOrThrow();
    expect(event.correlation_id).toBe(result.planId);
    await dbCtx.handle.db
      .deleteFrom("file_operations")
      .where("plan_id", "=", result.planId)
      .execute();
    await dbCtx.handle.db.deleteFrom("import_plans").where("id", "=", result.planId).execute();
    expect(
      await dbCtx.handle.db
        .selectFrom("privacy_correlations")
        .select("scope")
        .where("correlation_id", "=", result.planId)
        .executeTakeFirst()
    ).toEqual({ scope: "adult" });
  });

  it.each(["queued", "dispatching", "uncertain", "needs_review"] as const)(
    "does not admit a %s retirement source",
    async (status) => {
      const f = await seedRetiredSource();
      await dbCtx.handle.db
        .updateTable("torrent_retirements")
        .set({ status })
        .where("id", "=", f.retirementId)
        .execute();
      expect((await service.candidates()).candidates).toEqual([]);
    }
  );

  it.each(["proof", "seed", "adoption", "plan", "grab", "readonly"])(
    "refuses a retired source with changed %s authority",
    async (mode) => {
      const f = await seedRetiredSource(),
        db = dbCtx.handle.db;
      if (mode === "proof")
        await db.updateTable("torrent_retirements").set({ evidence_json: null }).execute();
      if (mode === "seed")
        await db.updateTable("seed_contracts").set({ satisfied_at: null }).execute();
      if (mode === "adoption")
        await db.updateTable("seed_contracts").set({ source: "migration-adoption" }).execute();
      if (mode === "plan")
        await db
          .updateTable("import_plans")
          .set({ status: "failed" })
          .where("id", "=", f.planId)
          .execute();
      if (mode === "grab")
        await db
          .updateTable("grabs")
          .set({ status: "downloading" })
          .where("id", "=", f.grabId)
          .execute();
      if (mode === "readonly") f.roots[0]!.writable = false;
      expect((await service.candidates()).candidates).toEqual([]);
      expect(existsSync(f.filePath)).toBe(true);
    }
  );

  it("invalidates a reviewed source when its fulfilled obligations change", async () => {
    const f = await seedRetiredSource(),
      candidate = (await service.candidates()).candidates[0]!;
    const preview = await service.preview(candidate.id);
    await dbCtx.handle.db
      .updateTable("seed_contracts")
      .set({ min_ratio: 5 })
      .where("id", "=", f.seedId)
      .execute();
    await expect(
      service.apply({
        candidateId: candidate.id,
        evidenceToken: preview.evidenceToken,
        actorId: null,
        correlationId: null,
      })
    ).rejects.toMatchObject({ statusCode: 404 });
    expect(recycler.recycleFile).not.toHaveBeenCalled();
  });

  it("retains Adult privacy for a download source with no root domain, including its completed plan", async () => {
    await seedRetiredSource(true);
    const candidate = (await service.candidates()).candidates[0]!;
    expect(candidate.domain).toBe("adult");
    expect(await service.domainForAccess(candidate.id)).toBe("adult");
    const preview = await service.preview(candidate.id);
    await service.apply({
      candidateId: candidate.id,
      evidenceToken: preview.evidenceToken,
      actorId: null,
      correlationId: null,
    });
    expect(await service.domainForAccess(candidate.id, preview.evidenceToken)).toBe("adult");
  });

  it("classifies mixed-case category-only Adult sources as private", async () => {
    const f = await seedRetiredSource(false);
    await dbCtx.handle.db
      .updateTable("owned_torrents")
      .set({ category: "Mediarr-Adult-private" })
      .where("id", "=", f.torrentId)
      .execute();
    const candidate = (await service.candidates()).candidates[0]!;
    expect(candidate.domain).toBe("adult");
    expect(await service.domainForAccess(candidate.id)).toBe("adult");
  });

  it("keeps a private-correlation-only retired source inside Adult privacy", async () => {
    const f = await seedRetiredSource(false);
    const grab = await dbCtx.handle.db
      .selectFrom("grabs")
      .select("correlation_id")
      .where("id", "=", f.grabId)
      .executeTakeFirstOrThrow();
    await registerPrivateCorrelation(dbCtx.handle.db, grab.correlation_id);
    const candidate = (await service.candidates()).candidates[0]!;
    expect(candidate.domain).toBe("adult");
    expect(await service.domainForAccess(candidate.id)).toBe("adult");
  });

  it.each(["owner", "seed", "policy"])(
    "rechecks %s authority at the final source-consumption fence",
    async (mode) => {
      const f = await seedRetiredSource(),
        db = dbCtx.handle.db;
      const candidate = (await service.candidates()).candidates[0]!,
        preview = await service.preview(candidate.id);
      recycler.recycleFileReviewedFenced = async (sourcePath, reason, reviewed, assertActive) => {
        if (mode === "owner")
          await new OwnershipGraph(db).observeFile(sourcePath, {
            ownerKind: "import-source",
            ownerRef: "new-concurrent-owner",
          });
        if (mode === "seed")
          await db
            .updateTable("seed_contracts")
            .set({ min_ratio: 99 })
            .where("id", "=", f.seedId)
            .execute();
        if (mode === "policy")
          authorizeApply.mockRejectedValue(new Error("Observe activated at final fence"));
        await assertActive();
        return recycler.recycleFile(sourcePath, reason, reviewed);
      };
      expect(
        await service.apply({
          candidateId: candidate.id,
          evidenceToken: preview.evidenceToken,
          actorId: null,
          correlationId: null,
        })
      ).toMatchObject({ status: "needs-review", mediaBytesHardDeleted: false });
      expect(existsSync(f.filePath)).toBe(true);
      expect(recycler.recycleFile).not.toHaveBeenCalled();
      expect(await db.selectFrom("recycle_items").selectAll().execute()).toEqual([]);
    }
  );

  it("lists only privacy-safe bounded evidence for a known ownerless library file", async () => {
    const seeded = await seedKnownOrphan();
    const report = await service.candidates();

    expect(report).toMatchObject({
      truncated: false,
      candidates: [
        expect.objectContaining({
          rootId: "library:movie",
          domain: "movie",
          relativePath: "orphan.mkv",
          sizeBytes: seeded.identity.sizeBytes,
          ready: true,
          blockers: [],
        }),
      ],
    });
    expect(report.candidates[0]!.id).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(JSON.stringify(report)).not.toContain(tmp);
    expect(JSON.stringify(report)).not.toContain(seeded.filePath);
  });

  it("revalidates a selected claim directly after unrelated history grows beyond the scan bound", async () => {
    const seeded = await seedKnownOrphan("selected.mkv", "selected orphan bytes");
    const candidate = (await service.candidates()).candidates[0]!;
    const db = dbCtx.handle.db;
    const template = await db
      .selectFrom("ownership_claims")
      .selectAll()
      .where("physical_file_id", "=", seeded.physicalFileId)
      .executeTakeFirstOrThrow();
    const newer = new Date(Date.now() + 60_000).toISOString();
    const history = Array.from({ length: 2001 }, (_, index) => ({
      ...template,
      id: `unrelated-history-${String(index).padStart(5, "0")}`,
      owner_ref: `unrelated-owner-${index}`,
      path: path.join(library, `absent-history-${index}.mkv`),
      removed_at: newer,
    }));
    for (let start = 0; start < history.length; start += 100)
      await db
        .insertInto("ownership_claims")
        .values(history.slice(start, start + 100))
        .execute();
    const listing = vi.spyOn(service, "candidates");
    expect(await service.preview(candidate.id)).toMatchObject({
      id: candidate.id,
      status: "ready",
    });
    expect(listing).not.toHaveBeenCalled();
    writeFileSync(seeded.filePath, "different bytes invalidate the prior source identity");
    await expect(service.preview(candidate.id)).rejects.toMatchObject({ statusCode: 404 });
    expect(recycler.recycleFile).not.toHaveBeenCalled();
    expect(existsSync(seeded.filePath)).toBe(true);
  });

  it("can resolve an existing opaque candidate after a service restart without a hint", async () => {
    await seedKnownOrphan();
    const candidate = (await service.candidates()).candidates[0]!;
    const cold = new OrphanRemediationService(
      dbCtx.handle.db,
      () => [
        { id: "library:movie", kind: "library", domain: "movie", path: library, writable: true },
      ],
      new OwnershipGraph(dbCtx.handle.db),
      recycler,
      authorizeApply
    );
    expect(await cold.preview(candidate.id)).toMatchObject({ id: candidate.id, status: "ready" });
  });

  it("previews full-byte evidence then recycles softly and retries idempotently", async () => {
    const seeded = await seedKnownOrphan("reviewed.mkv", "reviewed-orphan-bytes");
    const candidate = (await service.candidates()).candidates[0]!;
    const preview = await service.preview(candidate.id);

    expect(preview).toMatchObject({
      status: "ready",
      id: candidate.id,
      relativePath: "reviewed.mkv",
    });
    expect(preview.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(preview.evidenceToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(existsSync(seeded.filePath)).toBe(true);

    const applied = await service.apply({
      candidateId: candidate.id,
      evidenceToken: preview.evidenceToken,
      actorId: "admin",
      correlationId: "orphan-test",
    });
    expect(applied).toMatchObject({
      status: "recycled",
      candidateId: candidate.id,
      sizeBytes: seeded.identity.sizeBytes,
      mediaBytesHardDeleted: false,
      reason: null,
    });
    expect(applied.recycleItemId).toBeTruthy();
    expect(existsSync(seeded.filePath)).toBe(false);
    expect(recycler.recycleFile).toHaveBeenCalledTimes(1);

    const retry = await service.apply({
      candidateId: candidate.id,
      evidenceToken: preview.evidenceToken,
      actorId: "admin",
      correlationId: "orphan-test-retry",
    });
    expect(retry.status).toBe("already-recycled");
    expect(retry.recycleItemId).toBe(applied.recycleItemId);
    expect(recycler.recycleFile).toHaveBeenCalledTimes(1);

    const event = await dbCtx.handle.db
      .selectFrom("events")
      .select(["type", "payload"])
      .where("resource_ref", "=", "orphan:" + candidate.id)
      .executeTakeFirstOrThrow();
    expect(event.type).toBe("integrity.orphan.recycled");
    expect(event.payload).not.toContain(tmp);
    expect(event.payload).toContain('"mediaBytesHardDeleted":false');
  });

  async function failedBeforeRecycle(name: string) {
    await seedKnownOrphan(name);
    const candidate = (await service.candidates()).candidates.find(
      (row) => row.relativePath === name
    )!;
    const preview = await service.preview(candidate.id);
    vi.mocked(recycler.recycleFile).mockRejectedValueOnce(
      new Error("failure before durable recycle intent")
    );
    const input = {
      candidateId: candidate.id,
      evidenceToken: preview.evidenceToken,
      actorId: "admin",
      correlationId: "retry-review",
    };
    const stopped = await service.apply(input);
    expect(stopped.status).toBe("needs-review");
    return { candidate, preview, input, stopped };
  }
  it("requires a fresh preview token for a new immutable attempt and preserves the failed receipt", async () => {
    const first = await failedBeforeRecycle("retry-fresh.mkv");
    expect((await service.apply(first.input)).status).toBe("needs-review");
    expect(recycler.recycleFile).toHaveBeenCalledTimes(1);
    const next = await service.preview(first.candidate.id);
    expect(next.evidenceToken).not.toBe(first.preview.evidenceToken);
    const result = await service.apply({ ...first.input, evidenceToken: next.evidenceToken });
    expect(result.status).toBe("recycled");
    expect(result.planId).not.toBe(first.stopped.planId);
    const plans = await dbCtx.handle.db
      .selectFrom("import_plans")
      .selectAll()
      .orderBy("created_at")
      .execute();
    expect(plans).toHaveLength(2);
    expect(plans[0]?.status).toBe("invalidated");
    expect(plans[1]?.status).toBe("completed");
    expect(JSON.parse(plans[1]!.plan).supersedesPlanId).toBe(first.stopped.planId);
    const old = await dbCtx.handle.db
      .selectFrom("file_operations")
      .selectAll()
      .where("plan_id", "=", first.stopped.planId)
      .executeTakeFirstOrThrow();
    expect(old).toMatchObject({ state: "needs_review", attempt: 1 });
    expect(recycler.recycleFile).toHaveBeenCalledTimes(2);
  });
  it("reopens a proven expired orphan execution only after matching current source review", async () => {
    const first = await failedBeforeRecycle("retry-expired.mkv");
    await dbCtx.handle.db
      .updateTable("import_plans")
      .set({ status: "executing" })
      .where("id", "=", first.stopped.planId)
      .execute();
    const fresh = await service.preview(first.candidate.id);
    const result = await service.apply({ ...first.input, evidenceToken: fresh.evidenceToken });
    expect(result.status).toBe("recycled");
    expect(result.planId).not.toBe(first.stopped.planId);
    expect(await dbCtx.handle.db.selectFrom("import_plans").select("id").execute()).toHaveLength(2);
  });
  it.each([
    "own-live-lease",
    "legacy-no-lease",
    "reservation",
    "live-generation",
    "recycle-intent",
  ])("keeps %s review-blocked without resetting evidence", async (mode) => {
    const first = await failedBeforeRecycle(`held-${mode}.mkv`),
      db = dbCtx.handle.db;
    await db
      .updateTable("import_plans")
      .set({ status: "executing" })
      .where("id", "=", first.stopped.planId)
      .execute();
    const key = `orphan-remediation.execution.${first.stopped.planId}`;
    if (mode === "own-live-lease")
      await db
        .updateTable("app_settings")
        .set({
          value: `orphan-executor-${randomUUID()}|${new Date(Date.now() + 60_000).toISOString()}`,
        })
        .where("key", "=", key)
        .execute();
    if (mode === "legacy-no-lease")
      await db.deleteFrom("app_settings").where("key", "=", key).execute();
    if (mode === "reservation")
      await db
        .insertInto("space_reservations")
        .values({
          id: randomUUID(),
          plan_id: first.stopped.planId,
          device_id: "fixture",
          volume_root: library,
          bytes: 1,
          created_at: nowIso(),
          released_at: null,
        })
        .execute();
    if (mode === "live-generation")
      await new JobEngine(db).enqueue(
        "workbench.executePlan",
        { planId: first.stopped.planId },
        { resourceRef: first.stopped.planId }
      );
    if (mode === "recycle-intent")
      await db
        .insertInto("recycle_intents")
        .values({
          id: first.stopped.planId,
          original_path: path.join(library, first.candidate.relativePath),
          recycle_path: path.join(recycleDir, "uncertain"),
          expected: "{}",
          sha256: first.preview.sha256,
          reason: "integrity-orphan-remediation",
          created_at: nowIso(),
          state: "needs_review",
        })
        .execute();
    await expect(service.preview(first.candidate.id)).rejects.toMatchObject({ statusCode: 409 });
    expect((await service.apply(first.input).catch(() => null))?.status).not.toBe("recycled");
    expect(recycler.recycleFile).toHaveBeenCalledTimes(1);
    expect(existsSync(path.join(library, first.candidate.relativePath))).toBe(true);
    if (mode === "recycle-intent")
      expect(
        (
          await db
            .selectFrom("recycle_intents")
            .select("state")
            .where("id", "=", first.stopped.planId)
            .executeTakeFirstOrThrow()
        ).state
      ).toBe("needs_review");
  });
  it("a lost executor owner cannot pass the final recycle fence or clear its successor lease", async () => {
    await seedKnownOrphan("lease-successor.mkv");
    const candidate = (await service.candidates()).candidates[0]!,
      preview = await service.preview(candidate.id);
    let successor = "";
    recycler.recycleFileReviewedFenced = async (_source, _reason, reviewed, assertActive) => {
      await assertActive();
      successor = `orphan-executor-${randomUUID()}|${new Date(Date.now() + 60_000).toISOString()}`;
      await dbCtx.handle.db
        .updateTable("app_settings")
        .set({ value: successor })
        .where("key", "=", `orphan-remediation.execution.${reviewed.intentId}`)
        .execute();
      await assertActive();
      throw new Error("must never consume after a stale owner");
    };
    const result = await service.apply({
      candidateId: candidate.id,
      evidenceToken: preview.evidenceToken,
      actorId: "admin",
      correlationId: null,
    });
    expect(result.status).toBe("needs-review");
    expect(recycler.recycleFile).not.toHaveBeenCalled();
    expect(
      (
        await dbCtx.handle.db
          .selectFrom("app_settings")
          .select("value")
          .where("key", "=", `orphan-remediation.execution.${result.planId}`)
          .executeTakeFirstOrThrow()
      ).value
    ).toBe(successor);
  });

  it("allows only one physical recycle for concurrent apply calls", async () => {
    await seedKnownOrphan("concurrent.mkv");
    const candidate = (await service.candidates()).candidates[0]!;
    const preview = await service.preview(candidate.id);
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const realRecycle = vi.mocked(recycler.recycleFile).getMockImplementation()!;
    vi.mocked(recycler.recycleFile).mockImplementation(async (...args) => {
      entered();
      await blocked;
      return realRecycle(...args);
    });
    const input = {
      candidateId: candidate.id,
      evidenceToken: preview.evidenceToken,
      actorId: "admin",
      correlationId: "concurrent",
    };
    const first = service.apply(input);
    await started;
    const second = service.apply(input);
    release();
    await Promise.allSettled([first, second]);
    expect(recycler.recycleFile).toHaveBeenCalledTimes(1);
    const events = await dbCtx.handle.db
      .selectFrom("events")
      .select("id")
      .where("resource_ref", "=", "orphan:" + candidate.id)
      .execute();
    expect(events).toHaveLength(1);
    const plan = await dbCtx.handle.db
      .selectFrom("import_plans")
      .select("status")
      .executeTakeFirstOrThrow();
    expect(plan.status).toBe("completed");
  });

  it("recovers an orphan plan after receipt DB failure using a fresh service instance", async () => {
    const seeded = await seedKnownOrphan("crash-recover.mkv", "durable bytes");
    const physical = testRecycler(new RecycleBin(dbCtx.handle.db, recycleDir));
    const makeService = () =>
      new OrphanRemediationService(
        dbCtx.handle.db,
        () => [
          { id: "library:movie", kind: "library", domain: "movie", path: library, writable: true },
        ],
        new OwnershipGraph(dbCtx.handle.db),
        physical,
        authorizeApply
      );
    const first = makeService();
    const candidate = (await first.candidates()).candidates[0]!;
    const preview = await first.preview(candidate.id);
    await sql`create trigger fail_recycle_receipt before insert on recycle_items begin select raise(abort, 'simulated receipt failure'); end`.execute(
      dbCtx.handle.db
    );
    await expect(
      first.apply({
        candidateId: candidate.id,
        evidenceToken: preview.evidenceToken,
        actorId: "admin",
        correlationId: "receipt-fail",
      })
    ).rejects.toThrow();
    expect(existsSync(seeded.filePath)).toBe(false);
    await sql`drop trigger fail_recycle_receipt`.execute(dbCtx.handle.db);
    const restarted = makeService();
    expect(await restarted.recoverInterrupted()).toBe(1);
    const plan = await dbCtx.handle.db
      .selectFrom("import_plans")
      .select("status")
      .executeTakeFirstOrThrow();
    expect(plan.status).toBe("completed");
    const events = await dbCtx.handle.db
      .selectFrom("events")
      .select("id")
      .where("resource_ref", "=", "orphan:" + candidate.id)
      .execute();
    expect(events).toHaveLength(1);
  });

  it("does not downgrade completion when a delayed executor reports a failure", async () => {
    await seedKnownOrphan("delayed-loser.mkv");
    const candidate = (await service.candidates()).candidates[0]!;
    const preview = await service.preview(candidate.id);
    let release!: () => void;
    let entered!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const realRecycle = vi.mocked(recycler.recycleFile).getMockImplementation()!;
    vi.mocked(recycler.recycleFile).mockImplementationOnce(async (...args) => {
      await realRecycle(...args);
      entered();
      await hold;
      throw new Error("response lost after move");
    });
    const input = {
      candidateId: candidate.id,
      evidenceToken: preview.evidenceToken,
      actorId: "admin",
      correlationId: "delayed",
    };
    const applying = service.apply(input);
    await started;
    expect(await service.recoverInterrupted()).toBe(1);
    release();
    await applying;
    const plan = await dbCtx.handle.db
      .selectFrom("import_plans")
      .select("status")
      .executeTakeFirstOrThrow();
    expect(plan.status).toBe("completed");
    const events = await dbCtx.handle.db
      .selectFrom("events")
      .select("id")
      .where("resource_ref", "=", "orphan:" + candidate.id)
      .execute();
    expect(events).toHaveLength(1);
  });

  it("keeps an executing plan pending when startup receipt recovery has a transient failure", async () => {
    await seedKnownOrphan("recovery-transient.mkv");
    const candidate = (await service.candidates()).candidates[0]!;
    const preview = await service.preview(candidate.id);
    let release!: () => void;
    let entered!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const realRecycle = vi.mocked(recycler.recycleFile).getMockImplementation()!;
    vi.mocked(recycler.recycleFile).mockImplementationOnce(async (...args) => {
      const receipt = await realRecycle(...args);
      entered();
      await hold;
      return receipt;
    });
    recycler.recoverIntent = vi
      .fn()
      .mockRejectedValueOnce(new Error("transient receipt read failure"))
      .mockResolvedValue(null);
    const applying = service.apply({
      candidateId: candidate.id,
      evidenceToken: preview.evidenceToken,
      actorId: "admin",
      correlationId: "recovery-transient",
    });
    await started;
    expect(await service.recoverInterrupted()).toBe(0);
    expect(
      (await dbCtx.handle.db.selectFrom("import_plans").select("status").executeTakeFirstOrThrow())
        .status
    ).toBe("executing");
    expect(recycler.recycleFile).toHaveBeenCalledTimes(1);
    release();
    await applying;
    expect(
      (await dbCtx.handle.db.selectFrom("import_plans").select("status").executeTakeFirstOrThrow())
        .status
    ).toBe("completed");
  });

  it("preserves a replacement file swapped in after the service's final digest", async () => {
    const seeded = await seedKnownOrphan("late-swap.mkv", "AAAA");
    const candidate = (await service.candidates()).candidates[0]!;
    const preview = await service.preview(candidate.id);
    const originalRecycle = vi.mocked(recycler.recycleFile).getMockImplementation()!;
    vi.mocked(recycler.recycleFile).mockImplementationOnce(async (...args) => {
      renameSync(seeded.filePath, path.join(tmp, "parked-A.mkv"));
      writeFileSync(seeded.filePath, "BBBB");
      return originalRecycle(...args);
    });
    await service.apply({
      candidateId: candidate.id,
      evidenceToken: preview.evidenceToken,
      actorId: "admin",
      correlationId: "late-swap",
    });
    expect(existsSync(seeded.filePath)).toBe(true);
    expect(
      await import("node:fs/promises").then((fs) => fs.readFile(seeded.filePath, "utf8"))
    ).toBe("BBBB");
  });

  it("denies apply before creating a journal when destructive effects are unavailable", async () => {
    await seedKnownOrphan("observe.mkv");
    const candidate = (await service.candidates()).candidates[0]!;
    const preview = await service.preview(candidate.id);
    authorizeApply.mockRejectedValueOnce(new Error("FILESYSTEM_DESTRUCTIVE denied"));

    await expect(
      service.apply({
        candidateId: candidate.id,
        evidenceToken: preview.evidenceToken,
        actorId: "admin",
        correlationId: "observe",
      })
    ).rejects.toThrow("FILESYSTEM_DESTRUCTIVE denied");

    expect(await dbCtx.handle.db.selectFrom("import_plans").select("id").execute()).toEqual([]);
    expect(recycler.recycleFile).not.toHaveBeenCalled();
  });

  it("fails closed when another owner claims the file after preview", async () => {
    const seeded = await seedKnownOrphan("late-owner.mkv");
    const candidate = (await service.candidates()).candidates[0]!;
    const preview = await service.preview(candidate.id);

    await dbCtx.handle.db
      .insertInto("ownership_claims")
      .values({
        id: randomUUID(),
        physical_file_id: seeded.physicalFileId,
        owner_kind: "torrent",
        owner_ref: "qbit:late-owner",
        path: seeded.filePath,
        active: 1,
        created_at: nowIso(),
        removed_at: null,
      })
      .execute();

    await expect(
      service.apply({
        candidateId: candidate.id,
        evidenceToken: preview.evidenceToken,
        actorId: "admin",
        correlationId: "late-owner",
      })
    ).rejects.toThrow(/ownership|evidence|authorize/i);
    expect(existsSync(seeded.filePath)).toBe(true);
    expect(recycler.recycleFile).not.toHaveBeenCalled();
  });

  it("invalidates review after an in-place content rewrite", async () => {
    const seeded = await seedKnownOrphan("drift.mkv", "AAAA");
    const candidate = (await service.candidates()).candidates[0]!;
    const preview = await service.preview(candidate.id);

    // Same path and size, different content. The mtime/content fence must invalidate old review.
    await new Promise((resolve) => setTimeout(resolve, 10));
    writeFileSync(seeded.filePath, "BBBB");

    await expect(
      service.apply({
        candidateId: candidate.id,
        evidenceToken: preview.evidenceToken,
        actorId: "admin",
        correlationId: "drift",
      })
    ).rejects.toThrow(/changed|available|evidence|Integrity/i);
    expect(existsSync(seeded.filePath)).toBe(true);
    expect(recycler.recycleFile).not.toHaveBeenCalled();
  });

  it("fails closed when a reviewed leaf file is replaced by a symlink", async () => {
    const seeded = await seedKnownOrphan("leaf-symlink.mkv", "leaf-original");
    const candidate = (await service.candidates()).candidates[0]!;
    const preview = await service.preview(candidate.id);

    const outside = path.join(tmp, "outside.mkv");
    writeFileSync(outside, "outside-bytes");
    rmSync(seeded.filePath);
    try {
      symlinkSync(outside, seeded.filePath);
    } catch (error) {
      if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") return;
      throw error;
    }

    await expect(
      service.apply({
        candidateId: candidate.id,
        evidenceToken: preview.evidenceToken,
        actorId: "admin",
        correlationId: "leaf-symlink",
      })
    ).rejects.toThrow(/available|changed|evidence|Integrity/i);
    expect(existsSync(outside)).toBe(true);
    expect(recycler.recycleFile).not.toHaveBeenCalled();
  });

  it("fails closed when an extra hardlink owner appears after preview", async () => {
    const seeded = await seedKnownOrphan("late-hardlink.mkv", "hardlink-source");
    const candidate = (await service.candidates()).candidates[0]!;
    const preview = await service.preview(candidate.id);

    const alias = path.join(library, "late-hardlink-alias.mkv");
    linkSync(seeded.filePath, alias);

    await expect(
      service.apply({
        candidateId: candidate.id,
        evidenceToken: preview.evidenceToken,
        actorId: "admin",
        correlationId: "late-hardlink",
      })
    ).rejects.toThrow(/available|changed|evidence|Integrity|hardlink/i);
    expect(existsSync(seeded.filePath)).toBe(true);
    expect(existsSync(alias)).toBe(true);
    expect(recycler.recycleFile).not.toHaveBeenCalled();
  });

  it("keeps a canonical file reference out of executable orphan cleanup", async () => {
    const seeded = await seedKnownOrphan("gap-not-orphan.mkv");
    const now = nowIso();
    await dbCtx.handle.db
      .insertInto("file_assets")
      .values({
        id: randomUUID(),
        path: seeded.filePath,
        size_bytes: seeded.identity.sizeBytes,
        mtime: seeded.identity.mtime,
        media_info: null,
        discovered_at: now,
        verified_at: now,
        missing_since: now,
        created_at: now,
        updated_at: now,
        device_id: seeded.identity.deviceId,
        inode: seeded.identity.inode,
        link_count: seeded.identity.linkCount,
        quick_hash: null,
        import_quality: null,
        post_processing_until: null,
      })
      .execute();

    const candidate = (await service.candidates()).candidates[0]!;
    expect(candidate.ready).toBe(false);
    expect(candidate.blockers).toContain("canonical-file-reference-present");
    await expect(service.preview(candidate.id)).rejects.toThrow(/does not authorize/i);
    expect(existsSync(seeded.filePath)).toBe(true);
  });
});
