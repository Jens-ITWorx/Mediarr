import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import type { ArrSnapshot } from "./arr.js";
import { indexerEndpointKey, isHiddenSecret, planFromArr } from "./plan.js";
import { applyPlan } from "./apply.js";
import { reconcileWithProwlarr } from "./prowlarr.js";

const PROWLARR = "http://prowlarr.fixture.invalid:9696";

const snapshot = (app: string, location: string, indexers: Record<string, unknown>[]): ArrSnapshot => ({
  source: { app: app as ArrSnapshot["source"]["app"], version: "1.0.0", location },
  movies: [],
  series: [],
  episodesBySeriesId: new Map(),
  artists: [],
  albumsByArtistId: new Map(),
  tracksByAlbumId: new Map(),
  authors: [],
  qualityProfiles: [],
  customFormats: [],
  namingConfig: null,
  delayProfiles: [],
  tags: [],
  rootFolders: [],
  indexers,
  downloadClients: [],
  languageProfiles: [],
});

/** How Radarr and Sonarr list an indexer that Prowlarr synced to them: the key comes back hidden. */
const syncedByProwlarr = (id: number, name: string) => ({
  name: `${name} (Prowlarr)`,
  implementation: "Torznab",
  fields: [
    { name: "baseUrl", value: `${PROWLARR}/${id}/` },
    { name: "apiPath", value: "/api" },
    { name: "apiKey", value: "********" },
    { name: "categories", value: [2000] },
  ],
});

let ctx: TestDbContext;
beforeEach(async () => {
  ctx = await createSqliteTestDb();
});
afterEach(async () => {
  await ctx.cleanup();
});
const stored = () => ctx.handle.db.selectFrom("indexers").select(["name", "url", "api_key"]).orderBy("name").execute();
const withKey = (plan: Awaited<ReturnType<typeof planFromArr>>, key: string) => {
  // The route does this substitution from the connection the operator entered.
  for (const item of plan.items) {
    const payload = item.payload as { apiKey?: string | null };
    if (item.kind === "indexer" && payload.apiKey === "PROWLARR_API_KEY") payload.apiKey = key;
  }
  return plan;
};

describe("imported indexer keys", () => {
  it("recognises a hidden secret and compares endpoints without case or trailing slashes", () => {
    expect(isHiddenSecret("********")).toBe(true);
    expect(isHiddenSecret("***")).toBe(true);
    expect(isHiddenSecret("a1b2c3d4")).toBe(false);
    expect(isHiddenSecret(null)).toBe(false);
    expect(indexerEndpointKey("HTTP://Prowlarr.Fixture.invalid:9696/3/api/")).toBe(
      indexerEndpointKey("http://prowlarr.fixture.invalid:9696/3/api")
    );
    expect(indexerEndpointKey(`${PROWLARR}/3/api`)).not.toBe(indexerEndpointKey(`${PROWLARR}/4/api`));
  });

  it("never stores the asterisks Radarr and Sonarr answer in place of a key", async () => {
    const plan = await planFromArr(ctx.handle.db, snapshot("radarr", "http://radarr.fixture.invalid", [syncedByProwlarr(3, "Alpha")]));
    const item = plan.items.find((entry) => entry.kind === "indexer")!;
    expect((item.payload as { apiKey: string | null }).apiKey).toBeNull();
    expect(item.detail).toContain("hides this key");
    await applyPlan(ctx.handle.db, plan);
    expect(await stored()).toEqual([{ name: "Alpha (Prowlarr)", url: `${PROWLARR}/3/api`, api_key: null }]);
  });

  it("imports a download client without the asterisks that stand in for its password", async () => {
    const plan = await planFromArr(ctx.handle.db, {
      ...snapshot("radarr", "http://radarr.fixture.invalid", []),
      downloadClients: [
        {
          name: "Deluge",
          implementation: "Deluge",
          enable: true,
          fields: [
            { name: "host", value: "deluge.fixture.invalid" },
            { name: "port", value: 8112 },
            { name: "password", value: "********" },
          ],
        },
      ],
    });
    const item = plan.items.find((entry) => entry.kind === "download-client")!;
    expect((item.payload as { password: string | null }).password).toBeNull();
    expect(item.detail).toContain("hides this client's password");
  });

  it("a Prowlarr import gives the existing indexer at the same endpoint Prowlarr's key instead of a duplicate", async () => {
    await applyPlan(
      ctx.handle.db,
      await planFromArr(ctx.handle.db, snapshot("sonarr", "http://sonarr.fixture.invalid", [syncedByProwlarr(3, "Alpha")]))
    );
    const plan = withKey(
      await planFromArr(
        ctx.handle.db,
        snapshot("prowlarr", PROWLARR, [
          { id: 3, name: "Alpha", protocol: "torrent", priority: 25, enable: true },
          { id: 4, name: "Beta", protocol: "usenet", priority: 30, enable: true },
        ])
      ),
      "prowlarr-real-key"
    );
    const indexers = plan.items.filter((entry) => entry.kind === "indexer");
    expect(indexers.map((entry) => [entry.name, entry.action])).toEqual([
      ["Alpha (Prowlarr)", "merge"],
      ["Beta", "create"],
    ]);
    const result = await applyPlan(ctx.handle.db, plan);
    expect(result).toMatchObject({ created: 1, merged: 1 });
    expect(await stored()).toEqual([
      { name: "Alpha (Prowlarr)", url: `${PROWLARR}/3/api`, api_key: "prowlarr-real-key" },
      { name: "Beta", url: `${PROWLARR}/4/api`, api_key: "prowlarr-real-key" },
    ]);
    // Applying the same reviewed plan again changes nothing else and creates no duplicate.
    await applyPlan(ctx.handle.db, plan);
    expect(await stored()).toHaveLength(2);
  });

  it("a key repair never touches an indexer at another endpoint that happens to share the name", async () => {
    await applyPlan(
      ctx.handle.db,
      await planFromArr(ctx.handle.db, snapshot("sonarr", "http://sonarr.fixture.invalid", [syncedByProwlarr(3, "Alpha")]))
    );
    const plan = withKey(
      await planFromArr(ctx.handle.db, snapshot("prowlarr", PROWLARR, [{ id: 3, name: "Alpha", protocol: "torrent", enable: true }])),
      "prowlarr-real-key"
    );
    // The indexer moved to another endpoint between review and apply.
    await ctx.handle.db.updateTable("indexers").set({ url: "http://elsewhere.fixture.invalid/api" }).execute();
    expect(await applyPlan(ctx.handle.db, plan)).toMatchObject({ merged: 0 });
    expect((await stored())[0]!.api_key).toBeNull();
  });

  it("does not bring a site back through Prowlarr once Mediarr searches it directly", async () => {
    const db = ctx.handle.db;
    const radarr = () => snapshot("radarr", "http://radarr.fixture.invalid", [syncedByProwlarr(3, "Alpha"), syncedByProwlarr(4, "Beta")]);
    const prowlarr = () =>
      snapshot("prowlarr", PROWLARR, [
        { id: 3, name: "Alpha", protocol: "torrent", enable: true },
        { id: 4, name: "Beta", protocol: "torrent", enable: true },
      ]);
    await applyPlan(db, await planFromArr(db, radarr()));
    // Alpha now searches its own site and lost the suffix; Beta still runs through Prowlarr.
    await db.updateTable("indexers").set({ name: "Alpha", protocol: "definition", url: "https://alpha.fixture.invalid/" })
      .where("name", "=", "Alpha (Prowlarr)").execute();
    for (const source of [radarr, prowlarr]) {
      const plan = await planFromArr(db, source());
      const actions = plan.items.filter((item) => item.kind === "indexer").map((item) => item.action);
      expect(actions).toEqual(["skip-exists", source === prowlarr ? "merge" : "skip-exists"]);
      await applyPlan(db, withKey(plan, "prowlarr-key"));
    }
    expect((await stored()).map((row) => [row.name, row.url])).toEqual([
      ["Alpha", "https://alpha.fixture.invalid/"],
      ["Beta (Prowlarr)", `${PROWLARR}/4/api`],
    ]);
    const report = reconcileWithProwlarr(
      (await db.selectFrom("indexers").select(["id", "name", "protocol", "url", "priority"]).execute()).map((row) => ({ ...row, enabled: true })),
      {
        source: { app: "prowlarr", version: "1.0.0", location: PROWLARR },
        indexers: ["Alpha", "Beta"].map((name, index) => ({
          id: index + 3, name, protocol: "torrent", enable: true, privacy: "public", priority: 25, tags: [],
          supportsSearch: true, appProfile: null, status: null, categories: [],
        })),
      } as never
    );
    expect(report.dependencies).toEqual({ enabledProxy: 1, disabledProxy: 0, enabledOther: 1, enabledMissing: 0 });
    expect(report.matched.map((match) => match.diffs)).toEqual([[], []]);
  });
});
