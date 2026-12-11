import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { MovieRepository } from "./movies.js";
import {
  MovieRepresentationRepository,
  RepresentationProfileRepository,
  RootFolderRepository,
} from "./representations.js";

let ctx: TestDbContext;

beforeEach(async () => {
  ctx = await createSqliteTestDb();
  for (const id of ["qp-hd", "qp-uhd"]) {
    await ctx.handle.db.insertInto("quality_profiles").values({
      id, name: id, items: "[]", cutoff: "SD", upgrades_allowed: 1,
      min_format_score: 0, cutoff_format_score: null, format_scores: "{}", size_limits: "{}",
      created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
    }).execute();
  }
});
afterEach(async () => {
  await ctx.cleanup();
});

describe("RootFolderRepository", () => {
  it("creates idempotently per (domain, path) and lists by domain", async () => {
    const repo = new RootFolderRepository(ctx.handle.db);
    const a = await repo.create({ domain: "movie", path: "/data/movies", label: "Movies" });
    const again = await repo.create({ domain: "movie", path: "/data/movies", label: "Movies (dup)" });
    expect(again).toBe(a); // same (domain, path) → same id
    await repo.create({ domain: "movie", path: "/data/movies-4k", label: "Movies 4K" });
    await repo.create({ domain: "series", path: "/data/tv", label: "TV" });
    expect((await repo.list("movie")).map((r) => r.label).sort()).toEqual(["Movies", "Movies 4K"]);
    expect((await repo.defaultFor("series"))?.path).toBe("/data/tv");
  });
});

describe("RepresentationProfileRepository", () => {
  it("preserves explicit Music goals and refuses goals on video slots atomically", async () => {
    const repo = new RepresentationProfileRepository(ctx.handle.db);
    const goal = { version: 1 as const, tier: "lossless" as const, codec: "flac" };
    const slot = { key: "flac", label: "FLAC", qualityProfileId: null, rootFolderId: null, clientTag: null, required: true, audioTarget: goal };
    const music = await repo.create({ name: "Explicit audio", domain: "music", slots: [slot] });
    expect((await repo.get(music))?.slots[0]?.audioTarget).toEqual(goal);
    await expect(repo.create({ name: "Invalid video", domain: "movie", slots: [slot] })).rejects.toThrow(/audio targets/);
    await expect(repo.update(music, { slots: [{ ...slot, qualityProfileId: "qp-hd" }] })).rejects.toThrow(/audio targets/);
    expect((await repo.get(music))?.slots[0]?.audioTarget).toEqual(goal);
    const video = await repo.create({ name: "Existing video", domain: "movie", slots: [{ key: slot.key, label: slot.label, qualityProfileId: null, rootFolderId: null, clientTag: null, required: true }] });
    const before = await repo.get(video);
    await expect(repo.update(video, { isDefault: true, slots: [slot] })).rejects.toThrow(/audio targets/);
    expect(await repo.get(video)).toEqual(before);
  });

  it("enforces at least one slot and unique slot keys", async () => {
    const repo = new RepresentationProfileRepository(ctx.handle.db);
    await expect(repo.create({ name: "empty", domain: "movie", slots: [] })).rejects.toThrow(/at least one/);
    await expect(
      repo.create({
        name: "dup",
        domain: "movie",
        slots: [
          { key: "x", label: "X", qualityProfileId: null, rootFolderId: null, clientTag: null, required: true },
          { key: "x", label: "X2", qualityProfileId: null, rootFolderId: null, clientTag: null, required: true },
        ],
      })
    ).rejects.toThrow(/duplicate slot/);
  });

  it("keeps a single default per domain and resolves item → default → null", async () => {
    const repo = new RepresentationProfileRepository(ctx.handle.db);
    const single = await repo.create({
      name: "Single",
      domain: "movie",
      isDefault: true,
      slots: [{ key: "1080p", label: "HD", qualityProfileId: null, rootFolderId: null, clientTag: "hd", required: true }],
    });
    const dual = await repo.create({
      name: "Dual 4K+1080p",
      domain: "movie",
      isDefault: true, // becomes the new default; the old one is cleared
      slots: [
        { key: "2160p", label: "4K", qualityProfileId: "qp-uhd", rootFolderId: "rf-4k", clientTag: "uhd", required: true },
        { key: "1080p", label: "HD", qualityProfileId: "qp-hd", rootFolderId: "rf-hd", clientTag: "hd", required: true },
      ],
    });
    expect((await repo.defaultFor("movie"))?.id).toBe(dual);
    const singleView = await repo.get(single);
    expect(singleView?.isDefault).toBe(false);

    // resolveForItem: explicit assignment wins
    expect((await repo.resolveForItem("movie", single))?.id).toBe(single);
    // no assignment → domain default
    expect((await repo.resolveForItem("movie", null))?.id).toBe(dual);
    // no default in a domain → null (caller treats as legacy single-slot)
    expect(await repo.resolveForItem("music", null)).toBeNull();
  });
});

describe("MovieRepresentationRepository", () => {
  it("realizes slots per edition, attaches files and advances status", async () => {
    const db = ctx.handle.db;
    const movies = new MovieRepository(db);
    const movieId = await movies.create({ title: "Dune", year: 2021 });
    const edition = await db
      .selectFrom("movie_editions")
      .select("id")
      .where("movie_identity_id", "=", movieId)
      .executeTakeFirstOrThrow();

    const reps = new MovieRepresentationRepository(db);
    const uhd = await reps.ensureSlot({ editionId: edition.id, slotKey: "2160p", qualityProfileId: "qp-uhd", rootFolderId: "rf-4k" });
    const hd = await reps.ensureSlot({ editionId: edition.id, slotKey: "1080p" });
    // idempotent
    expect(await reps.ensureSlot({ editionId: edition.id, slotKey: "2160p" })).toBe(uhd);

    const slots = await reps.slotsForEdition(edition.id);
    expect(slots.map((s) => s.slot_key).sort()).toEqual(["1080p", "2160p"]);
    expect(slots.every((s) => s.status === "wanted")).toBe(true);

    // fill the 1080p slot; the 2160p slot stays wanted (independent state machines)
    const assetId = "asset-1";
    await db
      .insertInto("file_assets")
      .values({
        id: assetId,
        path: "/data/movies/Dune (2021)/dune-1080p.mkv",
        size_bytes: 1000,
        mtime: null,
        media_info: null,
        discovered_at: new Date().toISOString(),
        verified_at: null,
        missing_since: null,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        device_id: null,
        inode: null,
        link_count: null,
        quick_hash: null,
        import_quality: "WEBDL-1080p",
        post_processing_until: null,
      })
      .execute();
    await reps.attachFile(hd, assetId);

    const after = await reps.slotsForEdition(edition.id);
    expect(after.find((s) => s.slot_key === "1080p")!.status).toBe("filled");
    expect(after.find((s) => s.slot_key === "2160p")!.status).toBe("wanted");
    const files = await db
      .selectFrom("movie_representation_files")
      .selectAll()
      .where("representation_id", "=", hd)
      .execute();
    expect(files).toHaveLength(1);
  });
});
