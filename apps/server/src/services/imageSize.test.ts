import { describe, expect, it } from "vitest";
import { imageSize } from "./imageSize.js";

describe("OM035 image header dimensions", () => {
  it("reads PNG, GIF and JPEG headers", () => {
    const png = Buffer.alloc(24);
    png.writeUInt32BE(0x89504e47, 0); png.writeUInt32BE(0x0d0a1a0a, 4); png.write("IHDR", 12, "ascii");
    png.writeUInt32BE(600, 16); png.writeUInt32BE(900, 20);
    expect(imageSize(png)).toEqual({ width: 600, height: 900 });
    const gif = Buffer.from("GIF89a\x40\x01\xc8\x00", "latin1");
    expect(imageSize(gif)).toEqual({ width: 320, height: 200 });
    // SOI, APP0 (len 16), SOF0 with height 1200 / width 800
    const jpeg = Buffer.concat([
      Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]), Buffer.alloc(14),
      Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, 0x04, 0xb0, 0x03, 0x20]), Buffer.alloc(12),
    ]);
    expect(imageSize(jpeg)).toEqual({ width: 800, height: 1200 });
  });
  it("returns null for anything it does not recognise", () => {
    expect(imageSize(Buffer.from("not an image"))).toBeNull();
    expect(imageSize(Buffer.from([0xff, 0xd8, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]))).toBeNull();
  });
});
