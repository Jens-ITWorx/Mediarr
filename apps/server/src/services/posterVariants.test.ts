import { createCanvas } from "@napi-rs/canvas";
import { expect, it } from "vitest";
import { imageSize } from "./imageSize.js";
import { PosterVariants, posterCodecs } from "./posterVariants.js";

function posterFixture(): Buffer {
  const canvas = createCanvas(96, 144), context = canvas.getContext("2d"), pixels = context.createImageData(96, 144);
  let state = 17;
  for (let i = 0; i < pixels.data.length; i += 4) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    pixels.data[i] = state & 255; pixels.data[i + 1] = state >>> 8 & 255; pixels.data[i + 2] = state >>> 16 & 255; pixels.data[i + 3] = 255;
  }
  context.putImageData(pixels, 0, 0); return canvas.toBuffer("image/png");
}
it("honours explicit codec support, exclusions and quality while preserving wildcard-only clients", () => {
  expect(posterCodecs(undefined, "image/jpeg")).toEqual([]);
  expect(posterCodecs("image/*,*/*", "image/jpeg")).toEqual([]);
  expect(posterCodecs("image/avif,image/webp,image/*;q=0.8", "image/jpeg")).toEqual(["avif", "webp"]);
  expect(posterCodecs("image/avif;q=0,image/webp,image/*;q=0.8", "image/jpeg")).toEqual(["webp"]);
  expect(posterCodecs("image/webp;q=0.5,image/jpeg;q=1", "image/jpeg")).toEqual([]);
});
it.each(["webp", "avif"] as const)("encodes an actually smaller native %s poster, retains dimensions and reuses current bytes", async (codec) => {
  const variants = new PosterVariants(), source = { body: posterFixture(), contentType: "image/png" };
  const accept = `image/${codec},image/png;q=0.8`;
  const result = await variants.display(source, accept);
  expect(result.contentType).toBe(`image/${codec}`);
  expect(result.body.length).toBeLessThan(source.body.length);
  // AVIF header dimensions are not covered by the lightweight inspector; decode through the native API below.
  if (codec === "webp") expect(imageSize(result.body)).toEqual({ width: 96, height: 144 });
  const { loadImage } = await import("@napi-rs/canvas");
  const image = await loadImage(result.body); expect([image.width, image.height]).toEqual([96, 144]);
  expect(await variants.display(source, accept)).toBe(result);
  expect((await variants.display(source, "image/png")).body).toBe(source.body);
});
it("keeps animated, mislabeled, malformed and already compressed sources unchanged", async () => {
  const variants = new PosterVariants();
  for (const source of [
    { body: Buffer.from("GIF89a0000"), contentType: "image/gif" },
    { body: posterFixture(), contentType: "image/jpeg" },
    { body: Buffer.from("not a poster"), contentType: "image/png" },
    { body: Buffer.from("already webp"), contentType: "image/webp" },
  ]) expect(await variants.display(source, "image/avif,image/webp")).toBe(source);
});
