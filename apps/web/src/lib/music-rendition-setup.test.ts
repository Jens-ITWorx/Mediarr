import { describe, expect, it } from "vitest";
import {
  musicRenditionSetupPath,
  parseRenditionSetupAlbum,
  reviewedRenditionSetupChange,
} from "./music-rendition-setup.js";

describe("Music setup review identity", () => {
  const albumId = "11111111-1111-4111-8111-111111111111",
    editionId = "22222222-2222-4222-8222-222222222222",
    profileId = "33333333-3333-4333-8333-333333333333";
  it("refuses ambiguous edition identity rather than selecting the first row", () => {
    expect(() =>
      parseRenditionSetupAlbum(
        {
          identityId: albumId,
          editions: [
            { id: editionId, name: "One", isDefault: false },
            { id: profileId, name: "Other", isDefault: false },
          ],
        },
        albumId
      )
    ).toThrow();
    expect(
      parseRenditionSetupAlbum(
        { identityId: albumId, editions: [{ id: editionId, name: "One", isDefault: true }] },
        albumId
      )
    ).toEqual({ id: editionId, name: "One" });
  });
  it("refuses unsafe identities in the API path", () => {
    expect(musicRenditionSetupPath(albumId)).toBe(`/music/albums/${albumId}/representations/setup`);
    expect(() => musicRenditionSetupPath("../other")).toThrow();
  });
  it("requires unchanged review revision and current preparation authority", () => {
    const view = {
      albumId,
      editionId,
      profile: { id: profileId },
      revision: "a".repeat(64),
      access: { canPrepare: true },
    };
    expect(reviewedRenditionSetupChange(view, view)).toEqual({
      editionId,
      profileId,
      expectedRevision: view.revision,
    });
    for (const changed of [
      { ...view, revision: "b".repeat(64) },
      { ...view, access: { canPrepare: false } },
      { ...view, editionId: profileId },
      { ...view, profile: { id: editionId } },
    ])
      expect(() => reviewedRenditionSetupChange(view, changed)).toThrow();
  });
});
