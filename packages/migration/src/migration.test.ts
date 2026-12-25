import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SafeHttpClient } from "@mediarr/networking";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { applyPlan, planFromArr, planHash, readArrSnapshot, redactPlan } from "./index.js";
import {
  mapCustomFormatSpecs,
  mapNamingFormat,
  mapProfileItems,
  mapQualityName,
} from "./mapping.js";
import { QUALITIES } from "@mediarr/release-engine";

// ---------------------------------------------------------------------------
// mapping units
// ---------------------------------------------------------------------------

describe("quality mapping", () => {
  it("passes ladder names through and maps aliases", () => {
    expect(mapQualityName("Bluray-1080p")).toBe("Bluray-1080p");
    expect(mapQualityName("WEB 1080p")).toBe("WEBDL-1080p");
    expect(mapQualityName("SDTV")).toBe("SD");
    expect(mapQualityName("BR-DISK")).toBeNull();
  });

  it("flattens Arr profile groups and reports dropped qualities", () => {
    const flat = new Map([[9, "HDTV-1080p"]]);
    const mapped = mapProfileItems(
      [
        { quality: { name: "HDTV-1080p" }, allowed: true },
        {
          allowed: true,
          items: [{ quality: { name: "WEBDL-1080p" } }, { quality: { name: "WEBRip-1080p" } }],
        },
        { quality: { name: "BR-DISK" }, allowed: true },
        { quality: { name: "CAM" }, allowed: false },
      ],
      9,
      flat
    );
    expect(mapped.allowed).toEqual(["HDTV-1080p", "WEBDL-1080p", "WEBRip-1080p"]);
    expect(mapped.dropped).toEqual(["BR-DISK"]);
    expect(mapped.cutoff).toBe("HDTV-1080p");
  });
});

describe("custom format mapping", () => {
  it("maps title/source/resolution/size specs with negate", () => {
    const mapped = mapCustomFormatSpecs(
      [
        {
          implementation: "ReleaseTitleSpecification",
          required: true,
          negate: false,
          fields: [{ name: "value", value: "x265" }],
        },
        {
          implementation: "SourceSpecification",
          required: true,
          negate: true,
          fields: [{ name: "value", value: 9 }],
        },
        {
          implementation: "ResolutionSpecification",
          required: true,
          fields: [{ name: "value", value: 2160 }],
        },
        {
          implementation: "SizeSpecification",
          required: true,
          fields: [
            { name: "min", value: 1 },
            { name: "max", value: 50 },
          ],
        },
      ],
      "radarr"
    );
    expect(mapped.unsupported).toEqual([]);
    expect(mapped.spec?.version).toBe(2);
    expect(JSON.stringify(mapped.spec)).toContain(String(1024 ** 3 + 1));
    expect(JSON.stringify(mapped.spec)).toContain('"op":"not"');
  });

  it("preserves optional same-type alternatives", () => {
    const mapped = mapCustomFormatSpecs([
      {
        implementation: "ReleaseTitleSpecification",
        required: false,
        fields: [{ name: "value", value: "a" }],
      },
      {
        implementation: "ReleaseTitleSpecification",
        required: false,
        fields: [{ name: "value", value: "b" }],
      },
    ]);
    expect(mapped.unsupported).toEqual([]);
    expect(mapped.spec?.expression).toMatchObject({
      op: "all",
      nodes: [{ op: "any", nodes: [{ op: "condition" }, { op: "condition" }] }],
    });
  });

  it("reports unknown implementations", () => {
    const mapped = mapCustomFormatSpecs([
      {
        name: "flag",
        implementation: "IndexerFlagSpecification",
        required: true,
        fields: [{ name: "value", value: 1 }],
      },
    ]);
    expect(mapped.conditions).toHaveLength(0);
    expect(mapped.unsupported[0]).toContain("IndexerFlagSpecification");
  });
});

describe("naming mapping", () => {
  it("maps movie formats fully", () => {
    const mapped = mapNamingFormat(
      "{Movie Title} ({Release Year}) - {Quality Full} - {Release Group}"
    );
    expect(mapped.template).toBe("{MovieTitle} ({Year}) - {QualityTitle} - {ReleaseGroup}");
  });

  it("maps the SxxExx designation to {Episodes}", () => {
    const mapped = mapNamingFormat("{Series Title} - S{season:00}E{episode:00} - {Episode Title}");
    expect(mapped.template).toBe("{SeriesTitle} - {Episodes} - {EpisodeTitle}");
  });

  it("REJECTS templates with unmapped tokens instead of half-mapping them", () => {
    const mapped = mapNamingFormat("{Movie Title} {MediaInfo VideoBitDepth}");
    expect(mapped.template).toBeNull();
    expect(mapped.unsupported).toEqual(["{MediaInfo VideoBitDepth}"]);
  });
});

// ---------------------------------------------------------------------------
// end-to-end against a mock Radarr/Sonarr
// ---------------------------------------------------------------------------

const RADARR_ROUTES: Record<string, unknown> = {
  "/api/v3/releaseprofile": [],
  "/api/v3/system/status": { version: "5.19.3.9730" },
  "/api/v3/tag": [{ id: 1, label: "seerr" }],
  "/api/v3/importlistexclusion": [],
  "/api/v3/autotagging": [],
  "/api/v3/config/downloadclient": {},
  "/api/v3/rootfolder": [{ path: "/data/movies" }],
  "/api/v3/qualityprofile": [
    {
      id: 1,
      name: "HD-1080p",
      upgradeAllowed: true,
      cutoff: 9,
      minFormatScore: 0,
      cutoffFormatScore: null,
      items: [
        ...QUALITIES.filter(
          (name) => !["HDTV-1080p", "WEBDL-1080p", "WEBRip-1080p", "Bluray-1080p"].includes(name)
        ).map((name, index) => ({ quality: { id: index + 100, name }, allowed: false })),
        { quality: { id: 9, name: "HDTV-1080p" }, allowed: true },
        {
          id: 1000,
          name: "WEB 1080p",
          allowed: true,
          items: [
            { quality: { id: 3, name: "WEBDL-1080p" }, allowed: true },
            { quality: { id: 15, name: "WEBRip-1080p" }, allowed: true },
          ],
        },
        { quality: { id: 7, name: "Bluray-1080p" }, allowed: true },
      ],
      formatItems: [{ format: 1, name: "x265", score: 100 }],
    },
    {
      id: 2,
      name: "Unsupported disc",
      cutoff: 98,
      items: [{ quality: { id: 98, name: "BR-DISK" }, allowed: true }],
    },
  ],
  "/api/v3/customformat": [
    {
      id: 1,
      name: "x265",
      specifications: [
        {
          name: "x265 title",
          implementation: "ReleaseTitleSpecification",
          negate: false,
          required: true,
          fields: [{ name: "value", value: "[xh].?265" }],
        },
      ],
    },
    {
      id: 2,
      name: "freeleech",
      specifications: [
        {
          name: "flag",
          implementation: "IndexerFlagSpecification",
          required: true,
          fields: [{ name: "value", value: 1 }],
        },
      ],
    },
  ],
  "/api/v3/config/naming": {
    renameMovies: true,
    standardMovieFormat: "{Movie Title} ({Release Year}) - {Quality Full}",
    movieFolderFormat: "{Movie Title} ({Release Year})",
  },
  "/api/v3/delayprofile": [
    {
      tags: [],
      enableUsenet: true,
      enableTorrent: true,
      preferredProtocol: "usenet",
      usenetDelay: 0,
      torrentDelay: 60,
    },
  ],
  "/api/v3/indexer": [
    {
      id: 1,
      name: "NZBgeek",
      implementation: "Newznab",
      enableRss: true,
      priority: 25,
      fields: [
        { name: "baseUrl", value: "https://api.nzbgeek.info" },
        { name: "apiPath", value: "/api" },
        { name: "apiKey", value: "geek-secret" },
        { name: "categories", value: [2000, 2040] },
      ],
    },
    { id: 2, name: "AwesomeHD", implementation: "AwesomeHD", fields: [] },
  ],
  "/api/v3/downloadclient": [
    {
      id: 1,
      name: "sab",
      implementation: "Sabnzbd",
      enable: true,
      priority: 1,
      fields: [
        { name: "host", value: "localhost" },
        { name: "port", value: 8080 },
        { name: "useSsl", value: false },
        { name: "apiKey", value: "sab-secret" },
        { name: "movieCategory", value: "movies" },
        { name: "movieImportedCategory", value: "imported" },
      ],
    },
  ],
  "/api/v3/movie": [
    {
      id: 5,
      qualityProfileId: 1,
      title: "The Matrix",
      year: 1999,
      tmdbId: 603,
      imdbId: "tt0133093",
      monitored: true,
      hasFile: true,
      path: "/data/movies/The Matrix (1999)",
    },
    { id: 6, title: "No Tmdb", year: 2000, monitored: true, hasFile: false },
  ],
};

const SIZE_DEFINITIONS = [
  [9, "HDTV-1080p"],
  [3, "WEBDL-1080p"],
  [15, "WEBRip-1080p"],
  [7, "Bluray-1080p"],
].map(([id, name], index) => ({
  id: 500 + index,
  quality: { id, name },
  minSize: 1,
  preferredSize: 20,
  maxSize: 100,
}));
RADARR_ROUTES["/api/v3/qualitydefinition"] = SIZE_DEFINITIONS;

const SONARR_ROUTES: Record<string, unknown> = {
  "/api/v3/releaseprofile": [],
  "/api/v3/system/status": { version: "4.0.10.2544" },
  "/api/v3/tag": [],
  "/api/v3/importlistexclusion": [],
  "/api/v3/autotagging": [],
  "/api/v3/config/downloadclient": {},
  "/api/v3/rootfolder": [{ path: "/data/tv" }],
  "/api/v3/qualityprofile": [
    {
      ...(RADARR_ROUTES["/api/v3/qualityprofile"] as Record<string, unknown>[])[0],
      name: "TV HD-1080p",
      formatItems: [],
    },
  ],
  "/api/v3/qualitydefinition": SIZE_DEFINITIONS,
  "/api/v3/customformat": [],
  "/api/v3/config/naming": {
    standardEpisodeFormat:
      "{Series Title} - S{season:00}E{episode:00} - {Episode Title} - {Quality Full}",
    seriesFolderFormat: "{Series Title}",
    seasonFolderFormat: "Season {season:00}",
  },
  "/api/v3/delayprofile": [],
  "/api/v3/indexer": [],
  "/api/v3/downloadclient": [],
  "/api/v3/series": [
    {
      id: 3,
      qualityProfileId: 1,
      title: "Severance",
      year: 2022,
      tvdbId: 371980,
      monitored: true,
      seasons: [
        { seasonNumber: 1, monitored: true },
        { seasonNumber: 2, monitored: false },
      ],
    },
  ],
  "/api/v3/episode?seriesId=3": [
    {
      seasonNumber: 1,
      episodeNumber: 1,
      title: "Good News About Hell",
      airDate: "2022-02-18",
      monitored: true,
    },
    {
      seasonNumber: 1,
      episodeNumber: 2,
      title: "Half Loop",
      airDate: "2022-02-18",
      monitored: true,
    },
    {
      seasonNumber: 2,
      episodeNumber: 1,
      title: "Hello, Ms. Cobel",
      airDate: "2025-01-17",
      monitored: false,
    },
  ],
};

describe("migration end-to-end (mock Radarr/Sonarr)", () => {
  let server: Server;
  let base: string;
  let dbCtx: TestDbContext;
  const http = new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"] });

  beforeAll(async () => {
    server = createServer((req, res) => {
      const routes = req.headers["x-mock-app"] === "sonarr" ? SONARR_ROUTES : RADARR_ROUTES;
      const hit = routes[req.url ?? ""];
      if (hit === undefined) {
        res.writeHead(404, { "content-type": "application/json" }).end("{}");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(hit));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    dbCtx = await createSqliteTestDb();
    // default profiles exist in a real install (runtime seeds them on start)
    const { randomUUID } = await import("node:crypto");
    const { nowIso } = await import("@mediarr/database");
    await dbCtx.handle.db
      .insertInto("delay_profiles")
      .values({
        id: randomUUID(),
        name: "Default",
        preferred_protocol: "either",
        torrent_delay_minutes: 0,
        usenet_delay_minutes: 0,
        bypass_above_format_score: null,
        created_at: nowIso(),
      })
      .execute();
  });

  afterAll(async () => {
    server.close();
    await dbCtx.cleanup();
  });

  /** The mock discriminates apps by header; wrap the client to stamp it. */
  function appHttp(mockApp: string): SafeHttpClient {
    return new Proxy(http, {
      get(target, prop, receiver) {
        if (prop === "request") {
          return (url: string, options: { headers?: Record<string, string> } = {}) =>
            target.request(url, {
              ...options,
              headers: { ...options.headers, "x-mock-app": mockApp },
            });
        }
        return Reflect.get(target, prop, receiver);
      },
    });
  }

  it("preserves existing Arr naming templates and imports missing templates independently", async () => {
    const isolated = await createSqliteTestDb();
    try {
      const db = isolated.handle.db;
      const snapshot = await readArrSnapshot(appHttp("radarr"), {
        app: "radarr",
        url: base,
        apiKey: "k",
      });
      const rows = () =>
        db
          .selectFrom("app_settings")
          .select(["key", "value"])
          .where("key", "like", "naming.%")
          .orderBy("key")
          .execute();
      const setTemplate = (key: string, value: string) =>
        db
          .insertInto("app_settings")
          .values({ key, value, updated_at: "2026-11-20T00:00:00.000Z" })
          .execute();
      await setTemplate("naming.movieFile", "{MovieTitle} [{Year}]");

      const plan = await planFromArr(db, snapshot);
      const naming = plan.items.filter((item) => item.kind === "naming");
      expect(plan.conflicts.filter((note) => note.area === "naming")).toEqual([
        expect.objectContaining({ name: "naming.movieFile" }),
      ]);
      expect(naming.map(({ name, action }) => ({ name, action }))).toEqual([
        { name: "naming.movieFile", action: "skip-exists" },
        { name: "naming.movieFolder", action: "create" },
      ]);
      expect(await rows()).toEqual([{ key: "naming.movieFile", value: "{MovieTitle} [{Year}]" }]);

      const namingOnly = { ...plan, items: naming };
      expect(await applyPlan(db, namingOnly)).toMatchObject({ created: 1, skipped: 1, failed: [] });
      expect(await applyPlan(db, namingOnly)).toMatchObject({ created: 0, skipped: 2, failed: [] });
      const replay = await planFromArr(db, snapshot);
      expect(replay.conflicts.filter((note) => note.area === "naming")).toEqual([
        expect.objectContaining({ name: "naming.movieFile" }),
      ]);
      expect(
        replay.items
          .filter((item) => item.kind === "naming")
          .every((item) => item.action === "skip-exists")
      ).toBe(true);

      await db
        .updateTable("app_settings")
        .set({ value: "{MovieTitle}" })
        .where("key", "=", "naming.movieFolder")
        .execute();
      expect(await applyPlan(db, namingOnly)).toMatchObject({
        created: 0,
        skipped: 1,
        failed: [expect.objectContaining({ kind: "naming", name: "naming.movieFolder" })],
      });
      expect(await rows()).toEqual([
        { key: "naming.movieFile", value: "{MovieTitle} [{Year}]" },
        { key: "naming.movieFolder", value: "{MovieTitle}" },
      ]);
    } finally {
      await isolated.cleanup();
    }
  });

  it("radarr: preview shows the full diff with unsupported + conflicts", async () => {
    const snapshot = await readArrSnapshot(appHttp("radarr"), {
      app: "radarr",
      url: base,
      apiKey: "k",
    });
    expect(snapshot.source.version).toBe("5.19.3.9730");
    const plan = await planFromArr(dbCtx.handle.db, snapshot, { arrSizePolicy: "native-reviewed" });

    const byKind = (kind: string) => plan.items.filter((i) => i.kind === kind);
    expect(byKind("movie")).toHaveLength(1); // No-Tmdb is unsupported, not silently dropped
    expect(plan.unsupported.some((u) => u.area === "movie" && u.name === "No Tmdb")).toBe(true);
    expect(
      plan.unsupported.some((u) => u.area === "quality-profile" && u.reason.includes("BR-DISK"))
    ).toBe(true);
    expect(plan.unsupported.some((u) => u.area === "custom-format" && u.name === "freeleech")).toBe(
      true
    );
    expect(plan.unsupported.some((u) => u.area === "indexer" && u.name === "AwesomeHD")).toBe(true);
    expect(plan.conflicts.some((c) => c.area === "root-folder" && c.name === "/data/movies")).toBe(
      true
    );

    // provenance explains every derived setting
    const profile = byKind("quality-profile")[0]!;
    expect(profile.provenance).toContain("radarr 5.19.3.9730");
    expect(profile.payload).toMatchObject({
      qualityGroups: null,
      translation: {
        donorOrderRetained: false,
        qualityPolicy: {
          semantics: "native-reviewed",
          donorParity: false,
          ranking: "native-default",
          defaultOrder: [...QUALITIES],
          sourceGroups: [{ id: 1000, allowed: true, qualityIds: [3, 15] }],
        },
      },
    });

    // redaction: secrets never reach a user-facing view
    const redacted = redactPlan(plan);
    const indexer = redacted.items.find((i) => i.kind === "indexer" && i.name === "NZBgeek")!;
    expect((indexer.payload as { apiKey: string }).apiKey).toBe("•••");
    const client = redacted.items.find((i) => i.kind === "download-client")!;
    expect((client.payload as { apiKey: string }).apiKey).toBe("•••");
    // while the ORIGINAL plan still carries them for apply
    const rawIndexer = plan.items.find((i) => i.kind === "indexer" && i.name === "NZBgeek")!;
    expect((rawIndexer.payload as { apiKey: string }).apiKey).toBe("geek-secret");
  });

  it("radarr: apply creates entities; re-apply is fully idempotent", async () => {
    const db = dbCtx.handle.db;
    const snapshot = await readArrSnapshot(appHttp("radarr"), {
      app: "radarr",
      url: base,
      apiKey: "k",
    });
    const plan = await planFromArr(db, snapshot, { arrSizePolicy: "native-reviewed" });
    const result = await applyPlan(db, plan);
    expect(result.failed).toEqual([]);
    expect(result.created).toBeGreaterThanOrEqual(5); // tag, profile, cf, indexer, client, movie

    const movie = await db
      .selectFrom("movies")
      .selectAll()
      .where("title", "=", "The Matrix")
      .executeTakeFirst();
    expect(movie).toBeTruthy();
    // a taken-over Radarr library keeps the pre-0131 rule (owner decision 2026-10-28)
    expect(movie!.minimum_availability).toBe("legacy_status");
    const alias = await db
      .selectFrom("external_aliases")
      .selectAll()
      .where("provider", "=", "tmdb")
      .where("value", "=", "603")
      .executeTakeFirst();
    expect(alias?.identity_id).toBe(movie!.identity_id);

    const profile = await db
      .selectFrom("quality_profiles")
      .selectAll()
      .where("name", "=", "HD-1080p")
      .executeTakeFirstOrThrow();
    expect(JSON.parse(profile.items)).toEqual([
      "HDTV-1080p",
      "WEBDL-1080p",
      "WEBRip-1080p",
      "Bluray-1080p",
    ]);
    expect(profile.cutoff).toBe("HDTV-1080p");
    expect(JSON.parse(profile.format_scores)).toEqual({
      [(
        await db
          .selectFrom("custom_formats")
          .select("id")
          .where("name", "=", "x265")
          .executeTakeFirstOrThrow()
      ).id]: 100,
    });

    const format = await db
      .selectFrom("custom_formats")
      .selectAll()
      .where("name", "=", "x265")
      .executeTakeFirstOrThrow();
    expect(JSON.parse(format.spec).version).toBe(2);

    const indexer = await db
      .selectFrom("indexers")
      .selectAll()
      .where("name", "=", "NZBgeek")
      .executeTakeFirstOrThrow();
    expect(indexer.protocol).toBe("newznab");
    expect(indexer.url).toBe("https://api.nzbgeek.info/api");
    expect(indexer.api_key).toBe("geek-secret");

    const client = await db
      .selectFrom("download_clients")
      .selectAll()
      .where("name", "=", "sab")
      .executeTakeFirstOrThrow();
    expect(client.kind).toBe("sabnzbd");
    expect(client.category).toBe("movies");
    expect(JSON.parse(client.settings)).toEqual({ importedCategory: "imported" });

    const naming = await db
      .selectFrom("app_settings")
      .selectAll()
      .where("key", "like", "naming.%")
      .execute();
    const namingMap = Object.fromEntries(naming.map((n) => [n.key, n.value]));
    expect(namingMap["naming.movieFile"]).toBe("{MovieTitle} ({Year}) - {QualityTitle}");
    expect(namingMap["naming.movieFolder"]).toBe("{MovieTitle} ({Year})");

    const delay = await db.selectFrom("delay_profiles").selectAll().executeTakeFirstOrThrow();
    expect(delay.torrent_delay_minutes).toBe(60);
    expect(delay.preferred_protocol).toBe("usenet");

    // ---- idempotency: everything becomes skip-exists on the second pass ----
    const secondPlan = await planFromArr(db, snapshot, { arrSizePolicy: "native-reviewed" });
    const secondResult = await applyPlan(db, secondPlan);
    expect(secondResult.created).toBe(0);
    expect(secondResult.failed).toEqual([]);
    const movieCount = await db
      .selectFrom("movies")
      .select((eb) => eb.fn.countAll<number>().as("n"))
      .executeTakeFirstOrThrow();
    expect(Number(movieCount.n)).toBe(1);
  });

  it("sonarr: series import carries seasons, episodes and monitor flags", async () => {
    const db = dbCtx.handle.db;
    const snapshot = await readArrSnapshot(appHttp("sonarr"), {
      app: "sonarr",
      url: base,
      apiKey: "k",
    });
    const plan = await planFromArr(db, snapshot, { arrSizePolicy: "native-reviewed" });
    const seriesItem = plan.items.find((i) => i.kind === "series")!;
    expect(seriesItem.provenance).toContain("3 episodes");

    const result = await applyPlan(db, plan);
    expect(result.failed).toEqual([]);

    const series = await db
      .selectFrom("series")
      .selectAll()
      .where("title", "=", "Severance")
      .executeTakeFirstOrThrow();
    const seasons = await db
      .selectFrom("seasons")
      .selectAll()
      .where("series_identity_id", "=", series.identity_id)
      .orderBy("season_number")
      .execute();
    expect(seasons.map((s) => [s.season_number, s.monitored])).toEqual([
      [1, 1],
      [2, 0],
    ]);
    const episodes = await db
      .selectFrom("episodes")
      .selectAll()
      .where("series_identity_id", "=", series.identity_id)
      .execute();
    expect(episodes).toHaveLength(3);
    expect(episodes.find((e) => e.season_number === 2)!.monitored).toBe(0);

    const namingRows = await db
      .selectFrom("app_settings")
      .selectAll()
      .where("key", "=", "naming.episodeFile")
      .execute();
    expect(namingRows[0]!.value).toBe("{SeriesTitle} - {Episodes} - {EpisodeTitle} - {QualityTitle}");
  });

  it("sonarr: carries the series type and fills it in later only where Mediarr has none", async () => {
    const isolated = await createSqliteTestDb();
    try {
      const db = isolated.handle.db;
      const snapshot = await readArrSnapshot(appHttp("sonarr"), { app: "sonarr", url: base, apiKey: "k" });
      snapshot.series = snapshot.series.map((series) => ({ ...series, seriesType: "anime" }));
      const policy = async () => (await db.selectFrom("series").select("monitor_policy")
        .where("title", "=", "Severance").executeTakeFirstOrThrow()).monitor_policy;
      const plan = await planFromArr(db, snapshot, { arrSizePolicy: "native-reviewed" });
      expect((await applyPlan(db, plan)).failed).toEqual([]);
      expect(JSON.parse((await policy())!)).toEqual({ seriesType: "anime" });

      // Imported earlier without a type: the rerun fills it in, keeping other options.
      await db.updateTable("series").set({ monitor_policy: JSON.stringify({ monitorMode: "future" }) }).execute();
      const repair = await planFromArr(db, snapshot, { arrSizePolicy: "native-reviewed" });
      const item = repair.items.find((i) => i.kind === "series")!;
      expect(item.action).toBe("merge");
      expect(item.payload).not.toHaveProperty("sourceProfile");
      const repaired = await applyPlan(db, repair);
      expect(repaired.failed).toEqual([]);
      expect(repaired.merged).toBe(1);
      expect(JSON.parse((await policy())!)).toEqual({ monitorMode: "future", seriesType: "anime" });
      expect(await db.selectFrom("episodes").select("episode_number").execute()).toHaveLength(3);

      // An operator's own type (or a legacy numeric value) is never overwritten.
      for (const stored of [JSON.stringify({ seriesType: "standard" }), "3"]) {
        await db.updateTable("series").set({ monitor_policy: stored }).execute();
        const again = await planFromArr(db, snapshot, { arrSizePolicy: "native-reviewed" });
        expect(again.items.find((i) => i.kind === "series")!.action).toBe("skip-exists");
        expect(await policy()).toBe(stored);
      }
    } finally {
      await isolated.cleanup();
    }
  });

  it("carries donor tags onto movies and series and adds missing ones on a rerun", async () => {
    const isolated = await createSqliteTestDb();
    try {
      const db = isolated.handle.db;
      const tagLabels = async (kind: "movie" | "series") =>
        (await db.selectFrom("resource_tags as rt").innerJoin("compat_tags as t", "t.id", "rt.tag_id")
          .select("t.label").where("rt.resource_ref", "like", `${kind}:%`).execute()).map((row) => row.label).sort();

      const sonarr = await readArrSnapshot(appHttp("sonarr"), { app: "sonarr", url: base, apiKey: "k" });
      sonarr.tags = [{ id: 1, label: "delay" }, { id: 2, label: "kids" }];
      sonarr.series = sonarr.series.map((series) => ({ ...series, tags: [1, 99] }));
      expect((await applyPlan(db, await planFromArr(db, sonarr, { arrSizePolicy: "native-reviewed" }))).failed).toEqual([]);
      expect(await tagLabels("series")).toEqual(["delay"]);

      // A tag added in Sonarr later is added on the rerun; nothing else about the series changes.
      sonarr.series = sonarr.series.map((series) => ({ ...series, tags: [1, 2] }));
      const rerun = await planFromArr(db, sonarr, { arrSizePolicy: "native-reviewed" });
      const item = rerun.items.find((i) => i.kind === "series")!;
      expect([item.action, item.detail]).toEqual(["merge", "adds tags from Sonarr: kids; nothing else changes"]);
      expect(item.payload).not.toHaveProperty("sourceProfile");
      const merged = await applyPlan(db, rerun);
      expect(merged.failed).toEqual([]);
      expect(await tagLabels("series")).toEqual(["delay", "kids"]);
      expect((await planFromArr(db, sonarr, { arrSizePolicy: "native-reviewed" }))
        .items.find((i) => i.kind === "series")!.action).toBe("skip-exists");

      const radarr = await readArrSnapshot(appHttp("radarr"), { app: "radarr", url: base, apiKey: "k" });
      radarr.movies = radarr.movies.map((movie) => ({ ...movie, tags: [1] }));
      expect((await applyPlan(db, await planFromArr(db, radarr, { arrSizePolicy: "native-reviewed" }))).failed).toEqual([]);
      expect(await tagLabels("movie")).toEqual(["seerr"]);
    } finally {
      await isolated.cleanup();
    }
  });

  it("carries donor list exclusions over as global list exclusions, once", async () => {
    const isolated = await createSqliteTestDb();
    try {
      const db = isolated.handle.db;
      const radarr = await readArrSnapshot(appHttp("radarr"), { app: "radarr", url: base, apiKey: "k" });
      radarr.movies = [];
      radarr.listExclusions = [
        { id: 1, tmdbId: 603, movieTitle: "The Matrix", movieYear: 1999 },
        { id: 2, tmdbId: 603, movieTitle: "The Matrix", movieYear: 1999 },
        { id: 3, tmdbId: 0, movieTitle: "Broken" },
      ];
      const plan = await planFromArr(db, radarr);
      const item = plan.items.find((i) => i.kind === "list-exclusions")!;
      expect([item.name, item.action]).toEqual(["1 list exclusions", "create"]);
      expect(plan.unsupported.some((u) => u.area === "list-exclusions")).toBe(true);
      expect((await applyPlan(db, plan)).failed).toEqual([]);
      const rows = await db.selectFrom("list_exclusions").selectAll().execute();
      expect(rows.map((r) => [r.external_key, r.title, r.year, r.source_id, r.reason])).toEqual([
        ["tmdb:603", "The Matrix", 1999, null, "Excluded in Radarr"],
      ]);
      const replay = await planFromArr(db, radarr);
      expect(replay.items.find((i) => i.kind === "list-exclusions")!.action).toBe("skip-exists");
      expect((await applyPlan(db, replay)).failed).toEqual([]);
      expect(await db.selectFrom("list_exclusions").select("id").execute()).toHaveLength(1);

      const sonarr = await readArrSnapshot(appHttp("sonarr"), { app: "sonarr", url: base, apiKey: "k" });
      sonarr.series = [];
      sonarr.listExclusions = [{ id: 1, tvdbId: 385376, title: "Star Wars: The Bad Batch" }];
      expect((await applyPlan(db, await planFromArr(db, sonarr))).failed).toEqual([]);
      expect((await db.selectFrom("list_exclusions").select("external_key").where("external_key", "like", "tvdb:%")
        .executeTakeFirstOrThrow()).external_key).toBe("tvdb:385376");
    } finally {
      await isolated.cleanup();
    }
  });

  it("records the donor's redownload-failed choice in the plan, and only a real boolean", async () => {
    const isolated = await createSqliteTestDb();
    try {
      const db = isolated.handle.db;
      const radarr = await readArrSnapshot(appHttp("radarr"), { app: "radarr", url: base, apiKey: "k" });
      radarr.movies = [];
      radarr.downloadClientConfig = { autoRedownloadFailed: false };
      const plan = await planFromArr(db, radarr);
      expect(plan.redownloadFailed).toBe(false);
      radarr.downloadClientConfig = { autoRedownloadFailed: "yes" };
      expect(await planFromArr(db, radarr)).not.toHaveProperty("redownloadFailed");
      radarr.downloadClientConfig = { autoRedownloadFailed: true };
      expect(planHash(await planFromArr(db, radarr))).not.toBe(planHash(plan));
    } finally {
      await isolated.cleanup();
    }
  });

  it("imports a Sonarr auto-tag rule on a quality profile as a Mediarr tag rule", async () => {
    const isolated = await createSqliteTestDb();
    try {
      const db = isolated.handle.db;
      const sonarr = await readArrSnapshot(appHttp("sonarr"), { app: "sonarr", url: base, apiKey: "k" });
      const donorProfile = Number(sonarr.series[0]!.qualityProfileId);
      sonarr.tags = [{ id: 1, label: "delay" }];
      const rule = (fields: unknown, extra: Record<string, unknown> = {}) => ({
        id: 1, name: "Delay", tags: [1], removeTagsAutomatically: false,
        specifications: [{ implementation: "QualityProfileSpecification", negate: false, required: true, fields }],
        ...extra,
      });
      sonarr.autoTagging = [
        rule([{ name: "value", value: donorProfile }]),
        rule([{ name: "value", value: donorProfile }], { id: 2, name: "Negated", specifications: [
          { implementation: "QualityProfileSpecification", negate: true, fields: [{ name: "value", value: donorProfile }] }] }),
        rule([{ name: "value", value: 9999 }], { id: 3, name: "Unknown profile" }),
      ];
      const plan = await planFromArr(db, sonarr, { arrSizePolicy: "native-reviewed" });
      expect(plan.items.filter((i) => i.kind === "tag-rule")).toHaveLength(1);
      expect(plan.unsupported.filter((u) => u.area === "tag-rule").map((u) => u.name)).toEqual([
        "donor auto-tag rule Negated",
        "donor auto-tag rule Unknown profile",
      ]);
      const result = await applyPlan(db, plan);
      expect(result.failed).toEqual([]);
      const series = await db.selectFrom("series").select("representation_profile_id").executeTakeFirstOrThrow();
      const slots = await db.selectFrom("representation_profiles").select("slots")
        .where("id", "=", series.representation_profile_id!).executeTakeFirstOrThrow();
      const qualityProfileId = (JSON.parse(slots.slots) as { qualityProfileId: string }[])[0]!.qualityProfileId;
      const tag = await db.selectFrom("compat_tags").select("id").where("label", "=", "delay").executeTakeFirstOrThrow();
      const stored = await db.selectFrom("app_settings").select("value").where("key", "=", "tags.profileRules").executeTakeFirstOrThrow();
      expect(JSON.parse(stored.value)).toEqual([{ tagId: tag.id, qualityProfileId }]);
      // A replay adds nothing.
      const replay = await applyPlan(db, await planFromArr(db, sonarr, { arrSizePolicy: "native-reviewed" }));
      expect(replay.failed).toEqual([]);
      expect(JSON.parse((await db.selectFrom("app_settings").select("value").where("key", "=", "tags.profileRules")
        .executeTakeFirstOrThrow()).value)).toHaveLength(1);
    } finally {
      await isolated.cleanup();
    }
  });

  it("skips whole unsupported formats and dependent scored profiles through apply and replay", async () => {
    const isolated = await createSqliteTestDb();
    try {
      const db = isolated.handle.db;
      const snapshot = await readArrSnapshot(appHttp("radarr"), {
        app: "radarr",
        url: base,
        apiKey: "k",
      });
      snapshot.movies = [];
      snapshot.customFormats = [
        ...snapshot.customFormats,
        {
          id: 5,
          name: "HDR",
          specifications: [
            {
              implementation: "ReleaseTitleSpecification",
              required: true,
              fields: [{ name: "value", value: "HDR" }],
            },
          ],
        },
        {
          id: 6,
          name: "equal local",
          specifications: [
            {
              implementation: "ReleaseTitleSpecification",
              required: true,
              fields: [{ name: "value", value: "EQUAL" }],
            },
          ],
        },
        {
          id: 3,
          name: "mixed",
          specifications: [
            {
              implementation: "ReleaseTitleSpecification",
              required: true,
              fields: [{ name: "value", value: "x265" }],
            },
            {
              implementation: "IndexerFlagSpecification",
              required: true,
              fields: [{ name: "value", value: 1 }],
            },
          ],
        },
        {
          id: 4,
          name: "optional alternatives",
          specifications: [
            {
              implementation: "UnknownFlagSpecification",
              required: false,
              fields: [{ name: "value", value: 1 }],
            },
            {
              implementation: "ReleaseTitleSpecification",
              required: true,
              fields: [{ name: "value", value: "x265" }],
            },
            {
              implementation: "ReleaseGroupSpecification",
              required: false,
              fields: [{ name: "value", value: "A" }],
            },
            {
              implementation: "ReleaseGroupSpecification",
              required: false,
              fields: [{ name: "value", value: "B" }],
            },
          ],
        },
      ];
      const baseProfile = snapshot.qualityProfiles[0]!;
      snapshot.qualityProfiles = [
        baseProfile,
        ...[
          { name: "negative mixed", format: 3, formatName: "mixed", score: -1000 },
          { name: "positive optional", format: 4, formatName: "optional alternatives", score: 100 },
          { name: "missing format", format: 999, formatName: "x265", score: -1000 },
          { name: "conflicting HDR", format: 5, formatName: "HDR", score: -1000 },
        ].map(({ name, format, formatName, score }, index) => ({
          ...baseProfile,
          id: 10 + index,
          name,
          formatItems: [{ format, name: formatName, score }],
        })),
      ];
      // An unrelated local format with the blocked donor's name must not rescue its profile.
      const seed = await planFromArr(db, {
        ...snapshot,
        qualityProfiles: [],
        customFormats: [
          {
            id: 3,
            name: "mixed",
            specifications: [
              {
                implementation: "ReleaseTitleSpecification",
                required: true,
                fields: [{ name: "value", value: "LOCAL_ONLY" }],
              },
            ],
          },
        ],
      });
      await applyPlan(db, {
        ...seed,
        items: seed.items.filter((item) => item.kind === "custom-format"),
      });
      const localPlan = await planFromArr(db, {
        ...snapshot,
        qualityProfiles: [],
        customFormats: [
          {
            id: 5,
            name: "HDR",
            specifications: [
              {
                implementation: "ReleaseTitleSpecification",
                required: true,
                fields: [{ name: "value", value: "x265" }],
              },
            ],
          },
          snapshot.customFormats.find((format) => format.id === 6)!,
        ],
      });
      await applyPlan(db, {
        ...localPlan,
        items: localPlan.items.filter((item) => item.kind === "custom-format"),
      });

      for (let pass = 0; pass < 2; pass++) {
        const plan = await planFromArr(db, snapshot, { arrSizePolicy: "native-reviewed" });
        expect(
          plan.items.filter((item) => item.kind === "custom-format").map((item) => item.name)
        ).toEqual(["x265", expect.stringMatching(/^radarr .*#5: HDR$/), "equal local"]);
        expect(plan.items.find((item) => item.name === "equal local")!.action).toBe("skip-exists");
        expect(
          plan.conflicts.some(
            (note) => note.name === "HDR" && note.reason.includes("different or unverifiable")
          )
        ).toBe(false);
        expect(
          plan.items.filter((item) => item.kind === "quality-profile").map((item) => item.name)
        ).toEqual(["HD-1080p", expect.stringMatching(/^radarr .*#13: conflicting HDR$/)]);
        for (const name of ["negative mixed", "positive optional", "missing format"])
          expect(
            plan.unsupported.some(
              (note) => note.name === name && note.reason.includes("profile skipped entirely")
            )
          ).toBe(true);
        for (const name of ["mixed", "optional alternatives"])
          expect(
            plan.unsupported.some(
              (note) => note.name === name && note.reason.includes("custom format skipped entirely")
            )
          ).toBe(true);
        expect((await applyPlan(db, plan)).failed).toEqual([]);
      }
      const profiles = await db
        .selectFrom("quality_profiles")
        .select(["name", "format_scores"])
        .execute();
      expect(profiles).toHaveLength(2);
      expect(
        JSON.parse(profiles.find((profile) => profile.name === "HD-1080p")!.format_scores)
      ).toEqual({
        [(
          await db
            .selectFrom("custom_formats")
            .select("id")
            .where("name", "=", "x265")
            .executeTakeFirstOrThrow()
        ).id]: 100,
      });
      const formats = await db
        .selectFrom("custom_formats")
        .select(["id", "name", "spec"])
        .execute();
      expect(formats.map((format) => format.name).sort()).toEqual([
        "HDR",
        "equal local",
        "mixed",
        expect.stringMatching(/^radarr .*#5: HDR$/),
        "x265",
      ]);
      const donorFormat = formats.find((format) => format.name.endsWith("#5: HDR"))!;
      expect(donorFormat.spec).toContain("HDR");
      expect(
        JSON.parse(
          profiles.find((profile) => profile.name.endsWith("#13: conflicting HDR"))!.format_scores
        )
      ).toEqual({
        [donorFormat.id]: -1000,
      });
      expect(formats.find((format) => format.name === "HDR")!.spec).toContain("x265");
      expect(formats.find((format) => format.name === "mixed")!.spec).toContain("LOCAL_ONLY");
    } finally {
      await isolated.cleanup();
    }
  });
});
