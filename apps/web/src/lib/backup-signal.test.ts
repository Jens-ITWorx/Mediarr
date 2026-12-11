import { describe, expect, it } from "vitest";
import { backupSignal } from "./backup-signal.js";
import { formatRelative } from "./format.js";

const now = Date.parse("2026-11-06T12:00:00.000Z");

describe("backup signal (ST105)", () => {
  it("stays quiet for fresh backups and older servers", () => {
    expect(backupSignal(undefined, now)).toBeNull();
    expect(backupSignal({ newestAt: "2026-11-06T10:00:00.000Z", stale: false, drillFailed: false }, now)).toBeNull();
  });

  it("names a stale backup with its age", () => {
    const at = "2026-11-03T12:00:00.000Z";
    expect(backupSignal({ newestAt: at, stale: true, drillFailed: false }, now)).toEqual({
      label: "Backup out of date",
      detail: `The newest backup is from ${formatRelative(at, now)}. Make one under Backups.`,
    });
    expect(backupSignal({ newestAt: null, stale: true, drillFailed: false }, now)?.label).toBe("No backup yet");
  });

  it("puts a failed restore drill first", () => {
    expect(backupSignal({ newestAt: "2026-11-06T10:00:00.000Z", stale: true, drillFailed: true }, now)?.label).toBe(
      "Restore drill failed"
    );
  });
});
