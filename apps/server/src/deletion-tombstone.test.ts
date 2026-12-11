import { describe, expect, it } from "vitest";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { TombstoneService } from "@mediarr/metadata";

describe("deletion tombstone reacquisition fence", () => {
  it("keeps global and exact representation scopes distinct and clearable", async () => {
    const ctx = await createSqliteTestDb();
    try {
      const service = new TombstoneService(ctx.handle.db);
      const slot = await service.record({ resourceRef: "movie:m1", identityId: "m1", representationSlot: "2160p", title: "Example", reason: "operator_deleted" });
      expect(await service.blockFor("movie:m1", "1080p")).toBeNull();
      expect((await service.blockFor("movie:m1", "2160p"))?.id).toBe(slot);
      expect((await service.list())[0]?.representationSlot).toBe("2160p");
      expect(await service.clear(slot)).toBe(true);
      expect(await service.blockFor("movie:m1", "2160p")).toBeNull();
      const global = await service.record({ resourceRef: "movie:m1", identityId: "m1", title: "Example", reason: "retention_pruned" });
      expect((await service.blockFor("movie:m1", "1080p"))?.id).toBe(global);
    } finally { await ctx.cleanup(); }
  });

  it("requires evidence for other and is idempotent per active scope", async () => {
    const ctx = await createSqliteTestDb();
    try {
      const service = new TombstoneService(ctx.handle.db);
      await expect(service.record({ resourceRef: "series:s1", title: "Series", reason: "other" })).rejects.toThrow("requires a detail");
      const a = await service.record({ resourceRef: "series:s1", title: "Series", reason: "other", detail: "owner decision" });
      const b = await service.record({ resourceRef: "series:s1", title: "Series", reason: "policy_removed" });
      expect(b).toBe(a);
      expect((await service.list()).length).toBe(1);
    } finally { await ctx.cleanup(); }
  });
});
