import { expect, it } from "vitest";
import { analyzeFile } from "./mediatruth.js";
import { readEmbeddedAudioMetadata } from "./embedded-audio-metadata.js";
const observed = { format: { duration: "120", tags: { title: "An actual part title" } }, chapters: [
  { start_time: "0", end_time: "60", tags: { title: "The doorway" } },
  { start_time: "60", end_time: "120", tags: { title: "A difficult choice" } },
] };
it("records only complete actual embedded titles and leaves legacy generic probe shapes unchanged", async () => {
  expect(readEmbeddedAudioMetadata(observed)).toEqual({ version: 1, title: "An actual part title", chapters: [ { idx: 0, startSeconds: 0, endSeconds: 60, title: "The doorway" }, { idx: 1, startSeconds: 60, endSeconds: 120, title: "A difficult choice" } ] });
  const info = await analyzeFile("fixture.m4b", async () => JSON.stringify(observed));
  expect(info.embeddedAudioMetadata?.chapters[0]?.title).toBe("The doorway");
  expect(await analyzeFile("legacy.mp3", async () => JSON.stringify({ format: observed.format }))).not.toHaveProperty("embeddedAudioMetadata");
  expect(readEmbeddedAudioMetadata({ ...observed, chapters: [{ start_time: "0", end_time: "120" }] })?.chapters[0]?.title).toBeNull();
});
it("refuses malformed, overlapping, oversized or ambiguous observations without partially promoting names", () => {
  for (const value of [
    { ...observed, chapters: [...observed.chapters, { start_time: "1", end_time: "2", tags: { title: "Wrong overlap" } }] },
    { ...observed, chapters: [{ start_time: "NaN", end_time: "120" }] },
    { ...observed, chapters: [{ start_time: "0", end_time: "121" }] },
    { ...observed, chapters: [{ start_time: "0", end_time: "120", tags: { title: "One", TITLE: "Other" } }] },
    { ...observed, chapters: Array.from({length: 2001}, () => observed.chapters[0]) },
    { ...observed, chapters: Array.from({length: 120}, (_,idx) => ({ start_time: idx, end_time: idx+1, tags: { title: "x".repeat(512) } })) },
  ]) expect(readEmbeddedAudioMetadata(value)).toBeUndefined();
});
