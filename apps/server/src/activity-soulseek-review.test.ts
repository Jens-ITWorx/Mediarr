import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { ActivityProjection } from "./services/activity-projection.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

describe.each(await testDialects())("Soulseek review Activity [$name]", ({ create }) => {
  let ctx: TestDbContext;
  let runtime: Runtime;
  let activity: ActivityProjection;
  beforeEach(async () => {
    ctx = await create();
    runtime = createRuntime(ctx.handle.db);
    activity = new ActivityProjection(ctx.handle.db, runtime);
  });
  afterEach(async () => {
    await runtime.stop();
    await ctx.cleanup();
  });
  async function transfer(id: string, state: string, error: string | null = null, album = "target") {
    await ctx.handle.db.insertInto("soulseek_transfers").values({
      id, resource_ref: `album:${album}`, album_identity_id: album, snapshot_id: null,
      username: "fixture-peer", candidate: JSON.stringify({ secret: "private-candidate-payload" }),
      state, completed_path: "/private/completed/batch", error, correlation_id: `transfer:${id}`,
      created_at: "2026-10-10T10:00:00.000Z", updated_at: "2026-10-10T11:00:00.000Z",
    }).execute();
  }

  it.each([
    "Legacy transfer has no bound edition; review required",
    "Music import target changed; review the edition before retrying",
    "Music import source identity changed; review placed files",
    null,
  ])("places persisted review state in Attention with a truthful operator action: %s", async (reason) => {
    await transfer("review", "needs_review", reason);
    const before = await ctx.handle.db.selectFrom("soulseek_transfers").selectAll().execute();
    const page = await activity.list("ATTENTION", { limit: 10, order: "desc", domain: "music" });
    expect(page.items).toHaveLength(1);
    expect(page.items[0]).toMatchObject({
      id: "soulseek:review", bucket: "ATTENTION", phase: "BLOCKED", state: "needs_review",
      attention: true, completedAt: null, cancellation: "NOT_CANCELLABLE",
      error: { code: "IMPORT_REVIEW_REQUIRED", userActionRequired: true,
        whatHappened: "Music acquisition requires review before it can continue.",
        why: reason ?? "Music acquisition requires operator review.",
        mediarrAction: "Mediarr retained the transfer and available download or import evidence for inspection." },
    });
    expect(page.items[0]!.error!.mediarrAction).not.toMatch(/no file operation|automatic retry/i);
    expect((await activity.list("ACTIVE", { limit: 10, order: "desc" })).items).toEqual([]);
    expect((await activity.list("HISTORY", { limit: 10, order: "desc" })).items).toEqual([]);
    expect((await activity.detail("soulseek:review"))?.item).toMatchObject(page.items[0]!);
    expect(JSON.stringify(page)).not.toMatch(/private-candidate-payload|private\/completed/);
    expect(await ctx.handle.db.selectFrom("soulseek_transfers").selectAll().execute()).toEqual(before);
  });

  it("preserves valid download-completed, imported and failed transfer semantics", async () => {
    await transfer("downloaded", "completed");
    await transfer("imported", "imported");
    await transfer("failed", "failed", "peer failed");
    const active = await activity.list("ACTIVE", { limit: 10, order: "asc" });
    expect(active.items).toHaveLength(1);
    expect(active.items[0]).toMatchObject({ id: "soulseek:downloaded", bucket: "ACTIVE",
      phase: "DOWNLOADED", state: "completed", attention: false, error: null, completedAt: null });
    expect((await activity.detail("soulseek:imported"))?.item)
      .toMatchObject({ bucket: "HISTORY", phase: "COMPLETED", attention: false });
    expect((await activity.list("ATTENTION", { limit: 10, order: "asc" })).items.map((item) => item.id))
      .toEqual(["soulseek:failed"]);
  });

  it.each(["asc", "desc"] as const)("keeps filtered Attention counts and tied cursor pages complete in %s order", async (order) => {
    const expected = [];
    for (let index = 0; index < 12; index++) {
      const id = `review-${String(index).padStart(2, "0")}`;
      await transfer(id, "needs_review", "Music import requires review");
      expected.push(`soulseek:${id}`);
    }
    await transfer("foreign", "needs_review", "Different album", "other");
    await transfer("downloaded", "completed");
    await transfer("failed", "failed", "peer failed");
    const filter = { order, domain: "music", entity: "album:target", source: "slskd", phase: "BLOCKED" as const };
    const count = await activity.list("ATTENTION", { ...filter, limit: 100 });
    expect(count.items.filter((item) => item.attention)).toHaveLength(12);
    expect(count.page.hasMore).toBe(false);
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let attempt = 0; attempt < 15; attempt++) {
      const page = await activity.list("ATTENTION", { ...filter, limit: 1, ...(cursor ? { cursor } : {}) });
      seen.push(...page.items.map((item) => item.id));
      if (!page.page.hasMore) break;
      expect(page.page.cursor).toBeTruthy();
      cursor = page.page.cursor!;
    }
    expect(seen).toEqual(order === "asc" ? expected : expected.reverse());
    expect((await activity.list("ATTENTION", { ...filter, domain: "movie", limit: 10 })).items).toEqual([]);
    expect((await activity.list("ATTENTION", { ...filter, entity: "album:other", limit: 10 })).items).toHaveLength(1);
  });

  it("sanitizes review reasons without leaking transfer candidate data", async () => {
    await transfer("review", "needs_review", "Review https://peer.invalid/?token=raw-token password=raw-password");
    const detail = await activity.detail("soulseek:review");
    expect(detail?.item.error).toMatchObject({ code: "IMPORT_REVIEW_REQUIRED", userActionRequired: true });
    expect(detail?.item.error?.why).toContain("[withheld URL]");
    expect(JSON.stringify(detail)).not.toMatch(/peer.invalid|raw-token|raw-password|private-candidate-payload/);
  });
});
