import { describe, expect, it } from "vitest";
import { orderSourceFiles, sourceFileKind } from "./workbench-source-kind.js";

describe("sourceFileKind (OP101)", () => {
  it("recognises samples", () => {
    expect(sourceFileKind("Movie.2020/Sample/movie-sample.mkv")).toBe("sample");
    expect(sourceFileKind("Movie.2020/movie.2020.1080p.sample.mkv")).toBe("sample");
    expect(sourceFileKind("Movie.2020\\sample.mkv")).toBe("sample");
  });
  it("recognises extras by folder and suffix", () => {
    expect(sourceFileKind("Movie (2020)/Featurettes/Making of.mkv")).toBe("extra");
    expect(sourceFileKind("Movie (2020)/Behind The Scenes/a.mkv")).toBe("extra");
    expect(sourceFileKind("Movie (2020)/Movie-trailer.mkv")).toBe("extra");
  });
  it("leaves features alone, including titles that contain the words", () => {
    expect(sourceFileKind("The Sample Thief (2019)/The Sample Thief (2019).mkv")).toBe("main");
    expect(sourceFileKind("Trailer Park Boys/S01E01.mkv")).toBe("main");
    expect(sourceFileKind("Movie (2020)/Movie (2020).mkv")).toBe("main");
  });
  it("orders main files first, stably", () => {
    const files = ["a/Sample/s.mkv", "a/a.mkv", "a/Extras/x.mkv", "b/b.mkv"].map((relativePath) => ({ relativePath }));
    expect(orderSourceFiles(files).map((f) => f.relativePath)).toEqual(["a/a.mkv", "b/b.mkv", "a/Sample/s.mkv", "a/Extras/x.mkv"]);
  });
});
