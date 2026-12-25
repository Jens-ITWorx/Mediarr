import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { IdentityRepository } from "@mediarr/domain";
import type { RegisteredRoot } from "@mediarr/workbench";
import { buildApp } from "./app.js";
import { scanExistingGames } from "./services/existing-games.js";
import { createRuntime } from "./services/runtime.js";
import { mergeSwitchGameParts } from "./services/switchGames.js";
import { createUser } from "./services/users.js";

const BASE = "Animal Crossing™ New Horizons [01006F8002326000][v0]";
const UPDATE = "Animal Crossing™ New Horizons [01006F8002326800][v1769472]";
const DLC = "Happy Home Paradise [01006F8002327001][v0]";
const OTHER = "Pikmin™ 4 [0100B7C00933A800][v196608]";

let dir: string;
let ctx: TestDbContext;
let root: RegisteredRoot;
beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "mediarr-switch-"));
  root = { id: "library:rom", domain: "rom", kind: "library", writable: false, path: path.join(dir, "Games") };
  mkdirSync(path.join(root.path, "roms", "switch"), { recursive: true });
  ctx = await createSqliteTestDb();
});
afterEach(async () => {
  await ctx.cleanup();
  rmSync(dir, { recursive: true, force: true });
});

function file(folder: string, name: string, extension = ".nsp") {
  const directory = path.join(root.path, "roms", "switch", folder);
  mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(directory, `${name}${extension}`), name);
}
const scan = () => scanExistingGames(ctx.handle.db, root, { mode: "apply" });
const games = () => ctx.handle.db.selectFrom("games").select(["identity_id as id", "title"]).orderBy("title").execute();
const identities = () => ctx.handle.db.selectFrom("media_identities").select("id").execute();
const editionsOf = async (id: string) =>
  (await ctx.handle.db.selectFrom("game_editions").select("id").where("game_identity_id", "=", id).execute()).length;

/** The state an earlier scan left: every file its own game. */
async function splitEntry(title: string) {
  const db = ctx.handle.db;
  const id = await new IdentityRepository(db).create("game");
  const platform =
    (await db.selectFrom("game_platforms").select("id").where("name", "=", "SWITCH").executeTakeFirst()) ?? { id: randomUUID() };
  await db.insertInto("game_platforms").values({ id: platform.id, name: "SWITCH", maker: null }).onConflict((c) => c.doNothing()).execute();
  await db.insertInto("games").values({ identity_id: id, platform_id: platform.id, title, monitored: 0 }).execute();
  const now = nowIso();
  const asset = randomUUID();
  await db.insertInto("file_assets").values({
    id: asset, path: `/media/games/roms/switch/Folder/${title}.nsp`, size_bytes: 10, mtime: now, device_id: "1", inode: asset,
    link_count: 1, media_info: null, quick_hash: null, import_quality: null, post_processing_until: null, verified_at: null,
    missing_since: null, discovered_at: now, created_at: now, updated_at: now,
  }).execute();
  await db.insertInto("game_editions").values({
    id: randomUUID(), game_identity_id: id, region: null, revision: null, disc_number: null, file_asset_id: asset,
    directory_path: null, directory_size_bytes: null,
  }).execute();
  return id;
}

describe("Switch games in the library scan", () => {
  it("registers a game with its update and DLC as one game", async () => {
    file("Animal Crossing", BASE);
    file("Animal Crossing", UPDATE);
    file("Animal Crossing", DLC);
    file("Pikmin 4", OTHER);
    await scan();
    const found = await games();
    expect(found.map((game) => game.title)).toEqual([BASE, OTHER]);
    expect(await editionsOf(found[0]!.id)).toBe(3);
    await scan();
    expect(await games()).toEqual(found);
    expect(await editionsOf(found[0]!.id)).toBe(3);
  });

  it("names the game after the base game when that is found later", async () => {
    file("Animal Crossing", DLC);
    await scan();
    const [first] = await games();
    file("Animal Crossing", UPDATE);
    await scan();
    expect(await games()).toEqual([{ id: first!.id, title: UPDATE }]);
    file("Animal Crossing", BASE);
    await scan();
    expect(await games()).toEqual([{ id: first!.id, title: BASE }]);
  });
});

describe("mergeSwitchGameParts", () => {
  it("joins entries an earlier scan split and can run again", async () => {
    const dlc = await splitEntry(DLC);
    const base = await splitEntry(BASE);
    const update = await splitEntry(UPDATE);
    const other = await splitEntry(OTHER);
    expect(await mergeSwitchGameParts(ctx.handle.db)).toEqual({ merged: 1, entriesRemoved: 2, held: 0 });
    expect((await games()).map((game) => game.id).sort()).toEqual([base, other].sort());
    expect(await editionsOf(base)).toBe(3);
    const left = (await identities()).map((row) => row.id);
    expect(left).not.toContain(dlc);
    expect(left).not.toContain(update);
    expect(await mergeSwitchGameParts(ctx.handle.db)).toEqual({ merged: 0, entriesRemoved: 0, held: 0 });
  });

  it("keeps the entry that other records point at", async () => {
    await splitEntry(BASE);
    const update = await splitEntry(UPDATE);
    await new IdentityRepository(ctx.handle.db).setExternalAlias(update, { provider: "igdb", namespace: "game", value: "109462" });
    expect(await mergeSwitchGameParts(ctx.handle.db)).toMatchObject({ merged: 1, entriesRemoved: 1 });
    expect(await games()).toEqual([{ id: update, title: BASE }]);
  });

  it("leaves a game alone when two of its entries are in use", async () => {
    const base = await splitEntry(BASE);
    const update = await splitEntry(UPDATE);
    const identity = new IdentityRepository(ctx.handle.db);
    await identity.setExternalAlias(base, { provider: "igdb", namespace: "game", value: "1" });
    await identity.setExternalAlias(update, { provider: "igdb", namespace: "game", value: "2" });
    expect(await mergeSwitchGameParts(ctx.handle.db)).toEqual({ merged: 0, entriesRemoved: 0, held: 1 });
    expect(await games()).toHaveLength(2);
  });
});

describe("GET /games", () => {
  it("lists, searches and sorts by the readable title and names each part", async () => {
    const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: dir, MEDIARR_LOG_LEVEL: "error" });
    const runtime = await createRuntime(ctx.handle.db, config);
    const app = await buildApp({ config, dbHandle: ctx.handle, runtime });
    try {
      await createUser(ctx.handle.db, { username: "owner", password: "correct-horse-battery", role: "admin" });
      const login = await app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username: "owner", password: "correct-horse-battery" } });
      const cookie = String(login.headers["set-cookie"]).split(";")[0]!;
      const base = await splitEntry(BASE);
      await splitEntry(UPDATE);
      await splitEntry(DLC);
      await splitEntry(OTHER);
      await splitEntry("0022 - Legend of Zelda, The - Phantom Hourglass (USA)");
      await mergeSwitchGameParts(ctx.handle.db);
      const get = async (url: string) => (await app.inject({ method: "GET", url: `/api/v1${url}`, headers: { cookie } })).json();
      const list = await get("/games");
      expect(list.total).toBe(3);
      expect(list.games.map((game: { displayTitle: string }) => game.displayTitle)).toEqual([
        "Animal Crossing New Horizons", "Pikmin 4", "The Legend of Zelda - Phantom Hourglass",
      ]);
      expect(list.games[0]).toMatchObject({ editionCount: 3, updateCount: 1, dlcCount: 1, title: BASE });
      expect(list.platforms[0].count).toBe(3);
      expect((await get("/games?query=the%20legend%20of%20zelda")).total).toBe(1);
      expect((await get("/games?query=0022")).total).toBe(1);
      expect((await get("/games?offset=1&limit=1")).games[0].displayTitle).toBe("Pikmin 4");
      expect((await get("/games?sort=size&order=desc")).games[0].id).toBe(base);
      const detail = await get(`/games/${base}`);
      expect(detail.editions.map((edition: { part: unknown }) => edition.part)).toEqual(
        expect.arrayContaining([
          { kind: "base", version: 0, name: "Animal Crossing New Horizons" },
          { kind: "update", version: 1769472, name: "Animal Crossing New Horizons" },
          { kind: "dlc", version: 0, name: "Happy Home Paradise" },
        ])
      );
    } finally {
      await app.close();
      await runtime.stop();
    }
  });
});
