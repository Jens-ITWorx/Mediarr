import { z } from "zod";

export const telegramActionTargetParams = z.object({ id: z.uuid() }).strict();
export const telegramAdminConfigureBody = z.object({
  enabled: z.boolean(), telegramUserId: z.string().regex(/^[1-9]\d{0,15}$/),
  expectedRevision: z.string().regex(/^[a-f0-9]{64}$/), confirmed: z.literal(true),
}).strict();
export const telegramAdminSettingsSchema = z.object({
  targetId: z.uuid(), revision: z.string().regex(/^[a-f0-9]{64}$/), enabled: z.boolean(),
  ownedByCurrentActor: z.boolean(), telegramUserId: z.string().nullable(), chatId: z.string().nullable(),
  webhookState: z.enum(["not-configured", "pending", "registered", "unknown", "disabled", "configuration-changed"]),
  webhookUrl: z.string().url().nullable(),
  scope: z.literal("private-chat-current-admin-failed-grab"),
}).strict();
export type TelegramAdminSettings = z.infer<typeof telegramAdminSettingsSchema>;

// Extra native Telegram fields are deliberately stripped, never saved/replayed as RPC payloads.
const safeInteger = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
export const telegramCallbackUpdateSchema = z.object({
  update_id: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  callback_query: z.object({ id: z.string().min(1).max(256),
    from: z.object({ id: safeInteger, is_bot: z.literal(false) }),
    data: z.string().max(64).regex(/^tg1:[0-9a-f-]{36}\.[A-Za-z0-9_-]{22}$/),
    message: z.object({ message_id: safeInteger, chat: z.object({ id: safeInteger, type: z.literal("private") }) }),
  }),
});
