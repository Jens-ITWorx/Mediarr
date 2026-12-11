import { describe, expect, it } from "vitest";
import {
  audiobookImportRecoveryAccessMessage,
  audiobookChapterRecoveryMessage,
  isAudiobookImportFulfillmentRecoverable,
  parseAudiobookImportFulfillments,
  parseAudiobookImportRecoveryAcknowledgement,
  sameAudiobookImportFulfillmentSnapshot,
  type AudiobookImportFulfillment,
  type AudiobookImportRecoveryAccess,
} from "./audiobook-import-recovery.js";

const planId = "9e9dbe88-b6d0-4722-8a4e-cc3aa566b07e";
const representationId = "c9650c87-ecdb-4932-b68d-1dcd29fc0eab";
const target = "Part 1.mp3";

const pending: AudiobookImportFulfillment = {
  planId,
  status: "pending",
  journalStatus: "completed",
  createdAt: "2026-10-04T10:00:00.000Z",
  completedAt: null,
  representationId: null,
  partCount: 1,
  files: [target],
};

const access: AudiobookImportRecoveryAccess = {
  sessionReady: true,
  isAdmin: true,
  observeReady: true,
  observe: false,
  detailReady: true,
  routeEditionId: "16f164f0-8bd4-4b8a-a12f-7bc708d96e51",
  editionIdentityId: "16f164f0-8bd4-4b8a-a12f-7bc708d96e51",
};

describe("Audiobook import recovery contract", () => {
  it("provides a bounded chapter recovery hint without rendering server titles or paths", () => {
    expect(
      audiobookChapterRecoveryMessage({
        reason: "chapter-timeline-conflict",
        totalDurationSeconds: 60,
        chapterIndexes: [0],
        title: "secret chapter",
        path: "/private/media",
      })
    ).toBe(
      "The chapters conflict with the measured 60-second timeline. Correct the chapters in this Edition, then review this same import again. The journaled files remain in place and manual locks are preserved."
    );
    expect(
      audiobookChapterRecoveryMessage({
        reason: "chapter-timeline-conflict",
        totalDurationSeconds: null,
        chapterIndexes: [0],
      })
    ).toContain("current timeline");
  });

  it.each([
    null,
    {},
    { reason: "other" },
    { totalDurationSeconds: -1, chapterIndexes: [0] },
    { totalDurationSeconds: Infinity, chapterIndexes: [0] },
    { totalDurationSeconds: "60", chapterIndexes: [0] },
    { totalDurationSeconds: 60, chapterIndexes: [] },
    { totalDurationSeconds: 60, chapterIndexes: [0, 0] },
    { totalDurationSeconds: 60, chapterIndexes: [0.5] },
    { totalDurationSeconds: 60, chapterIndexes: Array.from({ length: 21 }, (_, i) => i) },
  ])("rejects malformed or unbounded chapter conflict hints: %j", (details) => {
    expect(
      audiobookChapterRecoveryMessage(
        details === null
          ? details
          : {
              reason: "chapter-timeline-conflict",
              ...details,
            }
      )
    ).toBeNull();
  });

  it("parses pending and completed fulfillment rows with consistent acknowledgements", () => {
    const completed: AudiobookImportFulfillment = {
      ...pending,
      planId: "4e127b5f-20e1-44fa-a96d-c6f1d867da8d",
      status: "completed",
      completedAt: "2026-10-04T10:02:00.000Z",
      representationId,
    };
    expect(parseAudiobookImportFulfillments({ fulfillments: [pending] })).toEqual([pending]);
    expect(parseAudiobookImportFulfillments({ fulfillments: [completed] })).toEqual([completed]);
  });

  it("rejects unknown or internally inconsistent journal state", () => {
    expect(() =>
      parseAudiobookImportFulfillments({
        fulfillments: [{ ...pending, status: "unknown" }],
      })
    ).toThrow(/invalid/i);
    expect(() =>
      parseAudiobookImportFulfillments({
        fulfillments: [{ ...pending, representationId }],
      })
    ).toThrow(/invalid/i);
    expect(() =>
      parseAudiobookImportFulfillments({
        fulfillments: [{ ...pending, partCount: 2 }],
      })
    ).toThrow(/invalid/i);
  });

  it("offers recovery only for a pending fulfillment with a completed file journal", () => {
    expect(isAudiobookImportFulfillmentRecoverable(pending)).toBe(true);
    expect(
      isAudiobookImportFulfillmentRecoverable({ ...pending, journalStatus: "executing" })
    ).toBe(false);
    expect(isAudiobookImportFulfillmentRecoverable({ ...pending, status: "completed" })).toBe(
      false
    );
  });

  it("closes recovery for unknown permissions, Observe, stale detail, or identity mismatch", () => {
    expect(audiobookImportRecoveryAccessMessage(access)).toBeNull();
    for (const state of [
      { ...access, sessionReady: false },
      { ...access, isAdmin: false },
      { ...access, observeReady: false },
      { ...access, observe: undefined },
      { ...access, observe: "false" },
      { ...access, observe: true },
      { ...access, detailReady: false },
      { ...access, editionIdentityId: "c9650c87-ecdb-4932-b68d-1dcd29fc0eab" },
    ]) {
      expect(audiobookImportRecoveryAccessMessage(state)).toEqual(expect.any(String));
    }
  });

  it("accepts only an exact acknowledgement for the reviewed target list", () => {
    const acknowledgement = {
      representationId,
      chapterCount: 3,
      files: ["C:/Synthetic Library/Book/Part 1.mp3"],
    };
    expect(parseAudiobookImportRecoveryAcknowledgement(acknowledgement, pending)).toEqual(
      acknowledgement
    );
    expect(
      parseAudiobookImportRecoveryAcknowledgement(
        { ...acknowledgement, files: ["C:/different.mp3"] },
        pending
      )
    ).toBeNull();
    expect(
      parseAudiobookImportRecoveryAcknowledgement({ ...acknowledgement, chapterCount: -1 }, pending)
    ).toBeNull();
    expect(
      parseAudiobookImportRecoveryAcknowledgement({ ...acknowledgement, unexpected: true }, pending)
    ).toBeNull();
  });
});

const generation = {
  sourceRepresentationId: "ab106a66-4cb6-44b6-bcc0-585cd72922c1",
  sourceRepresentation: "present" as const,
  sourcePolicy: "retain" as const,
  sourceCount: 2,
  notRecordedCount: 2,
  plannedCount: 0,
  recycledCount: 0,
  restoredCount: 0,
  purgedCount: 0,
  uncertainCount: 0,
  revision: "a".repeat(64),
};
const generated = {
  ...pending,
  files: ["Source Work.m4b"],
  purpose: "generated-m4b" as const,
  generation,
};

describe("generated M4B recovery contract", () => {
  it("accepts an explicitly generated profile without treating it as an acquired import", () => {
    expect(parseAudiobookImportFulfillments({ fulfillments: [generated] })).toEqual([generated]);
    expect(isAudiobookImportFulfillmentRecoverable(generated)).toBe(true);
  });

  it.each([null, "unknown", false, 2, undefined])(
    "refuses explicit unsupported purpose %s",
    (purpose) => {
      expect(() =>
        parseAudiobookImportFulfillments({ fulfillments: [{ ...pending, purpose }] })
      ).toThrow(/invalid/i);
    }
  );

  it.each([
    undefined,
    null,
    { ...generation, sourceCount: 4097, notRecordedCount: 4097 },
    { ...generation, sourceCount: Infinity },
    { ...generation, recycledCount: -1 },
    { ...generation, plannedCount: 0.5 },
    { ...generation, notRecordedCount: 1 },
    { ...generation, sourcePolicy: "resume" },
    { ...generation, sourceRepresentation: "retired-by-this-job" },
    { ...generation, revision: "unknown" },
    { ...generation, sourceRepresentationId: "not-an-id" },
    { ...generation, privatePath: "/private/source" },
  ])("refuses missing, malformed or unbounded generated source summaries: %j", (value) => {
    expect(() =>
      parseAudiobookImportFulfillments({ fulfillments: [{ ...generated, generation: value }] })
    ).toThrow(/invalid/i);
  });

  it("does not accept generated fields without an explicit purpose", () => {
    expect(() =>
      parseAudiobookImportFulfillments({ fulfillments: [{ ...pending, generation }] })
    ).toThrow(/invalid/i);
  });

  it("requires one M4B target for generated attachment", () => {
    expect(() =>
      parseAudiobookImportFulfillments({ fulfillments: [{ ...generated, files: ["wrong.mp3"] }] })
    ).toThrow(/invalid/i);
    expect(() =>
      parseAudiobookImportFulfillments({
        fulfillments: [{ ...generated, partCount: 2, files: ["a.m4b", "b.m4b"] }],
      })
    ).toThrow(/invalid/i);
  });

  it("invalidates reviewed snapshots on purpose, source state or revision changes", () => {
    expect(sameAudiobookImportFulfillmentSnapshot(generated, generated)).toBe(true);
    expect(
      sameAudiobookImportFulfillmentSnapshot(generated, { ...pending, files: generated.files })
    ).toBe(false);
    expect(
      sameAudiobookImportFulfillmentSnapshot(generated, {
        ...generated,
        generation: { ...generation, revision: "b".repeat(64) },
      })
    ).toBe(false);
    expect(
      sameAudiobookImportFulfillmentSnapshot(generated, {
        ...generated,
        generation: { ...generation, notRecordedCount: 1, plannedCount: 1 },
      })
    ).toBe(false);
  });

  it("requires an exact generated-purpose acknowledgement only for generated review", () => {
    const acknowledgement = {
      representationId,
      chapterCount: 3,
      files: ["C:/Synthetic Library/Source Work.m4b"],
      purpose: "generated-m4b" as const,
    };
    expect(parseAudiobookImportRecoveryAcknowledgement(acknowledgement, generated)).toEqual(
      acknowledgement
    );
    const { purpose: _purpose, ...untyped } = acknowledgement;
    expect(parseAudiobookImportRecoveryAcknowledgement(untyped, generated)).toBeNull();
    expect(
      parseAudiobookImportRecoveryAcknowledgement(
        { ...acknowledgement, purpose: "unknown" },
        generated
      )
    ).toBeNull();
    expect(
      parseAudiobookImportRecoveryAcknowledgement({ ...acknowledgement, extra: true }, generated)
    ).toBeNull();
    expect(
      parseAudiobookImportRecoveryAcknowledgement(acknowledgement, {
        ...pending,
        files: generated.files,
      })
    ).toBeNull();
  });
});
