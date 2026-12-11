import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance, InjectOptions } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { IdentityRepository } from "@mediarr/domain";
import { parseJellyfinSessions, parsePlexSessions } from "@mediarr/integrations";
import { registerPrivacyCorrelation } from "@mediarr/jobs";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { judgeDump, parseLogiqxDat } from "./services/gameDat.js";
import { mediaServerRootCoverage, scopeLiveSession } from "./services/mediaServerCoverage.js";
import { recyclePurgeEligibleAt } from "./services/recycleBinOverview.js";

describe("pure helpers", () => {
  it("parses a Logiqx DAT and judges dumps by SHA-1, CRC+size and name", () => {
    const dat = parseLogiqxDat(`<?xml version="1.0"?>
<datafile><header><name>Nintendo - Game Boy</name><version>20261101</version><homepage>No-Intro</homepage></header>
<game name="Tetris (World) (Rev 1)"><rom name="Tetris (World) (Rev 1).gb" size="32768" crc="46DF91AD" sha1="74591CC9501AF93873F9A5D3EB12DA12C0723BBC"/></game>
<game name="Q&amp;A"><rom name="Q&amp;A.gb" size="4" crc="00000001"/></game>
</datafile>`);
    expect(dat).toMatchObject({ name: "Nintendo - Game Boy", version: "20261101", source: "no-intro" });
    expect(dat.roms).toHaveLength(2);
    expect(dat.roms[1]).toMatchObject({ gameName: "Q&A", romName: "Q&A.gb", sha1: null, crc32: "00000001" });
    const rows = dat.roms.map((rom) => ({ dat_name: dat.name, game_name: rom.gameName, rom_name: rom.romName, size_bytes: rom.sizeBytes, crc32: rom.crc32, sha1: rom.sha1 }));
    expect(judgeDump({ name: "x.gb", sizeBytes: 1, crc32: null, sha1: "74591cc9501af93873f9a5d3eb12da12c0723bbc" }, rows).status).toBe("verified");
    expect(judgeDump({ name: "y.gb", sizeBytes: 4, crc32: "00000001", sha1: "ff" }, rows).status).toBe("verified");
    expect(judgeDump({ name: "Tetris (World) (Rev 1).gb", sizeBytes: 32768, crc32: "deadbeef", sha1: "aa" }, rows).status).toBe("mismatch");
    expect(judgeDump({ name: "z.gb", sizeBytes: 9, crc32: "1", sha1: "2" }, rows).status).toBe("unknown");
    expect(() => parseLogiqxDat("clrmamepro ( name x )")).toThrow("not-logiqx");
    expect(() => parseLogiqxDat("<datafile><header><name>x</name></header></datafile>")).toThrow("no-roms");
  });

  it("computes when the daily purge may remove a recycled item", () => {
    const item = { deleted_at: "2026-11-01T00:00:00.000Z", retention_until: "2026-11-05T00:00:00.000Z" };
    expect(recyclePurgeEligibleAt(item, { enabled: true, days: 30 }, false)).toBe("2026-12-01T00:00:00.000Z");
    expect(recyclePurgeEligibleAt({ ...item, retention_until: "2027-01-01T00:00:00.000Z" }, { enabled: true, days: 30 }, false)).toBe("2027-01-01T00:00:00.000Z");
    expect(recyclePurgeEligibleAt(item, { enabled: false, days: 30 }, false)).toBeNull();
    expect(recyclePurgeEligibleAt(item, { enabled: true, days: 30 }, true)).toBeNull();
  });

  it("relates server libraries to root folders through path mappings", () => {
    const report = mediaServerRootCoverage(
      [
        { path: "/data/movies", domain: "movie", label: null },
        { path: "/data/tv", domain: "series", label: null },
        { path: "/data/music", domain: "music", label: null },
      ],
      [
        { id: "1", name: "Films", kind: "show", paths: ["/srv/movies"] },
        { id: "2", name: "Kids", kind: "show", paths: ["/srv/tv/kids"] },
        { id: "3", name: "Photos", kind: "photo", paths: ["/srv/photos"] },
      ],
      [{ mediarrPath: "/data", serverPath: "/srv" }]
    );
    expect(report.roots.map((root) => root.state)).toEqual(["covered", "partial", "unlinked"]);
    expect(report.roots[0]!.libraries[0]!.kindMismatch).toBe(true);
    expect(report.roots[1]!.libraries[0]!.kindMismatch).toBe(false);
    expect(report.otherLibraries.map((library) => library.name)).toEqual(["Photos"]);
    expect(mediaServerRootCoverage([{ path: "/x", domain: null, label: null }], [{ id: "1", name: "A", kind: null, paths: ["/y"] }], []).noOverlap).toBe(true);
  });

  it("normalises Plex and Jellyfin sessions and hides titles outside the privacy scope", () => {
    const [plex] = parsePlexSessions({
      MediaContainer: {
        Metadata: [
          {
            title: "Pilot",
            grandparentTitle: "Show",
            User: { title: "anna" },
            Player: { title: "Living room", state: "playing" },
            Media: [{ videoResolution: "1080", bitrate: 8000, Part: [{ file: "/srv/tv/Show/S01E01.mkv", Stream: [{ streamType: 1, codec: "hevc" }, { streamType: 2, codec: "truehd" }] }] }],
            TranscodeSession: { videoDecision: "transcode", audioDecision: "copy", videoCodec: "h264", subtitleDecision: "burn" },
          },
        ],
      },
    });
    expect(plex).toMatchObject({ user: "anna", decision: "transcode", video: { from: "hevc", to: "h264", transcoded: true }, audio: { transcoded: false }, subtitlesBurnedIn: true, path: "/srv/tv/Show/S01E01.mkv" });
    const [jelly] = parseJellyfinSessions([
      { UserName: "bob", DeviceName: "Phone" },
      { UserName: "bob", DeviceName: "Phone", NowPlayingItem: { Name: "Film", Path: "/media/adult/x.mkv", MediaStreams: [{ Type: "Video", Codec: "av1", Height: 2160 }] }, PlayState: { PlayMethod: "Transcode", IsPaused: true }, TranscodingInfo: { IsVideoDirect: false, VideoCodec: "h264", TranscodeReasons: ["VideoCodecNotSupported"], Bitrate: 12000000 } },
    ]);
    expect(jelly).toMatchObject({ user: "bob", state: "paused", decision: "transcode", resolution: "4k", bitrateKbps: 12000, reasons: ["VideoCodecNotSupported"] });
    const scoped = scopeLiveSession(jelly!, { adultInScope: false, adultRoots: ["/media/adult"], mappings: [] });
    expect(scoped).toMatchObject({ title: null, titleHidden: true, decision: "transcode" });
    expect(scoped).not.toHaveProperty("path");
    expect(scopeLiveSession({ ...jelly!, path: null }, { adultInScope: false, adultRoots: [], mappings: [] }).titleHidden).toBe(true);
    expect(scopeLiveSession(plex!, { adultInScope: false, adultRoots: ["/media/adult"], mappings: [] }).title).toBe("Pilot");
  });
});

describe("integration batch routes", () => {
  let app: FastifyInstance;
  let ctx: TestDbContext;
  let runtime: Runtime;
  let tmp: string;
  let cookie: string;

  beforeEach(async () => {
    tmp = mkdtempSync(path.join(tmpdir(), "mediarr-ux-int-"));
    ctx = await createSqliteTestDb();
    const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: tmp, MEDIARR_LOG_LEVEL: "error" });
    runtime = createRuntime(ctx.handle.db, { pollMs: 25, dataDir: tmp, appConfig: config });
    app = await buildApp({ config, dbHandle: ctx.handle, runtime, webDistDir: path.join(tmp, "no-dist") });
    await app.ready();
    const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "correct-horse-battery" } });
    cookie = `mediarr_session=${setup.cookies.find((item) => item.name === "mediarr_session")!.value}`;
  });

  afterEach(async () => {
    await runtime.stop();
    await app.close();
    await ctx.cleanup();
    rmSync(tmp, { recursive: true, force: true });
  });

  const api = (method: "GET" | "POST" | "PUT", url: string, payload?: unknown) => {
    const options: InjectOptions = { method, url: `/api/v1${url}`, headers: { cookie } };
    if (payload !== undefined) options.payload = payload as Record<string, unknown>;
    return app.inject(options);
  };
  const normal = async () => expect((await api("PUT", "/operations/mode", { mode: "normal" })).statusCode).toBe(200);

  it("lists imported definitions as a searchable catalogue without invalid ones", async () => {
    await normal();
    const yaml = `id: catalogue-fixture
name: Catalogue Fixture
description: A private tracker
language: nl-NL
type: private
protocol: torrent
links: [https://tracker.example/]
settings:
  - name: password
    type: password
caps:
  modes:
    search: [q]
search:
  paths:
    - path: /search
  rows:
    selector: items
  fields:
    title:
      selector: title
`;
    expect((await api("POST", "/indexers/definitions/import", { yaml })).json()).toMatchObject({ valid: true });
    await api("POST", "/indexers/definitions/import", { yaml: "id: broken\nname: [" });
    const catalog = await api("GET", "/indexers/definitions/catalog");
    expect(catalog.statusCode).toBe(200);
    expect(catalog.json()).toEqual({
      entries: [{ id: "catalogue-fixture", name: "Catalogue Fixture", description: "A private tracker", language: "nl-NL", privacy: "private", protocol: "torrent", url: "https://tracker.example/", needsLogin: true, inUse: false }],
    });
  });

  it("shows the recycle bin with purge countdown, without paths of other scopes", async () => {
    const at = new Date(Date.now() - 3 * 86_400_000).toISOString();
    await ctx.handle.db
      .insertInto("recycle_items")
      .values({ id: "r1", original_path: "/library/movies/Film (2020)/Film.mkv", recycle_path: "/library/.mediarr-recycle/r1", size_bytes: 1000, reason: "replaced", deleted_at: at, retention_until: at, restored_at: null, purged_at: null })
      .execute();
    await ctx.handle.db
      .insertInto("recycle_intents")
      .values({ id: "r1", original_path: "/library/movies/Film (2020)/Film.mkv", recycle_path: "/library/.mediarr-recycle/r1", expected: JSON.stringify({ privacyScope: "public" }), sha256: "x", reason: "replaced", created_at: at, state: "completed" })
      .execute();
    await ctx.handle.db
      .insertInto("recycle_items")
      .values({ id: "r2", original_path: "/elsewhere/private.mkv", recycle_path: "/x/.mediarr-recycle/r2", size_bytes: 5, reason: "orphan", deleted_at: at, retention_until: at, restored_at: null, purged_at: null })
      .execute();
    // an adult-scoped item stays out of the list and the totals for a caller outside that scope
    await ctx.handle.db.transaction().execute((trx) => registerPrivacyCorrelation(trx, "r2", "adult"));
    const res = await api("GET", "/storage/recycle-bin");
    expect(res.statusCode).toBe(200);
    const body = res.json() as { count: number; totalBytes: number; items: { name: string; purgeEligibleAt: string }[]; autoPurge: { enabled: boolean } };
    expect(body.autoPurge.enabled).toBe(true);
    expect(body.count).toBe(1);
    expect(body.totalBytes).toBe(1000);
    expect(body.items[0]!.name).toBe("Film.mkv");
    expect(Date.parse(body.items[0]!.purgeEligibleAt)).toBe(Date.parse(at) + 30 * 86_400_000);
    expect(res.body).not.toContain("/library");
    expect(res.body).not.toContain("private.mkv");
  });

  it("lists unmatched games and verifies a dump against an imported DAT, guarded", async () => {
    const db = ctx.handle.db;
    const platformId = randomUUID();
    await db.insertInto("game_platforms").values({ id: platformId, name: "GB", maker: null }).execute();
    const gameId = await new IdentityRepository(db).create("game");
    await db.insertInto("games").values({ identity_id: gameId, title: "Tetris", platform_id: platformId, monitored: 0 }).execute();
    const unmatched = await api("GET", "/games/igdb/unmatched");
    expect(unmatched.json()).toMatchObject({ total: 1, games: [{ id: gameId, title: "Tetris", platform: "GB", searchable: true, blocked: null }] });

    const romPath = path.join(tmp, "Tetris (World).gb");
    writeFileSync(romPath, "rom-bytes");
    const fileId = randomUUID();
    const now = nowIso();
    await db.insertInto("file_assets").values({ id: fileId, path: romPath, size_bytes: 9, mtime: "m1", media_info: null, discovered_at: now, verified_at: null, missing_since: null, created_at: now, updated_at: now, device_id: null, inode: null, link_count: null, quick_hash: null, import_quality: null, import_revision: null, post_processing_until: null }).execute();
    await db.insertInto("game_editions").values({ id: randomUUID(), game_identity_id: gameId, region: null, revision: null, disc_number: null, file_asset_id: fileId, directory_path: null, directory_size_bytes: null }).execute();

    // Observe (deny-all) refuses both mutations before anything is written
    expect((await api("PUT", "/operations/observe", { enabled: true })).statusCode).toBe(200);
    const content = `<datafile><header><name>Nintendo - Game Boy</name><homepage>No-Intro</homepage></header><game name="Tetris (World)"><rom name="Tetris (World).gb" size="9" crc="00000000" sha1="${"0".repeat(40)}"/></game></datafile>`;
    expect((await api("POST", "/games/dats", { fileName: "gb.dat", content })).statusCode).not.toBe(200);
    expect((await api("POST", `/games/${gameId}/dump-check`)).statusCode).not.toBe(202);
    expect(await db.selectFrom("game_dat_files").selectAll().execute()).toEqual([]);
    expect((await api("PUT", "/operations/observe", { enabled: false })).statusCode).toBe(200);

    await normal();
    expect((await api("POST", "/games/dats", { fileName: "x.dat", content: "not a dat" })).json()).toEqual({ ok: false, reason: "not-logiqx" });
    const imported = await api("POST", "/games/dats", { fileName: "gb.dat", content });
    expect(imported.json()).toMatchObject({ ok: true, dat: { name: "Nintendo - Game Boy", romCount: 1, replaced: false, source: "no-intro" } });
    expect((await api("GET", `/games/${gameId}/dump-check`)).json()).toMatchObject({ datCount: 1, rows: [{ state: "not-checked" }] });
    expect((await api("POST", `/games/${gameId}/dump-check`)).statusCode).toBe(202);
    let check: { running: boolean; rows: { state: string; knownName: string | null }[] } = { running: true, rows: [] };
    for (let attempt = 0; attempt < 50 && (check.running || check.rows[0]?.state === "not-checked"); attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      check = (await api("GET", `/games/${gameId}/dump-check`)).json();
    }
    // same file name, other hashes: "different", with the known name
    expect(check.rows[0]).toMatchObject({ state: "mismatch", knownName: "Tetris (World)" });

    // a corrected DAT with the real hashes replaces the old one and verifies without re-hashing
    const sha1 = (await import("node:crypto")).createHash("sha1").update("rom-bytes").digest("hex");
    const fixed = content.replace(`sha1="${"0".repeat(40)}"`, `sha1="${sha1}"`);
    expect((await api("POST", "/games/dats", { fileName: "gb2.dat", content: fixed })).json()).toMatchObject({ ok: true, dat: { replaced: true } });
    expect((await api("GET", `/games/${gameId}/dump-check`)).json()).toMatchObject({ datCount: 1, rows: [{ state: "verified" }] });
  });
});
