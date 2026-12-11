import { expect, it } from "vitest";
import { assertSubtitleTargetProfile } from "./subtitle-file-scope.js";

it("accepts an exact manual subtitle profile but never a fallback or missing profile", () => {
  expect(() => assertSubtitleTargetProfile("selected", { id: "selected" })).not.toThrow();
  expect(() => assertSubtitleTargetProfile(undefined, null)).not.toThrow();
  expect(() => assertSubtitleTargetProfile(undefined, { id: "default" })).not.toThrow();
  for (const profile of [null, { id: "default" }, { id: "" }])
    expect(() => assertSubtitleTargetProfile("selected", profile)).toThrow(
      /selected language profile/
    );
});
