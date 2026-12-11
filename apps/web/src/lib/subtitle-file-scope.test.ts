import { describe, expect, it } from "vitest";
import { assertSubtitleFileScope } from "./subtitle-file-scope.js";

describe("subtitle file scope", () => {
  const file = { id: "selected", path: "/library/selected.mkv", analyzed: true };

  it("accepts an exact inventory, including an empty one", () => {
    expect(() => assertSubtitleFileScope(file.id, file, [])).not.toThrow();
    expect(() =>
      assertSubtitleFileScope(file.id, file, [{ mediaFileAssetId: file.id }])
    ).not.toThrow();
  });

  it("keeps the standalone global inventory contract", () => {
    expect(() =>
      assertSubtitleFileScope(undefined, undefined, [{ mediaFileAssetId: "other" }])
    ).not.toThrow();
  });

  it("rejects missing, mismatched and mixed file context without fallback", () => {
    expect(() => assertSubtitleFileScope(file.id, undefined, [])).toThrow("selected media file");
    expect(() => assertSubtitleFileScope("other", file, [])).toThrow("selected media file");
    expect(() => assertSubtitleFileScope(file.id, file, [{ mediaFileAssetId: "other" }])).toThrow(
      "selected media file"
    );
    expect(() => assertSubtitleFileScope("", undefined, [])).toThrow("selected media file");
  });
});
