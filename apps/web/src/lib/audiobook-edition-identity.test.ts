import { expect, it } from "vitest";
import {
  audiobookIdentityDraft,
  audiobookIdentityDraftChanges,
  noAudiobookIdentityIntent,
  resolveAudiobookEditionIdentityMetadata as resolve,
  createAudiobookEditionIdentityChange as change,
  parseAudiobookEditionIdentityAcknowledgement as ack,
  isAudiobookEditionIdentityMetadata as valid,
  audiobookEditionIdentityAccessMessage as access,
} from "./audiobook-edition-identity.js";
const editionId = "16f164f0-8bd4-4b8a-a12f-7bc708d96e51",
  workIdentityId = "54ec14ee-008d-4df6-b51c-8ca16d4b55eb",
  actorId = "a1313cd2-703e-4a7f-b48e-95cfb3b6da36";
const metadata = {
  editionId,
  workIdentityId,
  narrators: [" Reader ", "reader"],
  language: " legacy English ",
  abridged: null,
  locks: { narrators: false, language: false, abridged: false },
  revision: "a".repeat(64),
};
const detail = { ...metadata, identityId: editionId };
it("retains bounded legacy values but sends only deliberate independent fields", () => {
  expect(resolve(metadata, detail)).toEqual(metadata);
  const draft = audiobookIdentityDraft(metadata);
  expect(audiobookIdentityDraftChanges(draft, noAudiobookIdentityIntent())).toBeNull();
  expect(
    audiobookIdentityDraftChanges(
      { ...draft, abridged: "unabridged" },
      { narrators: false, language: false, abridged: true }
    )
  ).toEqual({ abridged: false });
  expect(change(metadata, { language: null })).toEqual({ language: null });
  expect(change(metadata, { narrators: [] })).toEqual({ narrators: [] });
  expect(change(metadata, { language: " en" })).toBeNull();
  expect(
    change({ ...metadata, locks: { ...metadata.locks, abridged: true } }, { abridged: null })
  ).toBeNull();
});
it("validates literal language, ordered credits and exact changed acknowledgements", () => {
  const changes = { narrators: ["B", "A"], language: "EN", abridged: false },
    response = {
      ...metadata,
      ...changes,
      locks: { narrators: true, language: true, abridged: true },
      revision: "b".repeat(64),
    };
  expect(ack(response, metadata, changes)).toEqual(response);
  for (const bad of [
    { ...response, extra: true },
    { ...response, narrators: ["A", "B"] },
    { ...response, language: "en" },
    { ...response, abridged: null },
    { ...response, revision: metadata.revision },
    { ...response, locks: { narrators: false, language: true, abridged: true } },
  ])
    expect(ack(bad, metadata, changes)).toBeNull();
  const partial = {
    ...metadata,
    abridged: false,
    locks: { ...metadata.locks, abridged: true },
    revision: "c".repeat(64),
  };
  expect(ack(partial, metadata, { abridged: false })).toEqual(partial);
  expect(
    ack({ ...partial, locks: { ...partial.locks, language: true } }, metadata, { abridged: false })
  ).toBeNull();
});
it.each([
  { ...metadata, narrators: ["x".repeat(4097)] },
  { ...metadata, language: "x".repeat(8193) },
  { ...metadata, abridged: 0 },
  { ...metadata, locks: { ...metadata.locks, extra: false } },
  { ...metadata, extra: true },
])("refuses malformed or oversized snapshots", (value) => expect(valid(value)).toBe(false));
it("binds metadata to the exact detail and current signed administrator/Observe state", () => {
  expect(resolve({ ...metadata, narrators: [...metadata.narrators].reverse() }, detail)).toBeNull();
  expect(resolve(metadata, { ...detail, abridged: 2 })).toBeNull();
  const input = {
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
  expect(access(input, actorId)).toBeNull();
  for (const changed of [
    { actorId: editionId },
    { isAdmin: false },
    { observe: "false" },
    { observe: true },
    { metadataReady: false },
    { detailReady: false },
    { routeEditionId: actorId },
  ])
    expect(access({ ...input, ...changed }, actorId)).not.toBeNull();
});
