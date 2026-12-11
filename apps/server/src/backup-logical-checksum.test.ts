import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { migrations } from "@mediarr/database";
import { manifestFor, type DrArchive } from "./services/dr.js";
import {
  createLogicalArchiveBackup,
  MAX_LEGACY_LOGICAL_VERIFICATION_BYTES,
  verifyBackup,
  verifyLogicalBackupFile,
  type BackupManifest,
} from "./services/backup.js";
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    if (
      path.dirname(root) !== path.resolve(tmpdir()) ||
      !path.basename(root).startsWith("mediarr-logical-backup-test-")
    )
      throw new Error("Unsafe synthetic backup cleanup");
    rmSync(root, { recursive: true, force: true });
  }
});
const archive = (): DrArchive => ({
  schemaVersion: Object.keys(migrations).sort().at(-1)!,
  createdAt: "2026-11-16T10:00:00.000Z",
  dialect: "postgres",
  tables: { app_settings: [], users: [{ id: "synthetic", username: "fixture" }] },
});
function directory() {
  const root = mkdtempSync(path.join(tmpdir(), "mediarr-logical-backup-test-"));
  roots.push(root);
  return root;
}
it("new logical backups hash exact file bytes and preserve the existing structural verifier", async () => {
  const dataDir = directory(),
    body = archive();
  const backup = await createLogicalArchiveBackup({ dataDir }, body);
  const bytes = readFileSync(path.join(dataDir, "backups", backup.dbFile));
  expect(backup).toMatchObject({ checksumSource: "file-bytes", dialect: "postgres" });
  expect(backup.sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
  expect(backup.sha256).not.toBe(manifestFor(body).sha256);
  expect((await verifyBackup({ dataDir }, backup.name)).ok).toBe(true);
  writeFileSync(
    path.join(dataDir, "backups", backup.dbFile),
    bytes.toString().replace("fixture", "tampered")
  );
  expect((await verifyBackup({ dataDir }, backup.name)).ok).toBe(false);
});
it("legacy logical semantic checks require the recognized bounded shape and original checksum", async () => {
  const dataDir = directory(),
    body = archive(),
    backup = await createLogicalArchiveBackup({ dataDir }, body),
    file = path.join(dataDir, "backups", backup.dbFile);
  const legacy: BackupManifest = { ...backup, sha256: manifestFor(body).sha256 };
  delete legacy.checksumSource;
  expect((await verifyLogicalBackupFile(file, legacy, { boundedLegacyOffsite: true })).ok).toBe(
    true
  );
  writeFileSync(
    file,
    JSON.stringify({ ...body, tables: { ...body.tables, users: [{ id: "different" }] } })
  );
  expect((await verifyLogicalBackupFile(file, legacy, { boundedLegacyOffsite: true })).ok).toBe(
    false
  );
  writeFileSync(file, JSON.stringify({ ...body, unknown: "not legacy" }));
  expect((await verifyLogicalBackupFile(file, legacy, { boundedLegacyOffsite: true })).ok).toBe(
    false
  );
  writeFileSync(file, Buffer.alloc(MAX_LEGACY_LOGICAL_VERIFICATION_BYTES + 1, 32));
  expect(await verifyLogicalBackupFile(file, legacy, { boundedLegacyOffsite: true })).toMatchObject(
    {
      ok: false,
      checks: [{ name: "bounded-format", ok: false }],
    }
  );
});
it("unknown checksum formats cannot fall back to legacy verification", async () => {
  const dataDir = directory(),
    backup = await createLogicalArchiveBackup({ dataDir }, archive());
  const manifest = { ...backup, checksumSource: "unknown" } as unknown as BackupManifest;
  expect(
    (await verifyLogicalBackupFile(path.join(dataDir, "backups", backup.dbFile), manifest)).ok
  ).toBe(false);
});

it("current valid logical archives remain locally verifiable above the legacy offsite size bound", async () => {
  const dataDir = directory(),
    body = archive();
  body.tables["events"] = [
    { id: "large-synthetic", payload: "x".repeat(MAX_LEGACY_LOGICAL_VERIFICATION_BYTES + 1) },
  ];
  const backup = await createLogicalArchiveBackup({ dataDir }, body);
  expect(backup.sizeBytes).toBeGreaterThan(MAX_LEGACY_LOGICAL_VERIFICATION_BYTES);
  expect((await verifyBackup({ dataDir }, backup.name)).ok).toBe(true);
  // Legacy local semantics remain supported as before; the offsite-only bound does not leak.
  const legacy: BackupManifest = { ...backup, sha256: manifestFor(body).sha256 };
  delete legacy.checksumSource;
  expect(
    (await verifyLogicalBackupFile(path.join(dataDir, "backups", backup.dbFile), legacy)).ok
  ).toBe(true);
  expect(
    (
      await verifyLogicalBackupFile(path.join(dataDir, "backups", backup.dbFile), legacy, {
        boundedLegacyOffsite: true,
      })
    ).ok
  ).toBe(false);
});
