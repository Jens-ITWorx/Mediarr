import { describe, expect, it } from "vitest";
import { createPostgresDb } from "@mediarr/database";
import { testDialects } from "@mediarr/database/testing";
import { listHeldBackActions, summarizeHeldBackActions } from "./services/heldBackActions.js";
import { observeReleasePreview } from "./services/observeReleasePreview.js";

/**
 * Audit 2026-12-24: the held-back summary and list read the event payload with SQLite's
 * json_extract, which PostgreSQL does not have; on PostgreSQL both failed and the Observe release
 * preview reported its held-back section as unavailable.
 */
const dialects = await testDialects();
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

describe.each(dialects)("held-back actions read the event payload [$name]", ({ create }) => {
  it("groups by job type and effect class, lists items and feeds the release preview", async () => {
    const ctx = await create();
    const db = ctx.handle.db;
    try {
      const event = (id: string, type: string, payload: Record<string, unknown>, at = ago(60_000)) =>
        db.insertInto("events").values({
          id, type, occurred_at: at, correlation_id: null, resource_ref: null, job_id: null,
          payload: JSON.stringify(payload),
        }).execute();
      await event("e1", "job.suppressed", { type: "library.rename", effectClass: "FILESYSTEM_WRITE", reason: "observe" });
      await event("e2", "job.admission_denied", { type: "library.rename", effectClass: "FILESYSTEM_WRITE" });
      await event("e3", "job.suppressed", { type: "adult.sync", effectClass: "ACQUISITION" });
      await event("e4", "acquire.suppressed", { reason: "observe" });

      const since = ago(60 * 60_000);
      const summary = await summarizeHeldBackActions(db, { since, hidePrivate: true });
      expect(summary.total).toBe(3); // the adult job type is outside the private scope
      expect(summary.groups).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: "job", jobType: "library.rename", effectClass: "FILESYSTEM_WRITE", count: 2 }),
        expect.objectContaining({ kind: "acquire", count: 1 }),
      ]));

      const listed = await listHeldBackActions(db, { since, hidePrivate: true, limit: 10, labels: async () => new Map() });
      expect(listed.items.map((item) => item.id).sort()).toEqual(["e1", "e2", "e4"]);

      const preview = await observeReleasePreview(db, { preview: async () => null }, { since, hidePrivate: true });
      expect(preview.heldBack).toMatchObject({ available: true, total: 3 });
    } finally {
      await ctx.cleanup();
    }
  });
});

describe("held-back actions on PostgreSQL", () => {
  it("read the payload as jsonb, never with SQLite's json_extract", async () => {
    // Compile only: each statement is captured and stopped before a connection is ever opened, so
    // this runs without a PostgreSQL server (the dialect lane above runs it for real when one is set).
    const probe = createPostgresDb("postgres://mediarr@127.0.0.1:1/never");
    const statements: string[] = [];
    const capture = probe.db.withPlugin({
      transformQuery: ({ node, queryId }) => {
        statements.push(probe.db.getExecutor().compileQuery(node, queryId).sql);
        throw new Error("captured");
      },
      transformResult: async ({ result }) => result,
    });
    const since = ago(60 * 60_000);
    try {
      await expect(summarizeHeldBackActions(capture, { since, hidePrivate: true })).rejects.toThrow("captured");
      await expect(listHeldBackActions(capture, { since, hidePrivate: true, limit: 10, labels: async () => new Map() }))
        .rejects.toThrow("captured");
    } finally {
      await probe.destroy();
    }
    expect(statements).toHaveLength(2);
    for (const statement of statements) {
      expect(statement).not.toMatch(/json_extract/);
      expect(statement).toContain("(events.payload::jsonb ->> 'type')");
    }
    expect(statements[0]).toContain("(events.payload::jsonb ->> 'effectClass')");
  });
});
