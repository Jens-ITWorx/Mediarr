import { describe, expect, it } from "vitest";
import { readSyncCheck, syncCheckMessage, usableOffset } from "./subtitle-sync-check.js";

describe("FE111 subtitle sync check", () => {
  it("reads every state", () => {
    expect(readSyncCheck({ state: "no-transcript", language: "nl" })).toEqual({ state: "no-transcript", language: "nl" });
    const checked = readSyncCheck({ state: "checked", verdict: "offset", offsetMs: -2000, pairs: 7, agreement: 1, transcriptCreatedAt: "x" });
    expect(usableOffset(checked)).toBe(-2000);
    expect(() => readSyncCheck({ state: "checked", verdict: "maybe" })).toThrow();
  });

  it("offers an offset only for a clear fixed shift", () => {
    expect(usableOffset(readSyncCheck({ state: "checked", verdict: "in-sync", offsetMs: 100, pairs: 7, agreement: 1 }))).toBeNull();
    expect(usableOffset(readSyncCheck({ state: "checked", verdict: "unclear", offsetMs: null, pairs: 2, agreement: 0 }))).toBeNull();
    expect(usableOffset(null)).toBeNull();
  });

  it("says whether the subtitle is late or early", () => {
    const late = syncCheckMessage({ state: "checked", verdict: "offset", offsetMs: -2000, pairs: 7, agreement: 1, transcriptCreatedAt: "" });
    const early = syncCheckMessage({ state: "checked", verdict: "offset", offsetMs: 1500, pairs: 7, agreement: 1, transcriptCreatedAt: "" });
    expect(late).toContain("2.00");
    expect(early).toContain("1.50");
    expect(late).not.toBe(early);
  });
});
