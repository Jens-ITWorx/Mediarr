import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sql } from "@mediarr/database";
import { testDialects } from "@mediarr/database/testing";
import { withMusicRepresentationWrite } from "@mediarr/domain";
import { readMusicReceiptChain, MusicRenameProofConflict } from "@mediarr/storage";
import { createMusicDesiredFixture } from "../../test-fixtures/music-rendition-desired.js";
import {
  inspectMusicRenditionDesiredRenameHistory,
  readMusicRenditionDesiredRenameHistory,
} from "./musicRenditionDesiredRenameHistory.js";

describe.each(await testDialects())("Music desired rename history [$name]", ({ create, name }) => {
  let f: Awaited<ReturnType<typeof createMusicDesiredFixture>>;
  beforeEach(async () => {
    f = await createMusicDesiredFixture(create);
  });
  afterEach(async () => f?.cleanup());

  const read = () => inspectMusicRenditionDesiredRenameHistory(f.db, f.target);
  const requestedOrigin = async () => {
    await f.importFile();
    const mapping = await f.db
      .selectFrom("music_representation_files")
      .select(["file_asset_id", "track_id"])
      .where("representation_id", "=", f.target.representationId)
      .executeTakeFirstOrThrow();
    const chain = (await readMusicReceiptChain(f.db, mapping.file_asset_id, {
      scope: {
        version: 2,
        albumId: f.target.albumIdentityId,
        editionId: f.target.editionId,
        representationId: f.target.representationId,
        trackId: mapping.track_id,
      },
    }))!;
    const {
      version,
      importPlanId,
      importDigest,
      predecessorPlanId,
      predecessorDigest,
      chainDigest,
    } = chain;
    return {
      id: crypto.randomUUID(),
      fileAssetId: mapping.file_asset_id,
      trackId: mapping.track_id,
      rootPath: f.library,
      origin: {
        reference: {
          version,
          importPlanId,
          importDigest,
          predecessorPlanId,
          predecessorDigest,
          chainDigest,
        },
        sourcePath: chain.currentPath,
        receipt: chain.receipt,
      },
    };
  };
  const allowance = { remainingRows: 500, remainingBytes: 1_048_576 };

  it("does not verify an ID when its required historical origin was omitted at runtime", async () => {
    const origin = await requestedOrigin();
    Object.assign(origin, { origin: undefined });
    await expect(
      readMusicRenditionDesiredRenameHistory(f.db, f.target, allowance, [origin])
    ).rejects.toMatchObject({ statusCode: 409 });
  });

  it("retains the verified request snapshot if the caller changes its objects during a database await", async () => {
    const origin = await requestedOrigin();
    const expected = await readMusicRenditionDesiredRenameHistory(f.db, f.target, allowance, [
      structuredClone(origin),
    ]);
    let changed = false;
    const guarded = f.db.withPlugin({
      transformQuery: ({ node }) => node,
      transformResult: async ({ result }) => {
        if (
          !changed &&
          result.rows.some((row) => row && typeof row === "object" && "retired" in row)
        ) {
          changed = true;
          origin.id = crypto.randomUUID();
          origin.origin.reference.chainDigest = "f".repeat(64);
          origin.origin.sourcePath += ".unverified";
          origin.origin.receipt.sha256 = "f".repeat(64);
        }
        return result;
      },
    });
    const actual = await readMusicRenditionDesiredRenameHistory(guarded, f.target, allowance, [
      origin,
    ]);
    expect(changed).toBe(true);
    expect(actual).toEqual(expected);
  });

  it("verifies a bounded requested historical V2 origin without exposing its path", async () => {
    const origin = await requestedOrigin();
    const output = await readMusicRenditionDesiredRenameHistory(f.db, f.target, allowance, [
      origin,
    ]);
    expect(output.assessment.settled).toBe(true);
    expect(output.verifiedOrigins).toEqual([origin.id]);
    expect(output.consumed.rows).toBeGreaterThan(0);
    expect(JSON.stringify(output)).not.toContain(f.directory);
  });

  it.each(["reference", "path", "receipt", "file", "track", "root"] as const)(
    "holds a changed requested origin %s despite a valid current chain",
    async (part) => {
      const origin = await requestedOrigin();
      if (part === "reference") origin.origin.reference.chainDigest = "f".repeat(64);
      else if (part === "path") origin.origin.sourcePath += ".other";
      else if (part === "receipt") origin.origin.receipt.sha256 = "f".repeat(64);
      else if (part === "file") origin.fileAssetId = crypto.randomUUID();
      else if (part === "root") origin.rootPath += ".other";
      else origin.trackId = crypto.randomUUID();
      const output = await readMusicRenditionDesiredRenameHistory(f.db, f.target, allowance, [
        origin,
      ]);
      expect(output.assessment.settled).toBe(false);
      expect(output.verifiedOrigins).toEqual([]);
    }
  );

  it("shares the allowance across repeated origin checks for one file", async () => {
    const first = await requestedOrigin();
    const second = { ...first, id: crypto.randomUUID() };
    const one = await readMusicRenditionDesiredRenameHistory(f.db, f.target, allowance, [first]);
    const both = await readMusicRenditionDesiredRenameHistory(f.db, f.target, allowance, [
      first,
      second,
    ]);
    expect(both.verifiedOrigins).toEqual([first.id, second.id]);
    expect(both.consumed.rows).toBeGreaterThan(one.consumed.rows);
    await expect(
      readMusicRenditionDesiredRenameHistory(
        f.db,
        f.target,
        { remainingRows: one.consumed.rows, remainingBytes: one.consumed.bytes },
        [first, second]
      )
    ).rejects.toMatchObject({ statusCode: 409 });
  });

  it.each(["rows", "bytes"] as const)(
    "honors the caller's remaining %s instead of allocating a fresh history allowance",
    async (part) => {
      await f.importFile();
      const allowance = {
        remainingRows: part === "rows" ? 0 : 500,
        remainingBytes: part === "bytes" ? 0 : 1_048_576,
      };
      await expect(
        inspectMusicRenditionDesiredRenameHistory(f.db, f.target, allowance)
      ).rejects.toMatchObject({ statusCode: 409 });
    }
  );

  it("reports no historical rename facts before a rendition import", async () => {
    const result = await read();
    expect(result).toMatchObject({ version: 1, renameCount: 0, settled: true, blockers: [] });
    expect(JSON.stringify(result)).not.toContain(f.directory);
  });

  it("validates the actual completed synthetic import through the canonical rendition chain", async () => {
    expect((await f.importFile()).status).toBe("imported");
    const result = await read();
    expect(result).toMatchObject({ renameCount: 0, settled: true, blockers: [] });
    expect(result.revision).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(result)).not.toContain(f.directory);
    expect(JSON.stringify(result)).not.toContain("source");
    expect(
      await withMusicRepresentationWrite(
        f.db,
        {
          albumId: f.target.albumIdentityId,
          editionId: f.target.editionId,
          representationId: f.target.representationId,
        },
        (trx) => inspectMusicRenditionDesiredRenameHistory(trx, f.target)
      )
    ).toEqual(result);
  });

  it("binds a historical origin to an actual V2 rendition import, never a legacy or foreign slot", async () => {
    expect((await f.importFile()).status).toBe("imported");
    const mapping = await f.db
      .selectFrom("music_representation_files")
      .select(["file_asset_id", "track_id"])
      .where("representation_id", "=", f.target.representationId)
      .executeTakeFirstOrThrow();
    const scope = {
      version: 2 as const,
      albumId: f.target.albumIdentityId,
      editionId: f.target.editionId,
      representationId: f.target.representationId,
      trackId: mapping.track_id,
    };
    const original = (await readMusicReceiptChain(f.db, mapping.file_asset_id, { scope }))!;
    const {
      version,
      importPlanId,
      importDigest,
      predecessorPlanId,
      predecessorDigest,
      chainDigest,
    } = original;
    const historicalOrigin = {
      reference: {
        version,
        importPlanId,
        importDigest,
        predecessorPlanId,
        predecessorDigest,
        chainDigest,
      },
      sourcePath: original.currentPath,
      receipt: original.receipt,
    };
    expect(
      await readMusicReceiptChain(f.db, mapping.file_asset_id, { scope, historicalOrigin })
    ).toEqual(original);
    await expect(
      readMusicReceiptChain(f.db, mapping.file_asset_id, {
        scope,
        historicalOrigin: {
          ...historicalOrigin,
          reference: { ...historicalOrigin.reference, version: 1 },
        },
      })
    ).rejects.toThrow(MusicRenameProofConflict);
    await expect(
      readMusicReceiptChain(f.db, mapping.file_asset_id, {
        scope: { ...scope, representationId: crypto.randomUUID() },
        historicalOrigin,
      })
    ).rejects.toThrow(MusicRenameProofConflict);
    await f.db
      .deleteFrom("music_representation_files")
      .where("representation_id", "=", f.target.representationId)
      .execute();
    await expect(
      readMusicReceiptChain(f.db, mapping.file_asset_id, { scope, historicalOrigin })
    ).rejects.toThrow(MusicRenameProofConflict);
  });

  it.each(["slot_key", "configuration_revision"] as const)(
    "bounds canonical rendition %s before legacy metadata hydration",
    async (column) => {
      expect((await f.importFile()).status).toBe("imported");
      await f.db
        .updateTable("music_representations")
        .set({ [column]: "x".repeat(1024) })
        .where("id", "=", f.target.representationId)
        .execute();
      let oversized = false;
      const guarded = f.db.withPlugin({
        transformQuery: ({ node }) => node,
        transformResult: async ({ result }) => {
          if (
            result.rows.some(
              (row) =>
                typeof row === "object" &&
                row !== null &&
                column in row &&
                typeof row[column] === "string" &&
                row[column].length > (column === "slot_key" ? 32 : 64)
            )
          )
            oversized = true;
          return result;
        },
      });
      try {
        await inspectMusicRenditionDesiredRenameHistory(guarded, f.target);
      } catch (error) {
        expect(error).toMatchObject({ statusCode: 409 });
      }
      expect(oversized).toBe(false);
    }
  );

  it("holds orphan rename operations attached to registered files and revises malformed facts", async () => {
    expect((await f.importFile()).status).toBe("imported");
    const file = await f.db
      .selectFrom("music_representation_files")
      .select(["track_id", "file_asset_id"])
      .where("representation_id", "=", f.target.representationId)
      .executeTakeFirstOrThrow();
    const anchor = await f.db
      .selectFrom("music_rendition_imports")
      .select("plan_id")
      .executeTakeFirstOrThrow();
    const plan = await f.db.selectFrom("import_plans").selectAll().executeTakeFirstOrThrow();
    const orphanPlanId = `rename-${crypto.randomUUID().replaceAll("-", "")}`;
    await f.db
      .insertInto("import_plans")
      .values({
        ...plan,
        id: orphanPlanId,
        plan: JSON.stringify({ ...JSON.parse(plan.plan), id: orphanPlanId }),
      })
      .execute();
    await f.db
      .deleteFrom("music_rendition_imports")
      .where("plan_id", "=", anchor.plan_id)
      .execute();
    const now = new Date().toISOString();
    await f.db
      .insertInto("rename_operations")
      .values({
        plan_id: orphanPlanId,
        resource_ref: `album:${f.target.albumIdentityId}`,
        file_asset_id: file.file_asset_id,
        active_file_asset_id: file.file_asset_id,
        payload: "malformed-one",
        status: "needs_review",
        actor_id: null,
        error: null,
        created_at: now,
        updated_at: now,
      })
      .execute();
    const first = await read();
    expect(first).toMatchObject({
      settled: false,
      blockers: ["orphan_rename_history_requires_review"],
    });
    expect(JSON.stringify(first)).not.toContain(file.file_asset_id);
    await f.db
      .updateTable("rename_operations")
      .set({ payload: "malformed-two", updated_at: new Date(Date.now() + 1000).toISOString() })
      .where("plan_id", "=", orphanPlanId)
      .execute();
    expect((await read()).revision).not.toBe(first.revision);
  });

  it("holds an unresolved anchor without exposing its private identifiers", async () => {
    expect((await f.importFile()).status).toBe("imported");
    const intent = await f.db
      .selectFrom("music_import_fulfillments")
      .select("plan_id")
      .executeTakeFirstOrThrow();
    await f.db
      .updateTable("music_import_fulfillments")
      .set({ file_asset_id: null })
      .where("edition_id", "=", f.target.editionId)
      .execute();
    const result = await read();
    expect(result).toMatchObject({ settled: false, blockers: ["rename_history_requires_review"] });
    expect(JSON.stringify(result)).not.toContain(intent.plan_id);
  });

  it("bounds retained journal payload bytes before the canonical reader hydrates them", async () => {
    expect((await f.importFile()).status).toBe("imported");
    await f.db
      .updateTable("import_plans")
      .set({ plan: "x".repeat(262145) })
      .execute();
    let hydrated = false;
    const guarded = f.db.withPlugin({
      transformQuery: ({ node }) => node,
      transformResult: async ({ result }) => {
        if (result.rows.some((row) => row && typeof row === "object" && "plan" in row))
          hydrated = true;
        return result;
      },
    });
    await expect(
      inspectMusicRenditionDesiredRenameHistory(guarded, f.target)
    ).rejects.toMatchObject({
      statusCode: 409,
    });
    expect(hydrated).toBe(false);
  });

  it("accepts a consistent owned SQLite transaction and refuses PostgreSQL RC borrowing", async () => {
    const transaction = f.db.transaction();
    const inspect = transaction.execute((trx) =>
      inspectMusicRenditionDesiredRenameHistory(trx, f.target)
    );
    if (name === "postgres") await expect(inspect).rejects.toMatchObject({ statusCode: 409 });
    else await expect(inspect).resolves.toMatchObject({ settled: true });
  });

  if (name === "sqlite")
    it("rejects unknown numeric storage before hydrating the anchor projection", async () => {
      expect((await f.importFile()).status).toBe("imported");
      await sql`update music_import_fulfillments set payload = cast(payload as blob)`.execute(f.db);
      let hydrated = false;
      const guarded = f.db.withPlugin({
        transformQuery: ({ node }) => node,
        transformResult: async ({ result }) => {
          if (result.rows.some((row) => row && typeof row === "object" && "payload" in row))
            hydrated = true;
          return result;
        },
      });
      await expect(
        inspectMusicRenditionDesiredRenameHistory(guarded, f.target)
      ).rejects.toMatchObject({
        statusCode: 409,
      });
      expect(hydrated).toBe(false);
    });
});
