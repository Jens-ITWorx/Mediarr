import { describe, expect, it } from "vitest";
import { cueClock, previewCueChoices } from "./subtitle-frame-preview.js";

describe("VI059 subtitle frame preview", () => {
  it("prints cue times as a player does", () => {
    expect(cueClock(3_723_450)).toBe("1:02:03.450");
    expect(cueClock(123_450)).toBe("2:03.450");
    expect(cueClock(-5)).toBe("0:00.000");
  });

  it("offers only cues with text, labelled by new start and first words", () => {
    const cue = (text: string[] | undefined, syncedStartMs: number) => ({ line: 1, startMs: 0, endMs: 1, syncedStartMs, syncedEndMs: 2, text });
    const choices = previewCueChoices([cue(["Hello there"], 1500), cue(undefined, 2000), cue([""], 3000), cue(["x".repeat(60)], 4000)]);
    expect(choices.map((c) => c.index)).toEqual([0, 3]);
    expect(choices[0]!.label).toBe("0:01.500 · Hello there");
    expect(choices[1]!.label.endsWith("…")).toBe(true);
  });
});
