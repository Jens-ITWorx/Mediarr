import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { AudiobookRepository } from "@mediarr/audiobooks";
import { ListSyncEngine } from "@mediarr/metadata";
import {
  lockQualityProfileReferences,
  nowIso,
  QualityProfileReferenceError,
  sql,
} from "@mediarr/database";
import Fastify from "fastify";
import { registerErrorHandling } from "./plugins/errors.js";

for (const dialect of await testDialects()) {
  describe(`Quality profile reference admission [${dialect.name}]`, () => {
    let ctx: TestDbContext;
    beforeEach(async () => {
      ctx = await dialect.create();
      const now = nowIso();
      await ctx.handle.db
        .insertInto("quality_profiles")
        .values({
          id: "known-profile",
          name: "Known",
          items: "[]",
          cutoff: "SD",
          upgrades_allowed: 1,
          min_format_score: 0,
          cutoff_format_score: null,
          format_scores: "{}",
          size_limits: "{}",
          created_at: now,
          updated_at: now,
        })
        .execute();
    });
    afterEach(async () => {
      await ctx.cleanup();
    });

    it("refuses an import list with an unavailable quality profile without creating the source", async () => {
      await expect(
        new ListSyncEngine(ctx.handle.db).createSource({
          name: "Stale list selection",
          kind: "url",
          domain: "movie",
          qualityProfileId: "missing-profile",
        })
      ).rejects.toThrow(/quality profile/i);
      expect(await ctx.handle.db.selectFrom("list_sources").selectAll().execute()).toEqual([]);
    });

    it("refuses an audiobook with an unavailable quality profile before creating its identity", async () => {
      const repo = new AudiobookRepository(ctx.handle.db);
      const author = await repo.findOrCreateAuthor({ name: "Profile safety author" });
      const work = await repo.findOrCreateWork(author, { title: "Profile safety work" });
      const identities = await ctx.handle.db.selectFrom("media_identities").selectAll().execute();
      await expect(
        repo.createEdition({ workIdentityId: work, qualityProfileId: "missing-profile" })
      ).rejects.toThrow(/quality profile/i);
      expect(await ctx.handle.db.selectFrom("audiobook_editions").selectAll().execute()).toEqual(
        []
      );
      expect(await ctx.handle.db.selectFrom("media_identities").selectAll().execute()).toEqual(
        identities
      );
    });

    it("preserves profile revision and supports inherited references in the caller's transaction", async () => {
      const before = await ctx.handle.db
        .selectFrom("quality_profiles")
        .selectAll()
        .executeTakeFirstOrThrow();
      await expect(
        ctx.handle.db.transaction().execute(async (trx) => {
          await lockQualityProfileReferences(trx, [
            null,
            undefined,
            "known-profile",
            "known-profile",
          ]);
          await new ListSyncEngine(trx).createSource({
            name: "Atomic",
            kind: "url",
            domain: "movie",
            qualityProfileId: "known-profile",
          });
          throw new Error("fixture rollback");
        })
      ).rejects.toThrow("fixture rollback");
      expect(await ctx.handle.db.selectFrom("list_sources").selectAll().execute()).toEqual([]);
      expect(
        await ctx.handle.db.selectFrom("quality_profiles").selectAll().executeTakeFirstOrThrow()
      ).toEqual(before);
      await expect(lockQualityProfileReferences(ctx.handle.db, ["known-profile"])).rejects.toThrow(
        "requires a transaction"
      );
    });

    it.each([false, true])(
      "serializes admission against a fixture deletion (delete first: %s)",
      async (deleteFirst) => {
        const writer = () =>
          new ListSyncEngine(ctx.handle.db).createSource({
            name: "Concurrent",
            kind: "url",
            domain: "movie",
            qualityProfileId: "known-profile",
          });
        const remove = () =>
          ctx.handle.db.transaction().execute(async (trx) => {
            await lockQualityProfileReferences(trx, ["known-profile"]);
            const reference = await trx
              .selectFrom("list_sources")
              .select("id")
              .where("quality_profile_id", "=", "known-profile")
              .executeTakeFirst();
            if (reference) throw new Error("profile is referenced");
            await trx.deleteFrom("quality_profiles").where("id", "=", "known-profile").execute();
          });
        const outcomes = await Promise.allSettled(
          deleteFirst ? [remove(), writer()] : [writer(), remove()]
        );
        expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
        const rejection = outcomes.find(
          (outcome) => outcome.status === "rejected"
        ) as PromiseRejectedResult;
        expect(
          rejection.reason instanceof QualityProfileReferenceError ||
            (rejection.reason instanceof Error &&
              rejection.reason.message === "profile is referenced")
        ).toBe(true);
        const profile = await ctx.handle.db
          .selectFrom("quality_profiles")
          .select("id")
          .where("id", "=", "known-profile")
          .executeTakeFirst();
        const lists = await ctx.handle.db.selectFrom("list_sources").selectAll().execute();
        expect(lists).toHaveLength(profile ? 1 : 0);
      }
    );

    it("allows null inheritance for both writers and rolls back all audiobook child rows", async () => {
      const db = ctx.handle.db;
      const list = await new ListSyncEngine(db).createSource({
        name: "Inherited",
        kind: "url",
        domain: "movie",
        qualityProfileId: null,
      });
      expect(
        (
          await db
            .selectFrom("list_sources")
            .select("quality_profile_id")
            .where("id", "=", list)
            .executeTakeFirstOrThrow()
        ).quality_profile_id
      ).toBeNull();
      const repo = new AudiobookRepository(db);
      const author = await repo.findOrCreateAuthor({ name: "Atomic author" });
      const work = await repo.findOrCreateWork(author, { title: "Atomic work" });
      const inherited = await repo.createEdition({ workIdentityId: work, qualityProfileId: null });
      expect((await repo.getEditionRow(inherited))?.quality_profile_id).toBeNull();
      const identities = await db
        .selectFrom("media_identities")
        .selectAll()
        .orderBy("id")
        .execute();
      await expect(
        db.transaction().execute(async (trx) => {
          await new AudiobookRepository(trx).createEdition({
            workIdentityId: work,
            qualityProfileId: "known-profile",
            narrators: ["Atomic narrator"],
            isbn: "9780765326355",
            identifiers: [{ type: "audible-asin", value: "B0036WYCB2", provider: "audible" }],
          });
          throw new Error("audiobook rollback");
        })
      ).rejects.toThrow("audiobook rollback");
      expect(await db.selectFrom("media_identities").selectAll().orderBy("id").execute()).toEqual(
        identities
      );
      expect(await db.selectFrom("audiobook_editions").select("identity_id").execute()).toEqual([
        { identity_id: inherited },
      ]);
      expect(await db.selectFrom("audiobook_narrators").selectAll().execute()).toEqual([]);
      expect(await db.selectFrom("external_aliases").selectAll().execute()).toEqual([]);
    });

    for (const deleteFirst of [false, true]) {
      it.skipIf(dialect.name !== "postgres")(
        `holds the admission row across overlapping PostgreSQL transactions (delete first: ${deleteFirst})`,
        async () => {
          let release!: () => void;
          let ready!: () => void;
          let entered!: () => void;
          let firstPid = 0;
          let secondPid = 0;
          const hold = new Promise<void>((resolve) => {
            release = resolve;
          });
          const locked = new Promise<void>((resolve) => {
            ready = resolve;
          });
          const competing = new Promise<void>((resolve) => {
            entered = resolve;
          });
          const write = (trx: TestDbContext["handle"]["db"]) =>
            new ListSyncEngine(trx).createSource({
              name: "Held writer",
              kind: "url",
              domain: "movie",
              qualityProfileId: "known-profile",
            });
          const remove = async (trx: TestDbContext["handle"]["db"]) => {
            const reference = await trx
              .selectFrom("list_sources")
              .select("id")
              .where("quality_profile_id", "=", "known-profile")
              .executeTakeFirst();
            if (reference) throw new Error("profile is referenced");
            await trx.deleteFrom("quality_profiles").where("id", "=", "known-profile").execute();
          };
          const first = ctx.handle.db.transaction().execute(async (trx) => {
            firstPid = (await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(trx))
              .rows[0]!.pid;
            await lockQualityProfileReferences(trx, ["known-profile"]);
            ready();
            await hold;
            if (deleteFirst) await remove(trx);
            else await write(trx);
          });
          const firstResult = first.then(
            () => null,
            (error: unknown) => {
              ready();
              return error;
            }
          );
          await locked;
          const second = ctx.handle.db.transaction().execute(async (trx) => {
            secondPid = (await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(trx))
              .rows[0]!.pid;
            entered();
            await lockQualityProfileReferences(trx, ["known-profile"]);
            if (deleteFirst) await write(trx);
            else await remove(trx);
          });
          const secondResult = second.then(
            () => null,
            (error: unknown) => {
              entered();
              return error;
            }
          );
          await competing;
          let blockedByFirst = false;
          let observationError: unknown;
          try {
            const deadline = Date.now() + 10000;
            while (Date.now() < deadline) {
              const result = await sql<{ blocked: boolean }>`
                select ${firstPid} = any(pg_blocking_pids(${secondPid})) as blocked
              `.execute(ctx.handle.db);
              if (result.rows[0]?.blocked) {
                blockedByFirst = true;
                break;
              }
              await new Promise((resolve) => setTimeout(resolve, 10));
            }
          } catch (error) {
            observationError = error;
          } finally {
            release();
          }
          const [firstError, secondError] = await Promise.all([firstResult, secondResult]);
          if (observationError) throw observationError;
          expect(firstError).toBeNull();
          expect(blockedByFirst).toBe(true);
          if (deleteFirst) expect(secondError).toBeInstanceOf(QualityProfileReferenceError);
          else expect(secondError).toMatchObject({ message: "profile is referenced" });
        }
      );
    }

    it("reports a stable conflict envelope for stale profile admission", async () => {
      const app = Fastify();
      registerErrorHandling(app, { spaFallback: false });
      app.get("/fixture", async () => {
        throw new QualityProfileReferenceError();
      });
      try {
        const response = await app.inject({ method: "GET", url: "/fixture" });
        expect(response.statusCode).toBe(409);
        expect(response.json()).toMatchObject({
          code: "CONFLICT",
          correlationId: expect.any(String),
        });
        expect(response.json().message).toContain("quality profile");
      } finally {
        await app.close();
      }
    });
  });
}
