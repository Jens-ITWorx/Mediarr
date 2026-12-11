import { existsSync, mkdtempSync, rmSync } from "node:fs";
import fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { JOB_EFFECTS } from "./effects/jobEffects.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { readRecycleAutoPurge, writeRecycleAutoPurge } from "./services/recycleAutoPurge.js";

// S2 (CODE_AUDIT_2026-10-29) — the runtime recycles into each library root's .mediarr-recycle and the
// scheduled identity-checked purge is FILESYSTEM_DESTRUCTIVE: never admitted under DENY_ALL.
describe("S2 recycle purge job", () => {
  let dbCtx: TestDbContext;
  let runtime: Runtime;
  let tmp: string;
  let movies: string;

  beforeAll(async () => {
    tmp = mkdtempSync(path.join(tmpdir(), "mediarr-recycle-purge-"));
    movies = path.join(tmp, "media", "movies");
    await fsp.mkdir(path.join(movies, "Film (2020)"), { recursive: true });
    dbCtx = await createSqliteTestDb();
    runtime = createRuntime(dbCtx.handle.db, {
      pollMs: 20,
      dataDir: path.join(tmp, "config"),
      libraryRoots: { movie: movies, series: path.join(tmp, "media", "tv") },
    });
    await runtime.engine.start();
  });
  afterAll(async () => {
    await runtime.stop();
    await dbCtx.cleanup();
    rmSync(tmp, { recursive: true, force: true });
  });

  const setDenyAll = async (on: boolean) =>
    dbCtx.handle.db
      .insertInto("app_settings")
      .values({ key: "runtime.denyAllSideEffects", value: on ? "1" : "0", updated_at: nowIso() })
      .onConflict((oc) => oc.column("key").doUpdateSet({ value: on ? "1" : "0" }))
      .execute();

  const waitFor = async (jobId: string) => {
    for (let i = 0; i < 500; i++) {
      const job = await runtime.engine.get(jobId);
      if (job?.status === "succeeded" || job?.status === "failed") return job;
      await new Promise((r) => setTimeout(r, 20));
    }
    return runtime.engine.get(jobId);
  };

  it("is classified destructive, recycles in-root and purges only when the mode allows it", async () => {
    expect(JOB_EFFECTS["recycle.purge"]).toBe("FILESYSTEM_DESTRUCTIVE");
    const file = path.join(movies, "Film (2020)", "Film (2020).mkv");
    await fsp.writeFile(file, "synthetic-movie-bytes");
    const item = await runtime.recycleBin.recycleFile(file, "upgrade replaced this file");
    expect(item.recycle_path.startsWith(path.join(movies, ".mediarr-recycle"))).toBe(true);
    expect(existsSync(path.join(tmp, "config", "recycle"))).toBe(false);
    await dbCtx.handle.db
      .updateTable("recycle_items")
      .set({ retention_until: "2000-01-01T00:00:00.000Z", deleted_at: "2000-01-01T00:00:00.000Z" })
      .execute();

    await setDenyAll(true);
    await expect(runtime.engine.enqueue("recycle.purge", null, {})).rejects.toMatchObject({
      code: "EFFECT_DENIED",
    });
    expect(
      await dbCtx.handle.db
        .selectFrom("jobs")
        .select("id")
        .where("type", "=", "recycle.purge")
        .execute()
    ).toEqual([]);
    expect(existsSync(item.recycle_path)).toBe(true);

    await setDenyAll(false);
    // Owner decision 2026-10-29: auto purge is ON by default after 30 days
    expect(await readRecycleAutoPurge(dbCtx.handle.db)).toEqual({ enabled: true, days: 30 });
    // disabled: the scheduled job is a no-op and deletes nothing
    await writeRecycleAutoPurge(dbCtx.handle.db, { enabled: false, days: 30 });
    const off = await waitFor(await runtime.engine.enqueue("recycle.purge", null, {}));
    expect(off?.status).toBe("succeeded");
    expect(existsSync(item.recycle_path)).toBe(true);

    await writeRecycleAutoPurge(dbCtx.handle.db, { enabled: true, days: 30 });
    const on = await waitFor(
      await runtime.engine.enqueue("recycle.purge", null, { idempotencyKey: "purge-on" })
    );
    expect(on?.status).toBe("succeeded");
    expect(existsSync(item.recycle_path)).toBe(false);
  });

  it("raises one fingerprinted incident for identity mismatches", async () => {
    const file = path.join(movies, "Film (2020)", "Swapped.mkv");
    await fsp.writeFile(file, "synthetic-movie-bytes");
    const item = await runtime.recycleBin.recycleFile(file, "test");
    const originalIdentity = await fsp.stat(item.recycle_path, { bigint: true });
    await fsp.rename(item.recycle_path, `${item.recycle_path}.before-replacement`);
    await fsp.writeFile(item.recycle_path, "synthetic-movie-bytes");
    expect((await fsp.stat(item.recycle_path, { bigint: true })).ino).not.toBe(originalIdentity.ino);
    await dbCtx.handle.db
      .updateTable("recycle_items")
      .set({ retention_until: "2000-01-01T00:00:00.000Z", deleted_at: "2000-01-01T00:00:00.000Z" })
      .where("id", "=", item.id)
      .execute();
    await writeRecycleAutoPurge(dbCtx.handle.db, { enabled: true, days: 1 });
    for (const key of ["mismatch-1", "mismatch-2"])
      expect(
        (await waitFor(await runtime.engine.enqueue("recycle.purge", null, { idempotencyKey: key })))
          ?.status
      ).toBe("succeeded");
    const incidents = await dbCtx.handle.db
      .selectFrom("attention_incidents")
      .select(["fingerprint", "occurrences", "affected"])
      .where("fingerprint", "=", "recycle:purge-identity-review")
      .execute();
    expect(incidents).toHaveLength(1);
    expect(incidents[0]!.occurrences).toBe(1); // the second run does not re-count it
    expect(incidents[0]!.affected).not.toContain(movies);
    expect(existsSync(item.recycle_path)).toBe(true);
  });
});
