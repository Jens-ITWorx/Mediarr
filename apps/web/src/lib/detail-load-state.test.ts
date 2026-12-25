import { describe, expect, it } from "vitest";
import { detailLoadState } from "./detail-load-state.js";

describe("detail load state", () => {
  it("replaces the page only when nothing was loaded", () => {
    expect(detailLoadState({ isPending: true, isError: false, data: undefined })).toBe("loading");
    expect(detailLoadState({ isPending: false, isError: true, data: undefined })).toBe("failed");
  });

  it("keeps loaded data on screen when a refresh fails", () => {
    expect(detailLoadState({ isPending: false, isError: true, data: { artist: {} } })).toBe("stale");
    expect(detailLoadState({ isPending: false, isError: false, data: { artist: {} } })).toBe("ready");
  });
});
