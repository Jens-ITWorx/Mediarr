import { describe, expect, it } from "vitest";
import { canAskAdmin, opensPermissionPanel, requestOutcome } from "./permission-requests.js";

describe("SN099 ask the administrator", () => {
  it("offers the request only to signed-in members who are not administrators", () => {
    expect(canAskAdmin("user")).toBe(true);
    expect(canAskAdmin("operator")).toBe(true);
    expect(canAskAdmin("admin")).toBe(false);
    expect(canAskAdmin(undefined)).toBe(false);
  });

  it("reads the answer of one request and opens the panel from its anchor", () => {
    const rows = [{ id: "a", action: "downloads.controls", resourceRef: null, label: "x", status: "denied" as const, decidedAt: null, createdAt: "" }];
    expect(requestOutcome(rows, "a")).toBe("denied");
    expect(requestOutcome(rows, "b")).toBeNull();
    expect(opensPermissionPanel("#permission-requests")).toBe(true);
    expect(opensPermissionPanel("#history")).toBe(false);
  });
});
