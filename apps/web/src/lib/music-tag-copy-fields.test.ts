import { expect, it } from "vitest";
import { hasPairedAlbumArtist, musicTagCopyFields } from "./music-tag-copy-fields.js";
it("preserves four-field legacy reviews and reveals the optional fifth write even for null clear", () => {
  const core = { current: { title: "Old", album: null, discNumber: null, trackNumber: null }, proposed: { title: "New", album: "Album", discNumber: 1, trackNumber: 1 } };
  expect(musicTagCopyFields(core)).toEqual(["title", "album", "discNumber", "trackNumber"]);
  const extended = { current: { ...core.current, albumArtist: "Old artist" }, proposed: { ...core.proposed, albumArtist: null } };
  expect(hasPairedAlbumArtist(extended)).toBe(true);
  expect(musicTagCopyFields(extended)).toContain("albumArtist");
  expect(hasPairedAlbumArtist({ current: core.current, proposed: extended.proposed })).toBe(false);
});
