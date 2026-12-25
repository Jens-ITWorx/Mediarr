import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { nowIso } from "@mediarr/database";
import { JobEngine } from "./engine.js";
import {
  ResourceGovernor,
  isSupportedTimeZone,
  minutesOfDay,
  type ResourcePolicy,
} from "./governor.js";

const job = (
  type: string,
  payload: Record<string, unknown> = {},
  workload?: string,
  waitedSeconds = 0
) => ({
  type,
  payload: JSON.stringify(payload),
  workload: workload ?? null,
  queued_at: new Date(Date.now() - waitedSeconds * 1000).toISOString(),
});

for (const dialect of await testDialects()) {
  describe(`ResourceGovernor [${dialect.name}]`, () => {
    let ctx: TestDbContext;
    beforeEach(async () => {
      ctx = await dialect.create();
    });
    afterEach(async () => {
      await ctx.cleanup();
    });

    const gov = (policy?: Partial<ResourcePolicy>) =>
      new ResourceGovernor(ctx.handle.db, policy, 60_000, dialect.name);
    it("keeps routine pipeline jobs moving while a scan runs and storage pressure holds heavy work", async () => {
      const g = gov();
      g.setExternalPressure(async () => "Unraid parity check");
      await seed(g, 1, job("library.integrity"));
      for (const type of [
        "downloads.observe",
        "downloads.poll",
        "notifications.sweep",
        "recovery.rehunt-sweep",
        "lists.sweep",
        "lists.sync",
        "books.acquire",
        "soulseek.acquire",
        "periodicals.download",
        "subtitles.place",
        "subtitles.extract",
        "torrent.retire",
        "series.sync-episodes",
        "music.resolve-tracks",
        "import.sweep-interrupted",
        "audiobooks.publish",
        "podcasts.publish",
      ]) {
        expect(g.profileFor(job(type)).workload, type).not.toBe("integrity");
        expect((await g.admit(job(type))).admit, type).toBe(true);
      }
      expect((await g.admit(job("integrity.repair-execute"))).reason).toMatch(/parity check/);
      expect((await g.admit(job("unknown.future-type"))).reason).toMatch(/parity check/);
    });

    it("reclassifies invalid legacy overrides without bypassing conservative workload limits", async () => {
      const g = gov();
      expect(g.profileFor(job("media.integrity", {}, "media"))).toMatchObject({
        workload: "integrity",
        resourceClass: "cpu",
      });
      expect(g.profileFor(job("acquire.search", {}, "acquisition"))).toMatchObject({
        workload: "new-release",
        resourceClass: "net",
      });
      expect(g.profileFor(job("unknown.future-type", {}, "invalid"))).toMatchObject({
        workload: "integrity",
        resourceClass: "mixed",
      });
      expect(g.profileFor(job("library.integrity", {}, "interactive")).workload).toBe(
        "interactive"
      );
    });

    it("filters a pressure-blocked queue larger than the claim-page budget before selecting ready work", async () => {
      const g = gov();
      g.setExternalPressure(async () => "Unraid mover");
      const engine = new JobEngine(ctx.handle.db);
      const first = await engine.enqueue("creator.acquire", {});
      const template = await ctx.handle.db
        .selectFrom("jobs")
        .selectAll()
        .where("id", "=", first)
        .executeTakeFirstOrThrow();
      await ctx.handle.db
        .insertInto("jobs")
        .values(
          Array.from({ length: 205 }, (_, index) => ({
            ...template,
            id: `pressure-queued-${index}`,
            correlation_id: `pressure-correlation-${index}`,
          }))
        )
        .execute();
      const available = await engine.enqueue("downloads.observe", {});
      const filter = await g.claimFilter();
      expect(filter).not.toBeNull();
      const selected = await ctx.handle.db
        .selectFrom("jobs")
        .select("id")
        .where(filter!.exclude)
        .execute();
      expect(selected.map((row) => row.id)).toEqual([available]);
      const refusal = await g.admit(job("creator.acquire"));
      expect(filter!.refusals.map((row) => row.reason)).toContain(refusal.reason);
    });

    it("counts a repeated resource key once per live lease, including after an empty poll", async () => {
      const g = gov({ global: { maxConcurrent: 20, reservedInteractive: 0 },
        keyLimits: { "client:busy": 2 } });
      const task = job("downloads.poll", { clientId: "busy" });
      expect((await g.admit(task)).admit).toBe(true);
      const profile = g.profileFor(task);
      await g.acquireLease("repeat-1", { ...profile, keys: ["client:busy", "client:busy"] });
      expect((await g.admit(task)).admit).toBe(true);
      await g.acquireLease("repeat-2", profile);
      const decision = await g.admit(task);
      expect(decision.reason).toMatch(/client:busy limit reached/);
      expect((await g.claimFilter(new Date()))?.refusals.map(r => r.reason)).toContain(decision.reason);
    });

    it("filters more than 200 key-saturated jobs before selecting a runnable tail", async () => {
      const g = gov({
        global: { maxConcurrent: 20, reservedInteractive: 0 },
        keyLimits: { "client:busy": 1 },
      });
      await seed(g, 1, job("downloads.poll", { clientId: "busy" }));
      const engine = new JobEngine(ctx.handle.db);
      const first = await engine.enqueue("downloads.poll", { clientId: "busy" });
      const template = await ctx.handle.db
        .selectFrom("jobs")
        .selectAll()
        .where("id", "=", first)
        .executeTakeFirstOrThrow();
      await ctx.handle.db
        .insertInto("jobs")
        .values(
          Array.from({ length: 205 }, (_, index) => ({
            ...template,
            id: `key-blocked-${index}`,
            correlation_id: `key-correlation-${index}`,
          }))
        )
        .execute();
      const tail = await engine.enqueue("downloads.poll", { clientId: "free" });
      const filter = (await g.claimFilter())!;
      expect(
        await ctx.handle.db
          .selectFrom("jobs")
          .select("id")
          .where(filter.exclude)
          .limit(200)
          .execute()
      ).toEqual([{ id: tail }]);
      const refused = await g.admit(template);
      expect(refused.reason).toBe("client:busy limit reached (1/1)");
      expect(filter.refusals.map((row) => row.reason)).toContain(refused.reason);
    });

    it("only prefilters exact string root members and leaves malformed or ambiguous JSON to admission", async () => {
      const g = gov({
        keyLimits: {
          "client:busy": 0,
          "indexer:busy": 0,
          "provider:busy": 0,
          "extractor:busy": 0,
          "domain:busy": 0,
          "integration:busy": 0,
          "unknown:busy": 0,
        },
      });
      const engine = new JobEngine(ctx.handle.db);
      const id = await engine.enqueue("downloads.poll", {});
      const filter = (await g.claimFilter())!;
      const cases: [string, boolean][] = [
        ["{}", false],
        ['{"clientId":"busy"}', true],
        ['{"indexerId":"busy"}', true],
        ['{"provider":"busy"}', true],
        ['{"extractor":"busy"}', true],
        ['{"domain":"busy"}', true],
        ['{"integrationId":"busy"}', true],
        ['{"clientId":"BUSY"}', false],
        ['{"clientId":"busy\\u0000free"}', false],
        ['{"clientId":"busy","client\\u0049d":"free"}', false],
        ['{"clientId":false}', false],
        ['{"clientId":123}', false],
        ['{"clientId":null}', false],
        ['{"clientId":{"value":"busy"}}', false],
        ['{"clientId":["busy"]}', false],
        ['{"nested":{"clientId":"busy"}}', false],
        ['[{"clientId":"busy"}]', false],
        ["null", false],
        ['"busy"', false],
        ['{"clientId":"busy"', false],
        ['{"unknown":"busy"}', false],
        ['{"clientId":"busy","clientId":"free"}', false],
        ['{"clientId":"free","clientId":"busy"}', dialect.name === "postgres"],
        ['{"clientId":"busy","clientId":"busy"}', dialect.name === "postgres"],
        ['{"clientId":"free","clientId":"busy","provider":"busy"}', dialect.name === "postgres"],
      ];
      for (const [payload, excluded] of cases) {
        await ctx.handle.db.updateTable("jobs").set({ payload }).where("id", "=", id).execute();
        const row = await ctx.handle.db
          .selectFrom("jobs")
          .selectAll()
          .where("id", "=", id)
          .executeTakeFirstOrThrow();
        const selected = await ctx.handle.db
          .selectFrom("jobs")
          .select("id")
          .where("id", "=", id)
          .where(filter.exclude)
          .execute();
        expect(selected.length === 0, payload).toBe(excluded);
        if (excluded) {
          const refusal = await g.admit(row);
          expect(refusal.admit, payload).toBe(false);
          const reason = await ctx.handle.db
            .selectFrom("jobs")
            .select("id")
            .where("id", "=", id)
            .where(filter.refusals.find((item) => item.reason === refusal.reason)!.when)
            .execute();
          expect(reason, payload).toHaveLength(1);
        }
      }
      expect(
        (await g.admit(job("downloads.poll", { clientId: "busy", provider: "busy" }))).reason
      ).toBe("client:busy limit reached (0/0)");
      // A later pool refusal must not relabel an ambiguous earlier key refusal.
      g.setPolicy({ keyLimits: { "client:busy": 0 }, pools: { net: 0 } });
      const ambiguous = '{"clientId":"free","clientId":"busy"}';
      await ctx.handle.db
        .updateTable("jobs")
        .set({ payload: ambiguous })
        .where("id", "=", id)
        .execute();
      const poolFilter = (await g.claimFilter())!;
      const selected = await ctx.handle.db
        .selectFrom("jobs")
        .select("id")
        .where("id", "=", id)
        .where(poolFilter.exclude)
        .execute();
      expect(selected.length).toBe(dialect.name === "sqlite" ? 1 : 0);
    });

    it("SQL pool and workload-key filters match admission including legacy workload rows", async () => {
      const g = gov({ pools: { net: 0 }, keyLimits: { "workload:integrity": 0 } });
      const engine = new JobEngine(ctx.handle.db);
      const network = await engine.enqueue("downloads.observe", {});
      const legacy = await engine.enqueue("media.integrity", {});
      await ctx.handle.db
        .updateTable("jobs")
        .set({ workload: "media" })
        .where("id", "=", legacy)
        .execute();
      const available = await engine.enqueue("subtitles.extract", {});
      const filter = await g.claimFilter();
      const selected = await ctx.handle.db
        .selectFrom("jobs")
        .select("id")
        .where(filter!.exclude)
        .execute();
      expect(selected.map((row) => row.id)).toEqual([available]);
      for (const id of [network, legacy]) {
        const row = await ctx.handle.db
          .selectFrom("jobs")
          .selectAll()
          .where("id", "=", id)
          .executeTakeFirstOrThrow();
        const refused = await g.admit(row);
        expect(refused.admit).toBe(false);
        expect(filter!.refusals.map((item) => item.reason)).toContain(refused.reason);
      }
    });
    it.each(["music.rendition.acquire", "music.rendition.desired.acquire"])(
      "admits %s through the interactive network pool",
      async (type) => {
        const g = gov({ pools: { net: 1 } });
        expect(g.profileFor(job(type))).toMatchObject({
          workload: "interactive",
          resourceClass: "net",
        });
        await seed(g, 1, job("acquire.search"));
        expect((await g.admit(job(type))).admit).toBe(false);
      }
    );
    it("admits explicit Music analysis through the interactive CPU pool", async () => {
      const g = gov({ pools: { cpu: 1 } });
      expect(g.profileFor(job("music.audio-analyze"))).toMatchObject({
        workload: "interactive",
        resourceClass: "cpu",
      });
      await seed(g, 1, job("media.analyze"));
      expect((await g.admit(job("music.audio-analyze"))).reason).toMatch(/cpu-heavy pool full/);
    });
    it("governs reviewed rename, resume and recovery through the disk import pool", async () => {
      const g = gov({ pools: { disk: 1 } });
      await seed(g, 1, job("import.grab"));
      for (const type of ["library.rename", "library.rename-resume", "library.rename-recover"]) {
        expect(g.profileFor(job(type))).toMatchObject({
          workload: "import",
          resourceClass: "disk",
        });
        expect((await g.admit(job(type))).reason).toMatch(/disk-heavy pool full/);
      }
    });
    /** seed N live leases for a job profile. */
    async function seed(
      g: ResourceGovernor,
      n: number,
      j: Parameters<ResourceGovernor["profileFor"]>[0]
    ) {
      const profile = g.profileFor(j);
      for (let i = 0; i < n; i++) await g.acquireLease(`seed-${Math.random()}`, profile);
    }

    it("reserves capacity for interactive work — background cannot consume the reserved slot", async () => {
      const g = gov({ global: { maxConcurrent: 2, reservedInteractive: 1 } });
      await seed(g, 1, job("creator.acquire")); // 1 archival running
      // an interactive job may use the reserved slot
      expect((await g.admit(job("acquire.search", {}, "interactive"))).admit).toBe(true);
      // another background job is refused — the last slot is reserved for interactive
      const bg = await g.admit(job("creator.acquire"));
      expect(bg.admit).toBe(false);
      expect(bg.reason).toMatch(/reserved for interactive/);
    });

    it("admits two existing-library scans without consuming the integrity workload slot", async () => {
      const g = gov();
      const scan = job("library.scan-existing");
      expect(g.profileFor(scan)).toMatchObject({ workload: "archival", resourceClass: "disk" });
      expect((await g.admit(scan)).admit).toBe(true);
      await seed(g, 1, scan);
      expect((await g.admit(scan)).admit).toBe(true);
      await seed(g, 1, scan);
      expect((await g.admit(scan)).reason).toMatch(/archival limited to 2/);
      expect((await g.admit(job("sessions.cleanup"))).admit).toBe(true);
      expect((await g.admit(job("library.integrity"))).admit).toBe(true);
      expect((await g.admit(job("books.enrich"))).admit).toBe(true);
    });

    it("keeps existing-library scans subject to the disk resource pool", async () => {
      const g = gov({ pools: { disk: 1 } });
      await seed(g, 1, job("library.scan-existing"));
      const decision = await g.admit(job("library.scan-existing"));
      expect(decision.admit).toBe(false);
      expect(decision.reason).toMatch(/disk-heavy pool full/);
      expect((await g.admit(job("books.enrich"))).admit).toBe(true);
    });

    it("H-resource: a stale worker's heartbeat cannot reanimate an expired lease or touch the new one", async () => {
      const g = gov();
      const profile = g.profileFor(job("import.grab"));
      // Worker A (generation 1) acquires lease L1 for job J
      const L1 = await g.acquireLease("job-J", profile);
      // L1 expires (A stalled past its lease)
      await ctx.handle.db
        .updateTable("resource_leases")
        .set({ expires_at: new Date(Date.now() - 60_000).toISOString() })
        .where("id", "=", L1)
        .execute();
      // Worker B (generation 2) re-claims J and acquires a NEW lease L2
      const L2 = await g.acquireLease("job-J", profile);
      const l2Before = await ctx.handle.db
        .selectFrom("resource_leases")
        .select("expires_at")
        .where("id", "=", L2)
        .executeTakeFirstOrThrow();

      // A wakes and heartbeats its (expired) lease L1
      await g.heartbeat(L1);
      // A CANNOT reanimate L1 — it stays expired
      const l1 = await ctx.handle.db
        .selectFrom("resource_leases")
        .selectAll()
        .where("id", "=", L1)
        .executeTakeFirstOrThrow();
      expect(new Date(l1.expires_at).getTime()).toBeLessThan(Date.now()); // still expired, not extended
      // A CANNOT touch L2 — B's lease is unchanged
      const l2 = await ctx.handle.db
        .selectFrom("resource_leases")
        .select("expires_at")
        .where("id", "=", L2)
        .executeTakeFirstOrThrow();
      expect(l2.expires_at).toBe(l2Before.expires_at);

      // recoverStale reclaims the expired L1; B (L2) remains the sole live lease
      expect(await g.recoverStale()).toBe(1);
      const live = await g.liveLeaseRows();
      expect(live.map((r) => r.id)).toEqual([L2]);

      // and B's own heartbeat DOES extend its live lease
      await g.heartbeat(L2);
      const l2After = await ctx.handle.db
        .selectFrom("resource_leases")
        .select("expires_at")
        .where("id", "=", L2)
        .executeTakeFirstOrThrow();
      expect(new Date(l2After.expires_at).getTime()).toBeGreaterThan(
        new Date(l2Before.expires_at).getTime()
      );
    });

    it("enforces global concurrency", async () => {
      const g = gov({ global: { maxConcurrent: 2, reservedInteractive: 0 } });
      await seed(g, 2, job("import.grab"));
      const d = await g.admit(job("import.grab"));
      expect(d.admit).toBe(false);
      expect(d.reason).toMatch(/global concurrency limit reached \(2\/2\)/);
    });

    it("enforces per-workload concurrency and per-key limits", async () => {
      const g = gov({
        global: { maxConcurrent: 20, reservedInteractive: 0 },
        workloads: {
          ...new ResourceGovernor(ctx.handle.db).policy().workloads,
          archival: { priority: 30, concurrency: 2 },
        },
        keyLimits: { "client:qbit": 3 },
      });
      await seed(g, 2, job("creator.acquire"));
      expect((await g.admit(job("creator.acquire"))).reason).toMatch(/archival limited to 2/);

      await seed(g, 3, job("import.grab", { clientId: "qbit" }));
      const d = await g.admit(job("import.grab", { clientId: "qbit" }));
      expect(d.reason).toMatch(/client:qbit limit reached \(3\/3\)/);
    });

    it("enforces resource-pool limits", async () => {
      const g = gov({ global: { maxConcurrent: 20, reservedInteractive: 0 }, pools: { cpu: 1 } });
      await seed(g, 1, job("audiobooks.m4b")); // cpu-class
      expect((await g.admit(job("media.analyze"))).reason).toMatch(/cpu-heavy pool full/);
    });

    it("aging promotes a long-waited low-priority job into a free slot (never starved)", async () => {
      const g = gov({
        global: { maxConcurrent: 4, reservedInteractive: 1 },
        workloads: {
          ...new ResourceGovernor(ctx.handle.db).policy().workloads,
          archival: { priority: 30, concurrency: 1 },
        },
        aging: { promoteAfterSeconds: 3600 },
      });
      await seed(g, 1, job("creator.acquire")); // archival at its concurrency limit (1)
      // a fresh archival job is refused
      expect((await g.admit(job("creator.acquire", {}, undefined, 0))).admit).toBe(false);
      // one that has waited > 1h is promoted into a free non-reserved slot
      expect((await g.admit(job("creator.acquire", {}, undefined, 7200))).admit).toBe(true);
    });

    it("respects heavy windows", async () => {
      // a window that does not include the current time
      const now = new Date();
      const start = `${String((now.getHours() + 2) % 24).padStart(2, "0")}:00`;
      const end = `${String((now.getHours() + 3) % 24).padStart(2, "0")}:00`;
      const g = gov({ windows: { heavy: { start, end, workloads: ["archival"] } } });
      const d = await g.admit(job("creator.acquire"));
      expect(d.admit).toBe(false);
      expect(d.reason).toMatch(/allowed only/);
    });

    it("A20: evaluates heavy windows in the configured time zone, not the process local time", async () => {
      const at = new Date("2026-07-01T10:00:00.000Z"); // 15:30 in Asia/Kolkata (UTC+5:30)
      const window = { start: "15:00", end: "16:00", workloads: ["archival" as const] };
      expect(minutesOfDay(at, "UTC")).toBe(600);
      expect(minutesOfDay(at, "Asia/Kolkata")).toBe(930);
      expect(minutesOfDay(new Date("2026-07-01T22:00:00.000Z"), "Europe/Brussels")).toBe(0); // DST
      const kolkata = gov({ windows: { heavy: { ...window, timeZone: "Asia/Kolkata" } } });
      expect((await kolkata.admit(job("creator.acquire"), at)).admit).toBe(true);
      const utc = gov({ windows: { heavy: { ...window, timeZone: "UTC" } } });
      const refused = await utc.admit(job("creator.acquire"), at);
      expect(refused.admit).toBe(false);
      expect(refused.reason).toBe("heavy jobs (archival) allowed only 15:00–16:00 (UTC)");
      // the SQL pre-filter refuses with the identical reason in the same zone
      const filter = await utc.claimFilter(at);
      expect(filter?.refusals.map((refusal) => refusal.reason)).toContain(refused.reason);
      expect(await kolkata.claimFilter(at)).toBeNull();
      expect(isSupportedTimeZone("Europe/Brussels")).toBe(true);
      expect(isSupportedTimeZone("Mars/Olympus_Mons")).toBe(false);
    });

    it("P3-5: a stored invalid time zone keeps heavy work waiting and says why", async () => {
      const g = gov({
        windows: {
          heavy: { start: "00:00", end: "23:59", workloads: ["archival"], timeZone: "Mars/Base" },
        },
      });
      const refused = await g.admit(job("creator.acquire"));
      expect(refused.admit).toBe(false);
      expect(refused.reason).toContain('invalid time zone "Mars/Base"');
      expect((await g.claimFilter())?.refusals.map((r) => r.reason)).toContain(refused.reason);
    });

    it("A20: aging never promotes background work into reserved interactive capacity", async () => {
      const g = gov({
        global: { maxConcurrent: 2, reservedInteractive: 1 },
        aging: { promoteAfterSeconds: 60 },
      });
      await seed(g, 1, job("creator.acquire"));
      const aged = await g.admit(job("creator.acquire", {}, undefined, 7200));
      expect(aged.admit).toBe(false);
      expect(aged.reason).toMatch(/reserved for interactive/);
    });

    it("leases: acquire → live, release frees, and stale leases are reclaimed", async () => {
      const g = gov();
      const profile = g.profileFor(job("import.grab"));
      await g.acquireLease("job-1", profile);
      expect((await g.liveLeaseRows()).length).toBe(1);
      await g.release("job-1");
      expect((await g.liveLeaseRows()).length).toBe(0);

      // a stale (expired, unreleased) lease — worker died — is reclaimed
      await ctx.handle.db
        .insertInto("resource_leases")
        .values({
          id: "stale",
          job_id: "dead",
          workload: "import",
          resource_class: "disk",
          keys: "[]",
          acquired_at: nowIso(),
          heartbeat_at: nowIso(),
          expires_at: new Date(Date.now() - 1000).toISOString(),
          released_at: null,
        })
        .execute();
      expect(await g.recoverStale()).toBe(1);
      expect((await g.liveLeaseRows()).length).toBe(0);
    });
  });
}
