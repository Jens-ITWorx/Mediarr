import { expect, it } from "vitest";
import type { HttpRequester, SafeRequestOptions } from "@mediarr/networking";
import { mintTestCapability } from "@mediarr/effects/testing";
import { TelegramAdminClient } from "./telegram-admin.js";

it("FE099 uses explicit native webhook state, preserves pending updates and never overwrites a foreign webhook", async () => {
  const calls: { url: string; options: SafeRequestOptions }[] = [];
  let webhookUrl = "https://another.example/bot";
  const http: HttpRequester = { request: async (raw, options = {}) => {
    const url = String(raw); calls.push({ url, options });
    const body = { ok: true, result: url.endsWith("getWebhookInfo")
      ? { url: webhookUrl, pending_update_count: 3 } : true };
    return { url, statusCode: 200, headers: { "content-type": "application/json" }, body: Buffer.from(JSON.stringify(body)),
      json: () => body, text: () => JSON.stringify(body) };
  } };
  const capability = await mintTestCapability("EXTERNAL_MUTATION");
  const client = new TelegramAdminClient(http, `12345:${"a".repeat(30)}`);
  await expect(client.configureWebhook(capability, "https://mediarr.example/api/telegram", "s".repeat(43), async () => {})).rejects.toThrow(/different webhook/);
  expect(calls).toHaveLength(1);
  webhookUrl = "";
  await client.configureWebhook(capability, "https://mediarr.example/api/telegram", "s".repeat(43), async () => {});
  const configured = JSON.parse(String(calls[2]!.options.body));
  expect(configured).toMatchObject({ allowed_updates: ["callback_query"], drop_pending_updates: false, max_connections: 4 });
  expect(calls.every((call) => call.options.redirect === "manual")).toBe(true);
  const count = calls.length;
  await expect(client.configureWebhook(capability, "https://mediarr.example/api/telegram", "s".repeat(43), async () => { throw new Error("revoked"); })).rejects.toThrow("revoked");
  expect(calls).toHaveLength(count);
  await expect(client.configureWebhook(await mintTestCapability("READ"), "https://mediarr.example/api/telegram", "s".repeat(43), async () => {})).rejects.toThrow(/EXTERNAL_MUTATION/);
  expect(calls).toHaveLength(count);
  const canary = "BOT_TOKEN_MUST_NOT_REACH_OPERATOR";
  const broken = new TelegramAdminClient({ request: async () => { throw new Error(`https://api.telegram.org/bot${canary}/getMe`); } }, `12345:${"b".repeat(30)}`);
  await expect(broken.identity(async () => {})).rejects.toThrow(/transport did not confirm/);
  await broken.identity(async () => {}).catch((error: unknown) => { expect(String(error)).not.toContain(canary); });
});
