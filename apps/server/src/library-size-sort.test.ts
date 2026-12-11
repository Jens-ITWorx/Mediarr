import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "@mediarr/config";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { FileAssetRepository, MovieRepository, SeriesRepository } from "@mediarr/domain";

type Item = { id: string; targets: string[] };
type Row = { id: string; title: string; sizeBytes: number | null };

for (const dialect of await testDialects())
  for (const domain of ["movies", "series"] as const) {
    describe(`${domain} total disk size listing [${dialect.name}]`, () => {
      let ctx: TestDbContext;
      let app: FastifyInstance;
      let directory: string;
      let cookie: string;

      beforeEach(async () => {
        ctx = await dialect.create();
        directory = mkdtempSync(path.join(tmpdir(), "mediarr-libsize-auth-"));
        const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: directory, MEDIARR_LOG_LEVEL: "error" });
        const runtime = createRuntime(ctx.handle.db, { pollMs: 25, dataDir: directory });
        app = await buildApp({ config, dbHandle: ctx.handle, runtime, webDistDir: path.join(directory, "no-dist") });
        await app.ready();
        const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "correct-horse-battery" } });
        expect(setup.statusCode, setup.body).toBe(200);
        const session = setup.cookies.find(value => value.name === "mediarr_session");
        expect(session).toBeDefined();
        cookie = `mediarr_session=${session!.value}`;
      });

      afterEach(async () => {
        await app.close();
        await ctx.cleanup();
        if (path.dirname(directory) !== path.resolve(tmpdir()) || !path.basename(directory).startsWith("mediarr-libsize-auth-")) throw new Error("Unexpected fixture cleanup directory");
        rmSync(directory, { recursive: true, force: true });
      });

      async function item(title: string, monitored = true): Promise<Item> {
        const db = ctx.handle.db;
        if (domain === "movies") {
          const movies = new MovieRepository(db);
          const id = await movies.create({ title, monitored });
          const edition = await db
            .selectFrom("movie_editions")
            .select("id")
            .where("movie_identity_id", "=", id)
            .executeTakeFirstOrThrow();
          return { id, targets: [edition.id, await movies.addEdition(id, "Alternate")] };
        }
        const series = new SeriesRepository(db);
        const id = await series.create({ title, monitored });
        await series.addSeason(id, 1);
        const targets = [];
        for (const episodeNumber of [1, 2]) {
          targets.push(await series.addEpisode(id, { seasonNumber: 1, episodeNumber }));
        }
        return { id, targets };
      }

      async function asset(sizeBytes: number, missing = false): Promise<string> {
        const files = new FileAssetRepository(ctx.handle.db);
        const file = await files.upsertByPath({ path: `/fixture/${randomUUID()}.mkv`, sizeBytes });
        if (missing) await files.markMissing(file.id);
        return file.id;
      }

      async function link(target: string, file: string, representation = false): Promise<void> {
        const db = ctx.handle.db;
        if (representation) {
          const id = randomUUID();
          const fields = {
            id,
            slot_key: id,
            quality_profile_id: null,
            root_folder_id: null,
            monitored: 1,
            status: "filled" as const,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          };
          if (domain === "movies") {
            await db
              .insertInto("movie_representations")
              .values({ ...fields, edition_id: target })
              .execute();
            await db
              .insertInto("movie_representation_files")
              .values({ representation_id: id, file_asset_id: file })
              .execute();
          } else {
            await db
              .insertInto("episode_representations")
              .values({ ...fields, episode_identity_id: target })
              .execute();
            await db
              .insertInto("episode_representation_files")
              .values({ representation_id: id, file_asset_id: file })
              .execute();
          }
        } else if (domain === "movies") {
          await db
            .insertInto("movie_edition_files")
            .values({ edition_id: target, file_asset_id: file })
            .execute();
        } else {
          await db
            .insertInto("episode_file_mappings")
            .values({ episode_identity_id: target, file_asset_id: file })
            .execute();
        }
      }

      async function list(query = "") {
        const response = await app.inject({ method: "GET", url: `/api/v1/${domain}${query}`, headers: { cookie } });
        expect(response.statusCode, response.body).toBe(200);
        const body = response.json() as Record<typeof domain, Row[]> & {
          total: number;
          filteredTotal: number;
          limit: number;
          offset: number;
        };
        return { ...body, rows: body[domain] };
      }

      it("sums distinct assets, including representation-only files, across every edition or episode", async () => {
        const collection = await item("Collection");
        const shared = await asset(100);
        for (const target of collection.targets) {
          await link(target, shared);
          await link(target, shared, true);
          await link(target, shared, true);
        }
        await link(collection.targets[1]!, await asset(100));
        await link(collection.targets[1]!, await asset(40), true);
        await link(collection.targets[0]!, await asset(9000, true));
        await link(collection.targets[1]!, await asset(-1, true), true);
        const unrelated = await item("Unrelated");
        await link(unrelated.targets[0]!, await asset(700));
        await asset(8000);

        const result = await list();
        expect(result.rows.find((row) => row.id === collection.id)?.sizeBytes).toBe(240);
        expect(result.rows.find((row) => row.id === unrelated.id)?.sizeBytes).toBe(700);
      });

      it("returns zero for no files, zero-byte files and only missing files", async () => {
        const empty = await item("Empty");
        const zero = await item("Zero");
        await link(zero.targets[0]!, await asset(0));
        const missing = await item("Missing");
        await link(missing.targets[0]!, await asset(99, true));
        await link(missing.targets[1]!, await asset(-1, true), true);
        if (domain === "series")
          await new SeriesRepository(ctx.handle.db).create({ title: "No episodes" });
        expect((await list()).rows.every((row) => row.sizeBytes === 0)).toBe(true);
        expect((await list()).rows.map((row) => row.id)).toEqual(
          expect.arrayContaining([empty.id, zero.id, missing.id])
        );
      });

      for (const order of ["asc", "desc"] as const) {
        it(`sorts the whole collection ${order} before pagination, with an id tie-break`, async () => {
          const low = await item("Zulu low");
          await link(low.targets[0]!, await asset(10));
          const equal = [await item("Tie one"), await item("Tie two")].sort((a, b) =>
            a.id.localeCompare(b.id)
          );
          for (const [index, entry] of equal.entries()) {
            await link(entry.targets[0]!, await asset(20), true);
            // Titles deliberately disagree with id ordering.
            await ctx.handle.db
              .updateTable(domain)
              .set({ sort_title: index === 0 ? "z" : "a" })
              .where("identity_id", "=", entry.id)
              .execute();
          }
          const high = await item("Alpha high");
          await link(high.targets[0]!, await asset(30));
          const expected =
            order === "asc"
              ? [low.id, ...equal.map((entry) => entry.id), high.id]
              : [high.id, ...equal.map((entry) => entry.id), low.id];
          const seen: string[] = [];
          for (let offset = 0; offset < expected.length; offset++) {
            const result = await list(`?sort=size&order=${order}&limit=1&offset=${offset}`);
            expect(result).toMatchObject({ total: 4, filteredTotal: 4, limit: 1, offset });
            expect(result.rows).toHaveLength(1);
            seen.push(result.rows[0]!.id);
          }
          expect(seen).toEqual(expected);
          expect((await list(`?sort=size&order=${order}&offset=4`)).rows).toEqual([]);
        });

        it(`puts unknown totals last ${order}, including mixed known and unknown assets`, async () => {
          const unknown = await item("Unknown");
          await link(unknown.targets[0]!, await asset(-1));
          const mixed = await item("Mixed");
          await link(mixed.targets[0]!, await asset(400));
          await link(mixed.targets[1]!, await asset(-1), true);
          const empty = await item("Empty");
          const known = await item("Known");
          await link(known.targets[0]!, await asset(50));
          const result = await list(`?sort=size&order=${order}`);
          expect(result.rows.map((row) => row.id)).toEqual([
            ...(order === "asc" ? [empty.id, known.id] : [known.id, empty.id]),
            ...[unknown.id, mixed.id].sort(),
          ]);
          expect(result.rows.map((row) => row.sizeBytes)).toEqual([
            ...(order === "asc" ? [0, 50] : [50, 0]),
            null,
            null,
          ]);
        });
      }

      it("preserves search and monitoring filters and returns sizeBytes with every existing sort", async () => {
        const small = await item("Match small");
        await link(small.targets[0]!, await asset(5));
        const large = await item("Match large");
        await link(large.targets[1]!, await asset(80), true);
        const paused = await item("Match paused", false);
        await link(paused.targets[0]!, await asset(900));
        await item("Outside");
        const filtered = await list(
          "?sort=size&order=desc&q=match&filter=monitored&limit=1&offset=1"
        );
        expect(filtered).toMatchObject({ total: 4, filteredTotal: 2 });
        expect(filtered.rows).toMatchObject([{ id: small.id, sizeBytes: 5 }]);
        for (const sort of ["title", "year", "added"]) {
          const result = await list(`?sort=${sort}`);
          expect(result.rows).toHaveLength(4);
          expect(
            Object.fromEntries(result.rows.map((row) => [row.id, row.sizeBytes]))
          ).toMatchObject({
            [small.id]: 5,
            [large.id]: 80,
            [paused.id]: 900,
          });
        }
      });
    });
  }
