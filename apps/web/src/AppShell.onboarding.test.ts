import { describe, expect, it } from "vitest";
import { ALL_NAV, NAV_GROUPS, navItemVisible } from "./AppShell.js";

describe("guided setup navigation", () => {
  it("places guided setup in Configuration and limits it to the administrator", () => {
    const item = NAV_GROUPS.find(({ id }) => id === "Configuration")?.items.find(({ to }) => to === "/onboarding");
    expect(item).toBeDefined();
    expect(navItemVisible(item!, undefined, null, true)).toBe(true);
    expect(navItemVisible(item!, { adult: true }, null, false)).toBe(false);
    expect(ALL_NAV.some(({ to }) => to === "/onboarding")).toBe(false);
  });
});
