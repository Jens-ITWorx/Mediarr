import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { hashToken, issueToken } from "./services/tokens.js";

describe("calendar feed token lifecycle", () => {
  let app: FastifyInstance;
  let dbCtx: TestDbContext;
  let runtime: Runtime;
  let tmp: string;
  let cookie: string;
  let userId: string;

  beforeAll(async () => {
    tmp = mkdtempSync(path.join(tmpdir(), "mediarr-calendar-token-"));
    dbCtx = await createSqliteTestDb();
    const config = loadConfig({
      MEDIARR_ENV: "test",
      MEDIARR_DATA_DIR: tmp,
      MEDIARR_LOG_LEVEL: "error",
    });
    runtime = createRuntime(dbCtx.handle.db, {
      pollMs: 10_000,
      dataDir: tmp,
      appConfig: { allowPrivateHosts: [] },
    });
    app = await buildApp({
      config,
      dbHandle: dbCtx.handle,
      runtime,
      webDistDir: path.join(tmp, "no-dist"),
    });
    await app.ready();
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { username: "admin", password: "correct-horse-battery" },
    });
    cookie = `mediarr_session=${setup.cookies.find((item) => item.name === "mediarr_session")!.value}`;
    userId = (await dbCtx.handle.db.selectFrom("users").select("id").executeTakeFirstOrThrow()).id;
  });

  afterAll(async () => {
    await app.close();
    await dbCtx.cleanup();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("issues a finite one-time secret and serves it only before expiry", async () => {
    const issued = await app.inject({
      method: "POST",
      url: "/api/v1/calendar/feed-token",
      headers: { cookie },
    });
    expect(issued.statusCode, issued.body).toBe(200);
    const body = issued.json() as { id: string; token: string; expiresAt: string };
    expect(new Date(body.expiresAt).getTime()).toBeGreaterThan(Date.now());
    const stored = await dbCtx.handle.db
      .selectFrom("api_tokens")
      .selectAll()
      .where("id", "=", body.id)
      .executeTakeFirstOrThrow();
    expect(stored.token_hash).toBe(createHash("sha256").update(body.token).digest("hex"));
    expect(JSON.stringify(stored)).not.toContain(body.token);
    expect(stored.expires_at).toBe(body.expiresAt);

    const feed = await app.inject({ url: `/feeds/calendar.ics?token=${body.token}`, remoteAddress: "192.0.2.44", headers: { "x-forwarded-for": "198.51.100.99" } });
    expect(feed.statusCode, feed.body).toBe(200);
    expect(feed.headers["content-type"]).toContain("text/calendar");
    expect(
      (await dbCtx.handle.db.selectFrom("api_tokens").select("last_used_at").where("id", "=", body.id).executeTakeFirstOrThrow()).last_used_at
    ).not.toBeNull();

    // ST097: Fastify's configured peer resolution is authoritative, never a raw forwarded header.
    const firstUse = await dbCtx.handle.db.selectFrom("api_tokens").select(["last_used_at", "last_used_ip"]).where("id", "=", body.id).executeTakeFirstOrThrow();
    expect(firstUse.last_used_ip).toBe("192.0.2.44");
    expect((await app.inject({ url: `/feeds/calendar.ics?token=${body.token}`, remoteAddress: "203.0.113.7" })).statusCode).toBe(200);
    expect(await dbCtx.handle.db.selectFrom("api_tokens").select(["last_used_at", "last_used_ip"]).where("id", "=", body.id).executeTakeFirstOrThrow()).toEqual(firstUse);
    await dbCtx.handle.db.updateTable("api_tokens").set({ last_used_at: new Date(Date.now() - 61_000).toISOString() }).where("id", "=", body.id).execute();
    expect((await app.inject({ url: `/feeds/calendar.ics?token=${body.token}`, remoteAddress: "2001:db8::7" })).statusCode).toBe(200);
    const metadata = await app.inject({ url: "/api/v1/tokens", headers: { cookie } });
    expect(metadata.statusCode).toBe(200);
    expect(metadata.json().tokens.find((token: { id: string }) => token.id === body.id).lastUsedIp).toBe("2001:db8::7");
    expect(metadata.body).not.toContain(body.token);

    await dbCtx.handle.db
      .updateTable("api_tokens")
      .set({ expires_at: new Date(Date.now() - 1_000).toISOString(), last_used_at: null })
      .where("id", "=", body.id)
      .execute();
    expect((await app.inject({ url: `/feeds/calendar.ics?token=${body.token}` })).statusCode).toBe(401);
    expect(
      (await dbCtx.handle.db.selectFrom("api_tokens").select("last_used_at").where("id", "=", body.id).executeTakeFirstOrThrow()).last_used_at
    ).toBeNull();
    expect((await dbCtx.handle.db.selectFrom("api_tokens").select("last_used_ip").where("id", "=", body.id).executeTakeFirstOrThrow()).last_used_ip).toBe("2001:db8::7");
  });

  it.each([
    ["missing expiry", { expires_at: null }],
    ["malformed expiry", { expires_at: "not-a-date" }],
    ["corrupt scopes", { scopes: "not-json" }],
    ["wrong scope", { scopes: '["metrics"]' }],
    ["revoked", { revoked_at: new Date().toISOString() }],
  ])("rejects %s neutrally without recording use", async (_label, mutation) => {
    const raw = `calendar-${randomUUID()}`;
    const id = randomUUID();
    await dbCtx.handle.db
      .insertInto("api_tokens")
      .values({
        id,
        user_id: userId,
        name: "calendar-invalid",
        token_hash: hashToken(raw),
        scopes: '["calendar-feed"]',
        created_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 86_400_000).toISOString(),
        last_used_at: null,
        revoked_at: null,
        ...mutation,
      })
      .execute();
    const response = await app.inject({ url: `/feeds/calendar.ics?token=${raw}` });
    expect(response.statusCode).toBe(401);
    expect(response.json().message).toBe("invalid feed token");
    expect((await dbCtx.handle.db.selectFrom("api_tokens").select("last_used_ip").where("id", "=", id).executeTakeFirstOrThrow()).last_used_ip).toBeNull();
    expect(
      (await dbCtx.handle.db.selectFrom("api_tokens").select("last_used_at").where("id", "=", id).executeTakeFirstOrThrow()).last_used_at
    ).toBeNull();
  });

  it("never exposes raw values through token metadata", async () => {
    const issued = await issueToken(dbCtx.handle.db, {
      userId,
      name: "calendar-metadata",
      scopes: ["calendar-feed"],
    });
    const response = await app.inject({ method: "GET", url: "/api/v1/tokens", headers: { cookie } });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.body).not.toContain(issued.raw);
  });
});
