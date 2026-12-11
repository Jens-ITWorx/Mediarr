import { expect, it } from "vitest";
import { createPostgresTestDb } from "@mediarr/database/testing";
import type { Db } from "@mediarr/database";
import { MovieRepository } from "@mediarr/domain";
import { exportArchive, importArchive } from "./services/dr.js";

it.skipIf(!process.env.TEST_POSTGRES_URL)(
  "logical backup keeps one snapshot while a library transaction commits between table reads",
  async () => {
    const source = (await createPostgresTestDb())!;
    const target = (await createPostgresTestDb())!;
    try {
      const beforeId = await new MovieRepository(source.handle.db).create({
        title: "Before backup",
        year: 2020,
      });
      const identityReads = new WeakSet<object>();
      let concurrentId: string | undefined;
      const interleave: Parameters<Db["withPlugin"]>[0] = {
        transformQuery(args) {
          if (
            args.node.kind === "SelectQueryNode" &&
            JSON.stringify(args.node.from).includes('"media_identities"')
          )
            identityReads.add(args.queryId);
          return args.node;
        },
        async transformResult(args) {
          if (identityReads.has(args.queryId) && !concurrentId) {
            concurrentId = await source.handle.db
              .transaction()
              .execute((tx) =>
                new MovieRepository(tx).create({ title: "Concurrent library addition", year: 2021 })
              );
          }
          return args.result;
        },
      };
      const archive = await exportArchive(source.handle.db.withPlugin(interleave), "postgres");
      expect(concurrentId).toBeTruthy();
      expect(archive.tables.movies?.map((movie) => movie.identity_id)).toEqual([beforeId]);
      expect(
        await source.handle.db
          .selectFrom("movies")
          .select("identity_id")
          .where("identity_id", "=", concurrentId!)
          .executeTakeFirst()
      ).toBeTruthy();
      await importArchive(target.handle.db, "postgres", archive);
      expect(await target.handle.db.selectFrom("movies").select("identity_id").execute()).toEqual([
        { identity_id: beforeId },
      ]);
    } finally {
      await target.cleanup();
      await source.cleanup();
    }
  }
);
