import { describe, expect, it } from "vitest";
import { describeOffsiteOutcome } from "./OffsiteBackupStatus.js";

describe("offsite backup status copy", () => {
  it("states missing, failed and successful outcomes plainly", () => {
    expect(describeOffsiteOutcome("upload", null)).toBe("No offsite upload yet.");
    expect(describeOffsiteOutcome("verify", null)).toBe("No offsite copy has been verified yet.");
    expect(
      describeOffsiteOutcome("upload", {
        at: "2026-10-23T00:00:00.000Z",
        ok: false,
        name: "backup-a",
        error: "S3 PUT failed with HTTP 403",
      })
    ).toMatch(/^Upload failed .*: S3 PUT failed with HTTP 403\.$/);
    expect(
      describeOffsiteOutcome("verify", {
        at: "2026-10-23T00:00:00.000Z",
        ok: true,
        name: "backup-a",
      })
    ).toMatch(/^Last verified: backup-a downloaded, decrypted and matched its checksum/);
  });
});
