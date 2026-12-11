import { describe, expect, it } from "vitest";
import { formatBitrate, readUpscaleSuspects, upscaleSignalLabel } from "./upscale-suspects.js";

describe("FE064 upscale suspects", () => {
  it("reads the server shape and keeps only known signals", () => {
    const parsed = readUpscaleSuspects({
      version: 1,
      scanned: 10,
      uhdFiles: 2,
      unknown: 0,
      suspects: [
        { fileId: "f", title: "Fake", owner: { kind: "movie", id: "m" }, verdict: "likely", signals: ["low-bitrate", "nope"], bitrate: 8_000_000, codec: "hevc", sizeBytes: 9 },
        { fileId: "g", verdict: "maybe" },
      ],
    });
    expect(parsed.suspects).toHaveLength(1);
    expect(parsed.suspects[0]!.signals).toEqual(["low-bitrate"]);
    expect(() => readUpscaleSuspects({ version: 1 })).toThrow();
  });

  it("formats bitrate and labels", () => {
    expect(formatBitrate(8_000_000)).toContain("8.0");
    expect(formatBitrate(null)).not.toContain("Mbit");
    expect(upscaleSignalLabel("8-bit-sdr")).toBe("upscaleSuspects.signal.8-bit-sdr");
  });
});
