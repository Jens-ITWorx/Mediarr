import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeEach, afterEach, it, expect, vi } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { sql } from "@mediarr/database";
import type { RegisteredRoot } from "@mediarr/workbench";
import { scanExistingGames } from "./services/existing-games.js";
import type * as StorageModule from "@mediarr/storage";
import type * as FsPromisesModule from "node:fs/promises";
const inodeFixture = vi.hoisted(() => ({ enabled: false, changed: false }));
vi.mock("@mediarr/storage", async (importOriginal) => {
  const actual = await importOriginal<typeof StorageModule>();
  return {
    ...actual,
    statIdentity: async (...args: Parameters<typeof actual.statIdentity>) => {
      const identity = await actual.statIdentity(...args);
      return inodeFixture.enabled ? { ...identity, inode: "9007199254740993" } : identity;
    },
  };
});
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromisesModule>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args);
      if (inodeFixture.enabled) {
        const original = handle.stat.bind(handle);
        handle.stat = (async (options?: { bigint?: boolean }) => {
          const result = await original(options);
          return Object.assign(result, {
            ino: options?.bigint
              ? inodeFixture.changed
                ? 9007199254740995n
                : 9007199254740993n
              : Number(9007199254740993n),
          });
        }) as typeof handle.stat;
      }
      return handle;
    },
  };
});
let dir: string;
let ctx: TestDbContext;
let root: RegisteredRoot;
beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "mediarr-games-"));
  root = {
    id: "library:rom",
    domain: "rom",
    kind: "library",
    writable: false,
    path: path.join(dir, "Games"),
  };
  mkdirSync(root.path);
  ctx = await createSqliteTestDb();
});
afterEach(async () => {
  inodeFixture.enabled = false;
  inodeFixture.changed = false;
  await ctx.cleanup();
  rmSync(dir, { recursive: true, force: true });
});
it("preserves large inode precision for CUE descriptors and still rejects actual inode changes", async () => {
  file("roms/PS1/Large inode/Game.cue", 'FILE "track.bin" BINARY');
  file("roms/PS1/Large inode/track.bin");
  inodeFixture.enabled = true;
  const good = await scanExistingGames(ctx.handle.db, root, { mode: "preview" });
  expect(good.matched).toBe(1);
  expect(good.review).toBe(0);
  inodeFixture.changed = true;
  const changed = await scanExistingGames(ctx.handle.db, root, { mode: "preview" });
  expect(changed.matched).toBe(0);
  expect(changed.review).toBe(1);
  expect(changed.examples[0]?.reason).toContain("source changed before reading");
});
it("marks only the final progress checkpoint complete", async () => {
  file("PC/First/setup.bin");
  file("PC/Second/setup.bin");
  const states: boolean[] = [];
  const result = await scanExistingGames(ctx.handle.db, root, {
    mode: "preview",
    onProgress: async (report) => {
      states.push(report.complete);
    },
  });
  expect(states).toEqual([false, false, true]);
  expect(result.complete).toBe(true);
});
function file(relative: string, content = "fixture bytes") {
  const target = path.join(root.path, relative);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content);
  return target;
}
it("previews without writes, registers each PC release once and ROM files idempotently without changing sources", async () => {
  const pc = file("PC/Literal Game v1.2 (GOG)/setup.exe");
  file("PC/Literal Game v1.2 (GOG)/data-1.bin");
  file("PC/Literal Game v1.2 (GOG)/data-2.bin");
  const rom = file("roms/gba/Title (USA).gba");
  file("roms/Tools/tool.exe");
  file("roms/gba/readme.txt");
  const preview = await scanExistingGames(ctx.handle.db, root, { mode: "preview" });
  expect(preview.matched).toBe(2);
  expect(preview.registered).toBe(0);
  expect(await ctx.handle.db.selectFrom("games").selectAll().execute()).toEqual([]);
  expect(await ctx.handle.db.selectFrom("file_assets").selectAll().execute()).toEqual([]);
  for (let n = 0; n < 2; n++) {
    const applied = await scanExistingGames(ctx.handle.db, root, { mode: "apply" });
    expect(applied.review).toBe(0);
    // Only the regular ROM is a one-file library asset. The PC release remains
    // deliberately directory-backed and must not become a synthetic file claim.
    expect(applied.ownershipReconciled).toBe(1);
  }
  const games = await ctx.handle.db.selectFrom("games").selectAll().execute();
  expect(games.map((g) => g.title).sort()).toEqual(["Literal Game v1.2 (GOG)", "Title (USA)"]);
  expect(games.every((g) => g.monitored === 0)).toBe(true);
  const editions = await ctx.handle.db.selectFrom("game_editions").selectAll().execute();
  expect(editions).toHaveLength(2);
  expect(editions.find((e) => e.directory_path)?.directory_size_bytes).toBe(39);
  expect(await ctx.handle.db.selectFrom("file_assets").selectAll().execute()).toHaveLength(1);
  const asset = await ctx.handle.db
    .selectFrom("file_assets")
    .select(["id"])
    .where("path", "=", rom)
    .executeTakeFirstOrThrow();
  const claims = await ctx.handle.db
    .selectFrom("ownership_claims")
    .selectAll()
    .where("owner_kind", "=", "library")
    .where("owner_ref", "=", asset.id)
    .execute();
  expect(claims).toHaveLength(1);
  expect(claims[0]).toMatchObject({ path: rom, active: 1 });
  expect(readFileSync(pc, "utf8")).toBe("fixture bytes");
  expect(readFileSync(rom, "utf8")).toBe("fixture bytes");
});
it("retires stale ROM ownership evidence when an unchanged registration is repeated", async () => {
  const rom = file("roms/gba/Reconciled.gba");
  await scanExistingGames(ctx.handle.db, root, { mode: "apply" });
  const asset = await ctx.handle.db
    .selectFrom("file_assets")
    .select(["id"])
    .where("path", "=", rom)
    .executeTakeFirstOrThrow();
  const now = new Date().toISOString();
  await ctx.handle.db
    .insertInto("physical_files")
    .values({
      id: "stale-rom-physical",
      device_id: "stale-device",
      inode: "stale-inode",
      size_bytes: 1,
      link_count: 1,
      sample_hash: null,
      first_seen_at: now,
      last_seen_at: now,
    })
    .execute();
  await ctx.handle.db
    .insertInto("ownership_claims")
    .values({
      id: "stale-rom-claim",
      physical_file_id: "stale-rom-physical",
      owner_kind: "library",
      owner_ref: asset.id,
      path: `${rom}.stale`,
      active: 1,
      created_at: now,
      removed_at: null,
    })
    .execute();

  const repeated = await scanExistingGames(ctx.handle.db, root, { mode: "apply" });
  expect(repeated).toMatchObject({ review: 0, registered: 1, ownershipReconciled: 1 });
  const claims = await ctx.handle.db
    .selectFrom("ownership_claims")
    .select(["physical_file_id", "path", "active", "removed_at"])
    .where("owner_kind", "=", "library")
    .where("owner_ref", "=", asset.id)
    .orderBy("path")
    .execute();
  expect(claims).toHaveLength(2);
  expect(claims.filter((claim) => claim.active === 1)).toEqual([
    expect.objectContaining({ path: rom, removed_at: null }),
  ]);
  expect(claims.find((claim) => claim.path === `${rom}.stale`)).toMatchObject({
    active: 0,
  });
  expect(claims.find((claim) => claim.path === `${rom}.stale`)?.removed_at).not.toBeNull();
});
it("does not follow directory symlinks, register empty PC folders or empty ROMs", async () => {
  const outside = path.join(dir, "outside");
  mkdirSync(outside);
  writeFileSync(path.join(outside, "setup.exe"), "outside");
  mkdirSync(path.join(root.path, "PC"));
  symlinkSync(
    outside,
    path.join(root.path, "PC", "Escape"),
    process.platform === "win32" ? "junction" : "dir"
  );
  mkdirSync(path.join(root.path, "PC", "Empty"));
  file("roms/gba/empty.gba", "");
  const report = await scanExistingGames(ctx.handle.db, root, { mode: "apply" });
  expect(report.review).toBe(2);
  expect(report.registered).toBe(0);
  expect(await ctx.handle.db.selectFrom("games").selectAll().execute()).toEqual([]);
});
it("supports empty roots and cancellation without mutations", async () => {
  expect((await scanExistingGames(ctx.handle.db, root, { mode: "apply" })).examined).toBe(0);
  const controller = new AbortController();
  controller.abort();
  await expect(
    scanExistingGames(ctx.handle.db, root, { mode: "apply", signal: controller.signal })
  ).rejects.toThrow();
});
it("rolls back the entire registration when the edition cannot be stored", async () => {
  file("roms/gba/Atomic.gba");
  await sql`create trigger reject_game before insert on game_editions begin select raise(abort, 'fixture rejection'); end`.execute(
    ctx.handle.db
  );
  expect((await scanExistingGames(ctx.handle.db, root, { mode: "apply" })).review).toBe(1);
  expect(await ctx.handle.db.selectFrom("file_assets").selectAll().execute()).toEqual([]);
  expect(await ctx.handle.db.selectFrom("games").selectAll().execute()).toEqual([]);
  expect(await ctx.handle.db.selectFrom("media_identities").selectAll().execute()).toEqual([]);
});
it("requires review when a previously registered ROM changes", async () => {
  const rom = file("roms/gba/Changed.gba");
  await scanExistingGames(ctx.handle.db, root, { mode: "apply" });
  writeFileSync(rom, "a replacement with different bytes");
  expect((await scanExistingGames(ctx.handle.db, root, { mode: "apply" })).review).toBe(1);
  expect(await ctx.handle.db.selectFrom("games").selectAll().execute()).toHaveLength(1);
  expect((await ctx.handle.db.selectFrom("file_assets").selectAll().execute())[0]?.size_bytes).toBe(
    13
  );
});
it("clears a stale missing observation for an unchanged ROM without claiming hash verification", async () => {
  file("roms/gba/Returned.gba");
  await scanExistingGames(ctx.handle.db, root, { mode: "apply" });
  const verifiedAt = "2025-01-02T00:00:00.000Z";
  await ctx.handle.db
    .updateTable("file_assets")
    .set({ missing_since: "2026-01-01T00:00:00.000Z", verified_at: verifiedAt })
    .execute();
  expect((await scanExistingGames(ctx.handle.db, root, { mode: "apply" })).review).toBe(0);
  const asset = await ctx.handle.db.selectFrom("file_assets").selectAll().executeTakeFirstOrThrow();
  expect(asset.missing_since).toBeNull();
  expect(asset.verified_at).toBe(verifiedAt);
});
it("groups a PS1 CUE and multiple BIN tracks into one directory edition", async () => {
  const cue =
    'FILE "Game (Track 1).bin" BINARY\n TRACK 01 MODE2/2352\nFILE "Game (Track 2).bin" BINARY\n TRACK 02 AUDIO\n';
  file("roms/PS1/Game (USA)/Game (USA).cue", cue);
  file("roms/PS1/Game (USA)/Game (Track 1).bin", "first");
  file("roms/PS1/Game (USA)/Game (Track 2).bin", "second");
  for (let n = 0; n < 2; n++)
    expect((await scanExistingGames(ctx.handle.db, root, { mode: "apply" })).registered).toBe(1);
  const edition = await ctx.handle.db
    .selectFrom("game_editions")
    .selectAll()
    .executeTakeFirstOrThrow();
  expect(edition.directory_size_bytes).toBe(Buffer.byteLength(cue) + 11);
  expect(edition.directory_path).toBe(path.join(root.path, "roms/PS1/Game (USA)"));
  expect(await ctx.handle.db.selectFrom("games").selectAll().execute()).toHaveLength(1);
  expect(await ctx.handle.db.selectFrom("file_assets").selectAll().execute()).toHaveLength(0);
});
it("rejects missing or escaping CUE tracks and ambiguous multiple descriptors", async () => {
  file("roms/PS1/Escape/Escape.cue", 'FILE "../outside.bin" BINARY');
  file("roms/PS1/Missing/Missing.cue", 'FILE "absent.bin" BINARY');
  file("roms/PS1/Ambiguous/One.cue", 'FILE "track.bin" BINARY');
  file("roms/PS1/Ambiguous/Two.cue", 'FILE "track.bin" BINARY');
  file("roms/PS1/Ambiguous/track.bin");
  const report = await scanExistingGames(ctx.handle.db, root, { mode: "apply" });
  expect(report.review).toBe(4);
  expect(report.registered).toBe(0);
  expect(await ctx.handle.db.selectFrom("games").selectAll().execute()).toHaveLength(0);
});
it("rejects oversized CUE descriptors without registering a game", async () => {
  file("roms/PS1/Oversized/Oversized.cue", "x".repeat(1024 * 1024 + 1));
  const result = await scanExistingGames(ctx.handle.db, root, { mode: "apply" });
  expect(result.review).toBe(1);
  expect(result.examples[0]?.reason).toContain("1 MiB");
  expect(await ctx.handle.db.selectFrom("games").selectAll().execute()).toEqual([]);
});
it("registers regions, revisions and discs of one ROM as editions of one game", async () => {
  file("roms/gba/Advance Wars (USA).gba");
  file("roms/gba/Advance Wars (Europe) (Rev 1).gba");
  file("roms/gba/Advance Wars (USA) (Beta).gba");
  file("roms/psp/Star Ocean (USA) (Disc 1).iso", "disc one");
  file("roms/psp/Star Ocean (USA) (Disc 2).iso", "disc two");
  for (let n = 0; n < 2; n++)
    expect(await scanExistingGames(ctx.handle.db, root, { mode: "apply" })).toMatchObject({ review: 0, registered: 5 });
  const games = await ctx.handle.db.selectFrom("games").select(["identity_id", "title"]).orderBy("title").execute();
  expect(games.map((game) => game.title)).toEqual(["Advance Wars (Europe)", "Advance Wars (USA) (Beta)", "Star Ocean (USA)"]);
  const editions = await ctx.handle.db
    .selectFrom("game_editions as e")
    .innerJoin("file_assets as f", "f.id", "e.file_asset_id")
    .select(["e.game_identity_id", "e.region", "e.revision", "e.disc_number", "f.path"])
    .execute();
  const of = (name: string) => editions.find((edition) => edition.path.endsWith(name))!;
  expect(of("Advance Wars (Europe) (Rev 1).gba")).toMatchObject({ region: "Europe", revision: "Rev 1", disc_number: null });
  expect(of("Advance Wars (Europe) (Rev 1).gba").game_identity_id).toBe(of("Advance Wars (USA).gba").game_identity_id);
  expect(of("Star Ocean (USA) (Disc 2).iso")).toMatchObject({ region: "USA", disc_number: 2 });
  expect(of("Star Ocean (USA) (Disc 2).iso").game_identity_id).toBe(of("Star Ocean (USA) (Disc 1).iso").game_identity_id);
});
it("fills region, revision and disc on editions registered before names were read", async () => {
  file("roms/gba/Golden Sun (Europe) (Rev 1).gba");
  await scanExistingGames(ctx.handle.db, root, { mode: "apply" });
  await ctx.handle.db.updateTable("game_editions").set({ region: null, revision: "hand-set" }).execute();
  await scanExistingGames(ctx.handle.db, root, { mode: "apply" });
  expect(await ctx.handle.db.selectFrom("game_editions").select(["region", "revision"]).executeTakeFirstOrThrow()).toEqual({
    region: "Europe",
    revision: "hand-set",
  });
});
it("registers several PS1 CUE sheets in one folder as the discs of one game", async () => {
  file("roms/PS1/Final Fantasy VII (Europe)/Final Fantasy VII (Europe) (Disc 1).cue", 'FILE "FF7 (Disc 1).bin" BINARY');
  file("roms/PS1/Final Fantasy VII (Europe)/FF7 (Disc 1).bin", "one");
  file("roms/PS1/Final Fantasy VII (Europe)/Final Fantasy VII (Europe) (Disc 2).cue", 'FILE "FF7 (Disc 2).bin" BINARY');
  file("roms/PS1/Final Fantasy VII (Europe)/FF7 (Disc 2).bin", "two");
  for (let n = 0; n < 2; n++)
    expect(await scanExistingGames(ctx.handle.db, root, { mode: "apply" })).toMatchObject({ review: 0, registered: 2 });
  expect(await ctx.handle.db.selectFrom("games").select("title").execute()).toEqual([{ title: "Final Fantasy VII (Europe)" }]);
  const editions = await ctx.handle.db.selectFrom("game_editions").select(["directory_path", "disc_number", "region"]).orderBy("disc_number").execute();
  expect(editions.map((edition) => [path.basename(edition.directory_path!), edition.disc_number, edition.region])).toEqual([
    ["Final Fantasy VII (Europe) (Disc 1).cue", 1, "Europe"],
    ["Final Fantasy VII (Europe) (Disc 2).cue", 2, "Europe"],
  ]);
  expect(await ctx.handle.db.selectFrom("file_assets").selectAll().execute()).toHaveLength(0);
});
it("reads an .m3u playlist as the disc order of the game it names", async () => {
  file("roms/PS1/Metal Gear Solid (USA).m3u", "#EXTM3U\nmgs-a.chd\nmgs-b.chd\n");
  file("roms/PS1/mgs-a.chd", "a");
  file("roms/PS1/mgs-b.chd", "b");
  file("roms/PS1/Broken.m3u", "../escape.chd\n");
  const report = await scanExistingGames(ctx.handle.db, root, { mode: "apply" });
  expect(report).toMatchObject({ registered: 2, review: 1 });
  expect(report.examples[0]).toMatchObject({ path: path.join("roms", "PS1", "Broken.m3u") });
  expect(await ctx.handle.db.selectFrom("games").select("title").execute()).toEqual([{ title: "Metal Gear Solid (USA)" }]);
  const editions = await ctx.handle.db
    .selectFrom("game_editions as e")
    .innerJoin("file_assets as f", "f.id", "e.file_asset_id")
    .select(["e.disc_number", "e.region", "f.path"])
    .orderBy("e.disc_number")
    .execute();
  expect(editions.map((edition) => [path.basename(edition.path), edition.disc_number, edition.region])).toEqual([
    ["mgs-a.chd", 1, "USA"],
    ["mgs-b.chd", 2, "USA"],
  ]);
});
