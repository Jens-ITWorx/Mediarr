import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testDialects } from "@mediarr/database/testing";
import { createMusicDesiredFixture } from "../../test-fixtures/music-rendition-desired.js";
import { createCompletedMusicDesiredStage } from "../../test-fixtures/music-rendition-completed-stage.js";
import { inspectMusicRenditionDesiredPendingHistory } from "./musicRenditionDesiredPendingHistory.js";

describe.each(await testDialects())("Music completed desired history [$name]", ({ create }) => {
  let f: Awaited<ReturnType<typeof createMusicDesiredFixture>>;
  beforeEach(async () => {
    f = await createMusicDesiredFixture(create);
  });
  afterEach(async () => f?.cleanup());
  const read = () => inspectMusicRenditionDesiredPendingHistory(f.db, f.target);

  it("resolves only the historical completed hold and preserves files and the released namespace state", async () => {
    const stage = await createCompletedMusicDesiredStage(f);
    const files = await f.db.selectFrom("file_assets").selectAll().orderBy("id").execute();
    const holds = await f.db
      .selectFrom("staged_derivation_artifact_holds")
      .selectAll()
      .orderBy("role")
      .execute();
    const original = await readFile(stage.sourcePath);
    const derived = await readFile(stage.targetPath);
    const output = await read();
    expect(output).toMatchObject({
      settled: true,
      completeness: "partial",
      blockers: [],
      derivationCount: 1,
    });
    expect(output).not.toHaveProperty("canSave");
    expect(JSON.stringify(output)).not.toContain(f.directory);
    expect(await f.db.selectFrom("file_assets").selectAll().orderBy("id").execute()).toEqual(files);
    expect(
      await f.db
        .selectFrom("staged_derivation_artifact_holds")
        .selectAll()
        .orderBy("role")
        .execute()
    ).toEqual(holds);
    expect(holds).toHaveLength(0);
    expect(await readFile(stage.sourcePath)).toEqual(original);
    expect(await readFile(stage.targetPath)).toEqual(derived);
  });

  it.each([
    "origin",
    "source",
    "track",
    "containment",
    "review",
    "sealed",
    "metadata",
    "hold",
    "request-key",
    "claim",
    "derived-mapping",
  ] as const)("retains the completed hold after persisted %s changes", async (part) => {
    const stage = await createCompletedMusicDesiredStage(f);
    const before = await read();
    expect(before.settled).toBe(true);
    if (["origin", "track", "containment", "review"].includes(part)) {
      const intent = JSON.parse(stage.row.intent);
      if (part === "origin") intent.bindings.origin.receiptChain.chainDigest = "f".repeat(64);
      else if (part === "track") intent.bindings.request.trackId = randomUUID();
      else if (part === "containment") intent.bindings.containment[2].rootInode = "999";
      else intent.review.tags.title = "unrepresented revised review";
      await f.db
        .updateTable("staged_derivations")
        .set({ intent: JSON.stringify(intent) })
        .where("id", "=", stage.id)
        .execute();
    } else if (part === "source") {
      await f.db
        .updateTable("file_assets")
        .set({ inode: "999" })
        .where("id", "=", stage.sourceFileAssetId)
        .execute();
    } else if (part === "sealed") {
      const sealed = JSON.parse(stage.row.sealed_evidence!);
      sealed.proof.tagsDigest = "f".repeat(64);
      await f.db
        .updateTable("staged_derivations")
        .set({ sealed_evidence: JSON.stringify(sealed) })
        .where("id", "=", stage.id)
        .execute();
    } else if (part === "metadata") {
      const asset = await f.db
        .selectFrom("file_assets")
        .select("media_info")
        .where("id", "=", stage.derivedFileAssetId)
        .executeTakeFirstOrThrow();
      const info = JSON.parse(asset.media_info!);
      info.musicTitleCopy.originalFileId = randomUUID();
      await f.db
        .updateTable("file_assets")
        .set({ media_info: JSON.stringify(info) })
        .where("id", "=", stage.derivedFileAssetId)
        .execute();
    } else if (part === "hold") {
      await f.db
        .insertInto("staged_derivation_artifact_holds")
        .values({
          derivation_id: stage.id,
          role: "target",
          path: stage.targetPath,
          normalized_path: stage.targetPath.toLowerCase(),
          device_id: stage.placed.deviceId,
          inode: stage.placed.inode,
        })
        .execute();
    } else if (part === "request-key") {
      await f.db
        .updateTable("staged_derivations")
        .set({ request_key: "unrepresented request" })
        .where("id", "=", stage.id)
        .execute();
    } else if (part === "claim") {
      await f.db
        .updateTable("staged_derivations")
        .set({
          execution_job_id: randomUUID(),
          execution_owner: "retained",
          execution_token: randomUUID(),
          execution_generation: 1,
        })
        .where("id", "=", stage.id)
        .execute();
    } else {
      await f.db
        .updateTable("music_representation_files")
        .set({ file_asset_id: stage.derivedFileAssetId })
        .where("representation_id", "=", f.target.representationId)
        .execute();
    }
    const output = await read();
    expect(output.settled).toBe(false);
    expect(output.blockers).toContain("derivation_receipt_requires_review");
    expect(output.revision).not.toBe(before.revision);
  });
});
