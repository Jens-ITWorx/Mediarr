import { describe, expect, it } from "vitest";
import { compactNotificationMessage, notificationMessageFormat } from "./notify.js";

describe("compact notification messages (ST089)", () => {
  const base = { event: "IMPORT_COMPLETED", title: "Imported", occurredAt: "2026-11-10T00:00:00.000Z", link: "https://x/movie/1" };
  it("keeps the title and the first non-empty line", () => {
    expect(compactNotificationMessage({ ...base, body: "\nDune (2021) imported\nQuality: 2160p\nSize: 40 GiB" })).toEqual({ ...base, body: "Dune (2021) imported" });
  });
  it("caps the line at 120 characters", () => {
    const body = compactNotificationMessage({ ...base, body: "x".repeat(300) }).body;
    expect(body.length).toBe(120);
    expect(body.endsWith("…")).toBe(true);
  });
  it("treats anything but compact as extended", () => {
    expect(notificationMessageFormat("compact")).toBe("compact");
    expect(notificationMessageFormat(null)).toBe("extended");
    expect(notificationMessageFormat("verbose")).toBe("extended");
  });
});
