import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { setAdultEnabled } from "./services/adultScope.js";

it("checks current Adult permission before direct orphan preview, apply and idempotent-plan access", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "mediarr-orphan-privacy-"));
  const ctx = await createSqliteTestDb(), db = ctx.handle.db;
  const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: dir, MEDIARR_LOG_LEVEL: "error" });
  const runtime = createRuntime(db, { appConfig: config, dataDir: dir });
  const app = await buildApp({ config, dbHandle: ctx.handle, runtime, webDistDir: path.join(dir, "no-ui") });
  const candidateId = "a".repeat(43), evidenceToken = "b".repeat(43);
  // This test isolates the HTTP privacy boundary. Source/retirement/byte admission is covered by
  // the service tests using actual disposable files; no filesystem effect occurs here.
  const domain = vi.spyOn(runtime.orphanRemediation, "domainForAccess").mockResolvedValue("adult");
  const preview = vi.spyOn(runtime.orphanRemediation, "preview").mockResolvedValue({
    id: candidateId, rootId: "downloads:0", domain: "adult", relativePath: "PRIVATE-CANARY.bin",
    sizeBytes: 1, lastSeenAt: nowIso(), ready: true, blockers: [], status: "ready", sha256: "c".repeat(64), evidenceToken,
  });
  const apply = vi.spyOn(runtime.orphanRemediation, "apply").mockResolvedValue({
    status: "needs-review", candidateId, planId: "fixture-plan", recycleItemId: null,
    sizeBytes: 1, mediaBytesHardDeleted: false, reason: "fixture-no-effects",
  });
  try {
    await app.ready();
    const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: {
      username: "owned-admin", password: "owned-fixture-password-123!",
    } });
    expect(setup.statusCode).toBe(200);
    const actor = setup.json().user.id as string;
    const cookie = `mediarr_session=${setup.cookies.find(c => c.name === "mediarr_session")!.value}`;
    const request = (action: "preview" | "apply") => app.inject({ method: "POST",
      url: `/api/v1/workbench/orphans/${action}`, headers: { cookie },
      payload: action === "preview" ? { candidateId } : { candidateId, evidenceToken, reviewed: true },
    });
    for (const action of ["preview", "apply"] as const) {
      const response = await request(action);
      expect(response.statusCode).toBe(404);
      expect(response.body).not.toContain("PRIVATE-CANARY");
    }
    expect(preview).not.toHaveBeenCalled(); expect(apply).not.toHaveBeenCalled();
    await db.insertInto("user_permissions").values({ user_id: actor, permission: "adult", granted_by: actor, granted_at: nowIso() }).execute();
    expect((await request("preview")).statusCode).toBe(404); // Permission alone never enables domain.
    await setAdultEnabled(db, true);
    expect((await request("preview")).statusCode).toBe(200);
    expect((await request("apply")).statusCode).toBe(200);
    expect(domain).toHaveBeenCalledWith(candidateId, evidenceToken);
    preview.mockClear(); apply.mockClear();
    await db.deleteFrom("user_permissions").where("user_id", "=", actor).execute();
    expect((await request("preview")).statusCode).toBe(404);
    expect((await request("apply")).statusCode).toBe(404);
    expect(preview).not.toHaveBeenCalled(); expect(apply).not.toHaveBeenCalled();
    expect(await db.selectFrom("recycle_items").selectAll().execute()).toEqual([]);
  } finally {
    domain.mockRestore(); preview.mockRestore(); apply.mockRestore();
    await runtime.stop(); await app.close(); await ctx.cleanup();
    expect(path.basename(dir)).toMatch(/^mediarr-orphan-privacy-/);
    await rm(dir, { recursive: true, force: true });
  }
});
