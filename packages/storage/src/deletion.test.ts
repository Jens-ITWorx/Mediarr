import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
  linkSync,
  renameSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import fs, { type FileHandle } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import type { RecycleItemsTable } from "@mediarr/database";
import { createSqliteDb, sql, type DbHandle } from "@mediarr/database";
import {
  DeletionExecutor,
  mediaIntegritySourceSnapshot,
  OwnershipGraph,
  statIdentity,
  type Recycler,
} from "./index.js";

describe("DeletionExecutor", () => {
  let ctx: TestDbContext;
  let root: string;
  let recycleDir: string;
  let recycleFile: Recycler["recycleFile"];
  let recycler: Recycler;
  let second: DbHandle | undefined;

  beforeEach(async () => {
    ctx = await createSqliteTestDb();
    root = mkdtempSync(path.join(tmpdir(), "mediarr-delete-"));
    recycleDir = path.join(root, "recycle");
    mkdirSync(recycleDir, { recursive: true });
    recycleFile = vi.fn(async (sourcePath: string, reason: string): Promise<RecycleItemsTable> => {
      const target = path.join(recycleDir, path.basename(sourcePath));
      renameSync(sourcePath, target);
      const row: RecycleItemsTable = {
        id: crypto.randomUUID(),
        original_path: sourcePath,
        recycle_path: target,
        size_bytes: 4,
        reason,
        deleted_at: new Date().toISOString(),
        retention_until: new Date(Date.now() + 86_400_000).toISOString(),
        restored_at: null,
        purged_at: null,
      };
      await ctx.handle.db.insertInto("recycle_items").values(row).execute();
      return row;
    });
    recycler = { recycleFile };
  });

  afterEach(async () => {
    await second?.destroy();
    second = undefined;
    await ctx.cleanup();
    rmSync(root, { recursive: true, force: true });
  });

  const claimOriginal = async (
    fileAssetId: string,
    source: string,
    stage = path.join(root, "stage.flac"),
    target = path.join(root, "corrected.flac"),
    db = ctx.handle.db
  ) => {
    const id = crypto.randomUUID(),
      stamp = new Date().toISOString();
    const identity = await statIdentity(source);
    if (
      !(await db
        .selectFrom("file_assets")
        .select("id")
        .where("id", "=", fileAssetId)
        .executeTakeFirst())
    )
      await sql`insert into file_assets (id, path, size_bytes, discovered_at, created_at, updated_at, device_id, inode, link_count)
        values (${fileAssetId}, ${source}, ${identity.sizeBytes}, ${stamp}, ${stamp}, ${stamp}, ${identity.deviceId}, ${identity.inode}, ${identity.linkCount})`.execute(
        db
      );
    await db
      .insertInto("import_plans")
      .values({
        id,
        correlation_id: id,
        plan: "{}",
        status: "planned",
        op_count: 0,
        error: null,
        created_at: stamp,
        updated_at: stamp,
        completed_at: null,
      })
      .execute();
    await sql`insert into staged_derivations (id, kind, resource_ref, request_key, source_file_asset_id, active_source_file_asset_id,
      copy_plan_id, stage_path, target_path, intent, phase, created_at, updated_at)
      values (${id}, 'flac_title', 'music:synthetic', ${id}, ${fileAssetId}, ${fileAssetId}, ${id}, ${stage}, ${target}, '{}', 'planned', ${stamp}, ${stamp})`.execute(
      db
    );
    return id;
  };

  it("holds the source when a required reviewed execution fence is unsupported", async () => {
    const source = path.join(root, "fenced.mkv");
    writeFileSync(source, "data");
    const executor = new DeletionExecutor(ctx.handle.db, new OwnershipGraph(ctx.handle.db), recycler);
    const plan = await executor.createPlan({ resourceRef: "movie:fence", files: [{ id: "fence-file", path: source }], correlationId: "required-fence" });
    expect(plan.files[0]!.action).toBe("recycle");
    const active = vi.fn(async () => {});
    expect((await executor.execute(plan.id, "test", { assertActive: active })).status).toBe("needs_review");
    expect(recycleFile).not.toHaveBeenCalled();
    expect(readFileSync(source, "utf8")).toBe("data");
  });

  it("carries a required execution fence and immutable source review into the recycler", async () => {
    const source = path.join(root, "reviewed-fence.mkv");
    writeFileSync(source, "data");
    const active = vi.fn(async () => { throw new Error("job generation revoked"); });
    const fenced = vi.fn<NonNullable<Recycler["recycleFileReviewedFenced"]>>(async (_file, _reason, reviewed, assertActive) => {
      expect(reviewed.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(reviewed.intentId).toBeTruthy();
      await assertActive();
      throw new Error("unreachable");
    });
    const executor = new DeletionExecutor(ctx.handle.db, new OwnershipGraph(ctx.handle.db), { ...recycler, recycleFileReviewedFenced: fenced });
    const plan = await executor.createPlan({ resourceRef: "movie:fence", files: [{ id: "fence-file", path: source }], correlationId: "revoked-fence" });
    expect((await executor.execute(plan.id, "test", { assertActive: active })).status).toBe("needs_review");
    expect(fenced).toHaveBeenCalledOnce();
    expect(active).toHaveBeenCalledOnce();
    expect(recycleFile).not.toHaveBeenCalled();
    expect(readFileSync(source, "utf8")).toBe("data");
  });

  it.each(["source", "stage", "target"])(
    "refuses an active derivation %s in deletion preview and execution",
    async (location) => {
      const source = path.join(root, "original.flac"),
        stage = path.join(root, "stage.flac"),
        target = path.join(root, "corrected.flac");
      for (const file of [source, stage, target]) writeFileSync(file, "data");
      const sourceId = crypto.randomUUID();
      await claimOriginal(sourceId, source, stage, target);
      const candidate = location === "source" ? source : location === "stage" ? stage : target;
      const executor = new DeletionExecutor(
        ctx.handle.db,
        new OwnershipGraph(ctx.handle.db),
        recycler
      );
      const plan = await executor.createPlan({
        resourceRef: "music:synthetic",
        files: [{ id: location === "source" ? sourceId : crypto.randomUUID(), path: candidate }],
        correlationId: "claimed-preview",
      });
      expect(plan.files[0]!.action).toBe("blocked_ambiguous");
      expect((await executor.execute(plan.id, "test")).status).toBe("needs_review");
      expect(recycleFile).not.toHaveBeenCalled();
      expect(readFileSync(candidate, "utf8")).toBe("data");
    }
  );

  it.each(["after-preview", "during-digest"])(
    "refuses a derivation introduced %s without recycling or marking the source missing",
    async (timing) => {
      const source = path.join(root, "original.flac");
      writeFileSync(source, "data");
      const fileId = crypto.randomUUID(),
        db = ctx.handle.db,
        ownership = new OwnershipGraph(db);
      const executor = new DeletionExecutor(db, ownership, recycler);
      const plan = await executor.createPlan({
        resourceRef: "music:synthetic",
        files: [{ id: fileId, path: source }],
        correlationId: timing,
      });
      expect(plan.files[0]!.action).toBe("recycle");
      if (timing === "after-preview") await claimOriginal(fileId, source);
      else {
        const handle = await fs.open(source, "r");
        let inserted = false;
        const read = vi.fn(
          async (buffer: Buffer, offset: number, length: number, position: number) => {
            const result = await handle.read(buffer, offset, length, position);
            if (!inserted && result.bytesRead > 0) {
              inserted = true;
              await claimOriginal(fileId, source);
            }
            return result;
          }
        );
        const open = vi.spyOn(fs, "open").mockResolvedValueOnce({
          stat: handle.stat.bind(handle),
          read,
          close: handle.close.bind(handle),
        } as unknown as FileHandle);
        try {
          expect((await executor.execute(plan.id, "test")).status).toBe("needs_review");
          expect(inserted).toBe(true);
          expect(read).toHaveBeenCalled();
        } finally {
          open.mockRestore();
          await handle.close().catch(() => undefined);
        }
      }
      if (timing === "after-preview")
        expect((await executor.execute(plan.id, "test")).status).toBe("needs_review");
      expect(recycleFile).not.toHaveBeenCalled();
      expect(readFileSync(source, "utf8")).toBe("data");
      expect(
        (
          await db
            .selectFrom("file_assets")
            .select("missing_since")
            .where("id", "=", fileId)
            .executeTakeFirstOrThrow()
        ).missing_since
      ).toBeNull();
    }
  );

  describe("expected content pin", () => {
    const setup = async () => {
      const source = path.join(root, "corrupt.mkv");
      writeFileSync(source, "corrupt bytes");
      const fileId = crypto.randomUUID(),
        db = ctx.handle.db;
      const executor = new DeletionExecutor(db, new OwnershipGraph(db), recycler);
      return { source, fileId, executor, pin: await mediaIntegritySourceSnapshot(source) };
    };

    it("recycles when the bytes still match the reviewed evidence", async () => {
      const { source, fileId, executor, pin } = await setup();
      const plan = await executor.createPlan({
        resourceRef: "movie:synthetic",
        files: [{ id: fileId, path: source }],
        correlationId: "pin-match",
        expectedContent: { [fileId]: pin },
      });
      expect(plan.files[0]!.action).toBe("recycle");
      await executor.execute(plan.id, "test");
      expect(recycleFile).toHaveBeenCalledTimes(1);
    });

    it("blocks planning when another file now sits at the path", async () => {
      const { source, fileId, executor, pin } = await setup();
      const replacement = path.join(root, "replacement.mkv");
      writeFileSync(replacement, "good bytes");
      renameSync(replacement, source);
      const plan = await executor.createPlan({
        resourceRef: "movie:synthetic",
        files: [{ id: fileId, path: source }],
        correlationId: "pin-replaced",
        expectedContent: { [fileId]: pin },
      });
      expect(plan.files[0]).toMatchObject({
        action: "blocked_ambiguous",
        reason: "source changed since its evidence was reviewed",
      });
      expect(recycleFile).not.toHaveBeenCalled();
    });

    it("refuses at execution when the bytes changed in place after planning", async () => {
      const { source, fileId, executor, pin } = await setup();
      const plan = await executor.createPlan({
        resourceRef: "movie:synthetic",
        files: [{ id: fileId, path: source }],
        correlationId: "pin-overwritten",
        expectedContent: { [fileId]: pin },
      });
      expect(plan.files[0]!.action).toBe("recycle");
      writeFileSync(source, "repaired good bytes, same inode");
      expect((await executor.execute(plan.id, "test")).status).toBe("needs_review");
      expect(recycleFile).not.toHaveBeenCalled();
      expect(readFileSync(source, "utf8")).toBe("repaired good bytes, same inode");
    });
  });

  it("refuses before hashing when a claim commits after the last ownership read but before deletion admission", async () => {
    const db = ctx.handle.db,
      source = path.join(root, "original.flac"),
      fileId = crypto.randomUUID();
    writeFileSync(source, "data");
    const ownership = new OwnershipGraph(db),
      executor = new DeletionExecutor(db, ownership, recycler);
    const plan = await executor.createPlan({
      resourceRef: "music:synthetic",
      files: [{ id: fileId, path: source }],
      correlationId: "claim-wins-admission",
    });
    const databases = await sql<{ name: string; file: string }>`pragma database_list`.execute(db);
    second = createSqliteDb(databases.rows.find((row) => row.name === "main")!.file);
    const check = ownership.planDeletion.bind(ownership);
    vi.spyOn(ownership, "planDeletion").mockImplementation(async (...args) => {
      const result = await check(...args);
      await claimOriginal(fileId, source, undefined, undefined, second!.db);
      return result;
    });
    const open = vi.spyOn(fs, "open");
    try {
      expect((await executor.execute(plan.id, "test")).status).toBe("needs_review");
      expect(open).not.toHaveBeenCalled();
    } finally {
      open.mockRestore();
    }
    expect(recycleFile).not.toHaveBeenCalled();
    expect(
      await db
        .selectFrom("file_operations")
        .select(["attempt", "state"])
        .where("plan_id", "=", plan.id)
        .executeTakeFirstOrThrow()
    ).toEqual({ attempt: 0, state: "needs_review" });
    expect(readFileSync(source, "utf8")).toBe("data");
  });

  it("holds the source lock until destructive in-progress intent commits, without holding it over Recycler", async () => {
    const db = ctx.handle.db,
      source = path.join(root, "original.flac"),
      fileId = crypto.randomUUID();
    writeFileSync(source, "data");
    const history = await claimOriginal(
      fileId,
      source,
      path.join(root, "history-stage.flac"),
      path.join(root, "history-target.flac")
    );
    await db
      .updateTable("staged_derivations")
      .set({ phase: "cancelled", active_source_file_asset_id: null })
      .where("id", "=", history)
      .execute();
    const databases = await sql<{ name: string; file: string }>`pragma database_list`.execute(db);
    second = createSqliteDb(databases.rows.find((row) => row.name === "main")!.file);
    await sql`pragma busy_timeout = 0`.execute(second.db);
    let attempted = false,
      error: unknown,
      visibleState: string | undefined;
    const admissions = new Set<object>();
    const observed = db.withPlugin({
      transformQuery({ node, queryId }) {
        const encoded = JSON.stringify(node);
        if (
          node.kind === "UpdateQueryNode" &&
          encoded.includes('"file_operations"') &&
          encoded.includes('"in_progress"')
        )
          admissions.add(queryId);
        return node;
      },
      async transformResult({ result, queryId }) {
        if (!attempted && admissions.delete(queryId)) {
          attempted = true;
          visibleState = (
            await second!.db
              .selectFrom("file_operations")
              .select("state")
              .where("kind", "=", "recycle")
              .executeTakeFirstOrThrow()
          ).state;
          try {
            await claimOriginal(fileId, source, undefined, undefined, second!.db);
          } catch (caught) {
            error = caught;
          }
        }
        return result;
      },
    });
    const executor = new DeletionExecutor(observed, new OwnershipGraph(observed), recycler);
    const plan = await executor.createPlan({
      resourceRef: "music:synthetic",
      files: [{ id: fileId, path: source }],
      correlationId: "deletion-wins-admission",
    });
    expect((await executor.execute(plan.id, "test")).status).toBe("completed");
    expect(attempted).toBe(true);
    expect(visibleState).toBe("pending");
    expect(error).toMatchObject({ code: "SQLITE_BUSY" });
    expect(recycleFile).toHaveBeenCalledOnce();
    expect(
      (
        await db
          .selectFrom("file_operations")
          .select("state")
          .where("plan_id", "=", plan.id)
          .executeTakeFirstOrThrow()
      ).state
    ).toBe("done");
    expect(
      await db
        .selectFrom("staged_derivations")
        .select("id")
        .where("active_source_file_asset_id", "is not", null)
        .execute()
    ).toEqual([]);
  });

  it("keeps recycle evidence but refuses metadata completion when a derivation arrives after the filesystem effect", async () => {
    const source = path.join(root, "original.flac"),
      fileId = crypto.randomUUID(),
      db = ctx.handle.db;
    writeFileSync(source, "data");
    const stamp = new Date().toISOString(),
      identity = await statIdentity(source);
    await sql`insert into file_assets (id, path, size_bytes, discovered_at, created_at, updated_at, device_id, inode, link_count)
      values (${fileId}, ${source}, 4, ${stamp}, ${stamp}, ${stamp}, ${identity.deviceId}, ${identity.inode}, 1)`.execute(
      db
    );
    const before = await db
      .selectFrom("file_assets")
      .selectAll()
      .where("id", "=", fileId)
      .executeTakeFirstOrThrow();
    const lateRecycler: Recycler = {
      recycleFile: async (...args) => {
        const receipt = await recycleFile(...args);
        await claimOriginal(fileId, receipt.recycle_path);
        return receipt;
      },
    };
    const executor = new DeletionExecutor(db, new OwnershipGraph(db), lateRecycler);
    const plan = await executor.createPlan({
      resourceRef: "music:synthetic",
      files: [{ id: fileId, path: source }],
      correlationId: "post-effect-claim",
    });
    expect((await executor.execute(plan.id, "test")).status).toBe("needs_review");
    expect(recycleFile).toHaveBeenCalledOnce();
    expect(
      await db
        .selectFrom("file_assets")
        .selectAll()
        .where("id", "=", fileId)
        .executeTakeFirstOrThrow()
    ).toEqual(before);
    expect(await db.selectFrom("recycle_items").select("id").execute()).toHaveLength(1);
    expect(
      (
        await db
          .selectFrom("file_operations")
          .select("state")
          .where("plan_id", "=", plan.id)
          .executeTakeFirstOrThrow()
      ).state
    ).toBe("needs_review");
    await expect(executor.finalize(plan.id)).rejects.toThrow();
  });

  it("refuses registration finalization when a derivation appears after a shared-data preview", async () => {
    const source = path.join(root, "original.flac"),
      fileId = crypto.randomUUID();
    writeFileSync(source, "data");
    const ownership = new OwnershipGraph(ctx.handle.db);
    await ownership.ingestTorrent({
      clientId: "qbit",
      hash: "shared",
      name: "shared",
      content: [{ relPath: "original.flac", absPath: source, sizeBytes: 4 }],
    });
    const executor = new DeletionExecutor(ctx.handle.db, ownership, recycler);
    const plan = await executor.createPlan({
      resourceRef: "music:synthetic",
      files: [{ id: fileId, path: source }],
      correlationId: "late-finalization",
    });
    expect(plan.files[0]!.action).toBe("preserve_shared");
    expect((await executor.execute(plan.id, "test")).status).toBe("completed");
    await claimOriginal(fileId, source);
    await expect(executor.finalize(plan.id)).rejects.toThrow(/derivation/);
    expect(recycleFile).not.toHaveBeenCalled();
    expect((await ownership.ownersOfPath(source))!.owners).toContainEqual({
      ownerKind: "library",
      ownerRef: fileId,
    });
  });

  it("excludes claim admission between finalization review and registration removal", async () => {
    const db = ctx.handle.db,
      source = path.join(root, "original.flac"),
      fileId = crypto.randomUUID();
    writeFileSync(source, "data");
    const history = await claimOriginal(
      fileId,
      source,
      path.join(root, "history-stage.flac"),
      path.join(root, "history-target.flac")
    );
    await db
      .updateTable("staged_derivations")
      .set({ phase: "cancelled", active_source_file_asset_id: null })
      .where("id", "=", history)
      .execute();
    const ownership = new OwnershipGraph(db);
    await ownership.ingestTorrent({
      clientId: "qbit",
      hash: "shared",
      name: "shared",
      content: [{ relPath: "original.flac", absPath: source, sizeBytes: 4 }],
    });
    const executor = new DeletionExecutor(db, ownership, recycler);
    const plan = await executor.createPlan({
      resourceRef: "music:synthetic",
      files: [{ id: fileId, path: source }],
      correlationId: "finalization-admission",
    });
    expect((await executor.execute(plan.id, "test")).status).toBe("completed");
    const databases = await sql<{ name: string; file: string }>`pragma database_list`.execute(db);
    second = createSqliteDb(databases.rows.find((row) => row.name === "main")!.file);
    await sql`pragma busy_timeout = 0`.execute(second.db);
    let attempted = false,
      error: unknown;
    const deactivate = ownership.deactivateOwner.bind(ownership);
    vi.spyOn(ownership, "deactivateOwner").mockImplementation(async (...args) => {
      attempted = true;
      try {
        await claimOriginal(fileId, source, undefined, undefined, second!.db);
      } catch (caught) {
        error = caught;
      }
      return deactivate(...args);
    });
    await executor.finalize(plan.id);
    expect(attempted).toBe(true);
    expect(error).toMatchObject({ code: "SQLITE_BUSY" });
    expect(
      await db
        .selectFrom("staged_derivations")
        .select("id")
        .where("active_source_file_asset_id", "is not", null)
        .execute()
    ).toEqual([]);
    expect((await ownership.ownersOfPath(source))!.owners).toEqual([
      { ownerKind: "torrent", ownerRef: "qbit:shared" },
    ]);
    expect(recycleFile).not.toHaveBeenCalled();
  });

  it("persists a dry-run journal before performing zero filesystem mutations", async () => {
    const source = path.join(root, "movie.mkv");
    writeFileSync(source, "data");
    const executor = new DeletionExecutor(
      ctx.handle.db,
      new OwnershipGraph(ctx.handle.db),
      recycler
    );
    const plan = await executor.createPlan({
      resourceRef: "movie:m1",
      files: [{ id: "fa1", path: source }],
      correlationId: "c1",
    });
    expect(recycleFile).not.toHaveBeenCalled();
    expect(plan.files[0]!.action).toBe("recycle");
    const row = await ctx.handle.db
      .selectFrom("import_plans")
      .select(["status", "op_count"])
      .where("id", "=", plan.id)
      .executeTakeFirstOrThrow();
    expect(row).toEqual({ status: "planned", op_count: 1 });
  });

  it("preserves a library path whose physical bytes have another active owner", async () => {
    const torrentPath = path.join(root, "torrent.mkv");
    const libraryPath = path.join(root, "library.mkv");
    writeFileSync(torrentPath, "data");
    linkSync(torrentPath, libraryPath);
    const ownership = new OwnershipGraph(ctx.handle.db, statIdentity);
    await ownership.ingestTorrent({
      clientId: "qbit",
      hash: "abc",
      name: "shared",
      content: [{ relPath: "torrent.mkv", absPath: torrentPath, sizeBytes: 4 }],
    });
    const executor = new DeletionExecutor(ctx.handle.db, ownership, recycler);
    const plan = await executor.createPlan({
      resourceRef: "movie:m1",
      files: [{ id: "fa1", path: libraryPath }],
      correlationId: "c2",
    });
    expect(plan.files[0]!.action).toBe("preserve_shared");
    const result = await executor.execute(plan.id, "test");
    expect(result).toMatchObject({
      status: "completed",
      recycledFiles: [],
      preservedSharedFiles: [libraryPath],
    });
    expect(recycleFile).not.toHaveBeenCalled();
    await executor.finalize(plan.id);
    expect((await ownership.ownersOfPath(torrentPath))!.owners).toEqual([
      { ownerKind: "torrent", ownerRef: "qbit:abc" },
    ]);
  });

  it("keeps the library claim of a preserved shared file that stays linked to its entry", async () => {
    const torrentPath = path.join(root, "torrent-kept.mkv");
    const libraryPath = path.join(root, "library-kept.mkv");
    writeFileSync(torrentPath, "data");
    linkSync(torrentPath, libraryPath);
    const ownership = new OwnershipGraph(ctx.handle.db, statIdentity);
    await ownership.ingestTorrent({
      clientId: "qbit",
      hash: "kept",
      name: "shared",
      content: [{ relPath: "torrent-kept.mkv", absPath: torrentPath, sizeBytes: 4 }],
    });
    const executor = new DeletionExecutor(ctx.handle.db, ownership, recycler);
    const plan = await executor.createPlan({
      resourceRef: "movie:m-kept",
      files: [{ id: "fa-kept", path: libraryPath }],
      correlationId: "kept",
    });
    expect(plan.files[0]!.action).toBe("preserve_shared");
    await executor.execute(plan.id, "test");
    await executor.finalize(plan.id, { keepClaimsFor: ["fa-kept"] });
    expect((await ownership.ownersOfPath(torrentPath))!.owners).toEqual(
      expect.arrayContaining([
        { ownerKind: "torrent", ownerRef: "qbit:kept" },
        { ownerKind: "library", ownerRef: "fa-kept" },
      ])
    );
  });

  it("requires new review when an owner claims the file after deletion planning", async () => {
    const source = path.join(root, "movie.mkv");
    writeFileSync(source, "data");
    const ownership = new OwnershipGraph(ctx.handle.db, statIdentity);
    const executor = new DeletionExecutor(ctx.handle.db, ownership, recycler);
    const plan = await executor.createPlan({
      resourceRef: "movie:m1",
      files: [{ id: "fa1", path: source }],
      correlationId: "late-owner",
    });
    expect(plan.files[0]!.action).toBe("recycle");
    await ownership.ingestTorrent({
      clientId: "qbit",
      hash: "late",
      name: "shared",
      content: [{ relPath: "movie.mkv", absPath: source, sizeBytes: 4 }],
    });
    const result = await executor.execute(plan.id, "test");
    expect(result.status).toBe("needs_review");
    expect(result.reason).toContain("ownership changed");
    expect(recycleFile).not.toHaveBeenCalled();
    expect(result.unresolvedFiles).toEqual([source]);
  });

  it("fails closed when the reviewed source inode changes", async () => {
    const source = path.join(root, "movie.mkv");
    const replacement = path.join(root, "replacement.mkv");
    writeFileSync(source, "old");
    writeFileSync(replacement, "new");
    const executor = new DeletionExecutor(
      ctx.handle.db,
      new OwnershipGraph(ctx.handle.db),
      recycler
    );
    const plan = await executor.createPlan({
      resourceRef: "movie:m1",
      files: [{ id: "fa1", path: source }],
      correlationId: "c3",
    });
    rmSync(source);
    renameSync(replacement, source);
    const result = await executor.execute(plan.id, "test");
    expect(result.status).toBe("needs_review");
    expect(result.reason).toContain("source identity changed");
    expect(recycleFile).not.toHaveBeenCalled();
  });

  it("reconciles an interrupted recycle only from matching durable recycle evidence", async () => {
    const source = path.join(root, "movie.mkv");
    const recycled = path.join(recycleDir, "movie.mkv");
    writeFileSync(source, "data");
    const executor = new DeletionExecutor(
      ctx.handle.db,
      new OwnershipGraph(ctx.handle.db),
      recycler
    );
    const plan = await executor.createPlan({
      resourceRef: "movie:m1",
      files: [{ id: "fa1", path: source }],
      correlationId: "c4",
    });
    renameSync(source, recycled);
    await ctx.handle.db
      .updateTable("file_operations")
      .set({ state: "in_progress", started_at: new Date().toISOString() })
      .where("plan_id", "=", plan.id)
      .execute();
    await ctx.handle.db
      .insertInto("recycle_items")
      .values({
        id: crypto.randomUUID(),
        original_path: source,
        recycle_path: recycled,
        size_bytes: 4,
        reason: "interrupted",
        deleted_at: new Date(Date.now() + 10).toISOString(),
        retention_until: new Date(Date.now() + 86_400_000).toISOString(),
        restored_at: null,
        purged_at: null,
      })
      .execute();
    const result = await executor.execute(plan.id, "test");
    expect(result.status).toBe("completed");
    expect(result.recycledFiles).toEqual([source]);
    expect(recycleFile).not.toHaveBeenCalled();
  });

  it.each(["replaced", "missing", "purged", "restored", "directory"] as const)(
    "requires review for %s recycle evidence instead of completing deletion",
    async (condition) => {
      const source = path.join(root, "movie.mkv");
      const recycled = path.join(recycleDir, "movie.mkv");
      writeFileSync(source, "data");
      const executor = new DeletionExecutor(
        ctx.handle.db,
        new OwnershipGraph(ctx.handle.db),
        recycler
      );
      const plan = await executor.createPlan({
        resourceRef: "movie:m1",
        files: [{ id: "fa1", path: source }],
        correlationId: condition,
      });
      // Allocate the replacement while the original inode is still live: avoid inode reuse.
      if (condition === "replaced") writeFileSync(recycled, "data");
      if (condition === "directory") mkdirSync(recycled);
      renameSync(source, path.join(root, "original-held.mkv"));
      if (condition === "purged" || condition === "restored")
        renameSync(path.join(root, "original-held.mkv"), recycled);
      const stamp = new Date(Date.now() + 10).toISOString();
      await ctx.handle.db
        .insertInto("recycle_items")
        .values({
          id: crypto.randomUUID(),
          original_path: source,
          recycle_path: recycled,
          size_bytes: 4,
          reason: "unrelated or stale evidence",
          deleted_at: stamp,
          retention_until: stamp,
          restored_at: condition === "restored" ? stamp : null,
          purged_at: condition === "purged" ? stamp : null,
        })
        .execute();
      const result = await executor.execute(plan.id, "test");
      expect(result.status).toBe("needs_review");
      expect(result.recycledFiles).toEqual([]);
      expect(result.unresolvedFiles).toEqual([source]);
      expect(recycleFile).not.toHaveBeenCalled();
      await expect(executor.finalize(plan.id)).rejects.toThrow("needs review");
    }
  );
});
