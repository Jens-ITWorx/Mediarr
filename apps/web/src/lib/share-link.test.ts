import { describe, expect, it } from "vitest";
import { shareMode, shareWasCancelled, viewLink } from "./share-link.js";

describe("view links (SN064, MA079)", () => {
  it("keeps tab, filters and sort from the address", () => {
    expect(viewLink({ origin: "https://tower.lan", pathname: "/movies", search: "?filter=missing&sort=added", hash: "#x" })).toBe(
      "https://tower.lan/movies?filter=missing&sort=added#x"
    );
  });
  it("shares through the system sheet only when asked and available", () => {
    const share = () => undefined;
    const clipboard = { writeText: () => undefined };
    expect(shareMode({ share, clipboard }, true)).toBe("share");
    expect(shareMode({ share, clipboard }, false)).toBe("copy");
    expect(shareMode({ clipboard }, true)).toBe("copy");
    expect(shareMode({}, true)).toBe("none");
    expect(shareMode(undefined, true)).toBe("none");
  });
  it("treats a dismissed share sheet as no error", () => {
    expect(shareWasCancelled(Object.assign(new Error("x"), { name: "AbortError" }))).toBe(true);
    expect(shareWasCancelled(new Error("denied"))).toBe(false);
    expect(shareWasCancelled(null)).toBe(false);
  });
});
