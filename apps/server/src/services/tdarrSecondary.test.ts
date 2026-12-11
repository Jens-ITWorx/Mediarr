import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import {
  FileAssetRepository,
  MovieRepository,
  RepresentationProfileRepository,
} from "@mediarr/domain";
import { statIdentity } from "@mediarr/storage";
import {
  collectSecondaries,
  requestSecondary,
  secondaryEligibility,
  enqueueEligibleSecondaries,
  type TdarrSecondaryDeps,
} from "./tdarrSecondary.js";

/** Master TODO 49 — Tdarr makes a secondary version; Tdarr never touches the library. */
let ctx: TestDbContext;
let dir: string;
beforeEach(async () => {
  ctx = await createSqliteTestDb();
  dir = await mkdtemp(path.join(tmpdir(), "mediarr-tdarr-"));
});
afterEach(async () => {
  await ctx.cleanup();
  await rm(dir, { recursive: true, force: true });
});

async function fixture() {
  const db = ctx.handle.db;
  await new RepresentationProfileRepository(db).create({
    name: "Dual",
    domain: "movie",
    isDefault: true,
    slots: [
      {
        key: "2160p",
        label: "2160p",
        qualityProfileId: null,
        rootFolderId: null,
        clientTag: null,
        required: true,
      },
      {
        key: "compat",
        label: "Compat",
        qualityProfileId: null,
        rootFolderId: null,
        clientTag: null,
        required: false,
      },
    ],
  });
  const movies = new MovieRepository(db);
  const movieId = await movies.create({ title: "Dune", year: 2021, status: "released" });
  const library = path.join(dir, "library", "Dune (2021)");
  await mkdir(library, { recursive: true });
  const primary = path.join(library, "Dune (2021).mkv");
  await writeFile(primary, "primary-bytes");
  const file = await new FileAssetRepository(db).upsertByPath({
    path: primary,
    ...(await statIdentity(primary)),
  });
  const movie = await movies.get(movieId);
  await movies.attachFile(movie!.editions[0]!.id, file.id);
  return { db, movieId, primary };
}

function deps(db: TdarrSecondaryDeps["db"], over: Partial<TdarrSecondaryDeps> = {}) {
  const scans: { libraryId: string; paths: string[] }[] = [];
  const imports: { movieId: string; slotKey: string; sourcePath: string }[] = [];
  let clock = Date.parse("2026-10-24T10:00:00Z");
  const value: TdarrSecondaryDeps = {
    db,
    integrationId: "tdarr-1",
    settings: {
      libraryId: "lib-mediarr",
      slotKey: "compat",
      stageDir: path.join(dir, "stage"),
      tdarrStageDir: "/mnt/mediarr-stage",
      outputDir: path.join(dir, "out"),
    },
    requestScan: async (libraryId, paths) => {
      scans.push({ libraryId, paths });
    },
    authorizeWrite: async () => undefined,
    analyze: async () => ({ video: { codec: "hevc", width: 1920, height: 1080 } }) as never,
    importIntoSlot: async (input) => {
      imports.push(input);
      return { status: "imported", reason: null, fileAssetId: "imported-file" };
    },
    now: () => new Date(clock),
    ...over,
  };
  return { value, scans, imports, tick: (ms: number) => (clock += ms) };
}

describe("Tdarr secondary representations", () => {
  it("walks past 500 early movies and retains a failed enqueue for the next bounded pass", async () => {
    const { db, movieId, primary } = await fixture();
    const at = new Date().toISOString();
    const laterId = "ffffffff-ffff-4fff-bfff-ffffffffffff";
    const original = await db.selectFrom("movies").selectAll().where("identity_id", "=", movieId).executeTakeFirstOrThrow();
    const ids = Array.from({ length: 500 }, (_, index) => `00000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`);
    for (let offset = 0; offset < ids.length; offset += 100) {
      const batch = ids.slice(offset, offset + 100);
      await db.insertInto("media_identities").values(batch.map((id) => ({ id, kind: "movie" as const, created_at: at, updated_at: at }))).execute();
      // No edition/file: these are proven ineligible, but cannot monopolise every sweep forever.
      await db.insertInto("movies").values(batch.map((identity_id) => ({ ...original, identity_id }))).execute();
    }
    await db.insertInto("media_identities").values({ id: laterId, kind: "movie", created_at: at, updated_at: at }).execute();
    await db.insertInto("movies").values({ ...original, identity_id: laterId }).execute();
    await db.insertInto("movie_editions").values({ id: laterId, movie_identity_id: laterId, name: null, is_default: 1, created_at: at }).execute();
    const asset = await db.selectFrom("file_assets").select("id").where("path", "=", primary).executeTakeFirstOrThrow();
    await db.insertInto("movie_edition_files").values({ edition_id: laterId, file_asset_id: asset.id }).execute();
    const d = deps(db);
    const accepted: string[] = [];
    const first = await enqueueEligibleSecondaries(d.value, async (id) => { accepted.push(id); });
    expect(first.scanned).toBe(500);
    expect(accepted).not.toContain(laterId);
    await expect(enqueueEligibleSecondaries(d.value, async () => { throw new Error("queue unavailable"); })).rejects.toThrow("queue unavailable");
    const held = await db.selectFrom("app_settings").select("value").where("key", "=", "tdarr.secondary.cursor:tdarr-1").executeTakeFirstOrThrow();
    expect(JSON.parse(held.value).after).not.toBe(laterId);
    await enqueueEligibleSecondaries(d.value, async (id) => { accepted.push(id); });
    expect(accepted.filter((id) => id === laterId)).toHaveLength(1);
  });
  it.each(["TdarrCacheFile", "tdarrcachefile"])(
    "ignores a stable %s intermediate and waits for the final output to stabilize",
    async (marker) => {
      const { db, movieId, primary } = await fixture();
      let analyses = 0;
      const d = deps(db, {
        analyze: async () => {
          analyses++;
          return { video: { codec: "mpeg4", width: 640, height: 360 } } as never;
        },
      });
      const { derivationId } = await requestSecondary(d.value, movieId);
      const outputDir = path.join(dir, "out", derivationId!);
      await mkdir(outputDir, { recursive: true });
      const temporary = path.join(outputDir, `000-${marker}-worker.mkv`);
      await writeFile(temporary, "unfinished-transcode");
      await collectSecondaries(d.value);
      d.tick(3 * 60 * 1000);
      expect(await collectSecondaries(d.value)).toEqual({ checked: 1, imported: 0, failed: 0 });
      expect(analyses).toBe(0);
      expect(d.imports).toEqual([]);
      expect(
        await db.selectFrom("tdarr_derivations").select("output_path").executeTakeFirstOrThrow()
      ).toEqual({ output_path: null });

      // A leftover intermediate must neither be imported nor hide a real final result.
      const final = path.join(outputDir, "Dune (2021).mkv");
      await writeFile(final, "converted-final");
      await collectSecondaries(d.value);
      d.tick(119_999);
      expect((await collectSecondaries(d.value)).imported).toBe(0);
      d.tick(1);
      expect((await collectSecondaries(d.value)).imported).toBe(1);
      expect(d.imports).toEqual([
        { movieId, slotKey: "compat", sourcePath: final, correlationId: `tdarr:${derivationId}` },
      ]);
      expect(analyses).toBe(1);
      expect(await readFile(primary, "utf8")).toBe("primary-bytes");
      expect(await readFile(temporary, "utf8")).toBe("unfinished-transcode");
    }
  );

  it("stages a hardlink, waits for a stable output, verifies it and imports into the slot", async () => {
    const { db, movieId, primary } = await fixture();
    const d = deps(db);
    expect((await secondaryEligibility(db, d.value.settings, movieId)).eligible).toBe(true);
    const requested = await requestSecondary(d.value, movieId);
    expect(requested.status).toBe("requested");
    const id = requested.derivationId!;
    expect(d.scans).toEqual([
      { libraryId: "lib-mediarr", paths: [`/mnt/mediarr-stage/${id}/Dune (2021).mkv`] },
    ]);
    const staged = path.join(dir, "stage", id, "Dune (2021).mkv");
    expect(await readFile(staged, "utf8")).toBe("primary-bytes");
    // a second request while one is in flight is refused
    expect((await requestSecondary(d.value, movieId)).status).toBe("refused");

    // no output yet: nothing happens
    expect(await collectSecondaries(d.value)).toEqual({ checked: 1, imported: 0, failed: 0 });
    const outDir = path.join(dir, "out", id);
    await mkdir(outDir, { recursive: true });
    await writeFile(path.join(outDir, "Dune (2021).mkv"), "converted");
    // first sighting only records it; it must stay stable before import
    await collectSecondaries(d.value);
    expect(d.imports).toEqual([]);
    d.tick(3 * 60 * 1000);
    expect(await collectSecondaries(d.value)).toEqual({ checked: 1, imported: 1, failed: 0 });
    expect(d.imports[0]).toMatchObject({ movieId, slotKey: "compat" });
    // staging removed, the primary untouched
    await expect(stat(path.join(dir, "stage", id))).rejects.toThrow();
    expect(await readFile(primary, "utf8")).toBe("primary-bytes");
    const row = await db.selectFrom("tdarr_derivations").selectAll().executeTakeFirstOrThrow();
    expect(row).toMatchObject({ state: "imported", imported_file_asset_id: "imported-file" });
  });

  it("refuses movies without the slot and fails an unreadable output", async () => {
    const { db, movieId } = await fixture();
    const noSlot = deps(db);
    noSlot.value.settings = { ...noSlot.value.settings, slotKey: "720p" };
    expect((await requestSecondary(noSlot.value, movieId)).status).toBe("refused");

    const d = deps(db, { analyze: async () => ({ video: null }) as never });
    const { derivationId } = await requestSecondary(d.value, movieId);
    const outDir = path.join(dir, "out", derivationId!);
    await mkdir(outDir, { recursive: true });
    await writeFile(path.join(outDir, "broken.mkv"), "x");
    await collectSecondaries(d.value);
    d.tick(3 * 60 * 1000);
    expect(await collectSecondaries(d.value)).toEqual({ checked: 1, imported: 0, failed: 1 });
    expect(d.imports).toEqual([]);
  });
});
