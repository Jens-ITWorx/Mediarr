import { describe, expect, it } from "vitest";
import { albumCoverSubtitle, albumPhoneViewClasses, readArtistAlbumPhoneView, writeArtistAlbumPhoneView } from "./album-cover-grid.js";

describe("MA125 album covers on the phone", () => {
  it("captions a cover with year and present tracks", () => {
    expect(albumCoverSubtitle({ releaseYear: 2019, trackCount: 12, fileCount: 10 })).toBe("2019 · 10/12");
    expect(albumCoverSubtitle({ releaseYear: null, trackCount: 0, fileCount: 0 })).toBe("");
    expect(albumCoverSubtitle({ releaseYear: 2001, trackCount: 3, fileCount: 9 })).toBe("2001 · 3/3");
  });

  it("shows covers only on small screens and the table everywhere else", () => {
    expect(albumPhoneViewClasses("covers")).toEqual({ covers: "grid grid-cols-2 gap-3 sm:hidden", table: "hidden sm:block" });
    expect(albumPhoneViewClasses("table").covers).toBe("hidden");
  });

  it("remembers the phone view per device and falls back to the table", () => {
    const store = new Map<string, string>();
    const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
    expect(readArtistAlbumPhoneView(storage)).toBe("table");
    writeArtistAlbumPhoneView(storage, "covers");
    expect(readArtistAlbumPhoneView(storage)).toBe("covers");
    expect(readArtistAlbumPhoneView(undefined)).toBe("table");
    expect(readArtistAlbumPhoneView({ getItem: () => { throw new Error("blocked"); } })).toBe("table");
  });
});
