import { describe, expect, it } from "vitest";
import { videoOnlySelection } from "./video-only-selection.js";

const file = (index: number, path: string, priority = "normal") => ({ index, path, priority });

describe("OP040 video-only file preset", () => {
  it("skips samples, extras and side files and keeps the main videos and subtitles", () => {
    const files = [
      file(0, "Show.S01/Show.S01E01.1080p.mkv"),
      file(1, "Show.S01/Show.S01E02.1080p.mkv"),
      file(2, "Show.S01/Sample/show.s01e01.sample.mkv"),
      file(3, "Show.S01/Show.S01.nfo"),
      file(4, "Show.S01/Extras/Behind.the.Scenes.mkv"),
      file(5, "Show.S01/Show.S01E01.nl.srt"),
      file(6, "Show.S01/poster.jpg"),
      file(7, "Show.S01/Show.S01E01-trailer.mp4"),
    ];
    expect(videoOnlySelection(files)).toEqual({ 2: "skip", 3: "skip", 4: "skip", 6: "skip", 7: "skip" });
  });

  it("leaves files that are already skipped alone", () => {
    expect(videoOnlySelection([file(0, "Movie.2024.mkv"), file(1, "Movie.nfo", "skip")])).toEqual({});
  });

  it("never skips everything when no main video is recognised", () => {
    expect(videoOnlySelection([file(0, "album/01.flac"), file(1, "album/cover.jpg")])).toEqual({});
    expect(videoOnlySelection([file(0, "Sample/sample.mkv"), file(1, "x.nfo")])).toEqual({});
  });

  it("does not take a title that merely contains an extra word for an extra", () => {
    expect(videoOnlySelection([file(0, "Samples.of.Life.2020.1080p.mkv"), file(1, "x.nfo")])).toEqual({ 1: "skip" });
  });
});
