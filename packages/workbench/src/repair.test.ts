import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { MovieRepository } from "@mediarr/domain";
import { lstatSourceIdentity, quickHash, statIdentity } from "@mediarr/storage";
import { WorkbenchRepairService } from "./repair.js";

let ctx: TestDbContext;
let root: string;

function registeredRoots() {
  return [
    { id: "library:movie", kind: "library" as const, domain: "movie", path: root, writable: false },
  ];
}

async function asset(
  id: string,
  filePath: string,
  missing: boolean,
  opts: { bindMovie?: boolean } = {}
): Promise<void> {
  const now = new Date().toISOString();
  const identity = await statIdentity(filePath);
  await ctx.handle.db
    .insertInto("file_assets")
    .values({
      id,
      path: filePath,
      size_bytes: identity.sizeBytes,
      mtime: identity.mtime,
      media_info: null,
      discovered_at: now,
      verified_at: null,
      missing_since: missing ? now : null,
      created_at: now,
      updated_at: now,
      device_id: identity.deviceId,
      inode: identity.inode,
      link_count: identity.linkCount,
      quick_hash: await quickHash(filePath),
      import_quality: null,
      post_processing_until: null,
    })
    .execute();
  if (opts.bindMovie !== false) {
    const movies = new MovieRepository(ctx.handle.db);
    const movieId = await movies.create({ title: `Repair fixture ${id}` });
    const edition = await ctx.handle.db
      .selectFrom("movie_editions")
      .select("id")
      .where("movie_identity_id", "=", movieId)
      .executeTakeFirstOrThrow();
    await movies.attachFile(edition.id, id);
  }
}

function service(): WorkbenchRepairService {
  return new WorkbenchRepairService(ctx.handle.db, { roots: registeredRoots() });
}

beforeEach(async () => {
  ctx = await createSqliteTestDb();
  root = mkdtempSync(path.join(tmpdir(), "mediarr-wb-repair-"));
});

afterEach(async () => {
  await ctx.cleanup();
  rmSync(root, { recursive: true, force: true });
});

describe("WorkbenchRepairService", () => {
  it("emits stable registered-and-bound candidates and dry-runs without database or media mutation", async () => {
    const filePath = path.join(root, "movie.mkv");
    writeFileSync(filePath, "bytes");
    await asset("fa1", filePath, true);
    const first = await service().candidates("restore", 10);
    const second = await service().candidates("all", 10);
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({
      actionable: true,
      rootId: "library:movie",
      bindings: [{ domain: "movie" }],
    });
    expect(second[0]).toMatchObject({
      id: first[0]!.id,
      kind: "restore_and_rebuild",
      mediaBytesMutated: false,
    });
    const result = await service().apply([first[0]!.id], { dryRun: true });
    expect(result).toMatchObject({ planned: 1, applied: 0, mediaBytesMutated: false });
    expect(
      (
        await ctx.handle.db
          .selectFrom("file_assets")
          .select("missing_since")
          .where("id", "=", "fa1")
          .executeTakeFirstOrThrow()
      ).missing_since
    ).not.toBeNull();
    expect(
      await ctx.handle.db.selectFrom("ownership_claims").select("id").executeTakeFirst()
    ).toBeUndefined();
    expect(readFileSync(filePath, "utf8")).toBe("bytes");
  });

  it("resolves exact repair candidates by FileAsset id without returning unrelated inventory", async () => {
    const targetPath = path.join(root, "target.mkv");
    const otherPath = path.join(root, "other.mkv");
    writeFileSync(targetPath, "target");
    writeFileSync(otherPath, "other");
    await asset("fa-target", targetPath, true);
    await asset("fa-other", otherPath, true);

    const candidates = await service().candidatesForAssets([
      "fa-target",
      "fa-target",
      "missing-file-asset",
    ]);

    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toMatchObject({
      fileAssetId: "fa-target",
      actionable: true,
      mediaBytesMutated: false,
    });
  });

  it("applies a combined Restore/Rebuild as DB-only metadata reconciliation and records actor/correlation evidence", async () => {
    const filePath = path.join(root, "movie.mkv");
    writeFileSync(filePath, "bytes");
    await asset("fa2", filePath, true);
    const candidate = (await service().candidates("all", 10))[0]!;
    const result = await service().apply([candidate.id], {
      dryRun: false,
      actorId: "admin-1",
      correlationId: "repair-request-1",
    });
    expect(result).toMatchObject({ applied: 1, mediaBytesMutated: false });
    const file = await ctx.handle.db
      .selectFrom("file_assets")
      .select(["missing_since", "device_id", "inode"])
      .where("id", "=", "fa2")
      .executeTakeFirstOrThrow();
    expect(file.missing_since).toBeNull();
    expect(file.device_id).toBeTruthy();
    expect(file.inode).toBeTruthy();
    expect(
      await ctx.handle.db
        .selectFrom("ownership_claims")
        .select("id")
        .where("owner_ref", "=", "fa2")
        .where("active", "=", 1)
        .executeTakeFirst()
    ).toBeTruthy();
    const audit = await ctx.handle.db
      .selectFrom("events")
      .selectAll()
      .where("type", "=", "workbench.repair.applied")
      .executeTakeFirstOrThrow();
    expect(audit.correlation_id).toBe("repair-request-1");
    expect(JSON.parse(audit.payload)).toMatchObject({
      actorUserId: "admin-1",
      fileAssetId: "fa2",
      mediaBytesMutated: false,
      bindings: [{ domain: "movie" }],
    });
    expect(readFileSync(filePath, "utf8")).toBe("bytes");
  });

  it("AU-P5: a healthy owned file is not fingerprinted when the candidate list is built", async () => {
    const filePath = path.join(root, "healthy.mkv");
    writeFileSync(filePath, "bytes");
    await asset("fa-healthy", filePath, true);
    const candidate = (await service().candidates("all", 10))[0]!;
    await service().apply([candidate.id], { dryRun: false, actorId: "admin-1" });
    const hashed: string[] = [];
    const counting = new WorkbenchRepairService(ctx.handle.db, {
      roots: registeredRoots(),
      quickHashOf: async (target) => {
        hashed.push(target);
        return quickHash(target);
      },
    });
    expect(await counting.candidates("all", 10)).toEqual([]);
    expect(hashed).toEqual([]);
  });

  it("retires every stale active library claim while rebuilding current ownership evidence", async () => {
    const filePath = path.join(root, "current.mkv");
    writeFileSync(filePath, "bytes");
    await asset("fa-current", filePath, true);
    const candidate = (await service().candidates("all", 10))[0]!;
    const now = new Date().toISOString();
    for (const suffix of ["one", "two"]) {
      const physicalId = `stale-physical-${suffix}`;
      await ctx.handle.db
        .insertInto("physical_files")
        .values({
          id: physicalId,
          device_id: `stale-device-${suffix}`,
          inode: `stale-inode-${suffix}`,
          size_bytes: 5,
          link_count: 1,
          sample_hash: null,
          first_seen_at: now,
          last_seen_at: now,
        })
        .execute();
      await ctx.handle.db
        .insertInto("ownership_claims")
        .values({
          id: `stale-claim-${suffix}`,
          physical_file_id: physicalId,
          owner_kind: "library",
          owner_ref: "fa-current",
          path: `${filePath}.${suffix}`,
          active: 1,
          created_at: now,
          removed_at: null,
        })
        .execute();
    }

    await service().apply([candidate.id], { dryRun: false });
    const claims = await ctx.handle.db
      .selectFrom("ownership_claims")
      .select([
        "id",
        "physical_file_id as physicalFileId",
        "path",
        "active",
        "removed_at as removedAt",
      ])
      .where("owner_kind", "=", "library")
      .where("owner_ref", "=", "fa-current")
      .orderBy("id", "asc")
      .execute();

    expect(claims.filter((claim) => claim.active === 1)).toEqual([
      expect.objectContaining({ path: filePath, removedAt: null }),
    ]);
    for (const suffix of ["one", "two"]) {
      expect(claims).toContainEqual(
        expect.objectContaining({
          id: `stale-claim-${suffix}`,
          physicalFileId: `stale-physical-${suffix}`,
          active: 0,
        })
      );
      expect(
        claims.find((claim) => claim.id === `stale-claim-${suffix}`)?.removedAt
      ).not.toBeNull();
    }
  });

  it("rejects stale replacement bytes before any database repair", async () => {
    const filePath = path.join(root, "movie.mkv");
    const replacement = path.join(root, "replacement.mkv");
    writeFileSync(filePath, "old!!");
    writeFileSync(replacement, "new!!");
    await asset("fa3", filePath, true);
    const candidate = (await service().candidates("all", 10))[0]!;
    rmSync(filePath);
    renameSync(replacement, filePath);
    await expect(service().apply([candidate.id], { dryRun: false })).rejects.toMatchObject({
      code: "REPAIR_STALE",
    });
    expect(
      (
        await ctx.handle.db
          .selectFrom("file_assets")
          .select("missing_since")
          .where("id", "=", "fa3")
          .executeTakeFirstOrThrow()
      ).missing_since
    ).not.toBeNull();
    expect(
      await ctx.handle.db.selectFrom("ownership_claims").select("id").executeTakeFirst()
    ).toBeUndefined();
  });

  it("rejects changed bytes even when the inode stays stable", async () => {
    const filePath = path.join(root, "movie.mkv");
    writeFileSync(filePath, "old!!");
    await asset("fa4", filePath, true);
    const candidate = (await service().candidates("all", 10))[0]!;
    const originalIdentity = await statIdentity(filePath);
    writeFileSync(filePath, "new!!");
    expect((await statIdentity(filePath)).inode).toBe(originalIdentity.inode);
    await expect(service().apply([candidate.id], { dryRun: false })).rejects.toMatchObject({
      code: "REPAIR_STALE",
    });
    expect(
      (
        await ctx.handle.db
          .selectFrom("file_assets")
          .select("missing_since")
          .where("id", "=", "fa4")
          .executeTakeFirstOrThrow()
      ).missing_since
    ).not.toBeNull();
  });

  it("makes incomplete ownership evidence review-only and refuses an apply request", async () => {
    const filePath = path.join(root, "unbound.mkv");
    writeFileSync(filePath, "bytes");
    await asset("fa5", filePath, true, { bindMovie: false });
    const candidate = (await service().candidates("all", 10))[0]!;
    expect(candidate).toMatchObject({ actionable: false, title: "Repair requires review" });
    expect(candidate.reviewReason).toContain("No existing domain binding");
    await expect(service().apply([candidate.id], { dryRun: false })).rejects.toMatchObject({
      code: "REPAIR_REVIEW_REQUIRED",
    });
    expect(
      await ctx.handle.db.selectFrom("events").select("id").executeTakeFirst()
    ).toBeUndefined();
  });

  it("makes an attached asset outside every registered library root review-only", async () => {
    const outside = mkdtempSync(path.join(tmpdir(), "mediarr-wb-repair-outside-"));
    try {
      const filePath = path.join(outside, "outside.mkv");
      writeFileSync(filePath, "bytes");
      await asset("fa6", filePath, true);
      const candidate = (await service().candidates("all", 10))[0]!;
      expect(candidate).toMatchObject({ actionable: false, rootId: null });
      expect(candidate.reviewReason).toContain("not proven inside a registered library root");
      await expect(service().apply([candidate.id], { dryRun: false })).rejects.toMatchObject({
        code: "REPAIR_REVIEW_REQUIRED",
      });
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("makes a cross-entity binding conflict review-only", async () => {
    const filePath = path.join(root, "ambiguous.mkv");
    writeFileSync(filePath, "bytes");
    await asset("fa7", filePath, true);
    const movies = new MovieRepository(ctx.handle.db);
    const secondMovieId = await movies.create({ title: "Second repair fixture" });
    const secondEdition = await ctx.handle.db
      .selectFrom("movie_editions")
      .select("id")
      .where("movie_identity_id", "=", secondMovieId)
      .executeTakeFirstOrThrow();
    await movies.attachFile(secondEdition.id, "fa7");
    const candidate = (await service().candidates("all", 10))[0]!;
    expect(candidate.actionable).toBe(false);
    expect(candidate.bindings).toEqual(
      expect.arrayContaining([expect.objectContaining({ domain: "movie" })])
    );
    expect(candidate.reviewReason).toContain("conflicting current domain bindings");
  });

  it("keeps a batch atomic when one selected file becomes stale", async () => {
    const firstPath = path.join(root, "first.mkv");
    const secondPath = path.join(root, "second.mkv");
    writeFileSync(firstPath, "first");
    writeFileSync(secondPath, "second");
    await asset("fa8", firstPath, true);
    await asset("fa9", secondPath, true);
    const candidates = await service().candidates("all", 10);
    const first = candidates.find((candidate) => candidate.fileAssetId === "fa8")!;
    const second = candidates.find((candidate) => candidate.fileAssetId === "fa9")!;
    writeFileSync(secondPath, "other!");
    await expect(service().apply([first.id, second.id], { dryRun: false })).rejects.toMatchObject({
      code: "REPAIR_STALE",
    });
    expect(
      (
        await ctx.handle.db
          .selectFrom("file_assets")
          .select("missing_since")
          .where("id", "=", "fa8")
          .executeTakeFirstOrThrow()
      ).missing_since
    ).not.toBeNull();
    expect(
      await ctx.handle.db.selectFrom("ownership_claims").select("id").executeTakeFirst()
    ).toBeUndefined();
  });

  it("S11: collects filesystem evidence before the write transaction and only stats inside it", async () => {
    const paths = ["a.mkv", "b.mkv"].map((name) => path.join(root, name));
    for (const [index, filePath] of paths.entries()) {
      writeFileSync(filePath, `bytes-${index}`);
      await asset(`fa-s11-${index}`, filePath, true);
    }
    let inTransaction = false;
    const calls = { hashInTx: 0, statInTx: 0 };
    const db = ctx.handle.db;
    const transaction = db.transaction.bind(db);
    (db as { transaction: typeof db.transaction }).transaction = () => {
      const builder = transaction();
      const execute = builder.execute.bind(builder);
      (builder as { execute: typeof builder.execute }).execute = (async (
        fn: Parameters<typeof builder.execute>[0]
      ) =>
        execute(async (trx) => {
          inTransaction = true;
          try {
            return await fn(trx);
          } finally {
            inTransaction = false;
          }
        })) as typeof builder.execute;
      return builder;
    };
    const instrumented = new WorkbenchRepairService(db, {
      roots: registeredRoots(),
      identityOf: async (filePath) => {
        if (inTransaction) calls.statInTx++;
        const [object, physical] = await Promise.all([
          lstatSourceIdentity(filePath),
          statIdentity(filePath),
        ]);
        return { ...object, linkCount: physical.linkCount, mtime: physical.mtime };
      },
      quickHashOf: async (filePath) => {
        if (inTransaction) calls.hashInTx++;
        return quickHash(filePath);
      },
    });
    try {
      const candidates = await instrumented.candidates("all", 10);
      expect(candidates).toHaveLength(2);
      const result = await instrumented.apply(
        candidates.map((candidate) => candidate.id),
        { dryRun: false }
      );
      expect(result.applied).toBe(2);
    } finally {
      (db as { transaction: typeof db.transaction }).transaction = transaction;
    }
    expect(calls.hashInTx).toBe(0);
    // one final cheap identity stat per candidate; the ownership observation reuses it
    expect(calls.statInTx).toBe(2);
  });
});
