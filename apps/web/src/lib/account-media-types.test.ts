import { describe, expect, it } from "vitest";
import { accountMediaTypes, domainAllowedForMediaTypes, mediaTypesToSave, navAllowedForMediaTypes, ACCOUNT_MEDIA_TYPES } from "./account-media-types.js";

describe("SN097 media types per account", () => {
  it("reads a stored value defensively", () => {
    expect(accountMediaTypes(undefined)).toBeNull();
    expect(accountMediaTypes([])).toBeNull();
    expect(accountMediaTypes(["books", "nope", "books"])).toEqual(["books"]);
  });
  it("filters library navigation only, never other pages", () => {
    expect(navAllowedForMediaTypes("/movies", ["books"])).toBe(false);
    expect(navAllowedForMediaTypes("/books", ["books"])).toBe(true);
    expect(navAllowedForMediaTypes("/downloads", ["books"])).toBe(true);
    expect(navAllowedForMediaTypes("/movies", null)).toBe(true);
  });
  it("filters search hits by domain", () => {
    expect(domainAllowedForMediaTypes("album", ["books", "comics"])).toBe(false);
    expect(domainAllowedForMediaTypes("comic", ["books", "comics"])).toBe(true);
    expect(domainAllowedForMediaTypes("something-new", ["books"])).toBe(true);
  });
  it("stores everything checked as all", () => {
    expect(mediaTypesToSave([...ACCOUNT_MEDIA_TYPES])).toBeNull();
    expect(mediaTypesToSave(["comics", "books"])).toEqual(["books", "comics"]);
  });
});
