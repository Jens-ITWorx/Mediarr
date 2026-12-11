import { afterEach, describe, expect, it, vi } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { FileAssetRepository } from "@mediarr/domain";
import type { DonorFile, StatResult } from "@mediarr/migration";
import { reviewSonarrReplacement } from "./sonarrReviewedLinks.js";

const root = "/Series-Verified-Replacement/";
const currentPath = root + "Current.mkv";
const historicalPath = root + "Historical.mkv";
const missingSince = "2026-11-05T00:00:00.000Z";
const earlier = {
  sizeBytes: 4000,
  mtime: "2026-10-01T01:00:00.000Z",
  deviceId: "71",
  inode: "1001",
  linkCount: 1,
} satisfies StatResult;
const replacement = {
  sizeBytes: 4400,
  mtime: "2026-11-01T01:00:00.000Z",
  deviceId: earlier.deviceId,
  inode: "1002",
  linkCount: 1,
} satisfies StatResult;

const donor = (sizeBytes = replacement.sizeBytes): DonorFile => ({
  domain: "episode",
  provider: "tvdb",
  externalId: "7901",
  itemTitle: "Fixture series",
  donorPath: currentPath,
  sizeBytes,
  dateAdded: null,
  quality: "WEBRip-1080p",
  resolution: 1080,
  languages: [],
  mediaInfo: null,
});

let context: TestDbContext | undefined;
afterEach(async () => {
  await context?.cleanup();
  context = undefined;
});

async function fixture() {
  context = await createSqliteTestDb();
  const db = context.handle.db;
  const inventory = new FileAssetRepository(db);
  const asset = await inventory.upsertByPath({ path: currentPath, ...earlier });
  const read = () => db.selectFrom("file_assets").selectAll().orderBy("id").execute();
  async function historical(missing: boolean, historicPath = historicalPath) {
    const row = await inventory.upsertByPath({
      path: historicPath,
      ...replacement,
      sizeBytes: 130,
    });
    if (missing)
      await db
        .updateTable("file_assets")
        .set({ missing_since: missingSince })
        .where("id", "=", row.id)
        .execute();
    return row.id;
  }
  return { db, asset, historical, read };
}

describe("reviewSonarrReplacement", () => {
  it("binds the exact missing historical collision to otherwise valid replacement evidence", async () => {
    const f = await fixture();
    const historicalId = await f.historical(true);
    const original = await f.read();
    const isMissing = vi.fn(
      async (filePath: string, prefixes: string[]) =>
        filePath === historicalPath && prefixes.includes(root)
    );
    const reviewed = await reviewSonarrReplacement(
      f.db,
      f.asset,
      donor(),
      replacement,
      [root],
      isMissing
    );
    expect(reviewed).toEqual({
      status: "ready",
      stalePhysical: [{ id: historicalId, path: historicalPath, missing_since: missingSince }],
    });
    expect(isMissing).toHaveBeenCalledTimes(1);
    expect(isMissing).toHaveBeenCalledWith(historicalPath, [root]);
    expect(await f.read()).toEqual(original);
  });

  it("keeps an unmarked competing record active even if the injected filesystem proof says absent", async () => {
    const f = await fixture();
    await f.historical(false);
    const isMissing = vi.fn(async () => true);
    expect(
      await reviewSonarrReplacement(f.db, f.asset, donor(), replacement, [root], isMissing)
    ).toMatchObject({ status: "replacement-unverified" });
  });

  it.each(["reappeared", "unreadable", "outside a canonical root"])(
    "does not waive a missing marker when the path is %s",
    async (situation) => {
      const f = await fixture();
      const blocked =
        situation === "outside a canonical root"
          ? "/Series-Verified-Replacement-Other/Historical.mkv"
          : historicalPath;
      await f.historical(true, blocked);
      const prior = await f.read();
      // False includes a readable file, an inaccessible parent and any other non-ENOENT result.
      const isMissing = vi.fn(async () => false);
      expect(
        await reviewSonarrReplacement(f.db, f.asset, donor(), replacement, [root], isMissing)
      ).toMatchObject({ status: "replacement-unverified" });
      expect(await f.read()).toEqual(prior);
    }
  );

  it("requires physical absence for every recorded collision", async () => {
    const f = await fixture();
    await f.historical(true);
    const other = root + "Unverified.mkv";
    await f.historical(true, other);
    const isMissing = vi.fn(async (filePath: string) => filePath === historicalPath);
    await expect(
      reviewSonarrReplacement(f.db, f.asset, donor(), replacement, [root], isMissing)
    ).resolves.toMatchObject({ status: "replacement-unverified" });
  });

  it("separates unchanged files from inode-only drift and from an unverified mount", async () => {
    const f = await fixture();
    const priorSize = donor(earlier.sizeBytes);
    const isMissing = vi.fn(async () => true);
    expect(
      await reviewSonarrReplacement(f.db, f.asset, priorSize, earlier, [root], isMissing)
    ).toMatchObject({ status: "unchanged" });
    expect(
      await reviewSonarrReplacement(
        f.db,
        f.asset,
        priorSize,
        {
          ...earlier,
          inode: replacement.inode,
        },
        [root],
        isMissing
      )
    ).toMatchObject({ status: "replacement-unverified" });
    expect(
      await reviewSonarrReplacement(
        f.db,
        f.asset,
        donor(),
        {
          ...replacement,
          deviceId: "72",
        },
        [root],
        isMissing
      )
    ).toMatchObject({ status: "evidence-unverified" });
    expect(isMissing).not.toHaveBeenCalled();
  });

  it("holds an active post-processor or a size that disagrees with Sonarr", async () => {
    const f = await fixture();
    const isMissing = vi.fn(async () => true);
    expect(
      await reviewSonarrReplacement(
        f.db,
        {
          ...f.asset,
          post_processing_until: missingSince,
        },
        donor(),
        replacement,
        [root],
        isMissing
      )
    ).toMatchObject({ status: "unavailable" });
    expect(
      await reviewSonarrReplacement(
        f.db,
        f.asset,
        donor(replacement.sizeBytes + 1),
        replacement,
        [root],
        isMissing
      )
    ).toMatchObject({ status: "evidence-unverified" });
    expect(isMissing).not.toHaveBeenCalled();
  });
});
