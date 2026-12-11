import { describe, expect, it } from "vitest";
import { activityOriginLabel } from "./activity-origin.js";

describe("OP017 activity origin chip", () => {
  it("labels each known origin", () => {
    expect(activityOriginLabel("automatic")).toBe("Automatic");
    expect(activityOriginLabel("upgrade")).toBe("Upgrade");
    expect(activityOriginLabel("manual")).toBe("Manual");
    expect(activityOriginLabel("recovery")).toBe("Recovery");
  });

  it("shows nothing when the origin is unknown or the server is older", () => {
    expect(activityOriginLabel(null)).toBeNull();
    expect(activityOriginLabel(undefined)).toBeNull();
  });
});
