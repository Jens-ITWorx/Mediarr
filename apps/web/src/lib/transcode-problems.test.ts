import { describe, expect, it } from "vitest";
import { readTranscodeProblems, transcodeAdvice, transcodeCauseLabel } from "./transcode-problems.js";

describe("FE051 transcode problems", () => {
  it("reads the server shape and drops unknown causes", () => {
    const parsed = readTranscodeProblems({
      version: 1,
      windowDays: 90,
      observations: 4,
      problems: [
        {
          key: "p0",
          title: "A",
          times: 3,
          lastSeen: "2026-11-09T20:00:00.000Z",
          causes: [{ cause: "burned-subtitle", times: 3 }, { cause: "weird", times: 1 }],
          videoFrom: "hevc",
          audioFrom: null,
          owner: { kind: "movie", id: "m1" },
        },
      ],
    });
    expect(parsed.problems[0]!.causes).toEqual([{ cause: "burned-subtitle", times: 3 }]);
    expect(parsed.problems[0]!.owner).toEqual({ kind: "movie", id: "m1" });
  });

  it("refuses a foreign shape", () => {
    expect(() => readTranscodeProblems({ version: 2, problems: [] })).toThrow();
    expect(() => readTranscodeProblems(null)).toThrow();
  });

  it("advises on the most frequent cause", () => {
    expect(transcodeAdvice({ causes: [{ cause: "bitrate", times: 2 }] })).toBe("transcodeProblems.advice.bitrate");
    expect(transcodeAdvice({ causes: [] })).toBe("transcodeProblems.advice.unknown");
    expect(transcodeCauseLabel("container")).toBe("transcodeProblems.cause.container");
  });
});
