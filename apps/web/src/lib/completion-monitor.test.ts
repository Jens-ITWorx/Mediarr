import { expect, it } from "vitest";
import { completionMonitorDraft, completionMonitorPayload, matchesCompletionMonitorReceipt, readCompletionMonitor } from "./completion-monitor.js";
const id = "11111111-2222-4333-8444-555555555555", revision = "22222222-2222-4333-8444-555555555555";
const fixture = () => ({ revision, enabled: false, targets: [{ id, scheduleName: "nightly", endpointPresent: true as const }], schedules: [{ name: "nightly", jobType: "library.integrity", enabled: true, everyMs: 86400000 }, { name: "frequent", jobType: "rss.sync", enabled: true, everyMs: 900000 }], schedulesIncomplete: false });
it("omits saved secrets, validates explicit new URLs and refuses duplicate or frequent schedules", () => {
  const view = fixture(), draft = completionMonitorDraft(view);
  expect(completionMonitorPayload(draft, view)).toEqual({ expectedRevision: revision, enabled: false, targets: [{ id, scheduleName: "nightly" }] });
  expect(completionMonitorPayload({ ...draft, targets: [...draft.targets, ...draft.targets] }, view)).toBeNull();
  expect(completionMonitorPayload({ enabled: true, targets: [{ id, scheduleName: "frequent", endpoint: "https://monitor.example/token" }] }, view)).toBeNull();
  expect(completionMonitorPayload({ enabled: true, targets: [{ id, scheduleName: "nightly", endpoint: "http://monitor.example/token" }] }, view)).toBeNull();
  expect(completionMonitorPayload({ enabled: true, targets: [{ id, scheduleName: "nightly", endpoint: "https://user:pass@monitor.example/token" }] }, view)).toBeNull();
  const changed = { ...draft, targets: [{ ...draft.targets[0]!, id: "33333333-2222-4333-8444-555555555555" }] };
  expect(completionMonitorPayload(changed, view)).toBeNull();
  expect(completionMonitorPayload({ ...draft, targets: [] }, view)?.enabled).toBe(false);
  expect(completionMonitorPayload({ ...draft, enabled: true, targets: [] }, view)).toBeNull();
});
it("permits explicit disable with opaque retained targets but never activates an unavailable schedule", () => {
  const view = { ...fixture(), schedules: [] }, draft = completionMonitorDraft(view);
  expect(completionMonitorPayload(draft, view)?.enabled).toBe(false);
  expect(completionMonitorPayload({ ...draft, enabled: true }, view)).toBeNull();
  const expected = completionMonitorPayload(draft, view)!;
  expect(matchesCompletionMonitorReceipt({ ...fixture(), revision: "33333333-2222-4333-8444-555555555555" }, expected)).toBe(true);
  expect(matchesCompletionMonitorReceipt(fixture(), expected)).toBe(false);
  expect(matchesCompletionMonitorReceipt({ ...fixture(), revision: null }, expected)).toBe(false);
  expect(readCompletionMonitor({ ...fixture(), targets: [{ id, scheduleName: "nightly", endpointPresent: false }] })).toBeNull();
});
