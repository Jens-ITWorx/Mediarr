import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  observedTagCopyMode,
  tagCopyReadPath,
  parseTagCopyReview,
  parseTagCopyHistory,
  parseTagCopyRetirement,
  parseTagCopyAck,
  createTagCopyTicket,
  tagCopyTicketIsCurrent,
  tagCopyPreflightBody,
  type TagCopyTicket,
} from "./music-rendition-tag-copy.js";

const target = {
  albumIdentityId: randomUUID(),
  editionId: randomUUID(),
  representationId: randomUUID(),
  trackId: randomUUID(),
  fileAssetId: randomUUID(),
};
const actorId = randomUUID();
const revision = "a".repeat(64);
const token = "b".repeat(64);
const derivationId = `flac-title-${token}`;
function review() {
  return parseTagCopyReview(
    {
      version: 1,
      actorUserId: actorId,
      target,
      preview: {
        albumId: target.albumIdentityId,
        editionId: target.editionId,
        trackId: target.trackId,
        fileId: target.fileAssetId,
        status: "ready",
        mode: "tags",
        reason: null,
        expectedRevision: revision,
        token,
        derivationId,
        originalFileName: "source.flac",
        proposedFileName: "source [tagged].flac",
        currentTitle: "Old",
        proposedTitle: "New",
        tags: {
          current: { title: "Old", album: "Album", discNumber: 1, trackNumber: 1 },
          proposed: { title: "New", album: "Album", discNumber: 1, trackNumber: 1 },
        },
        sizeBytes: 100,
        additionalBytes: 100,
        originalRetained: true,
        audio: { channels: 2, sampleRate: 44100, bitsPerSample: 16 },
      },
    },
    target,
    actorId,
    "tags",
    revision
  );
}
function history() {
  return parseTagCopyHistory(
    {
      version: 1,
      actorUserId: actorId,
      target,
      operations: [
        {
          derivationId,
          mode: "tags",
          status: "needs_review",
          revision: 7,
          originalRetained: true,
          derivedFileId: null,
          derivedFileName: null,
          canRecover: true,
          canRetire: true,
        },
      ],
    },
    target,
    actorId
  );
}
function retirement() {
  return parseTagCopyRetirement(
    {
      version: 1,
      actorUserId: actorId,
      target,
      mode: "tags",
      preview: {
        albumId: target.albumIdentityId,
        editionId: target.editionId,
        trackId: target.trackId,
        fileId: target.fileAssetId,
        derivationId,
        expectedRevision: "c".repeat(64),
        revision: 7,
        status: "ready",
        reason: null,
        token,
        originalFileName: "source.flac",
        originalRetained: true,
        retainsWorkingCopy: true,
        workingCopyFileName: ".mediarr-stage.flac",
      },
    },
    target,
    actorId,
    "tags",
    derivationId
  );
}
function ticket(action: "create" | "recover" | "retire"): TagCopyTicket {
  const base = {
    scope: "scope",
    generation: 1,
    connectivity: 2,
    actorId,
    key: "consent",
    target,
    mode: "tags" as const,
    history: history(),
  };
  if (action === "create") return createTagCopyTicket({ ...base, action, review: review() });
  if (action === "recover")
    return createTagCopyTicket({ ...base, action, operation: history().operations[0]! });
  return createTagCopyTicket({
    ...base,
    action,
    operation: history().operations[0]!,
    retirement: retirement(),
  });
}

describe("rendition tagged-copy intent", () => {
  it("retains an explicit paired optional album-artist write in a native MP3 review", () => {
    const original = review(), tags = original.preview.tags!;
    const extended = { ...original, preview: { ...original.preview, mode: "mp3-tags", originalFileName: "source.mp3", proposedFileName: "source [tagged].mp3", audio: { ...original.preview.audio!, bitsPerSample: null }, tags: { current: { ...tags.current, albumArtist: null }, proposed: { ...tags.proposed, albumArtist: "Various Artists" } } } };
    expect(parseTagCopyReview(extended, target, actorId, "mp3-tags", revision).preview.tags?.proposed.albumArtist).toBe("Various Artists");
    expect(() => parseTagCopyReview({ ...extended, preview: { ...extended.preview, tags: { ...extended.preview.tags, current: tags.current } } }, target, actorId, "mp3-tags", revision)).toThrow();
  });
  it("uses recorded codec only, never a filename suffix", () => {
    expect(observedTagCopyMode("recorded", "flac")).toBe("tags");
    expect(observedTagCopyMode("recorded", "mp3")).toBe("mp3-tags");
    for (const [status, codec] of [
      ["unavailable", "flac"],
      ["stale", "mp3"],
      ["invalid", "flac"],
      ["recorded", "source.flac"],
      ["recorded", "aac"],
      ["recorded", null],
    ])
      expect(observedTagCopyMode(status!, codec)).toBeNull();
  });
  it("constructs scoped review, history and retirement queries", () => {
    const read = new URL(
      tagCopyReadPath(target, "review", { revision, mode: "tags" }),
      "http://fixture"
    );
    expect(read.pathname).toBe(
      `/music/albums/${target.albumIdentityId}/representations/${target.representationId}/tracks/${target.trackId}/tag-copy-review`
    );
    expect(Object.fromEntries(read.searchParams)).toEqual({
      editionId: target.editionId,
      fileAssetId: target.fileAssetId,
      expectedRevision: revision,
      mode: "tags",
    });
    expect(
      Object.fromEntries(new URL(tagCopyReadPath(target, "history"), "http://fixture").searchParams)
    ).toEqual({ editionId: target.editionId, fileAssetId: target.fileAssetId });
    expect(
      Object.fromEntries(
        new URL(tagCopyReadPath(target, "retirement-review", { derivationId }), "http://fixture")
          .searchParams
      )
    ).toEqual({ editionId: target.editionId, fileAssetId: target.fileAssetId, derivationId });
    expect(() => tagCopyReadPath(target, "review")).toThrow();
  });
  it.each(["albumIdentityId", "editionId", "representationId", "trackId", "fileAssetId"] as const)(
    "rejects another %s in every response",
    (key) => {
      const foreign = { ...target, [key]: randomUUID() };
      expect(() =>
        parseTagCopyReview({ ...review(), target: foreign }, target, actorId, "tags", revision)
      ).toThrow();
      expect(() =>
        parseTagCopyHistory({ ...history(), target: foreign }, target, actorId)
      ).toThrow();
      expect(() =>
        parseTagCopyRetirement(
          { ...retirement(), target: foreign },
          target,
          actorId,
          "tags",
          derivationId
        )
      ).toThrow();
      expect(() =>
        parseTagCopyAck(
          {
            version: 1,
            target: foreign,
            mode: "tags",
            derivationId,
            jobId: randomUUID(),
            disposition: "queued",
          },
          target,
          "tags",
          derivationId
        )
      ).toThrow();
    }
  );
  it("rejects actor adoption, stale source revision and changed mode", () => {
    expect(() => parseTagCopyReview(review(), target, randomUUID(), "tags", revision)).toThrow();
    expect(() => parseTagCopyHistory(history(), target, randomUUID())).toThrow();
    expect(() =>
      parseTagCopyRetirement(retirement(), target, randomUUID(), "tags", derivationId)
    ).toThrow();
    expect(() => parseTagCopyReview(review(), target, actorId, "tags", "d".repeat(64))).toThrow();
    expect(() => parseTagCopyReview(review(), target, actorId, "mp3-tags", revision)).toThrow();
    expect(() =>
      parseTagCopyRetirement(retirement(), target, actorId, "mp3-tags", derivationId)
    ).toThrow();
  });
  it("accepts only the same derivation/mode queued ACK, not physical success", () => {
    const ack = {
      version: 1,
      target,
      mode: "tags",
      derivationId,
      jobId: randomUUID(),
      disposition: "queued",
    };
    expect(parseTagCopyAck(ack, target, "tags", derivationId)).toEqual(ack);
    expect(
      parseTagCopyAck({ ...ack, disposition: "reused" }, target, "tags", derivationId).disposition
    ).toBe("reused");
    for (const extra of [
      { mode: "mp3-tags" },
      { derivationId: `flac-title-${revision}` },
      { jobId: "bad" },
      { status: "succeeded" },
      { path: "/private" },
    ])
      expect(() => parseTagCopyAck({ ...ack, ...extra }, target, "tags", derivationId)).toThrow();
  });
  it.each(["create", "recover", "retire"] as const)(
    "builds %s from the complete captured intent",
    (action) => {
      const captured = ticket(action);
      const body = tagCopyPreflightBody(
        captured,
        history(),
        action === "create" ? review() : undefined,
        action === "retire" ? retirement() : undefined
      );
      expect(body).toMatchObject({
        version: 1,
        editionId: target.editionId,
        fileAssetId: target.fileAssetId,
        expectedActorUserId: actorId,
      });
      if (action === "retire")
        expect(body).toMatchObject({ expectedRevision: "c".repeat(64), revision: 7, token });
      if (action === "create")
        expect(body).toMatchObject({ expectedRevision: revision, mode: "tags", token });
      if (action === "recover")
        expect(body).toEqual({
          version: 1,
          editionId: target.editionId,
          fileAssetId: target.fileAssetId,
          derivationId,
          expectedActorUserId: actorId,
        });
      const changed = history();
      changed.operations[0]!.revision++;
      expect(() => tagCopyPreflightBody(captured, changed, review(), retirement())).toThrow();
    }
  );
  it("refuses held reviews, changed previews and revoked recovery/retirement", () => {
    const changed = review();
    changed.preview.proposedFileName = "other.flac";
    expect(() => tagCopyPreflightBody(ticket("create"), history(), changed)).toThrow();
    const held = review();
    held.preview.status = "held";
    held.preview.reason = "Held";
    held.preview.token = null;
    held.preview.derivationId = null;
    expect(() =>
      tagCopyPreflightBody(
        createTagCopyTicket({ ...ticket("create"), action: "create", review: held }),
        history(),
        held
      )
    ).toThrow();
    const h = history();
    h.operations[0]!.canRecover = false;
    expect(() => tagCopyPreflightBody(ticket("recover"), h)).toThrow();
    const deniedRecovery = createTagCopyTicket({
      ...ticket("recover"),
      action: "recover",
      history: h,
      operation: h.operations[0]!,
    });
    expect(() => tagCopyPreflightBody(deniedRecovery, h)).toThrow();
    const retirementHistory = history();
    retirementHistory.operations[0]!.canRetire = false;
    const deniedRetirement = createTagCopyTicket({
      ...ticket("retire"),
      action: "retire",
      history: retirementHistory,
      operation: retirementHistory.operations[0]!,
      retirement: retirement(),
    });
    expect(() =>
      tagCopyPreflightBody(deniedRetirement, retirementHistory, undefined, retirement())
    ).toThrow();
    const r = retirement();
    r.preview.revision++;
    expect(() => tagCopyPreflightBody(ticket("retire"), history(), undefined, r)).toThrow();
    expect(() =>
      parseTagCopyRetirement(retirement(), target, actorId, "tags", `flac-title-${revision}`)
    ).toThrow();
  });
  it.each(["create", "recover", "retire"] as const)(
    "preserves explicit MP3 mode for %s",
    (action) => {
      const h = history();
      h.operations[0]!.mode = "mp3-tags";
      const r = review();
      r.preview.mode = "mp3-tags";
      r.preview.originalFileName = "source.mp3";
      r.preview.proposedFileName = "source [tagged].mp3";
      r.preview.audio!.bitsPerSample = null;
      const retirementView = retirement();
      retirementView.mode = "mp3-tags";
      retirementView.preview.originalFileName = "source.mp3";
      retirementView.preview.workingCopyFileName = ".mediarr-stage.mp3";
      const base = { ...ticket(action), mode: "mp3-tags" as const, history: h };
      const captured =
        action === "create"
          ? createTagCopyTicket({ ...base, action, review: r })
          : action === "recover"
            ? createTagCopyTicket({ ...base, action, operation: h.operations[0]! })
            : createTagCopyTicket({
                ...base,
                action,
                operation: h.operations[0]!,
                retirement: retirementView,
              });
      const body = tagCopyPreflightBody(captured, h, r, retirementView);
      expect(body).toMatchObject({ expectedActorUserId: actorId });
      if (action === "create") expect(body).toMatchObject({ mode: "mp3-tags" });
      expect(
        parseTagCopyAck(
          {
            version: 1,
            target,
            mode: "mp3-tags",
            derivationId,
            jobId: randomUUID(),
            disposition: "queued",
          },
          target,
          "mp3-tags",
          derivationId
        ).mode
      ).toBe("mp3-tags");
    }
  );
  it("does not publish private path extensions or inconsistent inner targets", () => {
    expect(() =>
      parseTagCopyReview({ ...review(), path: "/private" }, target, actorId, "tags", revision)
    ).toThrow();
    expect(() =>
      parseTagCopyHistory(
        {
          ...history(),
          operations: [{ ...history().operations[0], derivedFileName: "C:\\private\\copy.flac" }],
        },
        target,
        actorId
      )
    ).toThrow();
    expect(() =>
      parseTagCopyRetirement(
        { ...retirement(), preview: { ...retirement().preview, fileId: randomUUID() } },
        target,
        actorId,
        "tags",
        derivationId
      )
    ).toThrow();
  });
  it("freezes consent and revokes it on actor, permission, source, parent, lifetime or connection drift", () => {
    const captured = ticket("create");
    const live = {
      scope: "scope",
      generation: 1,
      connectivity: 2,
      actorId,
      role: "admin",
      parentCurrent: true,
      sessionError: false,
      alive: true,
    };
    expect(Object.isFrozen(captured.history.operations[0])).toBe(true);
    expect(tagCopyTicketIsCurrent(captured, live, true, "consent")).toBe(true);
    for (const extra of [
      { scope: "source/mode/parent changed" },
      { generation: 2 },
      { connectivity: 3 },
      { actorId: randomUUID() },
      { role: "user" },
      { parentCurrent: false },
      { sessionError: true },
      { alive: false },
    ])
      expect(tagCopyTicketIsCurrent(captured, { ...live, ...extra }, true, "consent")).toBe(false);
    expect(tagCopyTicketIsCurrent(captured, live, false, "consent")).toBe(false);
    expect(tagCopyTicketIsCurrent(captured, live, true, null)).toBe(false);
  });
});
