import { describe, expect, it } from "vitest";
import { libretroBoxartUrl, libretroThumbnailName } from "./libretroBoxart.js";

describe("OM095 libretro box art", () => {
  it("uses the exact file name with libretro's character rules", () => {
    expect(libretroThumbnailName("/Games/SNES/Super Mario World (USA).sfc")).toBe("Super Mario World (USA)");
    expect(libretroThumbnailName("Tom & Jerry: The Movie (Europe).gb")).toBe("Tom _ Jerry_ The Movie (Europe)");
    expect(libretroThumbnailName("")).toBeNull();
  });

  it("builds a thumbnails.libretro.com URL only for covered platforms", () => {
    expect(libretroBoxartUrl("snes", "Super Mario World (USA).sfc")).toBe(
      "https://thumbnails.libretro.com/Nintendo%20-%20Super%20Nintendo%20Entertainment%20System/Named_Boxarts/Super%20Mario%20World%20(USA).png"
    );
    expect(libretroBoxartUrl("PC", "Doom.exe")).toBeNull();
  });
});
