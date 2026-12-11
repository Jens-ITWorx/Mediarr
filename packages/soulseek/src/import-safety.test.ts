import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { MusicRepository } from "@mediarr/domain";
import { SoulseekMusicImport } from "./import.js";
import { RemotePathMapper } from "@mediarr/storage";
import { NamingEngine } from "@mediarr/naming";
import { testWriteAuthorizer } from "@mediarr/storage/testing";
import { mintTestCapability } from "@mediarr/effects/testing";

let ctx: TestDbContext;
let temp: string;
let music: MusicRepository;
const bytes = Buffer.from("synthetic music import safety fixture; not real media");

beforeEach(async () => {
  ctx = await createSqliteTestDb();
  music = new MusicRepository(ctx.handle.db);
  temp = mkdtempSync(path.join(tmpdir(), "mediarr-next-music-import-"));
});

afterEach(async () => {
  await ctx.cleanup();
  rmSync(temp, { recursive: true, force: true });
});

async function fixture(title = "Original track", duration = 60) {
  const artist = await music.createArtist({ name: "Synthetic artist" });
  const album = await music.addAlbum(artist, {
    title: "Synthetic album",
    tracks: [{ disc: 1, track: 1, title: "Original track", durationSeconds: 60 }],
  });
  const downloads = path.join(temp, "downloads");
  const batch = path.join(downloads, "batch");
  await mkdir(batch, { recursive: true });
  const source = path.join(batch, `01 ${title}.flac`);
  await writeFile(source, bytes);
  return { ...album, downloads, source, duration };
}

async function runImport(
  target: Awaited<ReturnType<typeof fixture>>,
  duringProbe: () => Promise<void>,
  extra: Pick<
    ConstructorParameters<typeof SoulseekMusicImport>[1],
    "namingEngine" | "authorizeMutate"
  > = {}
) {
  let probeCalls = 0;
  const importer = new SoulseekMusicImport(ctx.handle.db, {
    authorizeWrite: testWriteAuthorizer(),
    authorizeMutate: () => mintTestCapability("DB_MUTATE", "test.music-import-safety"),
    importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
    musicLibraryRoot: path.join(temp, "library"),
    pathMapper: new RemotePathMapper([
      { remotePrefix: target.downloads, localPrefix: target.downloads },
    ]),
    ffprobeRunner: async () => {
      probeCalls++;
      await duringProbe();
      return JSON.stringify({
        format: { format_name: "flac", duration: String(target.duration) },
        streams: [{ codec_type: "audio", codec_name: "flac", channels: 2 }],
      });
    },
    ...extra,
  });
  const outcome = await importer
    .importAlbumTransfer({
      resourceRef: `album:${target.albumId}`,
      albumIdentityId: target.albumId,
      completedPath: "batch",
      policy: { requireLossless: true, preserveSource: false },
    })
    .then(
      (result) => ({ result, error: null }),
      (error: unknown) => ({ result: null, error })
    );
  const assets = await ctx.handle.db.selectFrom("file_assets").selectAll().execute();
  const mappings = await ctx.handle.db.selectFrom("track_file_mappings").selectAll().execute();
  const plans = await ctx.handle.db.selectFrom("import_plans").selectAll().execute();
  const operations = await ctx.handle.db.selectFrom("file_operations").selectAll().execute();
  console.info("synthetic-import-observation", {
    status: outcome.result?.status,
    error: outcome.error instanceof Error ? outcome.error.message : outcome.error,
    sourceExists: existsSync(target.source),
    assets: assets.length,
    mappings: mappings.length,
    planStatuses: plans.map((plan) => plan.status),
    plannedStrategies: plans.flatMap((plan) =>
      JSON.parse(plan.plan).files.map((file: { strategy: string }) => file.strategy)
    ),
    donePlacements: operations.filter((op) => op.kind === "place" && op.state === "done").length,
  });
  return { ...outcome, probeCalls, assets, mappings, plans, operations };
}

describe("Music import target admission before filesystem effects", () => {
  it.each(["missing canonical", "missing measured"])(
    "refuses numbered wrong titles with %s duration before journal writes",
    async (kind) => {
      const target = await fixture(
        "Wrong Artist Wrong Album",
        kind === "missing measured" ? Number.NaN : 60
      );
      if (kind === "missing canonical")
        await ctx.handle.db
          .updateTable("tracks")
          .set({ duration_seconds: null })
          .where("id", "in", target.trackIds)
          .execute();
      const observed = await runImport(target, async () => undefined);
      expect(observed.result?.fulfilled).toHaveLength(0);
      expect(observed.result?.rejected[0]?.reason).toContain("no matching wanted track");
      expect(observed.assets).toHaveLength(0);
      expect(observed.mappings).toHaveLength(0);
      expect(observed.plans).toHaveLength(0);
      expect(existsSync(target.source)).toBe(true);
    }
  );
  it("does not let a coincident number and duration steal another canonical title", async () => {
    const target = await fixture("Other track", 60);
    const original = await ctx.handle.db
      .selectFrom("tracks")
      .selectAll()
      .where("id", "=", target.trackIds[0]!)
      .executeTakeFirstOrThrow();
    const otherId = randomUUID();
    await ctx.handle.db
      .insertInto("tracks")
      .values({
        ...original,
        id: otherId,
        track_number: 2,
        title: "Other track",
        duration_seconds: null,
      })
      .execute();
    const observed = await runImport(target, async () => undefined);
    expect(observed.result?.fulfilled.map((track) => track.trackId)).toEqual([otherId]);
    expect(observed.mappings.map((mapping) => mapping.track_id)).toEqual([otherId]);
  });
  it("retains canonical Unicode title evidence without known duration", async () => {
    const target = await fixture("\u6771\u4eac\u306e\u591c", Number.NaN);
    await ctx.handle.db
      .updateTable("tracks")
      .set({ title: "\u6771\u4eac\u306e\u591c", duration_seconds: null })
      .where("id", "in", target.trackIds)
      .execute();
    const observed = await runImport(target, async () => undefined);
    expect(observed.result?.fulfilled).toHaveLength(1);
    expect(observed.mappings).toHaveLength(1);
  });

  it("plans new imports with the three saved Music naming templates", async () => {
    const target = await fixture();
    const templates = {
      artistFolder: "Managed {Artist}",
      albumFolder: "Managed {Album}",
      trackFile: "Managed {Disc:0}-{Track:00} {Title}",
    };
    for (const [key, value] of Object.entries(templates))
      await ctx.handle.db
        .insertInto("app_settings")
        .values({ key: `naming.${key}`, value, updated_at: new Date().toISOString() })
        .execute();
    const observed = await runImport(target, async () => undefined);
    const expected = new NamingEngine({ templates })
      .track({
        artist: "Synthetic artist",
        album: "Synthetic album",
        disc: 1,
        track: 1,
        title: "Original track",
        extension: ".flac",
      })
      .fullPath(path.join(temp, "library"));
    expect(observed.error).toBeNull();
    expect(observed.plans).toHaveLength(1);
    expect(JSON.parse(observed.plans[0]!.plan).files[0].targetPath).toBe(expected);
  });
  it("refuses a saved template change during probing before planning or placement", async () => {
    const target = await fixture();
    await ctx.handle.db
      .insertInto("app_settings")
      .values({
        key: "naming.albumFolder",
        value: "Before {Album}",
        updated_at: new Date().toISOString(),
      })
      .execute();
    const observed = await runImport(target, async () => {
      await ctx.handle.db
        .updateTable("app_settings")
        .set({ value: "After {Album}" })
        .where("key", "=", "naming.albumFolder")
        .execute();
    });
    expect(observed.error).toBeNull();
    expect(observed.plans).toEqual([]);
    expect(observed.assets).toEqual([]);
    expect(observed.mappings).toEqual([]);
    expect(await readFile(target.source)).toEqual(bytes);
  });
  it("rolls back a template change during new-plan mutation admission", async () => {
    const target = await fixture();
    await ctx.handle.db
      .insertInto("app_settings")
      .values({
        key: "naming.albumFolder",
        value: "Before {Album}",
        updated_at: new Date().toISOString(),
      })
      .execute();
    let changed = false;
    const observed = await runImport(target, async () => undefined, {
      authorizeMutate: async (trx) => {
        if (trx?.isTransaction && !changed) {
          changed = true;
          await trx
            .updateTable("app_settings")
            .set({ value: "During {Album}" })
            .where("key", "=", "naming.albumFolder")
            .execute();
        }
        return mintTestCapability("DB_MUTATE", "test.music-import-safety");
      },
    });
    expect(changed).toBe(true);
    expect(observed.plans).toEqual([]);
    expect(observed.assets).toEqual([]);
    expect(observed.mappings).toEqual([]);
    expect(
      (
        await ctx.handle.db
          .selectFrom("app_settings")
          .select("value")
          .where("key", "=", "naming.albumFolder")
          .executeTakeFirstOrThrow()
      ).value
    ).toBe("Before {Album}");
    expect(await readFile(target.source)).toEqual(bytes);
  });
  it("keeps an explicit injected naming engine ahead of stored templates", async () => {
    const target = await fixture();
    await ctx.handle.db
      .insertInto("app_settings")
      .values({
        key: "naming.albumFolder",
        value: "Stored {Album}",
        updated_at: new Date().toISOString(),
      })
      .execute();
    const observed = await runImport(target, async () => undefined, {
      namingEngine: new NamingEngine({ templates: { albumFolder: "Injected {Album}" } }),
    });
    expect(observed.plans).toHaveLength(1);
    expect(JSON.parse(observed.plans[0]!.plan).files[0].targetPath).toContain(
      "Injected Synthetic album"
    );
  });
  it("includes the exact edition in new planning without changing retained sources", async () => {
    const target = await fixture();
    await ctx.handle.db
      .updateTable("album_editions")
      .set({ name: "Deluxe" })
      .where("id", "=", target.editionId)
      .execute();
    const observed = await runImport(target, async () => undefined);
    expect(observed.error).toBeNull();
    const expected = new NamingEngine()
      .track({
        artist: "Synthetic artist",
        album: "Synthetic album",
        edition: "Deluxe",
        disc: 1,
        track: 1,
        title: "Original track",
        extension: ".flac",
      })
      .fullPath(path.join(temp, "library"));
    expect(observed.plans).toHaveLength(1);
    expect(JSON.parse(observed.plans[0]!.plan).files[0].targetPath).toBe(expected);
  });
  it("refuses an edition-name change during probing before any placement", async () => {
    const target = await fixture();
    await ctx.handle.db
      .updateTable("album_editions")
      .set({ name: "Deluxe" })
      .where("id", "=", target.editionId)
      .execute();
    const observed = await runImport(target, async () => {
      await ctx.handle.db
        .updateTable("album_editions")
        .set({ name: "Newer edition" })
        .where("id", "=", target.editionId)
        .execute();
    });
    expect(observed.error).toBeNull();
    expect(observed.plans).toEqual([]);
    expect(observed.assets).toEqual([]);
    expect(observed.mappings).toEqual([]);
    expect(await readFile(target.source)).toEqual(bytes);
  });
  for (const mutation of ["replace", "edit"] as const) {
    it(`refuses stale ${mutation} during probe without consuming the source or creating canonical inventory`, async () => {
      const target = await fixture();
      let postMutationTracks: unknown;
      const observed = await runImport(target, async () => {
        if (mutation === "replace") {
          expect(
            await music.replaceEditionTracks(
              target.editionId,
              [{ disc: 1, track: 1, title: "Replacement track", durationSeconds: 61 }],
              { externalReleaseId: "replacement-release", name: "Replacement edition" }
            )
          ).toMatchObject({ replaced: true });
        } else {
          await ctx.handle.db
            .updateTable("tracks")
            .set({ title: "New operator title", duration_seconds: 61 })
            .where("album_edition_id", "=", target.editionId)
            .execute();
        }
        postMutationTracks = await ctx.handle.db.selectFrom("tracks").selectAll().execute();
      });
      expect(observed.probeCalls).toBe(1);
      expect
        .soft(observed.error, "stale evidence must be a controlled refusal, not a late FK failure")
        .toBeNull();
      expect.soft(observed.result?.status).toBe("failed");
      expect.soft(observed.result?.reason ?? "").toMatch(/stale|changed|review/i);
      expect
        .soft(existsSync(target.source), "download source must survive stale admission")
        .toBe(true);
      if (existsSync(target.source)) expect(await readFile(target.source)).toEqual(bytes);
      expect
        .soft(observed.assets, "no canonical asset before current target admission")
        .toEqual([]);
      expect.soft(observed.mappings, "no stale canonical track assignment").toEqual([]);
      expect
        .soft(
          observed.operations.filter(
            (op) =>
              op.state === "done" &&
              ["place", "copy", "hardlink", "reflink", "unlink"].includes(op.kind)
          ),
          "no source-consuming or placing filesystem operations"
        )
        .toEqual([]);
      expect
        .soft(
          observed.operations.some(
            (op) => op.kind === "place" && op.target_path !== null && existsSync(op.target_path)
          ),
          "no physical destination from stale evidence"
        )
        .toBe(false);
      expect
        .soft(await ctx.handle.db.selectFrom("tracks").selectAll().execute())
        .toEqual(postMutationTracks);
    });
  }

  it("does not silently widen album import targets to an unselected alternate edition", async () => {
    const target = await fixture("Alternate track", 90);
    const db = ctx.handle.db;
    const originalEdition = await db
      .selectFrom("album_editions")
      .selectAll()
      .where("id", "=", target.editionId)
      .executeTakeFirstOrThrow();
    const alternateId = randomUUID();
    await db
      .insertInto("album_editions")
      .values({
        ...originalEdition,
        id: alternateId,
        name: "Unselected alternate",
        is_default: 0,
      })
      .execute();
    const originalTrack = await db
      .selectFrom("tracks")
      .selectAll()
      .where("album_edition_id", "=", target.editionId)
      .executeTakeFirstOrThrow();
    await db
      .insertInto("tracks")
      .values({
        ...originalTrack,
        id: randomUUID(),
        album_edition_id: alternateId,
        title: "Alternate track",
        duration_seconds: 90,
      })
      .execute();
    const observed = await runImport(target, async () => undefined);
    expect.soft(observed.error).toBeNull();
    expect
      .soft(
        observed.result?.status,
        "one default edition is not permission to import another edition"
      )
      .toBe("failed");
    expect.soft(observed.mappings).toEqual([]);
    expect.soft(observed.assets).toEqual([]);
    expect.soft(existsSync(target.source)).toBe(true);
  });
});
