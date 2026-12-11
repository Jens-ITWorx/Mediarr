import { describe, expect, it } from "vitest";
import { readTdarrSavings, savedPercent } from "./tdarr-savings.js";

describe("FE104 Tdarr savings", () => {
  it("reads the server shape and drops incomplete rows", () => {
    const parsed = readTdarrSavings({
      version: 1,
      imported: 2,
      unknownSize: 1,
      totalSourceBytes: 10,
      totalOutputBytes: 4,
      totalSavedBytes: 6,
      items: [
        { derivationId: "d", movieId: "m", title: "Dune", slot: "1080p", sourceBytes: 10, outputBytes: 4, savedBytes: 6, importedAt: "x" },
        { derivationId: "e", movieId: "m" },
      ],
      tdarr: [{ connection: "Tdarr", savedGb: 12.5, transcodes: 3, error: null }],
    });
    expect(parsed.items).toHaveLength(1);
    expect(parsed.tdarr[0]!.savedGb).toBe(12.5);
    expect(() => readTdarrSavings({ version: 1 })).toThrow();
  });

  it("computes the saved share honestly", () => {
    expect(savedPercent(10, 4)).toBe(60);
    expect(savedPercent(10, 12)).toBe(-20);
    expect(savedPercent(0, 4)).toBeNull();
  });
});
