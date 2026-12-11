import { expect, it } from "vitest";
import { ARR_BACKUP_LIMIT, arrBackupBase64, readArrBackupApplied, readArrBackupPreview, validArrBackupFile } from "./arr-backup-migration.js";
const reportId = "11111111-2222-4333-8444-555555555555";
it("bounds local ZIP reads and encodes only the chosen file without persisting a request object", async () => {
  expect(validArrBackupFile({ name: "backup.zip", size: ARR_BACKUP_LIMIT })).toBe(true);
  expect(validArrBackupFile({ name: "backup.zip", size: ARR_BACKUP_LIMIT + 1 })).toBe(false);
  expect(validArrBackupFile({ name: "backup.json", size: 3 })).toBe(false);
  expect(await arrBackupBase64({ name: "backup.zip", size: 3, arrayBuffer: async () => Uint8Array.from([80, 75, 3]).buffer })).toBe("UEsD");
  await expect(arrBackupBase64({ name: "backup.zip", size: 4, arrayBuffer: async () => Uint8Array.from([80, 75, 3]).buffer })).rejects.toThrow();
});
it("accepts only the reviewed app and immutable backup identity, and binds apply to its preview", () => {
  const plan = { source: { app: "sonarr", location: `backup-sha256:${"a".repeat(64)}` }, items: [], conflicts: [], unsupported: [] };
  const validPlan = (value: unknown) => !!value;
  expect(readArrBackupPreview({ reportId, plan }, "sonarr", validPlan)?.reportId).toBe(reportId);
  expect(readArrBackupPreview({ reportId, plan }, "radarr", validPlan)).toBeNull();
  expect(readArrBackupPreview({ reportId, plan: { ...plan, source: { app: "sonarr", location: "/private/backup.zip" } } }, "sonarr", validPlan)).toBeNull();
  expect(readArrBackupPreview({ reportId, plan }, "sonarr", () => false)).toBeNull();
  const result = { reportId, previewReportId: reportId, plan, result: { created: 2, merged: 1, skipped: 0, failed: [] } };
  expect(readArrBackupApplied(result, "sonarr", reportId, validPlan)?.created).toBe(2);
  expect(readArrBackupApplied(result, "sonarr", "different", validPlan)).toBeNull();
});
