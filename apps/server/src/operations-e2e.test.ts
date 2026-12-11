import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { nowIso } from "@mediarr/database";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

/** M35/R1 acceptance: runtime modes + Safe Mode + incidents + change plan + unified undo/recovery. */
let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;
const api = (method: string, url: string, body?: unknown) =>
  app.inject({
    method: method as "GET",
    url: `/api/v1${url}`,
    headers: { cookie },
    ...(body ? { payload: body as object } : {}),
  });
async function waitJob(jobId: string): Promise<string> {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const row = await dbCtx.handle.db
      .selectFrom("jobs")
      .select(["status"])
      .where("id", "=", jobId)
      .executeTakeFirst();
    if (row && (row.status === "succeeded" || row.status === "failed")) return row.status;
    await new Promise((r) => setTimeout(r, 40));
  }
  return "timeout";
}

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-ops-e2e-"));
  mkdirSync(path.join(tmp, "in"), { recursive: true });
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tmp,
    MEDIARR_LOG_LEVEL: "error",
  });
  runtime = createRuntime(dbCtx.handle.db, {
    pollMs: 25,
    dataDir: tmp,
    appConfig: { allowPrivateHosts: [] },
    importRoots: [path.join(tmp, "in")],
  });
  app = await buildApp({
    config,
    dbHandle: dbCtx.handle,
    runtime,
    webDistDir: path.join(tmp, "no-dist"),
  });
  await app.ready();
  await runtime.start();
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "correct-horse-battery" },
  });
  cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
});
afterAll(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

describe("operations layer", () => {
  it("shows mode impact and switches to Safe Mode", async () => {
    expect((await api("GET", "/operations/mode")).json().semantics.mode).toBe("normal");
    const preview = await api("GET", "/operations/mode/preview?mode=paused");
    expect(preview.json().impact.join(" ")).toMatch(/no new automatic acquisitions/);
    const put = await api("PUT", "/operations/mode", { mode: "safe" });
    expect(put.json().semantics.allowsDestructive).toBe(false);
    expect(put.json().change.changed).toBe(true);
  });

  it("SAFE MODE forces stored-plan Workbench execution to plan-only (no file moved)", async () => {
    await api("PUT", "/operations/mode", { mode: "safe" });
    const src = path.join(tmp, "in", "Movie.2020.1080p.mkv");
    writeFileSync(src, Buffer.from("bytes"));
    // M30: the target must be inside a registered WRITABLE library root
    const target = path.join(tmp, "media", "movies", "Movie (2020)", "Movie.2020.1080p.mkv");
    const mappings = [
      {
        filePath: src,
        domain: "movie",
        targetPath: target,
        strategy: "move",
        sizeBytes: 5,
        preserveSource: false,
      },
    ];
    const plan = (
      await api("POST", "/workbench/plans", { items: mappings, origin: "safe-mode-test" })
    ).json() as { id: string };
    const exec = await api("POST", `/workbench/plans/${plan.id}/execute`);
    expect(await waitJob(exec.json().jobId)).toBe("succeeded");
    expect(existsSync(target)).toBe(false); // Safe Mode → plan-only, source untouched
    expect(existsSync(src)).toBe(true);
    await api("PUT", "/operations/mode", { mode: "normal" }); // restore
  });

  it("integration outage → ONE grouped incident → resolve", async () => {
    const now = nowIso();
    await dbCtx.handle.db
      .insertInto("integrations")
      .values({
        id: "abs1",
        kind: "audiobookshelf",
        name: "ABS",
        settings: "{}",
        enabled: 1,
        last_health: JSON.stringify({ ok: false, detail: "connection refused" }),
        last_health_at: now,
        created_at: now,
        updated_at: now,
      })
      .execute();
    const sweep = await api("POST", "/operations/health/sweep");
    expect(await waitJob(sweep.json().jobId)).toBe("succeeded");
    const persisted = await dbCtx.handle.db.selectFrom("attention_incidents").select(["id", "fingerprint"]).where("fingerprint", "=", "integration:abs1").where("state", "=", "open").execute();
    expect(persisted).toHaveLength(1);
    expect(persisted[0]!.fingerprint).toBe("integration:abs1");
    const list = (await api("GET", "/operations/attention?state=open")).json();
    const incident = (list.incidents as { id: string; title: string }[]).find(
      (i) => i.id === persisted[0]!.id
    )!;
    expect(incident).toBeTruthy();
    expect(incident.title).toMatch(/ABS.*unreachable|rejecting/);
    expect(list.counts.open).toBeGreaterThanOrEqual(1);
    await runtime.mode.setObserve(false);
    const res = await api("POST", `/operations/attention/${incident.id}/resolve`);
    expect(res.statusCode, res.body).toBe(200);
    expect(
      (await api("GET", "/operations/attention?state=open"))
        .json()
        .incidents.find((i: { id: string }) => i.id === persisted[0]!.id)
    ).toBeUndefined();
  });

  it("change planner returns honest impact (known vs unknown)", async () => {
    const plan = await api("POST", "/operations/changes/plan-root", {
      domain: "movie",
      oldRoot: "/media/x",
      newRoot: "/media/y",
    });
    const impact = plan.json().impact;
    expect(impact.affectedEntities.confidence).toBe("known");
    expect(impact.estimatedDataMovementBytes.confidence).toBe("unknown");
  });

  it("unifies tracked config rollback + broker-guarded recycle restore with explicit bulk results", async () => {
    await api("PUT", "/operations/mode", { mode: "normal" });
    const modeChange = await api("PUT", "/operations/mode", { mode: "safe" });
    const changeId = modeChange.json().change.changeId as string;

    const originalPath = path.join(tmp, "media", "movies", "Recovered", "Recovered.mkv");
    const recyclePath = path.join(tmp, "recycle", "fixture", "Recovered.mkv");
    mkdirSync(path.dirname(recyclePath), { recursive: true });
    writeFileSync(recyclePath, Buffer.from("bytes"));
    const recycleId = "ops-undo-recycle-fixture";
    const now = nowIso();
    await dbCtx.handle.db
      .insertInto("recycle_items")
      .values({
        id: recycleId,
        original_path: originalPath,
        recycle_path: recyclePath,
        size_bytes: 5,
        reason: "operator delete",
        deleted_at: now,
        retention_until: new Date(Date.now() + 86_400_000).toISOString(),
        restored_at: null,
        purged_at: null,
      })
      .execute();

    const list = (await api("GET", "/operations/undo?limit=50")).json() as {
      items: { kind: string; id: string; reversible: boolean }[];
    };
    expect(list.items.find((item) => item.id === changeId)).toMatchObject({
      kind: "config-change",
      reversible: true,
    });
    expect(list.items.find((item) => item.id === recycleId)).toMatchObject({
      kind: "recycle-item",
      reversible: true,
    });

    const undo = await api("POST", "/operations/undo", {
      items: [
        { kind: "config-change", id: changeId },
        { kind: "recycle-item", id: recycleId },
        { kind: "recycle-item", id: "missing" },
      ],
    });
    expect(undo.statusCode, undo.body).toBe(200);
    expect(undo.json().succeeded).toBe(2);
    expect(undo.json().failed).toBe(1);
    expect((undo.json().results as { ok: boolean }[]).map((result) => result.ok)).toEqual([
      true,
      true,
      false,
    ]);
    expect((await api("GET", "/operations/mode")).json().semantics.mode).toBe("normal");
    expect(existsSync(originalPath)).toBe(true);
    expect(existsSync(recyclePath)).toBe(false);
    expect(
      (
        await dbCtx.handle.db
          .selectFrom("config_changes")
          .select("status")
          .where("id", "=", changeId)
          .executeTakeFirstOrThrow()
      ).status
    ).toBe("rolled-back");
    expect(
      (
        await dbCtx.handle.db
          .selectFrom("recycle_items")
          .select("restored_at")
          .where("id", "=", recycleId)
          .executeTakeFirstOrThrow()
      ).restored_at
    ).not.toBeNull();
  });

  it("keeps unified undo fail-closed under SHADOW_OBSERVE", async () => {
    const enter = await api("PUT", "/operations/observe", { enabled: true });
    expect(enter.statusCode).toBe(200);
    const blocked = await api("POST", "/operations/undo", {
      items: [{ kind: "recycle-item", id: "does-not-matter" }],
    });
    expect(blocked.statusCode).toBe(503);
    expect(blocked.json().code).toBe("EFFECT_DENIED");
    const leave = await api("PUT", "/operations/observe", { enabled: false });
    expect(leave.statusCode).toBe(200);
  });
});
