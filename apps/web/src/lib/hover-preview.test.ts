import { describe, expect, it } from "vitest";
import { hoverPreview, hoverPreviewHasContent } from "./hover-preview.js";

describe("FS012 poster hover preview", () => {
  it("takes the localized summary, at most four genres and the default edition's present file", () => {
    const preview = hoverPreview(
      {
        overview: "English text",
        overviewNl: "Nederlandse tekst",
        facts: { genres: ["Drama", "", "Sci-Fi", "Adventure", "War", "Extra"] },
        editions: [
          { isDefault: false, files: [{ import_quality: "Bluray-1080p", size_bytes: 10 }] },
          {
            isDefault: true,
            files: [
              { import_quality: "WEB-2160p", size_bytes: 99, missing_since: "2026-01-01T00:00:00.000Z" },
              { import_quality: " Remux-2160p ", size_bytes: 5_000 },
            ],
          },
        ],
      },
      "nl"
    );
    expect(preview).toEqual({
      summary: "Nederlandse tekst",
      genres: ["Drama", "Sci-Fi", "Adventure", "War"],
      file: { quality: "Remux-2160p", sizeBytes: 5_000 },
    });
  });

  it("shortens a long summary and says nothing it does not know", () => {
    const preview = hoverPreview({ overview: "x".repeat(400), editions: [{ isDefault: true, files: [{ size_bytes: 0 }] }] }, "en");
    expect(preview.summary).toHaveLength(280);
    expect(preview.summary!.endsWith("…")).toBe(true);
    expect(preview.file).toEqual({ quality: null, sizeBytes: null });
    const empty = hoverPreview({}, "en");
    expect(empty).toEqual({ summary: null, genres: [], file: null });
    expect(hoverPreviewHasContent(empty)).toBe(false);
  });
});
