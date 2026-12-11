import { expect, it } from "vitest";
import { isMediarrInternalEntryName } from "./internal-entries.js";

it("keeps journaled cross-device retirement names out of media and orphan discovery", () => {
  expect(isMediarrInternalEntryName(".mediarr-xmove-0123456789abcdef0123456789abcdef")).toBe(true);
  expect(isMediarrInternalEntryName(".mediarr-recycle")).toBe(true);
  expect(isMediarrInternalEntryName(".mediarr-dedup-example")).toBe(true);
  expect(isMediarrInternalEntryName("movie.mkv")).toBe(false);
});
