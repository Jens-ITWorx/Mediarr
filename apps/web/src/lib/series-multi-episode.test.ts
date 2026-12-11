import { describe, expect, it } from "vitest";
import { multiEpisodeSpans } from "./series-multi-episode.js";

const ep = (identityId: string, episodeNumber: number, files: { id?: string; missing_since?: string | null }[]) => ({
  identityId,
  episodeNumber,
  files,
});

describe("FS097 multi-episode files", () => {
  it("marks every episode one file covers as one linked set", () => {
    const spans = multiEpisodeSpans([
      ep("e1", 1, [{ id: "f12" }]),
      ep("e2", 2, [{ id: "f12" }]),
      ep("e3", 3, [{ id: "f3" }]),
    ]);
    expect(spans.get("e1")).toEqual({ codes: "E01–E02", first: true, text: "One file for E01–E02" });
    expect(spans.get("e2")).toMatchObject({ first: false, text: "In the file of E01 (E01–E02)" });
    expect(spans.has("e3")).toBe(false);
  });

  it("lists non-adjacent episodes and ignores missing or id-less files", () => {
    const spans = multiEpisodeSpans([
      ep("e1", 1, [{ id: "f" }]),
      ep("e3", 3, [{ id: "f" }]),
      ep("e4", 4, [{ id: "gone", missing_since: "2026-01-01" }]),
      ep("e5", 5, [{ id: "gone", missing_since: "2026-01-01" }]),
      ep("e6", 6, [{}]),
      ep("e7", 7, [{}]),
    ]);
    expect(spans.get("e1")?.codes).toBe("E01, E03");
    expect(spans.has("e4")).toBe(false);
    expect(spans.has("e6")).toBe(false);
  });
});
