import { expect, it } from "vitest";
import { readGameScreenshots } from "./game-screenshots.js";
it("admits only bounded same-origin artwork receipts and deduplicates actual screenshots", () => {
  const image = { thumbnailUrl: "/api/v1/artwork/search/11111111-2222-4333-8444-555555555555", fullUrl: "/api/v1/artwork/search/66666666-7777-4888-9999-aaaaaaaaaaaa" };
  expect(readGameScreenshots([image, image])).toEqual([image]);
  for (const value of [undefined, {}, Array(21).fill(image), [{ ...image, fullUrl: "https://images.igdb.com/image.jpg" }], [{ ...image, thumbnailUrl: "//private.invalid" }], [{ ...image, fullUrl: image.fullUrl + "?url=secret" }]]) expect(readGameScreenshots(value)).toEqual([]);
});
