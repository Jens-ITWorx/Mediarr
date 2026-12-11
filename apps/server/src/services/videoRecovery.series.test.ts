import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { EpisodeRepresentationRepository, SeriesRepository } from "@mediarr/domain";
import type { ImportCandidate, RegisteredRoot } from "@mediarr/workbench";
import { VideoRecoveryService } from "./videoRecovery.js";

let dbCtx: TestDbContext;
let tmp: string;
let filePath: string;
let episodeId: string;
let hdRepId: string;
let uhdRepId: string;
let multiFilePath: string;
let multiEpisodeIds: string[];
let multiHdRepIds: string[];

const root: RegisteredRoot = {
  id: "series-library",
  kind: "library",
  domain: "series",
  path: "",
  writable: true,
};

const multiRoot: RegisteredRoot = {
  id: "series-multi-library",
  kind: "library",
  domain: "series",
  path: "",
  writable: true,
};

function analyzedEpisode(
  episodes: number[] = [1],
  analyzedFile = filePath,
  title = "Severance"
): ImportCandidate {
  return {
    filePath: analyzedFile,
    fileName: path.basename(analyzedFile),
    ext: ".mkv",
    sizeBytes: 0,
    media: {
      container: "matroska",
      durationSeconds: 3600,
      bitrate: 8_000_000,
      video: {
        codec: "h264",
        width: 1920,
        height: 1080,
        hdrFormats: [],
        bitDepth: 8,
      },
      audio: [],
      subtitles: [],
      analyzedAt: new Date().toISOString(),
    },
    integrity: null,
    match: {
      domain: "episode",
      title,
      confidence: 1,
      evidence: [
        { signal: "episode", detail: `S1E${episodes.join("-")}`, weight: 0.55 },
        { signal: "media-truth", detail: "video", weight: 0.3 },
        { signal: "title", detail: "Severance", weight: 0.15 },
      ],
      fields: { season: 1, episodes, representation: "1080p" },
    },
    alternatives: [],
    status: "matched",
    confidence: 1,
    reason: null,
    ownership: null,
    importStrategy: "move",
    destinationPreview: null,
    representationTarget: null,
  };
}

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-series-recovery-"));
  root.path = path.join(tmp, "series");
  mkdirSync(root.path, { recursive: true });
  filePath = path.join(root.path, "Severance.S01E01.1080p.WEB-DL.mkv");
  writeFileSync(filePath, Buffer.from("series-video-bytes"));
  multiRoot.path = path.join(tmp, "series-multi");
  mkdirSync(multiRoot.path, { recursive: true });
  multiFilePath = path.join(multiRoot.path, "The.Bear.S01E01-E02.1080p.WEB-DL.mkv");
  writeFileSync(multiFilePath, Buffer.from("multi-episode-video-bytes"));

  dbCtx = await createSqliteTestDb();
  const db = dbCtx.handle.db;
  const series = new SeriesRepository(db);
  const seriesId = await series.create({ title: "Severance", year: 2022 });
  await series.addSeason(seriesId, 1);
  episodeId = await series.addEpisode(seriesId, {
    seasonNumber: 1,
    episodeNumber: 1,
    title: "Good News About Hell",
  });
  const reps = new EpisodeRepresentationRepository(db);
  hdRepId = await reps.ensureSlot({
    episodeIdentityId: episodeId,
    slotKey: "1080p",
    monitored: true,
  });
  uhdRepId = await reps.ensureSlot({
    episodeIdentityId: episodeId,
    slotKey: "2160p",
    monitored: true,
  });

  const multiSeriesId = await series.create({ title: "The Bear", year: 2022 });
  await series.addSeason(multiSeriesId, 1);
  multiEpisodeIds = [];
  multiHdRepIds = [];
  for (const [episodeNumber, title] of [
    [1, "System"],
    [2, "Hands"],
  ] as const) {
    const id = await series.addEpisode(multiSeriesId, {
      seasonNumber: 1,
      episodeNumber,
      title,
    });
    multiEpisodeIds.push(id);
    multiHdRepIds.push(
      await reps.ensureSlot({ episodeIdentityId: id, slotKey: "1080p", monitored: true })
    );
  }
});

afterAll(async () => {
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

function service({
  episodes = [1],
  recoveryRoot = root,
  analyzedFile = filePath,
  title = "Severance",
}: {
  episodes?: number[];
  recoveryRoot?: RegisteredRoot;
  analyzedFile?: string;
  title?: string;
} = {}) {
  return new VideoRecoveryService(
    dbCtx.handle.db,
    () => [recoveryRoot],
    async (paths) => {
      expect(paths).toEqual([analyzedFile]);
      return [analyzedEpisode(episodes, analyzedFile, title)];
    }
  );
}

describe("series Restore/Rebuild", () => {
  it("refuses UHD mismatch before creating inventory", async () => {
    const recovery = service();
    const candidate = (await recovery.scan(root.id, null, 10)).candidates[0]!;
    await expect(
      recovery.bind({
        rootId: root.id,
        relativePath: candidate.relativePath,
        candidateId: candidate.id,
        targetId: uhdRepId,
      })
    ).rejects.toThrow("quality does not match");

    expect(await dbCtx.handle.db.selectFrom("file_assets").select("id").execute()).toEqual([]);
  });

  it("rejects duplicate or incomplete multi-episode target sets without partial writes", async () => {
    const recovery = service({
      episodes: [1, 2],
      recoveryRoot: multiRoot,
      analyzedFile: multiFilePath,
      title: "The Bear",
    });
    const candidate = (await recovery.scan(multiRoot.id, null, 10)).candidates[0]!;

    await expect(
      recovery.bind({
        rootId: multiRoot.id,
        relativePath: candidate.relativePath,
        candidateId: candidate.id,
        targetIds: [multiHdRepIds[0]!, multiHdRepIds[0]!],
      })
    ).rejects.toThrow("unique");
    await expect(
      recovery.bind({
        rootId: multiRoot.id,
        relativePath: candidate.relativePath,
        candidateId: candidate.id,
        targetIds: [multiHdRepIds[0]!],
      })
    ).rejects.toThrow("exact episode set");
    await expect(
      recovery.bind({
        rootId: multiRoot.id,
        relativePath: candidate.relativePath,
        candidateId: candidate.id,
        targetIds: [multiHdRepIds[1]!, hdRepId],
      })
    ).rejects.toThrow("same series");

    expect(
      await dbCtx.handle.db
        .selectFrom("file_assets")
        .select("id")
        .where("path", "=", multiFilePath)
        .execute()
    ).toEqual([]);
    expect(
      await dbCtx.handle.db
        .selectFrom("episode_representation_files")
        .select("representation_id")
        .where("representation_id", "in", multiHdRepIds)
        .execute()
    ).toEqual([]);
  });

  it("rolls back every multi-target write when a later attachment fails", async () => {
    const recovery = service({
      episodes: [1, 2],
      recoveryRoot: multiRoot,
      analyzedFile: multiFilePath,
      title: "The Bear",
    });
    const candidate = (await recovery.scan(multiRoot.id, null, 10)).candidates[0]!;
    const before = readFileSync(multiFilePath);
    const beforeTargets = await dbCtx.handle.db
      .selectFrom("episode_representations")
      .select(["id", "status", "updated_at"])
      .where("id", "in", multiHdRepIds)
      .orderBy("id")
      .execute();

    await sql
      .raw(
        `create trigger fail_second_video_recovery_attachment
         before insert on episode_representation_files
         when new.representation_id = '${multiHdRepIds[1]}'
         begin
           select raise(abort, 'forced second attachment failure');
         end`
      )
      .execute(dbCtx.handle.db);
    try {
      await expect(
        recovery.bind({
          rootId: multiRoot.id,
          relativePath: candidate.relativePath,
          candidateId: candidate.id,
          targetIds: multiHdRepIds,
        })
      ).rejects.toThrow("forced second attachment failure");
    } finally {
      await sql.raw("drop trigger fail_second_video_recovery_attachment").execute(dbCtx.handle.db);
    }

    expect(readFileSync(multiFilePath)).toEqual(before);
    expect(
      await dbCtx.handle.db
        .selectFrom("episode_representations")
        .select(["id", "status", "updated_at"])
        .where("id", "in", multiHdRepIds)
        .orderBy("id")
        .execute()
    ).toEqual(beforeTargets);
    expect(
      await dbCtx.handle.db
        .selectFrom("file_assets")
        .select("id")
        .where("path", "=", multiFilePath)
        .execute()
    ).toEqual([]);
    expect(
      await dbCtx.handle.db
        .selectFrom("episode_representation_files")
        .select("representation_id")
        .where("representation_id", "in", multiHdRepIds)
        .execute()
    ).toEqual([]);
    expect(
      await dbCtx.handle.db
        .selectFrom("events")
        .select("id")
        .where("type", "=", "recovery.video.bound")
        .execute()
    ).toEqual([]);
  });

  it("transactionally binds one proven multi-episode file to the exact representation set", async () => {
    const recovery = service({
      episodes: [1, 2],
      recoveryRoot: multiRoot,
      analyzedFile: multiFilePath,
      title: "The Bear",
    });
    const candidate = (await recovery.scan(multiRoot.id, null, 10)).candidates[0]!;
    const before = readFileSync(multiFilePath);

    const result = await recovery.bind({
      rootId: multiRoot.id,
      relativePath: candidate.relativePath,
      candidateId: candidate.id,
      targetIds: multiHdRepIds,
      actorId: "test-admin",
      correlationId: "multi-episode-recovery-test",
    });

    expect(result).toMatchObject({
      status: "bound",
      domain: "series",
      targetIds: multiHdRepIds,
      mediaBytesMutated: false,
    });
    expect(readFileSync(multiFilePath)).toEqual(before);

    const repMappings = await dbCtx.handle.db
      .selectFrom("episode_representation_files")
      .select(["representation_id", "file_asset_id"])
      .where("representation_id", "in", multiHdRepIds)
      .orderBy("representation_id")
      .execute();
    expect(repMappings).toHaveLength(2);
    expect(new Set(repMappings.map((row) => row.file_asset_id))).toEqual(
      new Set([result.fileAssetId])
    );

    const episodeMappings = await dbCtx.handle.db
      .selectFrom("episode_file_mappings")
      .select(["episode_identity_id", "file_asset_id"])
      .where("episode_identity_id", "in", multiEpisodeIds)
      .execute();
    expect(episodeMappings).toHaveLength(2);
    expect(new Set(episodeMappings.map((row) => row.file_asset_id))).toEqual(
      new Set([result.fileAssetId])
    );

    const retry = await recovery.bind({
      rootId: multiRoot.id,
      relativePath: candidate.relativePath,
      candidateId: candidate.id,
      targetIds: multiHdRepIds,
    });
    expect(retry).toMatchObject({
      status: "already-bound",
      targetIds: multiHdRepIds,
      fileAssetId: result.fileAssetId,
      mediaBytesMutated: false,
    });
    expect(readFileSync(multiFilePath)).toEqual(before);
  });

  it("binds one proven episode to one representation without changing bytes", async () => {
    const recovery = service();
    const scan = await recovery.scan(root.id, null, 10);
    expect(scan.root.domain).toBe("series");
    const candidate = scan.candidates[0]!;
    expect(candidate).toMatchObject({ status: "available", title: "Severance" });
    const targets = await recovery.targets("series", "Severance");
    expect(targets.find((target) => target.id === hdRepId)?.available).toBe(true);

    const before = readFileSync(filePath);
    const result = await recovery.bind({
      rootId: root.id,
      relativePath: candidate.relativePath,
      candidateId: candidate.id,
      targetId: hdRepId,
    });
    expect(result).toMatchObject({ status: "bound", domain: "series", mediaBytesMutated: false });
    expect(readFileSync(filePath)).toEqual(before);

    const mapping = await dbCtx.handle.db
      .selectFrom("episode_file_mappings")
      .select("file_asset_id")
      .where("episode_identity_id", "=", episodeId)
      .execute();
    expect(mapping).toHaveLength(1);
    const repMapping = await dbCtx.handle.db
      .selectFrom("episode_representation_files")
      .select("file_asset_id")
      .where("representation_id", "=", hdRepId)
      .execute();
    expect(repMapping).toEqual(mapping);
  });
});
