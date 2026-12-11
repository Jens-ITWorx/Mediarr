import { describe, expect, it, vi } from "vitest";
import { startAppBadgeClearing, syncAppBadge } from "./app-badge.js";

describe("app icon badge (MA004/SN123)", () => {
  it("clears the badge when the app is in front, and again when it returns", () => {
    const clearAppBadge = vi.fn(() => Promise.resolve());
    let listener: (() => void) | null = null;
    const env = {
      visibilityState: "visible",
      clearAppBadge,
      addEventListener: (_: "visibilitychange", fn: () => void) => (listener = fn),
    };
    startAppBadgeClearing(env);
    expect(clearAppBadge).toHaveBeenCalledTimes(1);
    env.visibilityState = "hidden";
    listener!();
    expect(clearAppBadge).toHaveBeenCalledTimes(1);
    env.visibilityState = "visible";
    listener!();
    expect(clearAppBadge).toHaveBeenCalledTimes(2);
  });

  it("does nothing where the Badging API is missing", () => {
    expect(() => startAppBadgeClearing({ visibilityState: "visible", addEventListener: () => undefined })).not.toThrow();
    expect(() => startAppBadgeClearing(null)).not.toThrow();
  });
});

describe("app badge (VI087)", () => {
  it("sets the open problem count, capped, and clears at zero", () => {
    const nav = { setAppBadge: vi.fn(async () => undefined), clearAppBadge: vi.fn(async () => undefined) };
    expect(syncAppBadge(3, nav)).toBe("set");
    expect(nav.setAppBadge).toHaveBeenCalledWith(3);
    expect(syncAppBadge(250, nav)).toBe("set");
    expect(nav.setAppBadge).toHaveBeenLastCalledWith(99);
    expect(syncAppBadge(0, nav)).toBe("cleared");
    expect(nav.clearAppBadge).toHaveBeenCalledTimes(1);
  });
  it("leaves browsers without the Badging API alone", () => {
    expect(syncAppBadge(3, {})).toBe("unsupported");
    expect(syncAppBadge(3, undefined)).toBe("unsupported");
  });
  it("shows the open problem count again, instead of clearing, when the app returns", () => {
    const nav = { setAppBadge: vi.fn(async () => undefined), clearAppBadge: vi.fn(async () => undefined) };
    syncAppBadge(4, nav);
    const env = { visibilityState: "visible", ...nav, addEventListener: () => undefined };
    startAppBadgeClearing(env);
    expect(nav.setAppBadge).toHaveBeenLastCalledWith(4);
    expect(nav.clearAppBadge).not.toHaveBeenCalled();
    syncAppBadge(0, nav);
  });
});
