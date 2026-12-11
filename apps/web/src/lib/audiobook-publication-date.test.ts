import { describe, expect, it } from "vitest";
import {
  createAudiobookPublicationDateChange,
  isAudiobookPublicationDateMetadata,
  isCurrentAudiobookPublicationDateMetadata,
  parseAudiobookPublicationDateAcknowledgement,
  resolveAudiobookPublicationDateMetadata,
  validateAudiobookPublicationDate,
  audiobookPublicationDateAccessMessage,
} from "./audiobook-publication-date.js";

const editionId = "16f164f0-8bd4-4b8a-a12f-7bc708d96e51",
  workId = "54ec14ee-008d-4df6-b51c-8ca16d4b55eb",
  actorId = "a1313cd2-703e-4a7f-b48e-95cfb3b6da36";
const metadata = {
  editionId,
  workIdentityId: workId,
  publicationDate: " Spring 2001 ",
  locked: false,
  revision: "a".repeat(64),
};
const detail = {
  identityId: editionId,
  workIdentityId: workId,
  publicationDate: metadata.publicationDate,
};
describe("Audiobook publication date reviewed contract", () => {
  it.each(["2001", "2001-02", "2000-02-29"])("retains supplied date precision %s", (value) => {
    expect(validateAudiobookPublicationDate(value)).toEqual({ valid: true, value });
    expect(createAudiobookPublicationDateChange(metadata, value)).toEqual({
      publicationDate: value,
    });
  });
  it.each([
    "",
    " 2001",
    "2001 ",
    "0000",
    "1900-02-29",
    "2001-02-29",
    "2001-4",
    "2001-04-31",
    "2001-01-01T00:00:00Z",
    2001,
    undefined,
    {},
  ])("refuses malformed date %s without normalization", (value) => {
    expect(validateAudiobookPublicationDate(value).valid).toBe(false);
    expect(createAudiobookPublicationDateChange(metadata, value)).toBeNull();
  });
  it("retains bounded legacy text for exact review and explicit null clear", () => {
    expect(isAudiobookPublicationDateMetadata(metadata)).toBe(true);
    expect(resolveAudiobookPublicationDateMetadata(metadata, detail)).toEqual(metadata);
    expect(createAudiobookPublicationDateChange(metadata, null)).toEqual({ publicationDate: null });
    expect(
      createAudiobookPublicationDateChange(
        { ...metadata, publicationDate: null, locked: true },
        null
      )
    ).toBeNull();
    expect(
      isAudiobookPublicationDateMetadata({ ...metadata, publicationDate: "x".repeat(8193) })
    ).toBe(false);
    expect(
      isAudiobookPublicationDateMetadata({ ...metadata, publicationDate: "\u03b2".repeat(4097) })
    ).toBe(false);
    expect(isAudiobookPublicationDateMetadata({ ...metadata, extra: true })).toBe(false);
  });
  it("binds snapshots to the route, parent, literal date, locks and revision", () => {
    expect(isCurrentAudiobookPublicationDateMetadata(metadata, detail, editionId, metadata)).toBe(
      true
    );
    for (const changed of [
      { ...metadata, editionId: actorId },
      { ...metadata, workIdentityId: actorId },
      { ...metadata, publicationDate: "Spring 2001" },
      { ...metadata, locked: true },
      { ...metadata, revision: "b".repeat(64) },
    ])
      expect(isCurrentAudiobookPublicationDateMetadata(changed, detail, editionId, metadata)).toBe(
        false
      );
  });
  it("accepts only an exact changed, locked acknowledgement", () => {
    const change = { publicationDate: "2001-02" },
      ack = { ...metadata, ...change, locked: true, revision: "b".repeat(64) };
    expect(parseAudiobookPublicationDateAcknowledgement(ack, metadata, change)).toEqual(ack);
    for (const invalid of [
      { ...ack, publicationDate: "2001-02-01" },
      { ...ack, revision: metadata.revision },
      { ...ack, locked: false },
      { ...ack, editionId: actorId },
      { ...ack, extra: true },
    ])
      expect(parseAudiobookPublicationDateAcknowledgement(invalid, metadata, change)).toBeNull();
  });
  it("requires current administrator, typed Observe, same actor and matching detail", () => {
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
    expect(audiobookPublicationDateAccessMessage(access, actorId)).toBeNull();
    for (const changed of [
      { isAdmin: false },
      { actorId: workId },
      { observe: "false" },
      { observe: true },
      { metadataReady: false },
      { detailReady: false },
      { routeEditionId: actorId },
    ])
      expect(
        audiobookPublicationDateAccessMessage({ ...access, ...changed }, actorId)
      ).not.toBeNull();
  });
});
