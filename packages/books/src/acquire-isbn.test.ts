import { describe, expect, it } from "vitest";
import { parseRelease, type DecisionTarget } from "@mediarr/release-engine";
import { bookFormatMatcher } from "./acquire.js";

const target: DecisionTarget = {
  resourceRef: "book-edition:synthetic",
  domain: "book",
  title: "Dune",
};
function match(wanted: string | null, release: string) {
  return bookFormatMatcher({
    title: "Dune",
    author: "Frank Herbert",
    desiredFormat: "epub",
    isbn: wanted,
  }).matchIdentity(parseRelease(release), release, target);
}

describe("ISBN evidence in Book acquisition", () => {
  it.each(["ISBN-13: 9780441013593", "ISBN13 9780441013593", "ISBN-10: 0441013597"])(
    "accepts the valid labelled declaration %s",
    (declaration) => {
      expect(match("9780441013593", `Frank Herbert - Dune [EPUB ${declaration}]`)).toMatchObject({
        ok: true,
        evidence: { isbnMatch: true },
      });
    }
  );
  it.each([
    ["0441013597", "9780441013593"],
    ["9780441013593", "0441013597"],
  ])("accepts equivalent valid wanted %s and release %s", (wanted, release) => {
    expect(match(wanted, `Frank Herbert - Dune [EPUB ISBN ${release}]`)).toMatchObject({
      ok: true,
      evidence: { isbnMatch: true },
    });
  });
  it.each([
    ["9780441013594", "9780441013594"],
    ["9780441013593", "9780441013594"],
    ["9780441013593", "9780441013593-9"],
    ["9780441013593", "9780441013593-9999"],
    ["9780441013593", "9780441013593-A"],
  ])("refuses invalid stated wanted %s or release %s evidence", (wanted, release) => {
    expect(match(wanted, `Frank Herbert - Dune [EPUB ISBN ${release}]`).ok).toBe(false);
  });
  it("still refuses a different valid Edition ISBN", () => {
    expect(match("9780441013593", "Frank Herbert - Dune [EPUB ISBN 9780593099322]").ok).toBe(false);
  });
  it("keeps title, author and format guards after equivalent ISBN evidence", () => {
    for (const release of [
      "Frank Herbert - Foundation [EPUB ISBN 0441013597]",
      "Isaac Asimov - Dune [EPUB ISBN 0441013597]",
      "Frank Herbert - Dune [PDF ISBN 0441013597]",
    ])
      expect(match("9780441013593", release).ok).toBe(false);
  });
  it("records unverified absent ISBN without inventing a match", () => {
    const result = match("9780441013593", "Frank Herbert - Dune [EPUB]");
    expect(result.ok).toBe(true);
    expect(result.evidence?.isbnMatch).toBeUndefined();
  });
});
