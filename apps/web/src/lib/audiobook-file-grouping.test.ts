import { describe, expect, it } from "vitest";
import { addAllAudio, chapterPreview, isAudioFile, MAX_GROUP_FILES, partNumbers, toggleInGroup } from "./audiobook-file-grouping.js";

describe("OM052 loose audiobook file grouping", () => {
  it("recognises audio files and reads disc/track numbers", () => {
    expect(isAudioFile("01 - Intro.MP3")).toBe(true);
    expect(isAudioFile("cover.jpg")).toBe(false);
    expect(partNumbers("/dl/Book/CD2/03 - Chapter.mp3")).toEqual({ disc: null, track: 3 });
    expect(partNumbers("Book - Disc 2 - 07.mp3")).toEqual({ disc: 2, track: 7 });
    expect(partNumbers("Prologue.mp3")).toEqual({ disc: null, track: null });
  });
  it("orders chapters by disc, track and natural name order and flags gaps and duplicates", () => {
    const preview = chapterPreview(["/a/10 Ten.mp3", "/a/2 Two.mp3", "/a/1 One.mp3", "/b/4 Four.mp3", "/b/4 Four again.mp3", "/a/Prologue.mp3"]);
    expect(preview.order.map((row) => row.name)).toEqual(["1 One.mp3", "2 Two.mp3", "4 Four again.mp3", "4 Four.mp3", "10 Ten.mp3", "Prologue.mp3"]);
    expect(preview.folders).toEqual(["/a", "/b"]);
    expect(preview.duplicates).toEqual([4]);
    expect(preview.gaps).toEqual([3, 5, 6, 7, 8, 9]);
    expect(preview.unnumbered).toBe(1);
  });
  it("merges and splits without duplicates or non-audio files", () => {
    let group = toggleInGroup([], "/a/1.mp3", true);
    group = toggleInGroup(group, "/a/1.mp3", true);
    group = toggleInGroup(group, "/a/cover.jpg", true);
    expect(group).toEqual(["/a/1.mp3"]);
    group = addAllAudio(group, ["/a/2.mp3", "/a/notes.txt", "/a/3.m4b"]);
    expect(group).toEqual(["/a/1.mp3", "/a/2.mp3", "/a/3.m4b"]);
    expect(toggleInGroup(group, "/a/2.mp3", false)).toEqual(["/a/1.mp3", "/a/3.m4b"]);
    const full = Array.from({ length: MAX_GROUP_FILES }, (_, n) => `/x/${n}.mp3`);
    expect(toggleInGroup(full, "/x/extra.mp3", true)).toHaveLength(MAX_GROUP_FILES);
  });
});
