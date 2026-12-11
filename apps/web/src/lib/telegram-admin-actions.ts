import {
  telegramAdminSettingsSchema,
  telegramAdminConfigureBody,
} from "@mediarr/contracts/requests/telegram-download-actions";
import { z } from "zod";
export type TelegramAdminSettings = z.infer<typeof telegramAdminSettingsSchema>;
export function telegramAdminWebhook(input: string | null, targetId: string): string | null {
  if (input === null) return null;
  try {
    const url = new URL(input);
    return url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      url.pathname.endsWith(`/api/v1/telegram/download-actions/${targetId}/callback`)
      ? url.href
      : null;
  } catch {
    return null;
  }
}
export function readTelegramAdminSettings(
  input: unknown,
  targetId: string
): TelegramAdminSettings | null {
  const p = telegramAdminSettingsSchema.safeParse(input);
  if (!p.success || p.data.targetId !== targetId) return null;
  const v = p.data;
  if (
    (v.telegramUserId !== null && !/^[1-9]\d{0,15}$/.test(v.telegramUserId)) ||
    (v.chatId !== null && !/^[1-9]\d{0,15}$/.test(v.chatId)) ||
    (v.webhookUrl !== null && telegramAdminWebhook(v.webhookUrl, targetId) === null)
  )
    return null;
  if (
    v.webhookState === "registered" &&
    (!v.enabled || v.webhookUrl === null || v.telegramUserId === null || v.chatId === null)
  )
    return null;
  return v;
}
export function telegramAdminRequest(
  saved: TelegramAdminSettings,
  enabled: boolean,
  userId: string
) {
  if (
    (saved.enabled && !saved.ownedByCurrentActor) ||
    (enabled && (!saved.webhookUrl || !saved.chatId))
  )
    return null;
  const p = telegramAdminConfigureBody.safeParse({
    enabled,
    telegramUserId: userId,
    expectedRevision: saved.revision,
    confirmed: true,
  });
  return p.success ? p.data : null;
}
export const telegramAdminAckSchema = z
  .object({ targetId: z.uuid(), jobId: z.uuid().nullable(), enabled: z.boolean() })
  .strict();
export function isTelegramAdminAck(
  input: unknown,
  targetId: string,
  enabled: boolean
): input is z.infer<typeof telegramAdminAckSchema> {
  const p = telegramAdminAckSchema.safeParse(input);
  return (
    p.success &&
    p.data.targetId === targetId &&
    p.data.enabled === enabled &&
    (enabled ? p.data.jobId !== null : p.data.jobId === null)
  );
}
