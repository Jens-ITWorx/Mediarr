import { randomUUID } from "node:crypto";
import { mkdtemp, writeFile, lstat, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { nowIso, type Db } from "@mediarr/database";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { analyzeCurrentMediaAsset } from "./mediaAnalysisEvidence.js";

const probe = JSON.stringify({ format: { format_name: "matroska", duration: "60" }, streams: [{ codec_type: "video", codec_name: "h264", width: 1920, height: 1080 }] });
async function fixture() {
  const context = await createSqliteTestDb(), db = context.handle.db;
  const directory = await mkdtemp(path.join(tmpdir(), "mediarr-analysis-evidence-")), file = path.join(directory, "owned.mkv");
  await writeFile(file, "synthetic-fixture");
  const stat = await lstat(file, { bigint: true }), id = randomUUID(), now = nowIso();
  await db.insertInto("file_assets").values({ id, path: file, device_id: String(stat.dev), inode: String(stat.ino), size_bytes: Number(stat.size),
    mtime: new Date(Number(stat.mtimeMs)).toISOString(), link_count: 1, quick_hash: null, media_info: null,
    discovered_at: now, verified_at: now, missing_since: null, created_at: now, updated_at: now,
    import_quality: null, post_processing_until: null }).execute();
  const controller = new AbortController(), fence = vi.fn(async (trx?: Db) => { expect(trx?.isTransaction).toBe(true); });
  return { db, directory, file, id, controller, fence, ctx: { signal: controller.signal, assertActive: fence },
    row: () => db.selectFrom("file_assets").select(["media_info", "post_processing_until"]).where("id", "=", id).executeTakeFirstOrThrow(),
    cleanup: async () => { await context.cleanup(); await rm(directory, { recursive: true, force: true }); } };
}
it("records real source witnesses and retains the current job fence through analysis commit", async () => {
  const f = await fixture();
  try {
    const runner = vi.fn(async () => probe);
    await analyzeCurrentMediaAsset(f.db, { id: f.id, path: f.file }, f.ctx, runner);
    expect(runner).toHaveBeenCalledExactlyOnceWith(f.file, f.controller.signal);
    expect(f.fence).toHaveBeenCalledTimes(2);
    expect(JSON.parse((await f.row()).media_info!)).toMatchObject({ video: { codec: "h264", width: 1920 }, sourceIdentity: { sizeBytes: 17 } });
  } finally { await f.cleanup(); }
});
it("defers the actual analysis worker if Observe is enabled during its probe without recording a bad-file strike", async () => {
  const f = await fixture();
  const { createRuntime } = await import("./runtime.js");
  const called = vi.fn();
  const runtime = createRuntime(f.db, { dataDir: f.directory, pollMs: 10, ffprobeRunner: async () => {
    await runtime.mode.setObserve(true); called(); return probe;
  } });
  try {
    await runtime.mode.setObserve(false);
    const id = await runtime.engine.enqueue("media.analyze", { paths: [f.file] });
    await runtime.engine.start();
    await vi.waitFor(() => expect(called).toHaveBeenCalledTimes(1), { timeout: 5000 });
    await vi.waitFor(async () => {
      const job = await runtime.engine.get(id);
      expect(job?.status).toBe("queued"); expect(job!.run_at > nowIso()).toBe(true);
    }, { timeout: 5000 });
    expect((await f.row()).media_info).toBeNull();
    expect(await f.db.selectFrom("media_analysis_failures").select("file_asset_id").execute()).toEqual([]);
    expect(await f.db.selectFrom("jobs").select("id").where("type", "=", "media.integrity").execute()).toEqual([]);
  } finally { await runtime.stop(); await f.cleanup(); }
}, 60_000);
it.each(["bytes", "hold", "cancel"] as const)("does not persist a probe after %s changes while it runs", async (change) => {
  const f = await fixture();
  try {
    const hold = new Date(Date.now() + 60_000).toISOString();
    const runner = async () => {
      if (change === "bytes") await writeFile(f.file, "changed-fixture!");
      if (change === "hold") await f.db.updateTable("file_assets").set({ post_processing_until: hold }).where("id", "=", f.id).execute();
      if (change === "cancel") f.controller.abort(new Error("Fixture cancellation"));
      return probe;
    };
    await expect(analyzeCurrentMediaAsset(f.db, { id: f.id, path: f.file }, f.ctx, runner)).rejects.toThrow();
    expect((await f.row()).media_info).toBeNull();
    if (change === "hold") expect((await f.row()).post_processing_until).toBe(hold);
  } finally { await f.cleanup(); }
});
