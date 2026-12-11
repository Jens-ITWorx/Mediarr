import { describe, expect, it } from "vitest";
import { activeTransfer, progressPercent, stuckTransfer, transferLabel } from "./active-transfer.js";

describe("active transfer", () => {
  it("picks the newest grab that is still on its way", () => {
    const rows = [
      { id: "old", status: "downloading", progress: 0.2, grabbedAt: "2026-11-01T10:00:00Z" },
      { id: "new", status: "sent", progress: null, grabbedAt: "2026-11-05T10:00:00Z" },
      { id: "done", status: "imported", progress: 1, grabbedAt: "2026-11-06T10:00:00Z" },
    ];
    expect(activeTransfer(rows)?.id).toBe("new");
    expect(activeTransfer(rows.filter((r) => r.id === "done"))).toBeNull();
  });

  it("formats progress and labels", () => {
    expect(progressPercent(0.454)).toBe(45);
    expect(progressPercent(null)).toBeNull();
    expect(progressPercent(3)).toBe(100);
    expect(transferLabel({ status: "downloading", progress: 0.45 })).toBe("Downloading 45%");
    expect(transferLabel({ status: "sent", progress: null })).toBe("Queued");
    expect(transferLabel({ status: "completed", progress: 1 })).toBe("Importing");
  });
});

describe("stuckTransfer (FS027)", () => {
  const now = Date.parse("2026-11-06T12:00:00Z");
  it("flags a download finished long ago that never imported", () => {
    expect(
      stuckTransfer(
        [{ status: "completed", progress: 1, grabbedAt: "2026-11-06T09:00:00Z", completedAt: "2026-11-06T10:00:00Z" }],
        now
      )
    ).toEqual({ kind: "import", since: "2026-11-06T10:00:00Z" });
    expect(
      stuckTransfer([{ status: "reconciliation_required", progress: null, grabbedAt: "2026-11-06T11:00:00Z" }], now)?.kind
    ).toBe("reconcile");
  });

  it("stays quiet while importing normally or once a newer grab imported", () => {
    expect(
      stuckTransfer([{ status: "completed", progress: 1, grabbedAt: "2026-11-06T11:40:00Z", completedAt: "2026-11-06T11:50:00Z" }], now)
    ).toBeNull();
    expect(
      stuckTransfer(
        [
          { status: "completed", progress: 1, grabbedAt: "2026-11-01T09:00:00Z", completedAt: "2026-11-01T10:00:00Z" },
          { status: "imported", progress: 1, grabbedAt: "2026-11-05T09:00:00Z" },
        ],
        now
      )
    ).toBeNull();
  });
});
