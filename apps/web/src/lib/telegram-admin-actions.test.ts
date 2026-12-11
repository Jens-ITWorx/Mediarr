import { describe, expect, it } from "vitest";
import {
  readTelegramAdminSettings,
  telegramAdminRequest,
  telegramAdminWebhook,
  isTelegramAdminAck,
} from "./telegram-admin-actions.js";
const id = "11111111-1111-4111-8111-111111111111",
  jobId = "22222222-2222-4222-8222-222222222222";
const base = {
  targetId: id,
  revision: "a".repeat(64),
  enabled: false,
  ownedByCurrentActor: false,
  telegramUserId: null,
  chatId: "12345",
  webhookState: "not-configured",
  webhookUrl: `https://media.example/prefix/api/v1/telegram/download-actions/${id}/callback`,
  scope: "private-chat-current-admin-failed-grab",
};
describe("explicit private-chat administrator controls", () => {
  it("accepts only matching public status without secret readback", () => {
    expect(readTelegramAdminSettings(base, id)).not.toBeNull();
    expect(readTelegramAdminSettings({ ...base, secret: "hidden" }, id)).toBeNull();
    expect(readTelegramAdminSettings(base, jobId)).toBeNull();
    expect(readTelegramAdminSettings({ ...base, webhookState: "registered" }, id)).toBeNull();
  });
  it("rejects unsafe or different callback addresses instead of linking to them", () => {
    expect(telegramAdminWebhook(base.webhookUrl, id)).toBe(base.webhookUrl);
    for (const url of [
      base.webhookUrl.replace("https:", "http:"),
      base.webhookUrl + "?secret=x",
      base.webhookUrl + "#x",
      base.webhookUrl.replace("media.example", "user:pass@media.example"),
      base.webhookUrl.replace(id, jobId),
    ])
      expect(telegramAdminWebhook(url, id)).toBeNull();
  });
  it("requires explicit user ID and never infers it from the configured chat", () => {
    const saved = readTelegramAdminSettings(base, id)!;
    expect(telegramAdminRequest(saved, true, "")).toBeNull();
    expect(telegramAdminRequest(saved, true, "-12345")).toBeNull();
    expect(telegramAdminRequest(saved, true, "98765")).toEqual({
      enabled: true,
      telegramUserId: "98765",
      expectedRevision: base.revision,
      confirmed: true,
    });
    expect(telegramAdminRequest({ ...saved, chatId: null }, true, "98765")).toBeNull();
    expect(telegramAdminRequest({ ...saved, webhookUrl: null }, true, "98765")).toBeNull();
  });
  it("does not offer another administrator’s enabled binding for reassignment", () => {
    const saved = readTelegramAdminSettings(
      { ...base, enabled: true, telegramUserId: "98765" },
      id
    )!;
    expect(telegramAdminRequest(saved, true, "33333")).toBeNull();
    expect(telegramAdminRequest(saved, false, "98765")).toBeNull();
    expect(
      telegramAdminRequest({ ...saved, ownedByCurrentActor: true }, false, "98765")?.enabled
    ).toBe(false);
  });
  it("distinguishes queued registration from explicit disabling", () => {
    expect(isTelegramAdminAck({ targetId: id, jobId, enabled: true }, id, true)).toBe(true);
    expect(isTelegramAdminAck({ targetId: id, jobId: null, enabled: true }, id, true)).toBe(false);
    expect(isTelegramAdminAck({ targetId: id, jobId: null, enabled: false }, id, false)).toBe(true);
    expect(isTelegramAdminAck({ targetId: id, jobId, enabled: false }, id, false)).toBe(false);
    expect(isTelegramAdminAck({ targetId: jobId, jobId, enabled: true }, id, true)).toBe(false);
  });
});
