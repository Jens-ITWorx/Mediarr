import { describe, expect, it } from "vitest";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { JobEngine, type JobContext } from "./engine.js";

describe("destructive handler execution fence", { timeout: 120_000 }, () => {
  it.each(["expired", "superseded", "cancel_requested", "finished"] as const)(
    "allows its current lease and refuses a %s execution before another effect",
    async (condition) => {
      const fixture = await createSqliteTestDb();
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let captured!: (context: JobContext) => void;
      const contextReady = new Promise<JobContext>((resolve) => {
        captured = resolve;
      });
      const engine = new JobEngine(fixture.handle.db, { pollMs: 60_000, leaseMs: 300_000 });
      engine.registerHandler("fenced-effect", async (context) => {
        captured(context);
        await held;
        return null;
      });
      try {
        const id = await engine.enqueue("fenced-effect", {});
        await engine.start();
        const context = await contextReady;
        expect(context.assertActive).toBeTypeOf("function");
        await expect(context.assertActive!()).resolves.toBeUndefined();
        const row = await fixture.handle.db
          .selectFrom("jobs")
          .selectAll()
          .where("id", "=", id)
          .executeTakeFirstOrThrow();
        const changed =
          condition === "expired"
            ? { lease_expires_at: "2000-01-01T00:00:00.000Z" }
            : condition === "superseded"
              ? { execution_generation: row.execution_generation + 1 }
              : condition === "cancel_requested"
                ? { cancel_requested: 1 }
                : { status: "succeeded" as const };
        await fixture.handle.db.updateTable("jobs").set(changed).where("id", "=", id).execute();
        // The abort polling interval has not elapsed: the fresh database fence itself must deny.
        expect(context.signal.aborted).toBe(false);
        await expect(context.assertActive!()).rejects.toThrow("cancelled, expired or superseded");
      } finally {
        release();
        await engine.stop();
        await fixture.cleanup();
      }
    }
  );
});
