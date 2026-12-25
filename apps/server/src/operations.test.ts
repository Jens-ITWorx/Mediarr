import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { nowIso } from "@mediarr/database";
import {
  RuntimeModeService,
  AttentionInbox,
  HealthCoach,
  ChangePlanner,
  MutationGuard,
} from "./services/operations.js";

for (const dialect of await testDialects()) {
  describe(`Operations layer [${dialect.name}]`, () => {
    let ctx: TestDbContext;
    beforeEach(async () => {
      ctx = await dialect.create();
      // seed the runtime.mode setting (migration 0028 seeds it in prod; ensure it exists here)
      await ctx.handle.db
        .insertInto("app_settings")
        .values({ key: "runtime.mode", value: "normal", updated_at: nowIso() })
        .onConflict((oc) => oc.column("key").doNothing())
        .execute();
    });
    afterEach(async () => {
      await ctx.cleanup();
    });

    it("runtime modes carry the right semantics + pre-confirm impact", async () => {
      const svc = new RuntimeModeService(ctx.handle.db);
      expect((await svc.semantics()).mode).toBe("normal");
      await svc.set("safe");
      const safe = await svc.semantics();
      expect(safe.allowsDestructive).toBe(false); // Safe Mode disables destructive automation
      expect(safe.allowsNewAcquisition).toBe(true);
      await svc.set("paused");
      expect((await svc.semantics()).allowsNewAcquisition).toBe(false);
      await svc.set("drain");
      expect((await svc.semantics()).allowsNewWork).toBe(false);
      expect(svc.describe("paused").join(" ")).toMatch(/no new automatic acquisitions/);
    });

    it("Attention Inbox DEDUPLICATES repeated occurrences into one incident", async () => {
      const inbox = new AttentionInbox(ctx.handle.db);
      const raise = () =>
        inbox.raise({
          fingerprint: "comicvine-degraded",
          kind: "integration-degraded",
          explanation: { what: "w", why: "y", impact: "i", dataSafety: "d", attempted: "a", recommended: "r" },
          severity: "warning",
          title: "ComicVine degraded",
          source: "test",
          actions: ["retry", "snooze"],
        });
      const id1 = await raise();
      for (let i = 0; i < 36; i++) await raise();
      const open = await inbox.list({ state: "open" });
      expect(open).toHaveLength(1); // 37 occurrences → ONE incident, not 37 notifications
      expect(open[0]!.occurrences).toBe(37);
      expect(open[0]!.id).toBe(id1);

      await inbox.snooze(id1, new Date(Date.now() + 3600_000).toISOString());
      expect((await inbox.list({ state: "open" })).length).toBe(0);
      // a new occurrence after snooze opens a fresh incident (the snoozed one is separate)
      await raise();
      expect((await inbox.list({ state: "open" })).length).toBe(1);

      const counts = await inbox.counts();
      expect(counts.warning).toBe(1);
      await inbox.recover("comicvine-degraded");
      expect((await inbox.list({ state: "open" })).length).toBe(0);
    });

    it("sanitizes Attention evidence before persistence and historical readback", async () => {
      const inbox = new AttentionInbox(ctx.handle.db);
      const id = await inbox.raise({
        fingerprint: "provider:?token=ATTENTION_FINGERPRINT",
        kind: "provider-degraded",
        explanation: { what: "w", why: "y", impact: "i", dataSafety: "d", attempted: "a", recommended: "r" },
        severity: "warning",
        title: "Provider failed with Bearer ATTENTION_BEARER",
        detail:
          "request https://user:ATTENTION_PASSWORD@example.invalid/?apikey=ATTENTION_QUERY failed",
        source: "test",
        affected: [{ cookie: "ATTENTION_COOKIE" }],
      });
      const durable = await ctx.handle.db
        .selectFrom("attention_incidents")
        .selectAll()
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
      const listed = JSON.stringify(await inbox.list({ state: "open" }));
      const stored = JSON.stringify(durable);
      for (const canary of [
        "ATTENTION_BEARER",
        "ATTENTION_PASSWORD",
        "ATTENTION_QUERY",
        "ATTENTION_COOKIE",
        "ATTENTION_FINGERPRINT",
      ]) {
        expect(stored).not.toContain(canary);
        expect(listed).not.toContain(canary);
      }
      await inbox.recover("provider:?token=ATTENTION_FINGERPRINT");
      expect(await inbox.list({ state: "open" })).toEqual([]);
    });

    it("Health Coach produces a structured diagnosis for an unhealthy integration", async () => {
      const now = nowIso();
      await ctx.handle.db
        .insertInto("integrations")
        .values({
          id: "abs1",
          kind: "audiobookshelf",
          name: "ABS",
          settings: "{}",
          enabled: 1,
          last_health: JSON.stringify({ ok: false, detail: "reachable but API key rejected" }),
          last_health_at: now,
          created_at: now,
          updated_at: now,
        })
        .execute();
      const d = await new HealthCoach(ctx.handle.db).diagnose();
      const abs = d.find((x) => x.id === "integration:abs1")!;
      expect(abs).toBeTruthy();
      expect(abs.likelyCause).toMatch(/credential rejected/);
      expect(abs.dataSafety).toMatch(/no media files/);
      expect(abs.retest).toContain("/integrations/abs1/test");
    });

    it("sanitizes legacy health detail before it reaches diagnosis output", async () => {
      const now = nowIso();
      await ctx.handle.db
        .insertInto("integrations")
        .values({
          id: "legacy-health",
          kind: "plex",
          name: "Plex",
          settings: "{}",
          enabled: 1,
          last_health: JSON.stringify({
            ok: false,
            detail: "failed https://user:HEALTH_PASSWORD@example.invalid/?token=HEALTH_TOKEN",
          }),
          last_health_at: now,
          created_at: now,
          updated_at: now,
        })
        .execute();
      const diagnosis = JSON.stringify(await new HealthCoach(ctx.handle.db).diagnose());
      expect(diagnosis).not.toContain("HEALTH_PASSWORD");
      expect(diagnosis).not.toContain("HEALTH_TOKEN");
      expect(diagnosis).toContain("[REDACTED]");
    });

    it("names a metadata provider whose stored key is refused, until it answers again", async () => {
      const now = nowIso();
      await ctx.handle.db
        .insertInto("metadata_provider_health")
        .values({
          provider: "tvdb", ok_count: 0, fail_count: 1201, consecutive_failures: 1201, last_ok_at: null,
          last_fail_at: now, last_error: 'metadata provider "tvdb" rejected the configured credential (check the API key / PIN)',
          last_latency_ms: null, breaker_open_until: null, updated_at: now,
        })
        .execute();
      const ids = (await new HealthCoach(ctx.handle.db).diagnose()).map((d) => d.id);
      expect(ids).toContain("metadata-credential:tvdb");
      await ctx.handle.db
        .updateTable("metadata_provider_health")
        .set({ consecutive_failures: 0, last_ok_at: new Date(Date.now() + 1000).toISOString() })
        .where("provider", "=", "tvdb")
        .execute();
      expect((await new HealthCoach(ctx.handle.db).diagnose()).map((d) => d.id)).not.toContain("metadata-credential:tvdb");
    });

    it("MutationGuard centrally enforces mode semantics (R5) incl. the observe deny-all profile", async () => {
      const modes = new RuntimeModeService(ctx.handle.db);
      let denyAll = false;
      const guard = new MutationGuard(modes, async () => denyAll);

      await modes.set("normal");
      expect((await guard.authorize("x", "destructive")).allowed).toBe(true);
      expect((await guard.authorize("x", "acquire")).allowed).toBe(true);

      await modes.set("safe");
      const safe = await guard.authorize("delete", "destructive");
      expect(safe.allowed).toBe(false);
      expect(safe.planOnly).toBe(true); // destructive → plan-only in Safe Mode
      expect((await guard.authorize("acq", "acquire")).allowed).toBe(true); // acquisition still allowed in Safe
      expect((await guard.authorize("read", "read")).allowed).toBe(true);

      await modes.set("paused");
      expect((await guard.authorize("acq", "acquire")).allowed).toBe(false); // no new acquisition
      expect((await guard.authorize("cfg", "mutate")).allowed).toBe(true); // config still allowed

      await modes.set("drain");
      expect((await guard.authorize("sched", "schedule")).allowed).toBe(false); // no new work

      // Observe/Shadow profile: ALL side effects denied centrally (architecture prep), read still allowed
      await modes.set("normal");
      denyAll = true;
      expect((await guard.authorize("acq", "acquire")).allowed).toBe(false);
      expect((await guard.authorize("mut", "mutate")).allowed).toBe(false);
      const obsDestructive = await guard.authorize("del", "destructive");
      expect(obsDestructive.allowed).toBe(false);
      expect(obsDestructive.planOnly).toBe(true);
      expect((await guard.authorize("read", "read")).allowed).toBe(true);
    });

    it("Change Planner estimates root-move impact + versions the change with rollback awareness", async () => {
      const now = nowIso();
      for (let i = 0; i < 3; i++) {
        await ctx.handle.db
          .insertInto("file_assets")
          .values({
            id: randomUUID(),
            path: `/media/movies-uhd/Film ${i}/Film ${i}.mkv`,
            size_bytes: 1_000_000,
            mtime: null,
            media_info: null,
            discovered_at: now,
            verified_at: null,
            missing_since: null,
            created_at: now,
            updated_at: now,
            device_id: null,
            inode: null,
            link_count: null,
            quick_hash: null,
            import_quality: null,
          })
          .execute();
      }
      const planner = new ChangePlanner(ctx.handle.db);
      const impact = await planner.planRootChange({
        domain: "movie",
        oldRoot: "/media/movies-uhd",
        newRoot: "/media/movies",
      });
      expect(impact.affectedEntities.value).toBe(3);
      expect(impact.affectedEntities.confidence).toBe("known");
      expect(impact.estimatedDataMovementBytes.confidence).toBe("unknown"); // honest — not a fake exact figure
      expect(impact.rollback.possible).toBe(false);

      const v1 = await planner.recordChange({
        area: "root-folder",
        before: { root: "/a" },
        after: { root: "/b" },
        status: "applied",
      });
      const v2 = await planner.recordChange({
        area: "naming",
        before: {},
        after: {},
        status: "applied",
      });
      expect(v2.version).toBe(v1.version + 1); // monotonic config version
      expect((await planner.history()).length).toBe(2);
    });
  });
}
