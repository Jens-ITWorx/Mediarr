import { randomUUID } from "node:crypto";
import { nowIso, type Db } from "@mediarr/database";
import { FileAssetRepository } from "./files.js";

/** SQL membership fixture only, not import-journal or native-media acceptance. */
export async function insertRetainedMusicDiskArtifact(
  db: Db,
  input: {
    sourceFileAssetId: string;
    albumId: string;
    sizeBytes: number;
  }
) {
  const stamp = nowIso(),
    id = randomUUID();
  const inode = BigInt(`0x${id.replaceAll("-", "").slice(0, 12)}`).toString();
  const asset = await new FileAssetRepository(db).upsertByPath({
    path: `/fixture/retained-${id}.flac`,
    sizeBytes: input.sizeBytes,
    deviceId: "9",
    inode,
    linkCount: 1,
  });
  const copyPlanId = randomUUID(),
    placementPlanId = randomUUID();
  for (const planId of [copyPlanId, placementPlanId])
    await db
      .insertInto("import_plans")
      .values({
        id: planId,
        correlation_id: planId,
        plan: "{}",
        status: "completed",
        op_count: 0,
        error: null,
        created_at: stamp,
        updated_at: stamp,
        completed_at: stamp,
      })
      .execute();
  const derivationId = `flac-title-${id.replaceAll("-", "").repeat(2)}`;
  await db
    .insertInto("staged_derivations")
    .values({
      id: derivationId,
      kind: "flac_tags",
      resource_ref: `album:${input.albumId}`,
      request_key: derivationId,
      source_file_asset_id: input.sourceFileAssetId,
      active_source_file_asset_id: null,
      derived_file_asset_id: asset.id,
      copy_plan_id: copyPlanId,
      placement_plan_id: placementPlanId,
      stage_path: `${asset.path}.stage`,
      target_path: asset.path,
      placement_plan: "{}",
      intent: "{}",
      phase: "completed",
      revision: 7,
      sealed_evidence: "{}",
      placement_receipt: "{}",
      created_at: stamp,
      updated_at: stamp,
      completed_at: stamp,
    })
    .execute();
  const physicalId = randomUUID(),
    claimId = randomUUID();
  await db
    .insertInto("physical_files")
    .values({
      id: physicalId,
      device_id: "9",
      inode,
      size_bytes: input.sizeBytes,
      link_count: 1,
      sample_hash: null,
      first_seen_at: stamp,
      last_seen_at: stamp,
    })
    .execute();
  await db
    .insertInto("ownership_claims")
    .values({
      id: claimId,
      physical_file_id: physicalId,
      owner_kind: "library",
      owner_ref: asset.id,
      path: asset.path,
      active: 1,
      created_at: stamp,
      removed_at: null,
    })
    .execute();
  return { asset, derivationId, physicalId, claimId, copyPlanId, placementPlanId };
}
