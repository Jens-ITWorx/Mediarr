import { describe, expect, it } from "vitest";
import { matchesBandwidthReceipt } from "./client-bandwidth-receipt.js";
const window = { start: "08:00", end: "23:00", downloadKiBps: 1024, uploadKiBps: null };
const receipt = (windows: unknown[]) => ({ schedule: { version: 1, windows } });
describe("exact bandwidth save acknowledgement", () => {
  it("accepts exact valid schedule and exact intentionally empty schedule", () => { expect(matchesBandwidthReceipt(receipt([{ ...window }]), [window])).toBe(true); expect(matchesBandwidthReceipt(receipt([]), [])).toBe(true); });
  it("rejects malformed times and unsafe limits rather than clearing an issued uncertainty claim", () => { for (const patch of [{ start: "garbage" }, { end: "24:00" }, { end: "08:00" }, { downloadKiBps: 2_097_152 }, { uploadKiBps: 0 }]) expect(matchesBandwidthReceipt(receipt([{ ...window, ...patch }]), [window])).toBe(false); });
  it("rejects a different valid schedule, count, or unbounded receipt", () => { expect(matchesBandwidthReceipt(receipt([]), [window])).toBe(false); expect(matchesBandwidthReceipt(receipt([{ ...window, downloadKiBps: 2048 }]), [window])).toBe(false); const excessive = Array.from({ length: 49 }, () => ({ ...window })); expect(matchesBandwidthReceipt(receipt(excessive), excessive)).toBe(false); });
  it("ST060: weekdays must come back exactly", () => { const days = { ...window, days: [1, 2] }; expect(matchesBandwidthReceipt(receipt([{ ...days }]), [days])).toBe(true); expect(matchesBandwidthReceipt(receipt([{ ...window }]), [days])).toBe(false); expect(matchesBandwidthReceipt(receipt([{ ...window, days: [1] }]), [days])).toBe(false); });
});
