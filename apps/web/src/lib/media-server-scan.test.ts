import { describe, expect, it } from "vitest";
import { formatScanDuration, scanLine } from "./media-server-scan.js";

const time = (iso: string) => iso.slice(11, 16);

describe("ST079 last media-server scan", () => {
  it("shows a targeted scan with its target, time and duration", () => {
    const line = scanLine({ kind: "targeted", at: "2026-11-10T09:15:00Z", durationMs: 420, target: "section Movies", ok: true }, time);
    expect(line?.tone).toBe("info");
    expect(line?.text).toContain("section Movies");
    expect(line?.text).toContain("09:15");
  });
  it("warns when a full refresh was used and flags a failed request", () => {
    expect(scanLine({ kind: "full", at: "2026-11-10T09:15:00Z", durationMs: 1500, target: null, ok: true }, time)?.tone).toBe("warning");
    expect(scanLine({ kind: "targeted", at: "2026-11-10T09:15:00Z", durationMs: 30, target: null, ok: false }, time)?.tone).toBe("danger");
    expect(scanLine(null, time)).toBeNull();
  });
  it("formats short and long durations", () => {
    expect(formatScanDuration(420)).toContain("420");
    expect(formatScanDuration(1500)).toContain("1.5");
  });
});
