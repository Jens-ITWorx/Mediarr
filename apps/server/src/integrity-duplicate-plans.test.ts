import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { MovieRepository, MovieRepresentationRepository } from "@mediarr/domain";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { mediaIntegritySourceSnapshot } from "@mediarr/storage";
import type * as StorageModule from "@mediarr/storage";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

const FINGERPRINT = "ab".repeat(32);

const revalidationRace = vi.hoisted(() => {
  let enabled = false;
  let calls = 0;
  let notifyFirstStarted: (() => void) | undefined;
  let releaseFirst: (() => void) | undefined;
  let firstStarted: Promise<void> | undefined;
  let firstRelease: Promise<void> | undefined;
  return {
    begin() {
      enabled = true;
      calls = 0;
      firstStarted = new Promise((resolve) => {
        notifyFirstStarted = resolve;
      });
      firstRelease = new Promise((resolve) => {
        releaseFirst = resolve;
      });
      return {
        firstStarted,
        release: () => releaseFirst?.(),
      };
    },
    async next() {
      const call = calls++;
      if (call === 0) {
        notifyFirstStarted?.();
        await firstRelease;
        return {
          status: "review-required" as const,
          readyForJournal: false,
          checkedAt: "2026-09-14T12:00:01.000Z",
          mismatches: [],
          explanation: ["fixture clean result"],
        };
      }
      return {
        status: "stale" as const,
        readyForJournal: false,
        checkedAt: "2026-09-14T12:00:02.000Z",
        mismatches: [{ assetId: "fixture", fields: ["source_quick_hash"] }],
        explanation: ["fixture drift result"],
      };
    },
    get enabled() {
      return enabled;
    },
    reset() {
      enabled = false;
      calls = 0;
      notifyFirstStarted = undefined;
      releaseFirst = undefined;
      firstStarted = undefined;
      firstRelease = undefined;
    },
  };
});

vi.mock("@mediarr/storage", async (importOriginal) => {
  const actual = await importOriginal<typeof StorageModule>();
  return {
    ...actual,
    revalidateDuplicateRepairPlan: async (
      ...args: Parameters<typeof actual.revalidateDuplicateRepairPlan>
    ) =>
      revalidationRace.enabled
        ? revalidationRace.next()
        : actual.revalidateDuplicateRepairPlan(...args),
  };
});

let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let library: string;
let cookie: string;

beforeEach(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-integrity-duplicates-"));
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
  revalidationRace.reset();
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
  return { assetId, file };
}

async function setDenyAll(on: boolean) {
  await dbCtx.handle.db
    .insertInto("app_settings")
    .values({ key: "runtime.denyAllSideEffects", value: on ? "1" : "0", updated_at: nowIso() })
    .onConflict((conflict) =>
      conflict.column("key").doUpdateSet({ value: on ? "1" : "0", updated_at: nowIso() })
    )
    .execute();
}

describe("review-only exact-audio duplicate evidence", () => {
  it("returns only root-relative evidence and survives the deny-all audit gate without media effects", async () => {
    const first = await seedCandidate("Album/first.mka", "same synthetic audio bytes");
    const second = await seedCandidate("Album/second.mka", "same synthetic audio bytes");
    const before = [readFileSync(first.file, "utf8"), readFileSync(second.file, "utf8")];

    const listed = await app.inject({
      method: "GET",
      url: "/api/v1/integrity/audio-duplicates",
      headers: { cookie },
    });
    expect(listed.statusCode, listed.body).toBe(200);
    const body = listed.json<{
      clusters: Array<{
        id: string;
        candidates: Array<{ assetId: string; rootId: string; relativePath: string }>;
      }>;
    }>();
    expect(body.clusters).toHaveLength(1);
    expect(body.clusters[0]!.candidates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          assetId: first.assetId,
          rootId: "library:movie",
          relativePath: "Album/first.mka",
        }),
        expect.objectContaining({
          assetId: second.assetId,
          rootId: "library:movie",
          relativePath: "Album/second.mka",
        }),
      ])
    );
    expect(listed.body).not.toContain(path.basename(tmp));
    expect(listed.body).not.toContain(FINGERPRINT);

    await setDenyAll(true);
    const created = await app.inject({
      method: "POST",
      url: "/api/v1/integrity/audio-duplicates/plans",
      headers: { cookie },
      payload: { clusterId: body.clusters[0]!.id, canonicalAssetId: first.assetId },
    });
    expect(created.statusCode, created.body).toBe(200);
    expect(created.json().status).toBe("review_required");
    expect(created.body).not.toContain(path.basename(tmp));
    expect(created.body).not.toContain(FINGERPRINT);
    const planId = created.json<{ id: string }>().id;

    const approved = await app.inject({
      method: "POST",
      url: `/api/v1/integrity/audio-duplicates/plans/${planId}/approve`,
      headers: { cookie },
      payload: {},
    });
    expect(approved.statusCode, approved.body).toBe(200);
    expect(approved.json().status).toBe("approved");
    const revalidated = await app.inject({
      method: "POST",
      url: `/api/v1/integrity/audio-duplicates/plans/${planId}/revalidate`,
      headers: { cookie },
      payload: {},
    });
    expect(revalidated.statusCode, revalidated.body).toBe(200);
    expect(revalidated.json().status).toBe("ready_for_journal");
    expect(revalidated.json().revalidation).toMatchObject({
      readyForJournal: true,
      mismatches: [],
    });
    const plans = await app.inject({
      method: "GET",
      url: "/api/v1/integrity/audio-duplicates/plans",
      headers: { cookie },
    });
    expect(plans.statusCode).toBe(200);
    expect(plans.json().plans).toEqual([
      expect.objectContaining({ id: planId, status: "ready_for_journal" }),
    ]);
    expect(plans.body).not.toContain(path.basename(tmp));
    expect(plans.body).not.toContain(FINGERPRINT);
    expect([readFileSync(first.file, "utf8"), readFileSync(second.file, "utf8")]).toEqual(before);
    expect(await dbCtx.handle.db.selectFrom("file_operations").select("id").execute()).toEqual([]);
  });

  it("fails closed on evidence drift and does not disclose the registered host path", async () => {
    const first = await seedCandidate("first.mka", "same synthetic audio bytes");
    const second = await seedCandidate("second.mka", "same synthetic audio bytes");
    const listed = await app.inject({
      method: "GET",
      url: "/api/v1/integrity/audio-duplicates",
      headers: { cookie },
    });
    const created = await app.inject({
      method: "POST",
      url: "/api/v1/integrity/audio-duplicates/plans",
      headers: { cookie },
      payload: { clusterId: listed.json().clusters[0].id, canonicalAssetId: first.assetId },
    });
    const planId = created.json<{ id: string }>().id;
    writeFileSync(second.file, "changed bytes invalidate every reviewed source snapshot");

    const approved = await app.inject({
      method: "POST",
      url: `/api/v1/integrity/audio-duplicates/plans/${planId}/approve`,
      headers: { cookie },
      payload: {},
    });
    expect(approved.statusCode).toBe(409);
    expect(approved.json().code).toBe("CONFLICT");
    expect(approved.body).not.toContain(path.basename(tmp));
    const stored = await dbCtx.handle.db
      .selectFrom("integrity_duplicate_plans")
      .select("status")
      .where("id", "=", planId)
      .executeTakeFirstOrThrow();
    expect(stored.status).toBe("stale");
  });

  it("keeps stale terminal when a delayed clean revalidation loses the durable state fence", async () => {
    const first = await seedCandidate("first.mka", "same synthetic audio bytes");
    await seedCandidate("second.mka", "same synthetic audio bytes");
    const listed = await app.inject({
      method: "GET",
      url: "/api/v1/integrity/audio-duplicates",
      headers: { cookie },
    });
    const created = await app.inject({
      method: "POST",
      url: "/api/v1/integrity/audio-duplicates/plans",
      headers: { cookie },
      payload: { clusterId: listed.json().clusters[0].id, canonicalAssetId: first.assetId },
    });
    const planId = created.json<{ id: string }>().id;

    const race = revalidationRace.begin();
    const delayedClean = app.inject({
      method: "POST",
      url: `/api/v1/integrity/audio-duplicates/plans/${planId}/revalidate`,
      headers: { cookie },
      payload: {},
    });
    await race.firstStarted;
    const stale = await app.inject({
      method: "POST",
      url: `/api/v1/integrity/audio-duplicates/plans/${planId}/revalidate`,
      headers: { cookie },
      payload: {},
    });
    expect(stale.statusCode, stale.body).toBe(200);
    expect(stale.json().status).toBe("stale");

    race.release();
    const delayed = await delayedClean;
    expect(delayed.statusCode, delayed.body).toBe(200);
    expect(delayed.json().status).toBe("stale");
    const stored = await dbCtx.handle.db
      .selectFrom("integrity_duplicate_plans")
      .select(["status", "reviewed_by"])
      .where("id", "=", planId)
      .executeTakeFirstOrThrow();
    expect(stored).toEqual({ status: "stale", reviewed_by: null });
  });

  it("rejects a delayed approval after a competing revalidation made the plan stale", async () => {
    const first = await seedCandidate("first.mka", "same synthetic audio bytes");
    await seedCandidate("second.mka", "same synthetic audio bytes");
    const listed = await app.inject({
      method: "GET",
      url: "/api/v1/integrity/audio-duplicates",
      headers: { cookie },
    });
    const created = await app.inject({
      method: "POST",
      url: "/api/v1/integrity/audio-duplicates/plans",
      headers: { cookie },
      payload: { clusterId: listed.json().clusters[0].id, canonicalAssetId: first.assetId },
    });
    const planId = created.json<{ id: string }>().id;

    const race = revalidationRace.begin();
    const delayedApproval = app.inject({
      method: "POST",
      url: `/api/v1/integrity/audio-duplicates/plans/${planId}/approve`,
      headers: { cookie },
      payload: {},
    });
    await race.firstStarted;
    const stale = await app.inject({
      method: "POST",
      url: `/api/v1/integrity/audio-duplicates/plans/${planId}/revalidate`,
      headers: { cookie },
      payload: {},
    });
    expect(stale.statusCode, stale.body).toBe(200);
    expect(stale.json().status).toBe("stale");

    race.release();
    const approval = await delayedApproval;
    expect(approval.statusCode).toBe(409);
    expect(approval.json().code).toBe("CONFLICT");
    const stored = await dbCtx.handle.db
      .selectFrom("integrity_duplicate_plans")
      .select(["status", "reviewed_by"])
      .where("id", "=", planId)
      .executeTakeFirstOrThrow();
    expect(stored).toEqual({ status: "stale", reviewed_by: null });
  });
});

describe("declared variants in exact-audio clusters", () => {
  it("preserves HD and UHD slots of one movie as intentional variants", async () => {
    const hd = await seedCandidate("Movie/hd.mkv", "same decoded master, hd bytes");
    const uhd = await seedCandidate("Movie/uhd.mkv", "same decoded master, uhd bytes");
    const db = dbCtx.handle.db;
    const movieId = await new MovieRepository(db).create({ title: "Variant Witness", year: 2021 });
    const edition = await db
      .selectFrom("movie_editions")
      .select("id")
      .where("movie_identity_id", "=", movieId)
      .executeTakeFirstOrThrow();
    const reps = new MovieRepresentationRepository(db);
    for (const [slotKey, asset] of [
      ["1080p", hd],
      ["2160p", uhd],
    ] as const) {
      const repId = await reps.ensureSlot({ editionId: edition.id, slotKey, monitored: true });
      await reps.attachFile(repId, asset.assetId);
    }

    const listed = await app.inject({
      method: "GET",
      url: "/api/v1/integrity/audio-duplicates",
      headers: { cookie },
    });
    const clusterId = listed.json<{ clusters: { id: string }[] }>().clusters[0]!.id;
    const created = await app.inject({
      method: "POST",
      url: "/api/v1/integrity/audio-duplicates/plans",
      headers: { cookie },
      payload: { clusterId, canonicalAssetId: hd.assetId },
    });
    expect(created.statusCode, created.body).toBe(200);
    const actions = created.json<{ actions: { assetId: string; kind: string }[] }>().actions;
    expect(actions.find((action) => action.assetId === uhd.assetId)?.kind).toBe("preserve-variant");

    const approved = await app.inject({
      method: "POST",
      url: `/api/v1/integrity/audio-duplicates/plans/${created.json().id}/approve`,
      headers: { cookie },
      payload: {},
    });
    expect(approved.statusCode, approved.body).toBe(200);
    const revalidated = await app.inject({
      method: "POST",
      url: `/api/v1/integrity/audio-duplicates/plans/${created.json().id}/revalidate`,
      headers: { cookie },
      payload: {},
    });
    expect(revalidated.json().revalidation).toMatchObject({ mismatches: [] });
  });
});
