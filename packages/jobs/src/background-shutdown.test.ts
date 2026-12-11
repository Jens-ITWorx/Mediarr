import { describe, expect, it } from "vitest";
import type { Db } from "@mediarr/database";
import { testDialects } from "@mediarr/database/testing";
import { JobEngine } from "./engine.js";
import { Scheduler } from "./scheduler.js";
import { Outbox } from "./outbox.js";

function pausedSelect(table: string, claim = false) {
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const ready = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const queries = new WeakSet<object>();
  let reads = 0;
  let armed = false;
  const plugin: Parameters<Db["withPlugin"]>[0] = {
    transformQuery(args) {
      if (
        armed &&
        (claim
          ? args.node.kind === "UpdateQueryNode" &&
            JSON.stringify(args.node.updates).includes('"delivering"')
          : args.node.kind === "SelectQueryNode" &&
            JSON.stringify(args.node.from).includes(`"${table}"`))
      )
        queries.add(args.queryId);
      return args.node;
    },
    async transformResult(args) {
      if (queries.has(args.queryId)) {
        reads++;
        if (reads === 1) {
          entered();
          await gate;
        }
      }
      return args.result;
    },
  };
  return {
    plugin,
    ready,
    release,
    arm: () => {
      armed = true;
    },
    reads: () => reads,
  };
}

for (const dialect of await testDialects())
  describe(`background shutdown [${dialect.name}]`, () => {
    it("drains a delivery whose durable claim already began when stop was requested", async () => {
      const ctx = await dialect.create();
      const pause = pausedSelect("outbox", true);
      const outbox = new Outbox(ctx.handle.db.withPlugin(pause.plugin), { pollMs: 60000 });
      let calls = 0;
      outbox.registerDeliverer("fixture", async () => {
        calls++;
      });
      await outbox.enqueue("fixture", { item: 1 });
      await outbox.enqueue("fixture", { item: 2 });
      pause.arm();
      const starting = outbox.start();
      let stopping: Promise<void> | undefined;
      try {
        await pause.ready;
        let stopped = false;
        stopping = outbox.stop().then(() => {
          stopped = true;
        });
        await new Promise((resolve) => setTimeout(resolve, 15));
        expect(stopped).toBe(false);
        expect(calls).toBe(0);
        pause.release();
        await starting;
        await stopping;
        expect(calls).toBe(1);
        expect(
          (await ctx.handle.db.selectFrom("outbox").select("status").execute())
            .map((row) => row.status)
            .sort()
        ).toEqual(["delivered", "pending"]);
      } finally {
        pause.release();
        await starting;
        await stopping;
        await outbox.stop();
        await ctx.cleanup();
      }
    });
    it("finishes the already-started delivery but leaves later outbox items pending", async () => {
      const ctx = await dialect.create();
      const outbox = new Outbox(ctx.handle.db, { pollMs: 60000 });
      let release!: () => void;
      let entered!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const ready = new Promise<void>((resolve) => {
        entered = resolve;
      });
      let calls = 0;
      outbox.registerDeliverer("fixture", async () => {
        calls++;
        entered();
        await gate;
      });
      await outbox.enqueue("fixture", { item: 1 });
      await outbox.enqueue("fixture", { item: 2 });
      const starting = outbox.start();
      let stopping: Promise<void> | undefined;
      try {
        await ready;
        let stopped = false;
        stopping = outbox.stop().then(() => {
          stopped = true;
        });
        await new Promise((resolve) => setTimeout(resolve, 15));
        expect(stopped).toBe(false);
        release();
        await starting;
        await stopping;
        expect(calls).toBe(1);
        const rows = await ctx.handle.db.selectFrom("outbox").select("status").execute();
        expect(rows.map((row) => row.status).sort()).toEqual(["delivered", "pending"]);
      } finally {
        release();
        await starting;
        await stopping;
        await outbox.stop();
        await ctx.cleanup();
      }
    });
    it.each(["scheduler", "outbox"] as const)(
      "%s drains its in-flight read without dispatching or rescheduling after stop",
      async (kind) => {
        const ctx = await dialect.create();
        const pause = pausedSelect(kind === "scheduler" ? "job_schedules" : "outbox");
        const db = ctx.handle.db.withPlugin(pause.plugin);
        const scheduler = new Scheduler(db, new JobEngine(db), 10);
        const outbox = new Outbox(db, { pollMs: 10 });
        let deliveries = 0;
        outbox.registerDeliverer("fixture", async () => {
          deliveries++;
        });
        if (kind === "scheduler")
          await scheduler.define("fixture", "fixture", { kind: "interval", everyMs: 60000 }, null, {
            runImmediately: true,
          });
        else await outbox.enqueue("fixture", { message: "synthetic" });
        const service = kind === "scheduler" ? scheduler : outbox;
        pause.arm();
        const starting = service.start();
        let stopping: Promise<void> | undefined;
        try {
          await pause.ready;
          let stopped = false;
          stopping = Promise.resolve(service.stop()).then(() => {
            stopped = true;
          });
          await new Promise((resolve) => setTimeout(resolve, 15));
          expect(stopped).toBe(false);
          pause.release();
          await starting;
          await stopping;
          expect(deliveries).toBe(0);
          expect(await ctx.handle.db.selectFrom("jobs").selectAll().execute()).toHaveLength(0);
          const reads = pause.reads();
          await new Promise((resolve) => setTimeout(resolve, 30));
          expect(pause.reads()).toBe(reads);
          if (kind === "outbox")
            expect(
              (
                await outbox.get(
                  (await ctx.handle.db.selectFrom("outbox").select("id").executeTakeFirstOrThrow())
                    .id
                )
              )?.status
            ).toBe("pending");
        } finally {
          pause.release();
          await starting;
          await stopping;
          await service.stop();
          await ctx.cleanup();
        }
      }
    );
  });
