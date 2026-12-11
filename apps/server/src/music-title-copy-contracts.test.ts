import { describe, expect, it } from "vitest";
import {
  musicRenditionTagCopyAckSchema,
  musicRenditionTagCopyApplySchema,
  musicRenditionTagCopyReviewQuerySchema,
  musicRenditionTagCopyReviewSchema,
  musicRenditionTagCopyOperationQuerySchema,
  musicRenditionTagCopyRecoverySchema,
  musicRenditionTagCopyRetirementApplySchema,
  musicRenditionTagCopyRetirementReviewSchema,
  musicRenditionTagCopyHistorySchema,
} from "@mediarr/contracts";
import {
  musicRenditionTagCopyOriginSchema,
  musicTitleCopyBindingsSchema,
  musicTitleCopyJobSchema,
  musicTitleCopyRecoveryJobSchema,
  musicTitleCopyRetirementJobSchema,
} from "./services/musicTitleCopyContracts.js";

const albumId = "11111111-1111-4111-8111-111111111111";
const editionId = "22222222-2222-4222-8222-222222222222";
const trackId = "33333333-3333-4333-8333-333333333333";
const fileId = "44444444-4444-4444-8444-444444444444";
const actorUserId = "55555555-5555-4555-8555-555555555555";
const representationId = "66666666-6666-4666-8666-666666666666";
const jobId = "77777777-7777-4777-8777-777777777777";
const expectedRevision = "a".repeat(64);
const token = "b".repeat(64);
const derivationId = `flac-title-${token}`;

// Independent pre-extraction wire fixtures, not generated from the new schemas.
// These are synthetic serialization examples, not native/import receipt evidence.
const oldRequests = [
  {
    name: "mode absent",
    wire: `{"version":1,"albumId":"${albumId}","editionId":"${editionId}","trackId":"${trackId}","fileId":"${fileId}","actorUserId":"${actorUserId}","expectedRevision":"${expectedRevision}","token":"${token}"}`,
  },
  {
    name: "FLAC tags",
    wire: `{"version":1,"mode":"tags","albumId":"${albumId}","editionId":"${editionId}","trackId":"${trackId}","fileId":"${fileId}","actorUserId":"${actorUserId}","expectedRevision":"${expectedRevision}","token":"${token}"}`,
  },
  {
    name: "MP3 tags",
    wire: `{"version":1,"mode":"mp3-tags","albumId":"${albumId}","editionId":"${editionId}","trackId":"${trackId}","fileId":"${fileId}","actorUserId":"${actorUserId}","expectedRevision":"${expectedRevision}","token":"${token}"}`,
  },
];
const oldContainmentWire =
  '[{"rootPath":"/fixture/root","rootRealPath":"/fixture/root","rootDeviceId":"1","rootInode":"2","relativePath":"source.flac","targetPath":"/fixture/root/source.flac"},' +
  '{"rootPath":"/fixture/root","rootRealPath":"/fixture/root","rootDeviceId":"1","rootInode":"2","relativePath":"copy.flac","targetPath":"/fixture/root/copy.flac"},' +
  '{"rootPath":"/fixture/root","rootRealPath":"/fixture/root","rootDeviceId":"1","rootInode":"2","relativePath":"stage.flac","targetPath":"/fixture/root/stage.flac"},' +
  '{"rootPath":"/fixture/root","rootRealPath":"/fixture/root","rootDeviceId":"1","rootInode":"2","relativePath":"backup.flac","targetPath":"/fixture/root/backup.flac"}]';

function reverseKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(reverseKeys);
  if (value !== null && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .reverse()
        .map(([key, child]) => [key, reverseKeys(child)])
    );
  return value;
}

function requestV2() {
  return {
    version: 2,
    kind: "music-rendition",
    albumId,
    editionId,
    representationId,
    trackId,
    fileId,
    actorUserId,
    expectedRevision,
    token,
    mode: "tags",
  };
}

function origin() {
  return {
    receiptChain: {
      version: 2,
      importPlanId: "synthetic-import-plan",
      importDigest: "c".repeat(64),
      predecessorPlanId: null,
      predecessorDigest: null,
      chainDigest: "d".repeat(64),
    },
    sourceReceipt: {
      type: "file",
      deviceId: "1",
      inode: "3",
      sizeBytes: 1234,
      sha256: "e".repeat(64),
      linkCount: 1,
    },
  };
}

function bindingsV2() {
  return {
    version: 2,
    kind: "music-rendition",
    request: requestV2(),
    containment: JSON.parse(oldContainmentWire),
    origin: origin(),
  };
}

function publicTarget() {
  return { albumIdentityId: albumId, editionId, representationId, trackId, fileAssetId: fileId };
}

function review(mode: "tags" | "mp3-tags" = "tags") {
  const extension = mode === "tags" ? "flac" : "mp3";
  return {
    version: 1,
    actorUserId,
    target: publicTarget(),
    preview: {
      albumId,
      editionId,
      trackId,
      fileId,
      status: "ready",
      mode,
      tags: {
        current: { title: "Old title", album: "Album", discNumber: 1, trackNumber: 2 },
        proposed: { title: "New title", album: "Album", discNumber: 1, trackNumber: 2 },
      },
      reason: null,
      expectedRevision,
      token,
      derivationId,
      originalFileName: `source.${extension}`,
      proposedFileName: `source [tagged-${token.slice(0, 12)}].${extension}`,
      currentTitle: "Old title",
      proposedTitle: "New title",
      sizeBytes: 1234,
      additionalBytes: 1234,
      originalRetained: true,
      audio: { sampleRate: 44100, channels: 2, bitsPerSample: mode === "tags" ? 16 : null },
    },
  };
}

function applyBody() {
  return {
    version: 1,
    editionId,
    fileAssetId: fileId,
    expectedActorUserId: actorUserId,
    expectedRevision,
    token,
    mode: "tags",
  };
}

describe("music title-copy private wire compatibility", () => {
  it.each(oldRequests)("preserves exact v1 job bytes: $name", ({ wire }) => {
    expect(JSON.stringify(musicTitleCopyJobSchema.parse(reverseKeys(JSON.parse(wire))))).toBe(wire);
  });

  it.each(oldRequests)("preserves exact v1 bindings bytes: $name", ({ wire }) => {
    const oldWire = `{"version":1,"request":${wire},"containment":${oldContainmentWire}}`;
    expect(
      JSON.stringify(musicTitleCopyBindingsSchema.parse(reverseKeys(JSON.parse(oldWire))))
    ).toBe(oldWire);
  });

  it.each(oldRequests)("preserves exact v1 recovery bytes: $name", ({ wire }) => {
    const oldWire = `${wire.slice(0, -1)},"derivationId":"${derivationId}","revision":7}`;
    expect(
      JSON.stringify(musicTitleCopyRecoveryJobSchema.parse(reverseKeys(JSON.parse(oldWire))))
    ).toBe(oldWire);
  });

  it.each(["tags", "mp3-tags"])("accepts explicit v2 %s jobs, bindings and recovery", (mode) => {
    const request = { ...requestV2(), mode };
    expect(musicTitleCopyJobSchema.parse(request)).toEqual(request);
    const bindings = { ...bindingsV2(), request };
    expect(musicTitleCopyBindingsSchema.parse(bindings)).toEqual(bindings);
    const recovery = { ...request, derivationId, revision: 0 };
    expect(musicTitleCopyRecoveryJobSchema.parse(recovery)).toEqual(recovery);
  });

  it.each([
    "kind",
    "albumId",
    "editionId",
    "representationId",
    "trackId",
    "fileId",
    "actorUserId",
    "mode",
  ])("requires v2 %s without falling back to v1", (key) => {
    const input: Record<string, unknown> = requestV2();
    delete input[key];
    expect(musicTitleCopyJobSchema.safeParse(input).success).toBe(false);
    expect(
      musicTitleCopyRecoveryJobSchema.safeParse({ ...input, derivationId, revision: 0 }).success
    ).toBe(false);
  });

  it.each(["albumId", "editionId", "representationId", "trackId", "fileId", "actorUserId"])(
    "rejects invalid v2 UUID %s",
    (key) => {
      expect(
        musicTitleCopyJobSchema.safeParse({ ...requestV2(), [key]: "not-a-uuid" }).success
      ).toBe(false);
    }
  );

  it.each([0, 3, "2", undefined])(
    "rejects unsupported version %s in every private envelope",
    (version) => {
      expect(musicTitleCopyJobSchema.safeParse({ ...requestV2(), version }).success).toBe(false);
      expect(musicTitleCopyBindingsSchema.safeParse({ ...bindingsV2(), version }).success).toBe(
        false
      );
      expect(
        musicTitleCopyRecoveryJobSchema.safeParse({
          ...requestV2(),
          version,
          derivationId,
          revision: 0,
        }).success
      ).toBe(false);
    }
  );

  it("does not accept a rendition discriminator on v1 or mixed bindings versions", () => {
    const legacy = JSON.parse(oldRequests[0]!.wire);
    expect(
      musicTitleCopyJobSchema.safeParse({ ...legacy, kind: "music-rendition", representationId })
        .success
    ).toBe(false);
    expect(musicTitleCopyJobSchema.safeParse({ ...requestV2(), kind: "music" }).success).toBe(
      false
    );
    expect(musicTitleCopyJobSchema.safeParse({ ...requestV2(), mode: "title" }).success).toBe(
      false
    );
    expect(
      musicTitleCopyBindingsSchema.safeParse({ ...bindingsV2(), request: legacy }).success
    ).toBe(false);
    expect(
      musicTitleCopyBindingsSchema.safeParse({
        version: 1,
        request: requestV2(),
        containment: JSON.parse(oldContainmentWire),
      }).success
    ).toBe(false);
  });

  it("requires strict v2 origin, paired predecessor and source receipt", () => {
    const { origin: omitted, ...missingOrigin } = bindingsV2();
    expect(omitted).toEqual(origin());
    expect(musicTitleCopyBindingsSchema.safeParse(missingOrigin).success).toBe(false);
    for (const invalid of [
      {},
      { receiptChain: origin().receiptChain },
      { sourceReceipt: origin().sourceReceipt },
      { ...origin(), path: "/caller/source.flac" },
      { ...origin(), receiptChain: { ...origin().receiptChain, version: 1 } },
      {
        ...origin(),
        receiptChain: { ...origin().receiptChain, predecessorPlanId: `rename-${token}` },
      },
      { ...origin(), receiptChain: { ...origin().receiptChain, unknown: true } },
      { ...origin(), sourceReceipt: { ...origin().sourceReceipt, sha256: "invalid" } },
      { ...origin(), sourceReceipt: { ...origin().sourceReceipt, linkCount: 2 } },
      { ...origin(), sourceReceipt: { ...origin().sourceReceipt, path: "/caller/source.flac" } },
    ]) {
      expect(musicRenditionTagCopyOriginSchema.safeParse(invalid).success).toBe(false);
      expect(
        musicTitleCopyBindingsSchema.safeParse({ ...bindingsV2(), origin: invalid }).success
      ).toBe(false);
    }
    const predecessor = {
      ...origin(),
      receiptChain: {
        ...origin().receiptChain,
        predecessorPlanId: `rename-${token}`,
        predecessorDigest: expectedRevision,
      },
    };
    expect(musicRenditionTagCopyOriginSchema.parse(predecessor)).toEqual(predecessor);
  });

  it("rejects caller paths and extra fields at private envelope boundaries", () => {
    for (const request of [JSON.parse(oldRequests[0]!.wire), requestV2()]) {
      expect(
        musicTitleCopyJobSchema.safeParse({ ...request, sourcePath: "/caller/source.flac" }).success
      ).toBe(false);
      expect(
        musicTitleCopyRecoveryJobSchema.safeParse({
          ...request,
          derivationId,
          revision: 0,
          unknown: true,
        }).success
      ).toBe(false);
    }
    expect(
      musicTitleCopyBindingsSchema.safeParse({ ...bindingsV2(), targetPath: "/caller/copy.flac" })
        .success
    ).toBe(false);
    expect(
      musicTitleCopyBindingsSchema.safeParse({
        ...bindingsV2(),
        request: { ...requestV2(), sourcePath: "/caller/source.flac" },
      }).success
    ).toBe(false);
    const containment = JSON.parse(oldContainmentWire);
    containment[0].unknown = true;
    expect(musicTitleCopyBindingsSchema.safeParse({ ...bindingsV2(), containment }).success).toBe(
      false
    );
    expect(
      musicTitleCopyBindingsSchema.safeParse({ ...bindingsV2(), containment: containment.slice(1) })
        .success
    ).toBe(false);
  });

  it.each([-1, 0.5, Number.MAX_SAFE_INTEGER + 1, "0"])(
    "rejects invalid recovery revision %s",
    (revision) => {
      expect(
        musicTitleCopyRecoveryJobSchema.safeParse({ ...requestV2(), derivationId, revision })
          .success
      ).toBe(false);
    }
  );
});

// The old retirement job put version LAST, after the public Apply fields.
const oldRetirementWire = `{"albumId":"${albumId}","editionId":"${editionId}","trackId":"${trackId}","fileId":"${fileId}","actorUserId":"${actorUserId}","derivationId":"${derivationId}","expectedRevision":"${expectedRevision}","revision":7,"token":"${token}","version":1}`;

function recoveryBody() {
  return {
    version: 1,
    editionId,
    fileAssetId: fileId,
    derivationId,
    expectedActorUserId: actorUserId,
  };
}

function retirementBody() {
  return { ...recoveryBody(), expectedRevision, revision: 7, token };
}

function retirementReview() {
  return {
    version: 1,
    actorUserId,
    target: publicTarget(),
    mode: "tags",
    preview: {
      albumId,
      editionId,
      trackId,
      fileId,
      derivationId,
      expectedRevision,
      revision: 7,
      status: "ready",
      reason: null,
      token,
      originalFileName: "source.flac",
      originalRetained: true,
      retainsWorkingCopy: true,
      workingCopyFileName: ".mediarr-synthetic-stage.flac",
    },
  };
}

function history() {
  return {
    version: 1,
    actorUserId,
    target: publicTarget(),
    operations: [
      {
        derivationId,
        mode: "tags",
        status: "needs_review",
        revision: 7,
        originalRetained: true,
        derivedFileId: null,
        derivedFileName: null,
        canRecover: false,
        canRetire: true,
      },
    ],
  };
}

describe("shared retirement job wire compatibility", () => {
  it("preserves exact pre-extraction v1 retirement bytes and field order", () => {
    expect(
      JSON.stringify(
        musicTitleCopyRetirementJobSchema.parse(reverseKeys(JSON.parse(oldRetirementWire)))
      )
    ).toBe(oldRetirementWire);
  });

  it("accepts a strict v2 retirement with kind and representation scope", () => {
    const input = {
      ...JSON.parse(oldRetirementWire),
      version: 2,
      kind: "music-rendition",
      representationId,
    };
    expect(musicTitleCopyRetirementJobSchema.parse(input)).toEqual(input);
    for (const invalid of [
      { ...input, kind: undefined },
      { ...input, kind: "music" },
      { ...input, representationId: undefined },
      { ...input, representationId: "not-a-uuid" },
      { ...input, actorUserId: "admin" },
      { ...input, sourcePath: "/caller/source.flac" },
      { ...input, unknown: true },
    ])
      expect(musicTitleCopyRetirementJobSchema.safeParse(invalid).success).toBe(false);
  });

  it.each([0, 3, "2", undefined])("does not fall back for retirement version %s", (version) => {
    expect(
      musicTitleCopyRetirementJobSchema.safeParse({
        ...JSON.parse(oldRetirementWire),
        version,
        kind: "music-rendition",
        representationId,
      }).success
    ).toBe(false);
  });

  it("keeps the v1 retirement envelope strict without adopting v2 or copy-only fields", () => {
    const legacy = JSON.parse(oldRetirementWire);
    for (const extra of [
      { kind: "music-rendition", representationId },
      { mode: "tags" },
      { mode: "mp3-tags" },
      { sourcePath: "/caller/source.flac" },
      { unknown: true },
    ])
      expect(musicTitleCopyRetirementJobSchema.safeParse({ ...legacy, ...extra }).success).toBe(
        false
      );
  });
});

describe("public rendition recovery, retirement and history contracts", () => {
  it("accepts the bounded operation query and explicit actor recovery body", () => {
    const query = { editionId, fileAssetId: fileId, derivationId };
    expect(musicRenditionTagCopyOperationQuerySchema.parse(query)).toEqual(query);
    expect(musicRenditionTagCopyRecoverySchema.parse(recoveryBody())).toEqual(recoveryBody());
    for (const invalid of [
      { ...query, derivationId: "arbitrary-stage-id" },
      { ...query, editionId: undefined },
      { ...query, fileAssetId: "not-a-uuid" },
      { ...query, sourcePath: "/caller/source.flac" },
      { ...query, unknown: true },
    ])
      expect(musicRenditionTagCopyOperationQuerySchema.safeParse(invalid).success).toBe(false);
  });

  it("accepts a fresh retirement body and rejects incomplete revision consent", () => {
    expect(musicRenditionTagCopyRetirementApplySchema.parse(retirementBody())).toEqual(
      retirementBody()
    );
    for (const invalid of [
      { ...retirementBody(), expectedRevision: undefined },
      { ...retirementBody(), expectedRevision: "stale" },
      { ...retirementBody(), revision: undefined },
      { ...retirementBody(), revision: -1 },
      { ...retirementBody(), revision: 0.5 },
      { ...retirementBody(), revision: Number.MAX_SAFE_INTEGER + 1 },
      { ...retirementBody(), token: undefined },
      { ...retirementBody(), token: "invalid" },
    ])
      expect(musicRenditionTagCopyRetirementApplySchema.safeParse(invalid).success).toBe(false);
  });

  it("requires actor consent and rejects unknown fields or paths in both mutation bodies", () => {
    for (const [schema, body] of [
      [musicRenditionTagCopyRecoverySchema, recoveryBody()],
      [musicRenditionTagCopyRetirementApplySchema, retirementBody()],
    ] as const) {
      for (const extra of [
        { expectedActorUserId: undefined },
        { expectedActorUserId: "admin" },
        { actorUserId },
        { version: 2 },
        { derivationId: "arbitrary-stage-id" },
        { fileAssetId: undefined },
        { editionId: "not-a-uuid" },
        { sourcePath: "/caller/source.flac" },
        { unknown: true },
      ])
        expect(schema.safeParse({ ...body, ...extra }).success).toBe(false);
    }
    expect(
      musicRenditionTagCopyRecoverySchema.safeParse({ ...recoveryBody(), token }).success
    ).toBe(false);
  });

  it.each(["tags", "mp3-tags"])("accepts a scoped %s retirement review", (mode) => {
    const input = { ...retirementReview(), mode };
    expect(musicRenditionTagCopyRetirementReviewSchema.parse(input)).toEqual(input);
  });

  it.each(["albumId", "editionId", "trackId", "fileId"])(
    "rejects retirement inner-target mismatch for %s",
    (key) => {
      const input = retirementReview();
      expect(
        musicRenditionTagCopyRetirementReviewSchema.safeParse({
          ...input,
          preview: { ...input.preview, [key]: jobId },
        }).success
      ).toBe(false);
    }
  );

  it("keeps retirement review actor, mode, filenames and retained-original evidence strict", () => {
    const input = retirementReview();
    for (const invalid of [
      { ...input, actorUserId: undefined },
      { ...input, actorUserId: "admin" },
      { ...input, mode: undefined },
      { ...input, mode: "title" },
      { ...input, sourcePath: "/private/source.flac" },
      { ...input, unknown: true },
      { ...input, target: { ...input.target, representationId: undefined } },
      { ...input, target: { ...input.target, rootPath: "/private/root" } },
      { ...input, preview: { ...input.preview, sourcePath: "/private/source.flac" } },
      { ...input, preview: { ...input.preview, originalFileName: "/private/source.flac" } },
      { ...input, preview: { ...input.preview, workingCopyFileName: "C:\\private\\stage.flac" } },
      { ...input, preview: { ...input.preview, originalRetained: false } },
      { ...input, preview: { ...input.preview, status: "cancelled" } },
      { ...input, preview: { ...input.preview, retainsWorkingCopy: false } },
    ])
      expect(musicRenditionTagCopyRetirementReviewSchema.safeParse(invalid).success).toBe(false);
  });

  it.each([
    "planned",
    "copying",
    "copied",
    "mutating",
    "sealed",
    "placing",
    "metadata_pending",
    "completed",
    "needs_review",
    "cancelled",
  ])("accepts persisted history phase %s", (status) => {
    const input = history();
    input.operations[0]!.status = status;
    expect(musicRenditionTagCopyHistorySchema.parse(input)).toEqual(input);
  });

  it("rejects history actor/scope drift, unknown fields, caller paths and invalid phases", () => {
    const input = history();
    const operation = input.operations[0]!;
    for (const invalid of [
      { ...input, actorUserId: undefined },
      { ...input, actorUserId: "admin" },
      { ...input, target: { ...input.target, representationId: undefined } },
      { ...input, target: { ...input.target, fileAssetId: "not-a-uuid" } },
      { ...input, unknown: true },
      { ...input, rootPath: "/private/root" },
      { ...input, operations: Array.from({ length: 21 }, () => operation) },
      ...["queued", "running", "retired", "unknown"].map((status) => ({
        ...input,
        operations: [{ ...operation, status }],
      })),
      ...[
        { sourcePath: "/private/source.flac" },
        { unknown: true },
        { derivedFileName: "/private/copy.flac" },
        { derivedFileName: "C:\\private\\copy.flac" },
        { originalRetained: false },
        { revision: -1 },
        { canRetire: "true" },
      ].map((extra) => ({ ...input, operations: [{ ...operation, ...extra }] })),
    ])
      expect(musicRenditionTagCopyHistorySchema.safeParse(invalid).success).toBe(false);
  });
});

describe("public scoped rendition tag-copy contracts", () => {
  it.each(["tags", "mp3-tags"] as const)("accepts a consistent %s review", (mode) => {
    expect(musicRenditionTagCopyReviewSchema.parse(review(mode))).toEqual(review(mode));
  });

  it.each(["albumId", "editionId", "trackId", "fileId"])(
    "rejects outer/preview mismatch for %s",
    (key) => {
      const input = review();
      expect(
        musicRenditionTagCopyReviewSchema.safeParse({
          ...input,
          preview: { ...input.preview, [key]: jobId },
        }).success
      ).toBe(false);
    }
  );

  it("requires explicit scoped mode even when a legacy preview is otherwise valid", () => {
    const { mode, tags, ...legacyPreview } = review().preview;
    expect(mode).toBe("tags");
    expect(tags).toBeDefined();
    expect(
      musicRenditionTagCopyReviewSchema.safeParse({ ...review(), preview: legacyPreview }).success
    ).toBe(false);
  });

  it("requires originalRetained true for ready and held reviews", () => {
    const ready = review();
    const held = {
      ...ready,
      preview: {
        ...ready.preview,
        status: "held",
        reason: "Evidence unavailable",
        token: null,
        derivationId: null,
      },
    };
    expect(musicRenditionTagCopyReviewSchema.safeParse(held).success).toBe(true);
    for (const input of [ready, held]) {
      for (const originalRetained of [false, undefined])
        expect(
          musicRenditionTagCopyReviewSchema.safeParse({
            ...input,
            preview: { ...input.preview, originalRetained },
          }).success
        ).toBe(false);
    }
  });

  it("requires review actor UUID and all five public target IDs", () => {
    expect(
      musicRenditionTagCopyReviewSchema.safeParse({ ...review(), actorUserId: undefined }).success
    ).toBe(false);
    expect(
      musicRenditionTagCopyReviewSchema.safeParse({ ...review(), actorUserId: "admin" }).success
    ).toBe(false);
    for (const key of Object.keys(publicTarget())) {
      expect(
        musicRenditionTagCopyReviewSchema.safeParse({
          ...review(),
          target: { ...publicTarget(), [key]: undefined },
        }).success
      ).toBe(false);
      expect(
        musicRenditionTagCopyReviewSchema.safeParse({
          ...review(),
          target: { ...publicTarget(), [key]: "not-a-uuid" },
        }).success
      ).toBe(false);
    }
  });

  it("requires current-intent fields in strict public query and apply body", () => {
    const query = { editionId, fileAssetId: fileId, expectedRevision, mode: "tags" };
    expect(musicRenditionTagCopyReviewQuerySchema.parse(query)).toEqual(query);
    expect(musicRenditionTagCopyApplySchema.parse(applyBody())).toEqual(applyBody());
    for (const key of Object.keys(query))
      expect(
        musicRenditionTagCopyReviewQuerySchema.safeParse({ ...query, [key]: undefined }).success
      ).toBe(false);
    for (const key of Object.keys(applyBody()))
      expect(
        musicRenditionTagCopyApplySchema.safeParse({ ...applyBody(), [key]: undefined }).success
      ).toBe(false);
    expect(
      musicRenditionTagCopyApplySchema.safeParse({ ...applyBody(), expectedActorUserId: "admin" })
        .success
    ).toBe(false);
    expect(musicRenditionTagCopyApplySchema.safeParse({ ...applyBody(), version: 2 }).success).toBe(
      false
    );
    expect(
      musicRenditionTagCopyApplySchema.safeParse({ ...applyBody(), expectedRevision: "stale" })
        .success
    ).toBe(false);
    expect(
      musicRenditionTagCopyApplySchema.safeParse({ ...applyBody(), token: "invalid" }).success
    ).toBe(false);
    expect(
      musicRenditionTagCopyApplySchema.safeParse({ ...applyBody(), mode: "title" }).success
    ).toBe(false);
    expect(
      musicRenditionTagCopyReviewQuerySchema.safeParse({
        ...query,
        sourcePath: "/caller/source.flac",
      }).success
    ).toBe(false);
    expect(
      musicRenditionTagCopyApplySchema.safeParse({
        ...applyBody(),
        sourcePath: "/caller/source.flac",
      }).success
    ).toBe(false);
    expect(
      musicRenditionTagCopyApplySchema.safeParse({ ...applyBody(), actorUserId }).success
    ).toBe(false);
  });

  it("rejects private paths and unknown fields in public reviews", () => {
    const input = review();
    for (const invalid of [
      { ...input, sourcePath: "/private/source.flac" },
      { ...input, target: { ...input.target, rootPath: "/private/root" } },
      { ...input, preview: { ...input.preview, sourcePath: "/private/source.flac" } },
      { ...input, preview: { ...input.preview, originalFileName: "/private/source.flac" } },
      { ...input, preview: { ...input.preview, proposedFileName: "C:\\private\\copy.flac" } },
      { ...input, preview: { ...input.preview, tags: { ...input.preview.tags, unknown: true } } },
      { ...input, preview: { ...input.preview, audio: { ...input.preview.audio, unknown: true } } },
    ])
      expect(musicRenditionTagCopyReviewSchema.safeParse(invalid).success).toBe(false);
  });

  it.each(["queued", "reused"])(
    "accepts only a strict %s ACK, not completion evidence",
    (disposition) => {
      const ack = {
        version: 1,
        target: publicTarget(),
        derivationId,
        mode: "tags",
        jobId,
        disposition,
      };
      expect(musicRenditionTagCopyAckSchema.parse(ack)).toEqual(ack);
      for (const invalid of [
        { ...ack, version: 2 },
        { ...ack, target: { ...ack.target, representationId: undefined } },
        { ...ack, mode: undefined },
        { ...ack, jobId: "not-a-job" },
        { ...ack, derivationId: "arbitrary-stage-id" },
        { ...ack, disposition: "succeeded" },
        { ...ack, status: "succeeded" },
        { ...ack, targetPath: "/private/copy.flac" },
      ])
        expect(musicRenditionTagCopyAckSchema.safeParse(invalid).success).toBe(false);
    }
  );
});
