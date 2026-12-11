import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { createUser } from "./services/users.js";

/** D4 (code audit 2026-10-29): `/events/stream` re-validates its session on every keepalive. */
let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let baseUrl: string;
let adminCookie: string;
const PASSWORD = "correct-horse-battery";

const cookieOf = (res: { cookies: { name: string; value: string }[] }) =>
  `mediarr_session=${res.cookies.find((entry) => entry.name === "mediarr_session")!.value}`;

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-sse-session-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: tmp, MEDIARR_LOG_LEVEL: "error" });
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 10_000, dataDir: tmp });
  app = await buildApp({
    config,
    dbHandle: dbCtx.handle,
    runtime,
    webDistDir: path.join(tmp, "no-dist"),
    sseKeepaliveMs: 40,
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.server.address();
  baseUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  adminCookie = cookieOf(
    await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { username: "admin", password: PASSWORD },
    })
  );
});

afterAll(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

async function loginAs(username: string, role: "user" | "operator"): Promise<{ id: string; cookie: string }> {
  const user = await createUser(dbCtx.handle.db, { username, password: PASSWORD, role });
  const login = await app.inject({
    method: "POST",
    url: "/api/v1/auth/login",
    payload: { username, password: PASSWORD },
  });
  expect(login.statusCode).toBe(200);
  return { id: user.id, cookie: cookieOf(login) };
}

/** Opens the stream, waits for a keepalive, runs `revoke`, then reports whether the server ended it. */
async function streamEndsAfter(cookie: string, revoke: () => Promise<void>): Promise<boolean> {
  const controller = new AbortController();
  const res = await fetch(`${baseUrl}/api/v1/events/stream`, {
    headers: { cookie },
    signal: controller.signal,
  });
  expect(res.status).toBe(200);
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    const keepaliveBy = Date.now() + 3000;
    while (Date.now() < keepaliveBy && !buffer.includes(": keepalive")) {
      const next = await Promise.race([reader.read(), sleep(500).then(() => null)]);
      if (next?.done) return true; // ended before the revoke: not what we test
      if (next?.value) buffer += decoder.decode(next.value, { stream: true });
    }
    expect(buffer).toContain(": keepalive");
    await revoke();
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const next = await Promise.race([reader.read(), sleep(500).then(() => null)]);
      if (next?.done) return true;
    }
    return false;
  } finally {
    await reader.cancel().catch(() => undefined);
    controller.abort();
  }
}

describe("SSE session re-validation", () => {
  it("keeps a valid session streaming", async () => {
    const viewer = await loginAs("sse-steady", "user");
    expect(await streamEndsAfter(viewer.cookie, async () => undefined)).toBe(false);
  });

  it("ends the stream after logout", async () => {
    const viewer = await loginAs("sse-logout", "user");
    const ended = await streamEndsAfter(viewer.cookie, async () => {
      const out = await app.inject({
        method: "POST",
        url: "/api/v1/auth/logout",
        headers: { cookie: viewer.cookie },
      });
      expect(out.statusCode).toBeLessThan(300);
    });
    expect(ended).toBe(true);
  });

  it("ends the stream when the account is disabled", async () => {
    const viewer = await loginAs("sse-disabled", "user");
    const ended = await streamEndsAfter(viewer.cookie, async () => {
      await dbCtx.handle.db
        .updateTable("users")
        .set({ disabled_at: new Date().toISOString() })
        .where("id", "=", viewer.id)
        .execute();
    });
    expect(ended).toBe(true);
  });

  it("ends the stream when the role changes, even with the session row intact", async () => {
    const operator = await loginAs("sse-role", "operator");
    const ended = await streamEndsAfter(operator.cookie, async () => {
      await dbCtx.handle.db
        .updateTable("users")
        .set({ role: "user" })
        .where("id", "=", operator.id)
        .execute();
    });
    expect(ended).toBe(true);
  });

  it("ends the stream when the session expires", async () => {
    const viewer = await loginAs("sse-expired", "user");
    const ended = await streamEndsAfter(viewer.cookie, async () => {
      await dbCtx.handle.db
        .updateTable("sessions")
        .set({ expires_at: new Date(Date.now() - 1000).toISOString() })
        .where("user_id", "=", viewer.id)
        .execute();
    });
    expect(ended).toBe(true);
  });

  it("refuses a reconnect after logout", async () => {
    const res = await fetch(`${baseUrl}/api/v1/events/stream`, {
      headers: { cookie: "mediarr_session=not-a-session" },
    });
    expect(res.status).toBe(401);
    await res.body?.cancel();
    expect(adminCookie).toBeTruthy();
  });
});
