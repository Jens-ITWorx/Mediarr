import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { FileAssetRepository } from "./files.js";

describe.each(await testDialects())("Fresh file inventory [$name]", ({ create }) => {
  let ctx: TestDbContext;
  beforeEach(async () => {
    ctx = await create();
  });
  afterEach(async () => {
    await ctx.cleanup();
  });
  it("never adopts or overwrites a row that appeared before exclusive registration", async () => {
    const files = new FileAssetRepository(ctx.handle.db);
    const filePath = `/disposable/${randomUUID()}.flac`;
    const original = await files.upsertByPath({
      path: filePath,
      sizeBytes: 123,
      mediaInfo: { foreign: true },
    });
    await expect(
      files.upsertByPath(
        { path: filePath, sizeBytes: 456, mediaInfo: { reviewed: true } },
        { requireFresh: true }
      )
    ).rejects.toThrow(/already registered/);
    expect(await files.get(original.id)).toEqual(original);
  });
  it("creates an independent row on an unregistered path and preserves ordinary upserts", async () => {
    const files = new FileAssetRepository(ctx.handle.db);
    const filePath = `/disposable/${randomUUID()}.flac`;
    const fresh = await files.upsertByPath(
      { path: filePath, sizeBytes: 123 },
      { requireFresh: true }
    );
    const updated = await files.upsertByPath({ path: filePath, sizeBytes: 456 });
    expect(updated.id).toBe(fresh.id);
    expect(updated.size_bytes).toBe(456);
  });
});
