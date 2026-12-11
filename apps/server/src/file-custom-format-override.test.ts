import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { MovieRepository, SeriesRepository } from "@mediarr/domain";
import { AcquisitionOrchestrator } from "@mediarr/acquisition";
import { AdapterRegistry, ClientRouter } from "@mediarr/download-clients";
import { SearchPlanner } from "@mediarr/indexers";
import { EventLog } from "@mediarr/jobs";
import { RecycleBin } from "@mediarr/storage";
import { testRecycler } from "@mediarr/storage/testing";
import type { DecisionPolicy } from "@mediarr/release-engine";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

let app: FastifyInstance, dbCtx: TestDbContext, runtime: Runtime, tmp: string, cookie: string;

const asset = async (name: string) => {
  const id = randomUUID();
  const now = nowIso();
  await dbCtx.handle.db
    .insertInto("file_assets")
    .values({
      id,
      path: path.join(tmp, name),
      size_bytes: 100,
      mtime: null,
      media_info: null,
      discovered_at: now,
      verified_at: null,
      missing_since: null,
      created_at: now,
      updated_at: now,
      device_id: "1",
      inode: randomUUID(),
      link_count: 1,
      quick_hash: "hash",
      import_quality: "WEBDL-1080p",
      post_processing_until: null,
    })
    .execute();
  return id;
};
const format = async (name: string, spec: unknown, mediaDomains: string[] | null = null) => {
  const id = randomUUID();
  await dbCtx.handle.db
    .insertInto("custom_formats")
    .values({
      id,
      name,
      spec: JSON.stringify(spec),
      media_domains: mediaDomains ? JSON.stringify(mediaDomains) : null,
      trash_id: null,
      created_at: nowIso(),
      updated_at: nowIso(),
    })
    .execute();
  return id;
};
const call = (method: "GET" | "PUT" | "DELETE", id: string, payload?: unknown) =>
  app.inject({
    method,
    url: `/api/v1/library/files/${id}/custom-formats`,
    headers: { cookie },
    ...(payload ? { payload: payload as never } : {}),
  });
const titleFormat = (pattern: string) => ({ conditions: [{ type: "title", patterns: [pattern] }] });

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-custom-formats-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tmp,
    MEDIARR_LOG_LEVEL: "error",
  });
  runtime = createRuntime(dbCtx.handle.db, { dataDir: tmp });
  app = await buildApp({
    config,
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
  cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
}, 120_000);
afterAll(async () => {
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

describe("file custom-format override", () => {
  it("corrects, audits and clears the custom formats of a file, bound to its bytes and gated", async () => {
    const db = dbCtx.handle.db;
    const hdr = await format("HDR", titleFormat("\\bHDR\\b"));
    const atmos = await format("Atmos", titleFormat("\\bAtmos\\b"), ["movie"]);
    const musicOnly = await format("FLAC", titleFormat("\\bFLAC\\b"), ["music"]);
    const movies = new MovieRepository(db);
    const movieId = await movies.create({ title: "Format Fixture", year: 2001 });
    const edition = (await movies.get(movieId))!.editions[0]!;
    const file = await asset("Format.Fixture.2001.1080p.HDR.WEB-DL.mkv");
    await movies.attachFile(edition.id, file);

    const read = await call("GET", file);
    expect(read.statusCode, read.body).toBe(200);
    const body = read.json() as {
      formats: { id: string; name: string }[];
      parsedFormatIds: string[];
      override: unknown;
    };
    // a music-only format does not apply to a movie file
    expect(body.formats.map((f) => f.id).sort()).toEqual([hdr, atmos].sort());
    expect(body.parsedFormatIds).toEqual([hdr]);
    expect(body.override).toBeNull();

    await runtime.mode.setObserve(true);
    expect((await call("PUT", file, { formatIds: [hdr], reason: "Checked" })).statusCode).toBe(
      503
    );
    await runtime.mode.setObserve(false);

    expect((await call("PUT", file, { formatIds: [hdr], reason: "x" })).statusCode).toBe(400);
    expect(
      (await call("PUT", file, { formatIds: [musicOnly], reason: "Wrong domain" })).statusCode
    ).toBe(400);
    const set = await call("PUT", file, { formatIds: [atmos, hdr, hdr], reason: "Has Atmos" });
    expect(set.statusCode, set.body).toBe(200);
    expect(set.json()).toMatchObject({
      override: { formatIds: [atmos, hdr].sort(), reason: "Has Atmos" },
    });

    // New bytes at the same path drop the correction.
    await db.updateTable("file_assets").set({ quick_hash: "other" }).where("id", "=", file).execute();
    expect((await call("GET", file)).json()).toMatchObject({ override: null });
    await db.updateTable("file_assets").set({ quick_hash: "hash" }).where("id", "=", file).execute();

    const cleared = await call("DELETE", file);
    expect(cleared.json()).toMatchObject({ override: null });
    expect((await call("DELETE", file)).statusCode).toBe(409);
    const events = await db
      .selectFrom("events")
      .select("type")
      .where("resource_ref", "=", `file:${file}`)
      .execute();
    expect(events.map((e) => e.type).sort()).toEqual([
      "file.custom_formats_overridden",
      "file.custom_formats_override_cleared",
    ]);
  });

  it("refuses files outside Movie/Series", async () => {
    const file = await asset("Unlinked.mkv");
    expect((await call("GET", file)).statusCode).toBe(400);
  });

  it("gives upgrade decisions the corrected format score of the current file", async () => {
    const db = dbCtx.handle.db;
    const hdr = await format("HDR10", titleFormat("\\bHDR10\\b"));
    const dv = await format("DV", titleFormat("\\bDV\\b"), ["series"]);
    const orchestrator = new AcquisitionOrchestrator({
      db,
      planner: new SearchPlanner(db, () => {
        throw Error("no search expected");
      }),
      clientRouter: new ClientRouter(db, new AdapterRegistry()),
      events: new EventLog(db),
      acquisitionCapability: async () => {
        throw Error("no dispatch expected");
      },
      filesystemWriteCapability: async () => {
        throw Error("no import expected");
      },
      resolveDownloadOutputPath: async () => {
        throw Error("no import expected");
      },
      libraryRoots: { movie: "/unused/movie", series: "/unused/series" },
      importPolicy: { preferHardlink: false, allowReflink: false, allowMove: false },
      recycleBin: testRecycler(new RecycleBin(db, "/unused/recycle")),
    });
    const policy = {
      formats: [
        { id: hdr, name: "HDR10", spec: titleFormat("\\bHDR10\\b") },
        { id: dv, name: "DV", spec: titleFormat("\\bDV\\b"), mediaDomains: ["series"] },
      ],
      formatScores: { [hdr]: 100, [dv]: 50 },
    } as unknown as DecisionPolicy;

    const movies = new MovieRepository(db);
    const movieId = await movies.create({ title: "Score Fixture", year: 2002 });
    const movieFile = await asset("Score.Fixture.2002.1080p.WEB-DL.mkv");
    await movies.attachFile((await movies.get(movieId))!.editions[0]!.id, movieFile);
    const series = new SeriesRepository(db);
    const seriesId = await series.create({ title: "Score Show", year: 2002 });
    await series.addSeason(seriesId, 1);
    const episode = await series.addEpisode(seriesId, {
      seasonNumber: 1,
      episodeNumber: 1,
      title: "Pilot",
    });
    const episodeFile = await asset("Score.Show.S01E01.1080p.WEB-DL.mkv");
    await series.mapFileToEpisodes(episodeFile, [episode]);

    const score = async (ref: string) =>
      (await orchestrator.resolveTarget(ref, null, policy))?.target.currentFormatScore;
    // Unknown without a correction: format-score upgrades stay conservative.
    expect(await score(`movie:${movieId}`)).toBeUndefined();
    expect(await score(`episode:${episode}`)).toBeUndefined();

    for (const file of [movieFile, episodeFile])
      expect(
        (await call("PUT", file, { formatIds: [hdr, dv].filter((id) => id !== dv || file === episodeFile), reason: "Checked the stream" })).statusCode
      ).toBe(200);
    expect(await score(`movie:${movieId}`)).toBe(100);
    expect(await score(`episode:${episode}`)).toBe(150);
    // A correction to "no formats" is a known score of zero.
    await call("PUT", movieFile, { formatIds: [], reason: "Plain SDR" });
    expect(await score(`movie:${movieId}`)).toBe(0);
    // Changed bytes make the score unknown again.
    await db
      .updateTable("file_assets")
      .set({ size_bytes: 101 })
      .where("id", "=", movieFile)
      .execute();
    expect(await score(`movie:${movieId}`)).toBeUndefined();
    // Without a policy there is nothing to score against.
    expect(
      (await orchestrator.resolveTarget(`episode:${episode}`))?.target.currentFormatScore
    ).toBeUndefined();
  });
});
