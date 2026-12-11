import { describe, expect, it } from "vitest";
import { plainCueLine, synchronizeSubtitleText } from "./sync.js";

const SRT = [
  "1",
  "00:00:01,000 --> 00:00:02,500",
  "<i>Hello</i> {\\an8}there",
  "second line",
  "third line",
  "fourth line",
  "",
  "2",
  "00:00:03,000 --> 00:00:04,000",
  "Bye",
  "",
].join("\n");

describe("VI059 cue text in the timing preview", () => {
  it("adds bounded plain cue text only when the preview asks for it", () => {
    const withText = synchronizeSubtitleText(SRT, 500, "srt", { cueText: true }).preview;
    expect(withText.cues[0]!.text).toEqual(["Hello there", "second line", "third line"]);
    expect(withText.cues[1]!.text).toEqual(["Bye"]);
    const plain = synchronizeSubtitleText(SRT, 500, "srt").preview;
    expect(plain.cues[0]!.text).toBeUndefined();
  });

  it("strips markup and bounds a long line", () => {
    expect(plainCueLine("  <b>Bold</b>   text ")).toBe("Bold text");
    expect(plainCueLine("x".repeat(400))).toHaveLength(160);
  });
});
