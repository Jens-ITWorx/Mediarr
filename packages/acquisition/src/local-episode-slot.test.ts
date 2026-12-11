import fsp from "node:fs/promises";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import {
  SeriesRepository,
  RepresentationProfileRepository,
  RootFolderRepository,
} from "@mediarr/domain";
import { AdapterRegistry, ClientRouter } from "@mediarr/download-clients";
import { SearchPlanner, type IndexerClient } from "@mediarr/indexers";
import { EventLog } from "@mediarr/jobs";
import { RecycleBin } from "@mediarr/storage";
import { testRecycler } from "@mediarr/storage/testing";
import { mintTestCapability } from "@mediarr/effects/testing";
import { AcquisitionOrchestrator } from "./orchestrator.js";

let ctx: TestDbContext;
let tmp: string;
let episodeId: string;
beforeEach(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-local-episode-"));
  ctx = await createSqliteTestDb();
  const db = ctx.handle.db;
  const root = await new RootFolderRepository(db).create({
    domain: "series",
    label: "TV",
    path: path.join(tmp, "tv"),
  });
  await new RepresentationProfileRepository(db).create({
    name: "Episode slots",
    domain: "series",
    isDefault: true,
    slots: [
      {
        key: "1080p",
        label: "HD",
        qualityProfileId: null,
        rootFolderId: root,
        clientTag: null,
        required: true,
      },
    ],
  });
  const series = new SeriesRepository(db);
  const id = await series.create({ title: "Synthetic Show", year: 2024 });
  await series.addSeason(id, 1);
  episodeId = await series.addEpisode(id, {
    seasonNumber: 1,
    episodeNumber: 2,
    title: "Synthetic Episode",
    airDate: "2024-01-02",
  });
});
afterEach(async () => {
  await ctx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});
function make(allowed = true) {
  const db = ctx.handle.db;
  const client: IndexerClient = {
    async fetchCapabilities() {
      return {
        search: { available: true, params: ["q"] },
        tvSearch: { available: true, params: ["q"] },
        movieSearch: { available: true, params: ["q"] },
        musicSearch: { available: false, params: [] },
        bookSearch: { available: false, params: [] },
        categories: [],
      };
    },
    async search() {
      return [];
    },
  };
  return new AcquisitionOrchestrator({
    db,
    acquisitionCapability: async () => null,
    filesystemWriteCapability: async () =>
      allowed ? mintTestCapability("FILESYSTEM_WRITE", "test.import", "normal") : null,
    planner: new SearchPlanner(db, () => client),
    clientRouter: new ClientRouter(db, new AdapterRegistry()),
    events: new EventLog(db),
    resolveDownloadOutputPath: async (_id, p) => ({ path: p, root: path.join(tmp, "downloads") }),
    libraryRoots: { movie: path.join(tmp, "movies"), series: path.join(tmp, "tv") },
    importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
    recycleBin: testRecycler(new RecycleBin(db, path.join(tmp, "recycle"))),
  });
}

describe("canonical local Episode slot import", () => {
  it("read-only target lookup does not realize a row; import binds the exact episode and slot", async () => {
    const db = ctx.handle.db;
    const source = path.join(tmp, "source.mkv");
    await fsp.writeFile(source, "synthetic episode bytes");
    const orch = make();
    expect(
      await orch.episodeSlotTarget({
        episodeId,
        slotKey: "1080p",
        sourcePath: source,
        readOnly: true,
      })
    ).toMatchObject({ ok: true, representationId: null });
    expect(await db.selectFrom("episode_representations").selectAll().execute()).toHaveLength(0);
    const result = await orch.importLocalEpisodeRepresentation({
      episodeId,
      slotKey: "1080p",
      sourcePath: source,
      preserveSource: true,
      correlationId: "local-episode-test",
    });
    expect(result.status).toBe("imported");
    expect(await db.selectFrom("episode_file_mappings").selectAll().execute()).toHaveLength(1);
    expect(
      await db
        .selectFrom("episode_representation_files as f")
        .innerJoin("episode_representations as r", "r.id", "f.representation_id")
        .select(["r.episode_identity_id", "r.slot_key"])
        .execute()
    ).toEqual([{ episode_identity_id: episodeId, slot_key: "1080p" }]);
    expect(await fsp.readFile(source, "utf8")).toBe("synthetic episode bytes");
    const again = await orch.importLocalEpisodeRepresentation({
      episodeId,
      slotKey: "1080p",
      sourcePath: source,
      preserveSource: true,
      correlationId: "filled",
    });
    expect(again.status).toBe("refused");
  });

  it("refuses a reviewed target drift before creating an import plan", async () => {
    const db = ctx.handle.db;
    const source = path.join(tmp, "source.mkv");
    await fsp.writeFile(source, "synthetic");
    const orch = make();
    const target = await orch.episodeSlotTarget({
      episodeId,
      slotKey: "1080p",
      sourcePath: source,
    });
    expect(target.ok).toBe(true);
    const result = await orch.importLocalEpisodeRepresentation({
      episodeId,
      slotKey: "1080p",
      sourcePath: source,
      preserveSource: true,
      correlationId: "stale",
      expectedTargetPath: path.join(tmp, "wrong.mkv"),
    });
    expect(result.status).toBe("refused");
    expect(await db.selectFrom("import_plans").selectAll().execute()).toHaveLength(0);
    expect(await fsp.readFile(source, "utf8")).toBe("synthetic");
  });
  it("denies filesystem admission before realizing a canonical slot", async () => {
    const source = path.join(tmp, "denied.mkv");
    await fsp.writeFile(source, "protected fixture");
    await expect(
      make(false).importLocalEpisodeRepresentation({
        episodeId,
        slotKey: "1080p",
        sourcePath: source,
        preserveSource: true,
        correlationId: "denied",
      })
    ).rejects.toThrow(/capability/);
    expect(
      await ctx.handle.db.selectFrom("episode_representations").selectAll().execute()
    ).toHaveLength(0);
    expect(await ctx.handle.db.selectFrom("import_plans").selectAll().execute()).toHaveLength(0);
    expect(await fsp.readFile(source, "utf8")).toBe("protected fixture");
  });
  it("uses stored standard numbering despite an ordinary air date and fences full-hash drift", async () => {
    const source = path.join(tmp, "different.mkv");
    await fsp.writeFile(source, "changed fixture");
    const orch = make(),
      preview = await orch.episodeSlotTarget({
        episodeId,
        slotKey: "1080p",
        sourcePath: source,
        readOnly: true,
      });
    expect(preview.ok).toBe(true);
    if (!preview.ok) throw new Error(preview.reason);
    expect(preview.targetPath).toMatch(/S01E02/);
    expect(preview.targetPath).not.toContain("2024-01-02");
    const result = await orch.importLocalEpisodeRepresentation({
      episodeId,
      slotKey: "1080p",
      sourcePath: source,
      preserveSource: true,
      correlationId: "hash-drift",
      expectedTargetPath: preview.targetPath,
      expectedSourceContentSha256: "0".repeat(64),
    });
    expect(result.status).not.toBe("imported");
    expect(
      await ctx.handle.db.selectFrom("episode_file_mappings").selectAll().execute()
    ).toHaveLength(0);
    expect(
      await ctx.handle.db.selectFrom("episode_representation_files").selectAll().execute()
    ).toHaveLength(0);
    expect(await fsp.readFile(source, "utf8")).toBe("changed fixture");
    await expect(fsp.stat(preview.targetPath)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
