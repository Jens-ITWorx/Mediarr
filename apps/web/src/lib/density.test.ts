import { afterEach, describe, expect, it, vi } from "vitest";
import { applyUiDensity, readUiDensity } from "./density.js";

describe("global interface density", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("reads a stored mode and falls back to comfortable for unknown or blocked storage", () => {
    const store = new Map<string, string>([["mediarr.ui.density", "dense"]]);
    vi.stubGlobal("localStorage", { getItem: (key: string) => store.get(key) ?? null });
    expect(readUiDensity()).toBe("dense");
    store.set("mediarr.ui.density", "tiny");
    expect(readUiDensity()).toBe("comfortable");
    vi.stubGlobal("localStorage", {
      getItem: () => {
        throw new Error("blocked");
      },
    });
    expect(readUiDensity()).toBe("comfortable");
  });

  it("sets the root data-density attribute, and removes it for comfortable", () => {
    const dataset: Record<string, string> = {};
    vi.stubGlobal("document", { documentElement: { dataset } });
    applyUiDensity("compact");
    expect(dataset.density).toBe("compact");
    applyUiDensity("comfortable");
    expect(dataset.density).toBeUndefined();
  });
});
