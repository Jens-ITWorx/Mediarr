import { describe, expect, it } from "vitest";
import {
  bookAuthorMetadataRefreshTargets,
  bookAuthorMetadataAccess,
  buildBookAuthorMetadataRequest,
  createBookAuthorMetadataDraft,
  isBookAuthorMetadataSnapshot,
  isCurrentBookAuthorMetadataSnapshot,
  isMatchingBookAuthorMetadataAcknowledgment,
  type BookAuthorMetadataSnapshot,
} from "./book-author-metadata.js";

const revision = "a".repeat(64);
const nextRevision = "b".repeat(64);

function resolvedField(field: "name" | "sortName", value: string, locked = false) {
  return {
    field,
    value,
    sourceProvider: locked ? "manual" : "openlibrary",
    sourceId: locked ? null : `source-${field}`,
    fetchedAt: "2026-10-03T09:00:00.000Z",
    confidence: 0.9,
    locked,
    stale: false,
  };
}

const snapshot: BookAuthorMetadataSnapshot = {
  identityId: "author-1",
  name: "Ursula K. Le Guin",
  sortName: "Le Guin, Ursula K.",
  fields: {
    name: resolvedField("name", "Ursula K. Le Guin"),
    sortName: resolvedField("sortName", "Le Guin, Ursula K."),
  },
  revision,
};

describe("Book Author metadata snapshots", () => {
  it("validates the complete identity and resolved-field snapshot", () => {
    expect(isBookAuthorMetadataSnapshot(snapshot, "author-1")).toBe(true);
    expect(isBookAuthorMetadataSnapshot({ ...snapshot, identityId: "author-2" }, "author-1")).toBe(
      false
    );
    expect(
      isBookAuthorMetadataSnapshot(
        { ...snapshot, fields: { ...snapshot.fields, sortName: null } },
        "author-1"
      )
    ).toBe(true);
    expect(
      isBookAuthorMetadataSnapshot(
        {
          ...snapshot,
          fields: {
            ...snapshot.fields,
            name: { ...snapshot.fields.name!, field: "sortName" },
          },
        },
        "author-1"
      )
    ).toBe(false);
    expect(
      isBookAuthorMetadataSnapshot({ ...snapshot, revision: "not-a-revision" }, "author-1")
    ).toBe(false);
    expect(isBookAuthorMetadataSnapshot({ ...snapshot, stale: true }, "author-1")).toBe(false);
  });

  it("keeps provider evidence separate from canonical Author columns", () => {
    const evidenceSnapshot = {
      ...snapshot,
      fields: {
        ...snapshot.fields,
        name: resolvedField("name", "Provider supplied display text"),
      },
    };
    expect(evidenceSnapshot.name).toBe("Ursula K. Le Guin");
    expect(evidenceSnapshot.fields.name?.value).toBe("Provider supplied display text");
    expect(isBookAuthorMetadataSnapshot(evidenceSnapshot, "author-1")).toBe(true);
  });

  it("seeds editable values without coupling the display and sort names", () => {
    expect(createBookAuthorMetadataDraft(snapshot)).toEqual({
      name: "Ursula K. Le Guin",
      sortName: "Le Guin, Ursula K.",
    });
  });

  it("builds a CAS request containing only the independently changed field", () => {
    expect(
      buildBookAuthorMetadataRequest(snapshot, {
        name: "  Ursula Le Guin  ",
        sortName: snapshot.sortName,
      })
    ).toEqual({ expectedRevision: revision, changes: { name: "Ursula Le Guin" } });
    expect(
      buildBookAuthorMetadataRequest(snapshot, {
        name: snapshot.name,
        sortName: "Le Guin, Ursula",
      })
    ).toEqual({ expectedRevision: revision, changes: { sortName: "Le Guin, Ursula" } });
  });

  it("does not normalize an untouched legacy field while editing the other field", () => {
    const legacySnapshot: BookAuthorMetadataSnapshot = {
      ...snapshot,
      name: "  Ursula K. Le Guin  ",
      fields: { ...snapshot.fields, name: null },
    };
    expect(
      buildBookAuthorMetadataRequest(legacySnapshot, {
        name: legacySnapshot.name,
        sortName: "Le Guin, Ursula",
      })
    ).toEqual({ expectedRevision: revision, changes: { sortName: "Le Guin, Ursula" } });
  });

  it("rejects blank, control-bearing, and overlong changed values without sending a write", () => {
    for (const name of [
      "  ",
      "bad\nname",
      `bad${String.fromCharCode(0x85)}name`,
      "x".repeat(301),
    ]) {
      expect(() =>
        buildBookAuthorMetadataRequest(snapshot, { name, sortName: snapshot.sortName })
      ).toThrow();
    }
    expect(() =>
      buildBookAuthorMetadataRequest(snapshot, { name: snapshot.name, sortName: "\u0000" })
    ).toThrow();
    expect(() =>
      buildBookAuthorMetadataRequest(snapshot, {
        name: snapshot.name,
        sortName: `x${"y".repeat(300)}`,
      })
    ).toThrow();
    expect(
      buildBookAuthorMetadataRequest(snapshot, {
        name: "n".repeat(300),
        sortName: snapshot.sortName,
      }).changes.name
    ).toBe("n".repeat(300));
  });

  it("closes edits when current or changed names contain C1 control characters", () => {
    expect(
      isBookAuthorMetadataSnapshot(
        {
          ...snapshot,
          name: `Author${String.fromCharCode(0x85)}Name`,
          fields: { ...snapshot.fields, name: null },
        },
        "author-1"
      )
    ).toBe(false);
    expect(() =>
      buildBookAuthorMetadataRequest(snapshot, {
        name: `Author${String.fromCharCode(0x85)}Name`,
        sortName: snapshot.sortName,
      })
    ).toThrow();
  });

  it("rejects no-op edits after whitespace normalization", () => {
    expect(() =>
      buildBookAuthorMetadataRequest(snapshot, {
        name: ` ${snapshot.name} `,
        sortName: snapshot.sortName,
      })
    ).toThrow();
  });

  it("treats detached, revised, or identity-swapped snapshots as not current", () => {
    expect(isCurrentBookAuthorMetadataSnapshot(snapshot, snapshot)).toBe(true);
    expect(
      isCurrentBookAuthorMetadataSnapshot(
        {
          ...snapshot,
          fields: {
            ...snapshot.fields,
            name: { ...snapshot.fields.name!, stale: true },
          },
        },
        snapshot
      )
    ).toBe(true);
    expect(
      isCurrentBookAuthorMetadataSnapshot({ ...snapshot, revision: nextRevision }, snapshot)
    ).toBe(false);
    expect(
      isCurrentBookAuthorMetadataSnapshot({ ...snapshot, identityId: "author-2" }, snapshot)
    ).toBe(false);
    expect(isCurrentBookAuthorMetadataSnapshot(null, snapshot)).toBe(false);
    expect(
      isCurrentBookAuthorMetadataSnapshot(
        {
          ...snapshot,
          fields: {
            ...snapshot.fields,
            sortName: { ...snapshot.fields.sortName!, locked: true },
          },
        },
        snapshot
      )
    ).toBe(false);
  });

  it("accepts only a new revision acknowledging every changed manual field", () => {
    const request = buildBookAuthorMetadataRequest(snapshot, {
      name: "Ursula Le Guin",
      sortName: "Le Guin, Ursula K.",
    });
    const acknowledged: BookAuthorMetadataSnapshot = {
      ...snapshot,
      name: "Ursula Le Guin",
      revision: nextRevision,
      fields: {
        name: resolvedField("name", "Ursula Le Guin", true),
        sortName: snapshot.fields.sortName,
      },
    };
    expect(
      isMatchingBookAuthorMetadataAcknowledgment(acknowledged, "author-1", snapshot, request)
    ).toBe(true);
    expect(
      isMatchingBookAuthorMetadataAcknowledgment(
        {
          ...acknowledged,
          fields: {
            ...acknowledged.fields,
            sortName: { ...acknowledged.fields.sortName!, stale: true },
          },
        },
        "author-1",
        snapshot,
        request
      )
    ).toBe(true);
    expect(
      isMatchingBookAuthorMetadataAcknowledgment(
        { ...acknowledged, revision },
        "author-1",
        snapshot,
        request
      )
    ).toBe(false);
    expect(
      isMatchingBookAuthorMetadataAcknowledgment(
        {
          ...acknowledged,
          fields: {
            ...acknowledged.fields,
            name: { ...acknowledged.fields.name!, sourceProvider: "openlibrary", locked: false },
          },
        },
        "author-1",
        snapshot,
        request
      )
    ).toBe(false);
    expect(
      isMatchingBookAuthorMetadataAcknowledgment(
        { ...acknowledged, sortName: "Unexpected sort rewrite" },
        "author-1",
        snapshot,
        request
      )
    ).toBe(false);
    expect(
      isMatchingBookAuthorMetadataAcknowledgment(
        {
          ...acknowledged,
          fields: {
            ...acknowledged.fields,
            sortName: { ...acknowledged.fields.sortName!, sourceProvider: "other-provider" },
          },
        },
        "author-1",
        snapshot,
        request
      )
    ).toBe(false);
  });

  it("refreshes Books details and lists plus Audiobook details and lists", () => {
    expect(bookAuthorMetadataRefreshTargets()).toEqual([
      { queryKey: ["books"], exact: false },
      { queryKey: ["audiobook"], exact: false },
      { queryKey: ["audiobooks"], exact: false },
      { queryKey: ["wanted"], exact: false },
    ]);
  });
});

describe("Book Author metadata access", () => {
  const ready = {
    sessionReady: true,
    isAdmin: true,
    observeReady: true,
    observe: false,
    snapshotReady: true,
    expectedIdentityId: "author-1",
    snapshot,
  };

  it("allows only a confirmed administrator with exact Observe-off and a current identity snapshot", () => {
    expect(bookAuthorMetadataAccess(ready)).toEqual({ allowed: true });
    expect(bookAuthorMetadataAccess({ ...ready, sessionReady: false })).toMatchObject({
      allowed: false,
      reason: "session-unknown",
    });
    expect(bookAuthorMetadataAccess({ ...ready, isAdmin: false })).toMatchObject({
      allowed: false,
      reason: "admin-required",
    });
    expect(bookAuthorMetadataAccess({ ...ready, observe: 1 })).toMatchObject({
      allowed: false,
      reason: "observe-unknown",
    });
    expect(bookAuthorMetadataAccess({ ...ready, observe: true })).toMatchObject({
      allowed: false,
      reason: "observe-active",
    });
    expect(bookAuthorMetadataAccess({ ...ready, snapshotReady: false })).toMatchObject({
      allowed: false,
      reason: "snapshot-unknown",
    });
    expect(bookAuthorMetadataAccess({ ...ready, expectedIdentityId: "author-2" })).toMatchObject({
      allowed: false,
      reason: "snapshot-unknown",
    });
  });
});
