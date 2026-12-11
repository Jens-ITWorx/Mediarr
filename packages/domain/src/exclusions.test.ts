import { describe, expect, it } from "vitest";
import { nowIso } from "@mediarr/database";
import { testDialects } from "@mediarr/database/testing";
import {
  AcquisitionExclusionRepository,
  domainFromResourceRef,
  scopedResourceRef,
} from "./exclusions.js";

const dialects = await testDialects();

describe.each(dialects)("AcquisitionExclusionRepository [$name]", ({ create }) => {
  it("stores every scope, deduplicates active rules, and clears without erasing audit history", async () => {
    const { handle, cleanup } = await create();
    try {
      const repo = new AcquisitionExclusionRepository(handle.db);
      const global = await repo.record({
        scopeType: "global",
        title: "Global pause",
        reason: "operator is reviewing the queue",
        createdBy: "admin-1",
      });
      const duplicate = await repo.record({
        scopeType: "global",
        title: "Global pause",
        reason: "operator is reviewing the queue",
        createdBy: "admin-2",
      });
      expect(duplicate.id).toBe(global.id);

      const domain = await repo.record({
        scopeType: "domain",
        domain: "movie",
        title: "Movies off",
        reason: "library review",
      });
      const item = await repo.record({
        scopeType: "item",
        resourceRef: "movie:movie-1",
        title: "Movie 1",
        reason: "duplicate source",
      });
      const representation = await repo.record({
        scopeType: "representation",
        resourceRef: "movie:movie-1",
        representationSlot: "2160p",
        title: "Movie 1 UHD",
        reason: "storage budget",
      });

      expect(domain.scopeType).toBe("domain");
      expect(item.resourceRef).toBe("movie:movie-1");
      expect(representation.resourceRef).toBe("movie:movie-1");
      expect(representation.representationSlot).toBe("2160p");

      expect(await repo.clear(global.id, "admin-3")).toBe(true);
      expect(await repo.clear(global.id, "admin-4")).toBe(false);
      const audit = await repo.list({ includeCleared: true });
      const cleared = audit.find((row) => row.id === global.id)!;
      expect(cleared.clearedBy).toBe("admin-3");
      expect(cleared.clearedAt).toBeTruthy();
      expect(audit).toHaveLength(4);
    } finally {
      await cleanup();
    }
  });

  it("matches with most-specific precedence and respects representation isolation", async () => {
    const { handle, cleanup } = await create();
    try {
      const repo = new AcquisitionExclusionRepository(handle.db);
      await repo.record({
        scopeType: "global",
        title: "All acquisition",
        reason: "maintenance",
      });
      await repo.record({
        scopeType: "domain",
        domain: "movie",
        title: "Movie acquisition",
        reason: "movie policy",
      });
      const item = await repo.record({
        scopeType: "item",
        resourceRef: "movie:m1",
        title: "M1",
        reason: "operator decision",
      });
      const uhd = await repo.record({
        scopeType: "representation",
        resourceRef: "movie:m1",
        representationSlot: "2160p",
        title: "M1 UHD",
        reason: "UHD retired",
      });

      const globalMatch = await repo.find({ resourceRef: "book:b1", domain: "book" });
      expect(globalMatch?.id).not.toBe(item.id);
      expect(globalMatch?.scopeType).toBe("global");
      const itemMatch = await repo.find({ resourceRef: "movie:m1" });
      expect(itemMatch?.id).toBe(item.id);
      const uhdMatch = await repo.find({ resourceRef: "movie:m1", representationSlot: "2160p" });
      expect(uhdMatch?.id).toBe(uhd.id);
      expect(domainFromResourceRef(scopedResourceRef("episode:e1", "hd"))).toBe("series");
    } finally {
      await cleanup();
    }
  });

  it("treats only active deliberate tombstones as acquisition blocks", async () => {
    const { handle, cleanup } = await create();
    try {
      const repo = new AcquisitionExclusionRepository(handle.db);
      await handle.db
        .insertInto("deletion_tombstones")
        .values({
          id: "tombstone-1",
          resource_ref: "movie:deleted",
          identity_id: "deleted",
          title: "Deleted",
          year: 2020,
          reason: "operator_deleted",
          detail: "kept out by operator",
          blocks_reacquire: 1,
          created_at: nowIso(),
          created_by: "admin",
          cleared_at: null,
        })
        .execute();
      await handle.db
        .insertInto("deletion_tombstones")
        .values({
          id: "tombstone-2",
          resource_ref: "movie:offline",
          identity_id: "offline",
          title: "Offline",
          year: null,
          reason: "storage_offline",
          detail: null,
          blocks_reacquire: 0,
          created_at: nowIso(),
          created_by: null,
          cleared_at: null,
        })
        .execute();
      expect((await repo.find({ resourceRef: "movie:deleted" }))?.kind).toBe("tombstone");
      expect(await repo.find({ resourceRef: "movie:offline" })).toBeNull();
      await handle.db
        .updateTable("deletion_tombstones")
        .set({ cleared_at: nowIso() })
        .where("id", "=", "tombstone-1")
        .execute();
      expect(await repo.find({ resourceRef: "movie:deleted" })).toBeNull();
    } finally {
      await cleanup();
    }
  });
});
