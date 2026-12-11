import { describe, expect, it } from "vitest";
import { rebuildDomainAnchor, rebuildDomainFromHash } from "./rebuild-domain-links.js";

describe("rebuild domain links (OP118)", () => {
  it("round-trips known domains through the hash", () => {
    expect(rebuildDomainAnchor("music")).toBe("rebuild-music");
    expect(rebuildDomainFromHash("#rebuild-music")).toBe("music");
    expect(rebuildDomainFromHash("rebuild-audiobook")).toBe("audiobook");
  });
  it("ignores unknown or unrelated hashes", () => {
    expect(rebuildDomainFromHash("#rebuild-movie")).toBeNull();
    expect(rebuildDomainFromHash("#settings")).toBeNull();
    expect(rebuildDomainFromHash("")).toBeNull();
  });
  it("sanitises odd domain names into a safe id", () => {
    expect(rebuildDomainAnchor("Web Media")).toBe("rebuild-web-media");
  });
});
