import { describe, expect, it } from "vitest";
import {
  bookEditionLanguageAccess,
  bookEditionLanguageRequest,
  createBookEditionLanguageChange,
  isBookEditionLanguageResponse,
  isCurrentBookEditionLanguageChange,
  resolveBookEditionLanguage,
  validateBookEditionLanguage,
  type BookEditionLanguageAccessInput,
} from "./book-edition-language.js";

const workId = "71000000-0000-4000-8000-000000000001";
const editionId = "71000000-0000-4000-8000-000000000010";
const revision = "a".repeat(64);
const edition = { id: editionId, kind: "ebook", language: "en" };
const work = { identityId: workId, editions: [edition] };
const metadata = {
  workIdentityId: workId,
  editionId,
  kind: "ebook",
  language: "en",
  field: { value: "en", sourceProvider: null, locked: false },
  revision,
};
const allowedInput: BookEditionLanguageAccessInput = {
  sessionReady: true,
  isAdmin: true,
  observeReady: true,
  observe: false,
  detailReady: true,
  expectedWorkId: workId,
  expectedEditionId: editionId,
  work,
  edition,
};

describe("Book ebook Edition language editing", () => {
  it("accepts the strict language metadata response shape and current Work projection", () => {
    expect(resolveBookEditionLanguage(work, edition, metadata, workId, editionId)).toEqual({
      workId,
      editionId,
      language: "en",
      field: { value: "en", sourceProvider: null, locked: false },
      revision,
    });
    expect(
      resolveBookEditionLanguage(
        work,
        edition,
        { ...metadata, obsoleteRevision: revision },
        workId,
        editionId
      )
    ).toBeNull();
  });

  it("rejects a stale detached Edition, duplicate membership, and projection disagreements", () => {
    expect(
      resolveBookEditionLanguage(
        work,
        { ...edition, language: "nl-BE" },
        metadata,
        workId,
        editionId
      )
    ).toBeNull();
    expect(
      resolveBookEditionLanguage(
        { ...work, editions: [edition, { ...edition }] },
        edition,
        metadata,
        workId,
        editionId
      )
    ).toBeNull();
    expect(
      resolveBookEditionLanguage(
        { ...work, editions: [{ ...edition, language: "nl-BE" }] },
        edition,
        metadata,
        workId,
        editionId
      )
    ).toBeNull();
    expect(
      resolveBookEditionLanguage(
        work,
        edition,
        { ...metadata, language: "nl-BE" },
        workId,
        editionId
      )
    ).toBeNull();
  });

  it("closes on malformed identities, kinds, revisions, values, fields, and extra keys", () => {
    const invalid = [
      { ...metadata, workIdentityId: editionId },
      { ...metadata, editionId: workId },
      { ...metadata, kind: "audiobook" },
      { ...metadata, revision: "short" },
      { ...metadata, language: "English" },
      { ...metadata, field: { ...metadata.field, value: "eng" } },
      { ...metadata, field: { ...metadata.field, sourceProvider: "provider" } },
      { ...metadata, field: { ...metadata.field, sourceProvider: "manual", locked: false } },
      { ...metadata, field: { ...metadata.field, sourceProvider: null, locked: true } },
      { ...metadata, extra: true },
      { ...metadata, field: { ...metadata.field, extra: true } },
    ];
    for (const value of invalid) {
      expect(resolveBookEditionLanguage(work, edition, value, workId, editionId)).toBeNull();
    }
  });

  it("allows only current ebook edits with known administrator and Observe state", () => {
    expect(bookEditionLanguageAccess(allowedInput)).toEqual({ allowed: true });
    const refusals: [Partial<BookEditionLanguageAccessInput>, string][] = [
      [{ sessionReady: false }, "session-unknown"],
      [{ isAdmin: false }, "admin-required"],
      [{ observeReady: false }, "observe-unknown"],
      [{ observe: undefined }, "observe-unknown"],
      [{ observe: true }, "observe-active"],
      [{ detailReady: false }, "detail-unknown"],
      [{ expectedEditionId: "71000000-0000-4000-8000-000000000099" }, "edition-unknown"],
      [{ edition: { ...edition, kind: "audiobook" } }, "edition-unknown"],
    ];
    for (const [override, reason] of refusals) {
      expect(bookEditionLanguageAccess({ ...allowedInput, ...override })).toEqual({
        allowed: false,
        reason,
      });
    }
  });

  it("accepts the requested language grammar, trims without changing case, and rejects blanks", () => {
    for (const tag of ["en", "eng", "nl-BE", "zh-Hant-TW", "de-1996"] as const) {
      expect(validateBookEditionLanguage(tag)).toEqual({ valid: true, value: tag });
    }
    expect(validateBookEditionLanguage("  nL-bE  ")).toEqual({ valid: true, value: "nL-bE" });
    expect(validateBookEditionLanguage(" eng-1234567-1234567-1234567-1234567 ")).toEqual({
      valid: true,
      value: "eng-1234567-1234567-1234567-1234567",
    });
    expect(validateBookEditionLanguage(" eng-12345678-12345678-1234567-123456 ")).toMatchObject({
      valid: false,
      reason: "too-long",
    });
    expect(validateBookEditionLanguage(null)).toEqual({ valid: true, value: null });
    for (const invalid of [
      "",
      "   ",
      "e",
      "engl",
      "en_US",
      "en--US",
      "en-abcdefghi",
      "123",
      "x".repeat(36),
      3,
    ]) {
      expect(validateBookEditionLanguage(invalid)).toMatchObject({ valid: false });
    }
    for (const control of ["\u0000", "\u001f", "\u007f", "\u0085", "\u009f"]) {
      expect(validateBookEditionLanguage(`en${control}US`)).toMatchObject({
        valid: false,
        reason: "control",
      });
    }
  });

  it("creates an explicit minimal change and does not interpret blank as clear", () => {
    const snapshot = resolveBookEditionLanguage(work, edition, metadata, workId, editionId)!;
    expect(createBookEditionLanguageChange(snapshot, "  nl-BE ")).toMatchObject({
      workId,
      editionId,
      expectedRevision: revision,
      changes: { language: "nl-BE" },
    });
    expect(createBookEditionLanguageChange(snapshot, null)?.changes).toEqual({ language: null });
    expect(createBookEditionLanguageChange(snapshot, " ")).toBeNull();
    expect(createBookEditionLanguageChange(snapshot, "en")).toBeNull();
    expect(bookEditionLanguageRequest(createBookEditionLanguageChange(snapshot, "eng")!)).toEqual({
      expectedRevision: revision,
      changes: { language: "eng" },
    });
  });

  it("rechecks the exact reviewed metadata and accepts only manual locked acknowledgements", () => {
    const snapshot = resolveBookEditionLanguage(work, edition, metadata, workId, editionId)!;
    const change = createBookEditionLanguageChange(snapshot, "nl-BE")!;
    expect(
      isCurrentBookEditionLanguageChange(work, edition, metadata, workId, editionId, change)
    ).toBe(true);
    expect(
      isCurrentBookEditionLanguageChange(
        work,
        edition,
        { ...metadata, revision: "b".repeat(64) },
        workId,
        editionId,
        change
      )
    ).toBe(false);
    const accepted = {
      workIdentityId: workId,
      editionId,
      kind: "ebook",
      language: "nl-BE",
      field: { value: "nl-BE", sourceProvider: "manual", locked: true },
      revision: "b".repeat(64),
    };
    expect(isBookEditionLanguageResponse(accepted, change)).toBe(true);
    const clearChange = createBookEditionLanguageChange(snapshot, null)!;
    expect(
      isBookEditionLanguageResponse(
        {
          workIdentityId: workId,
          editionId,
          kind: "ebook",
          language: null,
          field: { value: null, sourceProvider: "manual", locked: true },
          revision: "c".repeat(64),
        },
        clearChange
      )
    ).toBe(true);
    expect(
      isBookEditionLanguageResponse(
        {
          ...accepted,
          language: null,
          field: { value: null, sourceProvider: "manual", locked: true },
        },
        change
      )
    ).toBe(false);
    expect(
      isBookEditionLanguageResponse(
        { ...accepted, field: { ...accepted.field, locked: false } },
        change
      )
    ).toBe(false);
    expect(isBookEditionLanguageResponse({ ...accepted, revision }, change)).toBe(false);
    expect(isBookEditionLanguageResponse({ ...accepted, extra: true }, change)).toBe(false);
  });
});
