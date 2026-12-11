import { describe, expect, it } from "vitest";
import { releaseRestrictionSpecSchema } from "@mediarr/contracts";
import { avoidGroupSpec, previewRejects } from "./avoid-release-group.js";

describe("avoid release group (OP090)", () => {
  it("builds a valid global reject rule for the group tail", () => {
    const result = avoidGroupSpec("Dune.2021.1080p.WEB-DL-BADGRP");
    expect(result?.group).toBe("BADGRP");
    expect(releaseRestrictionSpecSchema.safeParse(result!.spec).success).toBe(true);
    const pattern = new RegExp((result!.spec.alternatives[0] as { value: string }).value, "i");
    expect(pattern.test("Other.Movie.2019.720p.BluRay-badgrp")).toBe(true);
    expect(pattern.test("Other.Movie.2019.720p.BluRay-badgrp.mkv")).toBe(true);
    expect(pattern.test("Other.Movie.2019.720p.BluRay-BADGRPX")).toBe(false);
    expect(pattern.test("BADGRP.Movie.2019.720p-GOOD")).toBe(false);
  });
  it("offers nothing without a clear group", () => {
    expect(avoidGroupSpec("Some Movie 2020 1080p")).toBeNull();
    expect(avoidGroupSpec("Movie.2020.WEB-DL")).toBeNull();
  });
  it("reads the preview verdict from the rejections", () => {
    expect(previewRejects({ rejections: ["x"] })).toBe(true);
    expect(previewRejects({ rejections: [] })).toBe(false);
    expect(previewRejects(null)).toBe(false);
  });
});
