import { expect, it } from "vitest";
import { isBootstrapRestoreStaged, readBootstrapRestoreList, readBootstrapRestorePreview } from "./bootstrap-restore.js";
it("offers only bounded local backup names and preserves zero-account and schema-string evidence", () => {
  const name = "backup-2026-11-16", confirmationToken = "11111111-2222-4333-8444-555555555555";
  const row = { name, createdAt: "2026-11-16T00:00:00.000Z", sizeBytes: 1024, schemaVersion: "001_initial" };
  expect(readBootstrapRestoreList({ available: true, reason: null, backups: [row] })?.backups[0]?.schemaVersion).toBe("001_initial");
  expect(readBootstrapRestoreList({ available: true, reason: null, backups: [{ ...row, name: "../../private" }] })).toBeNull();
  const preview = { name, confirmationToken, sha256: "a".repeat(64), schemaVersion: "001_initial", accounts: 0, keyFingerprintCompatible: true, expiresAt: "2026-11-16T01:00:00.000Z", mediaFilesRestored: false };
  expect(readBootstrapRestorePreview(preview, name)?.accounts).toBe(0);
  expect(readBootstrapRestorePreview(preview, "backup-other")).toBeNull();
  expect(readBootstrapRestorePreview({ ...preview, keyFingerprintCompatible: false }, name)).toBeNull();
  expect(readBootstrapRestorePreview({ ...preview, mediaFilesRestored: true }, name)).toBeNull();
});
it("acknowledges only staged restart-required Observe state, never a session or completed restore", () => {
  const receipt = { staged: true, restartRequired: true, mode: "observe", mediaFilesRestored: false };
  expect(isBootstrapRestoreStaged(receipt)).toBe(true);
  expect(isBootstrapRestoreStaged({ ...receipt, restartRequired: false })).toBe(false);
  expect(isBootstrapRestoreStaged({ ...receipt, mode: "normal" })).toBe(false);
  expect(isBootstrapRestoreStaged({ setupComplete: true })).toBe(false);
});
