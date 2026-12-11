import { describe, expect, it } from "vitest";
import { clientPathBadge } from "./client-path-badge.js";

const check = (verdict: "ok" | "problems" | "no_evidence" | "failed", badFolders = 0, badMappings = 0) => ({
  verdict,
  badFolders,
  badMappings,
  checkedAt: "2026-11-10T10:00:00.000Z",
});

describe("clientPathBadge (OP056)", () => {
  it("stays out of the way on older servers", () => {
    expect(clientPathBadge(undefined)).toBeNull();
  });
  it("says when no check was ever recorded", () => {
    expect(clientPathBadge(null)?.tone).toBe("neutral");
  });
  it("names matching paths as success", () => {
    expect(clientPathBadge(check("ok"))).toEqual({ tone: "success", text: expect.any(String) });
  });
  it("tells an invisible download folder apart from a broken mapping", () => {
    const folders = clientPathBadge(check("problems", 2, 0));
    const mappings = clientPathBadge(check("problems", 0, 1));
    expect(folders?.tone).toBe("warning");
    expect(mappings?.tone).toBe("warning");
    expect(folders?.text).not.toBe(mappings?.text);
  });
  it("treats a failed check as a warning, and no evidence as neutral", () => {
    expect(clientPathBadge(check("failed"))?.tone).toBe("warning");
    expect(clientPathBadge(check("no_evidence"))?.tone).toBe("neutral");
  });
});
