import { describe, expect, it } from "vitest";
import { missingWithoutCredential } from "./metadata-missing.js";

describe("what is missing without a provider key (ST068)", () => {
  it("names the lost feature while a required key is missing", () => {
    expect(missingWithoutCredential("tmdb", [{ key: "TMDB_API_KEY", configured: false }])).toMatch(/TMDB/);
    expect(missingWithoutCredential("igdb", [{ key: "IGDB_CLIENT_ID", configured: false }])).toMatch(/game/);
  });

  it("says nothing once configured, for keyless providers, or for optional keys only", () => {
    expect(missingWithoutCredential("tmdb", [{ key: "TMDB_API_KEY", configured: true }])).toBeNull();
    expect(missingWithoutCredential("musicbrainz", [])).toBeNull();
    expect(
      missingWithoutCredential(
        "tvdb",
        [
          { key: "TVDB_API_KEY", configured: true },
          { key: "TVDB_PIN", configured: false },
        ],
        ["TVDB_PIN"]
      )
    ).toBeNull();
    expect(missingWithoutCredential("unknown-provider", [{ key: "X", configured: false }])).toBeNull();
  });
});
