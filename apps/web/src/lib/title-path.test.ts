import { describe, expect, it } from "vitest";
import { titlePathState } from "./title-path.js";

const NOW = Date.parse("2026-12-14T12:00:00Z");
const row = (status: string, over = {}) => ({
  status,
  progress: null,
  grabbedAt: "2026-12-14T11:50:00Z",
  ...over,
});
const state = (over: Partial<Parameters<typeof titlePathState>[0]>) =>
  titlePathState({ complete: false, monitored: true, held: false, transfers: [], now: NOW, ...over });

describe("title path", () => {
  it("follows a title from wanted to arrived", () => {
    expect(state({})).toEqual({ at: "wanted", arrived: false, stuck: false });
    expect(state({ held: true }).at).toBe("choice");
    expect(state({ transfers: [row("downloading")] }).at).toBe("download");
    expect(state({ transfers: [row("completed", { completedAt: "2026-12-14T11:55:00Z" })] }).at).toBe("import");
    expect(state({ complete: true })).toEqual({ at: null, arrived: true, stuck: false });
  });
  it("marks a finished download that never came in as stuck at import", () => {
    expect(state({ transfers: [row("completed", { completedAt: "2026-12-14T09:00:00Z" })] })).toEqual({
      at: "import",
      arrived: false,
      stuck: true,
    });
  });
  it("shows a better version on its way for a title that is already here", () => {
    expect(state({ complete: true, transfers: [row("downloading")] }).at).toBe("download");
  });
  it("claims no place for a title nobody follows", () => {
    expect(state({ monitored: false })).toEqual({ at: null, arrived: false, stuck: false });
  });
});
