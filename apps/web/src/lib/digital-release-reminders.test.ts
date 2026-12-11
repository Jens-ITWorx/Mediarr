import { expect, it } from "vitest";
import { digitalReleasePayload, readDigitalReleaseSettings } from "./digital-release-reminders.js";
it("keeps disabled, notifications-disabled and unknown states distinct without optimistic defaults", () => {
  expect(readDigitalReleaseSettings({ enabled: false, region: "BE", revision: "a".repeat(64), notificationsEnabled: false })).toEqual({ enabled: false, region: "BE", revision: "a".repeat(64), notificationsEnabled: false });
  for (const input of [{}, { enabled: true, region: "BE" }, { enabled: false, region: "be", revision: "a".repeat(64), notificationsEnabled: true }]) expect(readDigitalReleaseSettings(input)).toBeNull();
});
it("sends only explicit opt-in, exact region and the reviewed CAS revision", () => {
  expect(digitalReleasePayload({ enabled: true, region: "NL", revision: "b".repeat(64) })).toEqual({ enabled: true, region: "NL", expectedRevision: "b".repeat(64) });
  expect(digitalReleasePayload({ enabled: false, region: "BE", revision: "b".repeat(64) })?.enabled).toBe(false);
  for (const region of ["B", "BEL", " BE", "bE", "12"]) expect(digitalReleasePayload({ enabled: true, region, revision: "b".repeat(64) })).toBeNull();
  expect(digitalReleasePayload({ enabled: true, region: "BE", revision: "old" })).toBeNull();
});
