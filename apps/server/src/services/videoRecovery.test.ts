import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { MovieRepository, MovieRepresentationRepository } from "@mediarr/domain";
import type { ImportCandidate, RegisteredRoot } from "@mediarr/workbench";
import { VideoRecoveryService } from "./videoRecovery.js";

let dbCtx: TestDbContext;
let tmp: string;
let rootPath: string;
let filePath: string;
let duneRepId: string;
let duneUhdRepId: string;
let duneEditionId: string;
let otherRepId: string;

const root: RegisteredRoot = {
  id: "movie-library",
  kind: "library",
  domain: "movie",
  path: "",
  writable: true,
};

function analyzedMovie(title: string, year: number): ImportCandidate {
  return {
    filePath,
    fileName: path.basename(filePath),
    ext: ".mkv",
    sizeBytes: 0,
    media: {
      container: "matroska",
      durationSeconds: 7200,
      bitrate: 10_000_000,
      video: {
        codec: "h264",
        width: 1920,
        height: 1080,
        bitDepth: 8,
        hdrFormats: [],
      },
      audio: [],
      subtitles: [],
      analyzedAt: new Date().toISOString(),
    },
    integrity: null,
    match: {
      domain: "movie",
      title,
      confidence: 0.9,
      evidence: [
        { signal: "media-truth", detail: "video 1080p", weight: 0.4 },
        { signal: "year", detail: String(year), weight: 0.3 },
        { signal: "duration", detail: "120min", weight: 0.2 },
      ],
      fields: { year, representation: "1080p" },
    },
    alternatives: [],
    status: "matched",
    confidence: 0.9,
    reason: null,
    ownership: null,
    importStrategy: "move",
    destinationPreview: null,
    representationTarget: null,
  };
}

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-video-recovery-"));
  rootPath = path.join(tmp, "movies");
  mkdirSync(rootPath, { recursive: true });
  root.path = rootPath;
  filePath = path.join(rootPath, "Dune.2021.1080p.BluRay.mkv");
  writeFileSync(filePath, Buffer.from("immutable-video-bytes"));

  dbCtx = await createSqliteTestDb();
  const db = dbCtx.handle.db;
  const movies = new MovieRepository(db);
  const reps = new MovieRepresentationRepository(db);

  const duneId = await movies.create({ title: "Dune", year: 2021 });
  const duneEdition = await db
    .selectFrom("movie_editions")
    .select("id")
    .where("movie_identity_id", "=", duneId)
    .where("is_default", "=", 1)
    .executeTakeFirstOrThrow();
  duneEditionId = duneEdition.id;
  duneRepId = await reps.ensureSlot({
    editionId: duneEdition.id,
    slotKey: "1080p",
    monitored: true,
  });
  duneUhdRepId = await reps.ensureSlot({
    editionId: duneEdition.id,
    slotKey: "2160p",
    monitored: true,
  });

  const otherId = await movies.create({ title: "Arrival", year: 2016 });
  const otherEdition = await db
    .selectFrom("movie_editions")
    .select("id")
    .where("movie_identity_id", "=", otherId)
    .where("is_default", "=", 1)
    .executeTakeFirstOrThrow();
  otherRepId = await reps.ensureSlot({
    editionId: otherEdition.id,
    slotKey: "1080p",
    monitored: true,
  });
});

afterAll(async () => {
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

function service() {
  return new VideoRecoveryService(
    dbCtx.handle.db,
    () => [root],
    async (paths) => {
      expect(paths).toEqual([filePath]);
      return [analyzedMovie("Dune", 2021)];
    }
  );
}

describe("video Restore/Rebuild", () => {
  it("scans a registered video root without adopting anything", async () => {
    const result = await service().scan(root.id, null, 10);
    expect(result.root).toMatchObject({ id: root.id, domain: "movie" });
    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0]).toMatchObject({
      relativePath: "Dune.2021.1080p.BluRay.mkv",
      status: "available",
      title: "Dune",
      confidence: 0.9,
    });
    expect(await dbCtx.handle.db.selectFrom("file_assets").select("id").execute()).toEqual([]);
  });

  it("refuses identity and representation-slot mismatches before creating inventory", async () => {
    const recovery = service();
    const scan = await recovery.scan(root.id, null, 10);
    const candidate = scan.candidates[0]!;
    const targets = await recovery.targets("movie", "");
    expect(targets.find((target) => target.id === duneRepId)?.available).toBe(true);
    expect(targets.find((target) => target.id === duneUhdRepId)?.available).toBe(true);
    expect(targets.find((target) => target.id === otherRepId)?.available).toBe(true);

    await expect(
      recovery.bind({
        rootId: root.id,
        relativePath: candidate.relativePath,
        candidateId: candidate.id,
        targetId: otherRepId,
      })
    ).rejects.toThrow("title does not match");
    await expect(
      recovery.bind({
        rootId: root.id,
        relativePath: candidate.relativePath,
        candidateId: candidate.id,
        targetId: duneUhdRepId,
      })
    ).rejects.toThrow("quality does not match");
    expect(await dbCtx.handle.db.selectFrom("file_assets").select("id").execute()).toEqual([]);
  });

  it("fails closed when same-path inventory points to a different physical file", async () => {
    const recovery = service();
    const candidate = (await recovery.scan(root.id, null, 10)).candidates[0]!;
    const staleAssetId = "stale-same-path-video-asset";
    const now = nowIso();
    const bytesBefore = readFileSync(filePath);

    await dbCtx.handle.db
      .insertInto("file_assets")
      .values({
        id: staleAssetId,
        path: filePath,
        size_bytes: 1,
        mtime: "2000-01-01T00:00:00.000Z",
        media_info: null,
        discovered_at: now,
        verified_at: now,
        missing_since: null,
        created_at: now,
        updated_at: now,
        device_id: "stale-device",
        inode: "stale-inode",
        link_count: 1,
        quick_hash: null,
        import_quality: "WEB-DL-1080p",
        post_processing_until: null,
      })
      .execute();
    await dbCtx.handle.db
      .insertInto("movie_representation_files")
      .values({ representation_id: duneRepId, file_asset_id: staleAssetId })
      .execute();
    await dbCtx.handle.db
      .insertInto("movie_edition_files")
      .values({ edition_id: duneEditionId, file_asset_id: staleAssetId })
      .execute();

    try {
      await expect(
        recovery.bind({
          rootId: root.id,
          relativePath: candidate.relativePath,
          candidateId: candidate.id,
          targetId: duneRepId,
        })
      ).rejects.toThrow("inventory evidence does not match");
      expect(readFileSync(filePath)).toEqual(bytesBefore);
    } finally {
      await dbCtx.handle.db
        .deleteFrom("movie_representation_files")
        .where("file_asset_id", "=", staleAssetId)
        .execute();
      await dbCtx.handle.db
        .deleteFrom("movie_edition_files")
        .where("file_asset_id", "=", staleAssetId)
        .execute();
      await dbCtx.handle.db.deleteFrom("file_assets").where("id", "=", staleAssetId).execute();
    }
  });

  it("binds exact current evidence without touching media bytes and retries idempotently", async () => {
    const recovery = service();
    const scan = await recovery.scan(root.id, null, 10);
    const candidate = scan.candidates[0]!;
    const bytesBefore = readFileSync(filePath);

    const result = await recovery.bind({
      rootId: root.id,
      relativePath: candidate.relativePath,
      candidateId: candidate.id,
      targetId: duneRepId,
      actorId: "test-admin",
      correlationId: "video-recovery-test",
    });
    expect(result).toMatchObject({
      status: "bound",
      domain: "movie",
      targetId: duneRepId,
      mediaBytesMutated: false,
    });
    expect(readFileSync(filePath)).toEqual(bytesBefore);

    const retry = await recovery.bind({
      rootId: root.id,
      relativePath: candidate.relativePath,
      candidateId: candidate.id,
      targetId: duneRepId,
      actorId: "test-admin",
      correlationId: "video-recovery-retry",
    });
    expect(retry).toMatchObject({
      status: "already-bound",
      targetId: duneRepId,
      fileAssetId: result.fileAssetId,
      mediaBytesMutated: false,
    });
    expect(readFileSync(filePath)).toEqual(bytesBefore);

    const repFiles = await dbCtx.handle.db
      .selectFrom("movie_representation_files")
      .select("file_asset_id")
      .where("representation_id", "=", duneRepId)
      .execute();
    expect(repFiles).toHaveLength(1);
    const asset = await dbCtx.handle.db
      .selectFrom("file_assets")
      .selectAll()
      .where("id", "=", repFiles[0]!.file_asset_id)
      .executeTakeFirstOrThrow();
    expect(asset.path).toBe(filePath);
    expect(asset.device_id).toBeTruthy();
    expect(asset.inode).toBeTruthy();

    const owners = await dbCtx.handle.db
      .selectFrom("ownership_claims")
      .select(["owner_kind", "owner_ref", "active"])
      .where("owner_kind", "=", "library")
      .where("owner_ref", "=", asset.id)
      .execute();
    expect(owners.some((owner) => owner.active === 1)).toBe(true);
    expect(await dbCtx.handle.db.selectFrom("file_assets").select("id").execute()).toHaveLength(1);
  });
});
