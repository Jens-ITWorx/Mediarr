import { describe, expect, it } from "vitest";
import {
  audiobookImportRecoveryAccessMessage,
  parseAudiobookImportFulfillments,
  parseAudiobookImportRecoveryList,
  type AudiobookImportFulfillment,
  type AudiobookImportRecoveryAccess,
  type AudiobookRecoveryReviewOnlyRecord,
} from "./audiobook-import-recovery";

function uuid(value: number): string {
  return `00000000-0000-4000-8000-${value.toString(16).padStart(12, "0")}`;
}

function original(value = 1): AudiobookImportFulfillment {
  return {
    planId: uuid(value),
    status: "pending",
    journalStatus: "completed",
    createdAt: "2026-10-16T01:00:00.000Z",
    completedAt: null,
    representationId: null,
    partCount: 1,
    files: [`Part ${value}.mp3`],
  };
}

function generated(value = 2): AudiobookImportFulfillment {
  return {
    ...original(value),
    purpose: "generated-m4b",
    files: ["Generated Work.m4b"],
    generation: {
      sourceRepresentationId: uuid(1000),
      sourceRepresentation: "unavailable",
      sourcePolicy: "recycle",
      sourceCount: 6,
      notRecordedCount: 1,
      plannedCount: 1,
      recycledCount: 1,
      restoredCount: 1,
      purgedCount: 1,
      uncertainCount: 1,
      revision: "a".repeat(64),
    },
  };
}

function warning(value: number | null): AudiobookRecoveryReviewOnlyRecord {
  return {
    planId: value === null ? null : uuid(value),
    reason: "unavailable-evidence",
  };
}

const editionId = uuid(2000);
const actorId = uuid(2001);
const scope = { editionId, actorId };
const access: AudiobookImportRecoveryAccess = {
  actorId,
  sessionReady: true,
  isAdmin: true,
  observeReady: true,
  observe: false,
  detailReady: true,
  routeEditionId: editionId,
  editionIdentityId: editionId,
};

describe("Audiobook generated recovery list envelope", () => {
  it("defaults only omitted optional envelope fields for a legacy response", () => {
    const rows = [original()];
    const response = { fulfillments: rows };

    expect(parseAudiobookImportRecoveryList(response)).toEqual({
      fulfillments: rows,
      reviewOnlyRecords: [],
      truncated: false,
    });
    expect(parseAudiobookImportFulfillments(response)).toEqual(rows);
  });

  it("accepts an empty list and a warning-only truncated list without inventing imports", () => {
    expect(parseAudiobookImportRecoveryList({ fulfillments: [] })).toEqual({
      fulfillments: [],
      reviewOnlyRecords: [],
      truncated: false,
    });
    const response = {
      fulfillments: [],
      reviewOnlyRecords: [warning(null)],
      truncated: true,
    };
    expect(parseAudiobookImportRecoveryList(response)).toEqual(response);
    expect(parseAudiobookImportFulfillments(response)).toEqual([]);
  });

  it("preserves the mixed original/generated list and all fixed review-only reasons", () => {
    const response = {
      fulfillments: [original(), generated()],
      reviewOnlyRecords: [
        warning(3),
        { planId: uuid(4), reason: "unsupported-purpose" },
        { planId: null, reason: "evidence-budget-exceeded" },
      ],
      truncated: true,
    };

    expect(parseAudiobookImportRecoveryList(response)).toEqual(response);
    expect(parseAudiobookImportFulfillments(response)).toEqual(response.fulfillments);
  });

  it("accepts exactly fifty records across both collections", () => {
    const response = {
      fulfillments: [...Array.from({ length: 24 }, (_, index) => original(index + 1)), generated(25)],
      reviewOnlyRecords: Array.from({ length: 25 }, (_, index) => warning(index + 26)),
      truncated: true,
    };

    const parsed = parseAudiobookImportRecoveryList(response);
    expect(parsed).toEqual(response);
    expect(parsed.fulfillments.length + parsed.reviewOnlyRecords.length).toBe(50);
  });

  it.each([
    [51, 0],
    [0, 51],
    [25, 26],
    [50, 1],
    [1, 50],
  ])("rejects the aggregate budget at %i fulfillments and %i warnings", (rows, warnings) => {
    const response = {
      fulfillments: Array.from({ length: rows }, (_, index) => original(index + 1)),
      reviewOnlyRecords: Array.from({ length: warnings }, (_, index) => warning(index + 100)),
      truncated: true,
    };

    expect(() => parseAudiobookImportRecoveryList(response)).toThrow();
    expect(() => parseAudiobookImportFulfillments(response)).toThrow();
  });

  it.each([
    {
      label: "within fulfillments",
      fulfillments: [original(), { ...generated(), planId: uuid(1) }],
      reviewOnlyRecords: [],
    },
    {
      label: "within review-only records",
      fulfillments: [],
      reviewOnlyRecords: [warning(1), { ...warning(1), reason: "unsupported-purpose" }],
    },
    {
      label: "across both collections",
      fulfillments: [original()],
      reviewOnlyRecords: [warning(1)],
    },
  ])("rejects duplicate plan UUIDs $label", ({ fulfillments, reviewOnlyRecords }) => {
    expect(() => parseAudiobookImportRecoveryList({ fulfillments, reviewOnlyRecords })).toThrow();
  });

  it("allows multiple unavailable plan IDs without treating null as an identity", () => {
    const response = {
      fulfillments: [original()],
      reviewOnlyRecords: [warning(null), { planId: null, reason: "unsupported-purpose" }],
    };
    expect(parseAudiobookImportRecoveryList(response).reviewOnlyRecords).toEqual(
      response.reviewOnlyRecords
    );
  });

  it.each([
    { label: "null collection", reviewOnlyRecords: null },
    { label: "explicit undefined collection", reviewOnlyRecords: undefined },
    { label: "object collection", reviewOnlyRecords: {} },
    { label: "null truncation", truncated: null },
    { label: "explicit undefined truncation", truncated: undefined },
    { label: "numeric truncation", truncated: 0 },
    { label: "string truncation", truncated: "false" },
  ])("does not default a malformed present optional field: $label", ({ label: _label, ...fields }) => {
    expect(() => parseAudiobookImportRecoveryList({ fulfillments: [original()], ...fields })).toThrow();
  });

  it.each([
    null,
    [],
    { reason: "unavailable-evidence" },
    { planId: null },
    { planId: "not-a-uuid", reason: "unavailable-evidence" },
    { planId: uuid(3), reason: "Database error at C:\\private\\library" },
    { planId: uuid(3), reason: "/private/library/source.mp3" },
    { planId: uuid(3), reason: "unsupported-purpose", path: "C:\\private\\library" },
    { planId: null, reason: "unavailable-evidence", details: "private SQL statement" },
    { planId: null, reason: null },
  ])("rejects an invalid or private review-only record without exposing its text: %j", (record) => {
    const response = { fulfillments: [original()], reviewOnlyRecords: [record] };
    for (const parse of [parseAudiobookImportRecoveryList, parseAudiobookImportFulfillments]) {
      expect(() => parse(response)).toThrow(
        "The server returned an invalid Audiobook import recovery list."
      );
    }
  });

  it("does not mutate input and detaches every returned mutable nested value", () => {
    const row = generated();
    if (row.purpose !== "generated-m4b") throw new Error("Generated fixture required.");
    const response = {
      fulfillments: [original(), row],
      reviewOnlyRecords: [warning(3)],
      truncated: false,
    };
    const before = structuredClone(response);
    Object.freeze(row.generation);
    for (const fulfillment of response.fulfillments) {
      Object.freeze(fulfillment.files);
      Object.freeze(fulfillment);
    }
    for (const record of response.reviewOnlyRecords) Object.freeze(record);
    Object.freeze(response.fulfillments);
    Object.freeze(response.reviewOnlyRecords);
    Object.freeze(response);

    const parsed = parseAudiobookImportRecoveryList(response);
    expect(parsed).toEqual(before);
    expect(parsed.fulfillments).not.toBe(response.fulfillments);
    expect(parsed.reviewOnlyRecords).not.toBe(response.reviewOnlyRecords);
    const parsedOriginal = parsed.fulfillments[0]!;
    const parsedGenerated = parsed.fulfillments[1]!;
    expect(parsedOriginal).not.toBe(response.fulfillments[0]);
    expect(parsedGenerated).not.toBe(row);
    expect(parsedOriginal.files).not.toBe(response.fulfillments[0]!.files);
    expect(parsedGenerated.files).not.toBe(row.files);
    expect(parsed.reviewOnlyRecords[0]).not.toBe(response.reviewOnlyRecords[0]);
    parsedOriginal.files.push("Local only.mp3");
    if (parsedGenerated.purpose !== "generated-m4b") throw new Error("Generated result required.");
    expect(parsedGenerated.generation).not.toBe(row.generation);
    parsedGenerated.generation.revision = "b".repeat(64);
    parsed.reviewOnlyRecords[0]!.reason = "unsupported-purpose";
    expect(response).toEqual(before);
  });

  it("rejects a malformed sibling atomically without mutating valid generated evidence", () => {
    const response = {
      fulfillments: [generated()],
      reviewOnlyRecords: [{ planId: null, reason: "private backend exception" }],
    };
    const before = structuredClone(response);
    expect(() => parseAudiobookImportRecoveryList(response)).toThrow();
    expect(() => parseAudiobookImportFulfillments(response)).toThrow();
    expect(response).toEqual(before);
  });
});

describe("Audiobook generated recovery reviewed account and Edition scope", () => {
  it("allows the exact reviewed actor and Edition without mutating either snapshot", () => {
    const frozenAccess = Object.freeze({ ...access });
    const frozenScope = Object.freeze({ ...scope });
    expect(audiobookImportRecoveryAccessMessage(frozenAccess, frozenScope)).toBeNull();
    expect(frozenAccess).toEqual(access);
    expect(frozenScope).toEqual(scope);
  });

  it("keeps legacy one-argument callers compatible without an actor field", () => {
    const { actorId: _actorId, ...legacyAccess } = access;
    expect(audiobookImportRecoveryAccessMessage(legacyAccess)).toBeNull();
    expect(audiobookImportRecoveryAccessMessage(legacyAccess, scope)).not.toBeNull();
  });

  it("rejects a new valid admin account even when its current access is otherwise self-consistent", () => {
    const changed = { ...access, actorId: uuid(2002) };
    expect(audiobookImportRecoveryAccessMessage(changed)).toBeNull();
    expect(audiobookImportRecoveryAccessMessage(changed, scope)).not.toBeNull();
  });

  it("rejects a self-consistent different Edition rather than adopting its current detail", () => {
    const changed = {
      ...access,
      routeEditionId: uuid(2003),
      editionIdentityId: uuid(2003),
    };
    expect(audiobookImportRecoveryAccessMessage(changed)).toBeNull();
    expect(audiobookImportRecoveryAccessMessage(changed, scope)).not.toBeNull();
  });

  it.each([undefined, null, "", "other-account", 7])(
    "rejects an absent or invalid current actor: %j",
    (value) => {
      expect(audiobookImportRecoveryAccessMessage({ ...access, actorId: value }, scope)).not.toBeNull();
    }
  );

  it.each([undefined, null, "", "invalid", 7])(
    "rejects an absent or invalid reviewed actor and Edition: %j",
    (value) => {
      expect(
        audiobookImportRecoveryAccessMessage(access, { ...scope, actorId: value })
      ).not.toBeNull();
      expect(
        audiobookImportRecoveryAccessMessage(access, { ...scope, editionId: value })
      ).not.toBeNull();
    }
  );

  it.each([
    { label: "session no longer verified", change: { sessionReady: false } },
    { label: "role no longer admin", change: { isAdmin: false } },
    { label: "Observe no longer verified", change: { observeReady: false } },
    { label: "Observe enabled", change: { observe: true } },
    { label: "Observe unknown", change: { observe: null } },
    { label: "detail no longer ready", change: { detailReady: false } },
    { label: "route changed first", change: { routeEditionId: uuid(2003) } },
    { label: "detail changed first", change: { editionIdentityId: uuid(2003) } },
    { label: "route missing", change: { routeEditionId: undefined } },
    { label: "detail missing", change: { editionIdentityId: undefined } },
  ])("does not bypass current access fences when reviewed scope matches: $label", ({ change }) => {
    expect(audiobookImportRecoveryAccessMessage({ ...access, ...change }, scope)).not.toBeNull();
  });
});
