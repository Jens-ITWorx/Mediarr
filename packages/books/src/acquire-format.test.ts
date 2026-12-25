import { describe, expect, it } from "vitest";
import { parseRelease, type DecisionTarget } from "@mediarr/release-engine";
import { bookFormatMatcher, type DesiredFormat } from "./acquire.js";

const target: DecisionTarget = { resourceRef: "book-work:fixture", domain: "book", title: "Test Book" };
function match(raw: string, desiredFormat: DesiredFormat) {
  return bookFormatMatcher({ title: target.title, author: "Test Author", desiredFormat })
    .matchIdentity(parseRelease(raw), raw, target);
}

describe("Book release filename format evidence", () => {
  it.each(["epub", "pdf", "mobi", "azw3"] as const)("retains a trailing .%s claim outside the title", (format) => {
    const raw = "Test Author - Test Book." + format.toUpperCase();
    expect(match(raw, format)).toMatchObject({
      ok: true,
      evidence: { parsedTitle: "Test Book", releaseFormats: [format], formatVerified: true },
    });
    expect(match(raw, format === "epub" ? "pdf" : "epub").ok).toBe(false);
  });

  it("keeps all advertised formats when the final format is a suffix", () => {
    expect(match("Test Book - Test Author [EPUB].pdf", "pdf")).toMatchObject({
      ok: true,
      evidence: { parsedAuthor: "Test Author", releaseFormats: ["epub", "pdf"] },
    });
  });

  it("leaves an archive with no book format claim unverified until import", () => {
    expect(match("Test Author - Test Book.zip", "epub")).toMatchObject({
      ok: true,
      evidence: { releaseFormats: [], formatVerified: false },
    });
  });
});
