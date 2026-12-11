import { describe, expect, it } from "vitest";
import {
  forgetLibraryReturn,
  libraryHistoryEntryKey,
  libraryQueryKeyIdentity,
  readLibraryReturn,
  rememberLibraryReturn,
} from "./library-return.js";

describe("library Back restoration", () => {
  it("requires the router history entry key and exact scoped query identity", () => {
    expect(libraryHistoryEntryKey({ __TSR_key: "entry-1" })).toBe("entry-1");
    expect(libraryHistoryEntryKey({ pathname: "/movies" })).toBeUndefined();
    const key = libraryQueryKeyIdentity([
      "movies",
      "list",
      "actor-a",
      true,
      "admin",
      "filter=available",
    ]);
    rememberLibraryReturn({ entryKey: "entry-1", queryKey: key, scrollY: 900, capturedAt: 1 });
    expect(readLibraryReturn("entry-1", key)?.scrollY).toBe(900);
    expect(
      readLibraryReturn(
        "entry-1",
        libraryQueryKeyIdentity(["movies", "list", "actor-b", true, "admin", "filter=available"])
      )
    ).toBeUndefined();
    expect(readLibraryReturn("entry-2", key)).toBeUndefined();
    forgetLibraryReturn("entry-1", key);
    expect(readLibraryReturn("entry-1", key)).toBeUndefined();
  });

  it("bounds navigation records and replaces only the exact entry/query pair", () => {
    for (let index = 0; index < 80; index++)
      rememberLibraryReturn({
        entryKey: `bounded-${index}`,
        queryKey: "scope",
        scrollY: index,
        capturedAt: index,
      });
    expect(readLibraryReturn("bounded-0", "scope")).toBeUndefined();
    expect(readLibraryReturn("bounded-79", "scope")?.scrollY).toBe(79);
    rememberLibraryReturn({
      entryKey: "bounded-79",
      queryKey: "other-scope",
      scrollY: 12,
      capturedAt: 100,
    });
    expect(readLibraryReturn("bounded-79", "scope")?.scrollY).toBe(79);
    expect(readLibraryReturn("bounded-79", "other-scope")?.scrollY).toBe(12);
  });
});
