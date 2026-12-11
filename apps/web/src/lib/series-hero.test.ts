import { describe, expect, it } from "vitest";
import { seriesHeroLine, seriesRunStatus } from "./series-hero.js";

describe("series hero line (FS104)", () => {
  it("names the network and the run state in plain words", () => {
    expect(seriesHeroLine({ network: "HBO", providerStatus: "Ended" })).toBe("HBO · Ended");
    expect(seriesHeroLine({ network: "VRT 1", providerStatus: "Returning Series" })).toBe("VRT 1 · Running");
    expect(seriesRunStatus("Canceled")).toBe("Canceled");
  });
  it("leaves out what it does not know", () => {
    expect(seriesHeroLine({ network: null, providerStatus: "Something new" })).toBeNull();
    expect(seriesHeroLine(undefined, true)).toBe("Ended");
    expect(seriesHeroLine({ network: "  " })).toBeNull();
  });
});
