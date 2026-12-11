import { describe, expect, it } from "vitest";
import { NamingEngine } from "./engine.js";

describe("adult naming (TODO 258)", () => {
  const engine = new NamingEngine({});
  it("names a scene under its studio with date, performers, title and quality", () => {
    const named = engine.adult({
      kind: "scene",
      title: "Pool Party",
      studio: "Example Studio",
      date: "2024-01-15",
      performers: ["Jane Doe", "John Roe", "Ann Poe", "Bob Moe"],
      quality: "WEBDL-1080p",
      extension: ".mp4",
    });
    expect(named.fullPath("/lib")).toBe(
      "/lib/Example Studio/Example Studio - 2024-01-15 - Jane Doe, John Roe, Ann Poe et al. - Pool Party - WEBDL-1080p.mp4"
    );
  });
  it("names a movie with its year and keeps a studio-less item out of the root", () => {
    const named = engine.adult({ kind: "movie", title: "Example Feature", date: "2019-03-01", quality: "Bluray-1080p", extension: ".mkv" });
    expect(named.fullPath("/lib").startsWith("/lib/Unknown Studio/Example Feature (2019)")).toBe(true);
  });
});
