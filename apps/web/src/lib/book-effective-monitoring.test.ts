import { describe, expect, it } from "vitest";
import { bookEffectiveMonitoring } from "./book-effective-monitoring.js";

describe("bookEffectiveMonitoring (OM030)", () => {
  it("names the level that stops searching, top down", () => {
    expect(bookEffectiveMonitoring({ stored: true, authorStored: false }, [{ monitored: true }])).toEqual({
      searched: false,
      cause: "author",
    });
    expect(bookEffectiveMonitoring({ stored: false, authorStored: true }, [{ monitored: true }])?.cause).toBe("work");
    expect(
      bookEffectiveMonitoring({ stored: true, authorStored: true }, [{ monitored: false }, { monitored: false }])?.cause
    ).toBe("editions");
  });

  it("says searched when every level allows it, and knows nothing without the work view", () => {
    expect(bookEffectiveMonitoring({ stored: true, authorStored: true }, [{ monitored: false }, { monitored: true }])).toEqual({
      searched: true,
      cause: null,
    });
    expect(bookEffectiveMonitoring({ stored: true, authorStored: true }, [])).toEqual({ searched: true, cause: null });
    expect(bookEffectiveMonitoring(null, [])).toBeNull();
  });
});
