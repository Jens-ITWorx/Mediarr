import { describe, expect, it } from "vitest";
import {
  bookFormatBindingLabel,
  deriveBookFormatSearchIntent,
  type BookEditionLabelSource,
} from "./book-format-binding.js";

const editions: BookEditionLabelSource[] = [
  {
    id: "edition-named",
    editionName: "Northstar Press Illustrated",
    isbn: "978-1-23456-789-0",
    language: "en",
    kind: "ebook",
  },
  {
    id: "edition-isbn",
    editionName: null,
    isbn: "978-1-11111-222-3",
    language: "fr",
    kind: "audiobook",
  },
  {
    id: "edition-fallback",
    editionName: "  ",
    isbn: null,
    language: "de",
    kind: "print-ref",
  },
];

describe("Book format edition binding labels", () => {
  it("labels an unbound target as available for any edition", () => {
    expect(bookFormatBindingLabel(null, editions)).toBe("Any edition");
  });

  it("uses the matched current Work edition name and readable metadata", () => {
    expect(bookFormatBindingLabel("edition-named", editions)).toBe(
      "Northstar Press Illustrated · E-book · English · ISBN 978-1-23456-789-0"
    );
    expect(bookFormatBindingLabel("edition-isbn", editions)).toBe(
      "ISBN 978-1-11111-222-3 · Audiobook · French"
    );
  });

  it("uses a stable positional fallback and never reveals an unmatched edition id", () => {
    expect(bookFormatBindingLabel("edition-fallback", editions)).toBe(
      "Edition 3 · Print reference · German"
    );
    expect(bookFormatBindingLabel("foreign-edition-uuid", editions)).toBe(
      "Edition unavailable for this Work"
    );
    expect(bookFormatBindingLabel("foreign-edition-uuid", editions)).not.toContain(
      "foreign-edition-uuid"
    );
  });
});

describe("Book format search intent", () => {
  it("refuses ambiguous same-format targets instead of choosing the first edition", () => {
    for (const targets of [
      [
        { id: "target-1", format: "epub", editionId: "edition-named" },
        { id: "target-2", format: "epub", editionId: "edition-isbn" },
      ],
      [
        { id: "target-1", format: "epub", editionId: null },
        { id: "target-2", format: "epub", editionId: "edition-named" },
      ],
    ])
      expect(deriveBookFormatSearchIntent("work-1", "epub", targets, editions)).toEqual({
        allowed: false,
        reason: "ambiguous-target",
      });
  });
  it("pins automatic and manual search to a matching current Work edition", () => {
    expect(
      deriveBookFormatSearchIntent(
        "work-1",
        "epub",
        [{ format: "epub", editionId: "edition-named", id: "target-epub" }],
        editions
      )
    ).toEqual({
      allowed: true,
      editionId: "edition-named",
      resourceRef: "book-edition:edition-named",
      targetId: "target-epub",
    });
  });

  it("fails closed when a persisted target has no usable identity", () => {
    expect(
      deriveBookFormatSearchIntent(
        "work-1",
        "epub",
        [{ format: "epub", editionId: "edition-named", id: "" }],
        editions
      )
    ).toEqual({ allowed: false, reason: "target-unavailable" });
  });

  it("uses the Work for unbound or undesired formats", () => {
    expect(
      deriveBookFormatSearchIntent(
        "work-1",
        "epub",
        [{ format: "epub", editionId: null, id: "target-epub" }],
        editions
      )
    ).toEqual({
      allowed: true,
      editionId: null,
      resourceRef: "book-work:work-1",
      targetId: "target-epub",
    });
    expect(deriveBookFormatSearchIntent("work-1", "pdf", [], editions)).toEqual({
      allowed: true,
      editionId: null,
      resourceRef: "book-work:work-1",
    });
  });

  it("fails closed on a binding absent from the current Work without returning its id", () => {
    const intent = deriveBookFormatSearchIntent(
      "work-1",
      "pdf",
      [{ id: "target-pdf", format: "pdf", editionId: "foreign-edition-uuid" }],
      editions
    );

    expect(intent).toEqual({ allowed: false, reason: "edition-unavailable" });
    expect(JSON.stringify(intent)).not.toContain("foreign-edition-uuid");
  });
});
