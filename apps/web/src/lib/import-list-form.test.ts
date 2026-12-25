import { describe, expect, it } from "vitest";
import { EMPTY_IMPORT_LIST_FORM, importListRequest } from "./import-list-form.js";

const form = { ...EMPTY_IMPORT_LIST_FORM, name: "Kids", url: " https://example.com/kids.json " };

describe("import list request", () => {
  it("sends the default folder and profile as empty and starts a new list paused", () => {
    expect(importListRequest(form, false)).toMatchObject({
      name: "Kids",
      url: "https://example.com/kids.json",
      targetRoot: null,
      qualityProfileId: null,
      filters: { minYear: null, maxYear: null },
      enabled: false,
    });
  });

  it("sends the chosen folder and profile and leaves an edited list's schedule alone", () => {
    const request = importListRequest(
      { ...form, targetRoot: "folder-1", qualityProfileId: "profile-1", minYear: "2020" },
      true
    );
    expect(request).toMatchObject({
      targetRoot: "folder-1",
      qualityProfileId: "profile-1",
      filters: { minYear: 2020 },
    });
    expect(request).not.toHaveProperty("enabled");
  });

  it("never sends a folder for books, which have only one", () => {
    const books = { ...form, domain: "book", targetRoot: "folder-1", qualityProfileId: "profile-1" };
    expect(importListRequest(books, false)).toMatchObject({
      targetRoot: null,
      qualityProfileId: "profile-1",
    });
  });
});
