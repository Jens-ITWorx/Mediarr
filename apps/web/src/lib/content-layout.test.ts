import { describe, expect, it } from "vitest";
import { contentLayoutForPath } from "./content-layout.js";

describe("contentLayoutForPath", () => {
  it.each([
    "/",
    "/library",
    "/movies",
    "/movie/11111111-1111-4111-8111-111111111111",
    "/series",
    "/series/11111111-1111-4111-8111-111111111111",
    "/collections/11111111-1111-4111-8111-111111111111",
    "/music",
    "/music/artists/11111111-1111-4111-8111-111111111111",
    "/games/11111111-1111-4111-8111-111111111111",
    "/books/11111111-1111-4111-8111-111111111111",
    "/audiobooks/11111111-1111-4111-8111-111111111111",
    "/comics/11111111-1111-4111-8111-111111111111",
    "/podcasts/11111111-1111-4111-8111-111111111111",
    "/creators/11111111-1111-4111-8111-111111111111",
    "/creator-media/11111111-1111-4111-8111-111111111111",
    "/wanted",
    "/calendar",
    "/activity",
    "/workbench",
    "/storage",
    "/studio",
  ])("uses the available width for dense/operator surface %s", (pathname) => {
    expect(contentLayoutForPath(pathname)).toBe("fluid");
  });

  it.each([
    "/settings",
    "/settings/providers",
    "/policy",
    "/release-lab",
    "/system",
    "/operations",
    "/migration",
  ])("keeps configuration surface %s generous but bounded", (pathname) => {
    expect(contentLayoutForPath(pathname)).toBe("wide");
  });

  it.each(["/security", "/security/sso", "/onboarding"])(
    "preserves focused reading width for %s",
    (pathname) => {
      expect(contentLayoutForPath(pathname)).toBe("focused");
    }
  );

  it("defaults an unknown first-party route to wide instead of a narrow column", () => {
    expect(contentLayoutForPath("/future-control-plane")).toBe("wide");
  });
});
