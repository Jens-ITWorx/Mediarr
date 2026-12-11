import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { testDialects } from "@mediarr/database/testing";
import { SeriesRepository } from "@mediarr/domain";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";

for (const dialect of await testDialects()) {
  describe(`Series bulk episode monitoring [${dialect.name}]`, () => {
    it("updates only reviewed episodes and rejects a foreign id atomically", async () => {
      const ctx = await dialect.create();
      const dir = mkdtempSync(path.join(tmpdir(), "mediarr-manage-episodes-"));
      const config = loadConfig({
        MEDIARR_ENV: "test",
        MEDIARR_DATA_DIR: dir,
        MEDIARR_LOG_LEVEL: "error",
      });
      const runtime = createRuntime(ctx.handle.db, { dataDir: dir });
      const app = await buildApp({
        config,
        dbHandle: ctx.handle,
        runtime,
        webDistDir: path.join(dir, "no-dist"),
      });
      try {
        await app.ready();
        const setup = await app.inject({
          method: "POST",
          url: "/api/v1/auth/setup",
          payload: { username: "admin", password: "correct-horse-battery" },
        });
        const cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
        const repo = new SeriesRepository(ctx.handle.db);
        const seriesId = await repo.create({ title: "Managed Series" });
        await repo.addSeason(seriesId, 1);
        const first = await repo.addEpisode(seriesId, {
          seasonNumber: 1,
          episodeNumber: 1,
          monitored: true,
        });
        const second = await repo.addEpisode(seriesId, {
          seasonNumber: 1,
          episodeNumber: 2,
          monitored: true,
        });
        const foreignSeries = await repo.create({ title: "Foreign Series" });
        await repo.addSeason(foreignSeries, 1);
        const foreign = await repo.addEpisode(foreignSeries, {
          seasonNumber: 1,
          episodeNumber: 1,
          monitored: true,
        });

        const post = (ids: string[], action: "monitor" | "unmonitor") =>
          app.inject({
            method: "POST",
            url: `/api/v1/series/${seriesId}/episodes/bulk`,
            headers: { cookie },
            payload: { ids, action },
          });

        const refused = await post([first, foreign], "unmonitor");
        expect(refused.statusCode).toBe(404);
        const afterRefusal = await ctx.handle.db
          .selectFrom("episodes")
          .select(["identity_id", "monitored"])
          .where("identity_id", "in", [first, second, foreign])
          .orderBy("identity_id")
          .execute();
        expect(afterRefusal.every((row) => row.monitored === 1)).toBe(true);

        const duplicate = await post([first, first], "unmonitor");
        expect(duplicate.statusCode).toBe(400);

        const applied = await post([first, second], "unmonitor");
        expect(applied.statusCode).toBe(200);
        expect(applied.json()).toMatchObject({
          ok: true,
          requested: 2,
          updated: 2,
          monitored: false,
        });
        const changed = await ctx.handle.db
          .selectFrom("episodes")
          .select(["identity_id", "monitored"])
          .where("identity_id", "in", [first, second])
          .execute();
        expect(changed.every((row) => row.monitored === 0)).toBe(true);
      } finally {
        await app.close();
        await ctx.cleanup();
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
}
