import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { mediaIntegritySourceSnapshot, type MusicDedupPlan } from "@mediarr/storage";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

const FINGERPRINT = "cd".repeat(32);

let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let library: string;
let cookie: string;

beforeEach(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-integrity-remediation-"));
  library = path.join(tmp, "library");
  mkdirSync(library);
  dbCtx = await createSqliteTestDb();
  runtime = createRuntime(dbCtx.handle.db, {
    dataDir: tmp,
    libraryRoots: { movie: library, series: library },
  });
  app = await buildApp({
    config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: tmp, MEDIARR_LOG_LEVEL: "error" }),
    dbHandle: dbCtx.handle,
    runtime,
    webDistDir: path.join(tmp, "no-dist"),
  });
  await app.ready();
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "correct-horse-battery" },
  });
  cookie = `mediarr_session=${setup.cookies.find((entry) => entry.name === "mediarr_session")!.value}`;
});

afterEach(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

async function seedCandidate(fileName: string, contents: string) {
  const file = path.join(library, fileName);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, contents);
  const source = await mediaIntegritySourceSnapshot(file);
  const now = nowIso();
  const assetId = randomUUID();
  const physicalFileId = randomUUID();
  await dbCtx.handle.db
    .insertInto("file_assets")
    .values({
      id: assetId,
      path: file,
      size_bytes: source.sizeBytes,
      mtime: source.mtime,
      media_info: JSON.stringify({
        container: "matroska",
        durationSeconds: 120,
        audio: [{ codec: "flac", channels: 2, language: "en" }],
        integrity: {
          schemaVersion: 1,
          contractVersion: "media-integrity-v1",
          capturedAt: now,
          source,
          tool: { name: "ffmpeg", status: "available", version: "fixture" },
          evidence: {
            status: "healthy",
            corruptionChecked: true,
            diagnostics: [],
            audioFingerprint: {
              status: "available",
              algorithm: "pcm-s16le-mono-16000-sha256",
              value: FINGERPRINT,
              diagnostics: [],
            },
            checkedAt: now,
          },
        },
      }),
      discovered_at: now,
      verified_at: now,
      missing_since: null,
      created_at: now,
      updated_at: now,
      device_id: source.deviceId,
      inode: source.inode,
      link_count: source.linkCount,
      quick_hash: source.quickHash,
      import_quality: null,
      post_processing_until: null,
    })
    .execute();
  await dbCtx.handle.db
    .insertInto("physical_files")
    .values({
      id: physicalFileId,
      device_id: source.deviceId,
      inode: source.inode,
      size_bytes: source.sizeBytes,
      link_count: source.linkCount,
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
      owner_ref: assetId,
      path: file,
      active: 1,
      created_at: now,
      removed_at: null,
    })
    .execute();
  return { assetId, physicalFileId, file };
}

async function reviewedPlan(canonicalAssetId: string) {
  const listed = await app.inject({
    method: "GET",
    url: "/api/v1/integrity/audio-duplicates",
    headers: { cookie },
  });
  expect(listed.statusCode, listed.body).toBe(200);
  const clusterId = listed.json<{ clusters: Array<{ id: string }> }>().clusters[0]!.id;
  const created = await app.inject({
    method: "POST",
    url: "/api/v1/integrity/audio-duplicates/plans",
    headers: { cookie },
    payload: { clusterId, canonicalAssetId },
  });
  expect(created.statusCode, created.body).toBe(200);
  const id = created.json<{ id: string }>().id;
  const approved = await app.inject({
    method: "POST",
    url: `/api/v1/integrity/audio-duplicates/plans/${id}/approve`,
    headers: { cookie },
    payload: {},
  });
  expect(approved.statusCode, approved.body).toBe(200);
  const revalidated = await app.inject({
    method: "POST",
    url: `/api/v1/integrity/audio-duplicates/plans/${id}/revalidate`,
    headers: { cookie },
    payload: {},
  });
  expect(revalidated.statusCode, revalidated.body).toBe(200);
  expect(revalidated.json().status).toBe("ready_for_journal");
  return id;
}

async function setObserve(enabled: boolean) {
  const now = nowIso();
  await dbCtx.handle.db
    .insertInto("app_settings")
    .values({
      key: "runtime.denyAllSideEffects",
      value: enabled ? "1" : "0",
      updated_at: now,
    })
    .onConflict((conflict) =>
      conflict.column("key").doUpdateSet({ value: enabled ? "1" : "0", updated_at: now })
    )
    .execute();
}

describe("journaled exact-byte duplicate remediation", () => {
  it("refuses decoded-audio matches whose files are not byte-identical", async () => {
    const canonical = await seedCandidate("Movie/canonical.mka", "container bytes A");
    const duplicate = await seedCandidate("Movie/duplicate.mka", "container bytes B");
    const parentPlanId = await reviewedPlan(canonical.assetId);

    const prepared = await app.inject({
      method: "POST",
      url: `/api/v1/integrity/audio-duplicates/plans/${parentPlanId}/remediations`,
      headers: { cookie },
      payload: { duplicateAssetId: duplicate.assetId },
    });
    expect(prepared.statusCode).toBe(409);
    expect(prepared.json().message).toContain("not byte-identical");
    expect(readFileSync(canonical.file, "utf8")).toBe("container bytes A");
    expect(readFileSync(duplicate.file, "utf8")).toBe("container bytes B");
    expect(await dbCtx.handle.db.selectFrom("file_operations").select("id").execute()).toEqual([]);
  });

  it("allows byte-exact planning in Observe but centrally denies execution", async () => {
    const bytes = "observe-safe exact bytes";
    const canonical = await seedCandidate("Movie/canonical.mka", bytes);
    const duplicate = await seedCandidate("Movie/duplicate.mka", bytes);
    const canonicalInode = statSync(canonical.file, { bigint: true }).ino;
    const duplicateInode = statSync(duplicate.file, { bigint: true }).ino;
    const parentPlanId = await reviewedPlan(canonical.assetId);
    await setObserve(true);

    const prepared = await app.inject({
      method: "POST",
      url: `/api/v1/integrity/audio-duplicates/plans/${parentPlanId}/remediations`,
      headers: { cookie },
      payload: { duplicateAssetId: duplicate.assetId },
    });
    expect(prepared.statusCode, prepared.body).toBe(200);
    const remediation = prepared.json<{ id: string; revision: string; phase: string }>();
    expect(remediation.phase).toBe("planned");
    expect(statSync(canonical.file, { bigint: true }).ino).toBe(canonicalInode);
    expect(statSync(duplicate.file, { bigint: true }).ino).toBe(duplicateInode);

    const executed = await app.inject({
      method: "POST",
      url: `/api/v1/integrity/audio-duplicates/plans/${parentPlanId}/remediations/${remediation.id}/execute`,
      headers: { cookie },
      payload: { revision: remediation.revision },
    });
    expect(executed.statusCode).toBe(503);
    expect(executed.json().code).toBe("EFFECT_DENIED");
    expect(statSync(canonical.file, { bigint: true }).ino).toBe(canonicalInode);
    expect(statSync(duplicate.file, { bigint: true }).ino).toBe(duplicateInode);
    expect(readFileSync(duplicate.file, "utf8")).toBe(bytes);
  });

  it("places a byte-identical alias through the journal and only claims savings after finalization", async () => {
    const bytes = "exact same complete file bytes";
    const canonical = await seedCandidate("Movie/canonical.mka", bytes);
    const duplicate = await seedCandidate("Movie/duplicate.mka", bytes);
    const originalDuplicateInode = statSync(duplicate.file, { bigint: true }).ino;
    const parentPlanId = await reviewedPlan(canonical.assetId);

    const prepared = await app.inject({
      method: "POST",
      url: `/api/v1/integrity/audio-duplicates/plans/${parentPlanId}/remediations`,
      headers: { cookie },
      payload: { duplicateAssetId: duplicate.assetId },
    });
    expect(prepared.statusCode, prepared.body).toBe(200);
    const remediation = prepared.json<{
      id: string;
      revision: string;
      phase: string;
      retainedBytes: number;
      reclaimedBytes: number;
    }>();
    expect(remediation.phase).toBe("planned");
    expect(remediation.retainedBytes).toBe(0);
    expect(remediation.reclaimedBytes).toBe(0);
    expect(prepared.body).not.toContain(tmp);

    const executed = await app.inject({
      method: "POST",
      url: `/api/v1/integrity/audio-duplicates/plans/${parentPlanId}/remediations/${remediation.id}/execute`,
      headers: { cookie },
      payload: { revision: remediation.revision },
    });
    expect(executed.statusCode, executed.body).toBe(200);
    expect(executed.json().phase).toBe("placed_backup_retained");
    expect(executed.json().retainedBytes).toBe(Buffer.byteLength(bytes));
    expect(executed.json().reclaimedBytes).toBe(0);
    expect(readFileSync(canonical.file, "utf8")).toBe(bytes);
    expect(readFileSync(duplicate.file, "utf8")).toBe(bytes);
    const canonicalStat = statSync(canonical.file, { bigint: true });
    const duplicateStat = statSync(duplicate.file, { bigint: true });
    expect(duplicateStat.ino).toBe(canonicalStat.ino);
    expect(duplicateStat.ino).not.toBe(originalDuplicateInode);

    const stored = await dbCtx.handle.db
      .selectFrom("import_plans")
      .select("plan")
      .where("id", "=", remediation.id)
      .executeTakeFirstOrThrow();
    const internal = JSON.parse(stored.plan) as MusicDedupPlan;
    expect(statSync(internal.backupPath, { bigint: true }).ino).toBe(originalDuplicateInode);

    const duplicateClaims = await dbCtx.handle.db
      .selectFrom("ownership_claims")
      .innerJoin("physical_files", "physical_files.id", "ownership_claims.physical_file_id")
      .select(["physical_files.inode as inode", "ownership_claims.active as active"])
      .where("ownership_claims.owner_kind", "=", "library")
      .where("ownership_claims.owner_ref", "=", duplicate.assetId)
      .execute();
    expect(
      duplicateClaims.some((claim) => claim.active === 1 && claim.inode === String(canonicalStat.ino))
    ).toBe(true);
    expect(
      duplicateClaims.some((claim) => claim.active === 1 && claim.inode === String(originalDuplicateInode))
    ).toBe(false);

    const finalized = await app.inject({
      method: "POST",
      url: `/api/v1/integrity/audio-duplicates/plans/${parentPlanId}/remediations/${remediation.id}/finalize`,
      headers: { cookie },
      payload: { revision: remediation.revision },
    });
    expect(finalized.statusCode, finalized.body).toBe(200);
    expect(finalized.json().phase).toBe("finalized");
    expect(finalized.json().retainedBytes).toBe(0);
    expect(finalized.json().reclaimedBytes).toBe(Buffer.byteLength(bytes));
    expect(() => statSync(internal.backupPath)).toThrow();
  });

  it("fails closed when the duplicate has another active ownership claim", async () => {
    const bytes = "same bytes with ambiguous ownership";
    const canonical = await seedCandidate("Movie/canonical.mka", bytes);
    const duplicate = await seedCandidate("Movie/duplicate.mka", bytes);
    const parentPlanId = await reviewedPlan(canonical.assetId);
    await dbCtx.handle.db
      .insertInto("ownership_claims")
      .values({
        id: randomUUID(),
        physical_file_id: duplicate.physicalFileId,
        owner_kind: "torrent",
        owner_ref: "fixture:torrent",
        path: duplicate.file,
        active: 1,
        created_at: nowIso(),
        removed_at: null,
      })
      .execute();

    const prepared = await app.inject({
      method: "POST",
      url: `/api/v1/integrity/audio-duplicates/plans/${parentPlanId}/remediations`,
      headers: { cookie },
      payload: { duplicateAssetId: duplicate.assetId },
    });
    expect(prepared.statusCode).toBe(409);
    expect(readFileSync(duplicate.file, "utf8")).toBe(bytes);
    expect(await dbCtx.handle.db.selectFrom("file_operations").select("id").execute()).toEqual([]);
  });
});
