import { randomUUID } from "node:crypto";
import Fastify from "fastify";
import cookie from "@fastify/cookie";
import { serializerCompiler, validatorCompiler } from "fastify-type-provider-zod";
import { describe, expect, it } from "vitest";
import { testDialects } from "@mediarr/database/testing";
import { createSqliteDb, nowIso, sql, type Db } from "@mediarr/database";
import {
  FileAssetRepository,
  SeriesRepository,
  EpisodeRepresentationRepository,
} from "@mediarr/domain";
import { registerLibraryRoutes } from "./routes/library.js";
import { registerAuth } from "./plugins/auth.js";
import { registerErrorHandling } from "./plugins/errors.js";
import { createUser } from "./services/users.js";
import { createSession, SESSION_COOKIE } from "./services/sessions.js";

/** Match the real signed-cookie/current-database reader path, including for the observed DB. */
async function readerApp(db: Db) {
  const app = Fastify();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  await app.register(cookie, { secret: "disposable-series-disk-total-cookie-signature" });
  registerErrorHandling(app, { spaFallback: false });
  registerAuth(app, db);
  await app.register(async (v1) => registerLibraryRoutes(v1, db), { prefix: "/api/v1" });
  await app.ready();
  return app;
}


describe.each(await testDialects())(
  "Series detail canonical disk totals [$name]",
  ({ name, create }) => {
    async function fixture() {
      const ctx = await create();
      const db = ctx.handle.db;
      const series = new SeriesRepository(db);
      const id = await series.create({ title: "Disk series" });
      const episodeIds: string[] = [];
      for (const seasonNumber of [1, 2]) {
        await series.addSeason(id, seasonNumber);
        for (const episodeNumber of [1, 2])
          episodeIds.push(
            await series.addEpisode(id, {
              seasonNumber,
              episodeNumber,
              title: `Episode ${seasonNumber}-${episodeNumber}`,
              airDate: "2000-01-01",
            })
          );
      }
      const files = new FileAssetRepository(db);
      const shared = await files.upsertByPath({
        path: `/disposable/${randomUUID()}.mkv`,
        sizeBytes: 30,
      });
      const extra = await files.upsertByPath({
        path: `/disposable/${randomUUID()}.mkv`,
        sizeBytes: 10,
      });
      await series.mapFileToEpisodes(shared.id, [episodeIds[0]!, episodeIds[1]!, episodeIds[2]!]);
      await series.mapFileToEpisodes(extra.id, [episodeIds[0]!]);
      const reps = new EpisodeRepresentationRepository(db);
      await reps.attachFile(
        await reps.ensureSlot({ episodeIdentityId: episodeIds[0]!, slotKey: "hd" }),
        shared.id
      );
      const reader = await createUser(db, {
        username: "series-disk-reader", password: "disposable-series-disk-reader-password", role: "user",
      });
      const session = await createSession(db, reader.id, {});
      const app = await readerApp(db);
      const headers = { cookie: `${SESSION_COOKIE}=${encodeURIComponent(app.signCookie(session.token))}` };
      return {
        ...ctx,
        db,
        files,
        shared,
        extra,
        id,
        episodeIds,
        app,
        readerId: reader.id,
        headers,
        read: async () => {
          const response = await app.inject({ url: `/api/v1/series/${id}`, headers });
          expect(response.statusCode, response.body).toBe(200);
          return response.json();
        },
      };
    }

    it("requires a current persisted reader rather than merely a signed cookie", async () => {
      const ctx = await fixture();
      try {
        expect((await ctx.read()).sizeBytes).toBe(40); // A normal reader needs no admin bypass.
        const unauthenticated = await ctx.app.inject({ url: `/api/v1/series/${ctx.id}` });
        expect(unauthenticated.statusCode).toBe(401);
        expect(unauthenticated.json()).not.toHaveProperty("seasons");
        await ctx.db.updateTable("users").set({ disabled_at: nowIso() }).where("id", "=", ctx.readerId).execute();
        const revoked = await ctx.app.inject({ url: `/api/v1/series/${ctx.id}`, headers: ctx.headers });
        expect(revoked.statusCode).toBe(401);
        expect(revoked.json()).not.toHaveProperty("seasons");
        expect(revoked.json()).not.toHaveProperty("sizeBytes");
      } finally {
        await ctx.app.close();
        await ctx.cleanup();
      }
    });

    it("deduplicates multi-episode packs and representation links independently at every level", async () => {
      const ctx = await fixture();
      try {
        const detail = await ctx.read();
        expect(detail.sizeBytes).toBe(40);
        expect(detail.seasons.map((s: { sizeBytes: number }) => s.sizeBytes)).toEqual([40, 30]);
        expect(
          detail.seasons.flatMap((s: { episodes: { sizeBytes: number }[] }) =>
            s.episodes.map((e) => e.sizeBytes)
          )
        ).toEqual([40, 30, 30, 0]);
        const before = await ctx.db.selectFrom("episode_file_mappings").selectAll().execute();
        await ctx.read();
        expect(await ctx.db.selectFrom("episode_file_mappings").selectAll().execute()).toEqual(
          before
        );
      } finally {
        await ctx.app.close();
        await ctx.cleanup();
      }
    });

    it("includes representation-only assets without creating canonical mappings", async () => {
      const ctx = await fixture();
      try {
        const file = await ctx.files.upsertByPath({
          path: `/disposable/${randomUUID()}.mkv`,
          sizeBytes: 7,
        });
        const reps = new EpisodeRepresentationRepository(ctx.db);
        await reps.attachFile(
          await reps.ensureSlot({ episodeIdentityId: ctx.episodeIds[3]!, slotKey: "hd" }),
          file.id
        );
        const detail = await ctx.read();
        expect(detail.sizeBytes).toBe(47);
        expect(detail.seasons.map((s: { sizeBytes: number }) => s.sizeBytes)).toEqual([40, 37]);
        expect(detail.seasons[1].episodes.map((e: { sizeBytes: number }) => e.sizeBytes)).toEqual([
          30, 7,
        ]);
        expect(
          await ctx.db
            .selectFrom("episode_file_mappings")
            .selectAll()
            .where("file_asset_id", "=", file.id)
            .execute()
        ).toEqual([]);
        await ctx.files.markMissing(file.id);
        const missing = await ctx.read();
        expect(missing.sizeBytes).toBe(40);
        expect(missing.seasons[1].sizeBytes).toBe(30);
        expect(missing.seasons[1].episodes[1].sizeBytes).toBe(0);
      } finally {
        await ctx.app.close();
        await ctx.cleanup();
      }
    });

    it.each([-1, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER + 1])(
      "preserves unknown/overflow %s and excludes missing assets",
      async (value) => {
        const ctx = await fixture();
        try {
          await ctx.db
            .updateTable("file_assets")
            .set({ size_bytes: value })
            .where("id", "=", ctx.extra.id)
            .execute();
          const view = await ctx.read();
          expect(view.sizeBytes).toBeNull();
          expect(view.seasons[0].sizeBytes).toBeNull();
          expect(view.seasons[0].episodes[0].sizeBytes).toBeNull();
          expect(view.seasons[0].episodes[1].sizeBytes).toBe(30);
          expect(view.seasons[1].sizeBytes).toBe(30);
          await ctx.files.markMissing(ctx.extra.id);
          expect((await ctx.read()).sizeBytes).toBe(30);
        } finally {
          await ctx.app.close();
          await ctx.cleanup();
        }
      }
    );

    it("keeps file rows and totals coherent while a second connection commits", async () => {
      const ctx = await fixture();
      const second =
        name === "sqlite"
          ? createSqliteDb(
              (
                await sql<{ name: string; file: string }>`pragma database_list`.execute(ctx.db)
              ).rows.find((f) => f.name === "main")!.file
            )
          : null;
      // The PostgreSQL pool leases a different connection while the read transaction is held.
      const writer = second?.db ?? ctx.db;
      let selection: object | undefined;
      let written = false;
      const observed = ctx.db.withPlugin({
        transformQuery({ node, queryId }) {
          if (
            node.kind === "SelectQueryNode" &&
            node.from?.froms.some(
              (from) =>
                from.kind === "TableNode" &&
                (from as { kind: "TableNode"; table: { identifier: { name: string } } }).table
                  .identifier.name === "episode_file_mappings"
            )
          )
            selection = queryId;
          return node;
        },
        async transformResult({ result, queryId }) {
          if (!written && queryId === selection) {
            written = true;
            await writer.transaction().execute(async (trx) => {
              await trx
                .updateTable("file_assets")
                .set({ size_bytes: 60 })
                .where("id", "=", ctx.shared.id)
                .execute();
              await trx
                .updateTable("series")
                .set({ title: "Changed by writer" })
                .where("identity_id", "=", ctx.id)
                .execute();
            });
          }
          return result;
        },
      });
      const app = await readerApp(observed);
      try {
        await app.ready();
        const before = await ctx.read();
        const coherent = await app.inject({ url: `/api/v1/series/${ctx.id}`, headers: ctx.headers });
        expect(coherent.statusCode, coherent.body).toBe(200);
        expect(coherent.json()).toEqual(before);
        expect(written).toBe(true);
        expect(await ctx.read()).toMatchObject({ title: "Changed by writer", sizeBytes: 70 });
      } finally {
        await app.close();
        await second?.destroy();
        await ctx.app.close();
        await ctx.cleanup();
      }
    });

    it.skipIf(name !== "sqlite")("does not truncate fractional registered sizes", async () => {
      const ctx = await fixture();
      try {
        await ctx.db
          .updateTable("file_assets")
          .set({ size_bytes: 0.5 })
          .where("id", "=", ctx.extra.id)
          .execute();
        expect((await ctx.read()).sizeBytes).toBeNull();
      } finally {
        await ctx.app.close();
        await ctx.cleanup();
      }
    });
  }
);
