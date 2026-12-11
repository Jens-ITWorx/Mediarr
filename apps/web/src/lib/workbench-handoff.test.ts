import { describe, expect, it } from "vitest";
import { filterByDomain, parseWorkbenchSearch, unregisteredMediaHref } from "./workbench-handoff.js";

describe("OM017 Workbench domain filter", () => {
  it("accepts a known domain and ignores anything else", () => {
    expect(parseWorkbenchSearch({ integrity: "unknown", domain: "music" })).toEqual({ integrity: "unknown", domain: "music" });
    expect(parseWorkbenchSearch({ domain: "adult" })).toEqual({});
    expect(parseWorkbenchSearch({ domain: ["music"] })).toEqual({});
  });

  it("links a library header to its unregistered findings and filters them", () => {
    expect(unregisteredMediaHref("music")).toBe("/workbench?integrity=unknown&domain=music");
    const rows = [{ domain: "music" }, { domain: "book" }, { domain: null }];
    expect(filterByDomain(rows, "music")).toEqual([{ domain: "music" }]);
    expect(filterByDomain(rows, undefined)).toHaveLength(3);
  });
});
