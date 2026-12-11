import { createHmac } from "node:crypto";
import Fastify from "fastify";
import { afterEach, beforeEach, expect, it } from "vitest";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { MonitorEngine } from "@mediarr/monitoring";
import type { Runtime } from "../services/runtime.js";
import { registerWebSubCallback } from "./websub.js";

/** Master TODO 21 — the WebSub callback echoes verified intents and authenticates pushes. */
let ctx: TestDbContext;
beforeEach(async () => {
  ctx = await createSqliteTestDb();
});
afterEach(async () => {
  await ctx.cleanup();
});

it("verifies, accepts only signed pushes and nudges the source", async () => {
  const db = ctx.handle.db;
  const monitor = new MonitorEngine(db);
  const sourceId = await monitor.createSource({
    kind: "youtube-channel",
    provider: "creator-extractor",
    locator: "https://www.youtube.com/channel/UCabcdefghijklmnopqrstuv",
    label: "C",
    mode: "auto_future",
  });
  await db
    .updateTable("monitorable_sources")
    .set({ next_check_at: new Date(Date.now() + 3_600_000).toISOString() })
    .where("id", "=", sourceId)
    .execute();
  const id = "abcdefghijklmnopqrstuvwxyz012345";
  const topic = "https://www.youtube.com/xml/feeds/videos.xml?channel_id=UCabcdefghijklmnopqrstuv";
  await db
    .insertInto("websub_subscriptions")
    .values({
      id,
      source_id: sourceId,
      hub: "https://hub.example",
      topic,
      secret: "s3cret",
      state: "pending",
      lease_expires_at: null,
      last_push_at: null,
      last_error: null,
      created_at: nowIso(),
      updated_at: nowIso(),
    })
    .execute();
  const app = Fastify();
  registerWebSubCallback(app, db, { monitor } as unknown as Runtime);
  await app.ready();
  try {
    const verify = await app.inject({
      method: "GET",
      url: `/webhooks/websub/${id}`,
      query: { "hub.mode": "subscribe", "hub.topic": topic, "hub.challenge": "xyz" },
    });
    expect(verify.statusCode).toBe(200);
    expect(verify.body).toBe("xyz");
    expect((await app.inject({ method: "GET", url: "/webhooks/websub/short" })).statusCode).toBe(
      404
    );

    const body = "<feed/>";
    const forged = await app.inject({
      method: "POST",
      url: `/webhooks/websub/${id}`,
      headers: { "content-type": "application/atom+xml", "x-hub-signature": "sha1=00" },
      payload: body,
    });
    expect(forged.statusCode).toBe(202);
    const before = await db
      .selectFrom("monitorable_sources")
      .select("next_check_at")
      .where("id", "=", sourceId)
      .executeTakeFirstOrThrow();
    expect(before.next_check_at > new Date().toISOString()).toBe(true);

    const signed = await app.inject({
      method: "POST",
      url: `/webhooks/websub/${id}`,
      headers: {
        "content-type": "application/atom+xml",
        "x-hub-signature": `sha1=${createHmac("sha1", "s3cret").update(body).digest("hex")}`,
      },
      payload: body,
    });
    expect(signed.statusCode).toBe(202);
    const after = await db
      .selectFrom("monitorable_sources")
      .select("next_check_at")
      .where("id", "=", sourceId)
      .executeTakeFirstOrThrow();
    expect(after.next_check_at <= new Date().toISOString()).toBe(true);
  } finally {
    await app.close();
  }
});
