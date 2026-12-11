import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testDialects } from "@mediarr/database/testing";
import type { Db } from "@mediarr/database";
import { withMusicRepresentationWrite } from "@mediarr/domain";
import { OwnershipGraph } from "@mediarr/storage";
import { createMusicDesiredFixture } from "../../test-fixtures/music-rendition-desired.js";
import { createCompletedMusicDesiredStage } from "../../test-fixtures/music-rendition-completed-stage.js";
import { inspectMusicRenditionDesiredStagedHistory } from "./musicRenditionDesiredStagedHistory.js";
import {
  inspectMusicRenditionDesiredDerivedRegistration,
  type DerivedRegistrationRequest,
} from "./musicRenditionDesiredDerivedRegistration.js";

describe.each(await testDialects())("Music derived registration [$name]", ({ create, name }) => {
  let f: Awaited<ReturnType<typeof createMusicDesiredFixture>>;
  beforeEach(async () => {
    f = await createMusicDesiredFixture(create);
  });
  afterEach(async () => f?.cleanup());
  const allowance = { remainingRows: 500, remainingBytes: 1_048_576 };
  const setup = async () => {
    const stage = await createCompletedMusicDesiredStage(f);
    const structural = await inspectMusicRenditionDesiredStagedHistory(f.db, f.target, allowance);
    const witness = structural.witnesses.find((item) => item.derivationId === stage.id);
    if (witness?.kind !== "completed")
      throw new Error("Fixture lacks canonical completed journals");
    const request: DerivedRegistrationRequest = {
      derivationId: stage.id,
      sourceFileAssetId: stage.sourceFileAssetId,
      derivedFileAssetId: stage.derivedFileAssetId,
      targetPath: stage.targetPath,
      receipt: witness.proof.placed,
      bindings: stage.bindings,
      review: stage.review,
      sealedProof: JSON.parse(stage.row.sealed_evidence!).proof,
    };
    return { stage, request };
  };
  const read = (request: DerivedRegistrationRequest, db: Db = f.db, budget = allowance) =>
    inspectMusicRenditionDesiredDerivedRegistration(db, f.target, [request], budget);

  it.each(["derivationId", "derivedFileAssetId"] as const)(
    "holds a valid request sharing %s with a malformed twin missing required origin",
    async (identifier) => {
      const { stage, request } = await setup();
      const before = await read(request);
      expect(before.verifiedDerivations).toEqual([stage.id]);
      const twin = structuredClone(request);
      Reflect.deleteProperty(twin.bindings, "origin");
      if (identifier === "derivationId") twin.derivedFileAssetId = randomUUID();
      else twin.derivationId = `flac-title-${"f".repeat(64)}`;
      const result = await inspectMusicRenditionDesiredDerivedRegistration(
        f.db,
        f.target,
        [request, twin],
        allowance
      );
      expect(result.verifiedDerivations).toEqual([]);
      expect(result.revision).not.toBe(before.revision);
    }
  );

  it("verifies an actual registered copy without changing inventory, holds or either file", async () => {
    const { stage, request } = await setup();
    const files = await f.db.selectFrom("file_assets").selectAll().orderBy("id").execute();
    const holds = await f.db.selectFrom("staged_derivation_artifact_holds").selectAll().execute();
    const original = await readFile(stage.sourcePath),
      derived = await readFile(stage.targetPath);
    const result = await read(request);
    expect(result.verifiedDerivations).toEqual([stage.id]);
    expect(result.consumed.rows).toBeGreaterThan(0);
    expect(result).not.toHaveProperty("canSave");
    expect(JSON.stringify(result)).not.toContain(f.directory);
    expect(await f.db.selectFrom("file_assets").selectAll().orderBy("id").execute()).toEqual(files);
    expect(await f.db.selectFrom("staged_derivation_artifact_holds").selectAll().execute()).toEqual(
      holds
    );
    expect(await readFile(stage.sourcePath)).toEqual(original);
    expect(await readFile(stage.targetPath)).toEqual(derived);
  });

  it.each([
    "path",
    "inode",
    "size",
    "links",
    "missing",
    "processing",
    "origin",
    "original-id",
    "original-hash",
    "derived-hash",
    "codec",
    "tags",
    "inspection-source",
    "legacy",
  ] as const)("holds changed persisted %s and revises the private witness", async (part) => {
    const { stage, request } = await setup();
    const before = await read(request);
    const asset = await f.db
      .selectFrom("file_assets")
      .selectAll()
      .where("id", "=", stage.derivedFileAssetId)
      .executeTakeFirstOrThrow();
    if (part === "path")
      await f.db
        .updateTable("file_assets")
        .set({ path: `${asset.path}.other` })
        .where("id", "=", asset.id)
        .execute();
    else if (part === "inode")
      await f.db
        .updateTable("file_assets")
        .set({ inode: "999" })
        .where("id", "=", asset.id)
        .execute();
    else if (part === "size")
      await f.db
        .updateTable("file_assets")
        .set({ size_bytes: asset.size_bytes + 1 })
        .where("id", "=", asset.id)
        .execute();
    else if (part === "links")
      await f.db
        .updateTable("file_assets")
        .set({ link_count: 2 })
        .where("id", "=", asset.id)
        .execute();
    else if (part === "missing")
      await f.db
        .updateTable("file_assets")
        .set({ missing_since: new Date().toISOString() })
        .where("id", "=", asset.id)
        .execute();
    else if (part === "processing")
      await f.db
        .updateTable("file_assets")
        .set({ post_processing_until: new Date(Date.now() + 60_000).toISOString() })
        .where("id", "=", asset.id)
        .execute();
    else {
      const info = JSON.parse(asset.media_info!);
      if (part === "origin") info.musicTitleCopy.origin.receiptChain.chainDigest = "f".repeat(64);
      else if (part === "original-id") info.musicTitleCopy.originalFileId = randomUUID();
      else if (part === "original-hash") info.musicTitleCopy.originalSha256 = "f".repeat(64);
      else if (part === "derived-hash") info.musicTitleCopy.derivedSha256 = "f".repeat(64);
      else if (part === "codec") info.musicAudioInspection.technical.codec = "mp3";
      else if (part === "tags") info.musicAudioInspection.tags.title = "changed title";
      else if (part === "inspection-source")
        info.musicAudioInspectionSource.sha256 = "f".repeat(64);
      else {
        info.musicTitleCopy.version = 1;
        delete info.musicTitleCopy.kind;
        delete info.musicTitleCopy.representationId;
        delete info.musicTitleCopy.origin;
      }
      await f.db
        .updateTable("file_assets")
        .set({ media_info: JSON.stringify(info) })
        .where("id", "=", asset.id)
        .execute();
    }
    const after = await read(request);
    expect(after.verifiedDerivations).toEqual([]);
    expect(after.revision).not.toBe(before.revision);
  });

  it("holds a copy that has gained a canonical consumer instead of inventing a domain exclusion", async () => {
    const { stage, request } = await setup();
    await f.db
      .updateTable("music_representation_files")
      .set({ file_asset_id: stage.derivedFileAssetId })
      .where("representation_id", "=", f.target.representationId)
      .execute();
    expect((await read(request)).verifiedDerivations).toEqual([]);
  });
  it("holds a second physical owner and a registered alias", async () => {
    const { stage, request } = await setup();
    await new OwnershipGraph(f.db).observeFile(stage.targetPath, {
      ownerKind: "torrent",
      ownerRef: "fixture-other-owner",
    });
    expect((await read(request)).verifiedDerivations).toEqual([]);
    const asset = await f.db
      .selectFrom("file_assets")
      .selectAll()
      .where("id", "=", stage.derivedFileAssetId)
      .executeTakeFirstOrThrow();
    await f.db
      .insertInto("file_assets")
      .values({ ...asset, id: randomUUID(), path: `${asset.path}.alias` })
      .execute();
    expect((await read(request)).verifiedDerivations).toEqual([]);
  });
  it("does not infer an absent ownership receipt from a completed label", async () => {
    const { stage, request } = await setup();
    await f.db
      .deleteFrom("ownership_claims")
      .where("owner_ref", "=", stage.derivedFileAssetId)
      .execute();
    expect((await read(request)).verifiedDerivations).toEqual([]);
  });
  it("bounds metadata before its raw projection", async () => {
    const { stage, request } = await setup();
    await f.db
      .updateTable("file_assets")
      .set({ media_info: "x".repeat(262145) })
      .where("id", "=", stage.derivedFileAssetId)
      .execute();
    let hydrated = false;
    const guarded = f.db.withPlugin({
      transformQuery: ({ node }) => node,
      transformResult: async ({ result }) => {
        if (result.rows.some((row) => row && typeof row === "object" && "media_info" in row))
          hydrated = true;
        return result;
      },
    });
    await expect(read(request, guarded)).rejects.toMatchObject({ statusCode: 409 });
    expect(hydrated).toBe(false);
  });
  it("holds a schema-valid 32-digit inspection mtime without throwing and revises its witness", async () => {
    const { stage, request } = await setup();
    const before = await read(request);
    const asset = await f.db
      .selectFrom("file_assets")
      .select("media_info")
      .where("id", "=", stage.derivedFileAssetId)
      .executeTakeFirstOrThrow();
    const info = JSON.parse(asset.media_info!);
    info.musicAudioInspectionSource.mtimeNs = "9".repeat(32);
    await f.db
      .updateTable("file_assets")
      .set({ media_info: JSON.stringify(info) })
      .where("id", "=", stage.derivedFileAssetId)
      .execute();
    const after = await read(request);
    expect(after.verifiedDerivations).toEqual([]);
    expect(after.revision).not.toBe(before.revision);
  });
  it("honors exact aggregate budgets and refuses a reset byte or row allowance", async () => {
    const { request } = await setup();
    const before = await read(request);
    expect(
      await read(request, f.db, {
        remainingRows: before.consumed.rows,
        remainingBytes: before.consumed.bytes,
      })
    ).toEqual(before);
    await expect(
      read(request, f.db, {
        remainingRows: before.consumed.rows - 1,
        remainingBytes: before.consumed.bytes,
      })
    ).rejects.toMatchObject({ statusCode: 409 });
    await expect(
      read(request, f.db, {
        remainingRows: before.consumed.rows,
        remainingBytes: before.consumed.bytes - 1,
      })
    ).rejects.toMatchObject({ statusCode: 409 });
  });
  it("uses a stable request snapshot during metadata awaits", async () => {
    const { request } = await setup();
    const before = await read(structuredClone(request));
    let changed = false;
    const guarded = f.db.withPlugin({
      transformQuery: ({ node }) => node,
      transformResult: async ({ result }) => {
        if (
          !changed &&
          result.rows.some((row) => row && typeof row === "object" && "media_info" in row)
        ) {
          changed = true;
          request.receipt.sha256 = "f".repeat(64);
          request.targetPath += ".other";
        }
        return result;
      },
    });
    expect(await read(request, guarded)).toEqual(before);
    expect(changed).toBe(true);
  });
  it("rejects an unadmitted RC transaction but preserves exact Music admission", async () => {
    const { request } = await setup();
    if (name === "postgres")
      await expect(
        f.db
          .transaction()
          .setIsolationLevel("read committed")
          .execute((trx) => read(request, trx))
      ).rejects.toMatchObject({ statusCode: 409 });
    const before = await read(request);
    expect(
      await withMusicRepresentationWrite(
        f.db,
        {
          albumId: f.target.albumIdentityId,
          editionId: f.target.editionId,
          representationId: f.target.representationId,
        },
        (trx) => read(request, trx)
      )
    ).toEqual(before);
  });
});
