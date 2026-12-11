import { describe, expect, it } from "vitest";
import { previewEventMessages } from "./preview.js";

describe("ST083 message preview per event", () => {
  const at = new Date("2026-11-10T12:00:00.000Z");

  it("builds grabbed, completed, imported and failed samples through the real taxonomy", () => {
    const samples = previewEventMessages("https://media.example", at);
    expect(samples.map((sample) => sample.eventClass)).toEqual([
      "ACQUISITION_STARTED",
      "ACQUISITION_COMPLETED",
      "IMPORT_COMPLETED",
      "ACQUISITION_FAILED",
      "IMPORT_FAILED",
    ]);
    const failed = samples.find((sample) => sample.eventClass === "ACQUISITION_FAILED")!;
    expect(failed.message).toMatchObject({
      title: "Acquisition failed",
      body: "download client rejected the release",
      occurredAt: "2026-11-10T12:00:00.000Z",
    });
    expect(failed.message.link).toMatch(/^https:\/\/media\.example\//);
  });

  it("has no link without a public URL", () => {
    expect(previewEventMessages(null, at).every((sample) => sample.message.link === null)).toBe(true);
  });
});
