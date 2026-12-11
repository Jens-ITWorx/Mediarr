import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { createUser } from "./services/users.js";
import { gamePlaytimeSchema } from "@mediarr/contracts/requests/game-playtime";

it("registers PC directories and ROMs in Observe and exposes their real inventory through Games", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "mediarr-games-routes-"));
  const library = path.join(dir, "media", "games");
  const pcDirectory = path.join(library, "PC", "Fixture Adventure v1.0");
  const pcFile = path.join(pcDirectory, "data", "content.bin");
  const romFile = path.join(library, "roms", "gba", "Fixture Quest (USA).gba");
  mkdirSync(path.dirname(pcFile), { recursive: true });
  mkdirSync(path.dirname(romFile), { recursive: true });
  writeFileSync(pcFile, "inert PC game fixture bytes");
  writeFileSync(romFile, "inert ROM fixture bytes");
  const files = [pcFile, romFile];
  const original = files.map((file) => ({
    bytes: readFileSync(file),
    mtime: statSync(file).mtimeMs,
  }));
  const ctx = await createSqliteTestDb();
  const db = ctx.handle.db;
  const runtime = createRuntime(db, { dataDir: dir, masterKey: "42".repeat(32) });
  const app = await buildApp({
    config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: dir, MEDIARR_LOG_LEVEL: "error" }),
    dbHandle: ctx.handle,
    runtime,
  });
  try {
    await app.ready();
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { username: "admin", password: "correct-horse-battery" },
    });
    const admin = `mediarr_session=${setup.cookies.find((cookie) => cookie.name === "mediarr_session")!.value}`;
    await runtime.mode.setObserve(true);
    const scan = (cookie: string, rootId = "library:rom") =>
      app.inject({
        method: "POST",
        url: "/api/v1/workbench/existing-libraries/scan",
        headers: { cookie },
        payload: { rootId, mode: "apply" },
      });
    const get = (url: string) =>
      app.inject({ method: "GET", url: `/api/v1${url}`, headers: { cookie: admin } });
    await createUser(db, { username: "viewer", password: "correct-horse-viewer", role: "user" });
    const login = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { username: "viewer", password: "correct-horse-viewer" },
    });
    const viewer = `mediarr_session=${login.cookies.find((cookie) => cookie.name === "mediarr_session")!.value}`;
    expect((await scan(viewer)).statusCode).toBe(403);
    expect((await scan(admin, "library:unknown-games")).statusCode).toBe(400);
    const roots = await get("/workbench/existing-libraries");
    expect(roots.json().roots).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "library:rom",
          domain: "rom",
          path: library,
          available: true,
        }),
      ])
    );
    const queued = await scan(admin);
    expect(queued.statusCode, queued.body).toBe(200);
    await runtime.engine.start();
    await vi.waitFor(
      async () => {
        const job = await db
          .selectFrom("jobs")
          .selectAll()
          .where("id", "=", queued.json().jobId)
          .executeTakeFirstOrThrow();
        expect(job.status, job.error ?? "").toBe("succeeded");
        expect(JSON.parse(job.result!)).toMatchObject({
          rootId: "library:rom",
          mode: "apply",
          examined: 2,
          registered: 2,
          review: 0,
          complete: true,
        });
      },
      { timeout: 10000, interval: 50 }
    );
    const list = await get("/games");
    expect(list.statusCode, list.body).toBe(200);
    const games = list.json().games as { id: string; title: string; platform: string }[];
    expect(list.json().total).toBe(2);
    // OM093 — every platform carries its game count for the platform tabs
    const counts = Object.fromEntries(
      (list.json().platforms as { name: string; count: number }[]).map((p) => [p.name, p.count])
    );
    expect(counts.PC).toBe(1);
    expect(counts.GBA).toBe(1);
    const filtered = await get("/games?query=quest");
    expect(
      Object.fromEntries(
        (filtered.json().platforms as { name: string; count: number }[]).map((p) => [p.name, p.count])
      )
    ).toMatchObject({ PC: 0, GBA: 1 });
    expect(games).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          title: "Fixture Adventure v1.0",
          platform: "PC",
          editionCount: 1,
          locationCount: 1,
          totalBytes: original[0]!.bytes.length,
        }),
        expect.objectContaining({
          title: "Fixture Quest (USA)",
          platform: "GBA",
          editionCount: 1,
          locationCount: 1,
          regions: expect.any(Array),
          totalBytes: original[1]!.bytes.length,
        }),
      ])
    );
    for (const [platform, source, kind, size] of [
      ["PC", pcDirectory, "directory", original[0]!.bytes.length],
      ["GBA", romFile, "file", original[1]!.bytes.length],
    ] as const) {
      const game = games.find((candidate) => candidate.platform === platform)!;
      const detail = await get(`/games/${game.id}`);
      const playtime = gamePlaytimeSchema.parse(detail.json().playtime);
      expect(playtime.gameId).toBe(game.id);
      expect(playtime.mainStoryHours).toBeNull();
      expect(playtime.completionistHours).toBeNull();
      expect(detail.statusCode, detail.body).toBe(200);
      expect(detail.json().game).toMatchObject({
        id: game.id,
        title: game.title,
        platform,
        monitored: false,
      });
      expect(detail.json().editions).toEqual([
        expect.objectContaining({
          path: source,
          kind,
          sizeBytes: size,
          missing: kind === "directory" ? null : false,
          availability: "observed",
        }),
      ]);
    }
    expect(await db.selectFrom("file_assets").select("path").execute()).toEqual([
      { path: romFile },
    ]);
    expect(
      files.map((file) => ({ bytes: readFileSync(file), mtime: statSync(file).mtimeMs }))
    ).toEqual(original);
    const ordinarySearch = await get(`/games?query=${encodeURIComponent("adVENTure")}`);
    expect(ordinarySearch.statusCode, ordinarySearch.body).toBe(200);
    expect(ordinarySearch.json().games.map((game: { title: string }) => game.title)).toEqual([
      "Fixture Adventure v1.0",
    ]);
    const pcGame = games.find((game) => game.platform === "PC")!;
    await db
      .updateTable("games")
      .set({ title: "Literal 100%_\\ Edition" })
      .where("identity_id", "=", pcGame.id)
      .execute();
    for (const query of ["%", "_", "\\", "100%_\\"]) {
      const search = await get(`/games?query=${encodeURIComponent(query)}`);
      expect(search.statusCode, search.body).toBe(200);
      expect(search.json().total).toBe(1);
      expect(search.json().games[0].id).toBe(pcGame.id);
    }
    const absentLiteral = await get(`/games?query=${encodeURIComponent("%%")}`);
    expect(absentLiteral.statusCode, absentLiteral.body).toBe(200);
    expect(absentLiteral.json().total).toBe(0);
    expect(
      (
        await db
          .selectFrom("app_settings")
          .select("value")
          .where("key", "=", "runtime.denyAllSideEffects")
          .executeTakeFirstOrThrow()
      ).value
    ).toBe("1");
  } finally {
    await runtime.stop();
    await app.close();
    await ctx.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
}, 20000);
