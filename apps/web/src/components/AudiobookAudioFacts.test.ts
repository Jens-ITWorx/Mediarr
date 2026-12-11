import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { AudiobookAudioFacts } from "./AudiobookAudioFacts.js";
it("renders mixed ranges, partial counts and actual low-stream warnings without a uniform-codec quality claim", () => {
  const html = renderToStaticMarkup(createElement(AudiobookAudioFacts, { facts: { status: "partial", codecs: ["aac", "mp3"], channels: [1, 2], bitrateKbps: { min: 32, max: 96 }, measuredParts: 2, totalParts: 3, belowFloorParts: 1, warning: "below_configured_floor", minimumBitrateKbps: 64 } }));
  expect(html).toContain("AAC, MP3"); expect(html).toContain("32–96 kbps across measured streams"); expect(html).toContain("mono / stereo"); expect(html).toContain("2 of 3 parts measured"); expect(html).toContain("lossy stream below 64 kbps"); expect(html).toContain("No warning is not an approval");
});
it("never fills missing audio facts from a container label or declares lossless quality approved", () => {
  const unknown = renderToStaticMarkup(createElement(AudiobookAudioFacts, { facts: null })); expect(unknown).toContain("evidence unknown"); expect(unknown).not.toContain("64 kbps");
  const lossless = renderToStaticMarkup(createElement(AudiobookAudioFacts, { facts: { status: "complete", codecs: ["flac"], channels: [2], bitrateKbps: { min: 32, max: 32 }, measuredParts: 1, totalParts: 1, belowFloorParts: 0, warning: null, minimumBitrateKbps: 64 } })); expect(lossless).toContain("FLAC"); expect(lossless).toContain("Lossless streams are not judged"); expect(lossless).not.toContain("Low bitrate:");
});
