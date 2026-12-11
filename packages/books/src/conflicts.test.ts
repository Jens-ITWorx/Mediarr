import { describe, expect, it } from "vitest";
import { bookConflictFingerprint, detectBookConflicts } from "./conflicts.js";
import type { BookTruth } from "./identify.js";

/**
 * Books conflict taxonomy (§5). The point is that each failure NAMES itself and carries its remedy —
 * "import failed" hides problems whose fixes are completely different from one another.
 */

const truth = (over: Partial<BookTruth> = {}): BookTruth => ({
  path: "/in/book.epub",
  format: "epub",
  sizeBytes: 100,
  extensionMismatch: false,
  title: null,
  authors: [],
  language: null,
  publisher: null,
  publishedYear: null,
  isbn: null,
  series: null,
  seriesPosition: null,
  warning: null,
  ...over,
});

const codes = (c: ReturnType<typeof detectBookConflicts>) => c.map((x) => x.code);

describe("container problems", () => {
  it("reports WRONG_FORMAT when the real format is not the intended one", () => {
    const c = detectBookConflicts({ truth: truth({ format: "pdf" }), intendedFormat: "epub" });
    expect(codes(c)).toContain("WRONG_FORMAT");
    expect(c[0]!.blocking).toBe(true);
    expect(c[0]!.evidence.join(" ")).toMatch(/magic bytes/);
  });

  it("notes an extension/content disagreement as extra evidence", () => {
    const c = detectBookConflicts({
      truth: truth({ format: "pdf", extensionMismatch: true }),
      intendedFormat: "epub",
    });
    expect(c[0]!.evidence.join(" ")).toMatch(/extension disagrees/);
  });

  it("reports CORRUPT_EPUB for an unreadable package document", () => {
    const c = detectBookConflicts({
      truth: truth({ warning: "EPUB has no readable OPF package document" }),
    });
    expect(codes(c)).toContain("CORRUPT_EPUB");
  });

  it("reports INVALID_PDF for an unidentifiable file named .pdf", () => {
    const c = detectBookConflicts({ truth: truth({ format: "unknown", path: "/in/book.pdf" }) });
    expect(codes(c)).toContain("INVALID_PDF");
  });

  it("says nothing when the format matches what was wanted", () => {
    expect(detectBookConflicts({ truth: truth(), intendedFormat: "epub" })).toEqual([]);
  });
});

describe("identity problems", () => {
  it("reports ISBN_CONFLICT and explains that an ISBN identifies an EDITION", () => {
    const c = detectBookConflicts({
      truth: truth({ isbn: "9780441013593" }),
      targetIsbn: "978-0-593-09932-2",
    });
    expect(codes(c)).toContain("ISBN_CONFLICT");
    expect(c[0]!.remediation).toMatch(/EDITION/i);
  });

  it("accepts a matching ISBN even when formatted differently", () => {
    expect(
      detectBookConflicts({
        truth: truth({ isbn: "9780441013593" }),
        targetIsbn: "978-0-441-01359-3",
      })
    ).toEqual([]);
  });

  it("accepts equivalent valid ISBN10 and ISBN13 Edition evidence", () => {
    expect(
      detectBookConflicts({ truth: truth({ isbn: "0441013597" }), targetIsbn: "9780441013593" })
    ).toEqual([]);
    expect(
      detectBookConflicts({ truth: truth({ isbn: "9780441013593" }), targetIsbn: "0-441-01359-7" })
    ).toEqual([]);
  });

  it("names malformed stated pinned ISBN evidence instead of silently treating it as absent", () => {
    for (const input of [
      { truth: truth({ isbn: "9780441013594" }), targetIsbn: "9780441013593" },
      { truth: truth({ isbn: "9780441013593" }), targetIsbn: "9780441013594" },
      { truth: truth(), targetIsbn: "not-an-isbn" },
    ]) {
      const result = detectBookConflicts(input);
      expect(codes(result)).toContain("ISBN_INVALID");
      expect(result.find((c) => c.code === "ISBN_INVALID")?.blocking).toBe(true);
    }
  });

  it("reports EDITION_AMBIGUOUS when several editions could receive the file", () => {
    const c = detectBookConflicts({
      truth: truth(),
      candidateEditions: [
        { id: "a", isbn: null, editionName: "Standard" },
        { id: "b", isbn: null, editionName: "Illustrated" },
      ],
    });
    expect(codes(c)).toContain("EDITION_AMBIGUOUS");
    expect(c[0]!.evidence).toEqual(expect.arrayContaining(["Standard", "Illustrated"]));
  });

  it("does NOT call it ambiguous when the target edition is pinned by ISBN", () => {
    const c = detectBookConflicts({
      truth: truth({ isbn: "9780441013593" }),
      targetIsbn: "9780441013593",
      candidateEditions: [
        { id: "a", isbn: "9780441013593", editionName: "Standard" },
        { id: "b", isbn: null, editionName: "Illustrated" },
      ],
    });
    expect(codes(c)).not.toContain("EDITION_AMBIGUOUS");
  });

  it("reports WORK_AMBIGUOUS when the evidence matches several works", () => {
    const c = detectBookConflicts({
      truth: truth(),
      candidateWorks: [
        { id: "1", title: "Dune" },
        { id: "2", title: "Dune Messiah" },
      ],
    });
    expect(codes(c)).toContain("WORK_AMBIGUOUS");
  });
});

describe("already satisfied", () => {
  it("reports DUPLICATE_FORMAT rather than leaving the slot ambiguous", () => {
    const c = detectBookConflicts({ truth: truth({ format: "epub" }), existingFormats: ["EPUB"] });
    expect(codes(c)).toContain("DUPLICATE_FORMAT");
    expect(c[0]!.blocking).toBe(true);
  });

  it("allows a different format alongside an existing one", () => {
    expect(
      detectBookConflicts({ truth: truth({ format: "pdf" }), existingFormats: ["epub"] })
    ).toEqual([]);
  });
});

describe("metadata disagreement is surfaced but never blocks a correct file", () => {
  it("reports METADATA_CONFLICT as NON-blocking with both values", () => {
    const c = detectBookConflicts({
      truth: truth(),
      metadata: [
        {
          field: "title",
          value: "Provider Title",
          source: "provider",
          origin: "openlibrary",
          confidence: 0.9,
          alternatives: [{ value: "File Title", source: "file", origin: "epub-opf" }],
          conflicted: true,
        },
      ],
    });
    expect(codes(c)).toEqual(["METADATA_CONFLICT"]);
    expect(c[0]!.blocking).toBe(false);
    expect(c[0]!.evidence[0]).toMatch(/Provider Title.*File Title/);
  });
});

describe("attention fingerprints", () => {
  it("is stable so repeats dedupe into ONE incident rather than many", () => {
    expect(bookConflictFingerprint("book-work:1", "WRONG_FORMAT")).toBe(
      bookConflictFingerprint("book-work:1", "WRONG_FORMAT")
    );
    expect(bookConflictFingerprint("book-work:1", "WRONG_FORMAT")).not.toBe(
      bookConflictFingerprint("book-work:2", "WRONG_FORMAT")
    );
  });
});
