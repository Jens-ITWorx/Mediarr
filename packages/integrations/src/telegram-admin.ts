import type { HttpRequester } from "@mediarr/networking";
import { assertCapability, type EffectCapability } from "@mediarr/effects";

export interface TelegramWebhookInfo { url: string; pendingUpdateCount: number; }
type AssertCurrent = () => Promise<void>;

/** Official Bot API only: https://core.telegram.org/bots/api. No polling or arbitrary methods. */
export class TelegramAdminClient {
  constructor(private readonly http: HttpRequester, private readonly botToken: string) {
    if (!/^\d{1,20}:[A-Za-z0-9_-]{20,256}$/.test(botToken)) throw new Error("Telegram bot credentials are invalid");
  }

  async #call(method: "getMe" | "getChat" | "getWebhookInfo" | "setWebhook" | "answerCallbackQuery",
    body: Record<string, unknown> | undefined, assertCurrent: AssertCurrent): Promise<unknown> {
    await assertCurrent();
    const url = `https://api.telegram.org/bot${this.botToken}/${method}`;
    let response;
    try { response = await this.http.request(url, { method: body ? "POST" : "GET", redirect: "manual",
      timeoutMs: 15_000, maxResponseBytes: 65_536,
      headers: { accept: "application/json", ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}) }); }
    catch { throw new Error("Telegram transport did not confirm the operation; review its current state before retrying"); }
    await assertCurrent();
    if (response.statusCode !== 200 || response.url !== url ||
        !/^application\/json(?:\s*;|$)/i.test(String(response.headers["content-type"] ?? ""))) {
      throw new Error("Telegram did not confirm the requested operation");
    }
    const payload = response.json() as { ok?: unknown; result?: unknown } | null;
    // Never expose provider descriptions/request URLs containing a bot token in operator errors.
    if (!payload || payload.ok !== true || !("result" in payload)) throw new Error("Telegram rejected the requested operation");
    return payload.result;
  }

  async identity(assertCurrent: AssertCurrent): Promise<{ id: string }> {
    const result = await this.#call("getMe", undefined, assertCurrent) as { id?: unknown; is_bot?: unknown } | null;
    if (!result || !Number.isSafeInteger(result.id) || (result.id as number) < 1 || result.is_bot !== true) {
      throw new Error("Telegram did not identify a valid bot");
    }
    return { id: String(result.id) };
  }

  async webhook(assertCurrent: AssertCurrent): Promise<TelegramWebhookInfo> {
    const result = await this.#call("getWebhookInfo", undefined, assertCurrent) as { url?: unknown; pending_update_count?: unknown } | null;
    if (!result || typeof result.url !== "string" || result.url.length > 4096 ||
        !Number.isSafeInteger(result.pending_update_count) || (result.pending_update_count as number) < 0) {
      throw new Error("Telegram did not return a valid webhook state");
    }
    return { url: result.url, pendingUpdateCount: result.pending_update_count as number };
  }

  async privateChat(chatId: string, assertCurrent: AssertCurrent): Promise<void> {
    if (!/^[1-9]\d{0,15}$/.test(chatId)) throw new Error("Telegram administration requires an explicit private chat identifier");
    const result = await this.#call("getChat", { chat_id: chatId }, assertCurrent) as { id?: unknown; type?: unknown } | null;
    if (!result || !Number.isSafeInteger(result.id) || String(result.id) !== chatId || result.type !== "private") {
      throw new Error("Telegram administration is restricted to a proven private chat");
    }
  }

  async configureWebhook(capability: EffectCapability, url: string, secret: string, assertCurrent: AssertCurrent): Promise<void> {
    assertCapability(capability, "EXTERNAL_MUTATION", "telegram.setWebhook");
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.hash || parsed.search ||
        !/^[A-Za-z0-9_-]{32,256}$/.test(secret)) throw new Error("Telegram webhook configuration is invalid");
    const current = await this.webhook(assertCurrent);
    if (current.url !== "" && current.url !== url) throw new Error("This bot already has a different webhook; its owner must resolve that connection first");
    if (await this.#call("setWebhook", { url, secret_token: secret, allowed_updates: ["callback_query"],
      max_connections: 4, drop_pending_updates: false }, assertCurrent) !== true) {
      throw new Error("Telegram did not confirm the webhook configuration");
    }
  }

  async answer(capability: EffectCapability, callbackQueryId: string, accepted: boolean, assertCurrent: AssertCurrent): Promise<void> {
    assertCapability(capability, "EXTERNAL_MUTATION", "telegram.answerCallbackQuery");
    if (!/^[A-Za-z0-9_-]{1,256}$/.test(callbackQueryId)) throw new Error("Invalid Telegram callback query identifier");
    if (await this.#call("answerCallbackQuery", { callback_query_id: callbackQueryId,
      text: accepted ? "Mediarr recorded your action." : "This action is no longer available. Open Mediarr to review it.",
      show_alert: !accepted, cache_time: 0 }, assertCurrent) !== true) throw new Error("Telegram did not acknowledge the callback");
  }
}
