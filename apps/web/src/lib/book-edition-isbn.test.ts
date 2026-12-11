import { describe, expect, it } from "vitest";
import {
  bookEditionIsbnAccess,
  bookEditionIsbnRequest,
  createBookEditionIsbnChange,
  isBookEditionIsbnResponse,
  isCurrentBookEditionIsbnChange,
  resolveBookEditionIsbn,
  validateBookEditionIsbn,
} from "./book-edition-isbn.js";

const workId = "71000000-0000-4000-8000-000000000001";
const editionId = "71000000-0000-4000-8000-000000000010";
const revision = "a".repeat(64);
const isbn = "9780306406157";
const other = "9780765326355";
const edition = { id: editionId, kind: "ebook", isbn };
const work = { identityId: workId, editions: [edition] };
const metadata = {
  workIdentityId: workId,
  editionId,
  kind: "ebook",
  isbn,
  field: { value: isbn, sourceProvider: null, locked: false },
  revision,
};
const access = {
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
const resolve = () => resolveBookEditionIsbn(work, edition, metadata, workId, editionId);

describe("Book Edition ISBN client review", () => {
  it("validates ISBN10/13 with the shared checksum without rewriting formatting", () => {
    for (const value of [isbn, "0-306-40615-2", "0306406152"])
      expect(validateBookEditionIsbn(value)).toEqual({ valid: true, value });
    expect(validateBookEditionIsbn(`  ${isbn}  `)).toEqual({ valid: true, value: isbn });
    expect(validateBookEditionIsbn(null)).toEqual({ valid: true, value: null });
    for (const value of [
      undefined,
      123,
      true,
      [],
      {},
      "",
      " ",
      "9780306406158",
      "ISBN 9780306406157",
      `${isbn}\n`,
      " ".repeat(257) + isbn,
    ])
      expect(validateBookEditionIsbn(value)).toMatchObject({ valid: false });
  });

  it("requires one exact current ebook member and a strict matching response", () => {
    expect(resolve()).toMatchObject({ workId, editionId, isbn, revision });
    const invalid = [
      { ...metadata, editionId: workId },
      { ...metadata, workIdentityId: editionId },
      { ...metadata, kind: "audiobook" },
      { ...metadata, isbn: other },
      { ...metadata, revision: "short" },
      { ...metadata, extra: true },
      { ...metadata, field: { ...metadata.field, value: other } },
      { ...metadata, field: { ...metadata.field, locked: true } },
      { ...metadata, field: { ...metadata.field, sourceProvider: "manual" } },
      { ...metadata, field: { ...metadata.field, extra: true } },
    ];
    for (const value of invalid)
      expect(resolveBookEditionIsbn(work, edition, value, workId, editionId)).toBeNull();
    expect(
      resolveBookEditionIsbn(
        { ...work, editions: [edition, edition] },
        edition,
        metadata,
        workId,
        editionId
      )
    ).toBeNull();
    expect(
      resolveBookEditionIsbn(work, { ...edition, isbn: other }, metadata, workId, editionId)
    ).toBeNull();
    expect(
      resolveBookEditionIsbn(work, { ...edition, kind: "print-ref" }, metadata, workId, editionId)
    ).toBeNull();
  });

  it("keeps valid stored raw formatting instead of silently normalizing provenance", () => {
    const raw = " 0-306-40615-2 ";
    const current = { ...edition, isbn: raw };
    const stored = { ...metadata, isbn: raw, field: { ...metadata.field, value: raw } };
    const snapshot = resolveBookEditionIsbn(
      { ...work, editions: [current] },
      current,
      stored,
      workId,
      editionId
    );
    expect(snapshot?.isbn).toBe(raw);
    expect(snapshot?.field.value).toBe(raw);
    expect(createBookEditionIsbnChange(snapshot!, raw)).toBeNull();
    expect(createBookEditionIsbnChange(snapshot!, ` ${other} `)?.changes.isbn).toBe(other);
  });

  it("requires fresh administrator, Observe and detail evidence", () => {
    expect(bookEditionIsbnAccess(access)).toEqual({ allowed: true });
    for (const override of [
      { sessionReady: false },
      { isAdmin: false },
      { observeReady: false },
      { observe: undefined },
      { observe: true },
      { detailReady: false },
      { expectedEditionId: workId },
      { edition: { ...edition, kind: "audiobook" } },
    ])
      expect(bookEditionIsbnAccess({ ...access, ...override })).toMatchObject({ allowed: false });
  });

  it("captures exact raw ISBN, field authority and field CAS without leaking its review witness", () => {
    const snapshot = resolve()!;
    const change = createBookEditionIsbnChange(snapshot, other)!;
    expect(change).toMatchObject({
      workId,
      editionId,
      expectedRevision: revision,
      reviewed: snapshot,
      changes: { isbn: other },
    });
    expect(bookEditionIsbnRequest(change)).toEqual({
      expectedRevision: revision,
      changes: { isbn: other },
    });
    expect(createBookEditionIsbnChange(snapshot, isbn)).toBeNull();
    expect(createBookEditionIsbnChange(snapshot, "bad")).toBeNull();
    expect(bookEditionIsbnRequest(createBookEditionIsbnChange(snapshot, null)!)).toEqual({
      expectedRevision: revision,
      changes: { isbn: null },
    });
  });

  it("invalidates review on exact raw ISBN, membership, evidence or revision drift", () => {
    const change = createBookEditionIsbnChange(resolve()!, other)!;
    expect(isCurrentBookEditionIsbnChange(work, edition, metadata, workId, editionId, change)).toBe(
      true
    );
    for (const value of [
      { ...metadata, revision: "b".repeat(64) },
      { ...metadata, field: { value: isbn, sourceProvider: "manual", locked: true } },
      { ...metadata, isbn: "0-306-40615-2", field: { ...metadata.field, value: "0-306-40615-2" } },
    ])
      expect(isCurrentBookEditionIsbnChange(work, edition, value, workId, editionId, change)).toBe(
        false
      );
    expect(
      isCurrentBookEditionIsbnChange(
        { ...work, editions: [] },
        edition,
        metadata,
        workId,
        editionId,
        change
      )
    ).toBe(false);
  });

  it("accepts only an exact saved ISBN and manual authority acknowledgement", () => {
    const change = createBookEditionIsbnChange(resolve()!, other)!;
    const saved = {
      ...metadata,
      isbn: other,
      revision: "b".repeat(64),
      field: { value: other, sourceProvider: "manual", locked: true },
    };
    expect(isBookEditionIsbnResponse(saved, change)).toBe(true);
    for (const value of [
      metadata,
      { ...saved, editionId: workId },
      { ...saved, isbn },
      { ...saved, extra: true },
      { ...saved, field: { ...saved.field, locked: false } },
    ])
      expect(isBookEditionIsbnResponse(value, change)).toBe(false);
  });
});
