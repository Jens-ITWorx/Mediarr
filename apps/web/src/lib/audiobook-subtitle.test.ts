import { describe, expect, it } from "vitest";
import {
  audiobookSubtitleAccessMessage,
  audiobookSubtitleSaveFailureMessage,
  createAudiobookSubtitleChange,
  isAudiobookSubtitleMetadata,
  isCurrentAudiobookSubtitleMetadata,
  parseAudiobookSubtitleAcknowledgement,
  resolveAudiobookSubtitleMetadata,
  validateAudiobookSubtitle,
} from "./audiobook-subtitle.js";

const editionId = "2fb5fb54-9ae6-4cd5-8d12-e15f384a34ac";
const workIdentityId = "a151d233-0399-402b-9c5a-47d6f1c80434";
const actorId = "ff433dfa-8c03-4b2e-a703-0626a280633c";
const metadata = {
  editionId,
  workIdentityId,
  subtitle: "An original subtitle",
  locked: false,
  revision: "a".repeat(64),
};
const detail = { identityId: editionId, workIdentityId, subtitle: metadata.subtitle };
const access = {
  actorId,
  sessionReady: true,
  isAdmin: true,
  observeReady: true,
  observe: false,
  detailReady: true,
  metadataReady: true,
  routeEditionId: editionId,
  detail,
  metadata,
};

describe("reviewed Audiobook subtitle contract", () => {
  it("uses a fixed actionable import-recovery refusal without reflecting server diagnostics", () => {
    const message = audiobookSubtitleSaveFailureMessage(409, {
      code: "CONFLICT",
      details: { reason: "import-recovery-pending" },
      message: "private path /do/not/display",
    });
    expect(message).toContain("import recovery");
    expect(message).toContain("Draft retained");
    expect(message).not.toContain("private");
    expect(message).not.toContain("/do/not/display");
  });
  it("distinguishes known rejection from an uncertain response using only fixed feedback", () => {
    expect(audiobookSubtitleSaveFailureMessage(409, { code: "CONFLICT" })).toContain("changed");
    expect(audiobookSubtitleSaveFailureMessage(403, { code: "FORBIDDEN" })).toContain(
      "permissions"
    );
    expect(audiobookSubtitleSaveFailureMessage(200, { message: "untrusted" })).toBeNull();
    expect(
      audiobookSubtitleSaveFailureMessage(500, {
        code: "CONFLICT",
        details: { reason: "import-recovery-pending" },
      })
    ).toBeNull();
    expect(audiobookSubtitleSaveFailureMessage(409, { message: "untrusted" })).toBeNull();
  });
  it("does not coerce an untrusted error code object", () => {
    expect(audiobookSubtitleSaveFailureMessage(403, { code: { toString: 7 } })).toBeNull();
  });
  it("validates exact bounded metadata without normalizing retained evidence", () => {
    expect(isAudiobookSubtitleMetadata(metadata)).toBe(true);
    expect(resolveAudiobookSubtitleMetadata(metadata, detail)).toEqual(metadata);
    expect(metadata.subtitle).toBe("An original subtitle");
  });
  it.each([
    null,
    [],
    { ...metadata, extra: true },
    { ...metadata, editionId: "wrong" },
    { ...metadata, workIdentityId: "wrong" },
    { ...metadata, revision: "bad" },
    { ...metadata, locked: 1 },
    { ...metadata, subtitle: undefined },
    { ...metadata, subtitle: " padded " },
    { ...metadata, subtitle: "\u0000" },
    { ...metadata, subtitle: "x".repeat(501) },
  ])("closes unknown metadata shape %#", (value) => {
    expect(isAudiobookSubtitleMetadata(value)).toBe(false);
  });
  it.each([
    undefined,
    [],
    { ...detail, identityId: workIdentityId },
    { ...detail, subtitle: null },
    { ...detail, workIdentityId: editionId },
    { ...detail, subtitle: undefined },
  ])("does not borrow another or incomplete detail %#", (value) => {
    expect(resolveAudiobookSubtitleMetadata(metadata, value)).toBeNull();
  });
  it("trims proposed text but only explicit null clears and locks", () => {
    expect(validateAudiobookSubtitle(" A new subtitle ")).toEqual({
      valid: true,
      value: "A new subtitle",
    });
    expect(createAudiobookSubtitleChange(metadata, " A new subtitle ")).toEqual({
      subtitle: "A new subtitle",
    });
    expect(createAudiobookSubtitleChange(metadata, null)).toEqual({ subtitle: null });
    expect(createAudiobookSubtitleChange(metadata, " ")).toBeNull();
    expect(
      createAudiobookSubtitleChange({ ...metadata, locked: true }, metadata.subtitle)
    ).toBeNull();
    expect(createAudiobookSubtitleChange(metadata, metadata.subtitle)).toEqual({
      subtitle: metadata.subtitle,
    });
  });
  it.each([undefined, 7, "", " ", "line\nbreak", "x\u0085y", "x".repeat(501)])(
    "rejects invalid draft %#",
    (value) => expect(validateAudiobookSubtitle(value).valid).toBe(false)
  );
  it("accepts a bounded Unicode subtitle and exact null", () => {
    expect(validateAudiobookSubtitle("\u00e9".repeat(500)).valid).toBe(true);
    expect(isAudiobookSubtitleMetadata({ ...metadata, subtitle: null })).toBe(true);
  });
  it("binds the immutable reviewed revision and same actor to current detail", () => {
    expect(isCurrentAudiobookSubtitleMetadata(metadata, detail, editionId, metadata)).toBe(true);
    expect(
      isCurrentAudiobookSubtitleMetadata(
        { ...metadata, revision: "b".repeat(64) },
        detail,
        editionId,
        metadata
      )
    ).toBe(false);
    expect(audiobookSubtitleAccessMessage(access, actorId)).toBeNull();
    expect(audiobookSubtitleAccessMessage(access, workIdentityId)).not.toBeNull();
  });
  it.each([
    { sessionReady: false },
    { isAdmin: false },
    { actorId: "admin-id" },
    { observeReady: false },
    { observe: true },
    { observe: "false" },
    { detailReady: false },
    { metadataReady: false },
    { routeEditionId: workIdentityId },
    { metadata: { ...metadata, locked: "true" } },
  ])("closes stale access %#", (change) => {
    expect(audiobookSubtitleAccessMessage({ ...access, ...change }, actorId)).not.toBeNull();
  });
  it("requires an exact locked acknowledgement for this reviewed change", () => {
    const ack = { ...metadata, subtitle: null, locked: true, revision: "b".repeat(64) };
    expect(parseAudiobookSubtitleAcknowledgement(ack, metadata, { subtitle: null })).toEqual(ack);
    for (const change of [
      { locked: false },
      { subtitle: "unexpected" },
      { editionId: workIdentityId },
      { workIdentityId: editionId },
      { revision: metadata.revision },
      { extra: "private" },
    ]) {
      expect(
        parseAudiobookSubtitleAcknowledgement({ ...ack, ...change }, metadata, { subtitle: null })
      ).toBeNull();
    }
  });
});
