import { describe, expect, it } from "vitest";
import {
  NOTIFICATION_FIELDS,
  NOTIFICATION_TARGET_CREATED_KEYS,
  STORED_SECRET,
  hasStoredSecret,
  isNotificationKind,
  missingNotificationFields,
  notificationEditSettings,
  notificationEditValues,
} from "./notification-fields.js";

describe("notification target editing", () => {
  const stored = { url: STORED_SECRET, topic: "alerts", authorizationHeader: STORED_SECRET, priority: 4 };

  it("knows which providers have a form", () => {
    expect(isNotificationKind("ntfy")).toBe(true);
    expect(isNotificationKind("webpush")).toBe(false);
    expect(Object.keys(NOTIFICATION_FIELDS)).toContain("smtp");
  });

  it("never shows a stored secret and starts readable fields with their value", () => {
    expect(notificationEditValues("ntfy", stored)).toEqual({ url: "", topic: "alerts", authorizationHeader: "" });
    expect(hasStoredSecret(stored, "url")).toBe(true);
    expect(hasStoredSecret(stored, "topic")).toBe(false);
    expect(notificationEditValues("smtp", { port: 587, host: "mail" })).toMatchObject({ port: "587", host: "mail" });
  });

  it("keeps a stored secret when its field is left blank and keeps unknown keys", () => {
    expect(notificationEditSettings("ntfy", stored, { url: "", topic: "alerts", authorizationHeader: "" })).toEqual(stored);
  });

  it("replaces edited values, removes cleared readable values and converts numbers", () => {
    const next = notificationEditSettings("ntfy", stored, { url: "https://ntfy.example", topic: "", authorizationHeader: "Bearer new" });
    expect(next).toEqual({ url: "https://ntfy.example", authorizationHeader: "Bearer new", priority: 4 });
    expect(notificationEditSettings("smtp", { secure: true }, { host: "mail", port: "465", from: "a@b", to: "c@d" })).toEqual({
      secure: true,
      host: "mail",
      port: 465,
      from: "a@b",
      to: "c@d",
    });
  });

  it("lists required fields that are still empty, counting a stored secret as filled", () => {
    expect(missingNotificationFields("ntfy", stored, { url: "", topic: "alerts" })).toEqual([]);
    expect(missingNotificationFields("ntfy", { topic: "x" }, { url: "", topic: "" })).toHaveLength(2);
    expect(missingNotificationFields("webpush", {}, {})).toEqual([]);
  });
});

describe("adding a notification target", () => {
  it("refreshes the rules too, because the server adds a Default rule", () => {
    expect(NOTIFICATION_TARGET_CREATED_KEYS).toContainEqual(["notification-rules"]);
    expect(NOTIFICATION_TARGET_CREATED_KEYS).toContainEqual(["notification-targets"]);
  });
});
