import { describe, expect, it } from "vitest";
import { parseOpf } from "./identify.js";
import { canonicalBookIsbn } from "./isbn.js";

function parseIdentifiers(identifiers: string[]) {
  return parseOpf(`<package><metadata>${identifiers.join("")}</metadata></package>`);
}

describe("OPF ISBN evidence", () => {
  it("keeps genuinely absent ISBN evidence absent", () => {
    const parsed = parseIdentifiers([]);

    expect(parsed.isbn).toBeNull();
    expect(parsed.isbnEvidenceInvalid).toBeUndefined();
  });

  it("ignores unrelated UUID identifiers", () => {
    const parsed = parseIdentifiers([
      "<dc:identifier>uuid:1234-5678-9abc-def0-123456789abc</dc:identifier>",
    ]);

    expect(parsed.isbn).toBeNull();
    expect(parsed.isbnEvidenceInvalid).toBeUndefined();
  });

  it.each([
    {
      label: "a truncated 12-digit urn:isbn declaration",
      identifier: "<dc:identifier>urn:isbn:978044101359</dc:identifier>",
      retained: "978044101359",
    },
    {
      label: "an empty urn:isbn declaration",
      identifier: "<dc:identifier>urn:isbn:</dc:identifier>",
      retained: "",
    },
  ])("marks $label invalid rather than absent", ({ identifier, retained }) => {
    const parsed = parseIdentifiers([identifier]);

    expect(parsed.isbnEvidenceInvalid).toBe(true);
    expect(parsed.isbn).toBe(retained);
  });

  it("marks an invalid ISBN scheme declaration as invalid stated evidence", () => {
    const parsed = parseIdentifiers(['<dc:identifier scheme="ISBN">not-an-isbn</dc:identifier>']);

    expect(parsed.isbnEvidenceInvalid).toBe(true);
    expect(parsed.isbn).toBe("NOTANISBN");
  });

  it("marks multiple distinct valid ISBNs as ambiguous stated evidence", () => {
    const parsed = parseIdentifiers([
      "<dc:identifier>9780441013593</dc:identifier>",
      "<dc:identifier>9780593099322</dc:identifier>",
    ]);

    expect(parsed.isbn).toBe("9780441013593");
    expect(parsed.isbnEvidenceInvalid).toBe(true);
  });

  it("allows an ISBN-10 and its equivalent ISBN-13 together", () => {
    const parsed = parseIdentifiers([
      "<dc:identifier>0441013597</dc:identifier>",
      "<dc:identifier>9780441013593</dc:identifier>",
    ]);

    expect(canonicalBookIsbn(parsed.isbn)).toBe("9780441013593");
    expect(parsed.isbnEvidenceInvalid).toBeUndefined();
  });

  it("normalizes formatting from a valid ISBN before canonical comparison", () => {
    const parsed = parseIdentifiers(["<dc:identifier>urn:isbn:978-0-441-01359-3</dc:identifier>"]);

    expect(parsed.isbn).toBe("9780441013593");
    expect(parsed.isbnEvidenceInvalid).toBeUndefined();
  });

  it("does not silently strip letters embedded in an explicit ISBN", () => {
    const parsed = parseIdentifiers([
      '<dc:identifier scheme="ISBN">9780A441013593</dc:identifier>',
    ]);

    expect(parsed.isbn).toBe("9780A441013593");
    expect(parsed.isbnEvidenceInvalid).toBe(true);
  });
});
