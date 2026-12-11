import { describe, expect, it } from "vitest";
import {
  bookEditionNameRequest,
  bookEditionNameAccess,
  createBookEditionNameChange,
  isBookEditionNameResponse,
  isCurrentBookEditionNameChange,
  resolveBookEditionName,
  validateBookEditionName,
  type BookEditionNameAccessInput,
  type BookEditionNameChange,
} from "./book-edition-name.js";

const workId = "70000000-0000-4000-8000-000000000001";
const editionId = "70000000-0000-4000-8000-000000000010";
const sha = "a".repeat(64);
const edition = { id: editionId, kind: "ebook", editionName: "Provider title" };
const work = { identityId: workId, editions: [edition] };
const metadata = {
  workIdentityId: workId,
  editionId,
  kind: "ebook",
  editionName: "Provider title",
  field: { value: "Provider title", sourceProvider: null, locked: false },
  revision: sha,
};
const allowedInput: BookEditionNameAccessInput = {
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

describe("Book Edition name editing", () => {
  it("accepts the server's actual revision response field", () => {
    expect(resolveBookEditionName(work, edition, metadata, workId, editionId)).not.toBeNull();
    expect(
      resolveBookEditionName(
        work,
        edition,
        { ...metadata, revision64sha: sha, revision: undefined },
        workId,
        editionId
      )
    ).toBeNull();
  });

  it("resolves only a current, matching ebook detail and metadata snapshot", () => {
    expect(resolveBookEditionName(work, edition, metadata, workId, editionId)).toEqual({
      workId,
      editionId,
      editionName: "Provider title",
      field: { value: "Provider title", sourceProvider: null, locked: false },
      revision: sha,
    });
    expect(
      resolveBookEditionName(
        work,
        edition,
        { ...metadata, editionName: "Different snapshot" },
        workId,
        editionId
      )
    ).toBeNull();
  });

  it("rejects stale detached Editions, duplicate memberships, bad identities, and unknown kinds", () => {
    const detached = { ...edition, editionName: "Old detached title" };
    expect(resolveBookEditionName(work, detached, metadata, workId, editionId)).toBeNull();
    expect(
      resolveBookEditionName(
        { ...work, editions: [edition, { ...edition }] },
        edition,
        metadata,
        workId,
        editionId
      )
    ).toBeNull();
    expect(
      resolveBookEditionName(
        work,
        edition,
        metadata,
        "70000000-0000-4000-8000-000000000002",
        editionId
      )
    ).toBeNull();
    expect(
      resolveBookEditionName(
        work,
        edition,
        metadata,
        workId,
        "70000000-0000-4000-8000-000000000099"
      )
    ).toBeNull();
    for (const kind of ["audiobook", "print-ref", "future-kind", null]) {
      const wrongEdition = { ...edition, kind };
      const wrongWork = { ...work, editions: [wrongEdition] };
      expect(
        resolveBookEditionName(wrongWork, wrongEdition, { ...metadata, kind }, workId, editionId)
      ).toBeNull();
    }
    expect(
      resolveBookEditionName(
        { ...work, identityId: editionId },
        edition,
        metadata,
        workId,
        editionId
      )
    ).toBeNull();
    expect(
      resolveBookEditionName(
        work,
        edition,
        { ...metadata, workIdentityId: editionId },
        workId,
        editionId
      )
    ).toBeNull();
  });

  it("closes on malformed snapshots, revisions, fields, or disagreements with current detail", () => {
    const invalid = [
      { ...metadata, revision: "short" },
      { ...metadata, editionId: workId },
      { ...metadata, kind: "unknown" },
      { ...metadata, editionName: "  " },
      { ...metadata, editionName: " Provider title " },
      {
        ...metadata,
        field: { value: "Different value", sourceProvider: null, locked: false },
      },
      {
        ...metadata,
        field: { value: "Provider title", sourceProvider: "manual", locked: false },
      },
      {
        ...metadata,
        field: { value: "Provider title", sourceProvider: null, locked: true },
      },
      { ...metadata, field: { value: "bad\u0085value", sourceProvider: null, locked: false } },
      { ...metadata, field: { value: " Provider title ", sourceProvider: null, locked: false } },
      { ...metadata, field: { value: "value", sourceProvider: "provider", locked: false } },
      { ...metadata, field: { value: null, sourceProvider: null, locked: "false" } },
      { ...metadata, extra: true },
      { ...metadata, field: { ...metadata.field, extra: true } },
    ];
    for (const value of invalid) {
      expect(resolveBookEditionName(work, edition, value, workId, editionId)).toBeNull();
    }
    expect(
      resolveBookEditionName(
        work,
        { ...edition, editionName: "Updated elsewhere" },
        metadata,
        workId,
        editionId
      )
    ).toBeNull();
  });

  it("allows writes only for a current admin session with a known non-Observe ebook detail", () => {
    expect(bookEditionNameAccess(allowedInput)).toEqual({ allowed: true });
    const refusals: [Partial<BookEditionNameAccessInput>, string][] = [
      [{ sessionReady: false }, "session-unknown"],
      [{ isAdmin: false }, "admin-required"],
      [{ observeReady: false }, "observe-unknown"],
      [{ observe: undefined }, "observe-unknown"],
      [{ observe: true }, "observe-active"],
      [{ detailReady: false }, "detail-unknown"],
      [{ expectedWorkId: editionId }, "edition-unknown"],
      [{ work: { ...work, editions: [] } }, "edition-unknown"],
      [{ edition: { ...edition, kind: "audiobook" } }, "edition-unknown"],
      [{ edition: { ...edition, kind: "unknown" } }, "edition-unknown"],
    ];
    for (const [override, reason] of refusals) {
      expect(bookEditionNameAccess({ ...allowedInput, ...override })).toEqual({
        allowed: false,
        reason,
      });
    }
  });

  it("trims valid names and rejects blank, non-string, overlong, or C0/C1 text", () => {
    expect(validateBookEditionName("  Revised Edition  ")).toEqual({
      valid: true,
      value: "Revised Edition",
    });
    expect(validateBookEditionName(null)).toEqual({ valid: true, value: null });
    expect(validateBookEditionName("   ")).toMatchObject({ valid: false, reason: "blank" });
    expect(validateBookEditionName(12)).toMatchObject({ valid: false, reason: "type" });
    expect(validateBookEditionName("x".repeat(301))).toMatchObject({
      valid: false,
      reason: "too-long",
    });
    expect(validateBookEditionName(` ${"x".repeat(300)}`)).toMatchObject({
      valid: false,
      reason: "too-long",
    });
    for (const control of ["\u0000", "\u001f", "\u007f", "\u0085", "\u009f"]) {
      expect(validateBookEditionName(`Book${control}Name`)).toMatchObject({
        valid: false,
        reason: "control",
      });
    }
  });

  it("creates a minimal explicit change and rejects no-ops or invalid drafts", () => {
    const snapshot = resolveBookEditionName(work, edition, metadata, workId, editionId)!;
    expect(createBookEditionNameChange(snapshot, "  Revised Edition ")).toEqual({
      workId,
      editionId,
      expectedRevision: sha,
      reviewed: snapshot,
      changes: { editionName: "Revised Edition" },
    });
    expect(createBookEditionNameChange(snapshot, null)).toEqual({
      workId,
      editionId,
      expectedRevision: sha,
      reviewed: snapshot,
      changes: { editionName: null },
    });
    expect(createBookEditionNameChange(snapshot, " Provider title ")).toBeNull();
    expect(createBookEditionNameChange(snapshot, " ")).toBeNull();
    expect(bookEditionNameRequest(createBookEditionNameChange(snapshot, "New title")!)).toEqual({
      expectedRevision: sha,
      changes: { editionName: "New title" },
    });
  });

  it("rechecks exact reviewed identity, projection, provenance, and revision before writing", () => {
    const snapshot = resolveBookEditionName(work, edition, metadata, workId, editionId)!;
    const change = createBookEditionNameChange(snapshot, "Reviewed name")!;
    expect(isCurrentBookEditionNameChange(work, edition, metadata, workId, editionId, change)).toBe(
      true
    );
    expect(
      isCurrentBookEditionNameChange(
        work,
        edition,
        { ...metadata, revision: "b".repeat(64) },
        workId,
        editionId,
        change
      )
    ).toBe(false);
    expect(
      isCurrentBookEditionNameChange(
        { ...work, editions: [{ ...edition, editionName: "Changed elsewhere" }] },
        { ...edition, editionName: "Changed elsewhere" },
        { ...metadata, editionName: "Changed elsewhere" },
        workId,
        editionId,
        change
      )
    ).toBe(false);
    expect(isCurrentBookEditionNameChange(work, edition, metadata, workId, editionId, null)).toBe(
      false
    );
    const incoherentReview = {
      ...change,
      reviewed: {
        ...change.reviewed,
        field: { value: "Different value", sourceProvider: null, locked: false },
      },
    } as BookEditionNameChange;
    expect(
      isCurrentBookEditionNameChange(work, edition, metadata, workId, editionId, incoherentReview)
    ).toBe(false);
  });

  it("accepts only a changed exact manual, locked acknowledgement with a new revision", () => {
    const snapshot = resolveBookEditionName(work, edition, metadata, workId, editionId)!;
    const change = createBookEditionNameChange(snapshot, "Reviewed name")!;
    const accepted = {
      workIdentityId: workId,
      editionId,
      kind: "ebook",
      editionName: "Reviewed name",
      field: { value: "Reviewed name", sourceProvider: "manual", locked: true },
      revision: "b".repeat(64),
    };
    expect(isBookEditionNameResponse(accepted, change)).toBe(true);
    const clearChange = createBookEditionNameChange(snapshot, null)!;
    expect(
      isBookEditionNameResponse(
        {
          workIdentityId: workId,
          editionId,
          kind: "ebook",
          editionName: null,
          field: { value: null, sourceProvider: "manual", locked: true },
          revision: "c".repeat(64),
        },
        clearChange
      )
    ).toBe(true);
    expect(isBookEditionNameResponse({ ...accepted, editionName: "Mismatch" }, change)).toBe(false);
    expect(
      isBookEditionNameResponse(
        { ...accepted, field: { ...accepted.field, locked: false } },
        change
      )
    ).toBe(false);
    expect(isBookEditionNameResponse({ ...accepted, revision: sha }, change)).toBe(false);
    expect(isBookEditionNameResponse({ ...accepted, extra: true }, change)).toBe(false);
    expect(
      isBookEditionNameResponse({ ...accepted, field: { ...accepted.field, extra: true } }, change)
    ).toBe(false);
  });
});
