import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { ActivityProjection } from "./services/activity-projection.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

describe.each(await testDialects())("Activity query contract ($name)", ({ create }) => {
  let ctx: TestDbContext;
  let runtime: Runtime;

  beforeEach(async () => {
    ctx = await create();
    runtime = createRuntime(ctx.handle.db);
  });

  afterEach(async () => {
    await runtime.stop();
    await ctx.cleanup();
  });

  it("keeps filtered history pagination and ordering dialect-independent", async () => {
    for (let i = 0; i < 12; i++) {
      const id = await runtime.engine.enqueue(
        "dialect.fixture",
        {},
        { resourceRef: `${i % 2 ? "movie" : "episode"}:entity-${i}`, correlationId: `dialect-${i}` }
      );
      await ctx.handle.db
        .updateTable("jobs")
        .set({
          status: i === 3 ? "failed" : "succeeded",
          finished_at: "2026-08-29T10:30:00.000Z",
          error: i === 3 ? JSON.stringify({ message: "fixture failed" }) : null,
        })
        .where("id", "=", id)
        .execute();
    }
    const projection = new ActivityProjection(ctx.handle.db, runtime);
    const first = await projection.list("HISTORY", { domain: "movie", limit: 3, order: "desc" });
    expect(first.items).toHaveLength(3);
    expect(first.items.every((item) => item.domain === "movie")).toBe(true);
    expect(first.page.cursor).toBeTruthy();
    const second = await projection.list("HISTORY", {
      domain: "movie",
      limit: 3,
      order: "desc",
      cursor: first.page.cursor!,
    });
    expect(new Set([...first.items, ...second.items].map((item) => item.id)).size).toBe(6);
    const ascFirst = await projection.list("HISTORY", { domain: "movie", limit: 3, order: "asc" });
    const ascSecond = await projection.list("HISTORY", {
      domain: "movie",
      limit: 3,
      order: "asc",
      cursor: ascFirst.page.cursor!,
    });
    expect(new Set([...ascFirst.items, ...ascSecond.items].map((item) => item.id)).size).toBe(6);
  });

  it("keeps Music audit identity admission, bounded payloads and cursor ties dialect-independent", async () => {
    const db = ctx.handle.db;
    const entity = `album:${randomUUID()}`;
    const occurred_at = "2026-10-10T10:00:00.000Z";
    const ids: string[] = [];
    for (const type of [
      "music.quality-policy.updated",
      "music.album.release.changed",
      "music.import.recovered",
      "music.import.continued",
    ]) {
      const id = randomUUID();
      ids.push(`event:${id}`);
      await db
        .insertInto("events")
        .values({
          id,
          type,
          resource_ref: entity,
          correlation_id: null,
          job_id: null,
          occurred_at,
          payload: "private-evidence".repeat(100_000),
        })
        .execute();
    }
    for (let i = 0; i < 30; i++) {
      await db
        .insertInto("events")
        .values({
          id: `malformed-${i}`,
          type: "music.quality-policy.updated",
          resource_ref: entity,
          correlation_id: null,
          job_id: null,
          occurred_at,
          payload: "{}",
        })
        .execute();
    }
    const observed: unknown[] = [];
    const projection = new ActivityProjection(
      db.withPlugin({
        transformQuery: ({ node }) => node,
        async transformResult({ result }) {
          observed.push(...result.rows);
          return result;
        },
      }),
      runtime
    );
    for (const order of ["asc", "desc"] as const) {
      const first = await projection.list("HISTORY", { domain: "music", entity, order, limit: 2 });
      expect(first.page.cursor).toBeTruthy();
      const second = await projection.list("HISTORY", {
        domain: "music",
        entity,
        order,
        limit: 2,
        cursor: first.page.cursor!,
      });
      const expected = [...ids].sort((a, b) => a.localeCompare(b));
      expect([...first.items, ...second.items].map((item) => item.id)).toEqual(
        order === "asc" ? expected : expected.reverse()
      );
      expect(second.page.hasMore).toBe(false);
    }
    for (const id of ids) {
      const detail = await projection.detail(id);
      expect(detail?.item).toMatchObject({
        domain: "music",
        phase: "COMPLETED",
        importRef: null,
        jobRef: null,
      });
      expect(detail?.transitions).toHaveLength(1);
    }
    expect(JSON.stringify(observed)).not.toMatch(/private-evidence|malformed-/);
  });
});
