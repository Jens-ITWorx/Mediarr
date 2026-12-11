import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { nowIso } from "@mediarr/database";
import { FileAssetRepository, MovieRepository } from "@mediarr/domain";
import { createRuntime } from "./services/runtime.js";

it("executes the registered weekly observation in Observe without creating media or import work", async () => {
  const ctx = await createSqliteTestDb();
  const directory = await mkdtemp(path.join(tmpdir(), "mediarr-weekly-cleanup-"));
  const runtime = createRuntime(ctx.handle.db, { dataDir: directory, pollMs: 20 });
  try {
    const db = ctx.handle.db,
      at = nowIso(),
      mtime = "2020-01-01T00:00:00.000Z";
    const movies = new MovieRepository(db),
      movie = await movies.create({ title: "Synthetic old watched movie" });
    const detail = await movies.get(movie);
    const file = await new FileAssetRepository(db).upsertByPath({
      path: path.join(directory, "media", "movies", "fixture.mkv"),
      sizeBytes: 100,
      mtime,
    });
    await movies.attachFile(detail!.editions[0]!.id, file.id);
    await db
      .insertInto("integrations")
      .values({
        id: "weekly-test-server",
        kind: "plex",
        name: "Fixture",
        settings: "{}",
        enabled: 1,
        last_health: null,
        last_health_at: null,
        created_at: at,
        updated_at: at,
      })
      .execute();
    await db
      .insertInto("media_server_play_states")
      .values({
        integration_id: "weekly-test-server",
        file_asset_id: file.id,
        played: 1,
        last_played_at: mtime,
        observed_at: at,
        file_size_bytes: 100,
        file_mtime: mtime,
      })
      .execute();
    const before = await db.selectFrom("file_assets").selectAll().execute();
    await runtime.mode.setObserve(true);
    const id = await runtime.engine.enqueue("cleanup.observe-weekly", {});
    await runtime.engine.start();
    await vi.waitFor(
      async () => {
        expect((await runtime.engine.get(id))?.status).toBe("succeeded");
      },
      { timeout: 10_000 }
    );
    const state = await ctx.handle.db
      .selectFrom("app_settings")
      .select("value")
      .where("key", "=", "cleanup.weekly.observation")
      .executeTakeFirstOrThrow();
    expect(JSON.parse(state.value)).toMatchObject({
      complete: true,
      candidateIds: [`movie:${movie}`],
    });
    expect(
      await db.selectFrom("jobs").select("id").where("type", "=", "import.grab").execute()
    ).toEqual([]);
    expect(await ctx.handle.db.selectFrom("file_assets").selectAll().execute()).toEqual(before);
    expect(await ctx.handle.db.selectFrom("rename_operations").selectAll().execute()).toEqual([]);
    expect(await ctx.handle.db.selectFrom("grabs").selectAll().execute()).toEqual([]);
  } finally {
    await runtime.stop();
    await ctx.cleanup();
    if (path.dirname(directory) !== path.resolve(tmpdir()))
      throw new Error("Unexpected disposable directory");
    await rm(directory, { recursive: true, force: true });
  }
}, 30_000);
