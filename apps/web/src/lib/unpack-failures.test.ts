import { describe, expect, it } from "vitest";
import { unpackFailureText } from "./unpack-failures.js";

describe("OP107 unpack failures", () => {
  it("gives the reason with the archive count and the retry hint", () => {
    expect(unpackFailureText({ reason: "CRC error in part03.rar", retryable: true, archiveCount: 12 })).toEqual({
      reason: "CRC error in part03.rar (12 archives)",
      next: "Extraction errors are often temporary; trying again runs the normal import once more.",
    });
  });
  it("says when no reason was recorded and when a retry is not possible", () => {
    const text = unpackFailureText({ reason: null, retryable: false, archiveCount: 0 });
    expect(text.reason).toBe("No reason was recorded");
    expect(text.next).toContain("reconcil");
  });
});
