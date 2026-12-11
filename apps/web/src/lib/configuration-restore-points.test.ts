import { expect, it } from "vitest";
import { isConfigurationRestoreResult, readConfigurationRestoreList, readConfigurationRestorePreview } from "./configuration-restore-points.js";
export const restorePointId = "11111111-2222-4333-8444-555555555555";
export function restorePreview() { return { id: restorePointId, revision: "a".repeat(64), operation: "configuration.restore", scope: "configuration-only", restorable: true, reason: null, includesConnections: false, changes: [{ table: "app_settings", key: "naming.movie", action: "context", fields: ["value"], values: [{ field: "value", current: { state: "value", value: "<current>", truncated: false }, target: { state: "value", value: "{Title} ({Year})", truncated: false } }] }], review: { totalChanges: 1, shownChanges: 1, totalFields: 1, shownFields: 1, truncated: false, budget: { maxChanges: 100, maxFieldsPerChange: 32, maxValueCharacters: 512, maxBytes: 65536 } } }; }
it("binds the restore preview to its point, safe scope and coherent summary counts", () => {
  expect(readConfigurationRestorePreview(restorePreview(), restorePointId)).not.toBeNull();
  expect(readConfigurationRestorePreview(restorePreview(), "22222222-2222-4333-8444-555555555555")).toBeNull();
  expect(readConfigurationRestorePreview({ ...restorePreview(), scope: "filesystem" }, restorePointId)).toBeNull();
  expect(readConfigurationRestorePreview({ ...restorePreview(), review: { ...restorePreview().review, shownFields: 0 } }, restorePointId)).toBeNull();
  expect(readConfigurationRestorePreview({ ...restorePreview(), restorable: false }, restorePointId)).toBeNull();
});
it("permits explicit bounded partial summaries and refuses unredacted connection secrets", () => {
  const partial = restorePreview(); partial.review.totalFields = 40; partial.review.truncated = true;
  expect(readConfigurationRestorePreview(partial, restorePointId)).not.toBeNull();
  partial.review.truncated = false; expect(readConfigurationRestorePreview(partial, restorePointId)).toBeNull();
  const original = restorePreview(); const unsafe = { ...original, changes: [{ ...original.changes[0]!, table: "download_clients", key: null, fields: ["api_key"], values: [{ ...original.changes[0]!.values[0]!, field: "api_key" }] }] };
  expect(readConfigurationRestorePreview(unsafe, restorePointId)).toBeNull();
});
it("accepts bounded actor-scoped list metadata and exact configuration-only acknowledgements", () => {
  const point = { id: restorePointId, version: 3, operation: null, createdAt: "2026-11-16T10:00:00.000Z", includesConnections: true };
  expect(readConfigurationRestoreList({ points: [point], scope: "configuration-only", exclusions: ["library"] })).not.toBeNull();
  expect(readConfigurationRestoreList({ points: [point, point], scope: "configuration-only", exclusions: [] })).toBeNull();
  expect(isConfigurationRestoreResult({ ok: true, undoPointId: restorePointId, scope: "configuration-only" })).toBe(true);
  expect(isConfigurationRestoreResult({ ok: true, undoPointId: null, scope: "filesystem" })).toBe(false);
});

it("accepts bounded subtitle-profile, tag and restriction restore diffs without widening table authority", () => { for (const table of ["language_profiles", "compat_tags", "release_restrictions", "representation_profiles"]) { const original = restorePreview(); const proposal = { ...original, changes: [{ ...original.changes[0]!, table, key: table === "compat_tags" ? "7" : "identity" }] }; expect(readConfigurationRestorePreview(proposal, restorePointId)).not.toBeNull(); } const original = restorePreview(); expect(readConfigurationRestorePreview({ ...original, changes: [{ ...original.changes[0]!, table: "users" }] }, restorePointId)).toBeNull(); });
