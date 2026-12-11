import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import type { DecisionPolicy } from "@mediarr/release-engine";
import { AcquisitionDelays } from "./delays.js";
import { FeedCatchup } from "./feeds.js";
import type { RawRelease } from "@mediarr/indexers";

for (const dialect of await testDialects()) {
  describe(`Durable delay [${dialect.name}]`, () => {
    let ctx: TestDbContext;
    const policy = { profileId: "p", delay: { torrentDelayMinutes: 1 } } as DecisionPolicy;
    beforeEach(async () => {
      ctx = await dialect.create();
    });
    afterEach(async () => {
      await ctx.cleanup();
    });
    const past = "2020-01-01T00:00:00.000Z";
    it("retains original policy provenance for pending work and captures new provenance only on reopening", async () => {
      const delays = new AcquisitionDelays(ctx.handle.db);
      const target = { resourceRef: "movie:provenance" };
      const id = await delays.defer(target, policy, "2099-01-02T00:00:00.000Z", "original");
      const initial = await ctx.handle.db.selectFrom("acquisition_delays").selectAll().where("id", "=", id).executeTakeFirstOrThrow();
      const changed = { ...policy, profileId: "replacement-policy" };
      expect(await delays.defer(target, changed, past, "changed")).toBe(id);
      const pending = await ctx.handle.db.selectFrom("acquisition_delays").selectAll().where("id", "=", id).executeTakeFirstOrThrow();
      expect(pending).toMatchObject({ profile_id: policy.profileId, policy_fingerprint: initial.policy_fingerprint, correlation_id: "original", next_at: past });
      await ctx.handle.db.updateTable("acquisition_delays").set({ state: "completed", generation: 4 }).where("id", "=", id).execute();
      expect(await delays.defer(target, changed, past, "reopened")).toBe(id);
      const reopened = await ctx.handle.db.selectFrom("acquisition_delays").selectAll().where("id", "=", id).executeTakeFirstOrThrow();
      expect(reopened).toMatchObject({ profile_id: changed.profileId, state: "pending", generation: 4, correlation_id: "reopened" });
      expect(reopened.policy_fingerprint).not.toBe(initial.policy_fingerprint);
      expect(await ctx.handle.db.selectFrom("quality_profiles").selectAll().execute()).toEqual([]);
    });

    async function seed() {
      return new AcquisitionDelays(ctx.handle.db).defer(
        { resourceRef: "movie:1" },
        policy,
        past,
        "correlation"
      );
    }

    it("survives reconstruction without persisting source URLs and does not process a future deadline", async () => {
      const id = await new AcquisitionDelays(ctx.handle.db).defer(
        { resourceRef: "movie:1" },
        policy,
        "2099-01-01T00:00:00.000Z",
        "c"
      );
      expect(
        await new AcquisitionDelays(ctx.handle.db).sweep(async () => {
          throw Error("must not run");
        })
      ).toEqual({ processed: 0 });
      const row = await ctx.handle.db
        .selectFrom("acquisition_delays")
        .selectAll()
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
      expect(Object.keys(row).some((k) => /url|release|guid/.test(k))).toBe(false);
    });

    it("concurrent sweeps claim one generation and perform one effect", async () => {
      await seed();
      let calls = 0;
      const run = async (_row: unknown, owned: () => Promise<boolean>) => {
        expect(await owned()).toBe(true);
        calls++;
        return { state: "completed" as const, reason: "acquired" };
      };
      await Promise.all([
        new AcquisitionDelays(ctx.handle.db).sweep(run),
        new AcquisitionDelays(ctx.handle.db).sweep(run),
      ]);
      expect(calls).toBe(1);
    });

    it("recovers expired claims while fencing an old generation", async () => {
      const id = await seed();
      await ctx.handle.db
        .updateTable("acquisition_delays")
        .set({ state: "running", generation: 7, lease_until: past })
        .where("id", "=", id)
        .execute();
      await new AcquisitionDelays(ctx.handle.db).sweep(async (row, owned) => {
        expect(row.generation).toBe(8);
        expect(await owned()).toBe(true);
        return { state: "completed", reason: "recovered" };
      });
      expect(
        (await ctx.handle.db.selectFrom("acquisition_delays").selectAll().executeTakeFirstOrThrow())
          .state
      ).toBe("completed");
    });

    it("retains disappeared source retries with bounded backoff and exhausts visibly", async () => {
      const id = await seed();
      await ctx.handle.db
        .updateTable("acquisition_delays")
        .set({ attempts: 11 })
        .where("id", "=", id)
        .execute();
      await new AcquisitionDelays(ctx.handle.db).sweep(async () => ({
        state: "pending",
        reason: "no fresh source",
      }));
      const row = await ctx.handle.db
        .selectFrom("acquisition_delays")
        .selectAll()
        .executeTakeFirstOrThrow();
      expect(row.state).toBe("exhausted");
      expect(row.reason).toContain("no fresh source");
      await seed();
      expect(
        (await ctx.handle.db.selectFrom("acquisition_delays").selectAll().executeTakeFirstOrThrow())
          .state
      ).toBe("exhausted");
    });

    it("a stale generation cannot dispatch or overwrite a replacement generation", async () => {
      const id = await seed();
      await new AcquisitionDelays(ctx.handle.db).sweep(async (row, owned) => {
        await ctx.handle.db
          .updateTable("acquisition_delays")
          .set({ generation: row.generation + 1, reason: "replacement" })
          .where("id", "=", id)
          .execute();
        expect(await owned()).toBe(false);
        return { state: "completed", reason: "stale completion" };
      });
      expect(
        (await ctx.handle.db.selectFrom("acquisition_delays").selectAll().executeTakeFirstOrThrow())
          .reason
      ).toBe("replacement");
    });

    it("does not persist credential-bearing provider errors or hot-loop", async () => {
      await seed();
      await new AcquisitionDelays(ctx.handle.db).sweep(async () => {
        throw Error("https://secret.invalid?apikey=SECRET");
      });
      const row = await ctx.handle.db
        .selectFrom("acquisition_delays")
        .selectAll()
        .executeTakeFirstOrThrow();
      expect(row.state).toBe("pending");
      expect(row.reason).not.toContain("SECRET");
      expect(Date.parse(row.next_at)).toBeGreaterThan(Date.now());
    });

    it("does not spend retry budget when current policy still requires a known future deadline", async () => {
      const id = await seed();
      await ctx.handle.db
        .updateTable("acquisition_delays")
        .set({ attempts: 11 })
        .where("id", "=", id)
        .execute();
      for (let edit = 0; edit < 14; edit++) {
        await ctx.handle.db
          .updateTable("acquisition_delays")
          .set({ next_at: past })
          .where("id", "=", id)
          .execute();
        await new AcquisitionDelays(ctx.handle.db).sweep(async () => ({
          state: "pending",
          nextAt: "2099-01-01T00:00:00.000Z",
          reason: "current delay window",
        }));
      }
      const row = await ctx.handle.db
        .selectFrom("acquisition_delays")
        .selectAll()
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
      expect(row.state).toBe("pending");
      expect(row.attempts).toBe(11);
    });

    it("A18: suppression (Observe, tombstones) never exhausts the intent's retry budget", async () => {
      const id = await seed();
      await ctx.handle.db
        .updateTable("acquisition_delays")
        .set({ attempts: 11 })
        .where("id", "=", id)
        .execute();
      for (let sweep = 0; sweep < 20; sweep++) {
        await ctx.handle.db
          .updateTable("acquisition_delays")
          .set({ next_at: past })
          .where("id", "=", id)
          .execute();
        const before = Date.now();
        await new AcquisitionDelays(ctx.handle.db).sweep(async () => ({
          state: "pending",
          reason: "acquisition authority suppressed",
          suppressed: true,
        }));
        const row = await ctx.handle.db
          .selectFrom("acquisition_delays")
          .selectAll()
          .where("id", "=", id)
          .executeTakeFirstOrThrow();
        expect(row.state).toBe("pending");
        expect(row.attempts).toBe(11);
        // re-checked after the suppression interval, not hot-looped
        expect(Date.parse(row.next_at)).toBeGreaterThanOrEqual(before + 14 * 60_000);
      }
      // a real failed search still counts and exhausts visibly
      await ctx.handle.db
        .updateTable("acquisition_delays")
        .set({ next_at: past })
        .where("id", "=", id)
        .execute();
      await new AcquisitionDelays(ctx.handle.db).sweep(async () => ({
        state: "pending",
        reason: "fresh search found no dispatchable candidate",
      }));
      expect(
        (await ctx.handle.db.selectFrom("acquisition_delays").selectAll().executeTakeFirstOrThrow())
          .state
      ).toBe("exhausted");
    });

    it("feed acknowledgement follows durable handoff and safely replays a crash between writes", async () => {
      const feeds = new FeedCatchup(ctx.handle.db);
      const release = { title: "Dune", infohash: "123", publishDate: past } as RawRelease;
      expect(
        (await feeds.process("feed", [release], { deferAcknowledgement: true })).processed
      ).toHaveLength(1);
      await seed(); // simulated crash before acknowledging
      expect(
        (
          await new FeedCatchup(ctx.handle.db).process("feed", [release], {
            deferAcknowledgement: true,
          })
        ).processed
      ).toHaveLength(1);
      await seed();
      await feeds.acknowledge("feed", release);
      expect(
        await ctx.handle.db.selectFrom("acquisition_delays").selectAll().execute()
      ).toHaveLength(1);
      expect(
        (await feeds.process("feed", [release], { deferAcknowledgement: true })).processed
      ).toHaveLength(0);
    });
  });
}
