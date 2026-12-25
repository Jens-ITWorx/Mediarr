import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { createRuntime } from "./services/runtime.js";

it("marks TVDB-only provider failure as a failed enrichment job while catalog misses remain successful", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mediarr-tvdb-job-"));
  const ctx = await createSqliteTestDb();
  const runtime = createRuntime(ctx.handle.db, { dataDir: dir, pollMs: 10 });
  const refresh = vi.spyOn(runtime.metadata, "refresh");
  const base = {
    identityId: "fixture",
    fieldsApplied: {},
    fieldsSkippedLocked: [],
    aliasesUpdated: 0,
    conflicts: [],
  };
  try {
    refresh.mockResolvedValue({
      ...base,
      providersFailed: [{ provider: "tvdb", error: "fixture connection failure" }],
      providersSkipped: [{ provider: "tmdb", reason: "not configured" }],
    });
    await runtime.engine.start();
    const failed = await runtime.engine.enqueue(
      "library.enrich",
      { identityId: "fixture", kind: "series", title: "Fixture", year: null },
      { maxAttempts: 1 }
    );
    await vi.waitFor(async () => expect((await runtime.engine.get(failed))?.status).toBe("failed"));
    expect((await runtime.engine.get(failed))?.error).toContain("governed TheTVDB enrichment");
    refresh.mockResolvedValue({
      ...base,
      providersFailed: [{ provider: "tvdb", error: "fixture connection failure" }],
      providersSkipped: [{ provider: "tmdb", reason: "no matching catalog entry" }],
    });
    const noFallback = await runtime.engine.enqueue(
      "library.enrich",
      { identityId: "fixture-no-fallback", kind: "series", title: "Fixture", year: null },
      { maxAttempts: 1 }
    );
    await vi.waitFor(async () =>
      expect((await runtime.engine.get(noFallback))?.status).toBe("failed")
    );
    refresh.mockResolvedValue({
      ...base,
      providersFailed: [],
      providersSkipped: [
        { provider: "tmdb", reason: "not configured" },
        { provider: "tvdb", reason: "no matching catalog entry" },
      ],
    });
    const miss = await runtime.engine.enqueue(
      "library.enrich",
      { identityId: "fixture2", kind: "series", title: "Fixture2", year: null },
      { maxAttempts: 1 }
    );
    await vi.waitFor(async () =>
      expect((await runtime.engine.get(miss))?.status).toBe("succeeded")
    );
    refresh.mockResolvedValue({
      ...base,
      providersFailed: [{ provider: "tvdb", error: "fixture connection failure" }],
      providersSkipped: [],
      fieldsApplied: { poster: "tmdb" },
    });
    const fallback = await runtime.engine.enqueue(
      "library.enrich",
      { identityId: "fixture3", kind: "series", title: "Fixture3", year: null },
      { maxAttempts: 1 }
    );
    await vi.waitFor(async () =>
      expect((await runtime.engine.get(fallback))?.status).toBe("succeeded")
    );
    // A refused TVDB key finishes the job and raises one Attention item; a later answer clears it.
    refresh.mockResolvedValue({
      ...base,
      providersFailed: [],
      providersSkipped: [
        { provider: "tmdb", reason: "no matching catalog entry" },
        { provider: "tvdb", reason: "credential rejected" },
      ],
    });
    const rejected = await runtime.engine.enqueue(
      "library.enrich",
      { identityId: "fixture4", kind: "series", title: "Fixture4", year: null },
      { maxAttempts: 1 }
    );
    await vi.waitFor(async () =>
      expect((await runtime.engine.get(rejected))?.status).toBe("succeeded")
    );
    const incident = () =>
      ctx.handle.db
        .selectFrom("attention_incidents")
        .select(["state"])
        .where("fingerprint", "=", "enrichment:credential-rejected:tvdb")
        .executeTakeFirst();
    expect((await incident())?.state).toBe("open");
    refresh.mockResolvedValue({
      ...base,
      providersFailed: [],
      providersSkipped: [{ provider: "tvdb", reason: "no matching catalog entry" }],
    });
    const recovered = await runtime.engine.enqueue(
      "library.enrich",
      { identityId: "fixture5", kind: "series", title: "Fixture5", year: null },
      { maxAttempts: 1 }
    );
    await vi.waitFor(async () =>
      expect((await runtime.engine.get(recovered))?.status).toBe("succeeded")
    );
    expect((await incident())?.state).not.toBe("open");
  } finally {
    refresh.mockRestore();
    await runtime.stop();
    await ctx.cleanup();
    await rm(dir, { recursive: true, force: true });
  }
});
