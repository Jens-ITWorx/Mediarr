import { afterEach, beforeEach, expect, it } from "vitest";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { FileAssetRepository, SeriesRepository } from "@mediarr/domain";
import { HealthCoach } from "./operations.js";
import { detectImportSilence } from "./importSilence.js";

/** FE057 — aired, followed episodes with nothing imported for days raise one attention finding. */
let ctx: TestDbContext;
beforeEach(async () => {
  ctx = await createSqliteTestDb();
});
afterEach(async () => {
  await ctx.cleanup();
});

// real time: the Health Coach reads the clock itself
const NOW = new Date();
const daysAgo = (days: number) => new Date(NOW.getTime() - days * 86_400_000).toISOString();

async function show(airDates: string[]) {
  const repo = new SeriesRepository(ctx.handle.db);
  const id = await repo.create({ title: "Show", monitored: true });
  await repo.addSeason(id, 1, true);
  const episodes: string[] = [];
  for (const [index, airDate] of airDates.entries())
    episodes.push(
      await repo.addEpisode(id, {
        seasonNumber: 1,
        episodeNumber: index + 1,
        monitored: true,
        airDate,
      })
    );
  return { repo, episodes };
}

async function importFile(repo: SeriesRepository, episode: string, discoveredAt: string) {
  const file = await new FileAssetRepository(ctx.handle.db).upsertByPath({
    path: `/media/TV/Show/${episode}.mkv`,
    sizeBytes: 1,
    mtime: nowIso(),
  });
  await ctx.handle.db
    .updateTable("file_assets")
    .set({ discovered_at: discoveredAt })
    .where("id", "=", file.id)
    .execute();
  await repo.mapFileToEpisodes(file.id, [episode]);
}

it("raises when followed episodes aired and nothing was imported for days", async () => {
  const { repo, episodes } = await show([
    daysAgo(10).slice(0, 10),
    daysAgo(2).slice(0, 10),
    daysAgo(1.5).slice(0, 10),
  ]);
  await importFile(repo, episodes[0]!, daysAgo(9));
  const silence = await detectImportSilence(ctx.handle.db, NOW);
  expect(silence).toMatchObject({
    missingAired: 2,
    sample: expect.arrayContaining(["Show S01E03", "Show S01E02"]),
    lastEpisodeImportAt: daysAgo(9),
    likelyCause: "no indexer is enabled, so nothing can be found",
  });
  const diagnoses = await new HealthCoach(ctx.handle.db).diagnose();
  expect(diagnoses.find((d) => d.id === "import-silence:episodes")?.problem).toMatch(
    /Nothing imported for 3 days while \d+ followed episodes aired/
  );
});

it("stays quiet while imports arrive, inside the grace period or for one episode", async () => {
  const { repo, episodes } = await show([
    daysAgo(2).slice(0, 10),
    daysAgo(2).slice(0, 10),
    // aired an hour ago: still within the grace period
    new Date(NOW.getTime() - 3_600_000).toISOString(),
  ]);
  await importFile(repo, episodes[0]!, daysAgo(1));
  expect(await detectImportSilence(ctx.handle.db, NOW)).toBeNull();
  await ctx.handle.db
    .updateTable("file_assets")
    .set({ discovered_at: daysAgo(5) })
    .execute();
  // one aired episode missing (the other has its file) is not a broken chain
  expect(await detectImportSilence(ctx.handle.db, NOW)).toBeNull();
});
